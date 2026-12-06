/**
 * Surface-parity test for the thin-composer GitHubProvider.
 *
 * This test asserts:
 *
 *   1. Every async/sync method declared on `ITicketingProvider` is present
 *      on `GitHubProvider`.
 *   2. The thin composer delegates each one to a concrete gateway — i.e.
 *      a fixture-stubbed gateway return value is returned verbatim by the
 *      provider's method.
 */

import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { ITicketingProvider } from '../../.agents/scripts/lib/ITicketingProvider.js';
import { GitHubProvider } from '../../.agents/scripts/providers/github.js';

function buildProvider() {
  const provider = new GitHubProvider(
    { owner: 'octo', repo: 'demo', projectNumber: 1, projectOwner: 'octo' },
    { token: 'ghp_test', gh: { api: async () => ({ stdout: '{}' }) } },
  );

  // Every gateway is replaced with an object whose method names match the
  // ones the thin composer reaches for. Each method returns a sentinel so
  // the parity assertion in the second test can pick up the exact return.
  provider.tickets = {
    getTicket: async () => 'tickets.getTicket',
    getTickets: async () => 'tickets.getTickets',
    primeTicketCache: () => 'tickets.primeTicketCache',
    invalidateTicket: () => 'tickets.invalidateTicket',
    getTicketDependencies: async () => 'tickets.getTicketDependencies',
    updateTicket: async () => 'tickets.updateTicket',
    _applyLabelMutations: async () => 'tickets._applyLabelMutations',
  };
  provider.subIssues = {
    getNativeSubIssues: async () => 'subIssues.getNativeSubIssues',
  };
  provider.comments = {
    getTicketComments: async () => 'comments.getTicketComments',
    getRepoCommentsSince: async () => 'comments.getRepoCommentsSince',
    deleteComment: async () => 'comments.deleteComment',
    postComment: async () => 'comments.postComment',
  };
  provider.labels = {
    ensureLabels: async () => 'labels.ensureLabels',
    _reconcileLabelsPresence: async () => 'labels._reconcileLabelsPresence',
    _normalizeLabelListResult: () => 'labels._normalizeLabelListResult',
  };
  provider.branchProtection = {
    getBranchProtection: async () => 'branchProtection.getBranchProtection',
    setBranchProtection: async () => 'branchProtection.setBranchProtection',
  };
  provider.mergeMethods = {
    getMergeMethods: async () => 'mergeMethods.getMergeMethods',
    setMergeMethods: async () => 'mergeMethods.setMergeMethods',
  };
  provider.projectBoard = {
    resolveOrCreateProject: async () => 'projectBoard.resolveOrCreateProject',
    ensureStatusField: async () => 'projectBoard.ensureStatusField',
    ensureProjectFields: async () => 'projectBoard.ensureProjectFields',
  };
  provider.issues = {
    ghGraphql: async () => 'issues.ghGraphql',
    listIssuesByLabel: async () => 'issues.listIssuesByLabel',
    listTicketsByLabel: async () => 'issues.listTicketsByLabel',
    getParentIssue: async () => 'issues.getParentIssue',
    getEpic: async () => 'issues.getEpic',
    branchExists: async () => 'issues.branchExists',
    getSubTickets: async () => 'issues.getSubTickets',
    _getChecklistChildren: () => 'issues._getChecklistChildren',
    _getReferencedChildren: async () => 'issues._getReferencedChildren',
  };
  return provider;
}

const REQUIRED_INTERFACE_METHODS = Object.getOwnPropertyNames(
  ITicketingProvider.prototype,
).filter((name) => name !== 'constructor');

