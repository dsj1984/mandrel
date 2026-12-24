import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { syncBranchFromBase } from '../../../.agents/scripts/lib/git/sync-from-base.js';
import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';
import { seedGitIdentity } from '../../fixtures/git-fixture.js';

function makeFakeRunners({
  fetchStatus = 0,
  fetchStderr = '',
  originAlreadyMergedStatus = 1,
  headBehindOriginStatus = 0,
  mergeStatus = 0,
  mergeStderr = '',
  unmergedStdout = '',
  revParseStatus = 0,
  revParseStdout = 'pre1234\n',
  changedStatus = 0,
  changedStdout = '',
} = {}) {
  const calls = [];
  const gitFetchWithRetry = async (cwd, ...args) => {
    calls.push({ tool: 'fetch', cwd, args });
    return {
      status: fetchStatus,
      stdout: '',
      stderr: fetchStderr,
      attempts: 1,
    };
  };
  const gitSpawn = (cwd, ...args) => {
    calls.push({ tool: 'spawn', cwd, args });
    if (args[0] === 'merge-base' && args[1] === '--is-ancestor') {
      const isOriginAlreadyMergedProbe = args[2].startsWith('origin/');
      const status = isOriginAlreadyMergedProbe
        ? originAlreadyMergedStatus
        : headBehindOriginStatus;
      return { status, stdout: '', stderr: '' };
    }
    if (args[0] === 'merge' && args[1] === '--no-edit') {
      return { status: mergeStatus, stdout: '', stderr: mergeStderr };
    }
    if (args[0] === 'merge' && args[1] === '--abort') {
      return { status: 0, stdout: '', stderr: '' };
    }
    if (args[0] === 'rev-parse') {
      return { status: revParseStatus, stdout: revParseStdout, stderr: '' };
    }
    if (args[0] === 'diff' && args[1] === '--name-only') {
      // Two distinct probes share this verb: the conflict list
      // (`--diff-filter=U`) and the "what did the sync bring in"
      // range diff (`<preMergeHead> HEAD`).
      return args.includes('--diff-filter=U')
        ? { status: 0, stdout: unmergedStdout, stderr: '' }
        : { status: changedStatus, stdout: changedStdout, stderr: '' };
    }
    return { status: 0, stdout: '', stderr: '' };
  };
  return { gitFetchWithRetry, gitSpawn, calls };
}

test('syncBranchFromBase: throws on missing cwd', async () => {
  await assert.rejects(
    () => syncBranchFromBase({ baseBranch: 'main' }),
    /cwd must be a non-empty string/,
  );
});

test('syncBranchFromBase: throws on missing baseBranch', async () => {
  await assert.rejects(
    () => syncBranchFromBase({ cwd: '/repo' }),
    /baseBranch must be a non-empty string/,
  );
});

test('syncBranchFromBase: no-op when origin already merged into HEAD', async () => {
  const runners = makeFakeRunners({ originAlreadyMergedStatus: 0 });
  const out = await syncBranchFromBase({
    cwd: '/repo',
    baseBranch: 'main',
    ...runners,
  });
  assert.equal(out.synced, true);
  assert.equal(out.kind, 'noop-already-current');
  assert.equal(
    runners.calls.find((c) => c.args[0] === 'merge'),
    undefined,
  );
});

test('syncBranchFromBase: fast-forward when HEAD is an ancestor of origin', async () => {
  const runners = makeFakeRunners({
    originAlreadyMergedStatus: 1,
    headBehindOriginStatus: 0,
    mergeStatus: 0,
  });
  const out = await syncBranchFromBase({
    cwd: '/repo',
    baseBranch: 'main',
    ...runners,
  });
  assert.equal(out.synced, true);
  assert.equal(out.kind, 'fast-forward');
});

test('syncBranchFromBase: merge-commit when neither side is an ancestor', async () => {
  const runners = makeFakeRunners({
    originAlreadyMergedStatus: 1,
    headBehindOriginStatus: 1,
    mergeStatus: 0,
  });
  const out = await syncBranchFromBase({
    cwd: '/repo',
    baseBranch: 'main',
    ...runners,
  });
  assert.equal(out.synced, true);
  assert.equal(out.kind, 'merge-commit');
});

