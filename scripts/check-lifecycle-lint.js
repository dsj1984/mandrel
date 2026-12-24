#!/usr/bin/env node

/**
 * check-lifecycle-lint.js — the auto-merge lockout, which biome's stock
 * ruleset cannot express.
 *
 * String literals containing the substring `gh pr merge` MUST NOT appear in
 * any file under `.agents/scripts/**` EXCEPT
 * `lib/orchestration/single-story-close/phases/auto-merge.js`. The rule scans
 * STRING LITERALS only (single-quoted, double-quoted, or back-ticked) —
 * comments are exempt.
 *
 * Scan root:
 *   --root <dir>  Scan <dir> instead of this checkout. Defaults to the
 *                 repository this script ships in, which is what
 *                 `npm run lint` gets by passing nothing.
 *
 * Exit codes:
 *   0 — clean.
 *   1 — at least one violation; offending file + line printed to stderr.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runAsCli } from '../.agents/scripts/lib/cli-utils.js';
import { stripJsComments } from '../.agents/scripts/lib/source-text/strip-js-comments.js';
import { walkFiles } from '../.agents/scripts/lib/util/paths.js';

const walkJs = (dir) =>
  walkFiles(dir, {
    filter: (abs, dirent) => dirent.isFile() && abs.endsWith('.js'),
  });

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function scriptsDirFor(root) {
  return path.join(root, '.agents', 'scripts');
}

/**
 * Files exempt from the merge-lockout rule.
 *
 * Maintainers: do NOT widen this list without an architectural review
 * — every additional exempt path is a new place an unauthorized
 * auto-merge call could re-enter the codebase.
 */
const MERGE_LOCKOUT_ALLOWED_SUFFIXES = Object.freeze([
  // v2 Story close path — the sole production code path authorized to
  // call `gh pr merge`.
  path.join(
    'lib',
    'orchestration',
    'single-story-close',
    'phases',
    'auto-merge.js',
  ),
]);

/**
 * The violations of any file under `rootDir` (recursively) whose source — with
 * comments stripped — contains a string literal carrying the substring
 * `gh pr merge`. The allow-list is matched by absolute-path suffix.
 *
 * Exposed for unit tests so the lockout contract can be exercised
 * against synthetic fixture trees without polluting the live source.
 *
 * @returns {Array<{ file: string, line: number, hint: string }>}
 */
export function findMergeLockoutViolations(
  rootDir,
  { read = readFileSync, allowSuffixes = MERGE_LOCKOUT_ALLOWED_SUFFIXES } = {},
) {
  const violations = [];
  // The literal we forbid. Kept in a constant so we can refer to it in
  // the violation `hint` without the literal appearing as a string in
  // arbitrary positions. The space matters — `gh-pr-merge` is not the
  // CLI, only the space-delimited form is.
  const FORBIDDEN = 'gh pr merge';
  const lineRe = /(['"`])((?:\\.|(?!\1).)*)\1/g;
  for (const file of walkJs(rootDir)) {
    if (allowSuffixes.some((suffix) => file.endsWith(suffix))) continue;

    const raw = read(file, 'utf8');
    const rawLines = raw.split('\n');
    const stripped = stripJsComments(raw);
    const lines = stripped.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      // Honour the opt-out marker; it lives in a comment (and is
      // therefore stripped above), so consult the RAW line for the
      // marker check.
      const rawLine = rawLines[i] ?? '';
      if (rawLine.includes('lint-lifecycle-disable')) continue;
      lineRe.lastIndex = 0;
      let match = lineRe.exec(line);
      while (match !== null) {
        const literalBody = match[2];
        if (literalBody.includes(FORBIDDEN)) {
          violations.push({
            file,
            line: i + 1,
            hint: `String literal containing '${FORBIDDEN}' is forbidden outside single-story-close/phases/auto-merge.js. Auto-merge enablement must flow through the Story close path.`,
          });
          break; // one violation per line is enough
        }
        match = lineRe.exec(line);
      }
    }
  }
  return violations;
}

/**
 * Parse the argument vector. The only option is the scan root; anything
 * else is ignored so an extra flag can never silently narrow the scan.
 *
 * @returns {{ root: string }}
 */
function parseArgv(argv) {
  let root = REPO_ROOT;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--root') {
      i += 1;
      root = path.resolve(String(argv[i] ?? '.'));
    }
  }
  return { root };
}

async function main() {
  const { root } = parseArgv(process.argv.slice(2));
  // The allow-list matches by absolute-path SUFFIX, which is what lets an
  // injected root keep the same semantics as the live tree — do
  // not re-anchor it to `root`.
  const violations = findMergeLockoutViolations(scriptsDirFor(root));
  if (violations.length === 0) {
    process.stdout.write(
      '[lifecycle-lint] clean: no merge-lockout violations.\n',
    );
    return 0;
  }
  for (const v of violations) {
    process.stderr.write(
      `[lifecycle-lint][merge-lockout] ${v.file}:${v.line}\n  ${v.hint}\n`,
    );
  }
  return 1;
}

await runAsCli(import.meta.url, main, {
  source: 'check-lifecycle-lint',
  propagateExitCode: true,
  usage: {
    invocation: 'node scripts/check-lifecycle-lint.js [--root <dir>]',
    summary:
      'Enforce the auto-merge lockout biome cannot express: no `gh pr merge` string literal under .agents/scripts/ outside the auto-merge module.',
    flags: [
      [
        '--root <dir>',
        'Repository root to scan (default: the checkout this script ships in). Used by tests so a planted violation never touches the shared tree.',
      ],
    ],
    notes: [
      'Ships as part of `npm run lint`, which invokes it with no arguments.',
      'Exit codes:\n  0  clean\n  1  at least one violation; offending file and line printed to stderr',
    ],
  },
});
