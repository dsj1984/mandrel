// lib/cli/ui/sources.js
/**
 * What the `mandrel ui` server reads and runs: the dispatch status read
 * model joined with each in-flight Story's published delivery stage (its
 * comments re-read only when the issue's `updatedAt` moves), the dispatch
 * action itself (run in process through `runDispatch`, one at a time per
 * Story), and connection presence with the accounts in use. Nothing here
 * returns or logs a credential value.
 *
 * @module cli/ui/sources
 */

import path from 'node:path';

import { runDispatch } from '../../../.agents/scripts/dispatch.js';
import { resolveConfig } from '../../../.agents/scripts/lib/config-resolver.js';
import { resolveEnvironments } from '../../../.agents/scripts/lib/dispatch/environments.js';
import {
  launchChoices,
  launchLabelChange,
  modelChoices,
  resolveLaunchOptions,
} from '../../../.agents/scripts/lib/dispatch/launch-options.js';
import { processState } from '../../../.agents/scripts/lib/dispatch/liveness.js';
import { readRecord } from '../../../.agents/scripts/lib/dispatch/record.js';
import { DEFAULT_DONE_LIMIT } from '../../../.agents/scripts/lib/dispatch/status.js';
import { TYPE_LABELS } from '../../../.agents/scripts/lib/label-constants.js';
import { createProvider } from '../../../.agents/scripts/lib/provider-factory.js';
import { readJsonSafe } from '../doctor-checks/read-json.js';
import { spawn } from '../doctor-checks/spawn.js';
import { runGithubToken } from '../doctor-checks/toolchain.js';
import { createAccountProbe } from './accounts.js';
import { commentFacts, readComments, readStoryDetail } from './story-detail.js';

/**
 * A state read that failed, with a code safe to send to the page (`code`)
 * and the cause for the operator's terminal only (`detail`).
 */
class StateError extends Error {
  constructor(code, detail = code) {
    super(detail);
    this.code = code;
    this.detail = detail;
  }
}

/** The error for a `dispatch --status` run that exited non-zero. */
function statusFailure(code, envelope) {
  return new StateError(
    'state-unavailable',
    envelope?.error ?? `dispatch --status exited ${code}`,
  );
}

/** Columns whose Stories are in flight and may carry a published stage. */
const IN_FLIGHT = new Set(['delivering', 'blocked']);

const ACTION_FLAGS = {
  dispatch: [],
  resume: ['--resume'],
  stop: ['--stop'],
};

const statusArgv = (doneLimit) => [
  '--status',
  '--json',
  '--done-limit',
  String(doneLimit),
];

/** Where an environment is defined: the local overlay, the committed file, or the implicit default. */
function definedIn(name, config, localOverlay) {
  if (localOverlay?.delivery?.environments?.[name]) {
    return '.agentrc.local.json';
  }
  return config?.delivery?.environments?.[name] ? '.agentrc.json' : 'default';
}

/** Why an environment cannot launch, or `null` when it can. */
function offlineReason(e, github, claude) {
  if (!github.ok) return 'no GitHub token';
  if (e.offlineReason) return 'cloud token not set';
  if (e.command?.[0] === 'claude' && !claude.ok) return 'claude CLI not found';
  return null;
}

/** Whether a ticket can carry launch-option labels: an open, non-Epic issue. */
const isOpenStory = (ticket) =>
  String(ticket?.state ?? '').toLowerCase() === 'open' &&
  !(ticket.labels ?? []).includes(TYPE_LABELS.EPIC);

/** One label write that sets the overrides, minting any label it adds. */
async function writeLaunchLabels(provider, ticket, choice) {
  const { add, remove } = launchLabelChange(ticket.labels, choice);
  if (add.length > 0) await provider.ensureLabels(add);
  await provider.updateTicket(ticket.id, {
    labels: { add: add.map((l) => l.name), remove },
  });
}

/**
 * @param {{
 *   cwd?: string,
 *   env?: Record<string, string|undefined>,
 *   runner?: typeof spawn,
 *   dispatch?: typeof runDispatch,
 *   resolveConfigImpl?: typeof resolveConfig,
 *   createProviderImpl?: typeof createProvider,
 *   readJson?: (file: string) => object|null,
 *   readRecordImpl?: typeof readRecord,
 *   kill?: (pid: number, signal: 0) => void,
 *   now?: () => number,
 * }} [deps]
 */
