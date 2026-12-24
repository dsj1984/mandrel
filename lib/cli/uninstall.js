/**
 * `mandrel uninstall`: give the project back as it was before Mandrel, in any
 * checkout. What to undo is read from disk; the per-clone install ledger adds
 * only what disk cannot say. Nothing on GitHub, in the lockfile or in
 * `node_modules` is touched: the last line names the command that is left.
 *
 * @module cli/uninstall
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  LEDGER_SCHEMA_VERSION,
  readInstallLedger,
} from '../../.agents/scripts/lib/bootstrap/install-ledger.js';
import { detectPackageManagerWithWorkspace } from '../../.agents/scripts/lib/detect-package-manager.js';
import { readJsonOrNull } from '../../.agents/scripts/lib/json-utils.js';
import {
  PACKAGE_NAME,
  readVersionMarker,
  resolvePackageVersion,
} from './sync.js';
import {
  alwaysKept,
  hasUnchangedPayload,
  kept,
  UNDO_STEPS,
  undoLedger,
} from './uninstall-steps.js';

/** The package this command runs from, never the project's own `.agents/`. */
const OWN_PACKAGE_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
);

/** @typedef {import('./uninstall-steps.js').Row} Row */

/**
 * In Mandrel's own repository `.agents/` is the product, not an install. A
 * checkout is also recognised by path, for when its `package.json` is broken.
 */
function isSourceRepo(root, packageRoot) {
  return (
    readJsonOrNull(path.join(root, 'package.json'))?.name === PACKAGE_NAME ||
    fs.realpathSync(root) === fs.realpathSync(packageRoot)
  );
}

/**
 * The version `.agents/` was written by when it is not this package's: the
 * old text there cannot be told from an operator's edit.
 *
 * @returns {string|null}
 */
function otherVersion(root, packageRoot, version) {
  const marker = readVersionMarker(root);
  if (marker) return marker === version ? null : `Mandrel ${marker}`;
  return hasUnchangedPayload(root, packageRoot)
    ? 'an unrecorded Mandrel version'
    : null;
}

/**
 * @returns {object|null}
 * @throws {Error} on a ledger this version cannot read.
 */
function loadLedger(root) {
  const ledger = readInstallLedger(root);
  if (ledger && ledger.schemaVersion !== LEDGER_SCHEMA_VERSION) {
    throw new Error(
      `schema v${ledger.schemaVersion} is not supported by this mandrel (expected v${LEDGER_SCHEMA_VERSION})`,
    );
  }
  return ledger;
}

/**
 * Everything that must hold before the first change.
 *
 * @returns {{ ledger: object|null } | { refusal: string }}
 */
function preflight(root, packageRoot) {
  if (isSourceRepo(root, packageRoot)) {
    return {
      refusal:
        "This is Mandrel's own source repository: .agents/ is the product here, not an install. Nothing was changed.",
    };
  }
  let ledger;
  try {
    ledger = loadLedger(root);
  } catch (err) {
    return {
      refusal: `The install ledger is unreadable: ${err.message}. Nothing was changed. Fix or delete that file, then run this again.`,
    };
  }
  const version = resolvePackageVersion(packageRoot, fs);
  const other = otherVersion(root, packageRoot, version);
  if (other) {
    return {
      refusal: `.agents/ was written by ${other}, but this command is Mandrel ${version}, so it cannot tell your edits from old text. Nothing was changed. Run \`npx mandrel sync\` first, then run this again. Sync overwrites files you edited in .agents/: copy those you want into .agents/local/ before it.`,
    };
  }
  return { ledger };
}

/** @returns {Row} */
const failed = (target, err) => ({
  kind: 'failed',
  target,
  detail: `could not be undone: ${err.message}`,
});

/** One broken file must not hide or stop the rest. */
function planStep([target, step], ctx) {
  try {
    return step(ctx);
  } catch (err) {
    return [failed(target, err)];
  }
}

/**
 * What the ledger alone knows: GitHub, a repository the install may have
 * created, and a target this version has no step for.
 *
 * @returns {Row[]}
 */
function ledgerRows(ledger, root, includeGithub) {
  const note = includeGithub
    ? 'acknowledged; reverse it by hand on GitHub'
    : 'left on GitHub; reverse it there by hand (--include-github acknowledges this)';
  return (ledger.entries ?? []).flatMap(({ target, reversible }) => {
    if (target === '.git') {
      return [kept(target, 'your repository and its history')];
    }
    if (reversible === false) return [{ kind: 'manual', target, detail: note }];
    if (UNDO_STEPS[target] || !fs.existsSync(path.join(root, target))) {
      return [];
    }
    return [kept(target, 'installed, but this version cannot undo it')];
  });
}

