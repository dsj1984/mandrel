// tests/lib/orchestration/story-close/duplication-close-rescore.test.js
//
// Story #5626 — close re-scores the duplication rows of the files a Story
// changed and commits them UNTAGGED, so the head-vs-base duplication compare
// fails on a real rise instead of reading the same stale row on both sides.
// The AC-1 test drives a real git repo end to end through the ack phase;
// the rest inject git and the refresh so no test scans the real tree.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import * as duplicationKind from '../../../../.agents/scripts/lib/baselines/kinds/duplication.js';
import { gitSync } from '../../../../.agents/scripts/lib/git-utils.js';
import {
  applyTolerance,
  runCompareStage,
} from '../../../../.agents/scripts/lib/orchestration/check-baselines/phases/compare.js';
import { applyRefreshAcknowledgment } from '../../../../.agents/scripts/lib/orchestration/check-baselines/phases/refresh-ack.js';
import { runPreGateSteps } from '../../../../.agents/scripts/lib/orchestration/single-story-close/phases/pre-gate-steps.js';
import {
  applyDuplicationRescore,
  runDuplicationCloseRescore,
  scanDuplicationRescore,
} from '../../../../.agents/scripts/lib/orchestration/story-close/duplication-close-rescore.js';
import { makeTempDir } from '../../../../.agents/scripts/lib/test-temp.js';
import { installStrictCommitMsgHook } from '../../../fixtures/git-fixture.js';

const QUIET = { info: () => {}, warn: () => {} };
const REL = 'baselines/duplication.json';

const row = (p, duplicatedLines, totalLines = 100) => ({
  path: p,
  duplicatedLines,
  totalLines,
  percentage: Number(((duplicatedLines / totalLines) * 100).toFixed(2)),
});

function writeEnvelope(root, rows) {
  fs.mkdirSync(path.join(root, 'baselines'), { recursive: true });
  fs.writeFileSync(
    path.join(root, REL),
    `${JSON.stringify({ kernelVersion: '1.0.0', rows }, null, 2)}\n`,
  );
}

/** A real repo: `main` holds the baseline, `story-7` changes `src/a.js`. */
function realRepo(baseRows) {
  const root = makeTempDir('dup-rescore-');
  const git = (...args) => gitSync(root, ...args);
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('config', 'commit.gpgsign', 'false');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src/a.js'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(root, 'src/b.js'), 'export const b = 1;\n');
  writeEnvelope(root, baseRows);
  git('add', '-A');
  git('commit', '-q', '-m', 'chore: seed');
  git('checkout', '-q', '-b', 'story-7');
  fs.writeFileSync(path.join(root, 'src/a.js'), 'export const a = 2;\n');
  git('commit', '-q', '-am', 'feat: change a');
  return { root, git };
}

function readRows(root) {
  return JSON.parse(fs.readFileSync(path.join(root, REL), 'utf8')).rows;
}

