# ADR 20260806-lifecycle-bus-retired: Delete the lifecycle bus; the close path owns its side effects directly

**Status:** Accepted
**Date:** 2026-08-06
**Surface:** `.agents/scripts/lib/orchestration/lifecycle/emit-ledger-event.js`
**Scope:** Story #5024.
**Supersedes:** [`20260610-lifecycle-bus-retained`](20260610-lifecycle-bus-retained.md).

### Context

The 2026-06-10 decision kept the bus because its guarantees were load-bearing
**for the close-tail** — schema validation before any side effect,
`emitted`-before-`completed` ordering as the resume substrate, and one-place
secret-stripped observability. It was explicit that the hot path which did not
need those guarantees already bypassed the bus, and that what remained on it was
exactly the close-tail chain (acceptance-reconcile → finalize → automerge-arm →
merge-watch → cleanup).

The v2 Story-only cutover then dissolved that chain. `helpers/deliver-story` /
`single-story-close.js` took over every close-tail side effect as a direct call;
the listeners were deleted individually (`MergeWatcher` #4545, `Watcher` #5006,
and the `AutomergeArmer` / `Finalizer` / `Cleaner` family before them). Measured
at `073415eb`, what was left was a closed island: `emit-loop-tick.js` was the
only non-test importer of `bus.js` and `ledger-writer.js` and had no importer of
its own, and `trace-logger.js` had none at all. All four already carried
whole-module dead-export rows in `baselines/dead-exports-production.json`.

Two consequences of that drift were invisible because the instruments that would
have caught them were gone or inverted. The #3901 event-connectivity contract
test — the mechanical fence the retention decision leaned on — no longer exists,
so **15 of 17 lifecycle schemas had no emitter**. And `schema-registry.test.js`
asserted only that each *listed* event had a schema file, never that a schema had
an emitter, so it actively pinned the dead schemas in place while its own comment
claimed "every event here has a live emitter".

### Decision

**1. Delete the bus, both observers, and `emit-loop-tick.js`.** The retention
rationale is not rebutted — it is unreachable. A schema-validation seam no
publisher enters validates nothing; an ordering guarantee with no second writer
orders nothing; a resume contract is not a contract when no module implements
resume (there is none under `lifecycle/`). `emitLoopTick` was not a consumer
escape hatch either: no `runAsCli` wrapper, and no reference anywhere in the
shipped `.agents/` instruction surface.

**2. The ledger survives the bus.** `appendLedgerEvent` — a bare `appendFileSync`
that already bypassed the bus by design — keeps writing the two merge-terminal
events (`merge.unlanded`, `merge.flip-failed`) that make a
work-complete-but-unmerged outcome attributable. Schema validation before the
write is retained; it is the one guarantee that survives without a listener
chain to order.

**3. A schema earns its place only while code emits it** — and the assertion runs
in **both** directions. This is the rule Story #4545 applied to the `epic.*`
families, restated so it cannot rot again: `schema-registry.test.js` now fails on
an orphan schema file as well as a missing one. The one-way version is how 15
schemas read green for months.

**4. Gates orphaned by this deletion go with it, not after it.**
`check-lifecycle-doc-drift.js` guarded a listener table against a `listeners/`
directory; with no bus, a listener cannot be added at all, so the guard becomes
structurally unable to fire — the criterion Story #5004 used to retire
`check-gherkin-placeholders.js`. The same applies to the lifecycle lint's
wildcard-observer rule, whose predicate needed both a `lifecycle/listeners/**`
file and a `bus.on('*', …)` call. Deleting the guarded surface and leaving the
guard is how a repo accumulates instruments that cannot fail.

**5. `loop.tick` leaves the notification vocabulary.** Its only producer was the
bus path, it never called `notify()`, and the notify CLI hardcodes
`event: 'operator-message'` with no `--event` flag — so no consumer could reach
it either. It shipped in `NOTIFICATIONS_DEFAULTS`, meaning every consumer was
subscribed by default to something no code path could deliver. Removing it from
the enum makes a resurrection fail at config-validation time, the same contract
that retired `story.heartbeat` (A22).

### Consequences

- `docs/LIFECYCLE.md` describes a **ledger**, not a bus: no bus contract, no
  seqId guarantee, no secret-strip section, no listener model, and no resume
  section describing a module that does not exist.
- The `ledger-record` envelope keeps its three kinds, but only `emitted` has a
  writer. `completed` / `failed` are explicitly a **read** contract for archived
  ledgers — `failed` requires a `listener` field only a listener chain could
  supply.
- `watchPrToTerminal` moved from `lifecycle/listeners/watcher.js` to
  `lib/orchestration/pr-watch.js`, beside `merge-poll.js` — the home #4545 chose
  for `MergeWatcher`'s surviving parts. A move, not a rewrite: poll timing, probe
  sources, the check-state vocabulary and the BEHIND-recovery helper are
  unchanged.
- **Left open deliberately:** `merge.unlanded` and `merge.flip-failed` are
  allowlistable for webhooks but have no `notify()` dispatcher — they reach the
  ledger, not the notify path. Unlike `loop.tick` they have a live producer, so
  whether to wire the dispatch or drop the allowlist entries is a decision, not
  dead code, and it is not taken here.
