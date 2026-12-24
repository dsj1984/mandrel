#!/usr/bin/env node

/**
 * audit-report.js — check the JSON report an audit lens wrote and render its
 * markdown view beside it. Exits 1 on an invalid report, naming every problem.
 */

import fs from 'node:fs';
import process from 'node:process';
import { parseArgs } from 'node:util';

import { readReport } from './lib/audit-to-stories/read-report.js';
import { renderReport } from './lib/audit-to-stories/render-report.js';
import { runAsCli } from './lib/cli-utils.js';

const INVOCATION = 'node .agents/scripts/audit-report.js <file>';

async function main() {
  const { positionals } = parseArgs({ allowPositionals: true });
  if (positionals.length !== 1) throw new Error(`Usage: ${INVOCATION}`);
  const [file] = positionals;
  const { report, problems } = readReport(file);
  if (!report) {
    const lines = problems.map((problem) => `  - ${problem}\n`).join('');
    process.stderr.write(`${file} is not a valid audit report:\n${lines}`);
    return 1;
  }
  const view = file.replace(/\.json$/, '.md');
  fs.writeFileSync(view, renderReport(report));
  process.stdout.write(
    `${file} is valid (${report.findings.length} findings); view written to ${view}\n`,
  );
  return 0;
}

runAsCli(import.meta.url, main, {
  source: 'audit-report',
  propagateExitCode: true,
  usage: {
    invocation: INVOCATION,
    summary:
      'Check an audit-<lens>-results.json report against audit-report.schema.json and write its readable markdown view beside it. Exits 1 on an invalid report, naming each problem by its place in the file, and writes no view.',
    flags: [
      [
        '<file>',
        'The report, e.g. temp/audits/audit-results/audit-security-results.json.',
      ],
    ],
  },
});