describe('runDuplicationCloseRescore — real git (AC-1)', () => {
  test('a clone added to a changed file is committed untagged and fails the head-vs-base compare', async () => {
    const base = [row('src/a.js', 5), row('src/b.js', 8)];
    const { root, git } = realRepo(base);
    // The whole-tree scan sees a.js gain clones AND b.js drift; only a.js
    // (changed) may be written.
    const out = await runDuplicationCloseRescore({
      cwd: root,
      storyId: 7,
      baseBranch: 'main',
      storyBranch: 'story-7',
      config: {},
      logger: QUIET,
      scorer: () => [row('src/a.js', 20), row('src/b.js', 30)],
    });
    assert.equal(out.committed, true, JSON.stringify(out));
    assert.deepEqual(out.movedPaths, ['src/a.js']);
    assert.equal(out.ran, true);
    assert.equal(out.sha, git('rev-parse', '--short', 'HEAD'));
    assert.deepEqual(
      out.moved.map((m) => m.path),
      out.movedPaths,
    );
    assert.equal(typeof out.partners, 'object');

    const subject = git('log', '-1', '--format=%s');
    assert.doesNotMatch(subject, /baseline-refresh:/);
    assert.match(subject, /^chore\(baselines\): re-score duplication rows/);
    assert.match(git('log', '-1', '--format=%b'), /src\/a\.js: 5% -> 20%/);

    const headRows = readRows(root);
    assert.equal(headRows.find((r) => r.path === 'src/a.js').percentage, 20);
    assert.equal(
      headRows.find((r) => r.path === 'src/b.js').percentage,
      8,
      'an unchanged file keeps its committed row — the nightly owns it',
    );

    // The same compare → tolerance → ack chain `check-baselines` runs.
    const headBaseline = { rows: headRows };
    const tolerance = { kind: 'absolute', value: 1 };
    const cmp = {
      baseRef: 'main',
      baseRead: true,
      basePayload: { rows: base },
      kindModule: duplicationKind,
    };
    const compared = applyTolerance(
      runCompareStage(headBaseline, cmp),
      tolerance,
      duplicationKind,
    );
    assert.deepEqual(
      compared.regressions.map((r) => r.key),
      ['src/a.js'],
    );
    const ack = applyRefreshAcknowledgment('duplication', compared, {
      gateBlock: { tolerance },
      cmp,
      cwd: root,
      env: {},
      headBaseline,
    });
    assert.equal(ack.acknowledged, false, 'untagged — nothing acknowledged');
    assert.equal(ack.compareOutput.regressions.length, 1);
  });

  test('a clone partner of a changed file is re-scored and named in the commit (Story #5702)', async () => {
    // a.js (changed) and b.js (unchanged) shared their only clone; the
    // branch removed it, so the whole-tree scan reports neither file.
    const { root, git } = realRepo([row('src/a.js', 20), row('src/b.js', 20)]);
    const out = await runDuplicationCloseRescore({
      cwd: root,
      storyId: 7,
      baseBranch: 'main',
      storyBranch: 'story-7',
      config: {},
      logger: QUIET,
      scorer: () => [],
    });
    assert.equal(out.committed, true, JSON.stringify(out));
    assert.deepEqual(out.movedPaths.sort(), ['src/a.js', 'src/b.js']);
    assert.deepEqual(readRows(root), []);
    assert.match(git('log', '-1', '--format=%b'), /src\/b\.js: 20% -> none/);
    assert.doesNotMatch(git('log', '-1', '--format=%s'), /baseline-refresh:/);
  });

  test('a lowered row is committed too (both directions), and a re-run is a no-op', async () => {
    const { root, git } = realRepo([row('src/a.js', 20)]);
    const args = {
      cwd: root,
      storyId: 7,
      baseBranch: 'main',
      storyBranch: 'story-7',
      config: {},
      logger: QUIET,
      scorer: () => [],
    };
    const out = await runDuplicationCloseRescore(args);
    assert.equal(out.committed, true);
    assert.deepEqual(readRows(root), []);
    assert.match(git('log', '-1', '--format=%b'), /src\/a\.js: 20% -> none/);
    const again = await runDuplicationCloseRescore(args);
    assert.equal(again.reason, 'unchanged');
  });
});

