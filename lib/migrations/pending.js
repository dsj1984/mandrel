/**
 * The migrations a project still owes, and applying them. Every run probes
 * from {@link PROBE_FROM} at the latest, never from the start of the registry:
 * the older steps are not safe to repeat on a project that has moved on.
 */

import nodeFs from 'node:fs';
import {
  readMigratedVersion,
  readVersionMarker,
  writeMigratedVersion,
} from '../cli/sync.js';
import { isSemver } from '../cli/version-check.js';
import { compareVersions, readOwnVersion } from '../cli/version-helpers.js';
import { previewMigrations, runMigrations } from './index.js';

/** Steps newer than this only match what the current version refuses. */
const PROBE_FROM = '2.97.0';

/**
 * The version marker stands in when no migrated version is recorded: a project
 * whose `.agents/` no sync has replaced yet still names the version it is on.
 */
function startVersion(projectRoot, fs) {
  const known = [
    readMigratedVersion(projectRoot, fs),
    readVersionMarker(projectRoot, fs),
  ].find(isSemver);
  return known && compareVersions(known, PROBE_FROM) < 0 ? known : PROBE_FROM;
}

/**
 * @param {{ projectRoot: string, fs?: typeof nodeFs, registry?: Array<object> }} opts
 * @returns {string[]} One line per pending step and retired key.
 */
export function listPending({ projectRoot, fs = nodeFs, registry }) {
  const { wouldApply, retired } = previewMigrations({
    fromVersion: startVersion(projectRoot, fs),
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
    fromVersion: startVersion(projectRoot, fs),
    ctx: { projectRoot, fs, log },
    log,
    registry,
  });
  writeMigratedVersion(projectRoot, readOwnVersion(), fs);
  return applied.length + retired.length;
}
