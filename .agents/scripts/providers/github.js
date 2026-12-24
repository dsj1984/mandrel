/**
 * GitHub Provider — composition root. The constructor wires gateways via
 * `composeGateways()`; the `DELEGATIONS` table installs the
 * public surface as one-line forwards to them. Only the error
 * classifiers are re-exported; import anything else from `./github/<sub>.js`.
 */

import { createGh } from '../lib/gh-exec.js';
import { createInlineTicketCache } from './github/cache.js';
import { composeGateways } from './github/compose.js';
import {
  classifyGithubError,
  extractErrorFields,
  isPermissionSignal,
  isTransientByCodeOrMessage,
  isTransientStatus,
} from './github/errors.js';
import { gateProviderGh } from './github/identity.js';
import * as projects from './github/projects-v2-graphql.js';

export {
  classifyGithubError,
  extractErrorFields,
  isPermissionSignal,
  isTransientByCodeOrMessage,
  isTransientStatus,
};

/**
 * Per-`gh`-subprocess ceiling so a stalled socket can't hang orchestration;
 * the resulting `GhExecTimeoutError` classifies as transient and is retried.
 */
const GH_DEFAULT_TIMEOUT_MS = 60_000;

export class GitHubProvider {
  constructor(config, opts = {}) {
    this.owner = config.owner;
    this.repo = config.repo;
    this.projectNumber = config.projectNumber ?? null;
    this.projectOwner = config.projectOwner ?? config.owner;
    this.projectName = config.projectName ?? null;
    this.operatorHandle = config.operatorHandle ?? null;
    // An injected `opts.gh` is honored as-is (test seam).
    this._gh = gateProviderGh(
      opts.gh ?? createGh(undefined, { timeoutMs: GH_DEFAULT_TIMEOUT_MS }),
      this.operatorHandle,
      opts,
    );
    this._cache = createInlineTicketCache();
    composeGateways(this);
  }

  /**
   * What `blocked-by-add.js` needs for the dependencies REST API, lent
   * explicitly so orchestration callers never reach into `provider._gh`.
   *
   * @returns {{ gh: object, owner: string, repo: string }}
   */
  getDependencyWriteContext() {
    return { gh: this._gh, owner: this.owner, repo: this.repo };
  }

  static isInsufficientScopes(err) {
    return projects.isInsufficientScopes(err);
  }
}

/** `[publicMethod, 'gateway.method']` → async prototype forwarder. */
const DELEGATIONS = [
  ['graphql', 'issues.ghGraphql'],
  ['searchIssues', 'issues.searchIssues'],
  ['listIssuesByLabel', 'issues.listIssuesByLabel'],
  ['listTicketsByLabel', 'issues.listTicketsByLabel'],
  ['getParentIssue', 'issues.getParentIssue'],
  ['getEpic', 'issues.getEpic'],
  ['branchExists', 'issues.branchExists'],
  ['getTicket', 'tickets.getTicket'],
  ['createIssue', 'tickets.createIssue'],
  ['updateTicket', 'tickets.updateTicket'],
  ['_applyLabelMutations', 'tickets._applyLabelMutations'],
  ['getNativeSubIssues', 'subIssues.getNativeSubIssues'],
  ['getTicketComments', 'comments.getTicketComments'],
  ['getRepoCommentsSince', 'comments.getRepoCommentsSince'],
  ['updateComment', 'comments.updateComment'],
  ['postComment', 'comments.postComment'],
  ['getBranchProtection', 'branchProtection.getBranchProtection'],
  ['setBranchProtection', 'branchProtection.setBranchProtection'],
  ['ensureLabels', 'labels.ensureLabels'],
  ['listLabels', 'labels.listLabels'],
  ['deleteLabel', 'labels.deleteLabel'],
  ['getMergeMethods', 'mergeMethods.getMergeMethods'],
  ['setMergeMethods', 'mergeMethods.setMergeMethods'],
  ['resolveOrCreateProject', 'projectBoard.resolveOrCreateProject'],
  ['ensureStatusField', 'projectBoard.ensureStatusField'],
  ['ensureProjectFields', 'projectBoard.ensureProjectFields'],
];
for (const [name, target] of DELEGATIONS) {
  const [gw, method] = target.split('.');
  GitHubProvider.prototype[name] = async function (...args) {
    return this[gw][method](...args);
  };
}