describe('runDuplicationCloseRescore — commitlint body bound (Story #5859)', () => {
  const DEEP =
    'apps/staff/src/pages/api/v1/finance/training-refund-reviews/[registrationId]/refund.ts';
  const DEEPER = `packages/${'deeply-nested-module/'.repeat(5)}index.js`;

  function strictHookRepo() {
    const root = makeTempDir('dup-rescore-hook-');
    const git = (...args) => gitSync(root, ...args);
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');
    git('config', 'commit.gpgsign', 'false');
    for (const file of [DEEP, DEEPER, 'src/a.js']) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), 'export const v = 1;\n');
    }
    writeEnvelope(root, [row(DEEP, 11), row(DEEPER, 20), row('src/a.js', 5)]);
    git('add', '-A');
    git('commit', '-q', '-m', 'chore: seed');
    git('checkout', '-q', '-b', 'story-7');
    for (const file of [DEEP, DEEPER, 'src/a.js']) {
      fs.writeFileSync(path.join(root, file), 'export const v = 2;\n');
    }
    git('commit', '-q', '-am', 'feat: change all');
    installStrictCommitMsgHook(root);
    return { root, git };
  }

  test('AC-1/AC-5: a deep path commits through a strict hook, every row listed', async () => {
    assert.ok(DEEPER.length > 100);
    const { root, git } = strictHookRepo();
    const out = await runDuplicationCloseRescore({
      cwd: root,
      storyId: 7,
      baseBranch: 'main',
      storyBranch: 'story-7',
      config: {},
      logger: QUIET,
      scorer: () => [],
    });
    assert.equal(out.committed, true, JSON.stringify(out));
    const body = git('log', '-1', '--format=%b');
    for (const line of body.split('\n')) {
      assert.ok(line.length <= 100, `${line.length}: ${line}`);
    }
    assert.match(body, /^- apps\/staff\/.*\/refund\.ts$/m);
    assert.match(body, /^ {2}11% -> none$/m);
    assert.match(body, /^- …\/.*deeply-nested-module\/index\.js$/m);
    assert.match(body, /^- src\/a\.js: 5% -> none$/m);
  });
});

/** A git stub answering the questions the step asks. */
function gitStub({
  branch = 'story-7',
  dirty = '',
  changed = 'src/a.js',
  failOn = null,
} = {}) {
  const calls = [];
  const git = (_cwd, ...args) => {
    calls.push(args);
    const key = args.join(' ');
    if (failOn && key.startsWith(failOn)) throw new Error(`git ${failOn} boom`);
    if (key === 'rev-parse --abbrev-ref HEAD') return branch;
    if (key.startsWith('status --porcelain')) return dirty;
    if (key.startsWith('diff --name-only')) return changed;
    if (key === 'rev-parse --short HEAD') return 'abc1234';
    return '';
  };
  return { git, calls };
}

function stubbed({
  git = gitStub(),
  config = {},
  refreshBaseline,
  baselineRef,
} = {}) {
  const root = makeTempDir('dup-rescore-stub-');
  writeEnvelope(root, [row('src/a.js', 5)]);
  return runDuplicationCloseRescore({
    cwd: root,
    storyId: 7,
    baseBranch: 'main',
    storyBranch: 'story-7',
    baselineRef,
    config,
    logger: QUIET,
    gitSync: git.git,
    refreshBaseline:
      refreshBaseline ??
      (async () => ({ wrote: true, envelope: { rows: [row('src/a.js', 9)] } })),
  });
}

