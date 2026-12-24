/**
 * One run of a standalone ratchet whose rows the handoff banks: with `--json`,
 * so its report serves both the preflight finding and the banked baseline and
 * no scan runs twice. The finding reads the text the check itself would print.
 */

import path from 'node:path';
import { renderDiff } from '../../../check-dead-exports.js';
import { renderCyclomaticDiff } from '../../cyclomatic-ceiling.js';
import { resolveDeadExportsMode } from '../../dead-exports-mode.js';
import { BANKED_RATCHETS } from '../story-close/ratchet-shrink-writeback.js';
import { runLogged, SCRIPTS_DIR, SIGNALS } from './shared.js';

const BANKED_KEYS = new Set(BANKED_RATCHETS.map((r) => r.key));

function renderDeadExports({ mode, knipError, ...diff }) {
  if (knipError) return `! knip run failed: ${knipError} (gate fail)`;
  return renderDiff(diff, resolveDeadExportsMode(mode === 'production').label);
}

const RENDERERS = Object.freeze({
  'dead-exports-report': renderDeadExports,
  'cyclomatic-report': (report) => renderCyclomaticDiff(report, report.ceiling),
});

/** The report in a check's combined output; `null` when it printed none. */
function readReport(output) {
  const json = /^\{$[\s\S]*^\}$/m.exec(output.replace(/\r\n/g, '\n'))?.[0];
  try {
    const report = JSON.parse(json);
    return report.kind in RENDERERS ? report : null;
  } catch {
    return null;
  }
}

export function ratchetArgs({ key, script, args }) {
  const banked = BANKED_KEYS.has(key) ? ['--json'] : [];
  return [path.join(SCRIPTS_DIR, script), ...args, ...banked];
}

/** `run` with its report's own text and verdict in place of the raw JSON. */
export function settleReport(run, report) {
  const output = RENDERERS[report.kind](report);
  const status = SIGNALS.gateFail.test(output) ? run.status || 1 : 0;
  return { ...run, report, output, status };
}

/**
 * Run the check, or reuse this handoff's run of it. A run that printed no
 * report keeps its raw output and carries none.
 *
 * @param {{ key: string, script: string, args: string[] }} ratchet
 * @param {{ logName: string, extra?: string[], env?: object, signal?: AbortSignal }} opts
 * @returns {Promise<{ status: number, output: string, evidencePath: string, report?: object }>}
 */
export async function runRatchet(
  ctx,
  ratchet,
  { logName, extra = [], env, signal },
) {
  const prior = ctx.ratchetRuns[ratchet.key];
  if (prior) return prior;
  const args = [...ratchetArgs(ratchet), ...extra];
  const run = await runLogged(ctx, logName, 'node', args, env, signal);
  const report = readReport(run.output);
  const settled = report ? settleReport(run, report) : run;
  ctx.ratchetRuns[ratchet.key] = settled;
  return settled;
}
