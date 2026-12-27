/**
 * The retired-key list and its place in a migration run. The cases over
 * `RETIRED_KEYS` itself are generic: a new entry is covered by them without a
 * test of its own.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';

import { getAgentrcValidator } from '../../../.agents/scripts/lib/config-schema.js';
import { isObject } from '../../../.agents/scripts/lib/json-utils.js';
import { previewMigrations, runMigrations } from '../index.js';
import { RETIRED_KEYS, retireKeys } from '../retired-keys.js';

const ROOT = '/consumer';
const BASE = path.join(ROOT, '.agentrc.json');
const LOCAL = path.join(ROOT, '.agentrc.local.json');

/** A config the installed schema accepts, to set one key at a time on. */
const VALID = {
  project: {
    paths: { agentRoot: '.agents', docsRoot: 'docs', tempRoot: 'temp' },
  },
  github: { owner: 'o', repo: 'r', operatorHandle: '@o' },
};

/** @param {Record<string, object | string>} initial path → config or raw text */
function makeCtx(initial) {
  const files = new Map(
    Object.entries(initial).map(([p, c]) => [
      p,
      typeof c === 'string' ? c : JSON.stringify(c),
    ]),
  );
  const writes = [];
  const fs = {
    readFileSync(file) {
      if (!files.has(file)) throw new Error(`ENOENT: ${file}`);
      return files.get(file);
    },
    writeFileSync(file, contents) {
      writes.push(file);
      files.set(file, contents);
    },
  };
  return {
    ctx: { projectRoot: ROOT, fs },
    raw: (p) => files.get(p),
    read: (p) => JSON.parse(files.get(p)),
    writes,
  };
}

function setPath(config, dotted, value) {
  const segments = dotted.split('.');
  let owner = config;
  for (const segment of segments.slice(0, -1)) {
    if (!isObject(owner[segment])) owner[segment] = {};
    owner = owner[segment];
  }
  owner[segments.at(-1)] = value;
  return config;
}

/** The dotted keys the installed schema refuses by name in `config`. */
function refusedKeys(config) {
  const validate = getAgentrcValidator();
  if (validate(config)) return [];
  return validate.errors
    .map((e) => {
      const key = e.params.additionalProperty ?? e.params.propertyName;
      return key && [...e.instancePath.split('/').slice(1), key].join('.');
    })
    .filter(Boolean);
}

describe('RETIRED_KEYS — every entry', () => {
  for (const { path: key, reason, retiredIn, movedTo } of RETIRED_KEYS) {
    it(`${key} is refused by the installed schema`, () => {
      const config = setPath(structuredClone(VALID), key, 'x');
      const refused = refusedKeys(config);
      assert.ok(
        refused.some((r) => key === r || key.startsWith(`${r}.`)),
        `the schema still accepts ${key}; remove it there first (refused: ${refused})`,
      );
    });

    it(`${key} says why it went, when, and where its value lives now`, () => {
      assert.ok(reason.length > 0);
      assert.match(retiredIn, /^\d+\.\d+\.\d+$/);
      if (!movedTo) return;
      const config = setPath(structuredClone(VALID), movedTo, 'x');
      assert.deepEqual(
        refusedKeys(config),
        [],
        `${movedTo} is not a known key`,
      );
    });
  }

  it('together leave a config the schema refuses nothing in', () => {
    const config = structuredClone(VALID);
    for (const { path: key } of RETIRED_KEYS) {
      // A block already filled by an earlier entry keeps its keys.
      if (!RETIRED_KEYS.some((e) => e.path.startsWith(`${key}.`))) {
        setPath(config, key, 1);
      }
    }
    const h = makeCtx({ [BASE]: config });
    retireKeys({ ctx: h.ctx, keys: RETIRED_KEYS });
    assert.deepEqual(refusedKeys(h.read(BASE)), []);
  });
});

