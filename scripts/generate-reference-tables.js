#!/usr/bin/env node
/**
 * Renders the reference tables that restate code (the `mandrel` subcommand
 * table) into marked regions of their docs; `--check` fails on drift.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { runAsCli } from '../.agents/scripts/lib/cli-utils.js';
import { Logger } from '../.agents/scripts/lib/Logger.js';
import { toPosix } from '../.agents/scripts/lib/util/paths.js';
import { SUBCOMMANDS } from '../lib/cli/subcommands.js';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

const code = (s) => `\`${s}\``;
const row = (cells) => `| ${cells.join(' | ')} |`;
const table = (head, rows) =>
  [row(head), row(head.map(() => '---')), ...rows.map(row)].join('\n');

/**
 * @param {Map<string, { description: string, knownFlags: string[] }>} subcommands
 * @returns {string}
 */
export function renderCliTable(subcommands) {
  const rows = [...subcommands].map(([name, { description, knownFlags }]) => [
    code(name),
    `${description[0].toUpperCase()}${description.slice(1)}.`,
    knownFlags.length ? knownFlags.map(code).join(', ') : '—',
  ]);
  return table(['Subcommand', 'Purpose', 'Flags'], rows);
}

/**
 * Replaces the body between `<!-- BEGIN GENERATED:<id> -->` and its END.
 */
export function spliceRegion(doc, id, body) {
  const begin = `<!-- BEGIN GENERATED:${id} -->`;
  const end = `<!-- END GENERATED:${id} -->`;
  const b = doc.indexOf(begin);
  const e = doc.indexOf(end);
  if (b === -1 || e < b)
    throw new Error(`Missing or misordered markers for region "${id}".`);
  return `${doc.slice(0, b + begin.length)}\n\n${body}\n\n${doc.slice(e)}`;
}

/**
 * Regions per doc, rendered from the code in this checkout.
 *
 * @returns {Record<string, Record<string, string>>}
 */
export function renderRegions() {
  return {
    '.agents/README.md': { 'cli-subcommands': renderCliTable(SUBCOMMANDS) },
  };
}

const CLI_OPTIONS = { root: { type: 'string' }, check: { type: 'boolean' } };

async function main() {
  const { values } = parseArgs({ options: CLI_OPTIONS });
  const root = path.resolve(values.root ?? REPO_ROOT);
  const stale = [];
  for (const [rel, regions] of Object.entries(renderRegions())) {
    const docPath = path.join(root, rel);
    const original = fs.readFileSync(docPath, 'utf8');
    const generated = Object.entries(regions).reduce(
      (doc, [id, body]) => spliceRegion(doc, id, body),
      original,
    );
    if (generated === original) continue;
    stale.push(toPosix(rel));
    if (!values.check) fs.writeFileSync(docPath, generated, 'utf8');
  }
  if (stale.length === 0) {
    Logger.info('generate-reference-tables: every table is up to date.');
  } else if (values.check) {
    throw new Error(
      `Out of date: ${stale.join(', ')}. Run \`node scripts/generate-reference-tables.js\` to regenerate.`,
    );
  } else {
    Logger.info(`generate-reference-tables: wrote ${stale.join(', ')}.`);
  }
}

runAsCli(import.meta.url, main, {
  source: 'generate-reference-tables',
  usage: {
    invocation:
      'node scripts/generate-reference-tables.js [--check] [--root <dir>]',
    summary:
      'Regenerate the CLI reference table from code. Writes only when the table differs.',
    flags: [
      ['--check', 'Fail when a table is stale; write nothing.'],
      [
        '--root <dir>',
        'Read and write the docs under another root (test seam).',
      ],
    ],
  },
});
