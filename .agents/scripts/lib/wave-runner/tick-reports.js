/**
 * The advisory reports a stories-wave-tick beat attaches to its envelope:
 * footprint reservation, footprint guard, cross-run overlap and the
 * blocked / foreign-lease reasons.
 */

import { OVERLAP_SOURCES } from './footprint.js';
import { WITHHOLD_SCOPES } from './ready-set.js';

/** Machine-readable reason a reservation withheld a Story. */
const RESERVATION_REASONS = Object.freeze({
  EARLIER_BEAT: 'in-flight-earlier-beat',
  FOREIGN_LEASE: 'foreign-lease',
});

/**
 * Report the cross-beat footprint reservation. It needs the in-flight
 * Stories' records, which only probe mode has; flag mode reports
 * `available: false` explicitly, since an absent guard reads like one that
 * found nothing. Foreign-lease holders get their own reason because no beat
 * of this run clears them.
 *
 * @param {object[]|null|undefined} inFlightRecords
 * @param {Array<{id: number, blockedBy: number, source?: string, paths?: string[]}>} withheld
 * @param {Iterable<number>} [foreignHeldIds] Ids held by a foreign lease.
 * @returns {{ available: boolean, withheld: Array<{id: number, blockedBy: number, reason: string, source: string, paths: string[], attribution: object[]}>, note: string|null }}
 */
export function buildReservationReport(
  inFlightRecords,
  withheld,
  foreignHeldIds = [],
) {
  if (!Array.isArray(inFlightRecords)) {
    return {
      available: false,
      withheld: [],
      note:
        'In-flight footprint reservation is UNAVAILABLE this beat: flag mode ' +
        'supplies a dependency graph and an --in-flight count, never the ' +
        'in-flight Stories themselves, so there are no footprints to reserve ' +
        'against. Selection is unchanged (same-beat de-confliction only). ' +
        'Use --probe-live to reserve in-flight footprints.',
    };
  }
  if (withheld.length === 0) {
    return { available: true, withheld: [], note: null };
  }
  const foreign = new Set(foreignHeldIds);
  const classified = withheld.map((w) => ({
    id: w.id,
    blockedBy: w.blockedBy,
    reason: foreign.has(w.blockedBy)
      ? RESERVATION_REASONS.FOREIGN_LEASE
      : RESERVATION_REASONS.EARLIER_BEAT,
    source: w.source ?? OVERLAP_SOURCES.DECLARED,
    paths: w.paths ?? [],
  }));
  return {
    available: true,
    withheld: classified,
    note: reservationNote(classified),
  };
}

/**
 * Report the beat-local half of the footprint guard and its mode. `withheld`
 * and `advisory` are disjoint: under `enforce` every detection withheld,
 * under `advisory` none did.
 *
 * @param {Array<object>} footprintWithholds The kernel's complete ledger.
 * @param {'enforce'|'advisory'} mode
 * @returns {{ mode: string, withheld: object[], advisory: object[], note: string|null }}
 */
export function buildFootprintGuardReport(footprintWithholds, mode) {
  const ledger = Array.isArray(footprintWithholds) ? footprintWithholds : [];
  const project = ({ id, blockedBy, scope, source, paths }) => ({
    id,
    blockedBy,
    scope,
    source,
    paths,
  });
  const beat = ledger
    .filter((w) => w.scope === WITHHOLD_SCOPES.BEAT && w.enforced)
    .map(project);
  const advisory = ledger.filter((w) => !w.enforced).map(project);
  return {
    mode,
    withheld: beat,
    advisory,
    note: footprintGuardNote(beat, advisory, mode),
  };
}

/**
 * @param {object[]} beat
 * @param {object[]} advisory
 * @param {string} mode
 * @returns {string|null}
 */
function footprintGuardNote(beat, advisory, mode) {
  const detail = (entries) =>
    entries
      .map(
        (w) =>
          `#${w.id} ← #${w.blockedBy} on ${w.paths.join(', ')} (${w.source})`,
      )
      .join('; ');
  if (beat.length > 0) {
    return (
      `${beat.length} Story(ies) withheld from THIS beat because their file ` +
      `footprint overlaps a peer already admitted on it — ${detail(beat)}. ` +
      `Each is still eligible and re-admits on a later beat once its peer ` +
      `lands. Both Stories declared every colliding path in changes[] (or ` +
      `one declared a glob): since Story #5313 the guard reads declarations ` +
      `only, never the Story text.`
    );
  }
  if (advisory.length > 0) {
    return (
      `footprintGuard is '${mode}': ${advisory.length} footprint collision(s) ` +
      `were detected and NOT enforced — ${detail(advisory)}. Dispatch followed ` +
      `the declared depends_on edges alone. Set ` +
      `delivery.deliverRunner.footprintGuard: 'enforce' to serialize these.`
    );
  }
  return null;
}