test('syncBranchFromBase: fetch failure surfaces as fetch-failed', async () => {
  const runners = makeFakeRunners({
    fetchStatus: 1,
    fetchStderr: 'fatal: unable to access',
  });
  const out = await syncBranchFromBase({
    cwd: '/repo',
    baseBranch: 'main',
    ...runners,
    sleepFn: async () => {},
  });
  assert.equal(out.synced, false);
  assert.equal(out.kind, 'fetch-failed');
  assert.match(out.stderr, /unable to access/);
  // A transport-class failure is retried before it settles.
  assert.equal(runners.calls.filter((c) => c.tool === 'fetch').length, 3);
  assert.equal(
    runners.calls.find((c) => c.args[0] === 'merge-base'),
    undefined,
  );
});

test('AC-4: a fetch that fails once with a connection error and then succeeds syncs', async () => {
  const runners = makeFakeRunners({ originAlreadyMergedStatus: 0 });
  const answers = [
    {
      status: 128,
      stdout: '',
      stderr: 'fatal: unable to access: Could not resolve host: github.com',
    },
    { status: 0, stdout: '', stderr: '' },
  ];
  let fetches = 0;
  const sleeps = [];
  const out = await syncBranchFromBase({
    cwd: '/repo',
    baseBranch: 'main',
    ...runners,
    gitFetchWithRetry: async () => answers[fetches++],
    sleepFn: async (ms) => sleeps.push(ms),
  });
  assert.equal(out.synced, true);
  assert.notEqual(out.kind, 'fetch-failed');
  assert.equal(fetches, 2);
  assert.deepEqual(sleeps, [2000]);
});

test('syncBranchFromBase: a fetch refused for permission is not retried', async () => {
  const runners = makeFakeRunners({
    fetchStatus: 128,
    fetchStderr: 'remote: Permission to o/r.git denied to bot.',
  });
  const out = await syncBranchFromBase({
    cwd: '/repo',
    baseBranch: 'main',
    ...runners,
    sleepFn: async () => assert.fail('a permission refusal is never retried'),
  });
  assert.equal(out.kind, 'fetch-failed');
  assert.equal(runners.calls.filter((c) => c.tool === 'fetch').length, 1);
});

test('syncBranchFromBase: conflict produces conflict envelope and aborts merge', async () => {
  const runners = makeFakeRunners({
    originAlreadyMergedStatus: 1,
    headBehindOriginStatus: 1,
    mergeStatus: 1,
    mergeStderr: 'CONFLICT (content): Merge conflict in src/foo.js',
    unmergedStdout: 'src/foo.js\nsrc/bar.js\n',
  });
  const out = await syncBranchFromBase({
    cwd: '/repo',
    baseBranch: 'main',
    ...runners,
  });
  assert.equal(out.synced, false);
  assert.equal(out.kind, 'conflict');
  assert.deepEqual(out.conflictFiles, ['src/foo.js', 'src/bar.js']);
  const abort = runners.calls.find(
    (c) => c.args[0] === 'merge' && c.args[1] === '--abort',
  );
  assert.ok(abort, 'merge --abort must be invoked on conflict');
});

test('syncBranchFromBase: merge-failed when non-zero merge has no parseable conflict list', async () => {
  const runners = makeFakeRunners({
    originAlreadyMergedStatus: 1,
    headBehindOriginStatus: 1,
    mergeStatus: 1,
    mergeStderr: 'error: something else broke',
    unmergedStdout: '',
  });
  const out = await syncBranchFromBase({
    cwd: '/repo',
    baseBranch: 'main',
    ...runners,
  });
  assert.equal(out.synced, false);
  assert.equal(out.kind, 'merge-failed');
  assert.match(out.stderr, /something else broke/);
});

test('syncBranchFromBase: log callback is invoked with (tag, message)', async () => {
  const runners = makeFakeRunners({ originAlreadyMergedStatus: 0 });
  const logs = [];
  await syncBranchFromBase({
    cwd: '/repo',
    baseBranch: 'main',
    log: (tag, msg) => logs.push({ tag, msg }),
    ...runners,
  });
  assert.ok(logs.length >= 1);
  assert.equal(logs[0].tag, 'SYNC');
});

test('syncBranchFromBase: noop reports an empty changedPaths', async () => {
  const runners = makeFakeRunners({ originAlreadyMergedStatus: 0 });
  const out = await syncBranchFromBase({
    cwd: '/repo',
    baseBranch: 'main',
    ...runners,
  });
  assert.deepEqual(out.changedPaths, []);
  // A no-op never touched the tree, so it never even asks what changed.
  assert.equal(
    runners.calls.find((c) => c.args[0] === 'rev-parse'),
    undefined,
  );
});

