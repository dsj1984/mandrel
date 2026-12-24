/**
 * review-providers/claude-cli.js — whether the `claude` CLI is on PATH.
 */

import { spawnSync } from 'node:child_process';

/**
 * Synchronous so a missing CLI surfaces at construction, not mid-review.
 * Shared by every `claude --print` caller.
 *
 * @param {{ spawnFn?: typeof spawnSync }} [opts]
 */
export function probeClaudeCli(opts = {}) {
  const spawnFn = opts.spawnFn ?? spawnSync;
  try {
    const result = spawnFn('claude', ['--version'], {
      encoding: 'utf-8',
      shell: process.platform === 'win32',
      timeout: 5000,
    });
    return (result?.status ?? 1) === 0;
  } catch {
    return false;
  }
}