export function createSources({
  cwd = process.cwd(),
  env = process.env,
  runner = spawn,
  dispatch = runDispatch,
  resolveConfigImpl = resolveConfig,
  createProviderImpl = createProvider,
  readJson = readJsonSafe,
  readRecordImpl = readRecord,
  kill = process.kill.bind(process),
  now = Date.now,
} = {}) {
  const config = () => resolveConfigImpl({ cwd });
  const accounts = createAccountProbe({ env, runner, now });
  const liveness = (record) => processState(record, { kill });
  /** storyId → `{ updatedAt, comments }`; a Story without `updatedAt` is never memoised. */
  const commentsMemo = new Map();
  /** storyId → the tail of its queued actions. */
  const actions = new Map();

  // shortcut: a failed comments read is memoised as no comments until the
  // issue next changes; distinguish failure in readComments if that matters.
  function commentsOf(provider, story) {
    const hit = commentsMemo.get(story.id);
    if (story.updatedAt && hit?.updatedAt === story.updatedAt) {
      return hit.comments;
    }
    const comments = readComments(provider, story.id);
    if (story.updatedAt) {
      commentsMemo.set(story.id, { updatedAt: story.updatedAt, comments });
    }
    return comments;
  }

  async function inFlight(story, provider, resolved) {
    const record = readRecordImpl(story.id, { config: resolved });
    return {
      ...story,
      ...commentFacts(await commentsOf(provider, story)),
      dispatched: Boolean(record),
      process: liveness(record),
    };
  }

  async function invoke(argv, provider, resolved) {
    let out = '';
    const code = await dispatch(argv, {
      config: resolved,
      provider,
      cwd,
      write: (s) => {
        out += s;
      },
    });
    return { code, envelope: JSON.parse(out) };
  }

  /**
   * Why this directory cannot back a board, or `null` when it can: the
   * board reads one GitHub repository, named by `github.owner`/`repo`.
   *
   * @returns {{ code: string, detail: string }|null}
   */
  function projectProblem() {
    let resolved;
    try {
      resolved = config();
    } catch (err) {
      return { code: 'config-invalid', detail: err.message };
    }
    const { owner, repo } = resolved?.github ?? {};
    if (owner && repo) return null;
    return {
      code: 'no-github-repo',
      detail: `no GitHub repository configured in ${cwd}: run mandrel ui from a project root whose .agentrc.json sets github.owner and github.repo`,
    };
  }

  function assertProject() {
    const problem = projectProblem();
    if (problem) throw new StateError(problem.code, problem.detail);
  }

  /** @param {number} [doneLimit] One of `dispatch --done-limit`'s values. */
  async function readState(doneLimit = DEFAULT_DONE_LIMIT) {
    assertProject();
    const resolved = config();
    const provider = createProviderImpl(resolved);
    const { code, envelope } = await invoke(
      statusArgv(doneLimit),
      provider,
      resolved,
    );
    if (code !== 0) throw statusFailure(code, envelope);
    const shown = new Set(envelope.stories.map((s) => s.id));
    for (const id of commentsMemo.keys()) {
      if (!shown.has(id)) commentsMemo.delete(id);
    }
    const stories = await Promise.all(
      envelope.stories.map((story) =>
        IN_FLIGHT.has(story.column)
          ? inFlight(story, provider, resolved)
          : story,
      ),
    );
    const { owner, repo } = resolved.github;
    return { ...envelope, repository: `${owner}/${repo}`, stories };
  }

  /** The row's model and effort in its environment (`null` before one). */
  function launchOptionsOf(row, resolved) {
    const environment = resolveEnvironments(resolved, env).find(
      (e) => e.name === row.environment,
    );
    return resolveLaunchOptions(
      environment ?? null,
      row.labels,
      modelChoices(resolved),
    );
  }

  /** The detail for a Story on `state`'s board, or `null` when it is not there. */
  async function readStory(storyId, state) {
    const row = state.stories.find((s) => s.id === storyId);
    if (!row) return null;
    const resolved = config();
    const record = readRecordImpl(storyId, { config: resolved });
    return readStoryDetail({
      row,
      record,
      liveness: liveness(record),
      comments: await commentsOf(createProviderImpl(resolved), row),
      config: resolved,
      repository: state.repository,
      launchOptions: launchOptionsOf(row, resolved),
    });
  }

  /**
   * Set a Story's model and effort overrides (`null` clears one); a closed
   * ticket or an Epic is refused.
   */
  async function setLaunchOptions({ storyId, ...choice }) {
    const provider = createProviderImpl(config());
    const ticket = await provider.getTicket(storyId);
    if (!isOpenStory(ticket)) return { ok: false, reason: 'not-a-story' };
    await writeLaunchLabels(provider, ticket, choice);
    return { ok: true, storyId, ...choice };
  }

  async function runActionNow({ action, storyId, environment }) {
    const resolved = config();
    const argv = [...ACTION_FLAGS[action], '--env', environment, `${storyId}`];
    return invoke(argv, createProviderImpl(resolved), resolved);
  }

  /** Each Story's actions run in arrival order, never two at once. */
  function runAction(request) {
    const { storyId } = request;
    const result = (actions.get(storyId) ?? Promise.resolve()).then(() =>
      runActionNow(request),
    );
    const tail = result.catch(() => {});
    actions.set(storyId, tail);
    tail.then(() => {
      if (actions.get(storyId) === tail) actions.delete(storyId);
    });
    return result;
  }

  async function githubPresence() {
    if (env.GITHUB_TOKEN || env.GH_TOKEN) {
      return { ok: true, source: 'environment' };
    }
    const result = await runGithubToken({ env, runner });
    return result.ok ? { ok: true, source: 'gh' } : { ok: false, source: null };
  }

  async function readConnections() {
    const resolved = config();
    const [presence, probe, account] = await Promise.all([
      githubPresence(),
      runner('claude', ['--version'], {
        shell: process.platform === 'win32',
        timeout: 10_000,
      }),
      accounts(),
    ]);
    const github = { ...presence, ...account.github };
    const claude = { ok: !probe.error && probe.status === 0 };
    const overlay = readJson(path.join(cwd, '.agentrc.local.json'));
    const environments = resolveEnvironments(resolved, env).map((e) => {
      const reason = offlineReason(e, github, claude);
      return {
        name: e.name,
        target: e.target,
        online: reason === null,
        reason,
        definedIn: definedIn(e.name, resolved, overlay),
        routine: e.routine ?? null,
      };
    });
    return {
      github,
      claude: { ...claude, account: account.claude },
      environments,
    };
  }

  return {
    projectProblem,
    readState,
    readStory,
    runAction,
    readConnections,
    setLaunchOptions,
    environmentNames: () => resolveEnvironments(config()).map((e) => e.name),
    launchChoices: () => launchChoices(config()),
  };
}

/** The board's sources, or `null` after saying why this project cannot back one. */
export function projectSources(sources = createSources(), errOut, exit) {
  const problem = sources.projectProblem();
  if (!problem) return sources;
  errOut(`mandrel ui: ${problem.detail}\n`);
  exit(1);
  return null;
}
