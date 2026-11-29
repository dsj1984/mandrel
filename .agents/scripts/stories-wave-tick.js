#!/usr/bin/env node

/**
 * stories-wave-tick.js — continuous ready-set planner for the standalone
 * `/mandrel-deliver` story-list path: a thin adapter over
 * `lib/wave-runner/ready-set.js#planReadySet` (no wave barrier; a Story is
 * dispatchable the instant its own dependencies are done).
 *
 * Probe mode (`--stories --probe-live`) derives graph, done set and in-flight
 * count from live state; flag mode (`--dag` + `--done`/`--in-flight`) takes
 * them from the caller. They are mutually exclusive: a supplied `--done` under
 * probe mode would reintroduce hand-maintained state. `--dispatched` is
 * additive and live-state-filtered, never authoritative.
 *
 * The cap comes from `delivery.deliverRunner.concurrencyCap`; `--concurrency`
 * overrides it, except that worktree isolation off clamps it to 1 (a shared
 * checkout makes concurrent workers contend for HEAD). `capPrecedence` names
 * the winning source so no override is silent.
 *
 * Exit codes (see HELP): 0 ok, 1 input error, 2 cycle, 3 wedged, 4 blocked.
 * Each non-zero case is distinct from the ordinary `ready: []` that means
 * "waiting on in-flight work", so the loop never polls a state that cannot
 * improve.
 */

import { parseArgs } from 'node:util';

import { runAsCli } from './lib/cli-utils.js';
import { Logger } from './lib/Logger.js';
import { validateProbeFlags } from './lib/wave-runner/live-probe.js';
import {
  inputErrorResult,
  runProbedStoriesWaveTick,
  runStoriesWaveTick,
} from './lib/wave-runner/tick-beat.js';

export {
  BLOCKED_EXIT_CODE,
  buildReadySetEnvelope,
  detectWedge,
  runProbedStoriesWaveTick,
  runStoriesWaveTick,
  WEDGED_EXIT_CODE,
} from './lib/wave-runner/tick-beat.js';

export {
  parseConcurrencyOverride,
  parseDag,
  parseDoneIds,
  parseIdCsv,
  parseInFlight,
  resolveCapPrecedence,
  resolveConcurrencyCap,
  resolveFootprintGuardSettings,
  resolveWorktreeClamp,
  WORKTREE_DISABLED_CONCURRENCY_CAP,
} from './lib/wave-runner/tick-inputs.js';
export {
  buildFootprintGuardReport,
  buildReservationReport,
} from './lib/wave-runner/tick-reports.js';

const HELP = `Usage:
  node .agents/scripts/stories-wave-tick.js --stories <csv> --probe-live [--dispatched <csv>] [--concurrency <n>]
  node .agents/scripts/stories-wave-tick.js --dag '<json>' | --dag-file <path> [--concurrency <n>] [--done <csv>] [--in-flight <n>]

Continuous ready-set planner for standalone Story delivery. Emits the set of
Stories safe to dispatch on this beat — a Story is dispatchable the instant
its own dependencies are done — plus the resolved per-beat concurrency cap
and the same file-overlap guard as planReadySet.

Two modes:
  --probe-live  Resolve the graph and derive done / in-flight from LIVE state
                (the canonical /mandrel-deliver beat). Nothing is hand-maintained
                across beats. Mutually exclusive with --dag/--dag-file/--done/
                --in-flight. Adds "done" and "epilogueDue" to the envelope.
  --dag         Legacy flag mode: the caller supplies the graph and the run
                progress. Kept for tests and hand-driven runs.

Input DAG format (JSON array):
  [{ "id": 101, "dependsOn": [] }, { "id": 102, "dependsOn": [101] }]

Each entry must include:
  id         - Story ticket number (positive integer)
  dependsOn  - Array of Story IDs that must complete before this Story runs

Options:
  --stories <csv>    Story ids to deliver (probe mode). Singles or inclusive
                     A-B ranges (101,104-107). The graph, the done set, and
                     the in-flight count are resolved from live state — no
                     --done / --in-flight bookkeeping.
  --probe-live       Enable probe mode. Requires --stories.
  --dispatched <csv> Probe mode only. Ids you have SPAWNED this run. Unioned
                     into the live-derived in-flight set, then filtered by
                     live state, so it closes the init window: a Story reads
                     agent::ready for the 3-6 minutes single-story-init.js
                     takes to flip agent::executing, and without this it is
                     dispatched a second time onto the same branch. Append
                     every id you dispatch and never remove one — a stale id
                     that has since gone done is dropped automatically, so
                     over-supplying is free and forgetting is the only error.
  --concurrency <n>  Override the per-beat concurrency cap for this run only.
                     Must be a positive integer. When omitted, the cap is
                     resolved from delivery.deliverRunner.concurrencyCap in
                     .agentrc.json / .agentrc.local.json (default 3). The flag
                     WINS over the configured value, and the envelope's
                     capPrecedence records that it did — including when the
                     request exceeds the configured cap.
                     ONE EXCEPTION: when worktree isolation resolves off
                     (CLAUDE_CODE_REMOTE=true, AP_WORKTREE_ENABLED=false, or
                     delivery.worktreeIsolation.enabled: false), the cap is
                     clamped to 1 and the clamp outranks this flag — every
                     Story would otherwise run in the same checkout and two
                     workers would contend for HEAD. capPrecedence reports
                     source "worktree-clamp" with the requested value.
  --done <csv>       Comma-separated Story IDs already completed this run.
                     Their dependents become eligible; they are never
                     re-dispatched. Defaults to empty.
  --in-flight <n>    Count of Stories already occupying a slot (dispatched
                     but not yet done). Subtracted from the cap to compute
                     remaining capacity. Non-negative integer; defaults to 0.

Output envelope:
  {
    "kind": "stories-ready-set",
    "ready": [101],
    "totalStories": 2,
    "concurrencyCap": 3,
    "capPrecedence": {
      "cap": 3,
      "source": "config",
      "configuredCap": 3,
      "requestedCap": null,
      "exceedsConfigured": false,
      "note": "..."
    },
    "inFlight": 0,
    "cycleError": null,
    "wedged": null,
    "inFlightReservation": {
      "available": true,
      "withheld": [
        {
          "id": 4951,
          "blockedBy": 4949,
          "reason": "in-flight-earlier-beat",
          "source": "declared-overlap",
          "paths": ["lib/shared.js"]
        }
      ],
      "note": "..."
    },
    "footprintGuard": {
      "mode": "enforce",
      "withheld": [
        {
          "id": 4952,
          "blockedBy": 4951,
          "scope": "beat",
          "source": "declared-overlap",
          "paths": ["lib/other.js"]
        }
      ],
      "advisory": [],
      "note": "..."
    }
  }

inFlightReservation names each Story withheld this beat because its file
footprint overlaps one still IN FLIGHT from an earlier beat, together with the
blocking id — so an unfilled slot is explained rather than mysterious. It needs
the in-flight Stories' footprints, which only --probe-live has: under --dag the
report is { available: false } and selection de-conflicts within the beat only.

footprintGuard names each Story withheld from THIS beat by a peer already
admitted on it — the half that used to be an unreported skip — and every
entry in either report carries the colliding paths plus a source tag
(declared-overlap: both changes[] declarations named the path, or one declared
a glob — the text scrape that used to widen this was retired in Story #5313).
Its "mode" echoes
delivery.deliverRunner.footprintGuard: under "advisory" the collisions are
detected and listed in "advisory" but never withhold, and dispatch follows the
declared depends_on edges alone.

crossRunOverlaps (probe mode only) is ADVISORY: each probed Story that is
ready or in flight and shares a concrete path with an open Story in flight in
ANOTHER session (outside --stories) — { id, otherId, holder, paths } — plus one
stderr warning line per pair. It never withholds, reorders or delays dispatch
and never changes the exit code; it uses the same concrete-path rule as
inFlightReservation. When the outside query fails the envelope carries
crossRunOverlapProbe: "unavailable" and crossRunOverlapProbeReason instead of
the list, so "no overlap" is never inferred from a failed read.

Exit codes:
  0 - Success, ready set emitted
  1 - Invalid input (missing/malformed DAG, invalid --concurrency/--in-flight/--done)
  2 - Cycle detected in dependency graph
  3 - Wedged: ready is empty, nothing is in flight, and undone Stories are
      waiting on blockers that are not done. Distinct from an ordinary empty
      ready set (which means "waiting on in-flight work") and from a cycle.
  4 - Blocked: a Story carries agent::blocked (probe mode only). The HITL
      pause — no beat can clear it. STOP the loop; do not poll.
`;