test('syncBranchFromBase: a merge-commit reports the tracked paths it brought in', async () => {
  const runners = makeFakeRunners({
    originAlreadyMergedStatus: 1,
    headBehindOriginStatus: 1,
    mergeStatus: 0,
    changedStdout: 'lib/a.js\nbaselines/crap.json\n',
  });
  const out = await syncBranchFromBase({
    cwd: '/repo',
    baseBranch: 'main',
    ...runners,
  });
  assert.equal(out.kind, 'merge-commit');
  assert.deepEqual(out.changedPaths, ['lib/a.js', 'baselines/crap.json']);
  // The range is pinned to the PRE-merge HEAD, read before `git merge` ran.
  const rangeDiff = runners.calls.find(
    (c) => c.args[0] === 'diff' && c.args.includes('pre1234'),
  );
  assert.ok(rangeDiff, 'diffs against the pre-merge HEAD');
  assert.deepEqual(rangeDiff.args, ['diff', '--name-only', 'pre1234', 'HEAD']);
  // The pre-merge HEAD is the credited commit close's delta keys on.
  assert.equal(out.preSyncHead, 'pre1234');
});

test('syncBranchFromBase: a fast-forward reports its paths too', async () => {
  const runners = makeFakeRunners({
    originAlreadyMergedStatus: 1,
    headBehindOriginStatus: 0,
    mergeStatus: 0,
    changedStdout: 'docs/CHANGELOG.md\n',
  });
  const out = await syncBranchFromBase({
    cwd: '/repo',
    baseBranch: 'main',
    ...runners,
  });
  assert.equal(out.kind, 'fast-forward');
  assert.deepEqual(out.changedPaths, ['docs/CHANGELOG.md']);
});

test('syncBranchFromBase: a mutating sync that changed nothing tracked reports []', async () => {
  const runners = makeFakeRunners({
    originAlreadyMergedStatus: 1,
    headBehindOriginStatus: 1,
    mergeStatus: 0,
    changedStdout: '\n  \n',
  });
  const out = await syncBranchFromBase({
    cwd: '/repo',
    baseBranch: 'main',
    ...runners,
  });
  assert.equal(out.kind, 'merge-commit');
  assert.deepEqual(out.changedPaths, []);
});

test('syncBranchFromBase: an unreadable pre-merge HEAD degrades to [] and never diffs', async () => {
  const runners = makeFakeRunners({
    originAlreadyMergedStatus: 1,
    headBehindOriginStatus: 1,
    mergeStatus: 0,
    revParseStatus: 1,
    revParseStdout: '',
    changedStdout: 'lib/a.js\n',
  });
  const out = await syncBranchFromBase({
    cwd: '/repo',
    baseBranch: 'main',
    ...runners,
  });
  assert.equal(out.synced, true);
  assert.deepEqual(out.changedPaths, []);
  assert.equal(
    runners.calls.find((c) => c.args[0] === 'diff'),
    undefined,
  );
});

test('syncBranchFromBase: an empty rev-parse answer is treated as unreadable', async () => {
  const runners = makeFakeRunners({
    originAlreadyMergedStatus: 1,
    headBehindOriginStatus: 1,
    mergeStatus: 0,
    revParseStdout: '   \n',
  });
  const out = await syncBranchFromBase({
    cwd: '/repo',
    baseBranch: 'main',
    ...runners,
  });
  assert.deepEqual(out.changedPaths, []);
});

test('syncBranchFromBase: a failing range diff degrades to [] rather than guessing', async () => {
  const runners = makeFakeRunners({
    originAlreadyMergedStatus: 1,
    headBehindOriginStatus: 1,
    mergeStatus: 0,
    changedStatus: 128,
    changedStdout: 'lib/a.js\n',
  });
  const out = await syncBranchFromBase({
    cwd: '/repo',
    baseBranch: 'main',
    ...runners,
  });
  assert.deepEqual(out.changedPaths, []);
});

// ---------------------------------------------------------------------------
// Baseline merge driver preflight
//
// `.gitattributes` is tracked, so `baselines/*.json merge=mandrel-baseline`
// reaches every clone; `merge.mandrel-baseline.driver` is per-clone config and
// reaches none. Git reports nothing about the gap — it text-merges generated
// baselines, which either conflicts on the `generatedAt` stamp or splices rows
// neither branch scored. Base-sync is where that merge happens unattended.
// ---------------------------------------------------------------------------

