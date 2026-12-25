import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { storyReviewSelectionPath } from '../../../.agents/scripts/lib/config/temp-paths.js';
import { getAgentrcValidator } from '../../../.agents/scripts/lib/config-settings-schema.js';
import { runCodeReview } from '../../../.agents/scripts/lib/orchestration/code-review.js';
import {
  buildReviewDeposit,
  computeReviewDiffDigest,
  probeHeldReviewDiff,
} from '../../../.agents/scripts/lib/orchestration/review-deposit.js';
import {
  appendReviewRun,
  readReviewHistory,
  recordOverriddenIds,
} from '../../../.agents/scripts/lib/orchestration/review-history.js';
import { createCodexProvider } from '../../../.agents/scripts/lib/orchestration/review-providers/codex.js';
import { invokeCodexExec } from '../../../.agents/scripts/lib/orchestration/review-providers/codex-cli.js';
import { findingId } from '../../../.agents/scripts/lib/orchestration/review-providers/finding-identity.js';
import { createLlmReviewProviderForStory } from '../../../.agents/scripts/lib/orchestration/review-providers/llm-review-selection.js';
import { createReviewProvider } from '../../../.agents/scripts/lib/orchestration/review-providers/review-provider-factory.js';
import { handleOverriddenReviewBlock } from '../../../.agents/scripts/lib/orchestration/single-story-close/phases/review-override.js';
import { criticalStop } from '../../../.agents/scripts/lib/orchestration/story-handoff/review-cap.js';
import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';

function noopUpsert() {
  return async () => {};
}

function recordingUpsert() {
  const calls = [];
  const fn = async (...args) => {
    calls.push(args);
  };
  return { fn, calls };
}

function fakeAdapter(findings) {
  const calls = [];
  return {
    calls,
    runReview: async (input) => {
      calls.push(input);
      return findings;
    },
  };
}

function baseResolveConfig() {
  return {
    project: { baseBranch: 'main' },
    delivery: { codeReview: { providers: [{ name: 'llm-review' }] } },
  };
}

test('runCodeReview: rejects missing/invalid ticketId', async () => {
  await assert.rejects(
    () => runCodeReview({ provider: {}, headRef: 'story-42' }),
    /ticketId is required/,
  );
  await assert.rejects(
    () =>
      runCodeReview({
        ticketId: 0,
        headRef: 'story-42',
        provider: {},
      }),
    /ticketId is required/,
  );
});

