/**
 * lib/orchestration/ticketing/transition.js — Single-ticket state mutators:
 * state-label transitions and tasklist checkbox toggling.
 *
 * A leaf module: the upward cascade lives in `bulk.js` and `state.js` injects
 * it via {@link registerCascadeRunner}, so both depend downward on this file
 * without a cycle.
 */

import { Logger } from '../../Logger.js';
import { AGENT_LABELS, TYPE_LABELS } from '../../label-constants.js';
import { dispatchBlockedAlert } from '../../notifications/blocked-alert.js';
import { dispatchBlockedCommand } from '../../notifications/blocked-command.js';
import {
  emitInvalidTransitionFriction,
  emitRuntimeFriction,
  RUNTIME_FRICTION_CATEGORIES,
} from '../../observability/runtime-friction.js';
import { ColumnSync } from '../column-sync.js';
import { ALL_STATES, STATE_LABELS } from './reads.js';

/**
 * Injected upward-cascade runner; a no-op until `state.js` registers the real
 * one at module load, so this module is safe to use in isolation.
 *
 * @type {(provider: object, ticketId: number, opts: object) => Promise<void>}
 */
let _runUpwardCascade = async () => {};

/**
 * @param {(provider: object, ticketId: number, opts: object) => Promise<void>} runner
 */
export function registerCascadeRunner(runner) {
  if (typeof runner === 'function') {
    _runUpwardCascade = runner;
  }
}

/**
 * Injected default notifier for the blocked-Story alert; `null` until
 * `state.js` registers the real one, so this module stays network-free alone.
 *
 * @type {Function|null}
 */
let _defaultNotify = null;

export function registerDefaultNotifier(notifier) {
  _defaultNotify = typeof notifier === 'function' ? notifier : null;
}

/**
 * One `ColumnSync` per provider for the process lifetime, so its cached
 * project metadata is fetched once per run rather than once per label flip.
 */
const _columnSyncRegistry = new WeakMap();

export function _resetColumnSyncCache(provider) {
  _columnSyncRegistry.delete(provider);
}

function validateTransitionInputs(newState) {
  if (!ALL_STATES.includes(newState)) {
    throw new Error(`Invalid state: ${newState}`);
  }
  return newState;
}

/** The observer also reads a `review-spec` origin; a lifecycle state wins. */
const OBSERVED_STATES = Object.values(AGENT_LABELS);

/**
 * Resolve the pre-transition snapshot, honoring `opts.ticketSnapshot`; the
 * provider's label merge reuses it instead of its own read. Returns `null`
 * on transient failure.
 *
 * @param {{ ticketSnapshot?: object|null }} opts
 */
async function loadTicketSnapshot(provider, opts, ticketId) {
  if (opts.ticketSnapshot) return opts.ticketSnapshot;
  if (typeof provider.getTicket !== 'function') return null;
  try {
    return await provider.getTicket(ticketId);
  } catch (err) {
    Logger.debug(
      `[Ticketing] fromState lookup failed for #${ticketId}: ${err.message ?? err}`,
    );
    return null;
  }
}

const BOARD_SYNC_REMEDIES = Object.freeze({
  'insufficient-scope': 'gh auth refresh -h github.com -s project',
  'not-on-project': 'node .agents/scripts/board-backfill.js',
});

const SILENT_BOARD_SKIPS = new Set(['no-project', 'graphql-blocked']);

/** Warns on every flip, never latched: agents read the flip's own output. */
function reportBoardSync(ticketId, newState, boardSync) {
  if (boardSync.status === 'synced') return;
  if (SILENT_BOARD_SKIPS.has(boardSync.reason)) return;
  Logger.warn(boardSyncMessage(ticketId, newState, boardSync));
}

function boardSyncMessage(ticketId, newState, { status, reason, detail }) {
  const why = detail ? `${reason}: ${detail}` : reason;
  const remedy = BOARD_SYNC_REMEDIES[reason];
  const fix = remedy ? ` — fix: \`${remedy}\`` : '';
  return `[Ticketing] board Status not synced for #${ticketId} → ${newState} (${status}, ${why})${fix}`;
}

/** First instance per provider wins, so a later `config` is ignored. */
function columnSyncFor(provider, _makeColumnSync, config) {
  if (_makeColumnSync) return _makeColumnSync({ provider, logger: Logger });
  if (!_columnSyncRegistry.has(provider)) {
    _columnSyncRegistry.set(
      provider,
      new ColumnSync({ provider, logger: Logger, config }),
    );
  }
  return _columnSyncRegistry.get(provider);
}

/**
 * Mirror the new state onto the Projects v2 Status column. Best-effort: a
 * board failure never blocks the label transition; the outcome is returned.
 * An injected `_makeColumnSync` bypasses the registry.
 *
 * @param {(opts: object) => { sync: (id: number, labels: string[]) => Promise<object> }} [_makeColumnSync]
 * @returns {Promise<{ status: string, reason?: string, column?: string, detail?: string }>}
 */
async function syncProjectStatusColumn(
  provider,
  ticketId,
  newState,
  _makeColumnSync,
  config,
) {
  try {
    const sync = columnSyncFor(provider, _makeColumnSync, config);
    return await sync.sync(ticketId, [newState]);
  } catch (err) {
    return {
      status: 'failed',
      reason: 'error',
      detail: String(err?.message ?? err),
    };
  }
}

