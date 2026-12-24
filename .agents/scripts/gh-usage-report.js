#!/usr/bin/env node

/**
 * gh-usage-report.js — which command and which endpoint spent this machine's
 * GitHub requests, from the local usage ledger. Read-only; exits 0 on an
 * empty or absent ledger.
 */

import { parseArgs } from 'node:util';

import { runAsCli } from './lib/cli-utils.js';
import { resolveConfig } from './lib/config-resolver.js';
import {
  readGhUsage,
  summarizeGhUsage,
} from './lib/observability/gh-usage-summary.js';
import { alignRows } from './review-dispositions-report.js';

const USAGE = {
  invocation:
    'node .agents/scripts/gh-usage-report.js [--since <YYYY-MM-DD>] [--json]',
  summary:
    'Add up the GitHub usage ledger (<tempRoot>/gh-usage.ndjson): requests by command, by endpoint, by UTC hour and by host, largest first, with refused and not-modified requests apart, and an estimate per Story. Every figure is a floor.',
  flags: [
    [
      '--since <YYYY-MM-DD>',
      'Only commands started on or after this date (UTC).',
    ],
    ['--json', 'Emit the summary as one JSON object instead of tables.'],
  ],
};

const DATE = /^\d{4}-\d{2}-\d{2}$/;

const GROUPS = [
  ['command', 'byCommand'],
  ['endpoint', 'byEndpoint'],
  ['hour the command started', 'byHour'],
  ['host', 'byHost'],
];

/** `+`: the row holds calls that may each have sent several requests. */
const atLeast = ({ requests, multi }) => `${requests}${multi ? '+' : ''}`;

function renderGroup(label, rows) {
  const header = [label, 'requests', 'refused', 'not modified'];
  const cells = rows.map((row) => [
    row.name,
    atLeast(row),
    String(row.refused),
    String(row.notModified),
  ]);
  return `${alignRows([header, ...cells]).join('\n')}\n`;
}

function renderPerStory({ stories, requests, average }) {
  if (average === null) return 'Per Story: no command named its Story.';
  return `Per Story (estimate): about ${average.toFixed(1)}, from ${requests} requests over ${stories} Stories.`;
}

function render(summary) {
  const { total } = summary;
  return [
    `At least ${total.requests} GitHub requests by ${summary.commands} commands (${total.rest} REST, ${total.graphql} GraphQL); ${total.refused} more refused by a limit, ${total.notModified} not modified.`,
    renderPerStory(summary.perStory),
    'Every figure is a floor: one gh call counts as one, and a row marked + holds paginated or built-in gh commands, which can send several. Refused and not-modified requests are not in the requests column.',
    '',
    ...GROUPS.map(([label, key]) => renderGroup(label, summary[key])),
  ].join('\n');
}

/**
 * @param {string[]} [argv]
 * @param {{
 *   resolveConfigImpl?: typeof resolveConfig,
 *   stdout?: { write: (s: string) => void },
 *   cwd?: string,
 * }} [deps]
 * @returns {Promise<object>} the summary.
 */
export async function runGhUsageReport(
  argv = process.argv.slice(2),
  deps = {},
) {
  const {
    resolveConfigImpl = resolveConfig,
    stdout = process.stdout,
    cwd = process.cwd(),
  } = deps;
  const { values } = parseArgs({
    args: argv,
    options: { since: { type: 'string' }, json: { type: 'boolean' } },
  });
  if (values.since !== undefined && !DATE.test(values.since)) {
    throw new Error(
      `gh-usage-report: --since must be YYYY-MM-DD (got "${values.since}").`,
    );
  }
  const config = resolveConfigImpl({ cwd });
  const summary = summarizeGhUsage(
    await readGhUsage({ config, since: values.since ?? null }),
  );
  const text =
    summary.commands === 0
      ? '[gh-usage-report] no GitHub requests recorded.\n'
      : render(summary);
  stdout.write(values.json ? `${JSON.stringify(summary, null, 2)}\n` : text);
  return summary;
}

async function main() {
  await runGhUsageReport();
  return 0;
}

runAsCli(import.meta.url, main, {
  source: 'gh-usage-report',
  propagateExitCode: true,
  errorPrefix: '[gh-usage-report] ❌ Fatal error',
  usage: USAGE,
});
