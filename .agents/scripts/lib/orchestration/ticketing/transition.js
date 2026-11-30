/**
 * lib/orchestration/ticketing/transition.js — Single-ticket state mutators:
 * state-label transitions, tasklist checkbox toggling, structured comments.
 *
 * A leaf module: the upward cascade lives in `bulk.js` and `state.js` injects
 * it via {@link registerCascadeRunner}, so both depend downward on this file
 * without a cycle.
 */

import { extractEpicIdFromBody } from '../../dependency-parser.js';
import { Logger } from '../../Logger.js';
import { AGENT_LABELS } from '../../label-constants.js';
import { dispatchBlockedAlert } from '../../notifications/blocked-alert.js';
import {
  eventSeverity,
  renderTransitionMessage,
} from '../../notifications/notifier.js';
import {
  emitBlockRecoveredFriction,
  emitInvalidTransitionFriction,
  emitRuntimeFriction,
  RUNTIME_FRICTION_CATEGORIES,
} from '../../observability/runtime-friction.js';
import { ColumnSync } from '../column-sync.js';
import {
  ALL_STATES,
  assertValidStructuredCommentType,
  invalidateRawCommentsCache,
  STATE_LABELS,
} from './reads.js';

/**
 * Injected upward-cascade runner; a no-op until `state.js` registers the real
 * one at module load, so this module is safe to use in isolation.
 *
 * @type {(provider: object, ticketId: number, opts: object) => Promise<void>}
 */
let _runUpwardCascade = async () => {};

/**
 * Called once by `state.js` at module-evaluation time.
 *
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

/** @param {Function|null} notifier */
export function registerDefaultNotifier(notifier) {
  _defaultNotify = typeof notifier === 'function' ? notifier : null;
}

/**
 * One `ColumnSync` per provider for the process lifetime, so its cached
 * project metadata is fetched once per run rather than once per label flip.
 */
const _columnSyncRegistry = new WeakMap();

/**
 * @param {object} provider
 */
export function _resetColumnSyncCache(provider) {
  _columnSyncRegistry.delete(provider);
}

/**
 * @param {string} newState - Target `agent::*` label.
 * @returns {string} The validated newState, returned for fluent reuse.
 * @throws {Error} when `newState` is not a recognised state label.
 */
function validateTransitionInputs(newState) {
  if (!ALL_STATES.includes(newState)) {
    throw new Error(`Invalid state: ${newState}`);
  }
  return newState;
}

/**
 * Active states a blocked Story can recover into; `done`/`closing` are real
 * terminal outcomes, not recoveries.
 */
const BLOCK_RECOVERY_TARGETS = [STATE_LABELS.EXECUTING, STATE_LABELS.READY];

/** The observer also reads a `review-spec` origin; a lifecycle state wins. */
const OBSERVED_STATES = Object.values(AGENT_LABELS);

/**
 * Resolve the pre-transition snapshot, honoring `opts.ticketSnapshot`; the
 * provider's label merge reuses it instead of its own read. Returns `null`
 * on transient failure.
 *
 * @param {object} provider
 * @param {{ ticketSnapshot?: object|null }} opts
 * @param {number} ticketId
 * @returns {Promise<object|null>}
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
 * @param {object} provider
 * @param {number} ticketId
 * @param {string} newState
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
 * Fire-and-forget state-transition notification, posted to the Epic when one
 * is referenced (else the ticket itself); failures are logged, not thrown.
 *
 * @param {{
 *   notify: Function,
 *   ticketId: number,
 *   ticketSnapshot: object|null,
 *   fromState: string|null,
 *   newState: string,
 * }} args
 */
function dispatchTransitionNotification(args) {
  const { notify, ticketId, ticketSnapshot, fromState, newState } = args;
  const ticketType = ticketTypeOf(ticketSnapshot);
  const epicId = extractEpicIdFromBody(ticketSnapshot?.body) ?? null;
  const event = {
    kind: 'state-transition',
    ticket: {
      id: ticketId,
      title: ticketSnapshot?.title,
      type: ticketType,
    },
    fromState,
    toState: newState,
  };
  const severity = eventSeverity(event);
  // The channel is event-allowlist gated, so the low-severity noise filter
  // lives at the emit point.
  if (severity === 'low') return;
  const message = renderTransitionMessage(event);
  const targetId = epicId ?? ticketId;
  const level =
    ticketType === 'epic' || ticketType === 'wave' || ticketType === 'story'
      ? ticketType
      : 'task';
  Promise.resolve(
    notify(targetId, {
      severity,
      message,
      event: 'state-transition',
      level,
      epicId: epicId ?? undefined,
    }),
  ).catch((err) => {
    Logger.warn(
      `[Ticketing] notify dispatch failed for #${targetId}: ${err?.message ?? err}`,
    );
  });
}

