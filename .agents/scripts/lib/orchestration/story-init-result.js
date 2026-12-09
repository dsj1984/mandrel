/**
 * The `single-story-init.js` result envelope, composed in one place: the
 * fields the caller acts on (`workCwd`, `dependenciesInstalled`,
 * `remoteVerified`, `checklistPath`) plus the full detail the terse-result
 * log keeps.
 */

import { pinRunScopedConfig } from './run-scoped-config.js';
import { stageTitle } from './run-session-title.js';

const INSTALL_FLAGS = Object.freeze({ installed: 'true', failed: 'false' });

/**
 * @param {{ title?: string }} args.story
 * @param {{ worktreeEnabled: boolean }} args.runtime
 * @param {{ status: string }} args.installStatus
 * @param {{ remoteVerified: boolean, remoteUrl?: string, detail?: string }} args.remote
 * @param {{ status: string, reason?: string }|null} [args.boardSync]
 * @param {{ events: object[] }|null} [args.coordination] `null` on a dry run.
 * @returns {{ result: object, summary: object }}
 */
export function composeStoryInitResult({
  storyId,
  storyBranch,
  baseBranch,
  config,
  story,
  runtime,
  workCwd,
  worktreeCreated,
  installStatus,
  worktreeSweep,
  dryRun,
  remote,
  checklistPath,
  boardSync = null,
  coordination = null,
}) {
  const dependenciesInstalled =
    INSTALL_FLAGS[installStatus.status] ?? 'skipped';
  const sessionTitle = storyStartTitle(config, storyId, dryRun);
  const result = {
    storyId,
    epicId: null,
    standalone: true,
    storyBranch,
    baseBranch,
    // Write half of the run-scoped config pin; `baseBranch` is close's fallback.
    runScopedConfig: pinRunScopedConfig(config),
    storyTitle: story.title,
    worktreeEnabled: runtime.worktreeEnabled,
    workCwd,
    worktreeCreated,
    installStatus,
    dependenciesInstalled,
    installFailed: installStatus.status === 'failed',
    // Closed-Story worktree sweep outcome; a failure degrades here, never
    // into an init failure. `null` under --dry-run.
    worktreeSweep: worktreeSweep ?? null,
    dryRun,
    remoteVerified: remote.remoteVerified,
    remoteProbe: { remoteUrl: remote.remoteUrl, detail: remote.detail },
    // Footprint-matched write-time checklist (null when no lens matches) —
    // the same Story-scoped path a multi-Story dispatch prompt names.
    checklistPath,
    boardSync,
    coordination,
    sessionTitle,
  };
  const summary = {
    storyId,
    storyBranch,
    workCwd,
    worktreeCreated,
    dependenciesInstalled,
    remoteVerified: remote.remoteVerified,
    checklistPath,
    dryRun,
    boardSync: summarizeBoardSync(boardSync),
    sessionTitle,
  };
  return { result, summary };
}

/** A dry run starts nothing, so it titles nothing. */
function storyStartTitle(config, storyId, dryRun) {
  return dryRun ? null : stageTitle(config, 'deliver', { ids: [storyId] });
}

function summarizeBoardSync(boardSync) {
  if (!boardSync) return null;
  if (!boardSync.reason) return boardSync.status;
  return `${boardSync.status} (${boardSync.reason})`;
}

/**
 * Who owns `workCwd` and how it was found, beside it in both halves; `null`
 * without worktree isolation.
 *
 * @param {{ result: object, summary: object }} composed
 * @param {{ worktreeOwner?: string|null, worktreeSource?: string|null }} provisioned
 */
export function withWorktreeIdentity(
  composed,
  { worktreeOwner = null, worktreeSource = null },
) {
  const identity = { worktreeOwner, worktreeSource };
  return {
    result: { ...composed.result, ...identity },
    summary: { ...composed.summary, ...identity },
  };
}