describe('providers/github.js — surface parity (Story #2462 / Task #2481)', () => {
  it('GitHubProvider exposes every method declared on ITicketingProvider', () => {
    const proto = Object.getOwnPropertyNames(GitHubProvider.prototype);
    for (const method of REQUIRED_INTERFACE_METHODS) {
      assert.ok(
        proto.includes(method),
        `GitHubProvider is missing the ITicketingProvider method '${method}'`,
      );
      assert.equal(
        typeof GitHubProvider.prototype[method],
        'function',
        `GitHubProvider.${method} is not a function`,
      );
    }
  });

  it('every thin-composer method delegates verbatim to its gateway', async () => {
    const provider = buildProvider();

    // Map of public method on the provider → expected sentinel from the
    // stubbed gateway. Together these cover the ITicketingProvider surface
    // plus the underscore-prefixed accessors external tests reach for.
    const cases = [
      ['getTicket', [1], 'tickets.getTicket'],
      ['getTickets', [1], 'tickets.getTickets'],
      ['getTicketDependencies', [1], 'tickets.getTicketDependencies'],
      ['updateTicket', [1, {}], 'tickets.updateTicket'],
      ['_applyLabelMutations', [1, {}, false], 'tickets._applyLabelMutations'],
      // sub-issues — the declared port and the legacy private alias must
      // reach the same gateway method, or the two can answer differently
      // while the older name is being retired.
      ['getNativeSubIssues', ['NODE', 1], 'subIssues.getNativeSubIssues'],
      ['_getNativeSubIssues', ['NODE', 1], 'subIssues.getNativeSubIssues'],
      ['listTicketsByLabel', [{}], 'issues.listTicketsByLabel'],
      ['getParentIssue', [1], 'issues.getParentIssue'],
      ['getTicketComments', [1], 'comments.getTicketComments'],
      [
        'getRepoCommentsSince',
        ['2026-11-01T00:00:00Z'],
        'comments.getRepoCommentsSince',
      ],
      ['deleteComment', [1], 'comments.deleteComment'],
      ['postComment', [1, {}], 'comments.postComment'],
      ['ensureLabels', [[]], 'labels.ensureLabels'],
      ['_reconcileLabelsPresence', [[]], 'labels._reconcileLabelsPresence'],
      ['getBranchProtection', ['main'], 'branchProtection.getBranchProtection'],
      [
        'setBranchProtection',
        ['main', {}],
        'branchProtection.setBranchProtection',
      ],
      ['getMergeMethods', [], 'mergeMethods.getMergeMethods'],
      ['setMergeMethods', [{}], 'mergeMethods.setMergeMethods'],
      ['resolveOrCreateProject', [{}], 'projectBoard.resolveOrCreateProject'],
      ['ensureStatusField', [[]], 'projectBoard.ensureStatusField'],
      ['ensureProjectFields', [[]], 'projectBoard.ensureProjectFields'],
      ['graphql', ['query {}'], 'issues.ghGraphql'],
      ['listIssuesByLabel', [{}], 'issues.listIssuesByLabel'],
      ['getEpic', [1], 'issues.getEpic'],
      ['branchExists', ['main'], 'issues.branchExists'],
      ['getSubTickets', [1], 'issues.getSubTickets'],
      ['_getReferencedChildren', [1], 'issues._getReferencedChildren'],
    ];

    for (const [method, args, expected] of cases) {
      const result = await provider[method](...args);
      assert.equal(
        result,
        expected,
        `GitHubProvider.${method}() should delegate to ${expected}`,
      );
    }

    // Synchronous delegations — `primeTicketCache` / `invalidateTicket`
    // are void-returning (the gateway versions also drop returns). Spy on
    // them via call-tracking instead of return-value parity.
    let primed = null;
    let invalidated = null;
    provider.tickets.primeTicketCache = (t) => {
      primed = t;
    };
    provider.tickets.invalidateTicket = (id) => {
      invalidated = id;
    };
    provider.primeTicketCache(['x']);
    provider.invalidateTicket(42);
    assert.deepEqual(primed, ['x']);
    assert.equal(invalidated, 42);

    assert.equal(
      provider._normalizeLabelListResult({}),
      'labels._normalizeLabelListResult',
    );
    assert.equal(
      provider._getChecklistChildren(''),
      'issues._getChecklistChildren',
    );
  });
});
