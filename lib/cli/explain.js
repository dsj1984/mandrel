/**
 * `mandrel explain` subcommand.
 *
 * Prints, for every resolved config key, its effective value, the source
 * layer the value came from (default / agentrc), and a one-line meaning.
 * Secret-shaped keys report `<redacted>` in place of a value — only their
 * source is shown.
 *
 * Usage:
 *   mandrel explain                 # explain the project's resolved config
 *   mandrel explain --json          # emit the raw report as JSON
 *
 * Output goes to process.stdout so it is capturable by tests. Exit code 0 on
 * success, 1 on a resolution failure.
 */

import { explainConfig } from '../../.agents/scripts/lib/config/explain.js';

const SOURCE_BADGES = Object.freeze({
  agentrc: '[agentrc]',
  default: '[default]',
});

/**
 * @param {{ key: string, value: unknown, source: string, meaning: string, redacted: boolean }} entry
 */
function formatRow(entry) {
  const badge = SOURCE_BADGES[entry.source] ?? `[${entry.source}]`;
  const value = entry.redacted ? '<redacted>' : JSON.stringify(entry.value);
  return `${badge} ${entry.key} = ${value}\n    ${entry.meaning}\n`;
}

/**
 * @returns {{ json: boolean }}
 */
export function parseArgs(argv) {
  let json = false;
  for (const arg of argv) {
    if (arg === '--json') json = true;
  }
  return { json };
}

/**
 * @param {{
 *   explain?: typeof explainConfig,
 *   write?: (s: string) => void,
 *   errOut?: (s: string) => void,
 *   exit?: (code: number) => void,
 * }} [deps]
 */
export function runExplain(
  argv = [],
  {
    explain = explainConfig,
    write = (s) => process.stdout.write(s),
    errOut = (s) => process.stderr.write(s),
    exit = (code) => process.exit(code),
  } = {},
) {
  const { json } = parseArgs(argv);

  let report;
  try {
    report = explain({});
  } catch (err) {
    errOut(`mandrel explain: ${err.message}\n`);
    exit(1);
    return;
  }

  if (json) {
    write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }

  for (const entry of report) {
    write(formatRow(entry));
  }
}

export default async function run(argv) {
  runExplain(argv);
}
