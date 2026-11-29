#!/usr/bin/env node

/**
 * Dispatch a Story's delivery to a named environment, resume or stop it, or
 * read the board. `mandrel dispatch` calls {@link runDispatch} too, so both
 * share one implementation, one envelope and one set of exit codes.
 *
 * Exit codes: 0 success, 2 a refusal (`{ ok: false, reason, detail }`),
 * 1 the command itself could not run.
 */

import { parseArgs } from 'node:util';

import { runAsCli } from './lib/cli-utils.js';
import { resolveConfig } from './lib/config-resolver.js';
import { parseBlockedBy } from './lib/dependency-parser.js';
import {
  agentStateOf,
  commandFor,
  computeLoads,
  ENV_LABEL_COLOR,
  environmentOf,
  envLabel,
  resolveEnvironments,
} from './lib/dispatch/environments.js';
import { launchCloud } from './lib/dispatch/launch-cloud.js';
import { launchLocal, stopLocal } from './lib/dispatch/launch-local.js';
import { acquireLaunchLock } from './lib/dispatch/launch-lock.js';
import { gateLaunch } from './lib/dispatch/launch-options.js';
import {
  readRecord,
  removeRecord,
  writeRecord,
} from './lib/dispatch/record.js';
import {
  buildStatus,
  DEFAULT_DONE_LIMIT,
  DONE_LIMITS,
  fetchBoard,
  renderStatus,
} from './lib/dispatch/status.js';
import {
  dryRunFields,
  launchedFields,
  launcherFor,
  launchFailureFields,
  releasesLabel,
  stoppedFields,
} from './lib/dispatch/targets.js';
import { decide } from './lib/dispatch/verdict.js';
import { gh as defaultGh } from './lib/gh-exec.js';
import { AGENT_LABELS, TYPE_LABELS } from './lib/label-constants.js';
import { clearDeliveryStage } from './lib/orchestration/story-stage-publish.js';
import {
  normalizeOperatorHandle,
  releaseLease,
} from './lib/orchestration/ticket-lease.js';
import { transitionTicketState } from './lib/orchestration/ticketing.js';
import { PROJECT_ROOT } from './lib/project-root.js';
import { createProvider } from './lib/provider-factory.js';

const DISPATCH_USAGE = `Usage: mandrel dispatch --env <name> <storyId>
       mandrel dispatch --resume [--env <name>] <storyId>
       mandrel dispatch --stop <storyId>
       mandrel dispatch --status [--json] [--done-limit <n>]
       (or: node .agents/scripts/dispatch.js with the same flags)

Starts an agent::ready Story's delivery in a named environment
(delivery.environments; one implicit "local" environment when unset),
labelling the Story env::<name> as the claim. The launched command is the
environment's argv with {id} replaced by the Story id and {sessionId} by a
fresh UUID, started detached without a shell; its output goes to
<tempRoot>/dispatch/story-<id>.log. {model} and {effort} take the Story's
model::/effort:: label, else the environment's model/effort; an argv
element whose value is unset is dropped. An invalid or duplicated override
label refuses with reason invalid-launch-option.
A claude-cloud environment instead fires its Claude Code routine once with
the payload "mandrel-deliver <id>" and posts the session URL on the Story.

Flags:
  --env <name>  Environment to dispatch to (required for a dispatch).
  --resume      Relaunch an agent::blocked Story in the environment its
                label names; changes no agent::* label.
  --stop        Stop the recorded process, release the lease, return the
                Story to agent::ready, remove its env:: label and delete
                its published delivery stage. The branch and worktree are
                kept. A cloud session is not
                stopped: archive it at the printed session URL.
  --status      Print environments, load and every Story's column.
  --json        With --status, emit the read model as JSON.
  --done-limit <n>
                With --status, how many Done Stories to show, most
                recently closed first: 10, 20 (default), 50 or 100.
                Any other value exits 2.
  --dry-run     Print the verdict and the argv (or the cloud request,
                Authorization redacted); write and start nothing.
  --help        Show this message.

stdout is one JSON envelope. Exit 0 on success, 2 on a refusal
({ ok: false, reason, detail }), 1 when the command could not run or a
cloud fire failed (reason launch-failed, rate-limited or
launch-unconfirmed), or the record could not be written (reason
record-failed). A second action on a Story while one runs is refused
with reason in-progress.
`;