/** A worktree root whose `.gitattributes` holds exactly `content`. */
function worktreeWith(content) {
  const dir = makeTempDir('sync-from-base-attrs-');
  if (content !== null) {
    fs.writeFileSync(path.join(dir, '.gitattributes'), content);
  }
  return dir;
}

const DRIVER_ATTRIBUTE = 'baselines/*.json merge=mandrel-baseline\n';

/** Fake runners whose `git config --get` answers with `driverCommand`. */
function runnersWithDriver(driverCommand) {
  const base = makeFakeRunners({ originAlreadyMergedStatus: 0 });
  const gitSpawn = (cwd, ...args) => {
    if (args[0] === 'config' && args[1] === '--get') {
      base.calls.push({ tool: 'spawn', cwd, args });
      return driverCommand === null
        ? { status: 1, stdout: '', stderr: '' }
        : { status: 0, stdout: `${driverCommand}\n`, stderr: '' };
    }
    return base.gitSpawn(cwd, ...args);
  };
  return { ...base, gitSpawn };
}

/** A registration that records its calls and changes nothing. */
function registrationThatFails() {
  const calls = [];
  const registerMergeDriver = (root) => {
    calls.push(root);
    return { config: 'failed' };
  };
  return { calls, registerMergeDriver };
}

test('syncBranchFromBase: refuses with merge-driver-missing when the registration leaves the key unset', async () => {
  const cwd = worktreeWith(DRIVER_ATTRIBUTE);
  const runners = runnersWithDriver(null);
  const registration = registrationThatFails();
  const logged = [];
  const out = await syncBranchFromBase({
    cwd,
    baseBranch: 'main',
    log: (_tag, msg) => logged.push(msg),
    ...runners,
    registerMergeDriver: registration.registerMergeDriver,
  });

  assert.deepEqual(registration.calls, [cwd]);
  assert.doesNotMatch(logged.join('\n'), /Registered the mandrel-baseline/);

  assert.equal(out.synced, false);
  assert.equal(out.kind, 'merge-driver-missing');
  // The remedy is the operator's whole recovery path, so it must reach both
  // the returned envelope (the friction comment close posts) and the log.
  assert.match(out.remedy, /git config merge\.mandrel-baseline\.driver/);
  assert.match(out.stderr, /git config merge\.mandrel-baseline\.driver/);
  assert.match(logged.join('\n'), /git config merge\.mandrel-baseline\.driver/);
  assert.equal(
    runners.calls.find((c) => c.tool === 'fetch' || c.args?.[0] === 'merge'),
    undefined,
  );
  fs.rmSync(cwd, { recursive: true, force: true });
});

test('syncBranchFromBase: proceeds when the driver key is present', async () => {
  const cwd = worktreeWith(DRIVER_ATTRIBUTE);
  const runners = runnersWithDriver(
    'node .agents/scripts/merge-baseline.js %O %A %B %P',
  );
  const out = await syncBranchFromBase({
    cwd,
    baseBranch: 'main',
    ...runners,
  });
  assert.equal(out.synced, true);
  assert.equal(out.kind, 'noop-already-current');
  fs.rmSync(cwd, { recursive: true, force: true });
});

test('syncBranchFromBase: a set-but-empty driver key is read as absent', async () => {
  const cwd = worktreeWith(DRIVER_ATTRIBUTE);
  const runners = runnersWithDriver('   ');
  const out = await syncBranchFromBase({
    cwd,
    baseBranch: 'main',
    ...runners,
    registerMergeDriver: registrationThatFails().registerMergeDriver,
  });
  assert.equal(out.kind, 'merge-driver-missing');
  fs.rmSync(cwd, { recursive: true, force: true });
});

