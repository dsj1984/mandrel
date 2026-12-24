#!/usr/bin/env node
/**
 * Renders the reference tables that restate code — the `mandrel` subcommand
 * table and the coordination kind and flag tables — into marked regions of
 * their docs; `--check` fails on drift.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { INBOX_FLAGS, PUBLISH_FLAGS } from '../.agents/scripts/coordination.js';
import { runAsCli } from '../.agents/scripts/lib/cli-utils.js';
import { EVENT_KINDS } from '../.agents/scripts/lib/coordination/event.js';
import { Logger } from '../.agents/scripts/lib/Logger.js';
import { toPosix } from '../.agents/scripts/lib/util/paths.js';
import { SUBCOMMANDS } from '../lib/cli/subcommands.js';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

/**
 * The prose code cannot carry. A kind the code gains or drops without a
 * matching edit here fails the render, so the two cannot drift.
 */
const COORDINATION_SAYS = {
  'base-red': 'The base branch is failing.',
  'base-green': 'The base branch is passing again.',
  freeze: 'Stop landing on the base branch.',
  unfreeze: 'Landing may resume.',
  landed: 'A Story merged.',
  'plan-change': "A Story's plan or footprint changed.",
  decision: 'A design decision was made.',
};

const COORDINATION_SCHEMA = '.agents/schemas/coordination-event.schema.json';

/**
 * @param {Iterable<string>} fromCode
 */
function assertSameKeys(label, fromCode, documented) {
  const code = new Set(fromCode);
  const docs = new Set(Object.keys(documented));
  const missing = [...code].filter((k) => !docs.has(k));
  const stale = [...docs].filter((k) => !code.has(k));
  if (missing.length || stale.length) {
    throw new Error(
      `${label} drifted from code: undocumented [${missing.join(', ')}], no longer in code [${stale.join(', ')}]. ` +
        'Edit the table data in scripts/generate-reference-tables.js.',
    );
  }
}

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
 * @param {object} schema The coordination event schema.
 * @param {Record<string, string>} kindClasses kind → class.
 * @param {Record<string, Record<string, { arg?: string, help: string }>>} flagSets
 * @returns {{ kinds: string, publish: string, inbox: string }}
 */
export function renderCoordinationTables(schema, kindClasses, flagSets) {
  const kinds = schema.properties.kind.enum;
  assertSameKeys('Coordination kinds', kinds, kindClasses);
  assertSameKeys('Coordination kind prose', kinds, COORDINATION_SAYS);
  const everyone = new Set(
    schema.allOf
      .filter((r) => r.then?.properties?.scope?.properties?.broadcast?.const)
      .flatMap((r) => r.if.properties.kind.enum),
  );
  const flagTable = (flags) =>
    table(
      ['Flag', 'Meaning'],
      Object.entries(flags).map(([name, { arg, help }]) => [
        code(arg ? `--${name} ${arg}` : `--${name}`),
        help,
      ]),
    );
  return {
    kinds: table(
      ['Kind', 'Class', 'Says', 'Reaches'],
      kinds.map((k) => [
        code(k),
        code(kindClasses[k]),
        COORDINATION_SAYS[k],
        everyone.has(k) ? 'Everyone' : 'Readers in its scope',
      ]),
    ),
    publish: flagTable(flagSets.publish),
    inbox: flagTable(flagSets.inbox),
  };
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
  const schema = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, COORDINATION_SCHEMA), 'utf8'),
  );
  const coordination = renderCoordinationTables(schema, EVENT_KINDS, {
    publish: PUBLISH_FLAGS,
    inbox: INBOX_FLAGS,
  });
  return {
    '.agents/README.md': { 'cli-subcommands': renderCliTable(SUBCOMMANDS) },
    '.agents/docs/runbooks/coordination-channel.md': {
      'coordination-kinds': coordination.kinds,
      'coordination-publish-flags': coordination.publish,
      'coordination-inbox-flags': coordination.inbox,
    },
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
      'Regenerate the CLI and coordination reference tables from code. Writes only when a table differs.',
    flags: [
      ['--check', 'Fail when a table is stale; write nothing.'],
      [
        '--root <dir>',
        'Read and write the docs under another root (test seam).',
      ],
    ],
  },
});
