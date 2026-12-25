/**
 * The migrations a project still owes, and applying them. Every step the
 * registry holds is safe to probe on every run, so there is no starting point
 * to work out: a project too old for that is refused before it gets here.
 */

import nodeFs from 'node:fs';
import { writeMigratedVersion } from '../cli/sync.js';
import { readOwnVersion } from '../cli/version-helpers.js';
import { previewMigrations, runMigrations } from './index.js';

/**
 * @param {{ projectRoot: string, fs?: typeof nodeFs, registry?: Array<object> }} opts
 * @returns {string[]} One line per pending step and retired key.
 */
export function listPending({ projectRoot, fs = nodeFs, registry }) {
  const { wouldApply, retired } = previewMigrations({
    ctx: { projectRoot, fs },
    registry,
  });
  return [
    ...wouldApply.map(
      (step) => `would apply ${step.version}: ${step.description}`,
    ),
    ...retired,
  ];
}

/**
 * Apply what is pending, then record this package's version as migrated. A
 * throwing step leaves the record alone, so the next run tries again.
 *
 * @param {{
 *   projectRoot: string,
 *   fs?: typeof nodeFs,
 *   dryRun?: boolean,
 *   log?: (line: string) => void,
 *   registry?: Array<object>,
 * }} opts
 * @returns {number} How many steps and keys applied, or would on a dry run.
 */
export function applyPending({
  projectRoot,
  fs = nodeFs,
  dryRun = false,
  log = console.log,
  registry,
}) {
  if (dryRun) {
    const pending = listPending({ projectRoot, fs, registry });
    for (const line of pending) log(line);
    return pending.length;
  }
  const { applied, retired } = runMigrations({
    ctx: { projectRoot, fs, log },
    log,
    registry,
  });
  writeMigratedVersion(projectRoot, readOwnVersion(), fs);
  return applied.length + retired.length;
}
