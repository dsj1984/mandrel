/**
 * runtime-deps/dep-resolution — is a declared runtime dependency present and
 * on a compatible line. Deps resolve from the consumer's `node_modules`, so a
 * declared range is only enforced by comparing it to what resolved.
 * Line-only and semver-free on purpose: every range is `^` or a `||` union
 * of them, and a semver dependency would grow the very closure this guards.
 *
 * @module lib/runtime-deps/dep-resolution
 */

/**
 * The compatibility line: the major, or `0.<minor>` under a 0 major, where
 * the minor is the breaking boundary. Anything else yields `null` (not
 * range-checked): a conservative miss is a no-op, a false positive blocks a
 * working install.
 */
function lineOf(spec) {
  if (typeof spec !== 'string') return null;
  const match = /^[\^~]?(0\.\d+\b|[1-9]\d*(?=\.))/.exec(spec.trim());
  return match ? match[1] : null;
}

/**
 * The lines a range admits, one per `||` alternative — or none (not
 * range-checked) when any alternative is unreadable, the same conservative
 * miss as a single unreadable range.
 */
function wantedLines(range) {
  if (typeof range !== 'string') return [];
  const lines = range.split('||').map(lineOf);
  return lines.includes(null) ? [] : lines;
}

function lineMismatch(range, resolved) {
  const wanted = wantedLines(range);
  if (wanted.length === 0) return false;
  const got = lineOf(resolved);
  if (got === null) return false;
  return !wanted.includes(got);
}

/**
 * Falls back to `<name>/package.json`: a package with no `main`/`exports`
 * cannot be resolved by name, and reporting it missing would exit the process.
 *
 * @param {(specifier: string) => string} resolve
 */
export function isResolvable(dep, resolve) {
  try {
    resolve(dep);
    return true;
  } catch {
    // fall through to the manifest probe
  }
  try {
    resolve(`${dep}/package.json`);
    return true;
  } catch {
    return false;
  }
}

/**
 * Distinct from the missing-deps message: reinstalling changes nothing, only
 * the consumer can pin a compatible version.
 *
 * @param {{name: string, required: string, resolved: string}[]} mismatched
 * @param {{ root: string }} ctx
 */
export function formatMismatchedDepsMessage(mismatched, { root }) {
  const lines = mismatched.map(
    (m) => `  - ${m.name}: need ${m.required}, resolved ${m.resolved}`,
  );
  return [
    'Mandrel framework runtime dependency version mismatch:',
    ...lines,
    '',
    `Resolved from: ${root}`,
    'These packages are resolved from your repository, not from mandrel, so',
    'the version your tree installs is the version the framework gets. Pin a',
    'compatible version in your package.json and reinstall.',
  ].join('\n');
}

/**
 * @param {{ required: string[], resolve: (specifier: string) => string }} opts
 * @returns {{ ok: boolean, missing: string[] }}
 */
export function checkRuntimeDeps({
  required,
  resolve,
  ranges = null,
  readVersion = null,
}) {
  const missing = [];
  const mismatched = [];
  for (const dep of required) {
    if (!isResolvable(dep, resolve)) {
      missing.push(dep);
      continue;
    }
    if (!ranges || !readVersion) continue;
    const range = ranges[dep];
    const resolved = readVersion(dep);
    if (lineMismatch(range, resolved)) {
      mismatched.push({ name: dep, required: range, resolved });
    }
  }
  return {
    ok: missing.length === 0 && mismatched.length === 0,
    missing,
    mismatched,
  };
}