function ticketTypeOf(ticketSnapshot) {
  const typeLabel =
    ticketSnapshot?.labels?.find((l) => l.startsWith('type::')) ?? '';
  return typeLabel.replace(/^type::/, '') || 'ticket';
}

/**
 * A Story entering `agent::blocked` always alerts, through `opts.notify` or
 * the registered default; every other transition notifies only when the
 * caller passed `opts.notify`.
 */
async function notifyTransition(provider, ticketId, ctx) {
  const { opts, ticketSnapshot, fromState, newState } = ctx;
  const notify = typeof opts.notify === 'function' ? opts.notify : null;
  const blockedStory =
    newState === STATE_LABELS.BLOCKED &&
    ticketTypeOf(ticketSnapshot) === 'story';
  const alertNotify = notify ?? _defaultNotify;
  if (blockedStory && alertNotify) {
    await dispatchBlockedAlert({
      notify: alertNotify,
      ticketId,
      ticketSnapshot,
      opts,
      provider,
    });
    return;
  }
  if (notify) {
    dispatchTransitionNotification({
      notify,
      ticketId,
      ticketSnapshot,
      fromState,
      newState,
    });
  }
}

/**
 * Emit a `story-blocked` friction signal on entering `agent::blocked` (the
 * single HITL pause point, so this one hook catches every block), or a
 * recovery marker on `blocked → active` so the retro can net out transient
 * blocks. The terminal-envelope hook skips `blocked` to avoid double counting.
 *
 * Awaited, not fire-and-forget: CLI entry points `process.exit` as soon as
 * `main` resolves, which would drop a pending append. The emitters never throw.
 *
 * @param {number} ticketId
 * @param {string|null} fromState  Prior state label, or null.
 * @param {string} newState
 * @param {{ config?: object }} opts
 * @returns {Promise<void>}
 */
async function emitBlockedFriction(ticketId, fromState, newState, opts) {
  if (newState === STATE_LABELS.BLOCKED) {
    await emitRuntimeFriction({
      storyId: ticketId,
      category: RUNTIME_FRICTION_CATEGORIES.STORY_BLOCKED,
      tool: 'transitionTicketState',
      details: { toState: newState },
      config: opts?.config,
    });
    return;
  }
  if (
    fromState === STATE_LABELS.BLOCKED &&
    BLOCK_RECOVERY_TARGETS.includes(newState)
  ) {
    await emitBlockRecoveredFriction({
      storyId: ticketId,
      fromState,
      toState: newState,
      config: opts?.config,
    });
  }
}

/**
 * Set a ticket's `agent::*` state label, removing the others; `done` also
 * closes the issue.
 *
 * @param {import('../../ITicketingProvider.js').ITicketingProvider} provider
 * @param {number} ticketId
 * @param {string} newState - Must be one of STATE_LABELS.
 * @param {{ notify?: Function, cascade?: boolean, ticketSnapshot?: object, block?: { reason?: string, phase?: string, resume?: string, prUrl?: string }, _makeColumnSync?: Function }} [opts]
 *   `notify` fires a state-transition notification after success; a Story
 *   entering `agent::blocked` always alerts, through `notify` or the
 *   registered default, described by `block`.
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
  await emitBlockedFriction(ticketId, fromState, newState, opts);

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
 * @param {number} ticketId - ID of parent ticket
 * @param {number} subIssueId - ID of child ticket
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

  const targetBox = checked ? '- [x]' : '- [ ]';

  let newBody = body;

  if (checked) {
    const re = new RegExp(`-\\s*\\[\\s*\\]\\s+#${subIssueId}\\b`, 'g');
    newBody = newBody.replace(re, `${targetBox} #${subIssueId}`);
  } else {
    const re = new RegExp(`-\\s*\\[[xX]\\]\\s+#${subIssueId}\\b`, 'g');
    newBody = newBody.replace(re, `${targetBox} #${subIssueId}`);
  }

  if (newBody !== body) {
    await provider.updateTicket(ticketId, {
      body: newBody,
    });
  }
}

/**
 * Post a structured comment and evict the raw-comments cache so the next
 * read sees it.
 *
 * @param {import('../../ITicketingProvider.js').ITicketingProvider} provider
 * @param {number} ticketId
 * @param {'progress'|'friction'|'notification'} type
 * @param {string} payload
 * @returns {Promise<unknown>} The provider's `postComment` result (may be
 *   `undefined`; treat any id as best-effort).
 */
export async function postStructuredComment(provider, ticketId, type, payload) {
  assertValidStructuredCommentType(type);
  const posted = await provider.postComment(ticketId, {
    type,
    body: payload,
  });
  invalidateRawCommentsCache(provider, ticketId);
  return posted;
}
