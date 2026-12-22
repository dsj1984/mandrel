/**
 * The acceptance check: one fresh call beside the bug review. Every host call
 * goes through the injected spawn seam; no CLI and no repository is reached.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { runCodeReview } from '../../../../.agents/scripts/lib/orchestration/code-review.js';
import {
  buildReviewDeposit,
  depositAsComputedReview,
} from '../../../../.agents/scripts/lib/orchestration/review-deposit.js';
import { readReviewHistory } from '../../../../.agents/scripts/lib/orchestration/review-history.js';
import { reviewWithAcceptance } from '../../../../.agents/scripts/lib/orchestration/review-providers/acceptance-check.js';
import { createCodeReviewProviderForRegistry } from '../../../../.agents/scripts/lib/orchestration/review-providers/code-review.js';
import { findingId } from '../../../../.agents/scripts/lib/orchestration/review-providers/finding-identity.js';
import { criticalStop } from '../../../../.agents/scripts/lib/orchestration/story-handoff/review-cap.js';
import { makeTempDir } from '../../../../.agents/scripts/lib/test-temp.js';

const envelope = (payload) => ({
  status: 0,
  stdout: JSON.stringify({ subtype: 'success', structured_output: payload }),
  stderr: '',
});
const verdicts = (...pairs) =>
  envelope({
    criteria: pairs.map(([index, verdict]) => ({
      index,
      verdict,
      reason: `${verdict} at src/a.js:2`,
    })),
  });
const reviewInput = { baseRef: 'origin/main', headRef: 'HEAD1', ticketId: 7 };

/** The check's half of a review that found no bug. */
const check = async ({ opts }) =>
  (await reviewWithAcceptance({ review: async () => [], reviewInput, opts }))
    .accepted;

function run(acceptance, answers, seams = {}) {
  const calls = [];
  const spawnFn = async (file, args, options) => {
    calls.push({ file, args, options });
    return answers[Math.min(calls.length, answers.length) - 1];
  };
  return check({
    opts: {
      acceptance,
      cwd: '/repo',
      verifier: { spawnFn, probeFn: () => true, platform: 'linux', ...seams },
    },
  }).then((out) => ({ ...out, calls }));
}

const TWO = {
  criteria: ['GET /a answers 400', 'GET /a answers 401'],
  waivers: [],
};

describe('the acceptance check', () => {
  it('raises one CRITICAL per unmet item, with ids that differ even by a digit', async () => {
    const out = await run(TWO, [verdicts([0, 'unmet'], [1, 'unmet'])]);
    assert.equal(out.calls.length, 1);
    assert.deepEqual(
      out.findings.map((f) => [f.severity, f.title, f.class]),
      [
        [
          'critical',
          'Acceptance criterion not met: GET /a answers 400',
          undefined,
        ],
        [
          'critical',
          'Acceptance criterion not met: GET /a answers 401',
          undefined,
        ],
      ],
    );
    assert.notEqual(findingId(out.findings[0]), findingId(out.findings[1]));
    assert.deepEqual(out.tally, { total: 2, met: 0, unmet: 2, unjudged: 0 });
    assert.deepEqual(out.degradations, []);
  });

  it('reads the repository read-only and is given criteria, refs and waivers as claims', async () => {
    const out = await run(
      { ...TWO, waivers: [{ command: 'npm run e2e', reason: 'no browser' }] },
      [verdicts([0, 'met'], [1, 'met'])],
    );
    const [{ file, args, options }] = out.calls;
    assert.equal(file, 'claude');
    assert.ok(args.includes('Bash(git show:*)'));
    assert.ok(!args.some((a) => /Edit|Write/.test(a)));
    assert.equal(options.cwd, '/repo');
    assert.match(options.input, /origin\/main\.\.\.HEAD1/);
    assert.match(options.input, /GET \/a answers 401/);
    assert.match(
      options.input,
      /claim to check, not proof.*\n- npm run e2e: no browser/,
    );
    assert.deepEqual(out.findings, []);
  });

  it('degrades an item left unjudged, and a run with no answers at all', async () => {
    const partial = await run(TWO, [verdicts([0, 'met'])]);
    assert.deepEqual(
      partial.degradations.map((d) => [d.kind, d.reason]),
      [['coverage-partial', 'no verdict for acceptance item(s) 2 of 2']],
    );
    assert.deepEqual(partial.tally, {
      total: 2,
      met: 1,
      unmet: 0,
      unjudged: 1,
    });
    const none = await run(TWO, [verdicts()]);
    assert.equal(none.degradations[0].kind, 'verdict-missing');
  });

  it('retries once, then records the missing verdict', async () => {
    const failed = { status: 1, stdout: '', stderr: 'boom' };
    const healed = await run(TWO, [failed, verdicts([0, 'met'], [1, 'met'])]);
    assert.equal(healed.calls.length, 2);
    assert.deepEqual(healed.degradations, []);
    const dead = await run(TWO, [failed]);
    assert.equal(dead.calls.length, 2);
    assert.deepEqual(dead.findings, []);
    assert.equal(dead.degradations[0].kind, 'verdict-missing');
    assert.match(dead.degradations[0].reason, /boom/);
    assert.equal(dead.tally, null);
    const garbled = await run(TWO, [{ status: 0, stdout: 'x', stderr: '' }]);
    assert.match(garbled.degradations[0].reason, /did not parse/);
  });

  it('an unreadable body or an empty list is reported and never blocks', async () => {
    for (const criteria of [null, []]) {
      const out = await run({ criteria, waivers: [] }, []);
      assert.equal(out.calls.length, 0);
      assert.equal(out.degradations[0].kind, 'context-reduced');
    }
  });

  it('is skipped when nothing was handed over, or for an injected provider', async () => {
    assert.deepEqual((await run(undefined, [])).degradations, []);
    const injected = await check({
      opts: { acceptance: TWO, reviewProvider: {} },
    });
    assert.deepEqual(injected, { findings: [], degradations: [], tally: null });
  });
});