/** A usage error that exits 2, like a refusal: its envelope is `{ ok, reason, detail }`. */
class UsageRefusal extends Error {
  constructor(reason, detail) {
    super(detail);
    this.reason = reason;
  }
}

/** A usage refusal exits 2; anything else means the command could not run. */
function failureResult(err) {
  if (err instanceof UsageRefusal) {
    return {
      code: 2,
      envelope: { ok: false, reason: err.reason, detail: err.message },
    };
  }
  return {
    code: 1,
    envelope: { ok: false, error: err?.message ?? String(err) },
  };
}

function doneLimitOf(raw) {
  if (raw === undefined) return DEFAULT_DONE_LIMIT;
  if (!DONE_LIMITS.map(String).includes(raw)) {
    throw new UsageRefusal(
      'invalid-done-limit',
      `--done-limit must be one of ${DONE_LIMITS.join(', ')} (see --help)`,
    );
  }
  return Number(raw);
}

const STORY_ID_RE = /^[1-9]\d*$/;

function usageError(message) {
  return new Error(`${message} (see --help)`);
}

/**
 * @param {string[]} argv
 * @returns {{ mode: 'dispatch'|'resume'|'stop'|'status', envName: string|null,
 *   storyId: number|null, json: boolean, dryRun: boolean, help: boolean,
 *   doneLimit: number }}
 */
function parseDispatchArgv(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      env: { type: 'string' },
      resume: { type: 'boolean', default: false },
      stop: { type: 'boolean', default: false },
      status: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      'done-limit': { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
    allowPositionals: true,
    strict: true,
  });
  const base = {
    envName: values.env ?? null,
    json: values.json,
    dryRun: values['dry-run'],
    help: values.help,
  };
  if (values.help) return { ...base, mode: 'status', storyId: null };
  base.doneLimit = doneLimitOf(values['done-limit']);
  const modes = ['resume', 'stop', 'status'].filter((m) => values[m]);
  if (modes.length > 1) {
    throw usageError(`--${modes.join(' and --')} are mutually exclusive`);
  }
  const mode = modes[0] ?? 'dispatch';
  if (mode === 'status') return { ...base, mode, storyId: null };
  if (positionals.length !== 1 || !STORY_ID_RE.test(positionals[0])) {
    throw usageError('exactly one positive integer Story id is required');
  }
  if (mode === 'dispatch' && !base.envName) {
    throw usageError('--env <name> is required to dispatch');
  }
  return { ...base, mode, storyId: Number(positionals[0]) };
}

async function openDependencies(provider, body) {
  const unmet = [];
  for (const id of parseBlockedBy(body ?? '')) {
    const dep = await provider.getTicket(id);
    if (String(dep?.state ?? '').toLowerCase() === 'open') unmet.push(id);
  }
  return unmet;
}

/** Everything `decide` needs about one Story, read live. */
async function gatherVerdictInput({ ctx, mode, storyId, envName }) {
  const { provider, environments } = ctx;
  const story = await provider.getTicket(storyId);
  const isEpic = (story.labels ?? []).includes(TYPE_LABELS.EPIC);
  const children = isEpic
    ? (await provider.getSubTickets(storyId)).map((c) => c.id)
    : [];
  const target = envName ?? environmentOf(story.labels);
  const held = environments.some((e) => e.name === target)
    ? await provider.listTicketsByLabel({
        state: 'open',
        labels: envLabel(target),
      })
    : [];
  return {
    action: mode,
    story,
    envName,
    environments,
    loads: computeLoads(environments, held),
    unmetDependencies: await openDependencies(provider, story.body),
    children,
    operator: ctx.operator,
  };
}

const unlabel = (provider, storyId, label) =>
  provider.updateTicket(storyId, { labels: { remove: [label] } });

/** Mint the environment's `env::` label and apply it to the Story. */
async function claim(provider, storyId, name) {
  const label = envLabel(name);
  await provider.ensureLabels([
    {
      name: label,
      color: ENV_LABEL_COLOR,
      description: `Held by delivery environment "${name}".`,
    },
  ]);
  await provider.updateTicket(storyId, { labels: { add: [label] } });
}

