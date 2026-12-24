/**
 * Single source of truth for every path under `project.paths.tempRoot`:
 * `run-<id>/…` and `run-<eid>/stories/story-<sid>/…`, with standalone
 * Stories under `standalone/stories/story-<sid>/`.
 *
 * A relative tempRoot is anchored to the main checkout root (parent of
 * `git rev-parse --git-common-dir`), not cwd, so a writer inside a Story
 * worktree and the host reading from the main checkout converge on one file.
 */

import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { reapOnExit } from '../test-temp.js';
import { _clearGitRootCaches, mainCheckoutRoot } from './git-roots.js';

export { mainCheckoutRoot } from './git-roots.js';

export function _clearMainCheckoutRootCache() {
  _clearGitRootCaches();
}

/**
 * Absolute scratch tempRoot the test bootstrap arms, so any writer reaching a
 * relative root under test lands in scratch, not the repo's `temp/`.
 */
export const TEST_TEMP_ROOT_ENV = 'MANDREL_TEST_TEMP_ROOT';

/**
 * Only an absolute override is honoured; a relative one would re-anchor
 * into the repo and defeat the isolation.
 *
 * @param {NodeJS.ProcessEnv} [env=process.env]
 */
function testScratchTempRoot(env = process.env) {
  const override = env?.[TEST_TEMP_ROOT_ENV];
  return typeof override === 'string' &&
    override.length > 0 &&
    path.isAbsolute(override)
    ? override
    : null;
}

/** `'1'` opts a test-context process back into the real `temp/` tree. */
export const TEST_ALLOW_REAL_TEMP_ENV = 'MANDREL_TEST_ALLOW_REAL_TEMP';

let _testContextScratchDir = null;

export function _clearTestContextScratchCache() {
  _testContextScratchDir = null;
}

/**
 * `NODE_TEST_CONTEXT` (set on every node:test child) or a `--test` execArgv.
 *
 * @param {NodeJS.ProcessEnv} [env=process.env]
 */
function inNodeTestContext(env = process.env, execArgv = process.execArgv) {
  return (
    Boolean(env?.NODE_TEST_CONTEXT) ||
    (Array.isArray(execArgv) && execArgv.includes('--test'))
  );
}

/**
 * Absolute roots pass verbatim. A relative root joins, in order: the armed
 * scratch override; a lazily-created per-process scratch dir when this is a
 * node:test context (published to children via the env) unless
 * `TEST_ALLOW_REAL_TEMP_ENV=1`; the main checkout root; else stays relative.
 *
 * @param {NodeJS.ProcessEnv} [env=process.env]
 * @param {{ mkdtemp?: typeof mkdtempSync, execArgv?: string[], onExit?: (fn: () => void) => void }} [deps]
 */
export function anchorTempRoot(tempRoot, env = process.env, deps = {}) {
  if (path.isAbsolute(tempRoot)) return tempRoot;
  const scratch = testScratchTempRoot(env);
  if (scratch) return path.join(scratch, tempRoot);
  const execArgv = deps.execArgv ?? process.execArgv;
  if (
    inNodeTestContext(env, execArgv) &&
    env?.[TEST_ALLOW_REAL_TEMP_ENV] !== '1'
  ) {
    if (_testContextScratchDir === null) {
      const mkdtemp = deps.mkdtemp ?? mkdtempSync;
      // test-temp-allow: published to children below, so it must live
      // outside the per-process suite root that this process reaps.
      _testContextScratchDir = mkdtemp(
        path.join(os.tmpdir(), 'mandrel-test-temp-'),
      );
      // Creator-only reaping: a process that inherited the root returned at
      // `scratch` above, so it never removes a root its parent still uses.
      reapOnExit(
        _testContextScratchDir,
        deps.onExit ? { onExit: deps.onExit } : {},
      );
      if (env === process.env) {
        process.env[TEST_TEMP_ROOT_ENV] = _testContextScratchDir;
      }
    }
    return path.join(_testContextScratchDir, tempRoot);
  }
  const root = mainCheckoutRoot();
  return root ? path.join(root, tempRoot) : tempRoot;
}

export function tempRootFrom(config) {
  if (!config || typeof config !== 'object') return 'temp';
  const tempRoot = config.project?.paths?.tempRoot;
  return typeof tempRoot === 'string' && tempRoot.length > 0
    ? tempRoot
    : 'temp';
}

/** Holds close gate logs and terse-result detail dumps. */
export const ORCHESTRATION_DIRNAME = 'orchestration';

export function orchestrationLogDir(config) {
  return path.join(anchorTempRoot(tempRootFrom(config)), ORCHESTRATION_DIRNAME);
}

/**
 * Shared by the gate-log writer and `deliver-recover.js`, which reads its
 * freshness to tell a live close from a dead one.
 */
function closeGateLogName(sid) {
  return `close-gates-${sid ?? 'unknown'}.log`;
}

export function closeGateLogPath(sid, config) {
  return path.join(orchestrationLogDir(config), closeGateLogName(sid));
}

function storyTerminalEnvelopeName(sid) {
  return `story-deliver-terminal-${storyId(sid)}.json`;
}

/**
 * A sibling of the gate log: `deliver-recover.js` reads the pair together to
 * tell a finished close from a live one.
 */