const GITHUB_REMINDER = Object.freeze({
  kind: 'manual',
  target: 'GitHub',
  detail:
    'if this project was set up there, its labels, project board, branch protection and merge settings stay; reverse them by hand',
});

/**
 * Every row of the run, in the order a real run applies them.
 *
 * @returns {Row[]}
 */
function planUninstall({ root, packageRoot, ledger, includeGithub }) {
  const ctx = { root, packageRoot, ledger };
  const undo = Object.entries(UNDO_STEPS).flatMap((s) => planStep(s, ctx));
  if (ledger) {
    return [
      ...undo,
      ...undoLedger(root),
      ...alwaysKept(root),
      ...ledgerRows(ledger, root, includeGithub),
    ];
  }
  const reminder = undo.some((row) => row.apply) ? [GITHUB_REMINDER] : [];
  return [...undo, ...alwaysKept(root), ...reminder];
}

/**
 * Carry the rows out, or only settle what would happen on a dry run.
 *
 * @param {Row[]} rows
 * @returns {Row[]} what became of each.
 */
function settle(rows, dryRun) {
  let anyFailed = false;
  return rows.map((row) => {
    if (row.last && anyFailed) {
      return kept(row.target, 'stays until every failed item is undone');
    }
    const outcome = dryRun ? row : applyRow(row);
    if (outcome.kind === 'failed') anyFailed = true;
    return outcome;
  });
}

function applyRow(row) {
  try {
    row.apply?.();
    return row;
  } catch (err) {
    return failed(row.target, err);
  }
}

const ICONS = { reverted: '✔', kept: '•', manual: '!', failed: '✖' };

const formatRow = ({ kind, target, detail }) =>
  `${ICONS[kind]}  ${kind.padEnd(8)} ${target.padEnd(22)}  ${detail}\n`;

function summaryLine(
  { reverted, kept: keptCount, manual, failed: broken },
  dryRun,
) {
  if (broken > 0) {
    return `❌  ${broken} item(s) could not be undone. Fix them and run \`npx mandrel uninstall\` again before the last step.\n`;
  }
  if (reverted === 0) return '✅  Nothing left to uninstall.\n';
  const counts = `${reverted} reverted, ${keptCount} kept, ${manual} to do by hand`;
  return dryRun
    ? `Dry run: nothing was changed. A real run gives ${counts}.\n`
    : `✅  Uninstalled: ${counts}.\n`;
}

const REMOVE_COMMANDS = Object.freeze({
  npm: 'npm uninstall',
  pnpm: 'pnpm remove',
  yarn: 'yarn remove',
  bun: 'bun remove',
});

function lastStepLine(root) {
  const { packageManager, workspaceRoot } =
    detectPackageManagerWithWorkspace(root);
  const command = `${REMOVE_COMMANDS[packageManager]}${workspaceRoot ? ' -w' : ''} ${PACKAGE_NAME}`;
  return `Last step: run \`${command}\`. While the package stays installed, its install hook writes .agents/ back.\n`;
}

const count = (rows, kind) => rows.filter((row) => row.kind === kind).length;

/**
 * @param {{
 *   projectRoot?: string,
 *   packageRoot?: string,
 *   write?: (s: string) => void,
 *   exit?: (code: number) => void,
 *   includeGithub?: boolean,
 *   dryRun?: boolean,
 * }} [opts]
 * @returns {{ refused: boolean, rows: Row[], failedCount: number }}
 */
export function runUninstall({
  projectRoot = process.cwd(),
  packageRoot = OWN_PACKAGE_ROOT,
  write = (s) => process.stdout.write(s),
  exit = (code) => process.exit(code),
  includeGithub = false,
  dryRun = false,
} = {}) {
  const root = path.resolve(projectRoot);
  const { refusal, ledger } = preflight(root, packageRoot);
  if (refusal) {
    write(`❌  ${refusal}\n`);
    exit(1);
    return { refused: true, rows: [], failedCount: 0 };
  }
  if (dryRun) write('mandrel uninstall — planned reversal (dry run)\n');
  const plan = planUninstall({ root, packageRoot, ledger, includeGithub });
  const rows = settle(plan, dryRun);
  for (const row of rows) write(formatRow(row));
  const counts = Object.fromEntries(
    Object.keys(ICONS).map((kind) => [kind, count(rows, kind)]),
  );
  write(summaryLine(counts, dryRun));
  write(lastStepLine(root));
  exit(counts.failed > 0 && !dryRun ? 1 : 0);
  return { refused: false, rows, failedCount: counts.failed };
}

/**
 * Flags: `--include-github` (acknowledge the GitHub follow-ups), `--dry-run`.
 */
export default async function run(argv = []) {
  runUninstall({
    includeGithub: argv.includes('--include-github'),
    dryRun: argv.includes('--dry-run'),
  });
}