async function launch({ ctx, verdict, storyId }) {
  const { provider, deps, config } = ctx;
  const { environment, launchOptions } = verdict.launch;
  const label = envLabel(environment.name);
  if (verdict.applyLabel) await claim(provider, storyId, environment.name);
  const head = {
    action: verdict.action,
    storyId,
    environment: environment.name,
    launchOptions,
  };
  let record;
  try {
    record = await launcherFor(
      environment,
      deps,
    )({
      storyId,
      environment,
      cwd: ctx.cwd,
      config,
      provider,
    });
  } catch (err) {
    if (releasesLabel(verdict.applyLabel, err)) {
      await unlabel(provider, storyId, label);
    }
    return { ok: false, ...head, ...launchFailureFields(err) };
  }
  return recordLaunch({ ctx, verdict, storyId, record, label, head });
}

/** The launch envelope once the record is written, or the failed write's. */
async function recordLaunch({ ctx, record, head, ...rest }) {
  try {
    ctx.deps.writeRecordImpl(record, { config: ctx.config });
    return { ok: true, ...head, ...launchedFields(record) };
  } catch (err) {
    const why = `The dispatch record could not be written (${err?.message ?? err})`;
    const fields = record.pid
      ? await abandonLocal({ ctx, record, why, ...rest })
      : keptCloudSession(record, why);
    return { ok: false, ...head, reason: 'record-failed', ...fields };
  }
}

/** Without a record nothing can stop the run: stop it and take the claim back. */
async function abandonLocal({ ctx, record, why, verdict, storyId, label }) {
  ctx.deps.stopImpl(record.pid);
  if (verdict.applyLabel) await unlabel(ctx.provider, storyId, label);
  return { detail: `${why}; the launched process was stopped.` };
}

/** A fired session cannot be stopped, so the claim stays with it. */
function keptCloudSession(record, why) {
  return {
    sessionUrl: record.sessionUrl,
    detail: `${why}; the env:: label is kept because the session keeps running. Archive it at ${record.sessionUrl}, then run --stop.`,
  };
}

async function stop({ ctx, verdict, storyId, story }) {
  const { provider, deps, config, operator } = ctx;
  const record = deps.readRecordImpl(storyId, { config });
  if (record?.pid) deps.stopImpl(record.pid);
  if (operator) {
    await deps.releaseLeaseImpl({ provider, ticketId: storyId, operator });
  }
  if (agentStateOf(story.labels) !== AGENT_LABELS.READY) {
    await deps.transitionImpl(provider, storyId, AGENT_LABELS.READY, {
      config,
    });
  }
  await unlabel(provider, storyId, envLabel(verdict.environment));
  await deps.clearStageImpl({ provider, storyId });
  deps.removeRecordImpl(storyId, { config });
  return {
    ok: true,
    action: 'stop',
    storyId,
    environment: verdict.environment,
    pid: record?.pid ?? null,
    ...stoppedFields(record),
  };
}

function dryRunEnvelope({ verdict, storyId }) {
  const envelope = {
    ok: true,
    action: verdict.action,
    storyId,
    environment: verdict.environment,
    dryRun: true,
  };
  if (verdict.action === 'stop') return envelope;
  const { environment, launchOptions } = verdict.launch;
  return {
    ...envelope,
    launchOptions,
    ...dryRunFields(environment, storyId, commandFor),
  };
}

/** The verdict, gated on the Story's launch options before any write. */
const decideLaunch = (ctx, input) =>
  gateLaunch(decide(input), ctx.environments, input.story, ctx.config);

async function decideAndAct(ctx, args) {
  const input = await gatherVerdictInput({ ctx, ...args });
  const verdict = decideLaunch(ctx, input);
  if (!verdict.ok) return { code: 2, envelope: verdict };
  const step = { ctx, verdict, storyId: args.storyId, story: input.story };
  if (args.dryRun) return { code: 0, envelope: dryRunEnvelope(step) };
  const envelope = args.mode === 'stop' ? await stop(step) : await launch(step);
  // A failed cloud fire is the command failing: exit 1.
  return { code: Number(!envelope.ok), envelope };
}

const inProgress = ({ mode, storyId }) => ({
  code: 2,
  envelope: {
    ok: false,
    action: mode,
    reason: 'in-progress',
    detail: `#${storyId} has a dispatch action in progress.`,
  },
});

