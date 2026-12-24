/** The handoff gates' `project.commands.*` spawns and formatter file policy. */

import { diffNameOnly } from '../changed-files.js';
import {
  COMMANDS_DEFAULTS,
  resolveProjectCommand,
} from '../config/commands.js';

/** Derived from the write command so a Prettier repo is not told to run biome. */
export function buildFormatHint(writeCmd) {
  const cmd =
    writeCmd && writeCmd.trim().length > 0
      ? writeCmd
      : COMMANDS_DEFAULTS.formatWrite;
  return `Run \`${cmd}\` to auto-fix formatting drift.`;
}

/**
 * A disabled gate keeps the default argv as its (never-spawned) identity.
 *
 * @param {object | null | undefined} config
 * @param {keyof typeof COMMANDS_DEFAULTS} key
 */
export function resolveGateCommand(config, key) {
  const { raw, disabled, argv } = resolveProjectCommand(config, key);
  const [cmd, ...args] = disabled ? defaultArgv(key) : argv;
  return { cmd, args, raw, disabled };
}

/** @param {keyof typeof COMMANDS_DEFAULTS} key */
function defaultArgv(key) {
  return resolveProjectCommand(null, key).argv;
}

/** The one identity every `test` credit hashes. @param {object|null|undefined} config */
export function resolveTestGateArgv(config) {
  const { cmd, args } = resolveGateCommand(config, 'test');
  return { cmd, args };
}

export function resolveFormatWriteCommand(config) {
  return resolveProjectCommand(config, 'formatWrite').raw;
}

/** Only the default biome check gets a changed-file scope. */
export function isDefaultFormatCheck(formatCheckRaw) {
  return formatCheckRaw === COMMANDS_DEFAULTS.formatCheck;
}

/**
 * What biome formats. Handing biome only ineligible paths exits 1 ("No files
 * were processed").
 */
const FORMATTER_ELIGIBLE_EXTENSIONS = new Set([
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'json',
  'jsonc',
  'css',
]);

function isFormatterEligible(filePath) {
  if (typeof filePath !== 'string') return false;
  const lastSlash = Math.max(
    filePath.lastIndexOf('/'),
    filePath.lastIndexOf('\\'),
  );
  const base = filePath.slice(lastSlash + 1);
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return false;
  const ext = base.slice(dot + 1).toLowerCase();
  return FORMATTER_ELIGIBLE_EXTENSIONS.has(ext);
}

/**
 * The argv a gate runs: its own, or, for the default biome format check, the
 * branch's changed files, which biome would not see from inside
 * `.worktrees/story-*`. `skip` means there is nothing to spawn.
 *
 * @param {{ gate: import('./gates.js').Gate, spawnCwd: string, log: (m: string) => void }} args
 * @returns {{ gate: object, cmd: string, args: string[], skip: boolean, tolerateNoFilesProcessed?: boolean }}
 */
export function applyChangedFileScope({ gate, spawnCwd, log }) {
  const { cmd, args } = gate;
  if (gate.skip) {
    log(`⏭ ${gate.name} skipped (${gate.skip.reason})`);
    return { gate, cmd, args, skip: true };
  }
  if (!gate.changedFileScope) return { gate, cmd, args, skip: false };
  const { baseRef } = gate.changedFileScope;
  // Not the deleted ones: biome fails `fs/cantRead` on a file that is gone.
  const changed = diffNameOnly({ baseRef, cwd: spawnCwd, diffFilter: 'd' });
  const files = changed.filter(isFormatterEligible);
  if (files.length === 0) {
    log(`⏭ ${gate.name} skipped (no formatter-eligible changed files)`);
    return { gate, cmd, args, skip: true };
  }
  log(
    `↳ ${gate.name} scoped to ${files.length} formatter-eligible changed file(s) from ${baseRef}...HEAD`,
  );
  const own = args.at(-1) === '.' ? args.slice(0, -1) : args;
  // The extension filter cannot see biome's config ignores.
  return {
    gate,
    cmd,
    args: [...own, ...files],
    skip: false,
    tolerateNoFilesProcessed: true,
  };
}

/** Biome exits 1 with this when every path handed to it is config-ignored. */
export function isBiomeNoFilesProcessed(output) {
  return (
    typeof output === 'string' &&
    output.includes('No files were processed in the specified paths')
  );
}
