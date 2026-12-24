/**
 * Ordered `mandrel doctor` check registry: each entry is `{ name, run() }`,
 * `run()` resolving to `{ ok, detail, remedy? }` (`remedy` present whenever
 * `ok` is false). Checks run concurrently except where one presupposes an
 * earlier one (`PREREQUISITES` in `doctor.js`). Each check lives under
 * `doctor-checks/`; this array is the report order. Node built-ins only (here and in
 * every check module), so it loads inside the preflight guard before
 * third-party packages exist; no check ever echoes a token value.
 */

import { runClaudeCodeVersion } from './claude-code-version.js';
import { runClaudeSettings } from './doctor-checks/claude-settings.js';
import {
  CODEX_PROJECT_DOC_MAX_BYTES,
  readProjectDocMaxBytes,
  runCodexAgentsInSync,
  runCodexInstructions,
  runCodexSkillsInSync,
} from './doctor-checks/codex.js';
import { runConfigValid } from './doctor-checks/config-valid.js';
import { runCoverageRatchet } from './doctor-checks/coverage-ratchet.js';
import { runLlmReviewProvider } from './doctor-checks/llm-review.js';
import { runMergeDriver } from './doctor-checks/merge-driver.js';
import { runAgentsDrift, runPinCurrent } from './doctor-checks/payload.js';
import { runProjectAccess } from './doctor-checks/project-access.js';
import {
  runAgentsMaterialized,
  runRuntimeDeps,
} from './doctor-checks/runtime-deps.js';
import { runSessionTitleAllowlist } from './doctor-checks/session-title-allowlist.js';
import { spawn } from './doctor-checks/spawn.js';
import { runSuiteOwnership } from './doctor-checks/suite-ownership.js';
import {
  runAgentsInSync,
  runCommandsInSync,
} from './doctor-checks/sync-parity.js';
import { runTestCreditPath } from './doctor-checks/test-credit-path.js';
import {
  runGhAuth,
  runGhAvailable,
  runGitAvailable,
  runGithubToken,
  runNodeVersion,
} from './doctor-checks/toolchain.js';
import { runVersionCurrent } from './doctor-checks/version-current.js';

export {
  CODEX_PROJECT_DOC_MAX_BYTES,
  readProjectDocMaxBytes,
  runAgentsDrift,
  runCodexAgentsInSync,
  runCodexInstructions,
  runCodexSkillsInSync,
  runMergeDriver,
  runPinCurrent,
};

/** `advisory: true` marks a check whose `run()` never fails. */
const advisory = (name, run) => ({ name, advisory: true, run });

export const registry = [
  {
    name: 'node-version',
    run: (opts) => runNodeVersion(opts),
  },
  {
    name: 'git-available',
    run: (opts) => runGitAvailable(opts),
  },
  {
    name: 'gh-available',
    run: (opts) => runGhAvailable(opts),
  },
  {
    name: 'github-token',
    run: (opts) => runGithubToken(opts),
  },
  // Presupposes gh-available: an absent gh binary reports there, not here.
  {
    name: 'gh-auth',
    run: (opts) => runGhAuth(opts),
  },
  // Presupposes gh-auth: an unauthenticated gh defers there; its login
  // orders the rungs.
  {
    name: 'github-project-access',
    run: (opts) => runProjectAccess(opts),
  },
  {
    name: 'commands-in-sync',
    run: (opts) => runCommandsInSync(opts),
  },
  {
    name: 'agents-in-sync',
    run: (opts) => runAgentsInSync(opts),
  },
  {
    name: 'codex-skills-in-sync',
    run: (opts) => runCodexSkillsInSync(opts),
  },
  {
    name: 'codex-agents-in-sync',
    run: (opts) => runCodexAgentsInSync(opts),
  },
  {
    name: 'codex-instructions',
    run: (opts) => runCodexInstructions(opts),
  },
  {
    name: 'runtime-deps',
    run: (opts) => runRuntimeDeps(opts),
  },
  // After runtime-deps, which owns the remedy for the package it needs.
  {
    name: 'config-valid',
    run: (opts) => runConfigValid(opts),
  },
  {
    name: 'agents-materialized',
    run: (opts) => runAgentsMaterialized(opts),
  },
  {
    name: 'agents-drift',
    run: (opts) => runAgentsDrift(opts),
  },
  {
    name: 'claude-code-version',
    run: (opts) => runClaudeCodeVersion({ runner: spawn, ...opts }),
  },
  {
    name: 'llm-review-provider',
    run: (opts) => runLlmReviewProvider(opts),
  },
  {
    name: 'merge-driver',
    run: (opts) => runMergeDriver(opts),
  },
  {
    name: 'pin-current',
    run: (opts) => runPinCurrent(opts),
  },
  advisory('version-current', (opts) => runVersionCurrent(opts)),
  advisory('test-credit-path', (opts) => runTestCreditPath(opts)),
  {
    name: 'coverage-ratchet',
    run: (opts) => runCoverageRatchet(opts),
  },
  advisory('suite-ownership', (opts) => runSuiteOwnership(opts)),
  advisory('session-title-allowlist', (opts) => runSessionTitleAllowlist(opts)),
  advisory('claude-settings', (opts) => runClaudeSettings(opts)),
];

export default registry;
