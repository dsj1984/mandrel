#!/usr/bin/env node

/**
 * plan-persist.js — validate authored plan artifacts and create the Story
 * issue(s). Every check that can refuse runs before the first write;
 * `--dry-run` stops just before it. stdout carries only the JSON result; logs
 * go to stderr.
 *
 * Exit codes: 0 success; 1 fatal; 3 reachability orphans (nothing mutated).
 */

import './lib/runtime-deps/ensure-installed.js';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { runAsCli } from './lib/cli-utils.js';
import {
  resolveConfig,
  validateOrchestrationConfig,
} from './lib/config-resolver.js';
import { routeAllOutputToStderr } from './lib/Logger.js';
import {
  loadPlanContextEnvelope,
  resolvePlanContextPath,
} from './lib/orchestration/plan-persist/plan-context-source.js';
import { runPlanPersist } from './lib/orchestration/plan-persist/run-plan-persist.js';
import { resolveSourceTicketIds } from './lib/orchestration/plan-persist/supersede-ops.js';
import { createProvider } from './lib/provider-factory.js';

const CLI_OPTIONS = {
  stories: { type: 'string' },
  'tech-spec': { type: 'string' },
  'plan-dir': { type: 'string' },
  'plan-context': { type: 'string' },
  'source-tickets': { type: 'string' },
  'close-superseded': { type: 'boolean', default: true },
  'no-close-superseded': { type: 'boolean', default: false },
  'rewrite-source': { type: 'boolean', default: true },
  'no-rewrite-source': { type: 'boolean', default: false },
  'dry-run': { type: 'boolean', default: false },
  'epic-title': { type: 'string' },
  'epic-goal': { type: 'string' },
  epic: { type: 'string' },
};

const USAGE =
  'Usage: plan-persist.js --stories <file> ' +
  '[--tech-spec <file>] [--plan-dir <dir>] [--plan-context <file>] ' +
  '[--source-tickets <ids>] [--no-close-superseded] [--no-rewrite-source] ' +
  '[--dry-run] ' +
  '[--epic-title <text> --epic-goal <text> | --epic <id>]';

async function readOptional(filePath, { required }) {
  try {
    return await readFile(filePath, 'utf8');
  } catch (err) {
    if (!required && err?.code === 'ENOENT') return null;
    throw new Error(`Cannot read ${filePath}: ${err.message}`);
  }
}