describe('runDuplicationCloseRescore — named skips (AC-2)', () => {
  test('guards: missing context, wrong branch, dirty baseline, nothing scorable changed', async () => {
    assert.equal(
      (await runDuplicationCloseRescore({ logger: QUIET })).reason,
      'missing-context',
    );
    assert.equal(
      (await stubbed({ git: gitStub({ branch: 'main' }) })).reason,
      'wrong-branch',
    );
    assert.equal(
      (await stubbed({ git: gitStub({ dirty: ` M ${REL}` }) })).reason,
      'dirty-tree',
    );
    assert.equal(
      (await stubbed({ git: gitStub({ changed: 'docs/readme.md' }) })).reason,
      'no-changed-files',
    );
  });

  test('a changed .py file is a named skip under jscpd 5, which cannot map python to extensions', async () => {
    const pyOnly = () => gitStub({ changed: 'src/a.py' });
    assert.equal((await stubbed({ git: pyOnly() })).reason, 'no-changed-files');
    const python = {
      delivery: {
        quality: { gates: { duplication: { additionalFormats: ['python'] } } },
      },
    };
    let refreshed = false;
    const result = await stubbed({
      git: pyOnly(),
      config: python,
      refreshBaseline: async () => {
        refreshed = true;
        return { wrote: false };
      },
    });
    assert.match(String(result.reason), /needs jscpd 4/);
    assert.equal(refreshed, false);
  });

  test('a disabled gate skips; an unreadable config is a named skip', async () => {
    const disabled = {
      delivery: { quality: { gates: { duplication: { enabled: false } } } },
    };
    assert.equal((await stubbed({ config: disabled })).reason, 'gate-disabled');
    const hostile = {
      get delivery() {
        throw new Error('bad config');
      },
    };
    assert.match(
      (await stubbed({ config: hostile })).reason,
      /^config-failed: /,
    );
  });

  test('a scorer failure is a named skip', async () => {
    const out = await stubbed({
      refreshBaseline: async () => {
        throw new Error('jscpd exploded');
      },
    });
    assert.equal(out.committed, false);
    assert.equal(out.reason, 'scorer-failed: jscpd exploded');
  });

  test('git failures — status or commit — are named skips, and a rejected commit restores the file', async () => {
    assert.match(
      (await stubbed({ git: gitStub({ failOn: 'status' }) })).reason,
      /^git-failed: /,
    );
    const stub = gitStub({ failOn: 'commit' });
    const out = await stubbed({ git: stub });
    assert.match(out.reason, /^git-failed: git commit boom/);
    assert.ok(
      stub.calls.some((c) => c[0] === 'restore'),
      'the rejected commit must restore the baseline',
    );
  });

  test('scopes the diff on origin/<base> when it exists, three-dot', async () => {
    const stub = gitStub();
    await stubbed({ git: stub });
    const diff = stub.calls.find((c) => c[0] === 'diff');
    assert.ok(diff.includes('origin/main...story-7'), diff.join(' '));
  });
});