test('runCodeReview: clean run posts the structured comment and reports posted=true', async () => {
  const adapter = fakeAdapter([]);
  const upsert = recordingUpsert();

  const out = await runCodeReview({
    ticketId: 42,
    headRef: 'story-42',
    provider: { kind: 'github' },
    reviewProvider: adapter,
    resolveConfigFn: baseResolveConfig,
    upsertCommentFn: upsert.fn,
  });

  assert.equal(out.status, 'ok');
  assert.equal(out.halted, false);
  assert.equal(out.posted, true);
  assert.equal(out.blockerReason, null);
  assert.deepEqual(out.severity, {
    critical: 0,
    high: 0,
    medium: 0,
    suggestion: 0,
  });
  assert.equal(upsert.calls.length, 1);
  const [provider, ticketId, type, body] = upsert.calls[0];
  assert.deepEqual(provider, { kind: 'github' });
  assert.equal(ticketId, 42);
  assert.equal(type, 'verification-results');
  assert.match(body, /Code Review — Story #42/);
});

test('runCodeReview: passes scope/ticketId/baseRef/headRef to the adapter', async () => {
  const adapter = fakeAdapter([]);
  await runCodeReview({
    ticketId: 42,
    headRef: 'story-42',
    provider: {},
    baseRef: 'develop',
    reviewProvider: adapter,
    resolveConfigFn: baseResolveConfig,
    upsertCommentFn: noopUpsert(),
  });
  assert.equal(adapter.calls.length, 1);
  assert.deepEqual(adapter.calls[0], {
    scope: 'story',
    ticketId: 42,
    baseRef: 'develop',
    headRef: 'story-42',
    labels: [],
    depth: 'standard',
    effort: 'low',
    guidance: null,
    declaredWeakenings: [],
    invokeTimeoutMs: undefined,
    maxChunkChars: undefined,
  });
});

test('runCodeReview: critical findings set halted=true with a reason', async () => {
  const adapter = fakeAdapter([
    {
      severity: 'critical',
      title: 'Low Maintainability',
      body: 'critical body',
    },
    { severity: 'high', title: 'Lint check failed', body: 'high body' },
  ]);
  const out = await runCodeReview({
    ticketId: 42,
    headRef: 'story-42',
    provider: {},
    reviewProvider: adapter,
    resolveConfigFn: baseResolveConfig,
    upsertCommentFn: noopUpsert(),
  });
  assert.equal(out.halted, true);
  assert.equal(out.severity.critical, 1);
  assert.equal(out.severity.high, 1);
  assert.match(out.blockerReason, /1 critical/);
});

test('runCodeReview: defaults baseRef to the REMOTE project.baseBranch when arg is null', async () => {
  const adapter = fakeAdapter([]);
  await runCodeReview({
    ticketId: 7,
    headRef: 'story-7',
    provider: {},
    reviewProvider: adapter,
    resolveConfigFn: () => ({
      project: { baseBranch: 'trunk' },
      delivery: { codeReview: { providers: [{ name: 'llm-review' }] } },
    }),
    upsertCommentFn: noopUpsert(),
  });
  // The bare name resolves to the LOCAL `refs/heads/trunk`,
  // whose drift would be scored as the ticket's own change. A caller that
  // omits a base must inherit the remote-tracking ref instead.
  assert.equal(adapter.calls[0].baseRef, 'origin/trunk');
});

test('runCodeReview: surfaces upsert failure as posted=false but still returns ok', async () => {
  const adapter = fakeAdapter([]);
  const out = await runCodeReview({
    ticketId: 42,
    headRef: 'story-42',
    provider: {},
    reviewProvider: adapter,
    resolveConfigFn: baseResolveConfig,
    upsertCommentFn: async () => {
      throw new Error('network down');
    },
  });
  assert.equal(out.status, 'ok');
  assert.equal(out.posted, false);
});

test('runCodeReview: routes provider name from delivery.codeReview to the factory', async () => {
  const factoryCalls = [];
  const adapter = fakeAdapter([]);
  await runCodeReview({
    ticketId: 42,
    headRef: 'story-42',
    provider: {},
    resolveConfigFn: () => ({
      project: { baseBranch: 'main' },
      delivery: { codeReview: { providers: [{ name: 'llm-review' }] } },
    }),
    createReviewProviderFn: (cfg) => {
      factoryCalls.push(cfg);
      return adapter;
    },
    upsertCommentFn: noopUpsert(),
  });
  assert.equal(factoryCalls.length, 1);
  assert.deepEqual(factoryCalls[0], { providers: [{ name: 'llm-review' }] });
});

test('runCodeReview: the Story’s recorded llm-review delegate reviews, whatever the invoking host', async (t) => {
  const tempRoot = makeTempDir('code-review-selection-');
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  const config = {
    project: { baseBranch: 'main', paths: { tempRoot } },
    delivery: { codeReview: { providers: [{ name: 'llm-review' }] } },
  };
  const record = storyReviewSelectionPath(6332, config);
  fs.mkdirSync(path.dirname(record), { recursive: true });
  fs.writeFileSync(
    record,
    JSON.stringify({
      host: 'codex',
      hostSource: 'MANDREL_HOST',
      delegate: 'codex',
    }),
  );
  const reviewed = [];
  const factoryOpts = [];
  const delegate = (cli) => () => ({
    runReview: async () => {
      reviewed.push(cli);
      return [];
    },
  });
  const out = await runCodeReview({
    ticketId: 6332,
    headRef: 'story-6332',
    provider: {},
    changedFiles: ['a.js'],
    resolveConfigFn: () => config,
    createReviewProviderFn: (cfg, opts) => {
      factoryOpts.push(opts);
      return createReviewProvider(cfg, {
        ...opts,
        inlineRegistry: {
          'llm-review': (o) =>
            createLlmReviewProviderForStory({
              ...o,
              env: { CLAUDECODE: '1' },
              probeClaudeFn: () => true,
              probeCodexFn: () => true,
              createCodeReviewFn: delegate('claude'),
              createCodexFn: delegate('codex'),
            }),
        },
      });
    },
    upsertCommentFn: noopUpsert(),
    deferPost: true,
  });
  assert.equal(out.status, 'ok');
  assert.equal(factoryOpts[0].providerOpts['llm-review'].storyId, 6332);
  assert.deepEqual(reviewed, ['codex']);
});

function groundingRun({ findings, degradations = [], catFile = 0 }) {
  return runCodeReview({
    ticketId: 5904,
    headRef: 'deadbeef',
    provider: {},
    changedFiles: [],
    reviewProvider: {
      runReview: async () => findings,
      getDegradations: () => degradations,
    },
    gitSpawnFn: (_cwd, ...args) =>
      args[0] === 'cat-file'
        ? { status: catFile, stdout: '', stderr: '' }
        : { status: 1, stdout: '', stderr: '' },
    resolveConfigFn: baseResolveConfig,
    upsertCommentFn: noopUpsert(),
    deferPost: true,
  });
}

const PATH_CLAIM = { kind: 'path-absent', path: 'db/0398.sql' };

test('#5904 AC-1/AC-6: a refuted critical does not halt or count toward its provider', async () => {
  const out = await groundingRun({
    findings: [
      {
        severity: 'critical',
        title: 'Missing SQL',
        body: 'b',
        claim: PATH_CLAIM,
        provider: 'llm-review',
      },
      { severity: 'high', title: 'h', body: 'b', provider: 'codex' },
    ],
  });
  assert.equal(out.halted, false);
  assert.equal(out.blockerReason, null);
  assert.equal(out.severity.critical, 0);
  assert.equal(out.severity.suggestion, 1);
  assert.deepEqual(out.criticalByProvider, {});
  assert.equal(out.findings[0].ungrounded, 'git cat-file found db/0398.sql');
  assert.match(
    out.report,
    /Not blocking: ungrounded — git cat-file found db\/0398\.sql/,
  );
});

test('#5904 AC-3/AC-6: a confirmed claim still halts and is attributed per provider', async () => {
  const out = await groundingRun({
    catFile: 128,
    findings: [
      {
        severity: 'critical',
        title: 'Missing SQL',
        body: 'b',
        claim: PATH_CLAIM,
        provider: 'llm-review',
      },
      { severity: 'critical', title: 'Bug', body: 'b', provider: 'codex' },
    ],
  });
  assert.equal(out.halted, true);
  assert.deepEqual(out.criticalByProvider, { 'llm-review': 1, codex: 1 });
});

test('#5904 AC-5: a degradation naming the finding file annotates it without changing severity', async () => {
  const out = await groundingRun({
    findings: [
      { severity: 'critical', title: 'Bug', body: 'b', file: 'src/big.js' },
    ],
    degradations: [
      {
        tool: 'code-review',
        gate: 'codeReview',
        surface: 'model-bug-review',
        reason:
          'src/big.js truncated at 200000 characters: 9 characters not reviewed',
      },
    ],
  });
  assert.equal(out.findings[0].context, 'reviewed-with-truncated-context');
  assert.equal(out.halted, true);
  assert.equal(out.degraded, true);
});

const verdictEnvelope = (verdict) => ({
  status: 0,
  stdout: JSON.stringify({ subtype: 'success', structured_output: verdict }),
  stderr: '',
});

/** Verifier seams whose claude spawn answers `verdict`; records each prompt. */
function stubVerifier(verdict) {
  const prompts = [];
  const seams = {
    probeFn: () => true,
    spawnFn: async (_f, _a, options) => {
      prompts.push(options.input);
      return verdictEnvelope(verdict);
    },
    gitSpawnFn: () => ({ status: 0, stdout: 'a\nb\n', stderr: '' }),
  };
  return { seams, prompts };
}

function verifiedRun(findings, verifier, extra = {}) {
  return runCodeReview({
    ticketId: 5919,
    headRef: 'deadbeef',
    provider: {},
    changedFiles: [],
    reviewProvider: { runReview: async () => findings },
    // An empty diff leaves the class sweep nothing to read.
    gitSpawnFn: (_cwd, verb) => ({
      status: verb === 'diff' ? 0 : 1,
      stdout: '',
      stderr: '',
    }),
    resolveConfigFn: baseResolveConfig,
    upsertCommentFn: noopUpsert(),
    verifier: verifier.seams,
    deferPost: true,
    ...extra,
  });
}

test('#5919 AC-1: a refuted critical renders unverified and does not halt', async () => {
  const verifier = stubVerifier({
    verdict: 'refuted',
    evidence: null,
    reason: 'the null is guarded',
  });
  const out = await verifiedRun(
    [
      {
        severity: 'critical',
        title: 'Bug',
        body: 'b',
        provider: 'code-review',
      },
    ],
    verifier,
  );
  assert.equal(out.halted, false);
  assert.equal(out.blockerReason, null);
  assert.deepEqual(out.criticalByProvider, {});
  assert.equal(out.findings[0].provider, 'code-review');
  assert.equal(out.findings[0].unverified, 'the null is guarded');
  assert.match(out.report, /Not blocking: unverified — the null is guarded/);
  assert.match(
    out.report,
    /Critical verification\*\*: 1 attempted · 0 confirmed · 1 refuted/,
  );
  assert.equal(out.verification.refuted, 1);
});

test('#5919 AC-2: a confirmed critical with evidence at head halts', async () => {
  const verifier = stubVerifier({
    verdict: 'confirmed',
    evidence: { file: 'a.js', line: 1 },
    reason: 'real',
  });
  const out = await verifiedRun(
    [{ severity: 'critical', title: 'Bug', body: 'b' }],
    verifier,
  );
  assert.equal(out.halted, true);
  assert.equal(out.degraded, false);
  assert.equal(out.verification.confirmed, 1);
});

test('#5919 AC-4: only findings still critical after grounding reach the verifier', async () => {
  const verifier = stubVerifier({ verdict: 'refuted', reason: 'x' });
  const out = await verifiedRun(
    [
      {
        severity: 'critical',
        title: 'Grounded away',
        body: 'b',
        claim: { kind: 'path-absent', path: 'db/x.sql' },
      },
      { severity: 'high', title: 'High one', body: 'b' },
      { severity: 'critical', title: 'Kept', body: 'b' },
    ],
    verifier,
    {
      gitSpawnFn: (_cwd, verb) => ({
        status: verb === 'cat-file' || verb === 'rev-parse' ? 0 : 1,
        stdout: '',
        stderr: '',
      }),
    },
  );
  assert.equal(verifier.prompts.length, 1);
  assert.match(verifier.prompts[0], /Kept/);
  assert.equal(out.verification.attempted, 1);
});

test('#5919 AC-3: a verifier error keeps the halt and adds a degradation', async () => {
  const out = await verifiedRun(
    [{ severity: 'critical', title: 'Bug', body: 'b' }],
    { seams: { probeFn: () => false } },
  );
  assert.equal(out.halted, true);
  assert.equal(out.degraded, true);
  assert.equal(out.degradations[0].tool, 'critical-verifier');
  assert.match(out.report, /critical-verification/);
});

test('#5919: an injected review provider without a verifier is scored as returned', async () => {
  const out = await groundingRun({
    findings: [{ severity: 'critical', title: 'Bug', body: 'b' }],
  });
  assert.equal(out.halted, true);
  assert.equal(out.verification.attempted, 0);
  assert.doesNotMatch(out.report, /Critical verification/);
});

function tempDir(t, prefix) {
  const dir = makeTempDir(prefix);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function configWith(codeReview = {}) {
  return () => ({
    project: { baseBranch: 'main' },
    delivery: {
      codeReview: { providers: [{ name: 'llm-review' }], ...codeReview },
    },
  });
}

async function review(adapter, extra = {}) {
  return runCodeReview({
    ticketId: 42,
    headRef: 'story-42',
    baseRef: 'main',
    provider: {},
    changedFiles: [],
    reviewProvider: adapter,
    resolveConfigFn: baseResolveConfig,
    upsertCommentFn: noopUpsert(),
    ...extra,
  });
}

test('guidance: a root REVIEW.md reaches the adapter once; none yields null', async (t) => {
  const cwd = tempDir(t, 'review-guidance-');
  const bare = fakeAdapter([]);
  await review(bare, { cwd });
  assert.equal(bare.calls[0].guidance, null);
  fs.writeFileSync(
    path.join(cwd, 'REVIEW.md'),
    '# Rules\nBound every retry.\n',
  );
  const guided = fakeAdapter([]);
  await review(guided, { cwd });
  assert.equal(guided.calls[0].guidance, '# Rules\nBound every retry.');
});

test('guidance: delivery.codeReview.guidanceFile names the file', async (t) => {
  const cwd = tempDir(t, 'review-guidance-');
  fs.mkdirSync(path.join(cwd, 'docs'));
  fs.writeFileSync(path.join(cwd, 'docs', 'review.md'), 'Custom rules.');
  fs.writeFileSync(path.join(cwd, 'REVIEW.md'), 'Root rules.');
  const adapter = fakeAdapter([]);
  await review(adapter, {
    cwd,
    resolveConfigFn: configWith({ guidanceFile: 'docs/review.md' }),
  });
  assert.equal(adapter.calls[0].guidance, 'Custom rules.');
});

test('AC-2: guidance over 8,000 characters is truncated and records a degradation', async (t) => {
  const cwd = tempDir(t, 'review-guidance-');
  fs.writeFileSync(path.join(cwd, 'REVIEW.md'), 'x'.repeat(8_500));
  const adapter = fakeAdapter([]);
  const out = await review(adapter, { cwd });
  assert.equal(adapter.calls[0].guidance.length, 8_000);
  assert.equal(out.degraded, true);
  const row = out.degradations.find((d) => d.tool === 'review-guidance');
  assert.match(row.reason, /truncated at 8000 characters: 500 characters/);
  assert.match(out.report, /review-guidance/);
});

test('AC-4: a finding on a skipPaths file is dropped before severity is counted, and the report says how many', async () => {
  const adapter = fakeAdapter([
    { severity: 'critical', title: 'gen', body: 'b', file: 'gen/api.js' },
    {
      severity: 'critical',
      title: 'mixed',
      body: 'b',
      file: 'gen/a.js',
      instances: [{ file: 'gen/a.js' }, { file: 'src/a.js', line: 2 }],
    },
    { severity: 'high', title: 'kept', body: 'b', file: 'src/b.js' },
  ]);
  const out = await review(adapter, {
    resolveConfigFn: configWith({ skipPaths: ['gen/**'] }),
  });
  assert.deepEqual(
    out.findings.map((f) => f.title),
    ['mixed', 'kept'],
  );
  assert.equal(out.severity.critical, 1);
  assert.match(out.report, /\*\*Skipped by `skipPaths`\*\*: 1/);
});

function historyOpts(t) {
  const tempRoot = tempDir(t, 'review-history-');
  return { historyDeps: { config: { project: { paths: { tempRoot } } } } };
}

const retryAt = (line, severity = 'critical') => ({
  severity,
  title: 'Unbounded retry',
  body: 'FULL-BODY',
  file: 'src/a.js',
  line,
  class: 'unbounded-retry',
});

test('AC-6: a re-review at a moved head marks the same finding a repeat and renders it collapsed', async (t) => {
  const opts = historyOpts(t);
  const first = await review(fakeAdapter([retryAt(10)]), opts);
  assert.ok(!first.findings[0].repeat);
  assert.match(first.report, /FULL-BODY/);
  const second = await review(fakeAdapter([retryAt(17)]), {
    ...opts,
    headRef: 'story-42-moved',
  });
  assert.equal(second.findings[0].repeat, true);
  assert.doesNotMatch(second.report, /FULL-BODY/);
  assert.match(second.report, /Previously raised \(1\)/);
  const far = await review(fakeAdapter([retryAt(40)]), opts);
  assert.ok(!far.findings[0].repeat, 'outside ±10 lines is a new location');
});

test('AC-7: a repeat of an overridden CRITICAL does not halt; one never overridden still halts', async (t) => {
  const opts = historyOpts(t);
  const first = await review(fakeAdapter([retryAt(10)]), opts);
  assert.equal(first.halted, true);
  const stillBlocking = await review(fakeAdapter([retryAt(12)]), opts);
  assert.equal(stillBlocking.findings[0].repeat, true);
  assert.equal(stillBlocking.halted, true);
  await handleOverriddenReviewBlock({
    provider: {},
    storyId: 42,
    prUrl: 'https://example.test/pr/1',
    prNumber: null,
    criticalCount: 1,
    reason: 'false positive',
    findings: stillBlocking.findings,
    config: opts.historyDeps.config,
    emitFrictionFn: async () => {},
  });
  const afterOverride = await review(fakeAdapter([retryAt(11)]), opts);
  assert.equal(afterOverride.halted, false);
  assert.equal(afterOverride.findings[0].severity, 'suggestion');
  assert.equal(afterOverride.findings[0].ungrounded, 'overridden earlier');
});

const CONFIRMED_AT_HEAD = verdictEnvelope({
  verdict: 'confirmed',
  evidence: { file: 'src/a.js', line: 1 },
  reason: 'still there',
});
const verdictOf = (verdict, reason = 'r') =>
  verdictEnvelope({ verdict, evidence: null, reason });

/**
 * History plus verifier seams; `answers[i]` answers the i-th verifier call
 * (the last repeats). `diffOut` is what `git diff --name-only` prints. The
 * first run is a deep first pass, so it vets each CRITICAL with three calls.
 */
function carryOpts(t, answers, { diffOut = '' } = {}) {
  const prompts = [];
  const opts = {
    ...historyOpts(t),
    verifier: {
      probeFn: () => true,
      spawnFn: async (_f, _a, options) => {
        prompts.push(options.input);
        return answers[Math.min(prompts.length - 1, answers.length - 1)];
      },
      gitSpawnFn: () => ({ status: 0, stdout: 'a\nb\n', stderr: '' }),
    },
    gitSpawnFn: (_cwd, verb) => ({
      status: 0,
      stdout: verb === 'diff' ? diffOut : '',
      stderr: '',
    }),
  };
  return { opts, prompts };
}

const FIRST_PASS = [CONFIRMED_AT_HEAD, CONFIRMED_AT_HEAD, CONFIRMED_AT_HEAD];

const unproven = verdictEnvelope({
  verdict: 'confirmed',
  evidence: { file: 'src/a.js', line: 99 },
  reason: 'r',
});

for (const [name, answer, recheck, calls] of [
  ['confirmed', CONFIRMED_AT_HEAD, 'confirmed', 4],
  ['uncertain', verdictOf('uncertain'), 'uncertain', 4],
  ['an unproven confirmation', unproven, 'uncertain', 4],
  ['an error', { status: 1, stdout: '', stderr: 'boom' }, 'errored', 5],
]) {
  test(`#5974 AC-1: an earlier CRITICAL absent from the next run halts when the re-check returns ${name}`, async (t) => {
    const { opts, prompts } = carryOpts(t, [...FIRST_PASS, answer]);
    const first = await review(fakeAdapter([retryAt(10)]), opts);
    assert.equal(first.halted, true);
    const second = await review(fakeAdapter([]), opts);
    assert.equal(prompts.length, calls, 'an errored re-check runs twice');
    assert.equal(second.halted, true);
    assert.equal(second.severity.critical, 1);
    assert.equal(typeof second.findings[0].carried, 'string');
    assert.equal(second.findings[0].recheck, recheck);
    assert.match(second.report, /Earlier CRITICALs \(1\)/);
    assert.match(second.report, /\*\*still open\*\*/);
    assert.doesNotMatch(second.report, /FULL-BODY/);
    if (name === 'an error' || name === 'an unproven confirmation') {
      assert.match(second.report, /critical-verification/);
    }
  });
}

test('#5974 AC-2: a refuting re-check does not halt, and a later run does not re-check it', async (t) => {
  const { opts, prompts } = carryOpts(t, [
    ...FIRST_PASS,
    verdictOf('refuted', 'guarded now'),
  ]);
  await review(fakeAdapter([retryAt(10)]), opts);
  const second = await review(fakeAdapter([]), opts);
  assert.equal(second.halted, false);
  assert.match(second.report, /\*\*refuted\*\*: guarded now/);
  assert.match(second.report, /No findings/);
  const third = await review(fakeAdapter([]), opts);
  assert.equal(third.halted, false);
  assert.equal(prompts.length, 4);
  assert.match(third.report, /\*\*refuted\*\*/);
});

test('#5974: a refuted earlier CRITICAL whose instance files changed is reported fixed', async (t) => {
  const { opts } = carryOpts(t, [...FIRST_PASS, verdictOf('refuted')], {
    diffOut: 'src/a.js\n',
  });
  await review(fakeAdapter([retryAt(10)]), opts);
  const second = await review(fakeAdapter([]), opts);
  assert.equal(second.halted, false);
  assert.match(second.report, /\*\*fixed\*\*/);
});

test('#5974 AC-3: a CRITICAL refuted when raised, ungrounded, or overridden is never re-checked', async (t) => {
  const refutedOpts = carryOpts(t, [verdictOf('refuted')]);
  const first = await review(fakeAdapter([retryAt(10)]), refutedOpts.opts);
  assert.equal(first.halted, false);
  const after = await review(fakeAdapter([]), refutedOpts.opts);
  assert.equal(after.halted, false);
  assert.equal(refutedOpts.prompts.length, 3);

  const ungrounded = carryOpts(t, [CONFIRMED_AT_HEAD]);
  appendReviewRun(
    42,
    { headSha: 'x', findings: [{ ...retryAt(10), ungrounded: 'gone' }] },
    ungrounded.opts.historyDeps,
  );
  const clean = await review(fakeAdapter([]), ungrounded.opts);
  assert.equal(clean.halted, false);
  assert.equal(ungrounded.prompts.length, 0);

  const overridden = carryOpts(t, [CONFIRMED_AT_HEAD]);
  const halted = await review(fakeAdapter([retryAt(10)]), overridden.opts);
  recordOverriddenIds(42, [findingId(halted.findings[0])], {
    config: overridden.opts.historyDeps.config,
  });
  const cleared = await review(fakeAdapter([]), overridden.opts);
  assert.equal(cleared.halted, false);
  assert.equal(overridden.prompts.length, 3);
  assert.match(cleared.report, /\*\*overridden\*\*/);
});

test('#5974 AC-4: a carried CRITICAL stays open on the next run until an override clears it', async (t) => {
  const { opts, prompts } = carryOpts(t, [CONFIRMED_AT_HEAD]);
  await review(fakeAdapter([retryAt(10)]), opts);
  await review(fakeAdapter([]), opts);
  const third = await review(fakeAdapter([]), opts);
  assert.equal(third.halted, true);
  assert.equal(prompts.length, 5);
  await handleOverriddenReviewBlock({
    provider: {},
    storyId: 42,
    prUrl: 'https://example.test/pr/1',
    prNumber: null,
    criticalCount: 1,
    reason: 'false positive',
    findings: third.findings,
    config: opts.historyDeps.config,
    emitFrictionFn: async () => {},
  });
  const fourth = await review(fakeAdapter([]), opts);
  assert.equal(fourth.halted, false);
  assert.equal(prompts.length, 5);
});

test('#5974 AC-7: a CRITICAL raised again at an overlapping location is not re-checked', async (t) => {
  const { opts, prompts } = carryOpts(t, [CONFIRMED_AT_HEAD]);
  await review(fakeAdapter([retryAt(10)]), opts);
  const second = await review(fakeAdapter([retryAt(14)]), opts);
  assert.equal(second.halted, true);
  assert.equal(second.findings.length, 1);
  assert.equal(second.findings[0].repeat, true);
  assert.equal(prompts.length, 4, 'vetting calls only, no re-check');
  assert.match(second.report, /\*\*still open\*\*/);
});

test('#5974 AC-9: without a history seam an earlier CRITICAL is not carried', async (t) => {
  const { opts } = carryOpts(t, [CONFIRMED_AT_HEAD]);
  await review(fakeAdapter([retryAt(10)]), opts);
  const { historyDeps: _ignored, ...noHistory } = opts;
  const out = await review(fakeAdapter([]), noHistory);
  assert.equal(out.halted, false);
  assert.doesNotMatch(out.report, /Earlier CRITICALs/);
});

test('#5976: the effort resolves from depth once; effortByDepth overrides only its own depth', async () => {
  const efforts = async (codeReview, changedFileCount) => {
    const adapter = fakeAdapter([]);
    await review(adapter, {
      changedFileCount,
      resolveConfigFn: configWith(codeReview),
    });
    const { depth, effort } = adapter.calls[0];
    return [depth, effort];
  };
  assert.deepEqual(await efforts({}, 31), ['deep', 'high']);
  assert.deepEqual(await efforts({}, 20), ['standard', 'low']);
  const config = { effortByDepth: { standard: 'medium' } };
  assert.deepEqual(await efforts(config, 20), ['standard', 'medium']);
  assert.deepEqual(await efforts(config, 31), ['deep', 'high']);
  const deepMax = { effortByDepth: { deep: 'max' } };
  assert.deepEqual(await efforts(deepMax, 31), ['deep', 'max']);
});

test('#6156: invokeTimeoutMs and maxChunkChars ride the review input from config', async () => {
  const inputOf = async (codeReview) => {
    const adapter = fakeAdapter([]);
    await review(adapter, { resolveConfigFn: configWith(codeReview) });
    return adapter.calls[0];
  };
  const set = await inputOf({
    invokeTimeoutMs: 900_000,
    maxChunkChars: 50_000,
  });
  assert.equal(set.invokeTimeoutMs, 900_000);
  assert.equal(set.maxChunkChars, 50_000);
  const unset = await inputOf({});
  assert.equal(unset.invokeTimeoutMs, undefined);
  assert.equal(unset.maxChunkChars, undefined);
});

test('#6156: the config validator accepts both review limits and rejects a bad value', () => {
  const validate = getAgentrcValidator();
  const accepts = (codeReview) =>
    validate({
      project: {
        paths: { agentRoot: '.agents', docsRoot: 'docs', tempRoot: 'temp' },
      },
      delivery: { codeReview },
    });
  assert.ok(accepts({ invokeTimeoutMs: 900_000, maxChunkChars: 60_000 }));
  for (const bad of [
    { invokeTimeoutMs: 59_999 },
    { invokeTimeoutMs: 600_000.5 },
    { maxChunkChars: 19_999 },
    { maxChunkChars: '80000' },
  ]) {
    assert.equal(accepts(bad), false, JSON.stringify(bad));
  }
});

function degradedAdapter(degradations, findings = []) {
  return {
    runReview: async () => findings,
    getDegradations: () => degradations,
  };
}

const row = (kind, reason = `${kind} gap`) => ({
  tool: 'code-review',
  gate: 'codeReview',
  surface: 'model-bug-review',
  kind,
  reason,
});

test('#5982 AC-1: truncated guidance is recorded as context-reduced', async (t) => {
  const cwd = tempDir(t, 'review-guidance-');
  fs.writeFileSync(path.join(cwd, 'REVIEW.md'), 'x'.repeat(8_500));
  const out = await review(fakeAdapter([]), { cwd });
  const guidance = out.degradations.find((d) => d.tool === 'review-guidance');
  assert.equal(guidance.kind, 'context-reduced');
});

test('#5982 AC-4: unset or report onNoVerdict never halts on any degradation kind', async () => {
  for (const codeReview of [{}, { onNoVerdict: 'report' }]) {
    const out = await review(
      degradedAdapter([
        row('verdict-missing'),
        row('coverage-partial'),
        row('context-reduced'),
      ]),
      { resolveConfigFn: configWith(codeReview) },
    );
    assert.equal(out.halted, false);
    assert.equal(out.haltCause, null);
    assert.equal(out.blockerReason, null);
  }
});

test('#5982 AC-5: block halts on verdict-missing or coverage-partial with a no-verdict blocker', async () => {
  for (const kind of ['verdict-missing', 'coverage-partial']) {
    const out = await review(
      degradedAdapter([
        row(kind, 'claude CLI is not logged in (authMethod: none)'),
      ]),
      { resolveConfigFn: configWith({ onNoVerdict: 'block' }) },
    );
    assert.equal(out.halted, true);
    assert.equal(out.haltCause, 'no-verdict');
    assert.match(out.blockerReason, /not logged in/);
    assert.match(out.blockerReason, /claude auth login/);
    assert.match(
      out.blockerReason,
      /node \.agents\/scripts\/story-review-compute\.js --story 42/,
    );
  }
});

test('#5982 AC-5: block names the fix for quota and a skipped provider', async () => {
  const out = await review(
    degradedAdapter([
      row(
        'verdict-missing',
        'the claude CLI account is out of quota (usage limit reached)',
      ),
      {
        ...row('verdict-missing', 'optional provider "llm-review" skipped: x'),
        surface: 'llm-review',
      },
    ]),
    { resolveConfigFn: configWith({ onNoVerdict: 'block' }) },
  );
  assert.match(out.blockerReason, /wait for the usage-limit reset/);
  assert.match(out.blockerReason, /install the `claude` or `codex` CLI/);
});

test('#5982 AC-5: block does not halt on context-reduced alone', async () => {
  const out = await review(degradedAdapter([row('context-reduced')]), {
    resolveConfigFn: configWith({ onNoVerdict: 'block' }),
  });
  assert.equal(out.halted, false);
  assert.equal(out.haltCause, null);
});

test('#5982: a surviving critical wins over a no-verdict halt', async () => {
  const out = await review(
    degradedAdapter(
      [row('verdict-missing')],
      [{ severity: 'critical', title: 'Bug', body: 'b' }],
    ),
    { resolveConfigFn: configWith({ onNoVerdict: 'block' }) },
  );
  assert.equal(out.halted, true);
  assert.equal(out.haltCause, 'critical');
  assert.match(out.blockerReason, /1 critical/);
});

test('#5982 AC-10: the no-verdict blocker carries no account identity', async () => {
  const out = await review(
    degradedAdapter([
      row('verdict-missing', 'claude CLI is not logged in (authMethod: none)'),
    ]),
    { resolveConfigFn: configWith({ onNoVerdict: 'block' }) },
  );
  assert.doesNotMatch(out.blockerReason, /@|org-|Example Org/);
});

function installedConfig() {
  return () => ({
    project: { baseBranch: 'main' },
    delivery: {
      codeReview: { providers: [{ name: 'llm-review' }] },
      handoff: {
        firstChecks: [
          { cmd: 'node', args: ['.agents/scripts/check-comment-citations.js'] },
        ],
      },
    },
  });
}

const citation = (cls, file) => ({
  severity: 'critical',
  title: `cites a ticket in ${file}`,
  body: 'b',
  class: cls,
  file,
  line: 1,
});

test('a citation finding is judged like any other, whether or not the checker is listed', async () => {
  for (const resolveConfigFn of [installedConfig(), baseResolveConfig]) {
    const adapter = fakeAdapter([
      citation('comment-cites-ticket', 'src/a.js'),
      citation('comment-cites-ticket-number', 'src/b.js'),
    ]);
    const out = await review(adapter, {
      resolveConfigFn,
      gitSpawnFn: () => ({ status: 0, stdout: '', stderr: '' }),
    });
    assert.equal(out.halted, true);
    assert.equal(out.severity.critical, 2, 'no class is merged or dropped');
    assert.equal('ownedRules' in adapter.calls[0], false);
    assert.equal('checkerRuns' in out, false);
    assert.doesNotMatch(out.report, /checker/);
  }
});

const SWEPT_DIFF =
  'diff --git a/src/a.js b/src/a.js\n--- a/src/a.js\n+++ b/src/a.js\n@@ -1 +1 @@\n-a\n+b\n';

/**
 * History plus verifier seams whose claude spawn answers a class sweep with
 * `sweep` and every verifier call from `votes` in turn (the last repeats).
 */
function sweepOpts(t, sweep, votes) {
  const calls = { sweep: 0, vote: 0 };
  const opts = {
    ...historyOpts(t),
    verifier: {
      probeFn: () => true,
      spawnFn: async (_f, args) => {
        if (args.join(' ').includes('sweeps')) {
          calls.sweep += 1;
          return verdictEnvelope({ sweeps: sweep });
        }
        calls.vote += 1;
        return votes[Math.min(calls.vote - 1, votes.length - 1)];
      },
      gitSpawnFn: () => ({ status: 0, stdout: 'a\nb\n', stderr: '' }),
    },
    gitSpawnFn: (_cwd, verb) => ({
      status: 0,
      stdout: verb === 'diff' ? SWEPT_DIFF : '',
      stderr: '',
    }),
  };
  return { opts, calls };
}

/** The cap measurement over the review history `opts` recorded. */
function capOf(opts) {
  const ctx = {
    storyId: 42,
    config: {},
    readReviewHistory: () => readReviewHistory(42, opts.historyDeps),
  };
  const result = criticalStop(ctx, { evidencePath: null });
  return { result, round: ctx.reviewRound };
}

test('AC-1: a verified CRITICAL returns the swept locations of its class, and the history records them', async (t) => {
  const { opts, calls } = sweepOpts(
    t,
    [{ finding: 0, locations: [{ file: 'src/b.js', line: 40 }] }],
    [CONFIRMED_AT_HEAD],
  );
  const out = await review(fakeAdapter([retryAt(10)]), opts);
  assert.equal(out.halted, true);
  assert.equal(calls.sweep, 1);
  const expected = [
    { file: 'src/a.js', line: 10 },
    { file: 'src/b.js', line: 40, swept: true },
  ];
  assert.deepEqual(out.findings[0].instances, expected);
  const [stored] = readReviewHistory(42, opts.historyDeps).runs[0].findings;
  assert.deepEqual(stored.instances, expected);
  assert.equal(stored.verified, 'confirmed');

  const again = await review(
    fakeAdapter([{ ...retryAt(44), file: 'src/b.js' }]),
    opts,
  );
  assert.equal(
    again.findings[0].repeat,
    true,
    'a swept location is the same finding',
  );
  assert.equal(findingId(again.findings[0]), stored.id);
  assert.equal(capOf(opts).round.persistent, 2);
});

test('AC-4: a re-raise the verifier left uncertain still halts but adds no survival round', async (t) => {
  const uncertain = verdictOf('uncertain');
  const { opts } = sweepOpts(
    t,
    [],
    [...FIRST_PASS, uncertain, uncertain, uncertain],
  );
  await review(fakeAdapter([retryAt(10)]), opts);
  const second = await review(fakeAdapter([retryAt(12)]), opts);
  assert.equal(second.halted, true);
  assert.equal(second.findings[0].verified, 'unconfirmed');
  const { result, round } = capOf(opts);
  assert.equal(result.stop, 'fix-required');
  assert.equal(result.cause, 'review-critical');
  assert.equal(round.persistent, 1);
});

test('AC-4: a re-raise the verifier confirmed at its head raises the survival count', async (t) => {
  const { opts } = sweepOpts(t, [], [CONFIRMED_AT_HEAD]);
  await review(fakeAdapter([retryAt(10)]), opts);
  await review(fakeAdapter([retryAt(12)]), opts);
  const { result, round } = capOf(opts);
  assert.equal(result.cause, 'review-cap');
  assert.equal(round.persistent, 2);
});

test('AC-5: a re-raise the verifier refuted leaves the open list and restarts its count', async (t) => {
  const { opts } = sweepOpts(
    t,
    [],
    [...FIRST_PASS, verdictOf('refuted', 'guarded now'), CONFIRMED_AT_HEAD],
  );
  await review(fakeAdapter([retryAt(10)]), opts);
  const second = await review(fakeAdapter([retryAt(12)]), opts);
  assert.equal(second.halted, false);
  assert.match(second.report, /\*\*refuted\*\*/);
  await review(fakeAdapter([retryAt(11)]), opts);
  assert.equal(capOf(opts).round.persistent, 1);
});

test('AC-6: with no verifier a re-raise at an overlapping location counts as before', async (t) => {
  const opts = historyOpts(t);
  await review(fakeAdapter([retryAt(10)]), opts);
  const second = await review(fakeAdapter([retryAt(12)]), opts);
  assert.equal(second.findings[0].verified, undefined);
  assert.equal(capOf(opts).round.persistent, 2);
});

const HOST_CRITICAL = {
  severity: 'critical',
  title: 'Null deref',
  body: 'b',
  file: 'src/a.js',
  line: 1,
  category: 'bug',
  class: 'null-deref',
  instances: null,
  claim: null,
};

/** Which pipeline step a CLI call is, read off its prompt. */
function stepOf(prompt = '') {
  if (prompt.includes('every OTHER location')) return 'sweep';
  if (prompt.includes('Decide whether it is a real bug')) return 'verify';
  return 'review';
}

const HOST_ANSWERS = {
  verify: {
    verdict: 'confirmed',
    evidence: { file: 'src/a.js', line: 1, excerpt: 'a' },
    reason: 'still there',
  },
  sweep: {
    sweeps: [{ finding: 0, locations: [{ file: 'src/b.js', line: 3 }] }],
  },
};

/**
 * Two review rounds through a real `llm-review` chain whose host is `host`:
 * round one raises a CRITICAL (verified and swept), round two raises nothing,
 * so the earlier CRITICAL is re-checked. Every CLI call, primary review
 * included, lands in `calls` as `{ file, step }`.
 */
async function hostRounds(t, host, { verifierPresent = true } = {}) {
  const tempRoot = makeTempDir('review-host-rounds-');
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  const config = {
    project: { baseBranch: 'main', paths: { tempRoot } },
    delivery: { codeReview: { providers: [{ name: 'llm-review' }] } },
  };
  const calls = [];
  const probed = [];
  const rounds = [[HOST_CRITICAL], []];
  const spawnFn = async (file, args, options) => {
    const step = stepOf(options.input);
    calls.push({ file, step });
    const payload =
      step === 'review' ? { findings: rounds.shift() } : HOST_ANSWERS[step];
    if (file !== 'codex') {
      return {
        status: 0,
        stdout: JSON.stringify({
          subtype: 'success',
          structured_output: payload,
        }),
        stderr: '',
      };
    }
    fs.writeFileSync(args[args.indexOf('-o') + 1], JSON.stringify(payload));
    return { status: 0, stdout: '', stderr: '' };
  };
  const delegates = {
    createCodexFn: () =>
      createCodexProvider({
        probeFn: () => true,
        invokeFn: (input) =>
          invokeCodexExec(input, { run: spawnFn, tempRoot, cwd: tempRoot }),
      }),
    createCodeReviewFn: () => ({
      runReview: async () => {
        const result = await spawnFn('claude', [], { input: 'review' });
        return JSON.parse(result.stdout).structured_output.findings;
      },
    }),
  };
  const run = () =>
    runCodeReview({
      ticketId: 6382,
      headRef: 'story-6382',
      baseRef: 'main',
      provider: {},
      changedFiles: ['src/a.js'],
      resolveConfigFn: () => config,
      createReviewProviderFn: (cfg, opts) =>
        createReviewProvider(cfg, {
          ...opts,
          inlineRegistry: {
            'llm-review': (o) =>
              createLlmReviewProviderForStory({
                ...o,
                env: { MANDREL_HOST: host },
                probeClaudeFn: () => probed.push('claude') > 0,
                probeCodexFn: () => probed.push('codex') > 0,
                ...delegates,
              }),
          },
        }),
      gitSpawnFn: (_cwd, verb) => ({
        status: 0,
        stdout: verb === 'diff' ? SWEPT_DIFF : '',
        stderr: '',
      }),
      verifier: {
        spawnFn,
        probeFn: () => verifierPresent,
        gitSpawnFn: () => ({ status: 0, stdout: 'a\nb\n', stderr: '' }),
        platform: 'linux',
        tempRoot,
      },
      upsertCommentFn: noopUpsert(),
      deferPost: true,
    });
  const first = await run();
  const second = await run();
  return { first, second, calls, probed };
}

for (const host of ['codex', 'claude']) {
  test(`review host ${host}: the primary review, verifier, class sweep and carried recheck all call only ${host}`, async (t) => {
    const { first, second, calls, probed } = await hostRounds(t, host);
    assert.deepEqual(calls, [
      { file: host, step: 'review' },
      { file: host, step: 'verify' },
      { file: host, step: 'verify' },
      { file: host, step: 'verify' },
      { file: host, step: 'sweep' },
      { file: host, step: 'review' },
      { file: host, step: 'verify' },
    ]);
    assert.deepEqual([...new Set(probed)], [host]);
    assert.equal(first.halted, true);
    assert.equal(first.findings[0].verified, 'confirmed');
    assert.ok(first.findings[0].instances.some((i) => i.swept));
    assert.equal(second.halted, true);
    assert.equal(second.findings[0].recheck, 'confirmed');
  });
}

test('review host codex with its CLI missing for the verifier: CRITICALs stay blocking and claude is never called', async (t) => {
  const { first, second, calls } = await hostRounds(t, 'codex', {
    verifierPresent: false,
  });
  assert.deepEqual(calls, [
    { file: 'codex', step: 'review' },
    { file: 'codex', step: 'review' },
  ]);
  assert.equal(first.halted, true);
  assert.equal(second.halted, true);
  assert.equal(second.findings[0].recheck, 'errored');
  assert.match(first.report, /codex CLI not found on PATH/);
  assert.doesNotMatch(first.report, /claude CLI/);
});

const OLD_ITEM = 'GET /a answers 400';
const NEW_ITEM = 'GET /a answers 422';
const KEPT_ITEM = 'GET /b answers 200';
const titleOf = (item) => `Acceptance criterion not met: ${item}`;

/**
 * Rounds over one history. `round(items, verdicts)` hands the acceptance check
 * `items` and answers one verdict per item (`null` leaves it unjudged); every
 * verifier call confirms unless `vote` says otherwise, so nothing but a
 * withdrawal clears a finding.
 */
function acceptanceRounds(t) {
  const opts = historyOpts(t);
  const round = (
    criteria,
    answers,
    { adapter = fakeAdapter([]), vote = CONFIRMED_AT_HEAD } = {},
  ) =>
    review(adapter, {
      ...opts,
      acceptance: { criteria, waivers: [] },
      gitSpawnFn: () => ({ status: 0, stdout: '', stderr: '' }),
      verifier: {
        probeFn: () => true,
        spawnFn: async (_f, _a, { input }) =>
          input.includes('<criteria>')
            ? verdictEnvelope({
                criteria: answers.flatMap((verdict, index) =>
                  verdict ? [{ index, verdict, reason: 'r' }] : [],
                ),
              })
            : vote,
        gitSpawnFn: () => ({ status: 0, stdout: 'a\nb\n', stderr: '' }),
      },
    });
  const lastOutcomes = () =>
    readReviewHistory(42, opts.historyDeps).runs.at(-1).earlierCriticals;
  return { opts, round, lastOutcomes };
}

test('a reworded item that is met clears the CRITICAL on its old wording, and the report says it was withdrawn', async (t) => {
  const { opts, round, lastOutcomes } = acceptanceRounds(t);
  const first = await round([OLD_ITEM, KEPT_ITEM], ['unmet', 'met']);
  assert.equal(first.halted, true);
  assert.deepEqual(first.acceptanceItems, [OLD_ITEM, KEPT_ITEM]);

  const second = await round([NEW_ITEM, KEPT_ITEM], ['met', 'met']);
  assert.equal(second.halted, false);
  assert.deepEqual(second.findings, []);
  assert.equal(lastOutcomes()[0].status, 'withdrawn');
  assert.deepEqual(readReviewHistory(42, opts.historyDeps).overridden, []);
  assert.match(second.report, /Earlier CRITICALs \(1\)/);
  const line = second.report.split('\n').find((l) => l.includes(OLD_ITEM));
  assert.match(line, /\*\*item withdrawn or reworded\*\*/);
  assert.doesNotMatch(line, /fixed|refuted/);

  const third = await round([NEW_ITEM, KEPT_ITEM], ['met', 'met']);
  assert.equal(third.halted, false);
  assert.match(third.report, /\*\*item withdrawn or reworded\*\*/);
});

test('a reworded item that is not met halts on the new wording alone, and the old rounds count towards no limit', async (t) => {
  const { opts, round } = acceptanceRounds(t);
  await round([OLD_ITEM], ['unmet']);
  await round([OLD_ITEM], ['unmet']);
  assert.equal(capOf(opts).result.cause, 'review-cap');

  const reworded = await round([NEW_ITEM], ['unmet']);
  assert.equal(reworded.halted, true);
  assert.deepEqual(
    reworded.findings.map((f) => f.title),
    [titleOf(NEW_ITEM)],
  );
  const { result, round: counted } = capOf(opts);
  assert.equal(result.cause, 'review-critical');
  assert.match(result.detail, new RegExp(NEW_ITEM));
  assert.doesNotMatch(result.detail, new RegExp(OLD_ITEM));
  assert.deepEqual(
    [counted.round, counted.persistent, counted.stalled],
    [1, 1, 0],
  );
});

for (const [name, items, answers] of [
  ['the Story body cannot be read', null, []],
  ['the Story lists no item', [], []],
  ['the new wording is left unjudged', [NEW_ITEM, KEPT_ITEM], [null, 'met']],
  ['another item is left unjudged', [NEW_ITEM, KEPT_ITEM], ['met', null]],
  ['the check gives no verdict', [NEW_ITEM], []],
]) {
  test(`a CRITICAL on an item is carried forward when ${name}`, async (t) => {
    const { round, lastOutcomes } = acceptanceRounds(t);
    await round([OLD_ITEM, KEPT_ITEM], ['unmet', 'met']);
    const later = await round(items, answers);
    assert.equal(later.halted, true);
    assert.deepEqual(
      later.findings.map((f) => [f.title, typeof f.carried]),
      [[titleOf(OLD_ITEM), 'string']],
    );
    assert.equal(lastOutcomes()[0].status, 'still-open');
  });
}

test('a CRITICAL is carried, not withdrawn, while its item is still listed', async (t) => {
  const { round } = acceptanceRounds(t);
  await round([OLD_ITEM], ['unmet']);
  const later = await round([KEPT_ITEM, OLD_ITEM], ['met', 'met']);
  assert.equal(later.halted, true);
  assert.equal(later.findings[0].title, titleOf(OLD_ITEM));
});

for (const [name, title, items] of [
  ['titled in its own words', 'The 400 path is untested', [KEPT_ITEM]],
  ['titled like an unmet item', titleOf(OLD_ITEM), [KEPT_ITEM]],
  [
    'that the acceptance check raised too',
    titleOf(OLD_ITEM),
    [KEPT_ITEM, OLD_ITEM],
  ],
]) {
  test(`a CRITICAL another reviewer filed under the acceptance category, ${name}, is never withdrawn`, async (t) => {
    const { round, lastOutcomes } = acceptanceRounds(t);
    const bug = {
      severity: 'critical',
      category: 'acceptance',
      provider: 'llm-review',
      title,
      body: 'b',
    };
    await round(items, ['met', 'unmet'], { adapter: fakeAdapter([bug]) });
    const later = await round([NEW_ITEM], ['met']);
    assert.equal(later.halted, true);
    assert.equal(later.findings[0].title, title);
    assert.equal(lastOutcomes()[0].status, 'still-open');
  });
}

/**
 * Handoffs over a diff that never changes: each reuses the held review the
 * probe adopts, else reviews, holds the result and measures the cap.
 */
function unchangedHandoffs(t) {
  const { opts, round } = acceptanceRounds(t);
  const at = {
    cwd: '/nowhere',
    gitSpawnFn: (_cwd, verb) =>
      verb === 'diff'
        ? { status: 0, stdout: SWEPT_DIFF }
        : { status: 0, stdout: 'f'.repeat(40) },
  };
  const diffDigest = computeReviewDiffDigest({
    ...at,
    baseRef: 'origin/main',
    headRef: 'HEAD1',
  });
  let held = null;
  return async (items, answers, seams) => {
    const { deposit } = probeHeldReviewDiff({
      ...at,
      storyId: 42,
      sha: 'HEAD1',
      baseBranch: 'main',
      acceptanceItems: items,
      readDepositFn: () => held,
    });
    if (!deposit) {
      const result = await round(items, answers, seams);
      held = buildReviewDeposit({ storyId: 42, diffDigest, result });
    }
    return {
      reviewed: !deposit,
      halted: held.halted,
      cause: held.halted ? capOf(opts).result.cause : null,
    };
  };
}

test('after a reword whose round left an item unjudged, the next handoff reviews the unchanged diff again and clears it', async (t) => {
  const handoff = unchangedHandoffs(t);
  const items = [NEW_ITEM, KEPT_ITEM];
  await handoff([OLD_ITEM, KEPT_ITEM], ['unmet', 'met']);
  const partial = await handoff(items, [null, 'met'], {
    vote: verdictOf('uncertain'),
  });
  assert.deepEqual(partial, {
    reviewed: true,
    halted: true,
    cause: 'review-critical',
  });
  const clean = { reviewed: true, halted: false, cause: null };
  assert.deepEqual(await handoff(items, ['met', 'met']), clean);
  assert.deepEqual(await handoff(items, ['met', 'met']), {
    ...clean,
    reviewed: false,
  });
});

test('with the items unchanged, a held review is reused: one with an unmet item, and one with an item unjudged', async (t) => {
  for (const answers of [
    ['unmet', 'met'],
    ['unmet', null],
    ['met', null],
  ]) {
    const handoff = unchangedHandoffs(t);
    const items = [OLD_ITEM, KEPT_ITEM];
    const first = await handoff(items, answers);
    assert.equal(first.reviewed, true);
    assert.deepEqual(await handoff(items, ['met', 'met']), {
      ...first,
      reviewed: false,
    });
  }
});

for (const [name, vote, rounds] of [
  ['the verifier confirms the old finding', CONFIRMED_AT_HEAD, 2],
  ['the verifier cannot tell', verdictOf('uncertain'), 8],
]) {
  test(`rounds that keep leaving a reworded item unjudged end at review-cap when ${name}`, async (t) => {
    const handoff = unchangedHandoffs(t);
    await handoff([OLD_ITEM], ['unmet']);
    const seen = [];
    while (seen.at(-1) !== 'review-cap' && seen.length < 12) {
      const next = await handoff([NEW_ITEM], [null], { vote });
      assert.equal(next.reviewed, true);
      seen.push(next.cause);
    }
    assert.equal(seen.length + 1, rounds);
    assert.equal(seen.at(-1), 'review-cap');
    const judged = await handoff([NEW_ITEM], ['met']);
    assert.equal(judged.halted, false, 'a full verdict still clears it');
  });
}