const CLI_OPTIONS = {
  dag: { type: 'string' },
  'dag-file': { type: 'string' },
  stories: { type: 'string' },
  'probe-live': { type: 'boolean' },
  dispatched: { type: 'string' },
  concurrency: { type: 'string' },
  done: { type: 'string' },
  'in-flight': { type: 'string' },
  help: { type: 'boolean', short: 'h' },
};

/** @param {Record<string, string|boolean|undefined>} values */
const probeFlagsOf = (values) => ({
  probeLive: values['probe-live'],
  stories: values.stories,
  dag: values.dag,
  dagFile: values['dag-file'],
  done: values.done,
  inFlight: values['in-flight'],
  dispatched: values.dispatched,
});

/** @param {Record<string, string|boolean|undefined>} values */
const probedArgsOf = (values) => ({
  stories: values.stories,
  concurrency: values.concurrency,
  dispatched: values.dispatched,
});

/** @param {Record<string, string|boolean|undefined>} values */
const flagArgsOf = (values) => ({
  dagJson: values.dag,
  dagFile: values['dag-file'],
  concurrency: values.concurrency,
  done: values.done,
  inFlight: values['in-flight'],
});

/**
 * Run the beat the parsed flags select.
 *
 * @param {Record<string, string|boolean|undefined>} values
 * @returns {Promise<{ envelope: object, exitCode: number }>}
 */
async function runBeat(values) {
  const flagError = validateProbeFlags(probeFlagsOf(values));
  if (flagError) return inputErrorResult(flagError);
  return values['probe-live']
    ? runProbedStoriesWaveTick(probedArgsOf(values))
    : runStoriesWaveTick(flagArgsOf(values));
}

/** @param {object} envelope */
const failureReason = (envelope) =>
  envelope.inputError ??
  envelope.cycleError ??
  envelope.blockedReason ??
  envelope.wedged?.reason ??
  'error';

async function main(argv) {
  const { values } = parseArgs({
    args: argv,
    options: CLI_OPTIONS,
    strict: false,
    allowPositionals: false,
  });
  if (values.help) {
    process.stdout.write(`${HELP}\n`);
    return;
  }
  const { envelope, exitCode } = await runBeat(values);
  process.stdout.write(`${JSON.stringify(envelope)}\n`);
  if (exitCode === 0) return;
  Logger.error(`stories-wave-tick: ${failureReason(envelope)}`);
  process.exitCode = exitCode;
}

runAsCli(import.meta.url, () => main(process.argv.slice(2)), {
  source: 'stories-wave-tick',
  usage: HELP,
});