async function readJsonFile(filePath, label) {
  const raw = await readOptional(filePath, { required: true });
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Failed to parse ${label} file "${filePath}" as JSON: ${err.message}`,
    );
  }
}

export function resolveInputPaths(values) {
  const planDir = values['plan-dir'] ? path.resolve(values['plan-dir']) : null;
  return {
    storiesPath: path.resolve(values.stories),
    techSpecPath: values['tech-spec']
      ? path.resolve(values['tech-spec'])
      : null,
    planDir,
    planContextPath: resolvePlanContextPath(values['plan-context'], planDir),
  };
}

async function loadArtifacts(paths) {
  const stories = await readJsonFile(paths.storiesPath, 'stories');
  const techSpecContent = paths.techSpecPath
    ? await readOptional(paths.techSpecPath, { required: true })
    : null;
  const planContextEnvelope = await loadPlanContextEnvelope(
    paths.planContextPath,
  );

  return {
    stories,
    techSpecContent,
    planContextEnvelope,
  };
}

/**
 * Title and goal are required together; exactly one is a usage error rather
 * than a silent no-Epic run.
 *
 * @returns {{ title: string, goal: string }|null}
 */
export function resolveEpicRequest(values) {
  const title = (values['epic-title'] ?? '').trim();
  const goal = (values['epic-goal'] ?? '').trim();
  if (title === '' && goal === '') return null;
  if (title === '' || goal === '') {
    throw new Error(
      '[plan-persist] --epic-title and --epic-goal must be supplied together ' +
        '(a container Epic needs both a name and a one-paragraph reason it ' +
        'groups these Stories).',
    );
  }
  return { title, goal };
}

/**
 * A run joins an Epic or opens one, never both.
 */
export function assertEpicFlagsExclusive(values) {
  const adopts = (values.epic ?? '').trim() !== '';
  const creates =
    (values['epic-title'] ?? '').trim() !== '' ||
    (values['epic-goal'] ?? '').trim() !== '';
  if (adopts && creates) {
    throw new Error(
      '[plan-persist] --epic (join an existing container) and ' +
        '--epic-title/--epic-goal (open a new one) are mutually exclusive — ' +
        'a run either adopts an Epic or creates one, never both.',
    );
  }
}

/**
 * `--epic <id>` shape check before any provider call; existence is verified
 * later against live state.
 */
export function resolveEpicAdoptionId(values) {
  const raw = (values.epic ?? '').trim();
  if (raw === '') return null;
  const id = Number.parseInt(raw.replace(/^#/, ''), 10);
  if (!Number.isInteger(id) || id <= 0) {
    throw new Error(
      `[plan-persist] --epic expects a positive issue id (got "${raw}").`,
    );
  }
  return id;
}

/**
 * A `--x` / `--no-x` pair: the negation always wins.
 */
function negatableFlag(values, name) {
  return values[`no-${name}`] !== true && values[name] !== false;
}

/**
 * Where envelope-derived source ids meet the engine; a break here silently
 * un-wires `--tickets` superseding.
 *
 * @param {ReturnType<typeof resolveInputPaths>} paths
 */
export function buildPersistOptions(values, paths, planContextEnvelope) {
  const source = resolveSourceTicketIds({
    explicitIds: values['source-tickets'],
    envelope: planContextEnvelope,
  });

  return {
    dryRun: values['dry-run'],
    planDir: paths.planDir,
    skipCleanup: values['dry-run'],
    sourceTicketIds: source.ids,
    sourceTicketOrigin: source.origin,
    epic: resolveEpicRequest(values),
    adoptEpicId: resolveEpicAdoptionId(values),
    closeSuperseded: negatableFlag(values, 'close-superseded'),
    rewriteSource: negatableFlag(values, 'rewrite-source'),
  };
}

async function main() {
  const { values } = parseArgs({ options: CLI_OPTIONS });

  if (!values.stories) {
    throw new Error(USAGE);
  }

  // stdout is reserved for the JSON result.
  routeAllOutputToStderr();

  let config;
  try {
    config = resolveConfig();
    validateOrchestrationConfig(config);
  } catch (err) {
    throw new Error(`Config schema validation failed:\n${err.message}`);
  }
  // Argument-shape refusals fire before any I/O.
  assertEpicFlagsExclusive(values);
  resolveEpicRequest(values);
  resolveEpicAdoptionId(values);

  const provider = createProvider(config);
  const paths = resolveInputPaths(values);
  const artifacts = await loadArtifacts(paths);

  let result;
  try {
    result = await runPlanPersist({
      provider,
      artifacts,
      config,
      opts: buildPersistOptions(values, paths, artifacts.planContextEnvelope),
    });
  } catch (err) {
    if (err?.code === 'PLAN_REACHABILITY_ORPHANS') {
      process.stdout.write(`${err.message}\n`);
      process.exitCode = 3;
      return;
    }
    throw err;
  }

  process.stdout.write(`${JSON.stringify(result)}\n`);
}

runAsCli(import.meta.url, main, {
  source: 'plan-persist',
  usage: {
    invocation:
      'node .agents/scripts/plan-persist.js --stories <file> [--tech-spec <file>] [--dry-run] [options]',
    summary:
      'Validate an authored plan and persist it as GitHub Stories in one invocation (pass --dry-run to validate only). Prints the result envelope as JSON on stdout.',
    flags: [
      ['--stories <file>', 'Authored stories.json (required).'],
      ['--tech-spec <file>', 'Optional companion techspec.md.'],
      ['--plan-dir <dir>', 'Directory holding the plan artifacts.'],
      [
        '--plan-context <file>',
        'The plan-context envelope this draft was authored against.',
      ],
      ['--source-tickets <ids>', 'Ticket ids this plan supersedes.'],
      ['--dry-run', 'Validate and report; create nothing.'],
      ['--no-close-superseded', 'Leave superseded source tickets open.'],
      [
        '--no-rewrite-source',
        'File a new Story for a one-for-one plan instead of rewriting its source ticket in place.',
      ],
      [
        '--epic-title <text>',
        'Group the persisted Stories under a container Epic with this title (needs --epic-goal).',
      ],
      [
        '--epic-goal <text>',
        'The container Epic’s one-paragraph goal (needs --epic-title).',
      ],
      [
        '--epic <id>',
        'Join an existing open container Epic instead of creating one (excludes --epic-title/--epic-goal).',
      ],
    ],
    notes: [
      'Gates: the run checks the plan once, and every gate runs before the first write. A clean plan is then persisted; --dry-run stops just before that write.',
      'Refused (nothing is written): a body that does not parse, a non-Story ticket, an empty acceptance[], a verify[] entry that can exit 0 after a failure (|| true, || :, || break, || continue, or a loop with no failing exit; use || exit 1), an unknown or cyclic depends_on, the same-wave collision at N>1, a supersede claim on a non-source id or one claimed twice, a deletes entry naming a path absent at base, and an external #<id> depends_on that is not an open type::story (every bad ref named in one pass). Commit subjects are not scanned.',
      'Warned, then persisted: a creates on a path present at base or a refactors-existing on one absent (a path the base deleted or renamed is named with the removing commit); a goal, acceptance or ## Context path absent at base; a bare references[] entry absent at base; an empty verify[]; a source id assigned to the primary Story by default; a verify[] command naming an absent test file; an open-question (Flag if…, TBD, a trailing ?); and a pinned-identifier in an acceptance item (a backticked bare symbol that is not a path, label, kebab token, flag or command, which the advisory changes[] is free to reshape out from under the criterion). Repairs applied are listed too: a plain-string or trailing-parenthetical changes[] entry rewritten into { path, assumption } by probing base, a bare reference present at base derived as exists, an AC-<n>: handle stripped. Both ride the result as warnings[] and repairs[].',
      'Same-wave collision: two Stories of an N>1 draft that no depends_on orders and that declare a common path (or one a covering glob) are refused by the rule the dispatcher uses, naming the pair, the paths and both remedies. It is the only cross-Story overlap check.',
      'Write order: create without agent::ready, mirror the dependency edges, then flip every Story to agent::ready.',
      'Output: stderr and the JSON result (stories[], nextActions[]) name every created or adopted Story id in delivery order, with the deliver command. That is how a plan without a container Epic is found again.',
      'Resume: each body carries a plan fingerprint (slug + title); a re-run adopts the open Stories that match, creates only the missing ones, and flips them all ready.',
      'Source ids (--tickets): envelope-first — sourceTickets[] from --plan-context or <plan-dir>/plan-context.json; --source-tickets overrides it, warning on a disagreement. supersede.sourceTicketOrigin reports envelope | flag | none. An absent envelope warns; a named but missing --plan-context, or an unparseable envelope, is fatal. A source id no Story claims goes to the primary Story with a warning.',
      "Rewrite in place (one source, one Story, the default): if the source has no plan-rewrite comment, one is posted holding its original title and body (first write wins); one PATCH then sets the new title and body with the fingerprint, adds the Story's labels, and removes every agent::* and leftover plan-run:: label, carrying a trailing single-HTML-comment consumer marker (read from the preserved original) verbatim as the last line; then the agent::ready flip. supersede.rewritten lists the id; the result's rewrite field names the ticket or why there was none, and rewrite.preservedMarker whether a marker was carried. Several sources or Stories, --no-rewrite-source and --no-close-superseded fall back to create-and-close silently; a closed, inaccessible, type::epic or mid-delivery (agent::executing, agent::closing, agent::blocked) source falls back with a warning.",
      'Superseded sources (default on, every source not rewritten): a comment naming the claiming Story and its optional note, opening <!-- ap:structured-comment type="superseded-by" story="<id>" --> (a stable consumer contract), then close as duplicate (one logged not_planned retry when refused), clearing the agent::* label. Idempotent on that marker, skips closed or inaccessible sources, and never fails the run; the supersede report names what was and was not closed. --seed modes have no close phase.',
      'Epic: --epic is resolved before the first create, dry run included — not open or not type::epic is a hard error with nothing written — then a - [ ] #N row and a native sub-issue edge are added per new Story; once Stories are live a failed row or edge only warns. --epic-title/--epic-goal open the container after the Stories, linked both ways; an unensurable type::epic label skips it and a failed edge warns. A resumed persist adopts an Epic whose fingerprint matches the title and the exact child set.',
      'Temp: a terminal-success run deletes its own --plan-dir; every run reaps temp/plan-* directories older than 7 days.',
    ],
  },
});