/**
 * A Story entering `agent::blocked` always alerts, through `opts.notify` or
 * the registered default, and runs the configured blocked command when it
 * was not already blocked. No other transition notifies.
 */
async function notifyTransition(provider, ticketId, ctx) {
  const { opts, ticketSnapshot, fromState, newState } = ctx;
  const blockedStory =
    newState === STATE_LABELS.BLOCKED &&
    ticketSnapshot?.labels?.includes(TYPE_LABELS.STORY);
  if (!blockedStory) return;
  if (fromState !== STATE_LABELS.BLOCKED) {
    await dispatchBlockedCommand({ ticketId, opts });
  }
  const notify =
    typeof opts.notify === 'function' ? opts.notify : _defaultNotify;
  if (notify) {
    await dispatchBlockedAlert({
      notify,
      ticketId,
      ticketSnapshot,
      opts,
      provider,
    });
  }
}

/**
 * Emit a `story-blocked` friction signal on entering `agent::blocked` (the
 * single HITL pause point, so this one hook catches every block). The
 * terminal-envelope hook skips `blocked` to avoid double counting.
 *
 * Awaited, not fire-and-forget: CLI entry points `process.exit` as soon as
 * `main` resolves, which would drop a pending append. The emitter never throws.
 *
 * @param {{ config?: object }} opts
 */
async function emitBlockedFriction(ticketId, newState, opts) {
  if (newState !== STATE_LABELS.BLOCKED) return;
  await emitRuntimeFriction({
    storyId: ticketId,
    category: RUNTIME_FRICTION_CATEGORIES.STORY_BLOCKED,
    tool: 'transitionTicketState',
    details: { toState: newState },
    config: opts?.config,
  });
}

/**
 * Set a ticket's `agent::*` state label, removing the others; `done` also
 * closes the issue.
 *
 * @param {import('../../ITicketingProvider.js').ITicketingProvider} provider
 * @param {number} ticketId
 * @param {string} newState - Must be one of STATE_LABELS.
 * @param {{ notify?: Function, cascade?: boolean, ticketSnapshot?: object, block?: { reason?: string, phase?: string, resume?: string, prUrl?: string }, _makeColumnSync?: Function, _runBlockedCommand?: Function }} [opts]
 *   A Story entering `agent::blocked` always alerts, through `notify` or the
 *   registered default, described by `block`, and runs
 *   `github.notifications.blockedCommand` (`_runBlockedCommand` is its test
 *   seam). No other transition notifies.
 *   `cascade: false` suppresses the upward parent cascade.
 *   `ticketSnapshot` is a pre-fetched ticket that saves the `fromState` read
 *   and the provider's label-merge read. `_makeColumnSync` is a test seam.
 * @returns {Promise<{ boardSync: { status: string, reason?: string, column?: string, detail?: string } }>}
 */
export async function transitionTicketState(
  provider,
  ticketId,
  newState,
  opts = {},
) {
  validateTransitionInputs(newState);

  const toRemove = ALL_STATES.filter((state) => state !== newState);

  const ticketSnapshot = await loadTicketSnapshot(provider, opts, ticketId);
  const priorLabels = ticketSnapshot?.labels ?? [];
  const fromState = priorLabels.find((l) => ALL_STATES.includes(l)) ?? null;
  const observedFrom =
    fromState ?? priorLabels.find((l) => OBSERVED_STATES.includes(l)) ?? null;

  const isDone = newState === STATE_LABELS.DONE;

  await provider.updateTicket(ticketId, {
    labels: {
      add: [newState],
      remove: toRemove,
    },
    state: isDone ? 'closed' : 'open',
    state_reason: isDone ? 'completed' : null,
    // Provider-internal: lets the label merge skip its own getTicket.
    _ticketSnapshot: ticketSnapshot,
  });

  await emitInvalidTransitionFriction(ticketId, observedFrom, newState, opts);
  await emitBlockedFriction(ticketId, newState, opts);

  const boardSync = await syncProjectStatusColumn(
    provider,
    ticketId,
    newState,
    opts._makeColumnSync,
    opts.config,
  );
  reportBoardSync(ticketId, newState, boardSync);

  // Every transition re-derives parent state from children (not just `done`),
  // keeping the board accurate when work starts or a child blocks.
  if (opts.cascade !== false) {
    await _runUpwardCascade(provider, ticketId, {
      notify: opts.notify,
    });
  }

  await notifyTransition(provider, ticketId, {
    opts,
    ticketSnapshot,
    fromState,
    newState,
  });
  return { boardSync };
}

/**
 * Toggle `- [ ] #N` ↔ `- [x] #N` in the parent's body.
 *
 * @param {import('../../ITicketingProvider.js').ITicketingProvider} provider
 * @param {{ checked: boolean }} opts
 */
export async function toggleTasklistCheckbox(
  provider,
  ticketId,
  subIssueId,
  { checked },
) {
  const ticket = await provider.getTicket(ticketId);
  const body = ticket.body || '';

  if (!body.includes(`#${subIssueId}`)) {
    return;
  }

  const [from, to] = checked ? ['\\s*', 'x'] : ['[xX]', ' '];
  const box = new RegExp(`-\\s*\\[${from}\\]\\s+#${subIssueId}\\b`, 'g');
  const newBody = body.replace(box, `- [${to}] #${subIssueId}`);

  if (newBody !== body) {
    await provider.updateTicket(ticketId, {
      body: newBody,
    });
  }
}