describe('the acceptance check inside the review', () => {
  const isAcceptance = (input) => input.includes('<criteria>');
  const isSweep = (input) => input.includes('<defects>');

  /** `acceptance` answers the check; any other host call is a verifier. */
  function review({
    acceptance,
    reviewProvider = { runReview: async () => [] },
    verifier = {},
    codeReview = {},
    config = { project: { paths: { tempRoot: makeTempDir('acceptance-') } } },
  }) {
    const inputs = [];
    const spawnFn = async (_file, _args, { input }) => {
      inputs.push(input);
      return isAcceptance(input)
        ? acceptance
        : envelope({
            verdict: 'confirmed',
            evidence: { file: 'src/a.js', line: 1 },
            reason: 'missing',
          });
    };
    const resolved = {
      ...config,
      project: { baseBranch: 'main', ...config.project },
      delivery: { codeReview },
    };
    return runCodeReview({
      ticketId: 7,
      headRef: 'HEAD1',
      baseRef: 'origin/main',
      deferPost: true,
      provider: null,
      changedFiles: ['src/a.js'],
      acceptance: TWO,
      reviewProvider,
      verifier: {
        spawnFn,
        probeFn: () => true,
        platform: 'linux',
        ...verifier,
      },
      gitSpawnFn: () => ({ status: 0, stdout: 'a\n', stderr: '' }),
      historyDeps: { config: resolved },
      resolveConfigFn: () => resolved,
    }).then((out) => ({ out, inputs, config: resolved }));
  }

  it('an unmet item halts, is verified as a criterion and is never swept', async () => {
    const { out, inputs, config } = await review({
      acceptance: verdicts([0, 'unmet'], [1, 'met']),
    });
    assert.equal(out.halted, true);
    assert.equal(out.haltCause, 'critical');
    assert.deepEqual(out.criticalByProvider, { 'acceptance-check': 1 });
    assert.equal(inputs.filter(isSweep).length, 0);
    const votes = inputs.filter((i) => i.includes('<finding>'));
    assert.ok(votes.length > 0);
    assert.match(votes[0], /criterion in its title is unmet at `HEAD1`/);
    const [recorded] = readReviewHistory(7, { config }).runs[0].findings;
    assert.equal(recorded.category, 'acceptance');
    assert.equal(recorded.verified, 'confirmed');
  });

  it('a clean check is counted in the report, the result and its deposit', async () => {
    const { out } = await review({
      acceptance: verdicts([0, 'met'], [1, 'met']),
    });
    const tally = { total: 2, met: 2, unmet: 0, unjudged: 0 };
    assert.deepEqual(out.acceptance, tally);
    assert.match(
      out.report,
      /\*\*Acceptance\*\*: 2 of 2 met · 0 unmet · 0 unjudged/,
    );
    const deposit = buildReviewDeposit({ storyId: 7, result: out });
    assert.deepEqual(depositAsComputedReview(deposit).result.acceptance, tally);
    const { acceptance: _, ...older } = deposit;
    assert.equal(depositAsComputedReview(older).result.acceptance, null);
  });

  it('counts toward the round cap across runs, one id throughout', async () => {
    const first = await review({
      acceptance: verdicts([0, 'unmet'], [1, 'met']),
      codeReview: { maxRounds: 2 },
    });
    const again = await review({
      acceptance: verdicts([0, 'unmet'], [1, 'met']),
      codeReview: { maxRounds: 2 },
      config: first.config,
    });
    assert.equal(
      again.out.findings.filter((f) => f.severity === 'critical').length,
      1,
    );
    const stop = criticalStop(
      {
        storyId: 7,
        config: first.config,
        readReviewHistory,
      },
      again.out,
      { evidencePath: null },
    );
    assert.equal(stop.stop, 'blocked');
    assert.match(stop.detail, /survived 2 rounds.*codeReview\.maxRounds/);
  });

  it('an item met in a later run is rechecked as a criterion and settles', async () => {
    const first = await review({
      acceptance: verdicts([0, 'unmet'], [1, 'met']),
    });
    const inputs = [];
    const later = await review({
      acceptance: verdicts([0, 'met'], [1, 'met']),
      config: first.config,
      verifier: {
        spawnFn: async (_f, _a, { input }) => {
          inputs.push(input);
          return isAcceptance(input)
            ? verdicts([0, 'met'], [1, 'met'])
            : envelope({ verdict: 'refuted', evidence: null, reason: 'there' });
        },
      },
    });
    assert.equal(later.out.halted, false);
    assert.match(
      inputs.find((i) => i.includes('<finding>')),
      /criterion in its title is unmet/,
    );
  });

  it('a chunked diff is judged once, for the whole change', async () => {
    const section = (n) =>
      `diff --git a/src/f${n}.js b/src/f${n}.js\n+++ b/src/f${n}.js\n@@ -0,0 +1 @@\n+${'x'.repeat(15_000)}\n`;
    let reviewed = 0;
    const reviewProvider = createCodeReviewProviderForRegistry({
      probeFn: () => true,
      platform: 'linux',
      gitSpawnFn: (_cwd, verb) =>
        verb === 'diff'
          ? { status: 0, stdout: [1, 2, 3].map(section).join(''), stderr: '' }
          : { status: 1, stdout: '', stderr: '' },
      authSpawnFn: async () => ({
        status: 0,
        stdout: JSON.stringify({ loggedIn: true, authMethod: 'x' }),
        stderr: '',
      }),
      spawnFn: async () => {
        reviewed += 1;
        return envelope({ findings: [] });
      },
    });
    const { inputs } = await review({
      acceptance: verdicts([0, 'met'], [1, 'met']),
      reviewProvider,
      codeReview: { maxChunkChars: 20_000 },
    });
    assert.ok(reviewed > 1, 'the bug review was chunked');
    assert.equal(inputs.filter(isAcceptance).length, 1);
  });

  it('with no CLI the missing check is recorded, and onNoVerdict decides the halt', async () => {
    const verifier = { probeFn: () => false };
    const report = await review({ verifier });
    assert.equal(report.out.halted, false);
    assert.equal(report.out.degradations[0].surface, 'acceptance');
    assert.equal(report.out.degradations[0].kind, 'verdict-missing');
    const block = await review({
      verifier,
      codeReview: { onNoVerdict: 'block' },
    });
    assert.equal(block.out.haltCause, 'no-verdict');
    assert.match(block.out.blockerReason, /CLI not found on PATH — install/);
  });

  it('a throwing bug review still waits for the acceptance call', async () => {
    let settled = false;
    await assert.rejects(
      review({
        reviewProvider: {
          runReview: async () => {
            throw new Error('provider down');
          },
        },
        verifier: {
          spawnFn: async () => {
            await new Promise((resolve) => setImmediate(resolve));
            settled = true;
            return verdicts([0, 'met'], [1, 'met']);
          },
        },
      }),
      /provider down/,
    );
    assert.equal(settled, true);
  });
});
