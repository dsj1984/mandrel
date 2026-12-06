#!/usr/bin/env node

/**
 * check-lifecycle-lint.js — enforce the lifecycle lint rules that biome's
 * stock ruleset cannot express.
 *
 * Rule 1 — "No Promise.all over the lifecycle surface".
 *   Files under `.agents/scripts/lib/orchestration/lifecycle/**` MUST NOT
 *   contain `Promise.all(`. The surface is the append-only ledger writer, and
 *   record ordering is the whole point of an append-only trail: a parallel
 *   write interleaves records and breaks the ordering a reader relies on.
 *   Tests under `tests/lifecycle/**` are exempt — fixtures that prove the rule
 *   bites need to carry the pattern.
 *
 * Rule 3 — "Auto-merge lockout".
 *   String literals containing the substring `gh pr merge` MUST NOT
 *   appear in any file under `.agents/scripts/**` EXCEPT
 *   `lib/orchestration/single-story-close/phases/auto-merge.js`.
 *
 *   The rule scans STRING LITERALS only (single-quoted, double-quoted,
 *   or back-ticked) — comments are exempt.
 *
 * Scan root:
 *   --root <dir>  Scan <dir> instead of this checkout. Both surfaces are
 *                 derived from it, so one flag moves the whole scan.
 *                 Defaults to the repository this script ships in, which is
 *                 what `npm run lint` gets by passing nothing.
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

function lifecycleDirFor(root) {
  return path.join(
    root,
    '.agents',
    'scripts',
    'lib',
    'orchestration',
    'lifecycle',
  );
}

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
 * Files exempt from the merge-lockout rule because they ARE the rule
 * (fixtures + the lint runner itself necessarily carry the literal so
 * they can match against it). Maintainers: do NOT add production code
 * here — see `MERGE_LOCKOUT_ALLOWED_SUFFIXES`.
 */
const MERGE_LOCKOUT_INFRASTRUCTURE_SUFFIXES = Object.freeze([
  path.join('scripts', 'check-lifecycle-lint.js'),
]);

/**
 * Rule 1 enforcement. Returns an array of `{ file, line, hint }`
 * violations. Inline disable comments (`// lint-lifecycle-disable`) on
 * the same line opt out — but reviewers should require justification.
 */
export function findPromiseAllViolations(
  rootDir,
  { read = readFileSync } = {},
) {
  const violations = [];
  for (const file of walkJs(rootDir)) {
    const text = read(file, 'utf8');
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (line.includes('lint-lifecycle-disable')) continue;
      if (/\bPromise\.all\s*\(/.test(line)) {
        violations.push({
          file,
          line: i + 1,
          hint: 'Promise.all on the lifecycle surface interleaves ledger writes. The ledger is append-only; writes must stay sequential.',
        });
      }
    }
  }
  return violations;
}

/**
 * Rule 3 enforcement. Returns an array of `{ file, line, hint }` violations for
 * any file under `rootDir` (recursively) whose source — with comments
 * stripped — contains a string literal carrying the substring
 * `gh pr merge`. The allow-list and the
 * infrastructure list (the lint script + fixtures it owns) are
 * matched by absolute-path suffix.
 *
 * Exposed for unit tests so the lockout contract can be exercised
 * against synthetic fixture trees without polluting the live source.
 */
export function findMergeLockoutViolations(
  rootDir,
  {
    read = readFileSync,
    allowSuffixes = MERGE_LOCKOUT_ALLOWED_SUFFIXES,
    infrastructureSuffixes = MERGE_LOCKOUT_INFRASTRUCTURE_SUFFIXES,
  } = {},
) {
  const violations = [];
  // The literal we forbid. Kept in a constant so we can refer to it in
  // the violation `hint` without the literal appearing as a string in
  // arbitrary positions. The space matters — `gh-pr-merge` is not the
  // CLI, only the space-delimited form is.
  const FORBIDDEN = 'gh pr merge';
  const lineRe = /(['"`])((?:\\.|(?!\1).)*)\1/g;
  for (const file of walkJs(rootDir)) {
    const allExempt = [...allowSuffixes, ...infrastructureSuffixes];
    if (allExempt.some((suffix) => file.endsWith(suffix))) continue;

    const raw = read(file, 'utf8');
    const rawLines = raw.split('\n');
    const stripped = stripJsComments(raw);
    const lines = stripped.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      // Honour the opt-out marker; it lives in a comment (and is
      // therefore stripped above), so consult the RAW line for the
      // marker check. Kept consistent with Rule 1.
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
  // Per-rule discovery. Both rules' exemptions match by absolute-path
  // SUFFIX, which is what lets an injected root keep the same allow-list
  // semantics as the live tree — do not re-anchor them to `root`.
  const v1 = findPromiseAllViolations(lifecycleDirFor(root));
  const v3 = findMergeLockoutViolations(scriptsDirFor(root));
  const all = [
    ...v1.map((v) => ({ rule: 'no-promise-all-lifecycle', ...v })),
    ...v3.map((v) => ({ rule: 'merge-lockout', ...v })),
  ];
  if (all.length === 0) {
    process.stdout.write(
      '[lifecycle-lint] clean: no Promise.all on the lifecycle surface; no merge-lockout violations.\n',
    );
    return 0;
  }
  for (const v of all) {
    process.stderr.write(
      `[lifecycle-lint][${v.rule}] ${v.file}:${v.line}\n  ${v.hint}\n`,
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
      'Enforce the two lifecycle lint rules biome cannot express: no Promise.all on the append-only lifecycle surface, and the auto-merge lockout on string literals under .agents/scripts/.',
    flags: [
      [
        '--root <dir>',
        'Repository root to scan (default: the checkout this script ships in). Both rule surfaces derive from it; used by tests so a planted violation never touches the shared tree.',
      ],
    ],
    notes: [
      'Ships as part of `npm run lint`, which invokes it with no arguments.',
      'Exit codes:\n  0  clean\n  1  at least one violation; offending file and line printed to stderr',
    ],
  },
});
