import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { COORDINATION_DISABLED_ENV } from './config/github.js';
import { TEST_TEMP_ROOT_ENV } from './config/temp-paths.js';
import { reapOnExit } from './test-temp.js';

/** Per-process memo: one scratch tree per runner process. */
let _createdScratchDir = null;

export function _clearTestScratchTempRootCache() {
  _createdScratchDir = null;
}

/**
 * Per-process scratch tempRoot keeping tests out of real `temp/` telemetry.
 * An inherited absolute root is reused; only the minting process reaps it.
 *
 * @param {NodeJS.ProcessEnv} [baseEnv=process.env]
 * @param {{ mkdtemp?: typeof mkdtempSync, onExit?: (fn: () => void) => void }} [deps]
 */
export function ensureTestScratchTempRoot(
  baseEnv = process.env,
  { mkdtemp = mkdtempSync, onExit } = {},
) {
  const existing = baseEnv?.[TEST_TEMP_ROOT_ENV];
  if (
    typeof existing === 'string' &&
    existing.length > 0 &&
    path.isAbsolute(existing)
  ) {
    return existing;
  }
  if (_createdScratchDir === null) {
    _createdScratchDir = mkdtemp(path.join(os.tmpdir(), 'mandrel-test-temp-')); // test-temp-allow: children inherit this path, so it lives outside the suite root.
    reapOnExit(_createdScratchDir, onExit ? { onExit } : {});
  }
  return _createdScratchDir;
}

/** No test child posts to or polls a live coordination channel. */
function withCoordinationOff(env) {
  env[COORDINATION_DISABLED_ENV] = '1';
  return env;
}

/** Settings of the calling shell that change what the suite resolves. */
function isSessionVariable(key) {
  return (
    key.startsWith('CLAUDE_CODE_REMOTE') ||
    key === 'AP_WORKTREE_ENABLED' ||
    key === 'NODE_PATH'
  );
}

/**
 * Env bag for test child processes:
 *
 *   - `NOTIFICATION_WEBHOOK_URL` is deleted (unless
 *     `MANDREL_ALLOW_TEST_WEBHOOKS=1`) so no test POSTs to a live endpoint;
 *   - `NODE_ENV` defaults to `test`;
 *   - every `GIT_*` is dropped: inside a git hook `GIT_DIR` points at the
 *     shared gitdir, and a fixture's `git init` there writes `core.bare=true`
 *     into the main checkout, breaking every worktree;
 *   - `CLAUDE_CODE_REMOTE*`, `AP_WORKTREE_ENABLED` and `NODE_PATH` are
 *     dropped, so the shell the suite starts from decides neither worktree
 *     isolation nor which packages resolve;
 *   - `MANDREL_TEST_TEMP_ROOT` points at the per-process scratch root;
 *   - `MANDREL_COORDINATION_DISABLED=1` turns the coordination channel off.
 *
 * @param {NodeJS.ProcessEnv} baseEnv
 * @returns {NodeJS.ProcessEnv}
 */
export function buildWebhookSafeTestEnv(baseEnv = process.env) {
  const env = Object.fromEntries(
    Object.entries(baseEnv).filter(
      ([k]) => !k.startsWith('GIT_') && !isSessionVariable(k),
    ),
  );
  env.NODE_ENV = baseEnv.NODE_ENV ?? 'test';
  if (env.MANDREL_ALLOW_TEST_WEBHOOKS !== '1') {
    delete env.NOTIFICATION_WEBHOOK_URL;
  }
  env[TEST_TEMP_ROOT_ENV] = ensureTestScratchTempRoot(baseEnv);
  return withCoordinationOff(env);
}
