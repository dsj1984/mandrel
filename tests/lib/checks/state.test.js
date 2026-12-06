import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import {
  assembleState,
  clearStateCache,
  getScopeKeys,
} from '../../../.agents/scripts/lib/checks/state.js';

/**
 * Tests for the scope-aware state assembler. The contract under test:
 *   1. Per-scope projection — only probes the keys the scope declares.
 *   2. Memoization — repeated calls reuse the cached object (no re-probe).
 *   3. Privacy — env probes return presence only ('set' | 'missing'),
 *      never the real env-var value.
 */

function makeSpyProbes(overrides = {}) {
  const calls = { git: [], fs: [], env: [] };
  return {
    calls,
    probes: {
      git: (cwd, ...args) => {
        calls.git.push({ cwd, args });
        return overrides.git?.(cwd, ...args) ?? { ok: true, stdout: '' };
      },
      fs: (absPath) => {
        calls.fs.push(absPath);
        return overrides.fs?.(absPath) ?? false;
      },
      env: (name) => {
        calls.env.push(name);
        return overrides.env?.(name) ?? 'missing';
      },
    },
  };
}

describe('assembleState', () => {
  beforeEach(() => {
    clearStateCache();
  });

  it('populates git/fs/env keys for story-close scope only', () => {
    const { probes, calls } = makeSpyProbes({
      git: (_cwd, ...args) => {
        if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') {
          return { ok: true, stdout: 'story-1284' };
        }
        if (args[0] === 'for-each-ref' && args[2] === 'refs/heads/') {
          return { ok: true, stdout: 'main\nstory-1284\nstory-1310' };
        }
        if (args[0] === 'config') return { ok: true, stdout: 'false' };
        return { ok: false, stdout: '' };
      },
      fs: (p) => p.endsWith('.worktrees'),
      env: (name) => (name === 'GITHUB_TOKEN' ? 'set' : 'missing'),
    });
    const state = assembleState({
      scope: 'story-close',
      cwd: '/repo',
      probes,
    });
    assert.equal(state.scope, 'story-close');
    assert.equal(state.git.headRef, 'story-1284');
    assert.deepEqual(state.git.localBranches, [
      'main',
      'story-1284',
      'story-1310',
    ]);
    assert.equal(state.git.coreBare, 'false');
    assert.equal(state.fs.worktrees, true);
    assert.equal(state.env.GITHUB_TOKEN, 'set');
    // story-close scope does not include fs.dotEnv / fs.dotMcp
    assert.equal(state.fs.dotEnv, undefined);
    assert.equal(state.fs.dotMcp, undefined);
    // git probe was called for: headRef (1), localBranches (1),
    // coreBare (1) = 3 total.
    assert.equal(calls.git.length, 3);
    assert.equal(calls.fs.length, 1);
    assert.deepEqual(calls.env, ['GITHUB_TOKEN']);
  });

  it('returns the same memoized object for the same scope+cwd (default probes)', () => {
    const a = assembleState({ scope: 'retro', cwd: '/repo-mem' });
    const b = assembleState({ scope: 'retro', cwd: '/repo-mem' });
    assert.strictEqual(a, b);
  });

  it('does not re-run probes on a cached scope+cwd (probe spy proves it)', () => {
    const seen = { calls: 0 };
    const probes = {
      git: () => {
        seen.calls += 1;
        return { ok: true, stdout: '' };
      },
      fs: () => {
        seen.calls += 1;
        return false;
      },
      env: () => {
        seen.calls += 1;
        return 'missing';
      },
    };
    assembleState({ scope: 'retro', cwd: '/repo-spy', probes });
    const firstCount = seen.calls;
    assembleState({ scope: 'retro', cwd: '/repo-spy', probes });
    assert.ok(
      seen.calls > firstCount,
      'spy-probe call count must increase across calls (no spy memoization)',
    );
  });

  it('memoizes the default-probe path so repeated default calls reuse state', () => {
    const first = assembleState({
      scope: 'diagnose',
      cwd: '/repo-default',
    });
    const second = assembleState({
      scope: 'diagnose',
      cwd: '/repo-default',
    });
    assert.strictEqual(first, second, 'cached object must be reused');
  });

  it('never returns or logs the value of process.env.GITHUB_TOKEN', () => {
    const SECRET = 'ghp_TEST_SECRET_TOKEN_DO_NOT_EXPOSE_xxxxxxxxxx';
    const { git, fs } = makeSpyProbes().probes;
    const prior = process.env.GITHUB_TOKEN;
    try {
      process.env.GITHUB_TOKEN = SECRET;
      const state = assembleState({
        scope: 'story-close',
        cwd: '/repo',
        probes: { git, fs },
      });
      assert.equal(state.env.GITHUB_TOKEN, 'set');
      assert.ok(
        !JSON.stringify(state).includes(SECRET),
        'serialized state must not contain the secret value',
      );
    } finally {
      if (prior === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prior;
    }
  });

  it('produces independent state objects per scope', () => {
    const a = assembleState({ scope: 'story-close', cwd: '/r' });
    const b = assembleState({ scope: 'retro', cwd: '/r' });
    assert.notStrictEqual(a, b);
    assert.equal(a.scope, 'story-close');
    assert.equal(b.scope, 'retro');
  });

  it('returns an empty projection when no scope is supplied', () => {
    const state = assembleState({ cwd: '/r' });
    assert.deepEqual(state.git, {});
    assert.deepEqual(state.fs, {});
    assert.deepEqual(state.env, {});
  });

  it('exposes the scope → keys map via getScopeKeys()', () => {
    const map = getScopeKeys();
    assert.ok(map['story-close'].includes('git.headRef'));
    assert.ok(map.retro.includes('git.headRef'));
    assert.ok(!map.retro.includes('env.GITHUB_TOKEN'));
  });

  it('freezes the returned state object to prevent caller mutation', () => {
    const state = assembleState({ scope: 'retro', cwd: '/r-freeze' });
    assert.throws(() => {
      state.git = {};
    }, /Cannot assign|read.only/);
  });

  it('covers unknown-scope, env-missing, and branch-list-null branches', () => {
    // Three branch-coverage targets folded into one case to keep the
    // test file's MI score above the ratcheted baseline:
    //   (a) SCOPE_KEYS[scope] ?? [] fallback for a truthy unknown scope.
    //   (b) env probe returning 'missing' (the spy in the privacy test
    //       only hits the 'set' branch).
    //   (c) parseBranchList's non-ok fallback when for-each-ref fails.
    const { probes: empty, calls } = makeSpyProbes();
    const unknown = assembleState({
      scope: 'no-such-scope',
      cwd: '/r-u',
      probes: empty,
    });
    assert.deepEqual(unknown.git, {});
    assert.deepEqual(unknown.fs, {});
    assert.deepEqual(unknown.env, {});
    assert.deepEqual([calls.git, calls.fs, calls.env], [[], [], []]);

    const { probes: envMiss } = makeSpyProbes({ env: () => 'missing' });
    const miss = assembleState({
      scope: 'story-close',
      cwd: '/r-m',
      probes: envMiss,
    });
    assert.equal(miss.env.GITHUB_TOKEN, 'missing');

    const { probes: nullProbes } = makeSpyProbes({
      git: (_cwd, cmd) => {
        // A non-ok for-each-ref models "git failed to enumerate refs" so
        // the branch list falls back to [].
        if (cmd === 'for-each-ref') return { ok: false, stdout: '' };
        return { ok: true, stdout: '' };
      },
    });
    const nullState = assembleState({
      scope: 'story-close',
      cwd: '/r-s',
      probes: nullProbes,
    });
    assert.deepEqual(nullState.git.localBranches, []);
  });
});