test('syncBranchFromBase: registers a declared-but-unset driver and syncs', async () => {
  const cwd = worktreeWith(DRIVER_ATTRIBUTE);
  let command = null;
  const base = makeFakeRunners({ originAlreadyMergedStatus: 0 });
  const gitSpawn = (spawnCwd, ...args) => {
    if (args[0] === 'config' && args[1] === '--get') {
      return command === null
        ? { status: 1, stdout: '', stderr: '' }
        : { status: 0, stdout: `${command}\n`, stderr: '' };
    }
    return base.gitSpawn(spawnCwd, ...args);
  };
  const registered = [];
  const logged = [];
  const out = await syncBranchFromBase({
    cwd,
    baseBranch: 'main',
    log: (tag, msg) => logged.push(`${tag} ${msg}`),
    gitFetchWithRetry: base.gitFetchWithRetry,
    gitSpawn,
    registerMergeDriver: (root) => {
      registered.push(root);
      command = 'node .agents/scripts/merge-baseline.js %O %A %B %P';
      return { config: 'set' };
    },
  });

  assert.equal(out.synced, true);
  assert.equal(out.kind, 'noop-already-current');
  assert.deepEqual(registered, [cwd]);
  assert.match(
    logged.join('\n'),
    /SYNC Registered the mandrel-baseline merge driver in this clone's git config/,
  );
  assert.equal(
    fs.readFileSync(path.join(cwd, '.gitattributes'), 'utf8'),
    DRIVER_ATTRIBUTE,
  );
  fs.rmSync(cwd, { recursive: true, force: true });
});

test('syncBranchFromBase: a registration that throws refuses before any fetch or merge', async () => {
  const cwd = worktreeWith(DRIVER_ATTRIBUTE);
  const runners = runnersWithDriver(null);
  const out = await syncBranchFromBase({
    cwd,
    baseBranch: 'main',
    ...runners,
    registerMergeDriver: () => {
      throw new Error('config is read-only');
    },
  });
  assert.equal(out.kind, 'merge-driver-missing');
  assert.match(out.remedy, /git config merge\.mandrel-baseline\.driver/);
  assert.equal(
    runners.calls.find((c) => c.tool === 'fetch' || c.args?.[0] === 'merge'),
    undefined,
  );
  fs.rmSync(cwd, { recursive: true, force: true });
});

for (const [label, content] of [
  ['no .gitattributes at all', null],
  ['a .gitattributes with unrelated rules', '* text=auto eol=lf\n'],
  ['a commented-out registration', `# ${DRIVER_ATTRIBUTE}`],
]) {
  test(`syncBranchFromBase: syncs normally with ${label}`, async () => {
    // A repository that never opted into the driver is never told to install
    // it — the guard fails open in exactly one direction, deliberately.
    const cwd = worktreeWith(content);
    const runners = runnersWithDriver(null);
    const registration = registrationThatFails();
    const out = await syncBranchFromBase({
      cwd,
      baseBranch: 'main',
      ...runners,
      registerMergeDriver: registration.registerMergeDriver,
    });
    assert.equal(out.synced, true);
    assert.deepEqual(registration.calls, []);
    assert.equal(
      fs.existsSync(path.join(cwd, '.gitattributes')),
      content !== null,
    );
    assert.equal(
      runners.calls.find((c) => c.args?.[0] === 'config'),
      undefined,
      'git config must not be consulted when the repo opted out',
    );
    fs.rmSync(cwd, { recursive: true, force: true });
  });
}

// Baseline-only conflicts resolve to the base; any other path aborts.

const DRIVER_COMMAND = 'node .agents/scripts/merge-baseline.js %O %A %B %P';

/** `failOn` names a git verb whose resolution step exits non-zero. */
function conflictingMerge({ unmerged, declared = true, failOn = null }) {
  const cwd = worktreeWith(declared ? DRIVER_ATTRIBUTE : null);
  const base = makeFakeRunners({
    originAlreadyMergedStatus: 1,
    headBehindOriginStatus: 1,
    mergeStatus: 1,
    mergeStderr: 'CONFLICT (content)',
    unmergedStdout: `${unmerged.join('\n')}\n`,
    changedStdout: 'lib/a.js\nbaselines/coverage.json\n',
  });
  const gitSpawn = (spawnCwd, ...args) => {
    if (args[0] === 'config' && args[1] === '--get') {
      base.calls.push({ tool: 'spawn', cwd: spawnCwd, args });
      return { status: 0, stdout: `${DRIVER_COMMAND}\n`, stderr: '' };
    }
    if (failOn && args[0] === failOn) {
      base.calls.push({ tool: 'spawn', cwd: spawnCwd, args });
      return { status: 1, stdout: '', stderr: `${failOn} failed` };
    }
    return base.gitSpawn(spawnCwd, ...args);
  };
  return { cwd, runners: { ...base, gitSpawn } };
}

function callsOf(runners, verb) {
  return runners.calls.filter((c) => c.args?.[0] === verb);
}

