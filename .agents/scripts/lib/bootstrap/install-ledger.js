/**
 * Per-clone (gitignored) record of the manifest entries an install actually
 * applied — never the full manifest — which `mandrel uninstall` reads to undo
 * reversible mutations and surface irreversible ones.
 *
 * @module bootstrap/install-ledger
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { writeFileAtomic } from '../util/atomic-write.js';

/** The `.gitignore` step keys off this exact POSIX path. */
export const LEDGER_RELATIVE_PATH = '.agents/.install-manifest.json';

/**
 * Uninstall refuses a version it cannot interpret. Entries carry
 * `executedAction` so an operator-authored file the install left in place
 * (`already-present`) is never deleted.
 */
export const LEDGER_SCHEMA_VERSION = 2;

/**
 * Target → the phase whose live outcome governs its reversal; only targets
 * whose reversal is destructive are mapped.
 *
 * @type {Readonly<Record<string, string>>}
 */
const TARGET_TO_PHASE = Object.freeze({
  '.agentrc.json': 'agentrc',
});

/**
 * `undefined` means no hint. Both `.agentrc.json` entries resolve to the same
 * `agentrc` outcome, which is correct: reversal dedupes them.
 *
 * @param {{ target: string }} entry
 * @param {Record<string, { action?: string }>} [report]
 */
function resolveExecutedAction(entry, report) {
  if (!report) return undefined;
  const phaseName = TARGET_TO_PHASE[entry.target];
  if (!phaseName) return undefined;
  const action = report[phaseName]?.action;
  return typeof action === 'string' ? action : undefined;
}

/** @param {string} file */
export function hashFile(file) {
  return `sha256:${createHash('sha256').update(fs.readFileSync(file)).digest('hex')}`;
}

export function ledgerPath(projectRoot) {
  return path.join(projectRoot, '.agents', '.install-manifest.json');
}

/**
 * @param {object} args
 * @param {import('./manifest.js').MutationManifestEntry[]} args.entries
 *   — the applied subset.
 * @param {string[]} args.approvedGroups — groups that landed. The name is a
 *   consumer contract read by `mandrel uninstall`; do not rename.
 * @param {{ owner?: string, repo?: string }} [args.answers]
 * @param {string} [args.appliedAt] — ISO-8601 (default: now).
 * @param {Record<string, { action?: string }>} [args.report] — phase → outcome.
 * @param {Record<string, string>} [args.installedHashes] — target → the hash
 *   of a file the install wrote whole, so uninstall can tell a later edit.
 * @returns {{ schemaVersion: number, appliedAt: string,
 *   repo: string|null, approvedGroups: string[],
 *   entries: Array<import('./manifest.js').MutationManifestEntry
 *     & { executedAction?: string, installedHash?: string }> }}
 */
export function buildLedgerRecord(args) {
  const { entries, approvedGroups, answers, appliedAt, report } = args;
  const installedHashes = args.installedHashes ?? {};
  const repo =
    answers?.owner && answers?.repo ? `${answers.owner}/${answers.repo}` : null;
  return {
    schemaVersion: LEDGER_SCHEMA_VERSION,
    appliedAt: appliedAt ?? new Date().toISOString(),
    repo,
    approvedGroups: [...approvedGroups].sort(),
    entries: entries.map((e) => {
      const executedAction = resolveExecutedAction(e, report);
      const installedHash = installedHashes[e.target];
      return {
        phaseGroup: e.phaseGroup,
        target: e.target,
        action: e.action,
        reversible: e.reversible,
        ...(executedAction !== undefined ? { executedAction } : {}),
        ...(installedHash !== undefined ? { installedHash } : {}),
      };
    }),
  };
}

/**
 * Overwrites: the ledger always reflects the most recent install.
 *
 * @param {ReturnType<typeof buildLedgerRecord>} record
 * @returns {{ path: string, written: boolean, entryCount: number }}
 */
export function writeInstallLedger(projectRoot, record) {
  const target = ledgerPath(projectRoot);
  writeFileAtomic(target, `${JSON.stringify(record, null, 2)}\n`);
  return { path: target, written: true, entryCount: record.entries.length };
}

class InstallLedgerCorruptError extends Error {
  constructor(target, cause) {
    super(`${target} is not valid JSON (${cause.message})`, { cause });
    this.name = 'InstallLedgerCorruptError';
    this.path = target;
  }
}

/**
 * @param {string} projectRoot
 * @returns {ReturnType<typeof buildLedgerRecord>|null} `null` when absent.
 * @throws {InstallLedgerCorruptError}
 */
export function readInstallLedger(projectRoot) {
  const target = ledgerPath(projectRoot);
  if (!fs.existsSync(target)) return null;
  const raw = fs.readFileSync(target, 'utf8');
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new InstallLedgerCorruptError(target, err);
  }
}
