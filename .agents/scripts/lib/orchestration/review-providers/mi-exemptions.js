/**
 * review-providers/mi-exemptions.js — the CRAP gate's `ignoreGlobs`, as the
 * native review provider reads them, so the review never reports a file the
 * project left out of its complexity gates.
 */

import { getQuality } from '../../config/quality.js';
import { resolveConfig } from '../../config-resolver.js';
import { isIgnoredByGlobs } from '../../maintainability-utils.js';

/**
 * An unresolvable config yields `[]` (score everything) — deliberately, since
 * scoring nothing would silently retire the dimension.
 *
 * @param {{ resolveConfigFn?: typeof resolveConfig, getQualityFn?: typeof getQuality }} [deps]
 */
export function resolveMaintainabilityIgnoreGlobs({
  resolveConfigFn = resolveConfig,
  getQualityFn = getQuality,
} = {}) {
  try {
    const globs = getQualityFn(resolveConfigFn())?.crap?.ignoreGlobs;
    return Array.isArray(globs) ? globs.slice() : [];
  } catch {
    return [];
  }
}

/**
 * Matches through `isIgnoredByGlobs`, the same rule the baseline uses; a
 * local glob matcher would let the two surfaces disagree.
 *
 * @returns {{ scored: string[], ignored: string[] }}
 */
function partitionByIgnoreGlobs(files, ignoreGlobs, cwd) {
  if (!Array.isArray(ignoreGlobs) || ignoreGlobs.length === 0) {
    return { scored: files, ignored: [] };
  }
  const scored = [];
  const ignored = [];
  for (const relPath of files) {
    if (isIgnoredByGlobs(relPath, ignoreGlobs, cwd)) ignored.push(relPath);
    else scored.push(relPath);
  }
  return { scored, ignored };
}

/**
 * Name the exempted files, since silence cannot tell "healthy" from "never scored".
 */
function formatExemptionNotice(ignoredFiles) {
  const files = Array.isArray(ignoredFiles) ? ignoredFiles : [];
  if (files.length === 0) return null;
  return (
    `[native-review] Maintainability: ${files.length} changed file(s) exempt via ` +
    `delivery.quality.gates.crap.ignoreGlobs — not scored: ${files.join(', ')}.`
  );
}

/**
 * @param {{
 *   cwd: string,
 *   resolveIgnoreGlobsFn?: typeof resolveMaintainabilityIgnoreGlobs,
 * }} opts
 * @returns {{ scored: string[], ignored: string[], notice: string|null }}
 */
export function scopeMaintainabilityFiles(
  changedFiles,
  { cwd, resolveIgnoreGlobsFn = resolveMaintainabilityIgnoreGlobs } = {},
) {
  const { scored, ignored } = partitionByIgnoreGlobs(
    changedFiles,
    resolveIgnoreGlobsFn(),
    cwd,
  );
  return { scored, ignored, notice: formatExemptionNotice(ignored) };
}
