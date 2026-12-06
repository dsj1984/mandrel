import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { applyBranchProtection } from '../../.agents/scripts/lib/bootstrap/branch-protection.js';

const REQUIRED_CHECKS = [
  { name: 'lint', cmd: ['npm', 'run', 'lint'] },
  { name: 'test', cmd: ['npm', 'test'] },
];

function makeSettings({
  enforce = true,
  requiredChecks = REQUIRED_CHECKS,
} = {}) {
  return { github: { branchProtection: { enforce, requiredChecks } } };
}

function makeProvider({ existing = null, throws = null } = {}) {
  const calls = { getBranchProtection: [], setBranchProtection: [] };
  return {
    calls,
    async getBranchProtection(branch) {
      calls.getBranchProtection.push(branch);
      return existing ? { enabled: true, raw: existing } : { enabled: false };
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
      return { created: !existing, added, existing: existingContexts };
    },
  };
}

describe('bootstrap/applyBranchProtection', () => {
  it('fresh rule: writes enforce_admins:true + 0-approval-count without HITL', async () => {
    const provider = makeProvider({ existing: null });
    const hitl = async () => {
      throw new Error('should not be called');
    };
    const result = await applyBranchProtection({
      provider,
      settings: makeSettings(),
      hitlConfirm: hitl,
    });
    assert.equal(result.status, 'created');
    assert.equal(provider.calls.setBranchProtection.length, 1);
    const opts = provider.calls.setBranchProtection[0].opts;
    assert.deepEqual(opts.contexts, ['lint', 'test']);
    assert.equal(opts.enforceAdmins, true);
    assert.equal(opts.requiredApprovingReviewCount, 0);
  });

  it('existing-in-target-state: additive append of new contexts, no HITL', async () => {
    const provider = makeProvider({
      existing: {
        required_status_checks: { strict: true, contexts: ['lint'] },
        enforce_admins: { enabled: true },
        required_pull_request_reviews: {
          required_approving_review_count: 0,
        },
        restrictions: null,
      },
    });
    let hitlCalls = 0;
    const result = await applyBranchProtection({
      provider,
      settings: makeSettings(),
      hitlConfirm: async () => {
        hitlCalls++;
        return true;
      },
    });
    assert.equal(result.status, 'merged');
    assert.deepEqual(result.added, ['test']);
    assert.equal(hitlCalls, 0);
  });

  it('divergent existing rule: HITL declines → no write, status=skipped', async () => {
    const provider = makeProvider({
      existing: {
        required_status_checks: { strict: true, contexts: ['lint'] },
        enforce_admins: { enabled: false }, // diverges from target
        required_pull_request_reviews: {
          required_approving_review_count: 2, // diverges from target
        },
        restrictions: null,
      },
    });
    let proposedSeen = null;
    const result = await applyBranchProtection({
      provider,
      settings: makeSettings(),
      hitlConfirm: async ({ proposed }) => {
        proposedSeen = proposed;
        return false;
      },
    });
    assert.equal(result.status, 'skipped');
    assert.equal(result.reason, 'hitl-declined');
    assert.equal(provider.calls.setBranchProtection.length, 0);
    assert.equal(proposedSeen.enforce_admins, true);
    assert.equal(proposedSeen.required_approving_review_count, 0);
  });

  it('divergent existing rule: HITL approves → PATCH lands with overrides', async () => {
    const provider = makeProvider({
      existing: {
        required_status_checks: { strict: true, contexts: ['lint'] },
        enforce_admins: { enabled: false },
        required_pull_request_reviews: {
          required_approving_review_count: 2,
        },
        restrictions: null,
      },
    });
    const result = await applyBranchProtection({
      provider,
      settings: makeSettings(),
      hitlConfirm: async () => true,
    });
    assert.equal(result.status, 'merged');
    const opts = provider.calls.setBranchProtection[0].opts;
    assert.equal(opts.enforceAdmins, true);
    assert.equal(opts.requiredApprovingReviewCount, 0);
  });

  it('non-TTY (no hitlConfirm supplied) defaults to abort on divergent rule', async () => {
    const provider = makeProvider({
      existing: {
        required_status_checks: { strict: true, contexts: ['lint'] },
        enforce_admins: { enabled: false },
        required_pull_request_reviews: null,
        restrictions: null,
      },
    });
    const result = await applyBranchProtection({
      provider,
      settings: makeSettings(),
      // hitlConfirm omitted → defaults to false
    });
    assert.equal(result.status, 'skipped');
    assert.equal(result.reason, 'hitl-declined');
    assert.equal(provider.calls.setBranchProtection.length, 0);
  });

  it('opt-out: enforce=false skips entirely', async () => {
    const provider = makeProvider({ existing: null });
    const result = await applyBranchProtection({
      provider,
      settings: makeSettings({ enforce: false }),
    });
    assert.equal(result.status, 'skipped');
    assert.equal(result.reason, 'opt-out');
    assert.equal(provider.calls.setBranchProtection.length, 0);
  });

  it('no-checks: empty requiredChecks skips', async () => {
    const provider = makeProvider({ existing: null });
    const result = await applyBranchProtection({
      provider,
      settings: makeSettings({ requiredChecks: [] }),
    });
    assert.equal(result.status, 'skipped');
    assert.equal(result.reason, 'no-checks');
  });

  it('retired quality.prGate shape is not read: skipped as no-checks, no write', async () => {
    const provider = makeProvider({ existing: null });
    const result = await applyBranchProtection({
      provider,
      settings: {
        quality: {
          prGate: { checks: REQUIRED_CHECKS, enforceBranchProtection: true },
        },
      },
    });
    assert.equal(result.status, 'skipped');
    assert.equal(result.reason, 'no-checks');
    assert.equal(provider.calls.getBranchProtection.length, 0);
    assert.equal(provider.calls.setBranchProtection.length, 0);
  });

  it('write failure: returns failed without throwing', async () => {
    const provider = makeProvider({
      existing: null,
      throws: new Error('403 Forbidden'),
    });
    const result = await applyBranchProtection({
      provider,
      settings: makeSettings(),
    });
    assert.equal(result.status, 'failed');
    assert.match(result.reason, /403 Forbidden/);
  });

  // Empty-repo / missing-base-branch handling.
  //
  // On a fresh repo with no commits, the base branch (`main`) hasn't been
  // pushed yet, so the protection PUT would 404 with a confusing transport
  // error. `applyBranchProtection` now consults `provider.branchExists()`
  // first and returns a clean `skipped (no-base-branch)` rather than
  // making operators discover the `enforce: false` opt-out by reading the
  // failure message.
  it('Story #2018: missing base branch short-circuits with no-base-branch skip', async () => {
    const provider = makeProvider({ existing: null });
    provider.branchExists = async () => false;
    const result = await applyBranchProtection({
      provider,
      settings: makeSettings(),
    });
    assert.equal(result.status, 'skipped');
    assert.equal(result.reason, 'no-base-branch');
    assert.equal(provider.calls.setBranchProtection.length, 0);
    assert.equal(provider.calls.getBranchProtection.length, 0);
  });

  it('Story #2018: branchExists()=true proceeds to read+write protection', async () => {
    const provider = makeProvider({ existing: null });
    let probed = 0;
    provider.branchExists = async () => {
      probed += 1;
      return true;
    };
    const result = await applyBranchProtection({
      provider,
      settings: makeSettings(),
    });
    assert.equal(probed, 1);
    assert.equal(result.status, 'created');
    assert.equal(provider.calls.setBranchProtection.length, 1);
  });

  it('Story #2018: branchExists() probe failure does not block the write attempt', async () => {
    // A transient probe failure (network, scope) must not short-circuit
    // the write — we degrade to the legacy "attempt the PUT and surface
    // whatever happens" path.
    const provider = makeProvider({ existing: null });
    provider.branchExists = async () => {
      throw new Error('probe transport error');
    };
    const result = await applyBranchProtection({
      provider,
      settings: makeSettings(),
    });
    assert.equal(result.status, 'created');
    assert.equal(provider.calls.setBranchProtection.length, 1);
  });

  it('Story #2018: providers without branchExists() retain legacy behaviour', async () => {
    // Provider implementations that haven't been upgraded (legacy
    // adapters, older test fakes) must continue to work without the
    // existence probe.
    const provider = makeProvider({ existing: null });
    const result = await applyBranchProtection({
      provider,
      settings: makeSettings(),
    });
    assert.equal(result.status, 'created');
    assert.equal(provider.calls.setBranchProtection.length, 1);
  });
});