/** One action per Story at a time, from the verdict read to the record write. */
async function act(ctx, args) {
  if (args.dryRun) return decideAndAct(ctx, args);
  const release = ctx.deps.acquireLockImpl(args.storyId, {
    config: ctx.config,
  });
  if (!release) return inProgress(args);
  try {
    return await decideAndAct(ctx, args);
  } finally {
    release();
  }
}

async function status(ctx, { json, doneLimit }) {
  const board = await ctx.deps.fetchBoardImpl({
    provider: ctx.provider,
    gh: ctx.deps.gh,
    config: ctx.config,
    doneLimit,
  });
  const model = buildStatus({
    environments: ctx.environments,
    ...board,
    operator: ctx.operator,
    doneLimit,
    config: ctx.config,
  });
  return json
    ? { code: 0, envelope: model }
    : { code: 0, text: renderStatus(model) };
}

/**
 * The shared entry: parse, decide, act, and write one envelope to stdout.
 *
 * @param {string[]} argv
 * @param {{
 *   config?: object, provider?: object, gh?: object, cwd?: string,
 *   write?: (s: string) => void,
 *   resolveConfigImpl?: typeof resolveConfig,
 *   createProviderImpl?: typeof createProvider,
 *   launchImpl?: typeof launchLocal, stopImpl?: typeof stopLocal,
 *   launchCloudImpl?: typeof launchCloud, fetchImpl?: typeof fetch,
 *   env?: Record<string, string|undefined>,
 *   fetchBoardImpl?: typeof fetchBoard,
 *   transitionImpl?: typeof transitionTicketState,
 *   releaseLeaseImpl?: typeof releaseLease,
 *   writeRecordImpl?: typeof writeRecord, readRecordImpl?: typeof readRecord,
 *   removeRecordImpl?: typeof removeRecord,
 *   acquireLockImpl?: typeof acquireLaunchLock,
 *   clearStageImpl?: typeof clearDeliveryStage,
 * }} [overrides]
 * @returns {Promise<number>} The exit code.
 */
export async function runDispatch(argv, overrides = {}) {
  const deps = {
    write: (s) => process.stdout.write(s),
    resolveConfigImpl: resolveConfig,
    createProviderImpl: createProvider,
    launchImpl: launchLocal,
    stopImpl: stopLocal,
    launchCloudImpl: (args) =>
      launchCloud(args, { fetchImpl: deps.fetchImpl, env: deps.env }),
    env: process.env,
    fetchBoardImpl: fetchBoard,
    transitionImpl: transitionTicketState,
    releaseLeaseImpl: releaseLease,
    writeRecordImpl: writeRecord,
    readRecordImpl: readRecord,
    removeRecordImpl: removeRecord,
    acquireLockImpl: acquireLaunchLock,
    clearStageImpl: clearDeliveryStage,
    gh: defaultGh,
    cwd: PROJECT_ROOT,
    ...overrides,
  };
  let result;
  try {
    const args = parseDispatchArgv(argv);
    if (args.help) {
      deps.write(DISPATCH_USAGE);
      return 0;
    }
    const config = deps.config ?? deps.resolveConfigImpl({ cwd: deps.cwd });
    const ctx = {
      deps,
      config,
      cwd: deps.cwd,
      provider: deps.provider ?? deps.createProviderImpl(config),
      environments: resolveEnvironments(config, deps.env),
      operator: normalizeOperatorHandle(config?.github?.operatorHandle),
    };
    result =
      args.mode === 'status' ? await status(ctx, args) : await act(ctx, args);
  } catch (err) {
    result = failureResult(err);
  }
  deps.write(result.text ?? `${JSON.stringify(result.envelope, null, 2)}\n`);
  return result.code;
}

/**
 * `runDispatch` with the caller's working directory as the default `cwd`:
 * the `mandrel dispatch` entry, whose package root is not the project.
 *
 * @param {string[]} argv
 * @param {Parameters<typeof runDispatch>[1]} [overrides]
 */
export function runDispatchFromCwd(argv, overrides = {}) {
  return runDispatch(argv, { cwd: process.cwd(), ...overrides });
}

runAsCli(import.meta.url, () => runDispatch(process.argv.slice(2)), {
  source: 'dispatch',
  usage: DISPATCH_USAGE,
  propagateExitCode: true,
});