describe('runDuplicationCloseRescore — a skipped base sync (Story #6019)', () => {
  const withPartners = (r, partners) => ({ ...r, partners });

  /**
   * `story-7` branches at the merge-base and changes a.js; origin's main then
   * edits a.js's clone partner b.js and its row. The tree still holds the
   * merge-base b.js.
   */
  function onConflictRepo() {
    const base = [row('src/a.js', 5), row('src/b.js', 8)];
    const { root, git } = realRepo(base);
    const mergeBase = git('rev-parse', 'main');
    const origin = makeTempDir('dup-rescore-origin-');
    gitSync(origin, 'init', '-q', '--bare', '-b', 'main');
    git('remote', 'add', 'origin', origin);
    git('push', '-q', 'origin', 'main');
    const peer = makeTempDir('dup-rescore-peer-');
    gitSync(peer, 'clone', '-q', origin, '.');
    gitSync(peer, 'config', 'user.email', 'peer@example.com');
    gitSync(peer, 'config', 'user.name', 'Peer');
    gitSync(peer, 'config', 'commit.gpgsign', 'false');
    fs.writeFileSync(path.join(peer, 'src/b.js'), 'export const b = 9;\n');
    writeEnvelope(peer, [row('src/a.js', 5), row('src/b.js', 2)]);
    gitSync(peer, 'commit', '-q', '-am', 'feat: change b');
    gitSync(peer, 'push', '-q', 'origin', 'main');
    git('fetch', '-q', 'origin');
    return { root, git, base, mergeBase };
  }

  const rescore = (root, baselineRef) =>
    runDuplicationCloseRescore({
      cwd: root,
      storyId: 7,
      baseBranch: 'main',
      storyBranch: 'story-7',
      baselineRef,
      config: {},
      logger: QUIET,
      // The stale tree scores b.js above its merge-base row.
      scorer: () => [
        withPartners(row('src/a.js', 3), ['src/b.js']),
        withPartners(row('src/b.js', 50), ['src/a.js']),
      ],
    });

  /** check-baselines' duplication compare against the merge-base rows. */
  const regressionsOver = (base, headRows) =>
    applyTolerance(
      runCompareStage(
        { rows: headRows },
        {
          baseRef: 'merge-base',
          baseRead: true,
          basePayload: { rows: base },
          kindModule: duplicationKind,
        },
      ),
      { kind: 'absolute', value: 1 },
      duplicationKind,
    ).regressions.map((r) => r.key);

  test('AC-1/AC-2: an incoming clone partner keeps its row and the merge-base compare passes', async () => {
    const { root, base, mergeBase } = onConflictRepo();
    const out = await rescore(root, mergeBase);
    assert.equal(out.committed, true, JSON.stringify(out));
    assert.deepEqual(out.movedPaths, ['src/a.js']);
    const headRows = readRows(root);
    assert.deepEqual(
      headRows.find((r) => r.path === 'src/b.js'),
      base.find((r) => r.path === 'src/b.js'),
    );
    assert.deepEqual(regressionsOver(base, headRows), []);
  });

  test('AC-2: without baselineRef the same fixture rewrites the incoming row and the compare fails', async () => {
    const { root, base } = onConflictRepo();
    const out = await rescore(root, undefined);
    assert.deepEqual(out.movedPaths.sort(), ['src/a.js', 'src/b.js']);
    assert.deepEqual(regressionsOver(base, readRows(root)), ['src/b.js']);
  });

  test('AC-5: a failed incoming-path diff is a named skip that writes nothing', async () => {
    let refreshed = false;
    const out = await stubbed({
      baselineRef: 'f'.repeat(40),
      git: gitStub({ failOn: 'diff --name-only --no-renames' }),
      refreshBaseline: async () => {
        refreshed = true;
        return { wrote: true };
      },
    });
    assert.match(out.reason, /^git-failed: /);
    assert.equal(out.committed, false);
    assert.equal(refreshed, false);
  });

  test('scopes the change set on baselineRef and excludes the incoming paths', async () => {
    const stub = gitStub({ changed: 'src/a.js\nsrc/b.js' });
    const seen = [];
    await stubbed({
      baselineRef: 'mb',
      git: stub,
      refreshBaseline: async (opts) => {
        seen.push(opts);
        return { wrote: false };
      },
    });
    const diffs = stub.calls
      .filter((c) => c[0] === 'diff')
      .map((c) => c.join(' '));
    assert.deepEqual(diffs, [
      'diff --name-only --no-renames mb origin/main',
      'diff --name-only mb...story-7',
    ]);
    assert.deepEqual(seen[0].excludeWriteFiles, ['src/a.js', 'src/b.js']);
  });
});

