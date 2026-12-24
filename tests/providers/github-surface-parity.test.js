/**
 * Surface-parity test for the thin-composer GitHubProvider.
 *
 * Asserts that the thin composer delegates each public method to a concrete
 * gateway — i.e. a fixture-stubbed gateway return value is returned verbatim
 * by the provider's method — and that it installs no other forward.
 */

import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { GitHubProvider } from '../../.agents/scripts/providers/github.js';

function buildProvider() {
  const provider = new GitHubProvider(
    { owner: 'octo', repo: 'demo', projectNumber: 1, projectOwner: 'octo' },
    { gh: { api: async () => ({ stdout: '{}' }) } },
  );

  // Every gateway is replaced with an object whose method names match the
  // ones the thin composer reaches for. Each method returns a sentinel so
  // the parity assertion in the second test can pick up the exact return.
  provider.tickets = {
    getTicket: async () => 'tickets.getTicket',
    createIssue: async () => 'tickets.createIssue',
    updateTicket: async () => 'tickets.updateTicket',
    _applyLabelMutations: async () => 'tickets._applyLabelMutations',
  };
  provider.subIssues = {
    getNativeSubIssues: async () => 'subIssues.getNativeSubIssues',
  };
  provider.comments = {
    getTicketComments: async () => 'comments.getTicketComments',
    getRepoCommentsSince: async () => 'comments.getRepoCommentsSince',
    updateComment: async () => 'comments.updateComment',
    postComment: async () => 'comments.postComment',
  };
  provider.labels = {
    ensureLabels: async () => 'labels.ensureLabels',
    listLabels: async () => 'labels.listLabels',
    deleteLabel: async () => 'labels.deleteLabel',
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
    searchIssues: async () => 'issues.searchIssues',
    listIssuesByLabel: async () => 'issues.listIssuesByLabel',
    listTicketsByLabel: async () => 'issues.listTicketsByLabel',
    getParentIssue: async () => 'issues.getParentIssue',
    getEpic: async () => 'issues.getEpic',
    branchExists: async () => 'issues.branchExists',
  };
  return provider;
}

describe('providers/github.js — surface parity (Story #2462 / Task #2481)', () => {
  it('every thin-composer method delegates verbatim to its gateway', async () => {
    const provider = buildProvider();

    // Map of public method on the provider → expected sentinel from the
    // stubbed gateway.
    const cases = [
      ['getTicket', [1], 'tickets.getTicket'],
      ['createIssue', [{}], 'tickets.createIssue'],
      ['updateTicket', [1, {}], 'tickets.updateTicket'],
      ['_applyLabelMutations', [1, {}, false], 'tickets._applyLabelMutations'],
      ['getNativeSubIssues', ['NODE', 1], 'subIssues.getNativeSubIssues'],
      ['listTicketsByLabel', [{}], 'issues.listTicketsByLabel'],
      ['getParentIssue', [1], 'issues.getParentIssue'],
      ['getTicketComments', [1], 'comments.getTicketComments'],
      [
        'getRepoCommentsSince',
        ['2026-11-01T00:00:00Z'],
        'comments.getRepoCommentsSince',
      ],
      ['updateComment', [1, {}], 'comments.updateComment'],
      ['postComment', [1, {}], 'comments.postComment'],
      ['ensureLabels', [[]], 'labels.ensureLabels'],
      ['listLabels', [], 'labels.listLabels'],
      ['deleteLabel', ['x'], 'labels.deleteLabel'],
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
      ['searchIssues', [{}], 'issues.searchIssues'],
      ['listIssuesByLabel', [{}], 'issues.listIssuesByLabel'],
      ['getEpic', [1], 'issues.getEpic'],
      ['branchExists', ['main'], 'issues.branchExists'],
    ];

    for (const [method, args, expected] of cases) {
      const result = await provider[method](...args);
      assert.equal(
        result,
        expected,
        `GitHubProvider.${method}() should delegate to ${expected}`,
      );
    }

    const own = ['constructor', 'getDependencyWriteContext'];
    assert.deepEqual(
      Object.getOwnPropertyNames(GitHubProvider.prototype)
        .filter((name) => !own.includes(name))
        .sort(),
      cases.map(([name]) => name).sort(),
    );
  });
});
