// A green `npm test` in a Story worktree deposits the `test`
// gate's evidence record the handoff reads. The
// deposit fires only where `npm test` routes through mandrel's own runner,
// which is why the last describe below pins the module's reach to that single
// call site. The deposit every project can rely on is `evidence-gate.js …
// --gate test -- npm test`, which stamps whatever it just ran.
//
// Every seam is injected so no test spawns git or touches the real temp tree;
// the reach guard reads two source files and nothing else.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  depositTestRunCredit,
  reportTestRunCredit,
  resolveEvidenceRoot,
} from '../../.agents/scripts/lib/test-run-credit.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';
import {
  contentDigests,
  digestFor,
  hashCommandConfig,
  shouldSkip,
} from '../../.agents/scripts/lib/validation-evidence.js';

// Resolved so the assertions hold on Windows too, where `path.resolve('/repo')`
// is `D:\\repo` and the module resolves every cwd it hashes or maps.
const REPO = path.resolve('/repo');
const WORKTREE = path.join(REPO, '.worktrees', 'story-4321');
const GIT_DIR = path.join(REPO, '.git');

const gitFor = ({
  branch = 'story-4321',
  tree = `040000 tree ${'b'.repeat(40)}\tsrc`,
  commonDir = GIT_DIR,
} = {}) => {
  const answers = {
    'rev-parse --abbrev-ref HEAD': branch,
    'ls-tree --full-tree HEAD': tree,
    'rev-parse --git-common-dir': commonDir,
  };
  return (_cwd, ...args) => {
    const out = answers[args.join(' ')];
    return out === null || out === undefined
      ? { status: 128, stdout: '' }
      : { status: 0, stdout: `${out}\n` };
  };
};

describe('resolveEvidenceRoot', () => {
  test('maps a worktree onto the main checkout via the common git dir', () => {
    assert.equal(
      resolveEvidenceRoot(WORKTREE, gitFor({ commonDir: GIT_DIR })),
      REPO,
    );
  });

  test('resolves a relative common dir against the cwd', () => {
    assert.equal(
      resolveEvidenceRoot(REPO, gitFor({ commonDir: '.git' })),
      REPO,
    );
  });

  test('is null off a readable .git', () => {
    assert.equal(resolveEvidenceRoot('/x', gitFor({ commonDir: null })), null);
    assert.equal(
      resolveEvidenceRoot('/x', gitFor({ commonDir: '/x/notgit' })),
      null,
    );
  });
});

describe('depositTestRunCredit', () => {
  test('AC-5: a green full run on a Story branch records the test gate the handoff reads', () => {
    const records = [];
    const cwd = WORKTREE;
    const out = depositTestRunCredit({
      cwd,
      tier: 'full',
      status: 0,
      durationMs: 1234,
      gitSpawnFn: gitFor(),
      recordPassFn: (record, opts) => records.push({ record, opts }),
    });
    assert.deepEqual(out, {
      deposited: true,
      reason: 'recorded',
      storyId: 4321,
    });
    assert.equal(records.length, 1);
    const { record, opts } = records[0];
    assert.equal(record.gateName, 'test');
    assert.equal(record.storyId, 4321);
    assert.equal(
      record.digest,
      digestFor('test', contentDigests(cwd, gitFor())),
    );
    assert.equal(record.durationMs, 1234);
    // The hash must be the one the handoff computes for its own `test` run.
    assert.equal(
      record.configHash,
      hashCommandConfig({ cmd: 'npm', args: ['test'], cwd }),
    );
    // Keyspace: the MAIN checkout, standalone — where the store lives.
    assert.deepEqual(opts, { cwd: REPO, standalone: true });
  });

  test('deposits nothing for a red run, a partial tier, or a non-Story branch', () => {
    const never = () => {
      throw new Error('must not record');
    };
    assert.equal(
      depositTestRunCredit({
        cwd: '/x',
        status: 1,
        gitSpawnFn: gitFor(),
        recordPassFn: never,
      }).reason,
      'run-not-green',
    );
    assert.equal(
      depositTestRunCredit({
        cwd: '/x',
        tier: 'quick',
        gitSpawnFn: gitFor(),
        recordPassFn: never,
      }).reason,
      'not-full-tier',
    );
    assert.equal(
      depositTestRunCredit({
        cwd: '/x',
        gitSpawnFn: gitFor({ branch: 'main' }),
        recordPassFn: never,
      }).reason,
      'not-a-story-branch',
    );
  });

  test('git that cannot be spawned, or an unreadable config, never fails the run', () => {
    const exploded = depositTestRunCredit({
      cwd: WORKTREE,
      tier: 'full',
      status: 0,
      gitSpawnFn: () => {
        throw new Error('spawn exploded');
      },
      recordPassFn: () => assert.fail('nothing may be recorded'),
    });
    assert.equal(exploded.deposited, false);

    // Its `.agentrc.json` does not parse, so the credit keys on `npm test`.
    const cwd = makeTempDir('credit-config-');
    fs.writeFileSync(path.join(cwd, '.agentrc.json'), '{');
    const records = [];
    const out = depositTestRunCredit({
      cwd,
      tier: 'full',
      status: 0,
      gitSpawnFn: gitFor({ commonDir: path.join(cwd, '.git') }),
      recordPassFn: (record) => records.push(record),
    });
    assert.equal(out.deposited, true);
    assert.equal(
      records[0].configHash,
      hashCommandConfig({ cmd: 'npm', args: ['test'], cwd }),
    );
  });

  test('an unreadable tree or a failing write is reported, never thrown', () => {
    assert.equal(
      depositTestRunCredit({
        cwd: '/x',
        gitSpawnFn: gitFor({ tree: null }),
        recordPassFn: () => {},
      }).reason,
      'tree-unreadable',
    );
    const out = depositTestRunCredit({
      cwd: '/x',
      gitSpawnFn: gitFor(),
      recordPassFn: () => {
        throw new Error('disk full');
      },
    });
    assert.equal(out.deposited, false);
    assert.match(out.reason, /record-failed: disk full/);
  });
});

