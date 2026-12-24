/**
 * What every step that retires a committed baseline does: find and delete its
 * file, and name the npm scripts that call a command that is gone.
 */

import nodeFs from 'node:fs';
import path from 'node:path';
import { isObject } from '../../../.agents/scripts/lib/json-utils.js';
import { AGENTRC_FILENAMES, readAgentrcConfig } from './retire-agentrc-key.js';

/** @typedef {{ projectRoot?: string, fs?: typeof nodeFs, log?: (line: string) => void }} StepContext */

const rootOf = (ctx) => ctx?.projectRoot ?? process.cwd();
const fsOf = (ctx) => ctx?.fs ?? nodeFs;

/** The quality gates of a parsed config. */
export const gatesOf = (config) => config?.delivery?.quality?.gates ?? {};

/** The config files that parse, `.agentrc.json` first. */
export function readConfigs(ctx) {
  return AGENTRC_FILENAMES.map((name) =>
    readAgentrcConfig(ctx, name, fsOf(ctx)),
  ).filter(isObject);
}

/** The block of `kind` in each config file that still sets one. */
export function gateBlocks(configs, kind) {
  return configs.map((config) => gatesOf(config)[kind]).filter(isObject);
}

/**
 * The baseline files of `kind` that exist: the default, and each path a block
 * names. One outside the project is left alone.
 *
 * @param {StepContext} ctx
 */
export function baselineFiles(ctx, kind, blocks) {
  const root = rootOf(ctx);
  const named = blocks
    .map((block) => block.baselinePath)
    .filter((p) => typeof p === 'string' && p.length > 0);
  return [...new Set([`baselines/${kind}.json`, ...named])].filter((rel) => {
    const inside = path.relative(root, path.resolve(root, rel));
    const contained = !inside.startsWith('..') && !path.isAbsolute(inside);
    return contained && fsOf(ctx).existsSync(path.resolve(root, rel));
  });
}

/** @param {StepContext} ctx */
export function deleteBaselineFiles(ctx, files, log) {
  for (const rel of files) {
    fsOf(ctx).rmSync(path.resolve(rootOf(ctx), rel), { force: true });
    log(`  deleted ${rel}`);
  }
}

/**
 * One line per `package.json` script the project has to edit itself.
 *
 * @param {StepContext} ctx
 * @param {RegExp[]} removedCommands what a script calls that is gone
 */
export function removedScriptLines(ctx, removedCommands) {
  let scripts;
  try {
    const file = path.join(rootOf(ctx), 'package.json');
    scripts = JSON.parse(fsOf(ctx).readFileSync(file, 'utf8')).scripts;
  } catch {
    return [];
  }
  return Object.entries(scripts ?? {})
    .filter(([, cmd]) => removedCommands.some((re) => re.test(String(cmd))))
    .map(
      ([name, cmd]) =>
        `package.json script "${name}" still calls a removed command, so remove or edit it: ${cmd}`,
    );
}
