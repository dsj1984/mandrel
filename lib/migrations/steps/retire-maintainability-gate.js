/**
 * The parts of retiring the maintainability gate that the retired-key list
 * cannot do: delete the committed baseline, say which directories the
 * cyclomatic check scans now, and name the npm scripts that call a command
 * that is gone. The list removes the config block after this step has read it.
 */

import nodeFs from 'node:fs';
import path from 'node:path';
import { deepMergeObjects } from '../../../.agents/scripts/lib/config/agentrc-overlay.js';
import { CRAP_GATE_DEFAULTS } from '../../../.agents/scripts/lib/config/quality.js';
import { resolveListValue } from '../../../.agents/scripts/lib/config/shared.js';
import { isObject } from '../../../.agents/scripts/lib/json-utils.js';
import {
  AGENTRC_FILENAMES,
  readAgentrcConfig,
} from '../helpers/retire-agentrc-key.js';

const DEFAULT_BASELINE = 'baselines/maintainability.json';

/** What a `package.json` script calls when it still uses the retired gate. */
const REMOVED_COMMANDS = [
  /\bupdate-maintainability-baseline\b/,
  /\bcheck-baselines\b.*--gate[= ]\S*\bmaintainability\b/,
  /\bquality[-:]preview\b.*--only[= ]["']?mi\b/,
  /\bMAINTAINABILITY_REFRESH\b/,
];

const rootOf = (ctx) => ctx?.projectRoot ?? process.cwd();
const fsOf = (ctx) => ctx?.fs ?? nodeFs;
const gatesOf = (config) => config?.delivery?.quality?.gates ?? {};

function readConfigs(ctx) {
  return AGENTRC_FILENAMES.map((name) =>
    readAgentrcConfig(ctx, name, fsOf(ctx)),
  ).filter(isObject);
}

/** The gate block of each config file that still sets one. */
function retiredBlocks(configs) {
  return configs.map((c) => gatesOf(c).maintainability).filter(isObject);
}

/**
 * The baseline files that exist: the default, and each path a block names.
 * One outside the project is left alone.
 */
function baselineFiles(ctx, blocks) {
  const root = rootOf(ctx);
  const named = blocks
    .map((block) => block.baselinePath)
    .filter((p) => typeof p === 'string' && p.length > 0);
  return [...new Set([DEFAULT_BASELINE, ...named])].filter((rel) => {
    const inside = path.relative(root, path.resolve(root, rel));
    const contained = !inside.startsWith('..') && !path.isAbsolute(inside);
    return contained && fsOf(ctx).existsSync(path.resolve(root, rel));
  });
}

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

/** One line per npm script the project has to edit itself. */
function scriptLines(ctx) {
  let scripts;
  try {
    const file = path.join(rootOf(ctx), 'package.json');
    scripts = JSON.parse(fsOf(ctx).readFileSync(file, 'utf8')).scripts;
  } catch {
    return [];
  }
  return Object.entries(scripts ?? {})
    .filter(([, cmd]) => REMOVED_COMMANDS.some((re) => re.test(String(cmd))))
    .map(
      ([name, cmd]) =>
        `package.json script "${name}" still calls a removed command, so remove or edit it: ${cmd}`,
    );
}

export const retireMaintainabilityGate = {
  version: '2.149.0',
  description:
    'the maintainability gate is gone: delete its baseline file and report what still refers to it',
  /** @param {{ projectRoot?: string, fs?: typeof nodeFs }} [ctx] */
  detect(ctx) {
    const blocks = retiredBlocks(readConfigs(ctx));
    return blocks.length > 0 || baselineFiles(ctx, blocks).length > 0;
  },
  /** @param {{ projectRoot?: string, fs?: typeof nodeFs, log?: (line: string) => void }} [ctx] */
  apply(ctx) {
    const log = ctx?.log ?? console.log;
    const configs = readConfigs(ctx);
    for (const rel of baselineFiles(ctx, retiredBlocks(configs))) {
      fsOf(ctx).rmSync(path.resolve(rootOf(ctx), rel), { force: true });
      log(`  deleted ${rel}`);
    }
    for (const line of [scopeLine(configs), ...scriptLines(ctx)]) {
      if (line) log(`  ${line}`);
    }
  },
};
