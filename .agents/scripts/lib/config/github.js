/**
 * `github.*` accessor. `branchProtection.requiredChecks` is the SSOT
 * `/agents-bootstrap-github` registers as required-status checks.
 */

import { isObject } from '../json-utils.js';

/**
 * A consumer default naming checks a typical consumer CI produces; it is not
 * a copy of Mandrel's own CI, whose names live in its `.agentrc.json`.
 */
export const DEFAULT_REQUIRED_CHECKS = Object.freeze([
  Object.freeze({
    name: 'lint',
    cmd: Object.freeze(['npm', 'run', 'lint']),
  }),
  Object.freeze({
    name: 'test',
    cmd: Object.freeze(['npm', 'test']),
  }),
  Object.freeze({
    name: 'baselines',
    cmd: Object.freeze(['node', '.agents/scripts/check-baselines.js']),
  }),
]);

export const BRANCH_PROTECTION_DEFAULTS = Object.freeze({
  enforce: true,
  requiredChecks: DEFAULT_REQUIRED_CHECKS,
});

export const MERGE_METHODS_DEFAULTS = Object.freeze({
  allow_squash_merge: true,
  allow_rebase_merge: false,
  allow_merge_commit: false,
  allow_auto_merge: true,
  delete_branch_on_merge: true,
});

export const NOTIFICATIONS_DEFAULTS = Object.freeze({
  mentionOperator: false,
  commentEvents: Object.freeze([
    'state-transition',
    'story-merged',
    'operator-message',
  ]),
  webhookEvents: Object.freeze([
    'state-transition',
    'story-merged',
    'story-closing',
    'operator-message',
    'merge.unlanded',
    'merge.flip-failed',
    'coordination',
  ]),
});

/** `'1'` turns the coordination channel off for one process. */
export const COORDINATION_DISABLED_ENV = 'MANDREL_COORDINATION_DISABLED';

export const COORDINATION_DEFAULTS = Object.freeze({
  enabled: true,
  trustedAuthors: Object.freeze([]),
});

/**
 * `github.coordination` with the environment kill switch applied.
 *
 * @param {object | null | undefined} config
 * @param {NodeJS.ProcessEnv} [env=process.env]
 * @returns {{ enabled: boolean, trustedAuthors: string[] }}
 */
export function getCoordination(config, env = process.env) {
  const raw = config?.github?.coordination ?? {};
  return {
    enabled:
      env?.[COORDINATION_DISABLED_ENV] !== '1' &&
      (raw.enabled ?? COORDINATION_DEFAULTS.enabled) !== false,
    trustedAuthors: Array.isArray(raw.trustedAuthors)
      ? raw.trustedAuthors
      : [...COORDINATION_DEFAULTS.trustedAuthors],
  };
}

/**
 * Shallow overlay; `requiredChecks` is replaced wholesale when present.
 *
 * @param {object | null | undefined} config
 * @returns {{
 *   owner: string|null,
 *   repo: string|null,
 *   projectNumber: number|null,
 *   projectOwner: string|null,
 *   operatorHandle: string|null,
 *   cliConfigDir: string|null,
 *   branchProtection: { enforce: boolean, requiredChecks: Array<{name:string,cmd:readonly string[]}> },
 *   mergeMethods: typeof MERGE_METHODS_DEFAULTS,
 *   notifications: typeof NOTIFICATIONS_DEFAULTS,
 * }}
 */
export function getGitHub(config) {
  const gh = config?.github ?? config ?? {};
  const userBranchProtection =
    gh.branchProtection && typeof gh.branchProtection === 'object'
      ? gh.branchProtection
      : {};
  const userMergeMethods =
    gh.mergeMethods && typeof gh.mergeMethods === 'object'
      ? gh.mergeMethods
      : {};
  const userNotifications = gh.notifications ?? {};
  return {
    owner: gh.owner ?? null,
    repo: gh.repo ?? null,
    projectNumber: gh.projectNumber ?? null,
    projectOwner: gh.projectOwner ?? null,
    operatorHandle: gh.operatorHandle ?? null,
    cliConfigDir: gh.cliConfigDir ?? null,
    branchProtection: {
      enforce:
        typeof userBranchProtection.enforce === 'boolean'
          ? userBranchProtection.enforce
          : BRANCH_PROTECTION_DEFAULTS.enforce,
      requiredChecks: Array.isArray(userBranchProtection.requiredChecks)
        ? userBranchProtection.requiredChecks
        : [...DEFAULT_REQUIRED_CHECKS],
    },
    mergeMethods: { ...MERGE_METHODS_DEFAULTS, ...userMergeMethods },
    notifications: {
      mentionOperator:
        typeof userNotifications.mentionOperator === 'boolean'
          ? userNotifications.mentionOperator
          : NOTIFICATIONS_DEFAULTS.mentionOperator,
      commentEvents: Array.isArray(userNotifications.commentEvents)
        ? userNotifications.commentEvents
        : [...NOTIFICATIONS_DEFAULTS.commentEvents],
      webhookEvents: Array.isArray(userNotifications.webhookEvents)
        ? userNotifications.webhookEvents
        : [...NOTIFICATIONS_DEFAULTS.webhookEvents],
    },
  };
}

/**
 * `GH_OPERATOR_HANDLE` beats `github.operatorHandle` (cloud sessions have no
 * `.agentrc.local.json`). Only an existing `github` block is touched: a lone
 * handle would fail its required `owner` / `repo`.
 */
export function applyOperatorHandleEnv(read, env = process.env) {
  const handle = String(env.GH_OPERATOR_HANDLE ?? '').trim();
  const github = read.raw?.github;
  if (handle.length === 0 || !isObject(github)) return read;
  const operatorHandle = handle.startsWith('@') ? handle : `@${handle}`;
  return {
    ...read,
    raw: { ...read.raw, github: { ...github, operatorHandle } },
  };
}