describe('runPreGateSteps — the two new close steps', () => {
  const ctx = (progress) => ({
    cwd: '/x',
    worktreePath: null,
    storyId: 7,
    baseBranch: 'main',
    storyBranch: 'story-7',
    config: {},
    progress,
    runScopedFormatAutofix: () => ({ committed: false }),
    runBaselineUpwardWriteback: async () => ({ committed: false }),
    runContextBudgetWriteback: () => ({ committed: false }),
  });

  test('runs the duplication re-score then the ratchet shrink and reports both', async () => {
    const lines = [];
    const order = [];
    await runPreGateSteps({
      ...ctx((tag, msg) => lines.push(`${tag} ${msg}`)),
      runDuplicationCloseRescore: async () => {
        order.push('dup');
        return { committed: true, sha: 'aaa', movedPaths: ['src/a.js'] };
      },
      runRatchetShrinkWriteback: () => {
        order.push('ratchet');
        return {
          committed: true,
          sha: 'bbb',
          baselines: ['baselines/cyclomatic.json'],
        };
      },
    });
    assert.deepEqual(order, ['dup', 'ratchet']);
    assert.ok(
      lines.some((l) =>
        /^DUPLICATION ✅ Re-scored 1 duplication row\(s\) \(untagged\) as aaa/.test(
          l,
        ),
      ),
      lines.join('\n'),
    );
    assert.ok(
      lines.some((l) =>
        /^RATCHET ✅ Dropped burnt-down rows from baselines\/cyclomatic\.json as bbb/.test(
          l,
        ),
      ),
      lines.join('\n'),
    );
  });

  test('a throwing step never fails the close (AC-2)', async () => {
    const lines = [];
    await runPreGateSteps({
      ...ctx((tag, msg) => lines.push(`${tag} ${msg}`)),
      runDuplicationCloseRescore: async () => {
        throw new Error('kaboom');
      },
      runRatchetShrinkWriteback: () => ({
        committed: false,
        reason: 'no-shrink',
      }),
    });
    assert.ok(
      lines.some((l) => /^DUPLICATION ⚠️ duplication re-score failed/.test(l)),
    );
    assert.ok(
      lines.some((l) =>
        /^RATCHET ⏭ No ratchet shrink write-back \(no-shrink\)/.test(l),
      ),
    );
  });

  test('a refused commit is a warning naming why, not a ⏭ skip (Story #5859 AC-4)', async (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    t.mock.method(console, 'error', () => {});
    const lines = [];
    await runPreGateSteps({
      ...ctx((tag, msg) => lines.push(`${tag} ${msg}`)),
      runDuplicationCloseRescore: async () => ({
        ran: false,
        committed: false,
        reason:
          'git-failed: commit-refused: commit-msg hook refused it [body-max-line-length]',
      }),
      runRatchetShrinkWriteback: () => ({ committed: false }),
    });
    const dup = lines.filter((l) => l.startsWith('DUPLICATION'));
    assert.equal(dup.length, 1, lines.join('\n'));
    assert.match(
      dup[0],
      /^DUPLICATION ⚠️ No duplication re-score commit \(git-failed: commit-refused: .*\[body-max-line-length\]\)/,
    );
    const warned = [...warn.mock.calls, ...console.error.mock.calls]
      .map((c) => String(c.arguments[0]))
      .filter((m) => /baseline commit refused/.test(m));
    assert.equal(warned.length, 1, 'logged once at warning level');
    assert.match(warned[0], /⚠️ \[DUPLICATION\] .*\[body-max-line-length\]/);
  });

  test('forwards baselineRef to the duplication re-score (Story #6019 AC-3)', async () => {
    const seen = [];
    await runPreGateSteps({
      ...ctx(() => {}),
      baselineRef: 'mb',
      runDuplicationCloseRescore: async (args) => {
        seen.push(args.baselineRef);
        return { committed: false };
      },
      runRatchetShrinkWriteback: () => ({ committed: false }),
    });
    assert.deepEqual(seen, ['mb']);
  });

  test('skips both without a story branch', async () => {
    const lines = [];
    await runPreGateSteps({
      ...ctx((tag, msg) => lines.push(`${tag} ${msg}`)),
      storyBranch: undefined,
    });
    assert.ok(lines.some((l) => l.startsWith('DUPLICATION ⏭')));
    assert.ok(lines.some((l) => l.startsWith('RATCHET ⏭')));
  });
});