describe('RETIRED_KEYS — the advisory gate (Story #6469)', () => {
  it('strips the three keys from both files, naming what replaces them', () => {
    const ci = {
      autoMerge: 'strict',
      blockOnAdvisoryFailure: false,
      advisoryAllowlist: ['size'],
      rerunAdvisory: 1,
    };
    const h = makeCtx({
      [BASE]: { ...VALID, delivery: { ci } },
      [LOCAL]: { delivery: { ci: { rerunAdvisory: 2 } } },
    });
    const lines = retireKeys({ ctx: h.ctx, keys: RETIRED_KEYS });
    assert.deepEqual(h.read(BASE).delivery, { ci: { autoMerge: 'strict' } });
    assert.deepEqual(h.read(LOCAL).delivery, {});
    assert.equal(lines.length, 4);
    for (const line of lines) assert.match(line, /required checks/);
  });
});

describe('RETIRED_KEYS — the close revalidation keys', () => {
  it('strips the three keys from both files and leaves baseSync alone', () => {
    const close = {
      baseSync: 'on-conflict',
      revalidateAfterBaseSync: 'ci',
      revalidateCiChecks: ['ci'],
      revalidateAlwaysPaths: ['.github/**'],
    };
    const h = makeCtx({
      [BASE]: { ...VALID, delivery: { close } },
      [LOCAL]: { delivery: { close: { revalidateAfterBaseSync: 'full' } } },
    });
    const lines = retireKeys({ ctx: h.ctx, keys: RETIRED_KEYS });
    assert.deepEqual(h.read(BASE).delivery, {
      close: { baseSync: 'on-conflict' },
    });
    assert.deepEqual(h.read(LOCAL).delivery, {});
    assert.equal(lines.length, 4);
    for (const line of lines) assert.match(line, /required checks/);
  });
});

describe('RETIRED_KEYS — the keys of 2.136.0 and 2.148.0', () => {
  it('moves the round limit, strips the rest and reports each entry', () => {
    const h = makeCtx({
      [BASE]: {
        ...VALID,
        delivery: {
          acceptanceEval: { maxRounds: 3 },
          codeReview: { onNoVerdict: 'block', autoFixSeverity: 'high' },
          routing: {
            ceremonyProfile: 'strict',
            agentModels: { 'acceptance-critic': 'opus', auditor: 'sonnet' },
          },
        },
      },
    });
    const lines = retireKeys({ ctx: h.ctx, keys: RETIRED_KEYS });
    assert.deepEqual(h.read(BASE), {
      ...VALID,
      delivery: {
        codeReview: { onNoVerdict: 'block', maxRounds: 3 },
        routing: { agentModels: { auditor: 'sonnet' } },
      },
    });
    assert.equal(getAgentrcValidator()(h.read(BASE)), true);
    assert.deepEqual(lines, [
      'removed .agentrc.json delivery.codeReview.autoFixSeverity = "high"; nothing but its own default read it',
      'moved .agentrc.json delivery.acceptanceEval.maxRounds = 3 to delivery.codeReview.maxRounds',
      'removed .agentrc.json delivery.routing.ceremonyProfile = "strict"; a fresh reviewer now judges every Story',
      'removed .agentrc.json delivery.routing.agentModels.acceptance-critic = "opus"; the role is gone',
    ]);
  });

  it('covers the overlay and prunes what it emptied, never the top-level block', () => {
    const h = makeCtx({
      [BASE]: { delivery: { acceptanceEval: {} } },
      [LOCAL]: {
        delivery: {
          acceptanceEval: { maxRounds: 0 },
          routing: { agentModels: { 'acceptance-critic': 'opus' } },
        },
      },
    });
    retireKeys({ ctx: h.ctx, keys: RETIRED_KEYS });
    assert.deepEqual(h.read(BASE), { delivery: {} });
    assert.deepEqual(h.read(LOCAL), {
      delivery: { codeReview: { maxRounds: 0 } },
    });
  });
});