export function storyTerminalEnvelopePath(sid, config) {
  return path.join(orchestrationLogDir(config), storyTerminalEnvelopeName(sid));
}

/**
 * The worker's held Story-scope review, beside the terminal envelope so the
 * close that adopts it reads it from the same anchored directory.
 */
export function storyReviewDepositPath(sid, config) {
  return path.join(
    orchestrationLogDir(config),
    `story-review-${storyId(sid)}.json`,
  );
}

/**
 * The Story's `llm-review` selection (`{ host, hostSource, delegate }`),
 * beside the review deposit so every review round reads the one init wrote.
 */
export function storyReviewSelectionPath(sid, config) {
  return path.join(
    orchestrationLogDir(config),
    `story-review-selection-${storyId(sid)}.json`,
  );
}

/**
 * Live phase record for a Story's handoff or close. The trailing
 * `-<id>` keys it to the Story for the retention purge.
 */
export function storyProgressPath(sid, config) {
  return path.join(
    orchestrationLogDir(config),
    `story-progress-${storyId(sid)}.json`,
  );
}

const runId = (id) => {
  if (!Number.isInteger(id) || id <= 0) {
    throw new Error(`[temp-paths] runId must be a positive integer; got ${id}`);
  }
  return id;
};

/** `null` is the standalone-Story sentinel. */
const storyEpicId = (id) => {
  if (id === null) return null;
  if (!Number.isInteger(id) || id <= 0) {
    throw new Error(
      `[temp-paths] epicId must be a positive integer or null; got ${id}`,
    );
  }
  return id;
};

const storyId = (id) => {
  if (!Number.isInteger(id) || id <= 0) {
    throw new Error(
      `[temp-paths] storyId must be a positive integer; got ${id}`,
    );
  }
  return id;
};

const artifactName = (name) => {
  if (typeof name !== 'string' || name.length === 0) {
    throw new Error('[temp-paths] artifact name must be a non-empty string');
  }
  // Reject traversal; backslashes too, so `..\foo` cannot pass on Windows.
  if (name.includes('/') || name.includes('\\') || name === '..') {
    throw new Error(
      `[temp-paths] artifact name must not contain path separators; got ${JSON.stringify(name)}`,
    );
  }
  return name;
};

/** The dispatch ledger a `deliver-run.js` beat keeps in its run folder. */
export const RUN_LEDGER_BASENAME = 'ledger.json';
export const RUN_LEDGER_KIND = 'deliver-run-ledger';

/** Generated run ids: `deliver-run.js`'s 8 hex characters, or digits only. */
const GENERATED_RUN_DIR = /^run-(?:[0-9a-f]{8}|\d+)$/;

/**
 * A run's folder name under tempRoot. A caller-chosen id is a path segment,
 * so a separator in it is refused.
 *
 * @param {string|number} id
 */
export function runDirName(id) {
  return `run-${artifactName(typeof id === 'number' ? String(id) : id)}`;
}

/**
 * Whether tempRoot's folder `name` is a run's: it carries a generated id, or
 * it holds a run ledger, as one named by `--run-id` does. Any other `run-*`
 * folder may be someone's own work.
 *
 * @param {string} name
 * @param {() => Promise<string>} readLedger Reads the folder's ledger file.
 */
export async function isRunDir(name, readLedger) {
  if (GENERATED_RUN_DIR.test(name)) return true;
  if (!name.startsWith('run-')) return false;
  try {
    return JSON.parse(await readLedger())?.kind === RUN_LEDGER_KIND;
  } catch {
    return false;
  }
}

export function runTempDir(rid, config) {
  return path.join(
    anchorTempRoot(tempRootFrom(config)),
    runDirName(runId(rid)),
  );
}

/**
 * `<tempRoot>/orchestrate/<run-id>`: one `/mandrel-orchestrate` run's ledger.
 */
export function orchestrateRunDir(rid, config) {
  const root = anchorTempRoot(tempRootFrom(config));
  return path.join(root, 'orchestrate', artifactName(rid));
}

/**
 * `eid === null` routes to `<tempRoot>/standalone/stories/story-<sid>/`.
 */
export function storyTempDir(eid, sid, config) {
  const checkedEid = storyEpicId(eid);
  const parent =
    checkedEid === null
      ? path.join(anchorTempRoot(tempRootFrom(config)), 'standalone')
      : runTempDir(checkedEid, config);
  return path.join(parent, 'stories', `story-${storyId(sid)}`);
}

export function signalsFile(eid, sid, config) {
  return path.join(storyTempDir(eid, sid, config), 'signals.ndjson');
}

/** For a file with no named helper of its own. */
export function resolvedTempRoot(config) {
  return anchorTempRoot(tempRootFrom(config));
}

/**
 * Escape hatch for a non-canonical run-level artifact.
 */
export function runArtifactPath(eid, name, config) {
  return path.join(runTempDir(eid, config), artifactName(name));
}

function storyArtifactPath(eid, sid, name, config) {
  return path.join(storyTempDir(eid, sid, config), artifactName(name));
}

export const storyManifestPath = (eid, sid, config) =>
  storyArtifactPath(eid, sid, 'manifest.md', config);