describe('runDuplicationCloseRescore — handoff then close (Story #5956)', () => {
  const withPartners = (r, partners) => ({ ...r, partners });
  const rescore = (root, scorer) =>
    runDuplicationCloseRescore({
      cwd: root,
      worktreePath: root,
      storyId: 7,
      baseBranch: 'main',
      storyBranch: 'story-7',
      config: {},
      logger: QUIET,
      scorer,
    });

  test('AC-2/AC-5: the handoff commit is untagged with moved rows and partners; close over the same tree is unchanged and commits nothing', async () => {
    const { root, git } = realRepo([row('src/a.js', 5), row('src/b.js', 8)]);
    const scorer = () => [
      withPartners(row('src/a.js', 20), ['src/b.js']),
      withPartners(row('src/b.js', 8), ['src/a.js']),
    ];
    const handoff = await rescore(root, scorer);
    assert.equal(handoff.committed, true, JSON.stringify(handoff));
    assert.doesNotMatch(git('log', '-1', '--format=%s'), /baseline-refresh:/);
    assert.deepEqual(handoff.moved, [
      { path: 'src/a.js', before: 5, after: 20 },
    ]);
    assert.deepEqual(handoff.partners, {
      'src/a.js': ['src/b.js'],
      'src/b.js': ['src/a.js'],
    });
    assert.ok(
      !readRows(root).some((r) => 'partners' in r),
      'the committed baseline never stores partners',
    );

    const handedOff = git('rev-parse', 'HEAD');
    const close = await rescore(root, scorer);
    assert.equal(close.committed, false);
    assert.equal(close.reason, 'unchanged');
    assert.deepEqual(close.moved, []);
    assert.deepEqual(close.partners['src/a.js'], ['src/b.js']);
    assert.equal(git('rev-parse', 'HEAD'), handedOff, 'HEAD is unmoved');
  });
});

describe('scanDuplicationRescore / applyDuplicationRescore — the split re-score', () => {
  const withPartners = (r, partners) => ({ ...r, partners });
  const scorer = () => [
    withPartners(row('src/a.js', 20), ['src/b.js']),
    withPartners(row('src/b.js', 8), ['src/a.js']),
  ];
  const opts = (root) => ({
    cwd: root,
    worktreePath: root,
    storyId: 7,
    baseBranch: 'main',
    storyBranch: 'story-7',
    config: {},
    logger: QUIET,
    scorer,
  });

  test('AC-2: the scan writes nothing and commits nothing, yet returns the moved rows and partners', async () => {
    const { root, git } = realRepo([row('src/a.js', 5), row('src/b.js', 8)]);
    const head = git('rev-parse', 'HEAD');
    const scan = await scanDuplicationRescore(opts(root));
    assert.equal(git('status', '--porcelain'), '', 'git status stays clean');
    assert.equal(git('rev-parse', 'HEAD'), head, 'HEAD is unmoved');
    assert.equal(scan.head, head);
    assert.equal(scan.changed, true);
    assert.deepEqual(scan.moved, [{ path: 'src/a.js', before: 5, after: 20 }]);
    assert.deepEqual(scan.partners['src/a.js'], ['src/b.js']);

    const applied = await applyDuplicationRescore(scan, opts(root));
    assert.equal(applied.committed, true, JSON.stringify(applied));
    assert.equal(
      readRows(root).find((r) => r.path === 'src/a.js').percentage,
      20,
    );
  });

  test('AC-5: a HEAD that moved since the scan refuses the apply and leaves the baseline as committed', async () => {
    const { root, git } = realRepo([row('src/a.js', 5), row('src/b.js', 8)]);
    const scan = await scanDuplicationRescore(opts(root));
    fs.writeFileSync(path.join(root, 'src/b.js'), 'export const b = 2;\n');
    git('commit', '-q', '-am', 'feat: change b');
    const moved = git('rev-parse', 'HEAD');
    const applied = await applyDuplicationRescore(scan, opts(root));
    assert.equal(applied.committed, false);
    assert.equal(applied.reason, 'head-moved');
    assert.equal(git('rev-parse', 'HEAD'), moved);
    assert.equal(git('status', '--porcelain'), '');
    assert.equal(
      readRows(root).find((r) => r.path === 'src/a.js').percentage,
      5,
    );
  });

  test('a scan skip passes through the apply untouched', async () => {
    const skipped = { ran: false, committed: false, reason: 'gate-disabled' };
    assert.equal(await applyDuplicationRescore(skipped, {}), skipped);
  });
});
