#!/usr/bin/env node

/**
 * One beat of a multi-Story `/mandrel-deliver` run: tick from live state with
 * the run ledger as the dispatched list, write a dispatch prompt per ready
 * Story, and render each hand-off's close command. Scheduling is entirely the
 * tick's, and so is the exit-code contract — the loop's stopping rules must
 * not get a second dialect. `--peek` prints that tick alone and writes nothing.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { runAsCli } from './lib/cli-utils.js';
import { resolveStoryWorkerModel } from './lib/config/agent-models.js';
import { getDeliveryRouting } from './lib/config/delivery-routing.js';
import {
  RUN_LEDGER_BASENAME,
  RUN_LEDGER_KIND,
  runDirName,
} from './lib/config/temp-paths.js';
import { getPaths, resolveConfig } from './lib/config-resolver.js';
import { takeRefusedLimit } from './lib/gh-rate-limit.js';
import { Logger } from './lib/Logger.js';
import { ensureDocsDigest } from './lib/orchestration/docs-digest.js';
import {
  boundedLookup,
  nextRunTitle,
} from './lib/orchestration/run-session-title.js';
import { NEXT_COMMANDS } from './lib/orchestration/story-deliver-terminal.js';
import { expandIdList } from './lib/util/parse-id-list.js';
import { createProbeContext } from './lib/wave-runner/live-probe.js';
import {
  BLOCKED_EXIT_CODE,
  inputErrorResult,
  runProbedStoriesWaveTick,
} from './lib/wave-runner/tick-beat.js';

const INPUT_ERROR_EXIT_CODE = 1;

const USAGE = {
  invocation:
    'node .agents/scripts/deliver-run.js --stories <ids> [--handoff <id>]... [--epic <id>] [--peek] [--concurrency <n>] [--cloud-workers] [--run-id <id>] [--cwd <path>]',
  summary:
    'Run one beat of a multi-Story delivery: tick from live state, write a dispatch prompt per ready Story, and render the close command for each hand-off. Prints one JSON envelope.',
  flags: [
    [
      '--stories <ids>',
      'Story ids in the run. Singles, commas and inclusive A-B ranges (5340,5342-5345). A container Epic id is refused (exit 1) with the --stories value to use instead.',
    ],
    [
      '--handoff <id>',
      'A Story whose worker has pushed its branch. Repeatable. Each one gets a close[] entry carrying the exact single-story-close.js command.',
    ],
    [
      '--epic <id>',
      'The container Epic the run was started from. Every sessionTitle then names it instead of the Stories; nothing else changes, the run id included. Pass it on every beat.',
    ],
    [
      '--peek',
      'Print what the next beat would see and change nothing: no run folder, ledger, prompt, docs digest or title state. Reads the existing ledger, so the answer matches the beat that follows. Same exit codes. Refused with --handoff (exit 1).',
    ],
    [
      '--concurrency <n>',
      'Per-beat concurrency override, forwarded to the tick. Omit it so delivery.deliverRunner.concurrencyCap (and any .agentrc.local.json override) wins.',
    ],
    [
      '--cloud-workers',
      "Every Story of this run goes to a new cloud session of its own. The cap comes from delivery.deliverRunner.cloudConcurrencyCap (--concurrency still wins), the worktree clamp does not apply, and each dispatch prompt tells its session to land the Story itself, so a confirm[] entry is that session's while it runs. Pass it on every beat. Refused (exit 1) outside a Claude Code cloud session and with --handoff.",
    ],
    [
      '--run-id <id>',
      'Pin the run directory under <tempRoot>. Default: a stable digest of the Story id set, so every beat of the same run finds the same ledger. A path separator is refused (exit 1).',
    ],
    ['--cwd <path>', 'Main checkout. Default: the current directory.'],
  ],
  notes: [
    'The run ledger (<tempRoot>/run-<id>/ledger.json) records every id handed out\nas ready, so a repeat beat withholds it with no bookkeeping from the\ncaller. It is additive: the tick still filters it against live state, so a\nledgered id that has since gone agent::done is dropped for you.',
    'A ledgered id that live state still reports as agent::ready is named in\nstalledDispatch[], with stalledDispatchReason carrying the recovery. It is a\nreport, never a release: a slow init and a dead spawn read alike here, so the\noperator edits the ledger and re-beats with --run-id.',
    '--merge-watch-mode async is added to every close command when the run holds\nmore than one Story, and omitted for a run of one. Close sees a single Story\nand cannot make that call for itself.',
    'Every close command carries --worker-model: every Story a beat hands out\nis worker-dispatched.',
    'confirm[] lists every Story in the run that is closed but not yet\nagent::done (a superseded not_planned/duplicate close excluded), each with\nthe single-story-confirm-merge.js command that finishes its flip and land\ntail. Run each verbatim on every beat. It is advisory:\nit never gates done.',
    "sessionTitle is the title of a stage change, { title, apply: true }:\ndelivered over the run's ids when done, blocked over the blocked ids when the\nrun is paused on them (exit 4), landing when a one-Story run hands back its close, and\ndelivering on the first beat after that pause; each over the Epic instead\nwith --epic; else null, and always null\nwith delivery.routing.sessionTitles false. Apply a non-null one\n(runbooks/session-titles.md).",
    '--peek prints the planner envelope (kind "stories-ready-set") instead of the\nbeat envelope. Beside ready, inFlight, blocked, wedged, foreignHeld and\nstalledDispatch it explains an unfilled slot:\n  capPrecedence         the cap and what set it: config, cloud-config, flag or\n                        worktree-clamp (worktree isolation off clamps the cap\n                        to 1, even over --concurrency, unless --cloud-workers)\n  inFlightReservation   Stories withheld by one in flight from an earlier beat\n                        or held by a foreign lease, with the blocker and paths\n  footprintGuard        Stories withheld by a peer admitted on the same beat;\n                        advisory[] lists collisions seen but not enforced',
    'crossRunOverlaps (--peek envelope) is ADVISORY: a Story of this run sharing a\nconcrete path with one in flight in another session. A beat and a peek each\nwarn about it on stderr; it never changes dispatch or the exit code. A failed\nread reports crossRunOverlapProbe: "unavailable" instead of an empty list.',
    'Exit codes:\n  0  beat emitted\n  1  input error\n  2  dependency cycle (cycleError)\n  3  wedged\n  4  blocked and nothing else can move — the HITL pause; stop the loop, do not poll\n     (a blocked Story beside movable work exits 0 with blocked[] populated)',
  ],
};

/**
 * Stable across beats of one run, distinct across concurrent runs — only the
 * sorted id set satisfies both.
 */
