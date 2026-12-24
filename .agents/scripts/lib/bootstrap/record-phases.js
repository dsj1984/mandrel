/**
 * Bootstrap phases that record what landed: the project number in
 * `.agentrc.json` and the install ledger a future uninstall reads.
 */

import fs from 'node:fs';
import path from 'node:path';
import { Logger } from '../Logger.js';
import {
  buildLedgerRecord,
  hashFile,
  writeInstallLedger,
} from './install-ledger.js';
import { buildMutationManifest, PHASE_GROUPS } from './manifest.js';

function githubSubMutationsSucceeded(gh) {
  if (gh.branchProtection?.status === 'failed') return false;
  if (gh.mergeMethods?.status === 'failed') return false;
  return true;
}

/**
 * Phase groups that landed, for the install ledger. Every project-side group
 * always runs; only GitHub-admin is variable.
 *
 * @returns {Set<string>}
 */
function resolveAppliedGroups(report) {
  const applied = new Set(Object.values(PHASE_GROUPS));
  const gh = report?.github;
  const githubApplied = Boolean(
    gh && !gh.error && !gh.skipped && githubSubMutationsSucceeded(gh),
  );
  if (!githubApplied) applied.delete(PHASE_GROUPS.GITHUB_ADMIN);
  return applied;
}

/**
 * Persist the numeric project number into `.agentrc.json` — after the
 * project-side bootstrap creates the file, before the GitHub bootstrap reads
 * it, so the provider reuses the board.
 */
export function persistProjectNumber(state) {
  const pn = String(state.answers.projectNumber ?? '');
  if (!/^\d+$/.test(pn)) {
    return { ok: true, payload: {} };
  }
  const target = path.join(state.projectRoot, '.agentrc.json');
  let config;
  try {
    config = JSON.parse(fs.readFileSync(target, 'utf8'));
  } catch (err) {
    Logger.error(
      `[Bootstrap] Could not read ${target} to store projectNumber: ${err.message}`,
    );
    return { ok: true, payload: {} };
  }
  config.github = config.github ?? {};
  // Unchanged → leave the file byte-for-byte (keep the consumer's formatting).
  if (config.github.projectNumber === Number(pn)) {
    return { ok: true, payload: {} };
  }
  config.github.projectNumber = Number(pn);
  fs.writeFileSync(target, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  Logger.info(`[Bootstrap] Stored github.projectNumber=${pn} in .agentrc.json`);
  return { ok: true, payload: {} };
}

/**
 * `--with-project-board` decorates a board only when one was selected: with
 * the project skipped, `runBootstrap` would otherwise create one.
 */
export function resolveBoardDecoration(state) {
  if (state.withProjectBoard !== true) return false;
  if (String(state.answers?.projectNumber ?? '').length > 0) return true;
  Logger.info(
    '[Bootstrap] Projects V2 board skipped — skipping board decoration (--with-project-board ignored).',
  );
  return false;
}

/**
 * Taken here rather than at seeding, because storing the project number edits
 * the file in between.
 */
function seededAgentrcHash(state) {
  const { action, path: file } = state.report.agentrc ?? {};
  return action === 'seeded' && file && fs.existsSync(file)
    ? { '.agentrc.json': hashFile(file) }
    : {};
}

export function recordLedger(state) {
  const appliedGroups = resolveAppliedGroups(state.report);
  const manifestCtx = {
    answers: state.answers,
    skipGithub: Boolean(state.flags['skip-github']),
    withQuality: state.withQuality === true,
    withIssueForms: state.withIssueForms === true,
  };
  const entries = buildMutationManifest(manifestCtx).filter((e) =>
    appliedGroups.has(e.phaseGroup),
  );
  const record = buildLedgerRecord({
    entries,
    approvedGroups: appliedGroups,
    answers: state.answers,
    // Records `already-present` vs `seeded`, so uninstall never deletes a
    // pre-existing `.agentrc.json`.
    report: state.report,
    installedHashes: seededAgentrcHash(state),
  });
  const result = writeInstallLedger(state.projectRoot, record);
  state.report.ledger = { ...result, approvedGroups: [...appliedGroups] };
  return { ok: true, payload: {} };
}