describe('RETIRED_KEYS — the dispatch keys', () => {
  it('leave both config files, one line each, with qa.environments kept', () => {
    const environments = {
      local: { baseUrl: 'http://localhost:3000' },
    };
    const qa = {
      featureRoot: 'tests/features',
      fixturesManifest: 'tests/fixtures.json',
      environments,
      personas: ['admin'],
    };
    const h = makeCtx({
      [BASE]: {
        ...VALID,
        qa,
        delivery: {
          environments: { box: { target: 'local' } },
          dispatchModels: ['m'],
          routing: { sessionTitles: false },
        },
      },
      [LOCAL]: {
        qa: { environments },
        delivery: { environments: {}, dispatchModels: [] },
      },
    });
    const lines = retireKeys({ ctx: h.ctx, keys: RETIRED_KEYS });
    assert.deepEqual(h.read(BASE), {
      ...VALID,
      qa,
      delivery: { routing: { sessionTitles: false } },
    });
    assert.equal(getAgentrcValidator()(h.read(BASE)), true);
    assert.deepEqual(h.read(LOCAL), { qa: { environments }, delivery: {} });
    assert.deepEqual(
      lines.map((l) => l.split(' = ')[0]),
      [
        'removed .agentrc.json delivery.environments',
        'removed .agentrc.json delivery.dispatchModels',
        'removed .agentrc.local.json delivery.environments',
        'removed .agentrc.local.json delivery.dispatchModels',
      ],
    );
  });
});

describe('RETIRED_KEYS — the refactor stage and the plan-critic model', () => {
  it('strips both keys, keeps every other setting and leaves a valid config', () => {
    const h = makeCtx({
      [BASE]: {
        ...VALID,
        delivery: {
          refactorStage: { enabled: true },
          routing: {
            closeAndLand: false,
            agentModels: { 'plan-critic': 'opus', auditor: 'haiku' },
          },
        },
      },
      [LOCAL]: {
        delivery: { routing: { agentModels: { 'plan-critic': 'sonnet' } } },
      },
    });
    const range = { fromVersion: '99.0.0', toVersion: '99.0.0', ctx: h.ctx };
    const { retired } = runMigrations({ ...range, log: () => {} });
    assert.deepEqual(h.read(BASE), {
      ...VALID,
      delivery: {
        routing: { closeAndLand: false, agentModels: { auditor: 'haiku' } },
      },
    });
    assert.equal(getAgentrcValidator()(h.read(BASE)), true);
    assert.deepEqual(h.read(LOCAL), { delivery: {} });
    assert.equal(retired.length, 3);
  });
});

