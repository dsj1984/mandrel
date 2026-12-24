/**
 * The parts of retiring the maintainability gate that the retired-key list
 * cannot do: delete the committed baseline, say which directories the
 * cyclomatic check scans now, and name the npm scripts that call a command
 * that is gone. The list removes the config block after this step has read it.
 */

import { deepMergeObjects } from '../../../.agents/scripts/lib/config/agentrc-overlay.js';
import { CRAP_GATE_DEFAULTS } from '../../../.agents/scripts/lib/config/quality.js';
import { resolveListValue } from '../../../.agents/scripts/lib/config/shared.js';
import {
  baselineFiles,
  deleteBaselineFiles,
  gateBlocks,
  gatesOf,
  readConfigs,
  removedScriptLines,
} from '../helpers/retired-baseline.js';

const KIND = 'maintainability';

/** What a `package.json` script calls when it still uses the retired gate. */
const REMOVED_COMMANDS = [
  /\bupdate-maintainability-baseline\b/,
  /\bcheck-baselines\b.*--gate[= ]\S*\bmaintainability\b/,
  /\bquality[-:]preview\b.*--only[= ]["']?mi\b/,
  /\bMAINTAINABILITY_REFRESH\b/,
];

const dirList = (dirs) => (dirs.length > 0 ? dirs.join(', ') : 'nothing');

/**
 * The cyclomatic check used to scan the retired gate's `targetDirs` and now
 * scans the CRAP gate's.
 *
 * @returns {string | null} `null` when the CRAP gate names the same ones.
 */
function scopeLine(configs) {
  const gates = gatesOf(configs.reduce(deepMergeObjects, {}));
  const before = resolveListValue([], gates.maintainability?.targetDirs);
  const now = resolveListValue(
    CRAP_GATE_DEFAULTS.targetDirs,
    gates.crap?.targetDirs,
  );
  const same = before.toSorted().join('\0') === now.toSorted().join('\0');
  if (same && gates.crap) return null;
  const missing = gates.crap ? '' : ' (no CRAP gate is configured)';
  return (
    `the cyclomatic check scanned ${dirList(before)} and now scans ${dirList(now)}${missing}; ` +
    'it reads delivery.quality.gates.crap.targetDirs and ignoreGlobs'
  );
}

export const retireMaintainabilityGate = {
  version: '2.149.0',
  description:
    'the maintainability gate is gone: delete its baseline file and report what still refers to it',
  /** @param {import('../helpers/retired-baseline.js').StepContext} [ctx] */
  detect(ctx) {
    const blocks = gateBlocks(readConfigs(ctx), KIND);
    return blocks.length > 0 || baselineFiles(ctx, KIND, blocks).length > 0;
  },
  /** @param {import('../helpers/retired-baseline.js').StepContext} [ctx] */
  apply(ctx) {
    const log = ctx?.log ?? console.log;
    const configs = readConfigs(ctx);
    const blocks = gateBlocks(configs, KIND);
    deleteBaselineFiles(ctx, baselineFiles(ctx, KIND, blocks), log);
    for (const line of [
      scopeLine(configs),
      ...removedScriptLines(ctx, REMOVED_COMMANDS),
    ]) {
      if (line) log(`  ${line}`);
    }
  },
};