export function deriveRunId(ids) {
  const key = [...new Set(ids)].sort((a, b) => a - b).join(',');
  return createHash('sha1').update(key).digest('hex').slice(0, 8);
}

/**
 * An unreadable ledger is empty, not fatal: refusing the beat would strand a
 * live run on a bookkeeping artifact.
 *
 * @param {{ readFileFn?: (p: string, enc: string) => string }} [deps]
 */
export function readLedgerDispatched(
  ledgerPath,
  { readFileFn = fs.readFileSync } = {},
) {
  let raw;
  try {
    raw = readFileFn(ledgerPath, 'utf8');
  } catch {
    return [];
  }
  try {
    const parsed = JSON.parse(raw);
    const ids = Array.isArray(parsed?.dispatched) ? parsed.dispatched : [];
    return ids.filter((id) => Number.isInteger(id) && id > 0);
  } catch {
    return [];
  }
}

/**
 * Mark the run alive. A beat that hands nothing out leaves the ledger as it
 * was, and the temp purge takes a run folder no file of which is recent.
 */
function touchLedger(ledgerPath) {
  const now = new Date();
  try {
    fs.utimesSync(ledgerPath, now, now);
  } catch {
    // No ledger yet: this beat may write the first one.
  }
}

/**
 * Append-only: nothing removes an id, so none can be forgotten.
 *
 * @param {{ writeFileFn?: (p: string, c: string, enc: string) => void }} [deps]
 */
