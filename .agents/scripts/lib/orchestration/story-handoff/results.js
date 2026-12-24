/**
 * What this Story's handoffs have proved, in the state file's `results`: each
 * check's last pass, under the digest of the content it read and a hash of its
 * command. Content and command decide whether it still holds, never a commit.
 */

import {
  assertCleanTree,
  contentDigests,
  digestFor,
  hashCommandConfig,
  recordAgain,
} from '../../validation-evidence.js';
import { headSha } from './shared.js';

/** Judges the rows a commit leaves behind, so it always runs after one. */
const JUDGES_FINAL_ROWS = 'post-capture';

/** The identity of a project's own command, as `evidence-gate.js` hashes it. */
export const commandOf = (ctx, { cmd, args }) =>
  hashCommandConfig({ cmd, args, cwd: ctx.cwd });

/** The identity of a Mandrel check, which reads the quality settings itself. */
export const settingsCommandOf = (ctx, { cmd, args = [] }) =>
  commandOf(ctx, { cmd, args: [...args, ctx.settings] });

/** @returns {object|null} `key`'s pass over this content with `command`. */
export function resultOf(ctx, key, command) {
  const result = ctx.state.results[key];
  const digest = digestFor(key, ctx.digests);
  const holds = result?.digest === digest && result?.command === command;
  return digest && holds ? result : null;
}

/** @param {object} [data] what a later run reads back beside the pass. */
export function recordResult(ctx, key, command, data = {}) {
  const digest = digestFor(key, ctx.digests);
  if (digest) ctx.state.results[key] = { digest, command, ...data };
}

/** Read the commit now checked out, after a merge or a commit moved it. */
export function moveHead(ctx) {
  ctx.head = headSha(ctx) ?? ctx.head;
  ctx.digests = contentDigests(ctx.cwd, ctx.git);
}

/**
 * Move to the commit the handoff just made. One of nothing but baseline rows
 * records every pass again under the new content, so it costs no check, and no
 * project hook that replays one, a second run.
 *
 * @param {string[]} paths every path in the commit.
 */
export function moveOverCommit(ctx, paths) {
  const from = ctx.digests?.tree;
  moveHead(ctx);
  const to = ctx.digests?.tree;
  if (!from || !to || !paths.every((p) => p.startsWith('baselines/'))) return;
  for (const [key, result] of Object.entries(ctx.state.results)) {
    if (result.digest === from && key !== JUDGES_FINAL_ROWS) result.digest = to;
  }
  try {
    assertCleanTree(ctx.cwd, ctx.git);
    recordAgain(
      { storyId: ctx.storyId, from, to },
      { cwd: ctx.evidenceCwd, standalone: true },
    );
  } catch (err) {
    ctx.progress('seat', `⚠️ passes not recorded again: ${err?.message ?? err}`);
  }
}
