#!/usr/bin/env node

/**
 * check-test-weakening.js — fail when the branch skips, deletes or strips a
 * test without a `Test-weakening: <path> — <reason>` commit-message line. The
 * rule lives in `lib/test-weakening.js`, which the handoff fast lane runs too.
 */

import { parseStandardCliArgs } from './lib/cli/standard-args.js';
import { runAsCli } from './lib/cli-utils.js';
import { resolveConfig } from './lib/config-resolver.js';
import { formatFindings, scanTestWeakening } from './lib/test-weakening.js';

const EXIT = Object.freeze({ clean: 0, findings: 1, usage: 2 });

function parseArgs(argv) {
  const { values } = parseStandardCliArgs({
    argv,
    extras: { base: { type: 'string', alias: 'base' } },
  });
  return { base: values.base ?? null, json: values.json === true };
}

function defaultBase(config, cwd) {
  const resolved = config ?? resolveConfig({ cwd });
  return `origin/${resolved?.project?.baseBranch ?? 'main'}`;
}

/**
 * @param {string[]} argv
 * @param {{ cwd?: string, config?: object, scanFn?: typeof scanTestWeakening,
 *   out?: (s: string) => void, err?: (s: string) => void }} [deps]
 * @returns {number} the exit code.
 */
export function checkTestWeakening(argv, deps = {}) {
  const {
    cwd = process.cwd(),
    out = (s) => process.stdout.write(s),
    err = (s) => process.stderr.write(s),
    scanFn = scanTestWeakening,
  } = deps;
  let opts;
  let result;
  try {
    opts = parseArgs(argv);
    result = scanFn({ cwd, base: opts.base ?? defaultBase(deps.config, cwd) });
  } catch (e) {
    err(`[test-weakening] ${e?.message ?? e}\n`);
    return EXIT.usage;
  }
  if (opts.json) out(`${JSON.stringify(result)}\n`);
  if (result.findings.length === 0) {
    if (!opts.json) {
      out(
        `[test-weakening] ok — no undeclared test weakening (${result.scanned.length} test file(s) scanned)\n`,
      );
    }
    return EXIT.clean;
  }
  err(
    `[test-weakening] ${result.findings.length} undeclared test weakening(s). Restore the test, or declare it on a line of a branch commit message.\n`,
  );
  for (const line of formatFindings(result.findings)) err(`${line}\n`);
  return EXIT.findings;
}

runAsCli(
  import.meta.url,
  async () => {
    process.exitCode = checkTestWeakening(process.argv.slice(2));
  },
  {
    source: 'check-test-weakening',
    usage: {
      invocation:
        'node .agents/scripts/check-test-weakening.js [--base <ref>] [--json]',
      summary:
        'Fail when the branch adds a skip/todo/only marker to a test file, deletes a test whose source file remains, or removes assertion calls from a test, without a `Test-weakening: <path> — <reason>` line in a branch commit message.',
      flags: [
        [
          '--base <ref>',
          'Compare against the merge base with <ref>. Default `origin/<project.baseBranch>`.',
        ],
        ['--json', 'Print the scan result as JSON on stdout.'],
      ],
      notes: [
        'The handoff fast lane runs the same scan built in; no configuration installs it.',
        'Exit codes:\n  0  no undeclared weakening\n  1  at least one (path, kind and clearing line on stderr)\n  2  usage error or git failure',
      ],
    },
  },
);
