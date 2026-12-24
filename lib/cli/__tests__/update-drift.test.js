/**
 * Every seam including the `spawnPhase` re-exec boundary is injected. Only the
 * pending-migration cases leave `checkDrift` at its default, over a temp
 * project, because what they prove is that default.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';
import { runUpdate } from '../update.js';

function makeCapture() {
  const out = [];
  const err = [];
  let exitCode = null;
  return {
    out,
    err,
    get exitCode() {
      return exitCode;
    },
    write: (s) => out.push(s),
    writeErr: (s) => err.push(s),
    exit: (code) => {
      exitCode = code;
    },
  };
}

/**
 * Minimal seam set for a "version already current" scenario. The injected
 * `checkDrift` toggle lets us probe both the drifted and non-drifted branches
 * without touching the real filesystem.
 *
 * @param {{ drifted?: boolean }} [opts]
 */
function makeUpToDateSeams({ drifted = false } = {}) {
  const calls = [];
  return {
    calls,
    currentVersion: '1.61.0',
    resolveTargetVersion: async () => {
      calls.push('resolveTargetVersion');
      return '1.61.0';
    },
    checkDrift: async () => {
      calls.push(`checkDrift:${drifted}`);
      return drifted;
    },
    cwd: () => '/fake/consumer',
    // The re-exec resolves the bin *script*; stub it so the fake
    // cwd needs no real `mandrel` install on disk.
    resolveBinScript: () =>
      '/fake/consumer/node_modules/mandrel/bin/mandrel.js',
    // npmUpdate must NOT be called on the up-to-date / resync path. The
    // post-install phases run through spawnPhase (the sole post-install path);
    // it records each phase so a test can assert which phases ran (and that
    // npm-update / doctor never do on the resync path).
    npmUpdate: async (v) => {
      calls.push(`npmUpdate:${v}`);
    },
    spawnPhase: async (phase) => {
      calls.push(`spawn:${phase}`);
      return { ok: true, stdout: '', stderr: '' };
    },
    surfaceChangelog: async (v) => {
      calls.push(`surfaceChangelog:${v}`);
    },
  };
}

