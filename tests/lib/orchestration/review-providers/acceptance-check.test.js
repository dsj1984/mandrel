/**
 * The acceptance check: one fresh call beside the bug review. Every host call
 * goes through the injected spawn seam, so no CLI is reached; only the cases
 * on what changed since a raise read a repository, a temporary one.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import { gitSpawn } from '../../../../.agents/scripts/lib/git-utils.js';
import { runCodeReview } from '../../../../.agents/scripts/lib/orchestration/code-review.js';
import {
  buildReviewDeposit,
  depositAsComputedReview,
} from '../../../../.agents/scripts/lib/orchestration/review-deposit.js';
import {
  readReviewHistory,
  recordOverriddenIds,
} from '../../../../.agents/scripts/lib/orchestration/review-history.js';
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

  it('AC-9: asks where the gap is, and the id is the criterion alone, as recorded before', async () => {
    const answer = (place) =>
      envelope({
        criteria: [
          { index: 0, verdict: 'unmet', reason: 'r', ...place },
          { index: 1, verdict: 'met', reason: 'r', file: null, line: null },
        ],
      });
    const places = [
      [{}, {}],
      [{ file: null, line: null }, {}],
      [{ file: ' ', line: 3 }, {}],
      [{ file: 'src/a.js', line: 0 }, { file: 'src/a.js' }],
      [
        { file: 'src/a.js', line: 4 },
        { file: 'src/a.js', line: 4 },
      ],
      [
        { file: 'src/b.js', line: 90 },
        { file: 'src/b.js', line: 90 },
      ],
    ];
    for (const [given, kept] of places) {
      const out = await run(TWO, [answer(given)]);
      const [{ file, line, ...finding }] = out.findings;
      assert.deepEqual(
        [file, line],
        [kept.file, kept.line],
        JSON.stringify(given),
      );
      assert.equal(findingId({ ...finding, file, line }), '47be8c349ae0');
      const schema = JSON.parse(
        out.calls[0].args[out.calls[0].args.indexOf('--json-schema') + 1],
      );
      const item = schema.properties.criteria.items;
      assert.equal(item.properties.file.type, 'string');
      assert.equal(item.properties.line.type, 'integer');
      assert.deepEqual(item.required, ['index', 'verdict', 'reason']);
    }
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
    vote = 'confirmed',
    ...extra
  }) {
    const inputs = [];
    const spawnFn = async (_file, _args, { input }) => {
      inputs.push(input);
      return isAcceptance(input)
        ? acceptance
        : envelope({
            verdict: vote,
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
      ...extra,
    }).then((out) => ({ out, inputs, config: resolved }));
  }

  const unmetAt = (place) =>
    envelope({
      criteria: [
        { index: 0, verdict: 'unmet', reason: 'missing', ...place },
        { index: 1, verdict: 'met', reason: 'there' },
      ],
    });
  const TITLE = 'Acceptance criterion not met: GET /a answers 400';
  const listed = (report) => report.split(TITLE).length - 1;

  for (const [name, place] of [
    ['another file', { file: 'src/z.js', line: 80 }],
    ['the same place', { file: 'src/a.js', line: 5 }],
    ['no file', {}],
  ]) {
    it(`AC-11: a criterion raised again at ${name} is listed once and not re-checked`, async () => {
      const first = await review({
        acceptance: unmetAt({ file: 'src/a.js', line: 4 }),
      });
      assert.match(first.out.report, /`src\/a\.js:4`/);
      const again = await review({
        acceptance: unmetAt(place),
        config: first.config,
      });
      assert.equal(again.out.severity.critical, 1);
      assert.equal(again.out.findings.length, 1);
      assert.equal(listed(again.out.report), 1);
      assert.equal(again.out.findings[0].carried, undefined);
      const { runs } = readReviewHistory(7, { config: first.config });
      assert.deepEqual(runs[1].earlierCriticals, [
        { id: runs[0].findings[0].id, status: 'still-open' },
      ]);
      assert.equal(runs[1].findings[0].id, runs[0].findings[0].id);
    });
  }

  it('AC-11: a criterion raised again after an override is listed once, saying why it does not block', async () => {
    const place = { file: 'src/a.js', line: 4 };
    const first = await review({ acceptance: unmetAt(place) });
    const { config } = first;
    recordOverriddenIds(7, [findingId(first.out.findings[0])], { config });
    for (const at of [place, {}]) {
      const { out } = await review({ acceptance: unmetAt(at), config });
      assert.equal(out.halted, false);
      assert.equal(listed(out.report), 1);
      assert.match(out.report, /Not blocking: .*overridden earlier/);
    }
  });

  it('AC-11: a criterion raised again and refuted by the verifier is listed once', async () => {
    const acceptance = unmetAt({ file: 'src/a.js', line: 4 });
    const first = await review({ acceptance });
    const { out } = await review({
      acceptance: unmetAt({ file: 'src/z.js', line: 80 }),
      config: first.config,
      vote: 'refuted',
    });
    assert.equal(out.halted, false);
    assert.equal(listed(out.report), 1);
  });

  it('AC-11: a criterion carried because nobody judged it again is listed once', async () => {
    const first = await review({
      acceptance: unmetAt({ file: 'src/a.js', line: 4 }),
    });
    const later = await review({
      acceptance: verdicts([1, 'met']),
      config: first.config,
    });
    assert.equal(later.out.halted, true);
    assert.equal(listed(later.out.report), 1);
    assert.match(later.out.report, /\*\*still open\*\*/);
  });

  it('AC-12: an unmet criterion blocks although skipPaths matches its file', async () => {
    const { out } = await review({
      acceptance: unmetAt({ file: 'gen/api.js', line: 2 }),
      codeReview: { skipPaths: ['gen/**'] },
    });
    assert.equal(out.halted, true);
    assert.equal(out.findings[0].file, 'gen/api.js');
    assert.doesNotMatch(out.report, /Skipped by/);
  });

  describe('AC-8: what a criterion no longer unmet is recorded as', () => {
    /** Two commits: `origin/main`, then a Story change on `story-7`. */
    function storyRepo() {
      const dir = makeTempDir('acceptance-repo-');
      const git = (...args) => {
        const identity = ['user.name=t', 'user.email=t@example.invalid'];
        const settings = [
          ...identity,
          'core.hooksPath=/dev/null',
          'commit.gpgsign=false',
        ].flatMap((s) => ['-c', s]);
        const out = spawnSync('git', [...settings, ...args], {
          cwd: dir,
          encoding: 'utf8',
        });
        assert.equal(out.status, 0, `git ${args.join(' ')}: ${out.stderr}`);
        return out.stdout.trim();
      };
      const write = (file, text) => {
        fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
        fs.writeFileSync(path.join(dir, file), text);
      };
      const commit = (files) => {
        for (const [file, text] of Object.entries(files)) write(file, text);
        git('add', '.');
        git('commit', '-q', '--allow-empty', '-m', 'c');
        return git('rev-parse', 'HEAD');
      };
      git('init', '-q', '-b', 'main');
      const base = commit({
        'src/a.js': 'base\n',
        'src/other.js': 'base\n',
        'baselines/crap.json': '{}\n',
      });
      git('update-ref', 'refs/remotes/origin/main', base);
      git('checkout', '-q', '-b', 'story-7');
      const raised = commit({
        'src/a.js': 'story\n',
        'src/b.js': 'story\n',
        'baselines/crap.json': '{"n":1}\n',
      });
      /** `origin/main` moves on in `files` and is merged into the Story. */
      const mergeBase = (files) => {
        git('checkout', '-q', 'main');
        git('update-ref', 'refs/remotes/origin/main', commit(files));
        git('checkout', '-q', 'story-7');
        git('merge', '-q', '--no-edit', 'origin/main');
        return git('rev-parse', 'HEAD');
      };
      return { dir, raised, commit, mergeBase };
    }

    /** The status recorded for a criterion raised at `raised`, gone at `next`. */
    async function statusAfter(next, { reRaised = false } = {}) {
      const repo = storyRepo();
      const at = { cwd: repo.dir, gitSpawnFn: gitSpawn };
      const gap = unmetAt({ file: 'src/other.js', line: 1 });
      const first = await review({
        ...at,
        acceptance: gap,
        headRef: repo.raised,
      });
      assert.equal(first.out.halted, true);
      const later = await review({
        ...at,
        acceptance: reRaised ? gap : verdicts([0, 'met'], [1, 'met']),
        headRef: next(repo),
        config: first.config,
        vote: 'refuted',
      });
      assert.equal(later.out.halted, false);
      const [, run] = readReviewHistory(7, { config: first.config }).runs;
      const [{ status }] = run.earlierCriticals;
      if (!reRaised) {
        assert.match(later.out.report, new RegExp(`\\*\\*${status}\\*\\*`));
      }
      return status;
    }

    for (const [name, next, status] of [
      [
        'a file of the Story diff changed',
        ({ commit }) => commit({ 'src/a.js': 'fixed\n' }),
        'fixed',
      ],
      [
        'the Story undid its change to a file',
        ({ commit }) => commit({ 'src/a.js': 'base\n' }),
        'fixed',
      ],
      ['nothing changed', ({ commit }) => commit({}), 'refuted'],
      [
        'only a baseline changed',
        ({ commit }) => commit({ 'baselines/crap.json': '{"n":2}\n' }),
        'refuted',
      ],
      [
        'a base merge touched none of the Story files',
        ({ mergeBase }) => mergeBase({ 'src/other.js': 'moved\n' }),
        'refuted',
      ],
    ]) {
      it(`${status} when ${name}`, async () => {
        assert.equal(await statusAfter(next), status);
      });
    }

    it('fixed as well when the reviewer raises it again and the verifier refutes that', async () => {
      const next = ({ commit }) => commit({ 'src/a.js': 'fixed\n' });
      assert.equal(await statusAfter(next, { reRaised: true }), 'fixed');
    });
  });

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