test('syncBranchFromBase: an undecodable baseline-only conflict resolves to the whole origin file', async () => {
  const files = ['baselines/coverage.json', 'baselines/crap.json'];
  const { cwd, runners } = conflictingMerge({ unmerged: files });
  const logged = [];
  const out = await syncBranchFromBase({
    cwd,
    baseBranch: 'main',
    log: (_tag, msg) => logged.push(msg),
    ...runners,
  });

  assert.equal(out.synced, true);
  assert.equal(out.kind, 'merge-commit');
  assert.deepEqual(out.resolvedBaselineFiles, files);
  assert.deepEqual(out.changedPaths, ['lib/a.js', 'baselines/coverage.json']);
  // The base side wins, by name — never `--ours`, never a hand-edited row.
  assert.deepEqual(
    callsOf(runners, 'checkout').map((c) => c.args),
    files.map((file) => ['checkout', 'origin/main', '--', file]),
  );
  assert.deepEqual(callsOf(runners, 'add')[0].args, ['add', '--', ...files]);
  assert.deepEqual(callsOf(runners, 'commit')[0].args, ['commit', '--no-edit']);
  assert.equal(
    runners.calls.find((c) => c.args[0] === 'merge' && c.args[1] === '--abort'),
    undefined,
    'a resolved merge is committed, not aborted',
  );
  assert.match(logged.join('\n'), /baselines\/coverage\.json/);
  fs.rmSync(cwd, { recursive: true, force: true });
});

for (const [label, unmerged, declared] of [
  [
    'a mix of baseline and source paths',
    ['baselines/coverage.json', 'src/foo.js'],
    true,
  ],
  ['a nested path the driver does not own', ['baselines/sub/x.json'], true],
  ['a repo that never declared the driver', ['baselines/coverage.json'], false],
]) {
  test(`syncBranchFromBase: ${label} stays an ordinary conflict`, async () => {
    const { cwd, runners } = conflictingMerge({ unmerged, declared });
    const out = await syncBranchFromBase({
      cwd,
      baseBranch: 'main',
      ...runners,
    });
    assert.equal(out.synced, false);
    assert.equal(out.kind, 'conflict');
    assert.deepEqual(out.conflictFiles, unmerged);
    assert.equal(callsOf(runners, 'checkout').length, 0);
    assert.equal(callsOf(runners, 'commit').length, 0);
    assert.ok(
      runners.calls.find(
        (c) => c.args[0] === 'merge' && c.args[1] === '--abort',
      ),
    );
    fs.rmSync(cwd, { recursive: true, force: true });
  });
}

for (const verb of ['checkout', 'add', 'commit']) {
  test(`syncBranchFromBase: a failing ${verb} during resolution aborts and reports the conflict`, async () => {
    const files = ['baselines/coverage.json'];
    const { cwd, runners } = conflictingMerge({
      unmerged: files,
      failOn: verb,
    });
    const out = await syncBranchFromBase({
      cwd,
      baseBranch: 'main',
      ...runners,
    });
    assert.equal(out.kind, 'conflict');
    assert.deepEqual(out.conflictFiles, files);
    assert.ok(
      runners.calls.find(
        (c) => c.args[0] === 'merge' && c.args[1] === '--abort',
      ),
      'a half-resolved merge must not be left behind',
    );
    fs.rmSync(cwd, { recursive: true, force: true });
  });
}

// Row-keeping resolution, against a real repository with the driver registered.

const DRIVER_SCRIPT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../.agents/scripts/merge-baseline.js',
);
const GIT_ENV = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')),
);

function coverage(kernelVersion, rows) {
  return {
    $schema: '.agents/schemas/baselines/coverage.schema.json',
    kernelVersion,
    rows: Object.entries(rows)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([p, lines]) => ({ path: p, lines, branches: 100, functions: 100 })),
  };
}

function commitCoverage(git, dir, envelope, message) {
  fs.writeFileSync(
    path.join(dir, 'baselines', 'coverage.json'),
    `${JSON.stringify(envelope, null, 2)}\n`,
  );
  git('commit', '-q', '-am', message);
}