describe('runUpdate — drift-aware no-op (Story #4065)', () => {
  it('invokes the sync phase(s) and returns resynced when version is current but drift detected', async () => {
    const seams = makeUpToDateSeams({ drifted: true });
    const cap = makeCapture();

    const result = await runUpdate({
      argv: [],
      ...seams,
      write: cap.write,
      writeErr: cap.writeErr,
      exit: cap.exit,
    });

    assert.ok(
      seams.calls.includes('checkDrift:true'),
      'checkDrift should be called on the up-to-date path',
    );

    assert.ok(
      !seams.calls.some((c) => String(c).startsWith('npmUpdate:')),
      'npmUpdate must NOT be called when version is already current',
    );
    assert.ok(
      !seams.calls.includes('spawn:doctor'),
      'doctor phase must NOT be spawned on the resync path',
    );

    assert.ok(
      seams.calls.includes('spawn:sync'),
      'sync phase should be spawned to heal the drift',
    );
    assert.ok(
      seams.calls.includes('spawn:sync-commands'),
      'sync-commands phase should be spawned to heal the drift',
    );

    assert.equal(result.ok, true);
    assert.equal(result.action, 'resynced');
    assert.deepEqual(result.stepsRun, [
      'runSync',
      'sync-commands',
      'sync-agents',
    ]);
    assert.equal(cap.exitCode, null);

    const stdout = cap.out.join('');
    assert.ok(
      !stdout.includes('Already up to date'),
      'should NOT print "Already up to date" when drift is detected',
    );
    assert.match(stdout, /[Hh]eal/);
  });

  it('returns up-to-date when version is current AND no drift (true no-op preserved)', async () => {
    const seams = makeUpToDateSeams({ drifted: false });
    const cap = makeCapture();

    const result = await runUpdate({
      argv: [],
      ...seams,
      write: cap.write,
      writeErr: cap.writeErr,
      exit: cap.exit,
    });

    assert.equal(result.ok, true);
    assert.equal(result.action, 'up-to-date');
    assert.deepEqual(result.stepsRun, []);
    assert.equal(cap.exitCode, null);

    assert.match(cap.out.join(''), /Already up to date/);

    assert.ok(
      !seams.calls.some((c) => String(c).startsWith('npmUpdate:')),
      'npmUpdate must not be called',
    );
    assert.ok(
      !seams.calls.some((c) => String(c).startsWith('spawn:')),
      'no post-install phase must be spawned on the true no-op path',
    );
  });

  it('invokes spawnPhase for sync + sync-commands + sync-agents on the re-exec drift-heal path', async () => {
    const spawnCalls = [];
    const cap = makeCapture();

    const result = await runUpdate({
      argv: [],
      currentVersion: '1.61.0',
      resolveTargetVersion: async () => '1.61.0',
      checkDrift: async () => true,
      npmUpdate: async () => {},
      spawnPhase: async (phase, args, opts) => {
        spawnCalls.push({ phase, args, cwd: opts.cwd });
        return { ok: true, stdout: '', stderr: '' };
      },
      surfaceChangelog: async () => {},
      write: cap.write,
      writeErr: cap.writeErr,
      exit: cap.exit,
      cwd: () => '/fake/consumer',
      resolveBinScript: () =>
        '/fake/consumer/node_modules/mandrel/bin/mandrel.js',
    });

    const phaseNames = spawnCalls.map((c) => c.phase);
    assert.deepEqual(phaseNames, ['sync', 'sync-commands', 'sync-agents']);

    assert.equal(result.ok, true);
    assert.equal(result.action, 'resynced');
    assert.deepEqual(result.stepsRun, [
      'runSync',
      'sync-commands',
      'sync-agents',
    ]);
    assert.equal(cap.exitCode, null);
  });

  it('throws when spawnPhase sync exits non-zero on the drift-heal path', async () => {
    const cap = makeCapture();

    await assert.rejects(
      () =>
        runUpdate({
          argv: [],
          currentVersion: '1.61.0',
          resolveTargetVersion: async () => '1.61.0',
          checkDrift: async () => true,
          npmUpdate: async () => {},
          spawnPhase: async (phase) => {
            if (phase === 'sync')
              return { ok: false, stdout: '', stderr: 'boom' };
            return { ok: true, stdout: '', stderr: '' };
          },
          write: cap.write,
          writeErr: cap.writeErr,
          exit: cap.exit,
          cwd: () => '/fake/consumer',
          resolveBinScript: () =>
            '/fake/consumer/node_modules/mandrel/bin/mandrel.js',
        }),
      /mandrel sync.*installed binary exited non-zero/,
    );
  });

  it('throws when spawnPhase sync-commands exits non-zero on the drift-heal path', async () => {
    const cap = makeCapture();

    await assert.rejects(
      () =>
        runUpdate({
          argv: [],
          currentVersion: '1.61.0',
          resolveTargetVersion: async () => '1.61.0',
          checkDrift: async () => true,
          npmUpdate: async () => {},
          spawnPhase: async (phase) => {
            if (phase === 'sync-commands')
              return { ok: false, stdout: '', stderr: 'commands failed' };
            return { ok: true, stdout: '', stderr: '' };
          },
          write: cap.write,
          writeErr: cap.writeErr,
          exit: cap.exit,
          cwd: () => '/fake/consumer',
          resolveBinScript: () =>
            '/fake/consumer/node_modules/mandrel/bin/mandrel.js',
        }),
      /mandrel sync-commands.*installed binary exited non-zero/,
    );
  });

  it('--dry-run with drift: reports sync heal planned (not "Already up to date"), writes nothing', async () => {
    const seams = makeUpToDateSeams({ drifted: true });
    const cap = makeCapture();

    const result = await runUpdate({
      argv: ['--dry-run'],
      ...seams,
      write: cap.write,
      writeErr: cap.writeErr,
      exit: cap.exit,
    });

    assert.equal(result.action, 'dry-run');
    assert.equal(result.dryRun, true);
    assert.deepEqual(result.stepsRun, []);
    assert.equal(cap.exitCode, null);

    const stdout = cap.out.join('');
    assert.ok(
      !stdout.includes('Already up to date'),
      'should NOT print "Already up to date" on dry-run with drift',
    );
    assert.match(stdout, /drift/i);
    assert.match(stdout, /[Dd]ry run/);

    assert.ok(
      !seams.calls.some((c) => String(c).startsWith('npmUpdate:')),
      'npmUpdate must not be called on dry-run',
    );
    assert.ok(
      !seams.calls.includes('runSync'),
      'runSync must not be called on dry-run',
    );
  });

  it('--dry-run without drift: still prints "Already up to date"', async () => {
    const seams = makeUpToDateSeams({ drifted: false });
    const cap = makeCapture();

    const result = await runUpdate({
      argv: ['--dry-run'],
      ...seams,
      write: cap.write,
      writeErr: cap.writeErr,
      exit: cap.exit,
    });

    assert.equal(result.action, 'up-to-date');
    assert.match(cap.out.join(''), /Already up to date/);
    assert.deepEqual(result.stepsRun, []);
  });

  it('does NOT call checkDrift when a real version bump is needed', async () => {
    const driftCalls = [];
    const cap = makeCapture();

    await runUpdate({
      argv: [],
      currentVersion: '1.60.0',
      resolveTargetVersion: async () => '1.61.0', // newer → take bump path
      checkDrift: async () => {
        driftCalls.push('called');
        return true;
      },
      npmUpdate: async () => {},
      spawnPhase: async () => ({ ok: true, stdout: '', stderr: '' }),
      cwd: () => '/fake/consumer',
      resolveBinScript: () =>
        '/fake/consumer/node_modules/mandrel/bin/mandrel.js',
      surfaceChangelog: async () => {},
      write: cap.write,
      writeErr: cap.writeErr,
      exit: cap.exit,
    });

    assert.deepEqual(
      driftCalls,
      [],
      'checkDrift must NOT be called when a version bump is available',
    );
  });
});

describe('runUpdate — a pending migration counts as drift', () => {
  async function updateWithConfig(config) {
    const root = makeTempDir('mandrel-update-pending-');
    fs.writeFileSync(
      path.join(root, '.agentrc.json'),
      JSON.stringify(config, null, 2),
    );
    const { checkDrift: _injected, ...seams } = makeUpToDateSeams();
    const cap = makeCapture();
    const result = await runUpdate({
      argv: [],
      ...seams,
      cwd: () => root,
      write: cap.write,
      writeErr: cap.writeErr,
      exit: cap.exit,
    });
    fs.rmSync(root, { recursive: true, force: true });
    return { result, calls: seams.calls };
  }

  it('repairs a project whose config still sets a retired key', async () => {
    const { result, calls } = await updateWithConfig({
      delivery: { routing: { ceremonyProfile: 'strict' } },
    });
    assert.equal(result.action, 'resynced');
    assert.deepEqual(
      calls.filter((c) => c.startsWith('spawn:')),
      ['spawn:sync', 'spawn:sync-commands', 'spawn:sync-agents'],
    );
  });

  it('stays a no-op for a disabled lint gate, which is a valid value', async () => {
    const { result } = await updateWithConfig({
      project: { commands: { lint: null } },
    });
    assert.equal(result.action, 'up-to-date');
  });
});