describe('reportTestRunCredit', () => {
  test('logs the outcome by reason and returns the deposit', () => {
    const lines = [];
    const ok = reportTestRunCredit({
      cwd: WORKTREE,
      gitSpawnFn: gitFor(),
      recordPassFn: () => {},
      log: (line) => lines.push(line),
    });
    assert.equal(ok.deposited, true);
    assert.match(lines[0], /deposited the test credit for story #4321/);

    const no = reportTestRunCredit({
      cwd: '/x',
      status: 2,
      gitSpawnFn: gitFor(),
      recordPassFn: () => {},
      log: (line) => lines.push(line),
    });
    assert.equal(no.deposited, false);
    assert.match(lines[1], /no test credit deposited \(run-not-green\)/);
  });

  test('defaults its log to stderr', (t) => {
    const writes = t.mock.method(process.stderr, 'write', () => true);
    reportTestRunCredit({ cwd: '/x', status: 2, gitSpawnFn: gitFor() });
    assert.match(
      String(writes.mock.calls[0].arguments[0]),
      /no test credit deposited \(run-not-green\)/,
    );
  });
});

describe('the key the deposit writes', () => {
  test('is the one `evidence-gate.js --gate test -- npm test` asks for over the same content', () => {
    const evidenceRoot = makeTempDir('credit-key-');
    const cwd = path.join(evidenceRoot, '.worktrees', 'story-4321');
    const git = gitFor({ commonDir: path.join(evidenceRoot, '.git') });
    const out = depositTestRunCredit({ cwd, config: null, gitSpawnFn: git });
    assert.equal(out.deposited, true, out.reason);
    const skips = (gitSpawnFn) =>
      shouldSkip(
        {
          storyId: 4321,
          gateName: 'test',
          digest: digestFor('test', contentDigests(cwd, gitSpawnFn)),
          configHash: hashCommandConfig({ cmd: 'npm', args: ['test'], cwd }),
        },
        { cwd: evidenceRoot, standalone: true },
      ).skip;
    assert.equal(skips(git), true);
    assert.equal(skips(gitFor({ tree: 'other content' })), false);
  });
});

describe('reach — the runner-side deposit is a bonus, not the contract', () => {
  const scriptsDir = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    '..',
    '.agents',
    'scripts',
  );

  test('run-tests.js is the one production caller of the depositor', () => {
    // A consumer whose `npm test` is `vitest run` or `jest` never executes
    // run-tests.js, so it never reaches this module — no record, and no line
    // on stderr either. That silence is the whole reason `mandrel doctor`
    // carries the `test-credit-path` check and the delivery surfaces name
    // `evidence-gate.js` instead. If a second caller is ever
    // added, that reasoning has to be re-checked rather than quietly widened.
    const callers = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === '__tests__' || entry.name === 'node_modules')
          continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.name.endsWith('.js')) {
          const text = fs.readFileSync(full, 'utf8');
          if (/from '[^']*test-run-credit\.js'/.test(text)) {
            callers.push({ file: path.relative(scriptsDir, full), text });
          }
        }
      }
    };
    walk(scriptsDir);

    const depositors = callers
      .filter(({ text }) =>
        /reportTestRunCredit|depositTestRunCredit/.test(text),
      )
      .map(({ file }) => file);
    assert.deepEqual(depositors, ['run-tests.js']);
  });
});
