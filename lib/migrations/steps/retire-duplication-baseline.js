/**
 * The parts of retiring the duplication baseline that the retired-key list
 * cannot do: delete the committed file, and name the npm scripts that call
 * the updater that is gone. The list strips the keys after this step has read
 * the path from them.
 */

import {
  baselineFiles,
  deleteBaselineFiles,
  gateBlocks,
  readConfigs,
  removedScriptLines,
} from '../helpers/retired-baseline.js';

const KIND = 'duplication';

const REMOVED_KEYS = ['baselinePath', 'scanHeapMb'];

export const retireDuplicationBaseline = {
  version: '2.149.0',
  description:
    'the duplication gate scans the branch and its merge base: delete the baseline file and report what still calls its updater',
  /** @param {import('../helpers/retired-baseline.js').StepContext} [ctx] */
  detect(ctx) {
    const blocks = gateBlocks(readConfigs(ctx), KIND);
    return (
      blocks.some((block) => REMOVED_KEYS.some((key) => key in block)) ||
      baselineFiles(ctx, KIND, blocks).length > 0
    );
  },
  /** @param {import('../helpers/retired-baseline.js').StepContext} [ctx] */
  apply(ctx) {
    const log = ctx?.log ?? console.log;
    const blocks = gateBlocks(readConfigs(ctx), KIND);
    deleteBaselineFiles(ctx, baselineFiles(ctx, KIND, blocks), log);
    const lines = removedScriptLines(ctx, [/\bupdate-duplication-baseline\b/]);
    for (const line of lines) log(`  ${line}`);
  },
};