test('syncBranchFromBase: a conflicted baseline keeps Story-only rows and takes origin on every conflict', async () => {
  const root = makeTempDir('sync-from-base-rows-');
  const origin = path.join(root, 'origin');
  const story = path.join(root, 'story');
  const gitIn =
    (cwd) =>
    (...args) =>
      execFileSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV });
  fs.mkdirSync(path.join(origin, 'baselines'), { recursive: true });
  const gitOrigin = gitIn(origin);
  gitOrigin('init', '-q', '-b', 'main');
  seedGitIdentity(origin);
  fs.writeFileSync(path.join(origin, '.gitattributes'), DRIVER_ATTRIBUTE);
  fs.writeFileSync(
    path.join(origin, 'baselines', 'coverage.json'),
    `${JSON.stringify(coverage('1.0.0', { 'a.js': 80, 'b.js': 70 }), null, 2)}\n`,
  );
  gitOrigin('add', '-A');
  gitOrigin('commit', '-q', '-m', 'seed');

  execFileSync('git', ['clone', '-q', origin, story], { env: GIT_ENV });
  const gitStory = gitIn(story);
  seedGitIdentity(story);
  const posix = (p) => p.replaceAll('\\', '/');
  gitStory(
    'config',
    'merge.mandrel-baseline.driver',
    `"${posix(process.execPath)}" "${posix(DRIVER_SCRIPT)}" %O %A %B %P`,
  );
  gitStory('checkout', '-q', '-b', 'story-1');
  commitCoverage(
    gitStory,
    story,
    coverage('1.0.1', { 'a.js': 80, 'b.js': 71, 'story.js': 90 }),
    'story seats a row',
  );
  commitCoverage(
    gitOrigin,
    origin,
    coverage('1.0.2', { 'a.js': 80, 'b.js': 72, 'theirs.js': 60 }),
    'base moves a row',
  );

  const logged = [];
  const out = await syncBranchFromBase({
    cwd: story,
    baseBranch: 'main',
    log: (_tag, msg) => logged.push(msg),
  });

  assert.equal(out.kind, 'merge-commit', JSON.stringify(out));
  assert.deepEqual(out.resolvedBaselineFiles, ['baselines/coverage.json']);
  const merged = JSON.parse(
    fs.readFileSync(path.join(story, 'baselines', 'coverage.json'), 'utf8'),
  );
  assert.equal(merged.kernelVersion, '1.0.2');
  assert.deepEqual(
    Object.fromEntries(merged.rows.map((r) => [r.path, r.lines])),
    { 'a.js': 80, 'b.js': 72, 'story.js': 90, 'theirs.js': 60 },
  );
  assert.equal(gitStory('status', '--porcelain').trim(), '');
  assert.match(logged.join('\n'), /1 Story-only row\(s\) kept/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('syncBranchFromBase: a driver registered from a linked worktree is read back from the main checkout', async () => {
  const root = makeTempDir('sync-from-base-shared-config-');
  const origin = path.join(root, 'origin');
  const clone = path.join(root, 'clone');
  const linked = path.join(root, 'linked');
  const gitIn =
    (cwd) =>
    (...args) =>
      execFileSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV });
  fs.mkdirSync(origin);
  const gitOrigin = gitIn(origin);
  gitOrigin('init', '-q', '-b', 'main');
  seedGitIdentity(origin);
  fs.writeFileSync(path.join(origin, '.gitattributes'), DRIVER_ATTRIBUTE);
  gitOrigin('add', '-A');
  gitOrigin('commit', '-q', '-m', 'seed');
  execFileSync('git', ['clone', '-q', origin, clone], { env: GIT_ENV });
  const gitClone = gitIn(clone);
  seedGitIdentity(clone);
  gitClone('worktree', 'add', '-q', '-b', 'story-1', linked);

  const out = await syncBranchFromBase({ cwd: linked, baseBranch: 'main' });

  assert.equal(out.synced, true, JSON.stringify(out));
  assert.match(
    gitClone('config', '--local', '--get', 'merge.mandrel-baseline.driver'),
    /merge-baseline\.js %O %A %B %P/,
  );
  fs.rmSync(root, { recursive: true, force: true });
});

// A baseline the base retired, against real repositories.

/**
 * An origin that deletes `baselines/retired.json` and a clone whose
 * `story-1` branch changed it, plus whatever `edit` does on each side.
 */
