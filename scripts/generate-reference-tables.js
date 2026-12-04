#!/usr/bin/env node
/**
 * Renders the reference tables that restate code — the `mandrel` subcommand
 * table, the dispatch exit and reason tables, the coordination kind and flag
 * tables — into marked regions of their docs; `--check` fails on drift.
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
 * The prose code cannot carry. A reason or kind the code gains or drops
 * without a matching edit here fails the render, so the two cannot drift.
 */
const DISPATCH_REASONS = {
  'unknown-environment': [2, 'No configured environment has that name.'],
  epic: [
    2,
    'The id is an Epic; `detail` names its children to dispatch instead.',
  ],
  'not-ready': [2, 'A dispatch needs an `agent::ready` Story.'],
  'already-dispatched': [2, 'The Story already holds an environment.'],
  'foreign-lease': [2, "Someone else holds the Story's assignee lease."],
  'unmet-dependency': [
    2,
    'A `blocked by #<id>` footer names an issue still open; `detail` lists them.',
  ],
  'at-capacity': [2, 'The environment already holds `capacity` Stories.'],
  offline: [
    2,
    'The environment cannot take a Story; for `claude-cloud`, its `tokenEnv` variable is unset (`missing-token`). A cloud fire that finds the variable unset exits 1 with this reason.',
  ],
  'not-blocked': [2, 'A resume needs an `agent::blocked` Story.'],
  'wrong-environment': [
    2,
    "`--env` names a different environment than the Story's label, or a stop targets a Story no environment holds.",
  ],
  'not-held': [
    2,
    'A stop of a Story whose `env::` label is history: it is closed, or in no state that holds an environment.',
  ],
  'in-progress': [
    2,
    'Another dispatch, resume or stop of the Story is running.',
  ],
  closing: [
    2,
    'A stop of an `agent::closing` Story; let close land, or recover it with `deliver-recover.js`.',
  ],
  'invalid-done-limit': [
    2,
    '`--done-limit` is not 10, 20, 50 or 100. This envelope has no `action`.',
  ],
  'invalid-launch-option': [
    2,
    'A `model::` value outside the allowlist, an `effort::` value that is not a level, or two labels of one kind; `detail` names it.',
  ],
  'launch-failed': [
    1,
    'The routine refused a cloud fire with a non-2xx other than 429; `status` is the HTTP code. The `env::` label is removed.',
  ],
  'rate-limited': [
    1,
    'The routine refused a cloud fire with 429; `retryAfter` is the `Retry-After` header. The `env::` label is removed.',
  ],
  'launch-unconfirmed': [
    1,
    'A cloud fire got no response, or no session URL. The `env::` label is **kept**: a session may have started.',
  ],
  'record-failed': [
    1,
    'The dispatch record could not be written. A local process is signalled and the label removed; a fired cloud session keeps running, so the label is kept and `sessionUrl` names the session to archive.',
  ],
};

const DISPATCH_EXITS = [
  [
    0,
    'Success, `{ ok: true, action, storyId, environment, launchOptions, pid?, logPath?, sessionUrl? }`.',
  ],
  [
    1,
    'The command could not run (bad arguments, a GitHub failure, a process that did not start), `{ ok: false, error }`; or a cloud fire or the record write failed, `{ ok: false, action, storyId, environment, reason, detail }`.',
  ],
  [2, 'A refusal, `{ ok: false, action, reason, detail }`.'],
];

const COORDINATION_SAYS = {
  'base-red': 'The base branch is failing.',
  'base-green': 'The base branch is passing again.',
  freeze: 'Stop landing on the base branch.',
  unfreeze: 'Landing may resume.',
  landed: 'A Story merged.',
  'plan-change': "A Story's plan or footprint changed.",
  decision: 'A design decision was made.',
};

const DISPATCH_SOURCES = [
  '.agents/scripts/dispatch.js',
  '.agents/scripts/lib/dispatch',
];
const COORDINATION_SCHEMA = '.agents/schemas/coordination-event.schema.json';

const REASON_LITERAL =
  /(?:reason:\s*|(?:refuse|CloudLaunchError|UsageRefusal)\(\s*(?:\w+,\s*|'[a-z]+',\s*)?)'([a-z][a-z-]*)'/g;

/**
 * @param {string} label
 * @param {Iterable<string>} fromCode
 * @param {object} documented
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

/**
 * @param {string[]} sources Source texts to scan.
 * @returns {string[]} Every reason literal, sorted.
 */
export function scanReasons(sources) {
  const found = new Set();
  for (const src of sources) {
    for (const m of src.matchAll(REASON_LITERAL)) found.add(m[1]);
  }
  return [...found].sort();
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
 * @param {string[]} reasons Reason literals found in the dispatch sources.
 * @returns {{ exits: string, reasons: string }}
 */
export function renderDispatchTables(reasons) {
  assertSameKeys('Dispatch reasons', reasons, DISPATCH_REASONS);
  const byExit = (exit) =>
    Object.keys(DISPATCH_REASONS)
      .filter((r) => DISPATCH_REASONS[r][0] === exit)
      .map(code)
      .join(', ') || '—';
  return {
    exits: table(
      ['Exit', 'Means', 'Reasons'],
      DISPATCH_EXITS.map(([exit, means]) => [
        String(exit),
        means,
        byExit(exit),
      ]),
    ),
    reasons: table(
      ['Reason', 'Exit', 'Meaning'],
      Object.entries(DISPATCH_REASONS).map(([r, [exit, meaning]]) => [
        code(r),
        String(exit),
        meaning,
      ]),
    ),
  };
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
 *
 * @param {string} doc
 * @param {string} id
 * @param {string} body
 * @returns {string}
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

function readDispatchSources() {
  return DISPATCH_SOURCES.flatMap((rel) => {
    const abs = path.join(REPO_ROOT, rel);
    if (!fs.statSync(abs).isDirectory()) return [fs.readFileSync(abs, 'utf8')];
    return fs
      .readdirSync(abs)
      .filter((f) => f.endsWith('.js'))
      .map((f) => fs.readFileSync(path.join(abs, f), 'utf8'));
  });
}

/**
 * Regions per doc, rendered from the code in this checkout.
 *
 * @returns {Record<string, Record<string, string>>}
 */
export function renderRegions() {
  const dispatch = renderDispatchTables(scanReasons(readDispatchSources()));
  const schema = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, COORDINATION_SCHEMA), 'utf8'),
  );
  const coordination = renderCoordinationTables(schema, EVENT_KINDS, {
    publish: PUBLISH_FLAGS,
    inbox: INBOX_FLAGS,
  });
  return {
    '.agents/README.md': { 'cli-subcommands': renderCliTable(SUBCOMMANDS) },
    '.agents/docs/runbooks/dispatch.md': {
      'dispatch-exits': dispatch.exits,
      'dispatch-reasons': dispatch.reasons,
    },
    '.agents/docs/runbooks/coordination-channel.md': {
      'coordination-kinds': coordination.kinds,
      'coordination-publish-flags': coordination.publish,
      'coordination-inbox-flags': coordination.inbox,
    },
  };
}

async function main(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      check: { type: 'boolean', default: false },
      root: { type: 'string' },
    },
    allowPositionals: false,
  });
  const root = values.root ? path.resolve(values.root) : REPO_ROOT;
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
      'Regenerate the CLI, dispatch and coordination reference tables from code. Writes only when a table differs.',
    flags: [
      ['--check', 'Fail when a table is stale; write nothing.'],
      [
        '--root <dir>',
        'Read and write the docs under another root (test seam).',
      ],
    ],
  },
});
