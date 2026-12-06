import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');

const { applyBranchProtection } = await import(
  pathToFileURL(
    path.join(
      ROOT,
      '.agents',
      'scripts',
      'lib',
      'bootstrap',
      'branch-protection.js',
    ),
  ).href
);

/**
 * Build a minimal provider stub. `getBranchProtection` returns `existing`
 * when present (enables the diff-aware path) or `{ enabled: false }` for a
 * fresh create. `setBranchProtection` merges in the new contexts and records
 * the call.
 */
function makeStubProvider({ existing = null, throws = null } = {}) {
  const calls = { setBranchProtection: [] };
  return {
    calls,
    async getBranchProtection() {
      if (!existing) return { enabled: false, raw: null };
      return { enabled: true, raw: existing };
    },
    async setBranchProtection(branch, opts) {
      calls.setBranchProtection.push({ branch, opts });
      if (throws) throw throws;
      const existingContexts = existing?.required_status_checks?.contexts ?? [];
      const merged = [...existingContexts];
      const added = [];
      for (const c of opts.contexts) {
        if (!merged.includes(c)) {
          merged.push(c);
          added.push(c);
        }
      }
      return {
        created: existing == null,
        added,
        existing: existingContexts,
      };
    },
  };
}

function makeSettings({
  baseBranch = 'main',
  enforce = true,
  checks = [
    { name: 'lint', cmd: ['npm', 'run', 'lint'] },
    { name: 'test', cmd: ['npm', 'test'] },
    {
      name: 'baselines',
      cmd: ['node', '.agents/scripts/check-baselines.js'],
    },
  ],
} = {}) {
  return {
    baseBranch,
    github: {
      branchProtection: { enforce, requiredChecks: checks },
    },
  };
}

describe('applyBranchProtection (Epic #1142 Story #1157 contract)', () => {
  it('create-from-scratch: writes a fresh rule with requiredChecks contexts', async () => {
    const log = [];
    const provider = makeStubProvider({ existing: null });
    const result = await applyBranchProtection({
      provider,
      settings: makeSettings(),
      log: (m) => log.push(m),
    });
    assert.equal(result.status, 'created');
    assert.deepEqual(result.added, ['lint', 'test', 'baselines']);
    assert.deepEqual(result.existing, []);
    assert.equal(provider.calls.setBranchProtection.length, 1);
    const call = provider.calls.setBranchProtection[0];
    assert.equal(call.branch, 'main');
    assert.deepEqual(call.opts.contexts, ['lint', 'test', 'baselines']);
  });

  it('additive merge: preserves existing operator contexts and appends only missing names', async () => {
    const log = [];
    const provider = makeStubProvider({
      existing: {
        enforce_admins: { enabled: true },
        required_pull_request_reviews: { required_approving_review_count: 0 },
        required_status_checks: {
          strict: true,
          contexts: ['lint', 'security/scan', 'license/check'],
        },
      },
    });
    const result = await applyBranchProtection({
      provider,
      settings: makeSettings(),
      // The existing rule already has enforce_admins=true and approval=0 so
      // no HITL is needed; supply a stub that always approves anyway.
      hitlConfirm: async () => true,
      log: (m) => log.push(m),
    });
    assert.equal(result.status, 'merged');
    // `lint` was already present → not in `added`.
    // `security/scan` and `license/check` were operator-set → preserved.
    assert.deepEqual(result.added, ['test', 'baselines']);
    assert.deepEqual(result.existing, [
      'lint',
      'security/scan',
      'license/check',
    ]);
  });

  it('opt-out: enforce=false skips the call entirely', async () => {
    const log = [];
    const provider = makeStubProvider({ existing: null });
    const result = await applyBranchProtection({
      provider,
      settings: makeSettings({ enforce: false }),
      log: (m) => log.push(m),
    });
    assert.equal(result.status, 'skipped');
    assert.equal(result.reason, 'opt-out');
    assert.equal(provider.calls.setBranchProtection.length, 0);
    assert.ok(log.some((m) => m.includes('skipped')));
  });

  it('no-checks: empty requiredChecks skips with a clear reason', async () => {
    const log = [];
    const provider = makeStubProvider({ existing: null });
    const result = await applyBranchProtection({
      provider,
      settings: makeSettings({ checks: [] }),
      log: (m) => log.push(m),
    });
    assert.equal(result.status, 'skipped');
    assert.equal(result.reason, 'no-checks');
    assert.equal(provider.calls.setBranchProtection.length, 0);
  });

  it('absent requiredChecks block: skipped (no-checks)', async () => {
    const log = [];
    const provider = makeStubProvider({ existing: null });
    const result = await applyBranchProtection({
      provider,
      settings: { baseBranch: 'main', github: { branchProtection: {} } },
      log: (m) => log.push(m),
    });
    assert.equal(result.status, 'skipped');
    assert.equal(result.reason, 'no-checks');
  });

  it('failure: provider error returns failed summary without throwing', async () => {
    const log = [];
    const provider = makeStubProvider({
      throws: new Error('403 Forbidden — token missing admin:repo_hook'),
    });
    const result = await applyBranchProtection({
      provider,
      settings: makeSettings(),
      log: (m) => log.push(m),
    });
    assert.equal(result.status, 'failed');
    assert.match(result.reason, /403 Forbidden/);
    assert.ok(log.some((m) => m.includes('failed')));
  });

  it('honours a non-default base branch', async () => {
    const log = [];
    const provider = makeStubProvider({ existing: null });
    await applyBranchProtection({
      provider,
      settings: makeSettings({ baseBranch: 'trunk' }),
      log: (m) => log.push(m),
    });
    assert.equal(provider.calls.setBranchProtection[0].branch, 'trunk');
  });
});