describe('retireKeys', () => {
  const MOVE = {
    path: 'planning.old.limit',
    movedTo: 'planning.new.limit',
    reason: 'renamed',
    retiredIn: '9.9.0',
  };

  it('never overwrites a value already set at the new path', () => {
    for (const kept of [1, 0, null, false]) {
      const h = makeCtx({
        [BASE]: { planning: { old: { limit: 5 }, new: { limit: kept } } },
      });
      const lines = retireKeys({ ctx: h.ctx, keys: [MOVE] });
      assert.deepEqual(h.read(BASE), { planning: { new: { limit: kept } } });
      assert.deepEqual(lines, [
        `removed .agentrc.json planning.old.limit = 5; planning.new.limit = ${kept} is already set`,
      ]);
    }
  });

  it('keeps a non-block value sitting where the new parent would go', () => {
    const h = makeCtx({ [BASE]: { planning: { old: { limit: 5 }, new: 7 } } });
    retireKeys({ ctx: h.ctx, keys: [MOVE] });
    assert.deepEqual(h.read(BASE), { planning: { new: 7 } });
  });

  it('removes a whole block, and a top-level key', () => {
    const h = makeCtx({
      [BASE]: { legacy: { a: 1 }, planning: { old: { a: 1, b: 2 }, keep: 1 } },
    });
    const gone = (key) => ({ path: key, reason: 'gone', retiredIn: '9.9.0' });
    retireKeys({ ctx: h.ctx, keys: [gone('legacy'), gone('planning.old')] });
    assert.deepEqual(h.read(BASE), { planning: { keep: 1 } });
  });

  it('leaves a file without a retired key byte for byte as it was', () => {
    const odd = '{"planning":{"new":{"limit":1}},\n\n   "delivery": {} }';
    const h = makeCtx({
      [BASE]: odd,
      [LOCAL]: { planning: { old: { limit: 5 } } },
    });
    retireKeys({ ctx: h.ctx, keys: [MOVE] });
    assert.equal(h.raw(BASE), odd);
    assert.deepEqual(h.writes, [LOCAL]);
  });

  it('writes nothing on a second pass, on a dry run, or without a config', () => {
    const h = makeCtx({ [BASE]: { planning: { old: { limit: 5 } } } });
    const dry = retireKeys({ ctx: h.ctx, keys: [MOVE], dryRun: true });
    assert.deepEqual(dry, [
      'would move .agentrc.json planning.old.limit = 5 to planning.new.limit',
    ]);
    assert.deepEqual(h.writes, []);

    retireKeys({ ctx: h.ctx, keys: [MOVE] });
    assert.deepEqual(retireKeys({ ctx: h.ctx, keys: [MOVE] }), []);
    assert.deepEqual(h.writes, [BASE]);
    assert.deepEqual(retireKeys({ ctx: makeCtx({}).ctx, keys: [MOVE] }), []);
    assert.deepEqual(
      retireKeys({ ctx: makeCtx({ [BASE]: '{ nope' }).ctx, keys: [MOVE] }),
      [],
    );
  });
});

describe('runMigrations — the list runs last, whatever the range', () => {
  const stripped = [
    { path: 'planning.old', reason: 'gone', retiredIn: '9.9.0' },
  ];
  /** Derives a new key from the block the list then removes. */
  const derive = {
    version: '9.9.0',
    description: 'derive planning.derived from planning.old',
    detect: ({ fs }) =>
      JSON.parse(fs.readFileSync(BASE)).planning.old !== undefined,
    apply: ({ fs }) => {
      const config = JSON.parse(fs.readFileSync(BASE));
      config.planning.derived = config.planning.old.limit * 2;
      fs.writeFileSync(BASE, JSON.stringify(config));
    },
  };

  it('lets a registered step read a block the list removes', () => {
    const h = makeCtx({ [BASE]: { planning: { old: { limit: 5 } } } });
    const log = [];
    const result = runMigrations({
      fromVersion: '9.8.0',
      toVersion: '9.9.0',
      ctx: h.ctx,
      log: (line) => log.push(line),
      registry: [derive],
      retiredKeys: stripped,
    });
    assert.deepEqual(h.read(BASE), { planning: { derived: 10 } });
    assert.deepEqual(result.applied, ['9.9.0']);
    assert.equal(result.retired.length, 1);
    assert.match(log[0], /migrated 9\.9\.0/);
    assert.match(log[1], /removed \.agentrc\.json planning\.old/);
  });

  it('applies the shipped list on a range that selects no step', () => {
    const h = makeCtx({
      [BASE]: { delivery: { routing: { ceremonyProfile: 'strict' } } },
    });
    const range = { fromVersion: '99.0.0', toVersion: '99.0.0', ctx: h.ctx };
    assert.equal(previewMigrations(range).retired.length, 1);
    assert.deepEqual(h.writes, []);
    runMigrations({ ...range, log: () => {} });
    assert.deepEqual(h.read(BASE), { delivery: {} });
  });

  it('leaves the shipped list out of a run over an injected registry', () => {
    const h = makeCtx({
      [BASE]: { delivery: { routing: { ceremonyProfile: 'strict' } } },
    });
    const result = runMigrations({
      fromVersion: '0.0.0',
      ctx: h.ctx,
      registry: [],
    });
    assert.deepEqual(result, { applied: [], skipped: [], retired: [] });
    assert.deepEqual(h.writes, []);
  });
});
