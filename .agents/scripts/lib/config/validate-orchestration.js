/**
 * Security checks JSON Schema cannot express: shell metacharacters in
 * `github.{owner, repo, operatorHandle}` and the unsafe-location rules for
 * `delivery.worktreeIsolation.root` (an external root is allowed).
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SHELL_INJECTION_RE_STRICT } from '../config-schema.js';
import { worktreeRootProblem } from './worktree-root.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// scripts/lib/config/ → scripts/lib/ → scripts/ → .agents/ → project root
const PROJECT_ROOT = path.resolve(__dirname, '../../../..');

export function validateOrchestrationConfig(config) {
  if (config == null) return;
  if (typeof config !== 'object' || Array.isArray(config)) {
    throw new Error(
      'Invalid configuration: expected an object with `github` and `delivery` blocks.',
    );
  }

  const errors = [];

  const github = config.github ?? null;
  const worktreeIsolation = config.delivery?.worktreeIsolation ?? null;

  if (github && typeof github === 'object') {
    for (const field of ['owner', 'repo', 'operatorHandle']) {
      const value = github[field];
      if (typeof value === 'string' && SHELL_INJECTION_RE_STRICT.test(value)) {
        errors.push(
          `- [Security] Shell meta-characters detected in github.${field}.`,
        );
      }
    }
  }

  const wtRoot = worktreeIsolation?.root;
  if (typeof wtRoot === 'string') {
    const problem = worktreeRootProblem(wtRoot, { baseDir: PROJECT_ROOT });
    if (problem) {
      errors.push(
        `- [Security] delivery.worktreeIsolation.root ${problem}: ${wtRoot}`,
      );
    }
  }

  if (errors.length > 0) {
    throw new Error(`Invalid configuration:\n${errors.join('\n')}`);
  }
}
