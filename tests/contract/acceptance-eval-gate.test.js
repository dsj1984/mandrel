import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  runAcceptanceEval,
  runAcceptanceEvalCli,
  validateVerdict,
} from '../../.agents/scripts/acceptance-eval.js';
import {
  createAjv,
  createAjv2020,
} from '../../.agents/scripts/lib/util/ajv.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCHEMAS_DIR = path.resolve(__dirname, '..', '..', '.agents', 'schemas');

function loadSchema(name) {
  return JSON.parse(readFileSync(path.join(SCHEMAS_DIR, name), 'utf8'));
}

function compile(name) {
  const schema = loadSchema(name);
  // Pick the Ajv dialect that matches the schema's declared $schema: the
  // verdict schema is draft-2020-12; signal-event.schema.json is draft-07.
  const isDraft07 =
    typeof schema.$schema === 'string' && schema.$schema.includes('draft-07');
  const factory = isDraft07 ? createAjv : createAjv2020;
  const ajv = factory({ allErrors: true, strict: false });
  return ajv.compile(schema);
}

const validVerdict = (overrides = {}) => ({
  storyId: 3819,
  epicId: null,
  schemaVersion: 1,
  round: 1,
  criteria: [
    {
      index: 0,
      criterion: 'The gate enforces the round cap.',
      verdict: 'met',
      evidence: 'acceptance-eval.js:212 exits non-zero on block',
      verifyEvidence: [
        { command: 'npm run test:quick', outcome: 'pass', detail: null },
      ],
    },
  ],
  ...overrides,
});

describe('acceptance-eval-verdict schema — conformance', () => {
  const validate = compile('acceptance-eval-verdict.schema.json');

  it('accepts an optional appCheck record and rejects an unknown status', () => {
    const appCheck = {
      required: true,
      skill: '.claude/skills/verify/SKILL.md',
      paths: ['src/components/Nav.tsx'],
      reason: 'the change touches 1 UI path(s)',
      status: 'checked',
      evidence: 'opened /nav; the menu renders',
    };
    assert.equal(
      validate(validVerdict({ appCheck })),
      true,
      JSON.stringify(validate.errors),
    );
    assert.equal(
      validate(validVerdict({ appCheck: { ...appCheck, status: 'skipped' } })),
      false,
    );
  });

  it('accepts a well-formed verdict (happy path)', () => {
    assert.equal(
      validate(validVerdict()),
      true,
      JSON.stringify(validate.errors),
    );
  });

  it('accepts the three verdict enum values', () => {
    for (const v of ['met', 'partial', 'unmet']) {
      const doc = validVerdict({
        criteria: [{ index: 0, criterion: 'x', verdict: v, evidence: 'e' }],
      });
      assert.equal(validate(doc), true, `verdict=${v} should validate`);
    }
  });

  it('rejects an out-of-enum verdict (negative case)', () => {
    const doc = validVerdict({
      criteria: [{ index: 0, criterion: 'x', verdict: 'maybe', evidence: 'e' }],
    });
    assert.equal(validate(doc), false);
  });

  it('rejects round below 1', () => {
    assert.equal(validate(validVerdict({ round: 0 })), false);
  });

  it('rejects an empty criteria array', () => {
    assert.equal(validate(validVerdict({ criteria: [] })), false);
  });

  it('rejects a criterion missing evidence', () => {
    const doc = validVerdict({
      criteria: [{ index: 0, criterion: 'x', verdict: 'met' }],
    });
    assert.equal(validate(doc), false);
  });

  it('rejects unknown top-level keys (closed shape)', () => {
    assert.equal(validate(validVerdict({ mystery: true })), false);
  });
});

describe('validateVerdict — gate boundary', () => {
  it('returns the verdict on a valid input', () => {
    const doc = validVerdict();
    assert.equal(validateVerdict(doc), doc);
  });

  it('throws a descriptive error on a malformed verdict', () => {
    assert.throws(
      () =>
        validateVerdict({
          storyId: 1,
          schemaVersion: 1,
          round: 1,
          criteria: [],
        }),
      /failed schema validation/,
    );
  });
});