function retiredBaselineRepos({ attributes, edit = () => {} }) {
  const root = makeTempDir('sync-from-base-retired-');
  const origin = path.join(root, 'origin');
  const story = path.join(root, 'story');
  const gitIn =
    (cwd) =>
    (...args) =>
      execFileSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV });
  const write = (dir, rel, value) =>
    fs.writeFileSync(
      path.join(dir, rel),
      `${JSON.stringify(value, null, 2)}\n`,
    );
  fs.mkdirSync(path.join(origin, 'baselines'), { recursive: true });
  const gitOrigin = gitIn(origin);
  gitOrigin('init', '-q', '-b', 'main');
  seedGitIdentity(origin);
  if (attributes) {
    fs.writeFileSync(path.join(origin, '.gitattributes'), attributes);
  }
  write(origin, 'baselines/retired.json', { rows: [{ path: 'a.js', mi: 80 }] });
  write(origin, 'baselines/coverage.json', coverage('1.0.0', { 'a.js': 80 }));
  write(origin, 'notes.json', { by: 'seed' });
  gitOrigin('add', '-A');
  gitOrigin('commit', '-q', '-m', 'seed');

  execFileSync('git', ['clone', '-q', origin, story], { env: GIT_ENV });
  const gitStory = gitIn(story);
  seedGitIdentity(story);
  gitStory('checkout', '-q', '-b', 'story-1');
  write(story, 'baselines/retired.json', { rows: [{ path: 'a.js', mi: 90 }] });
  edit({ dir: story, side: 'story', write });
  gitStory('commit', '-q', '-am', 'story changes the baseline');

  gitOrigin('rm', '-q', 'baselines/retired.json');
  edit({ dir: origin, side: 'base', write });
  gitOrigin('commit', '-q', '-am', 'base retires the baseline');
  return { root, story, gitStory };
}

for (const [label, attributes] of [
  ['with the merge driver declared', DRIVER_ATTRIBUTE],
  ['in a repo that never declared the driver', null],
]) {
  test(`syncBranchFromBase: a baseline the base deleted is deleted by the merge, ${label}`, async () => {
    const { root, story, gitStory } = retiredBaselineRepos({ attributes });
    const logged = [];
    const out = await syncBranchFromBase({
      cwd: story,
      baseBranch: 'main',
      log: (_tag, msg) => logged.push(msg),
    });

    assert.equal(out.kind, 'merge-commit', JSON.stringify(out));
    assert.deepEqual(out.resolvedBaselineFiles, ['baselines/retired.json']);
    assert.equal(
      fs.existsSync(path.join(story, 'baselines', 'retired.json')),
      false,
    );
    assert.equal(gitStory('ls-files', 'baselines/retired.json').trim(), '');
    assert.equal(gitStory('status', '--porcelain').trim(), '');
    assert.match(
      logged.join('\n'),
      /removed with the base: baselines\/retired\.json/,
    );
    fs.rmSync(root, { recursive: true, force: true });
  });
}

test('syncBranchFromBase: a deleted baseline beside a conflicted one resolves both', async () => {
  const { root, story, gitStory } = retiredBaselineRepos({
    attributes: DRIVER_ATTRIBUTE,
    edit: ({ dir, side, write }) =>
      write(
        dir,
        'baselines/coverage.json',
        side === 'story'
          ? coverage('1.0.0', { 'a.js': 81, 'story.js': 90 })
          : coverage('1.0.0', { 'a.js': 82 }),
      ),
  });
  const out = await syncBranchFromBase({ cwd: story, baseBranch: 'main' });

  assert.equal(out.kind, 'merge-commit', JSON.stringify(out));
  assert.equal(gitStory('ls-files', 'baselines/retired.json').trim(), '');
  const merged = JSON.parse(
    fs.readFileSync(path.join(story, 'baselines', 'coverage.json'), 'utf8'),
  );
  assert.deepEqual(
    Object.fromEntries(merged.rows.map((r) => [r.path, r.lines])),
    { 'a.js': 82, 'story.js': 90 },
  );
  assert.equal(gitStory('status', '--porcelain').trim(), '');
  fs.rmSync(root, { recursive: true, force: true });
});

test('syncBranchFromBase: a deleted baseline beside another conflicted file still stops and aborts', async () => {
  const { root, story, gitStory } = retiredBaselineRepos({
    attributes: DRIVER_ATTRIBUTE,
    edit: ({ dir, side, write }) => write(dir, 'notes.json', { by: side }),
  });
  const before = gitStory('rev-parse', 'HEAD');
  const out = await syncBranchFromBase({ cwd: story, baseBranch: 'main' });

  assert.equal(out.kind, 'conflict');
  assert.deepEqual(out.conflictFiles.sort(), [
    'baselines/retired.json',
    'notes.json',
  ]);
  assert.equal(gitStory('rev-parse', 'HEAD'), before);
  assert.equal(gitStory('status', '--porcelain').trim(), '');
  assert.ok(fs.existsSync(path.join(story, 'baselines', 'retired.json')));
  fs.rmSync(root, { recursive: true, force: true });
});