function writeLedger(
  { ledgerPath, runId, stories, dispatched, ready },
  { writeFileFn = fs.writeFileSync } = {},
) {
  const merged = [...new Set([...dispatched, ...ready])].sort((a, b) => a - b);
  const payload = {
    kind: RUN_LEDGER_KIND,
    runId,
    stories,
    dispatched: merged,
    updatedAt: new Date().toISOString(),
  };
  writeFileFn(ledgerPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return merged;
}

/**
 * `--merge-watch-mode async` is a run-topology call close cannot make: with
 * siblings, sync closes serialize every merge wait; alone, sync lands fastest.
 * `--worker-model` rides every close a beat renders, since every Story a beat
 * hands out is worker-dispatched.
 *
 * @param {{ storyId: number, mainRepo: string, storyCount: number,
 *   workerModel?: string|null }} args
 */
export function renderCloseCommand({
  storyId,
  mainRepo,
  storyCount,
  workerModel,
}) {
  const parts = [
    'node',
    path.join(mainRepo, '.agents', 'scripts', 'single-story-close.js'),
    `--story ${storyId}`,
    `--cwd ${mainRepo}`,
  ];
  if (storyCount > 1) parts.push('--merge-watch-mode async');
  if (workerModel) parts.push(`--worker-model ${workerModel}`);
  return parts.join(' ');
}

const EMBEDDED_SECTIONS = Object.freeze(['Context', 'References']);

export function extractBodySections(body) {
  const lines = `${body ?? ''}`.split(/\r?\n/);
  return EMBEDDED_SECTIONS.map((heading) => {
    const start = lines.findIndex((l) => l.trim() === `## ${heading}`);
    if (start === -1) return null;
    const rest = lines.slice(start + 1);
    const end = rest.findIndex((l) => /^##\s/.test(l));
    const content = (end === -1 ? rest : rest.slice(0, end)).join('\n').trim();
    return content.length > 0 ? `## ${heading}\n\n${content}` : null;
  }).filter(Boolean);
}

function embeddedSectionLines(sections = []) {
  return sections.flatMap((section) => [section, '']);
}

export function renderDispatchPrompt({
  storyId,
  mainRepo,
  docsDigestPath,
  bodySections,
}) {
  const lines = [
    `# Deliver Story #${storyId}`,
    '',
    'The `story-worker` boot context is the whole procedure; this file holds only',
    'what differs per Story. Booted as another agent type? Read',
    `\`${path.join(mainRepo, '.agents', 'agents', 'story-worker.md')}\` first and follow it.`,
    '',
    `- Story body: \`gh issue view ${storyId}\``,
    `- Main checkout (\`<main-repo>\`): \`${mainRepo}\``,
    `- Docs digest: ${docsDigestPath ? `\`${docsDigestPath}\`` : 'none (project.docsContextFiles is unset) — no mandatory docs read'}`,
    '',
    ...embeddedSectionLines(bodySections),
  ];
  return lines.join('\n');
}

/**
 * The prompt of a worker in its own cloud session. It reads none of this
 * machine's files, so it names no local path, and it lands its own Story:
 * close trusts only a handoff receipt in the clone that wrote it.
 */
function renderCloudDispatchPrompt({ storyId }) {
  return [
    `# Deliver Story #${storyId}`,
    '',
    `Run \`/mandrel-deliver ${storyId} --yes\`. If this session has no such command,`,
    'read `.agents/workflows/mandrel-deliver.md` in this repository and follow it',
    'with that argument. If `.agents/` is missing, install the dependencies first.',
    '',
    '- Start from the project base branch, whatever branch is checked out.',
    '- You own this Story until its pull request merges: implement it, hand it off,',
    '  close it and confirm the merge in this session. No other session does.',
    '- Nobody is at the keyboard. A decision only the operator can make sets',
    '  `agent::blocked` with a comment on the Story, and ends the run.',
    '- Deliver this Story only, and start no further session.',
    '',
  ].join('\n');
}

/**
 * @returns {{ id: number, promptPath: string }}
 */
function buildDispatchEntry(
  { storyId, body, runTempDir, mainRepo, docsDigestPath, cloudWorkers },
  { writeFileFn = fs.writeFileSync } = {},
) {
  const promptPath = path.join(runTempDir, `dispatch-${storyId}.md`);
  const prompt = cloudWorkers
    ? renderCloudDispatchPrompt({ storyId })
    : renderDispatchPrompt({
        storyId,
        mainRepo,
        docsDigestPath,
        bodySections: extractBodySections(body),
      });
  writeFileFn(promptPath, prompt, 'utf8');
  return { id: storyId, promptPath };
}

/**
 * @returns {Array<{id: number, blockedBy: number, reason: string, paths: string[]}>}
 */
function collectWithheld(envelope) {
  const reservation = envelope?.inFlightReservation?.withheld ?? [];
  const guard = envelope?.footprintGuard?.withheld ?? [];
  return [
    ...reservation.map((w) => ({
      id: w.id,
      blockedBy: w.blockedBy,
      reason: w.reason ?? 'in-flight-earlier-beat',
      paths: w.paths ?? [],
    })),
    ...guard.map((w) => ({
      id: w.id,
      blockedBy: w.blockedBy,
      reason: 'beat-peer',
      paths: w.paths ?? [],
    })),
  ];
}

/**
 * Report, never release: a slow init and a dead spawn look identical here,
 * and releasing the first re-dispatches a live Story onto its own branch.
 *
 * @param {{ ledgerPath: string, runId: string }} run
 */
export function renderStalledDispatchReason(ids, { ledgerPath, runId }) {
  if (!Array.isArray(ids) || ids.length === 0) return null;
  const list = ids.map((id) => `#${id}`).join(', ');
  const subject = ids.length === 1 ? 'it' : 'they';
  return (
    `${list}: handed out as ready on an earlier beat, but live state still ` +
    `reports ${subject} as agent::ready. Either single-story-init.js is still ` +
    'running, or the spawn never reached it and the id is pinned in flight ' +
    'for every later beat. This beat does not release it — re-dispatching a ' +
    'live Story onto its own branch is the failure the ledger prevents. ' +
    'Confirm no worker is running, then remove the id from "dispatched" in ' +
    `${ledgerPath} and beat again with --run-id ${runId} so the same run ` +
    'directory is reused.'
  );
}

/**
 * Shaped like a beat envelope so callers branching on `kind` need no special case.
 *
 * @returns {{ envelope: object, exitCode: 1 }}
 */
function inputError(message) {
  return {
    envelope: { kind: 'deliver-run-beat', inputError: message },
    exitCode: INPUT_ERROR_EXIT_CODE,
  };
}

/**
 * @param {{ stories?: string, handoff?: string[] }} args
 * @returns {{ ids: number[]|null, handoffIds: number[], error: string|null }}
 */
export function resolveRunIds({ stories, handoff }) {
  const { ids, error } = expandIdList(stories, {
    flag: '--stories',
    prefix: '[deliver-run] ',
  });
  if (error) return { ids: null, handoffIds: [], error };
  if (ids.length === 0) {
    return {
      ids: null,
      handoffIds: [],
      error:
        '[deliver-run] --stories is required: node .agents/scripts/deliver-run.js --stories 5340,5341',
    };
  }
  const raw = (Array.isArray(handoff) ? handoff : [handoff]).filter(
    (v) => v != null && v !== '',
  );
  const handoffIds = [];
  for (const token of raw) {
    const expanded = expandIdList(String(token), {
      flag: '--handoff',
      prefix: '[deliver-run] ',
    });
    if (expanded.error)
      return { ids: null, handoffIds: [], error: expanded.error };
    handoffIds.push(...expanded.ids);
  }
  return { ids, handoffIds: [...new Set(handoffIds)], error: null };
}

/**
 * Where a run keeps its state, or `{ error }` for a refused `--run-id`.
 * Resolves paths only; creates nothing.
 *
 * @param {{ ids: number[], runId?: string, cwd?: string, config?: object }} args
 */
function resolveRun({ ids, runId: runIdOverride, cwd, config }, deps) {
  const { resolveConfigFn = resolveConfig } = deps;
  const mainRepo = path.resolve(cwd ?? process.cwd());
  const resolved = config ?? resolveConfigFn({ cwd: mainRepo });
  const runId = runIdOverride ?? deriveRunId(ids);
  let dirName;
  try {
    dirName = runDirName(runId);
  } catch (err) {
    return { error: `[deliver-run] --run-id: ${err.message}` };
  }
  const runTempDir = path.resolve(
    mainRepo,
    getPaths(resolved).tempRoot,
    dirName,
  );
  return {
    mainRepo,
    resolved,
    runId,
    runTempDir,
    ledgerPath: path.join(runTempDir, RUN_LEDGER_BASENAME),
  };
}

/**
 * The one tick call, shared by a beat and a peek so the two cannot disagree.
 *
 * @param {{ mainRepo: string, ledgered: number[] }} run
 */
function tickRun(
  { stories, concurrency, cloudWorkers, env, config, probe, context },
  { mainRepo, ledgered },
  { tickFn = runProbedStoriesWaveTick },
) {
  return tickFn({
    stories,
    concurrency,
    cloudWorkers,
    env,
    // Additive, never authoritative: the probe filters it against live state.
    dispatched: ledgered.join(','),
    cwd: mainRepo,
    ...(config ? { config } : {}),
    ...(probe ? { probe } : {}),
    ...(context ? { context } : {}),
  });
}

/**
 * What the next beat would see, as the planner's own envelope. Writes nothing.
 *
 * @returns {Promise<{ envelope: object, exitCode: number }>}
 */
export async function runDeliverRunPeek(args = {}, deps = {}) {
  if ([args.handoff ?? []].flat().length > 0) {
    return inputErrorResult(
      '[deliver-run] --peek cannot be combined with --handoff: a peek hands ' +
        'nothing back. Drop one of the two.',
    );
  }
  const { ids, error } = resolveRunIds({ stories: args.stories });
  if (error) return inputErrorResult(error);

  const run = resolveRun({ ...args, ids }, deps);
  if (run.error) return inputErrorResult(run.error);
  const ledgered = readLedgerDispatched(run.ledgerPath, deps);
  const { envelope, exitCode } = await tickRun(
    args,
    { mainRepo: run.mainRepo, ledgered },
    deps,
  );
  // The beat fails on a used-up limit too.
  const limit = takeRefusedLimit();
  if (limit) throw limit;
  return { envelope, exitCode };
}

/**
 * @param {string|undefined} raw
 * @returns {{ epicId: number|null, error?: string }}
 */
function parseEpicId(raw) {
  if (raw === undefined) return { epicId: null };
  const match = /^#?([1-9]\d*)$/.exec(String(raw).trim());
  return match
    ? { epicId: Number(match[1]) }
    : { epicId: null, error: '[deliver-run] --epic takes one Epic id.' };
}

/**
 * The Epic the run's titles name. A failed read keeps the id.
 *
 * @returns {Promise<{ id: number, title: string|null }|null>}
 */
async function readTitleEpic(epicId, { config, context = createProbeContext }) {
  if (epicId === null || !getDeliveryRouting(config).sessionTitles) return null;
  const ticket = await boundedLookup(async () =>
    context().provider.getTicket(epicId),
  );
  return { id: epicId, title: ticket?.title ?? null };
}

/**
 * @returns {Promise<{ envelope: object, exitCode: number }>}
 */
export async function runDeliverRunBeat(args = {}, deps = {}) {
  const {
    ensureDocsDigestFn = ensureDocsDigest,
    mkdirFn = fs.mkdirSync,
    ...entryDeps
  } = deps;

  const { ids, handoffIds, error } = resolveRunIds(args);
  if (error) return inputError(error);
  const { epicId, error: epicError } = parseEpicId(args.epic);
  if (epicError) return inputError(epicError);
  if (args.cloudWorkers && handoffIds.length > 0) {
    return inputError(
      '[deliver-run] --cloud-workers cannot be combined with --handoff: a ' +
        'cloud worker closes its own Story. Drop --handoff.',
    );
  }

  const run = resolveRun({ ...args, ids }, deps);
  if (run.error) return inputError(run.error);
  const { mainRepo, resolved, runId, runTempDir, ledgerPath } = run;
  mkdirFn(runTempDir, { recursive: true });
  touchLedger(ledgerPath);
  const ledgered = readLedgerDispatched(ledgerPath, entryDeps);

  const {
    envelope: tick,
    exitCode: tickExitCode,
    records = [],
  } = await tickRun(args, { mainRepo, ledgered }, deps);

  if (tick?.inputError) return inputError(tick.inputError);

  const stalledDispatch = Array.isArray(tick.stalledDispatch)
    ? tick.stalledDispatch
    : [];

  const readyIds = Array.isArray(tick.ready) ? tick.ready : [];
  const workerModel = resolveStoryWorkerModel(
    { config: resolved, mainRepo },
    entryDeps,
  );
  const digest = await ensureDocsDigestFn({
    docsContextFiles: resolved?.project?.docsContextFiles,
    docsRoot: getPaths(resolved).docsRoot,
    outputPath: path.join(runTempDir, 'docs-digest.md'),
  });
  const docsDigestPath = digest?.outputPath ?? null;

  const bodyById = new Map(
    records.map((record) => [record.id, record.body ?? '']),
  );
  const titleById = new Map(records.map((record) => [record.id, record.title]));
  const ready = readyIds.map((storyId) =>
    buildDispatchEntry(
      {
        storyId,
        body: bodyById.get(storyId) ?? '',
        runTempDir,
        mainRepo,
        docsDigestPath,
        cloudWorkers: args.cloudWorkers,
      },
      entryDeps,
    ),
  );

  const epic = await readTitleEpic(epicId, {
    config: resolved,
    context: args.context,
  });

  // Before the ledger: a Story recorded by a beat that then fails is withheld.
  const limit = takeRefusedLimit();
  if (limit) throw limit;

  const exitCode = beatExitCode(tickExitCode, handoffIds);
  ledgerHandout(
    exitCode,
    {
      ledgerPath,
      runId,
      stories: ids,
      dispatched: ledgered,
      ready: readyIds,
    },
    entryDeps,
  );

  return {
    envelope: {
      kind: 'deliver-run-beat',
      runId,
      runTempDir,
      stories: ids,
      ready,
      close: handoffIds.map((storyId) => ({
        id: storyId,
        command: renderCloseCommand({
          storyId,
          mainRepo,
          storyCount: ids.length,
          workerModel,
        }),
      })),
      confirm: renderConfirmEntries(tick.confirm),
      done: tick.epilogueDue === true,
      doneStories: tick.done ?? [],
      inFlight: tick.inFlight ?? 0,
      concurrencyCap: tick.concurrencyCap ?? null,
      docsDigestPath,
      cycleError: tick.cycleError ?? null,
      wedged: tick.wedged ?? null,
      blocked: tick.blocked ?? [],
      blockedReason: tick.blockedReason ?? null,
      foreignHeld: tick.foreignHeld ?? [],
      // Not in `withheld[]`: it has no blocking peer, only an operator recovery.
      stalledDispatch,
      stalledDispatchReason: renderStalledDispatchReason(stalledDispatch, {
        ledgerPath,
        runId,
      }),
      withheld: collectWithheld(tick),
      sessionTitle: nextRunTitle(
        {
          config: resolved,
          runTempDir,
          tick,
          ids,
          handoffIds,
          paused: exitCode === BLOCKED_EXIT_CODE,
          titleById,
          epic,
        },
        entryDeps,
      ),
    },
    exitCode,
  };
}

/**
 * A Story awaiting close can still move, so a block beside it is no pause.
 */
function beatExitCode(tickExitCode, handoffIds) {
  return tickExitCode === BLOCKED_EXIT_CODE && handoffIds.length > 0
    ? 0
    : tickExitCode;
}

/**
 * Only an exit-0 beat hands its ready[] out; ledgering any other would later
 * misread an id never spawned as a stalled dispatch.
 *
 * @param {Parameters<typeof writeLedger>[0]} entry
 */
function ledgerHandout(exitCode, entry, deps) {
  if (exitCode === 0) writeLedger(entry, deps);
}

/** Closed Stories owing the done flip; advisory, never gates `done`. */
function renderConfirmEntries(ids) {
  return (Array.isArray(ids) ? ids : []).map((id) => ({
    id,
    command: NEXT_COMMANDS.confirmMerge(id),
  }));
}

/**
 * @returns {{ stories?: string, handoff: string[], epic?: string, peek: boolean, concurrency?: string, cloudWorkers: boolean, runId?: string, cwd?: string }}
 */
function parseArgv(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      stories: { type: 'string' },
      handoff: { type: 'string', multiple: true },
      epic: { type: 'string' },
      peek: { type: 'boolean' },
      concurrency: { type: 'string' },
      'cloud-workers': { type: 'boolean' },
      'run-id': { type: 'string' },
      cwd: { type: 'string' },
    },
    strict: false,
    allowPositionals: false,
  });
  return {
    stories: values.stories,
    handoff: values.handoff ?? [],
    epic: values.epic,
    peek: Boolean(values.peek),
    concurrency: values.concurrency,
    cloudWorkers: Boolean(values['cloud-workers']),
    runId: values['run-id'],
    cwd: values.cwd,
  };
}

async function main(argv) {
  const { peek, ...args } = parseArgv(argv);
  const { envelope, exitCode } = await (peek
    ? runDeliverRunPeek(args)
    : runDeliverRunBeat(args));
  process.stdout.write(`${JSON.stringify(envelope)}\n`);
  if (exitCode !== 0) {
    Logger.error(
      `deliver-run: ${
        envelope.inputError ??
        envelope.cycleError ??
        envelope.blockedReason ??
        envelope.wedged?.reason ??
        'error'
      }`,
    );
  }
  return exitCode;
}

runAsCli(import.meta.url, () => main(process.argv.slice(2)), {
  source: 'deliver-run',
  propagateExitCode: true,
  errorPrefix: '[deliver-run] ❌ Fatal error',
  usage: USAGE,
});