describe('runAcceptanceEval — decision → exit-code mapping + signal emission', () => {
  const config = {}; // resolves the default cap (2) via getAcceptanceEval.

  it('maps all-met to proceed with exit 0 and emits one signal', async () => {
    const emitted = [];
    const { envelope, exitCode } = await runAcceptanceEval(
      {
        storyId: 3819,
        epicId: null,
        verdict: validVerdict(),
        config,
        emitSignal: true,
      },
      {
        appendSignalFn: async (a) => {
          emitted.push(a);
          return true;
        },
      },
    );
    assert.equal(envelope.decision, 'proceed');
    assert.equal(exitCode, 0);
    assert.equal(envelope.signalEmitted, true);
    assert.equal(emitted.length, 1);
  });

  it('maps an unmet criterion below the cap to redraft with exit 0', async () => {
    const verdict = validVerdict({
      round: 1,
      criteria: [
        { index: 0, criterion: 'a', verdict: 'met', evidence: 'e' },
        { index: 1, criterion: 'b', verdict: 'unmet', evidence: 'missing' },
      ],
    });
    const { envelope, exitCode } = await runAcceptanceEval({
      storyId: 3819,
      epicId: null,
      verdict,
      config,
      emitSignal: false,
      round: 1,
    });
    assert.equal(envelope.decision, 'redraft');
    assert.equal(exitCode, 0);
    assert.equal(envelope.unmetCriteria.length, 1);
    assert.equal(envelope.unmetCriteria[0].index, 1);
  });

  it('maps cap-reached-with-unmet to block with exit 1', async () => {
    const verdict = validVerdict({
      round: 2,
      criteria: [
        { index: 0, criterion: 'a', verdict: 'partial', evidence: 'half' },
      ],
    });
    // Round 2 is derived from the signals ledger (one prior round on
    // disk), not from the verdict's self-reported value.
    const { envelope, exitCode } = await runAcceptanceEval(
      {
        storyId: 3819,
        epicId: null,
        verdict,
        config,
        emitSignal: false,
      },
      {
        resolveRoundFn: () => ({ round: 2, replay: false }),
      },
    );
    assert.equal(envelope.decision, 'block');
    assert.equal(envelope.capReached, true);
    assert.equal(exitCode, 1);
  });

  it('survives a signal-writer failure (best-effort) without failing the gate', async () => {
    const { envelope, exitCode } = await runAcceptanceEval(
      {
        storyId: 3819,
        epicId: null,
        verdict: validVerdict(),
        config,
        emitSignal: true,
      },
      {
        appendSignalFn: async () => {
          throw new Error('disk full');
        },
      },
    );
    assert.equal(envelope.decision, 'proceed');
    assert.equal(exitCode, 0);
    assert.equal(envelope.signalEmitted, false);
  });
});

/**
 * The gate boundary for the "one round = N parallel cluster
 * critics → ONE merged verdict → ONE gate call" contract.
 *
 * These drive the real `runAcceptanceEval` (only the signal writer and the
 * ledger resolver are injected) through the CLI core, so "consumes no round"
 * is asserted where it is actually observable: the round signal that would
 * have been appended is not.
 */
describe('one gate call per round — merged-verdict coverage (Story #4951)', () => {
  const mergedVerdict = (count) =>
    validVerdict({
      storyId: 4951,
      criteria: Array.from({ length: count }, (_, index) => ({
        index,
        criterion: `AC-${index + 1}`,
        verdict: 'met',
        evidence: `acceptance-eval.js covers AC-${index + 1}`,
      })),
    });

  const cliDeps = (verdict, appended) => ({
    readFileSyncImpl: () => JSON.stringify(verdict),
    readVerifyImpl: async () => [],
    resolveConfigImpl: () => ({
      delivery: { acceptanceEval: { maxRounds: 2 } },
    }),
    runAcceptanceEvalImpl: (args) =>
      runAcceptanceEval(args, {
        appendSignalFn: async ({ signal }) => {
          appended.push(signal);
          return true;
        },
        resolveRoundFn: () => ({ round: 1, replay: false }),
      }),
    logger: { info: () => {} },
  });

  it('scores a merged full-coverage verdict normally in one round', async () => {
    const appended = [];
    const envelope = await runAcceptanceEvalCli(
      [
        '--story',
        '4951',
        '--verdict',
        'merged.json',
        '--expected-criteria',
        '4',
      ],
      cliDeps(mergedVerdict(4), appended),
    );
    assert.equal(envelope.decision, 'proceed');
    assert.equal(envelope.totalCriteria, 4);
    assert.equal(envelope.round, 1);
    assert.equal(appended.length, 1, 'exactly one round is consumed');
  });

  it('rejects a partial cluster verdict without advancing the round counter', async () => {
    const appended = [];
    await assert.rejects(
      () =>
        runAcceptanceEvalCli(
          [
            '--story',
            '4951',
            '--verdict',
            'cluster-1.json',
            '--expected-criteria',
            '4',
          ],
          cliDeps(mergedVerdict(2), appended),
        ),
      /verdict covers 2 criteria but the Story's acceptance\[\] count is 4/,
    );
    assert.deepEqual(
      appended,
      [],
      'a refused verdict must append no acceptance-eval signal, so no round is spent',
    );
  });
});

describe('emitted signal conforms to signal-event.schema.json', () => {
  it('the acceptance-eval signal validates against the signal-event schema', async () => {
    const signalValidate = compile('signal-event.schema.json');
    let captured = null;
    await runAcceptanceEval(
      {
        storyId: 3819,
        verdict: validVerdict({ epicId: null }),
        config: {},
        emitSignal: true,
      },
      {
        appendSignalFn: async ({ signal }) => {
          captured = signal;
          return true;
        },
      },
    );
    assert.ok(captured, 'a signal should have been emitted');
    assert.equal(
      signalValidate(captured),
      true,
      JSON.stringify(signalValidate.errors),
    );
    assert.equal(captured.kind, 'acceptance-eval');
  });
});
