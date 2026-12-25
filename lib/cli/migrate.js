/**
 * `mandrel migrate [--dry-run]`: apply (or preview) the migrations the project
 * still owes, as `mandrel sync` does. `--from <v> --to <v>` instead picks the
 * registered steps of that range, e.g. to run one a prior upgrade missed. A
 * project, or a `--from`, below the support floor is refused either way.
 */

import nodeFs from 'node:fs';
import {
  migrations as defaultRegistry,
  runMigrations as defaultRunMigrations,
  previewMigrations,
} from '../migrations/index.js';
import { applyPending } from '../migrations/pending.js';
import { explainBelowFloor } from './sync.js';

function parseOption(argv, flag) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === flag) {
      return argv[i + 1];
    }
    if (arg.startsWith(`${flag}=`)) {
      return arg.slice(flag.length + 1);
    }
  }
  return undefined;
}

function migrateResult(fields) {
  return {
    ok: false,
    action: 'usage-error',
    fromVersion: null,
    toVersion: null,
    dryRun: false,
    applied: [],
    skipped: [],
    wouldApply: [],
    wouldSkip: [],
    ...fields,
  };
}

/**
 * One bound alone is refused: the operator meant a range and would get a run
 * over a different one.
 *
 * @param {{ writeErr: (s: string) => void, exit: (code: number) => void }} io
 * @returns {void}
 */
function reportUsageError({ writeErr, exit }) {
  writeErr(
    'mandrel migrate: both --from <version> and --to <version> are required to pick a range.\n' +
      '   → Usage: mandrel migrate [--from <version> --to <version>] [--dry-run]\n',
  );
  exit(1);
}

const DRY_RUN_CLOSING = 'Dry run: no migrations applied, nothing written.\n';

/**
 * @param {{
 *   registry: Array<object>,
 *   fromVersion: string,
 *   toVersion: string,
 *   ctx: unknown,
 *   write: (s: string) => void,
 * }} params
 * @returns {{ wouldApply: string[], wouldSkip: string[] }}
 */
function previewRange({ registry, fromVersion, toVersion, ctx, write }) {
  const { wouldApply, wouldSkip, retired } = previewMigrations({
    registry,
    fromVersion,
    toVersion,
    ctx,
  });

  write(`mandrel migrate — dry run v${fromVersion} → v${toVersion}\n`);
  if (wouldApply.length + wouldSkip.length === 0) {
    write('  (no migration steps in range)\n');
  }
  for (const step of wouldApply) {
    write(`  would apply  ${step.version}: ${step.description}\n`);
  }
  for (const step of wouldSkip) {
    write(`  would skip   ${step.version}: ${step.description}\n`);
  }
  for (const line of retired) write(`  ${line}\n`);
  write(DRY_RUN_CLOSING);

  const versions = (steps) => steps.map((step) => step.version);
  return { wouldApply: versions(wouldApply), wouldSkip: versions(wouldSkip) };
}

/**
 * @param {number} count
 * @param {{ scope: string, write: (s: string) => void }} opts `scope` names
 *   what was considered, e.g. a version range.
 */
function reportApplied(count, { scope, write }) {
  if (count === 0) {
    write(`mandrel migrate: no migrations to apply (${scope}).\n`);
    return;
  }
  write(
    `✅  Applied ${count} migration${count === 1 ? '' : 's'} (${scope}).\n`,
  );
}

/**
 * @param {string} message
 * @param {{ writeErr: (s: string) => void, exit: (code: number) => void }} io
 * @param {object} fields What the caller already parsed.
 */
function refuse(message, { writeErr, exit }, fields) {
  writeErr(message);
  exit(1);
  return migrateResult({ action: 'refused', ...fields });
}

/** The run without bounds: whatever the project still owes. */
function migratePending({ registry, ctx, dryRun, write, writeErr, exit }) {
  const belowFloor = explainBelowFloor(ctx);
  if (belowFloor) return refuse(belowFloor, { writeErr, exit }, { dryRun });
  if (dryRun) write('mandrel migrate — dry run, pending migrations\n');
  const count = applyPending({
    ...ctx,
    registry,
    dryRun,
    log: (line) => write(`${line}\n`),
  });
  if (dryRun) {
    if (count === 0) write('(nothing pending)\n');
    write(DRY_RUN_CLOSING);
  } else {
    reportApplied(count, { scope: 'pending', write });
  }
  return migrateResult({
    ok: true,
    action: dryRun ? 'dry-run' : 'migrated',
    dryRun,
  });
}

/**
 * @param {{
 *   argv?: string[],
 *   runMigrations?: typeof defaultRunMigrations,
 *   registry?: typeof defaultRegistry,
 *   cwd?: () => string,
 *   fs?: typeof nodeFs,
 *   write?: (s: string) => void,
 *   writeErr?: (s: string) => void,
 *   exit?: (code: number) => void,
 * }} [opts]
 * @returns {{
 *   ok: boolean,
 *   action: 'migrated' | 'dry-run' | 'usage-error' | 'refused',
 *   fromVersion: string | null,
 *   toVersion: string | null,
 *   dryRun: boolean,
 *   applied: string[],
 *   skipped: string[],
 *   wouldApply: string[],
 *   wouldSkip: string[],
 * }}
 */
export function runMigrate({
  argv = [],
  runMigrations = defaultRunMigrations,
  registry = defaultRegistry,
  cwd = () => process.cwd(),
  fs = nodeFs,
  write = (s) => process.stdout.write(s),
  writeErr = (s) => process.stderr.write(s),
  exit = (code) => process.exit(code),
} = {}) {
  const dryRun = argv.includes('--dry-run');
  const fromVersion = parseOption(argv, '--from');
  const toVersion = parseOption(argv, '--to');
  const ctx = { projectRoot: cwd(), fs };

  if (!argv.some((arg) => /^--(from|to)(=|$)/.test(arg))) {
    return migratePending({ registry, ctx, dryRun, write, writeErr, exit });
  }

  if (!fromVersion || !toVersion) {
    reportUsageError({ writeErr, exit });
    return migrateResult({
      fromVersion: fromVersion ?? null,
      toVersion: toVersion ?? null,
      dryRun,
    });
  }

  const belowFloor = explainBelowFloor({ ...ctx, version: fromVersion });
  if (belowFloor) {
    const fields = { fromVersion, toVersion, dryRun };
    return refuse(belowFloor, { writeErr, exit }, fields);
  }

  if (dryRun) {
    const { wouldApply, wouldSkip } = previewRange({
      registry,
      fromVersion,
      toVersion,
      ctx,
      write,
    });
    return migrateResult({
      ok: true,
      action: 'dry-run',
      fromVersion,
      toVersion,
      dryRun: true,
      wouldApply,
      wouldSkip,
    });
  }

  const {
    applied,
    skipped,
    retired = [],
  } = runMigrations({
    fromVersion,
    toVersion,
    ctx,
    registry,
  });
  reportApplied(applied.length + retired.length, {
    scope: `v${fromVersion} → v${toVersion}`,
    write,
  });

  return migrateResult({
    ok: true,
    action: 'migrated',
    fromVersion,
    toVersion,
    applied,
    skipped,
  });
}

export default async function run(argv = []) {
  runMigrate({ argv });
}