/**
 * One sentence per reason class present; they clear by different events.
 *
 * @param {Array<{id: number, blockedBy: number, reason: string}>} withheld
 * @returns {string}
 */
function reservationNote(withheld) {
  const detail = (entries) =>
    entries.map((w) => `#${w.id} ← #${w.blockedBy}`).join('; ');
  const byBeat = withheld.filter(
    (w) => w.reason === RESERVATION_REASONS.EARLIER_BEAT,
  );
  const byLease = withheld.filter(
    (w) => w.reason === RESERVATION_REASONS.FOREIGN_LEASE,
  );
  const parts = [];
  if (byBeat.length > 0) {
    parts.push(
      `${byBeat.length} Story(ies) withheld because their file footprint ` +
        `overlaps a Story still in flight from an earlier beat — ${detail(byBeat)}. ` +
        `Each re-admits automatically on a later beat, once the Story ` +
        `reserving its files leaves the in-flight set.`,
    );
  }
  if (byLease.length > 0) {
    parts.push(
      `${byLease.length} Story(ies) withheld because their file footprint ` +
        `overlaps a Story another operator's lease holds — ${detail(byLease)}. ` +
        `No beat of THIS run clears that: the peer is the holder's work, and ` +
        `each re-admits once their lease clears (see foreignHeldReason).`,
    );
  }
  return `${parts.join(' ')} Neither is a wedge and neither is a failure.`;
}

/**
 * Exactly one advisory shape passes through; a failed read never becomes [].
 *
 * @param {object} probed
 * @returns {object}
 */
export function crossRunFields(probed) {
  if (Array.isArray(probed.crossRunOverlaps)) {
    return { crossRunOverlaps: probed.crossRunOverlaps };
  }
  if (probed.crossRunOverlapProbe === 'unavailable') {
    return {
      crossRunOverlapProbe: 'unavailable',
      crossRunOverlapProbeReason: probed.crossRunOverlapProbeReason ?? null,
    };
  }
  return {};
}

/**
 * @param {object[]} [overlaps]
 * @returns {string[]}
 */
export function crossRunWarnings(overlaps = []) {
  return overlaps.map(({ id, otherId, holder, paths }) => {
    const who = holder ? `held by @${holder}` : 'holder unknown';
    return (
      `stories-wave-tick: #${id} overlaps #${otherId} (in flight in another session, ${who}) ` +
      `on ${paths.join(', ')} — expect a rebase conflict at close. Advisory only; dispatch is unchanged.`
    );
  });
}

/**
 * @param {number[]} blockedIds
 * @returns {string|null}
 */
export function blockedReasonFor(blockedIds) {
  if (blockedIds.length === 0) return null;
  const list = blockedIds.map((id) => `#${id}`).join(', ');
  return (
    `${blockedIds.length} Story(ies) carry agent::blocked — ${list}. ` +
    `agent::blocked is the protocol's HITL pause: no beat can clear it. ` +
    `Siblings keep moving; the run stops (exit 4) once nothing else can. ` +
    `Read each Story's friction comment ` +
    `(gh issue view <id> --comments), resolve the blocker, then flip it back ` +
    `with: node .agents/scripts/update-ticket-state.js --ticket <id> --state agent::ready`
  );
}

/**
 * @param {Array<{id: number, holder: string}>} foreignHeld
 * @returns {string|null}
 */
export function foreignHeldReasonFor(foreignHeld) {
  if (!Array.isArray(foreignHeld) || foreignHeld.length === 0) return null;
  const list = foreignHeld
    .map((h) => `#${h.id} held by @${h.holder}`)
    .join(', ');
  return (
    `${foreignHeld.length} Story(ies) are held by another operator's lease — ` +
    `${list}. They are withheld this beat, not failed: the holder's run owns ` +
    `the branch and worktree. This run picks each up automatically once that ` +
    `lease clears (their run lands, or you --steal it after confirming it is dead).`
  );
}

/**
 * The one-line reason a non-zero beat logs, most fundamental first.
 *
 * @param {object} envelope
 * @returns {string}
 */
export function failureReason(envelope) {
  return (
    envelope.inputError ??
    envelope.cycleError ??
    envelope.blockedReason ??
    envelope.wedged?.reason ??
    'error'
  );
}
