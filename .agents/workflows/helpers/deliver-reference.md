---
description:
  On-demand reference appendix for /mandrel-deliver — the sequencing edge cases,
  role-scoped dispatch mechanics, lite-route inline execution, checklist
  threading, and the per-run epilogue. Read it when the matching lever is in
  play; the lean spine in deliver.md links here.
---

# /mandrel-deliver — reference appendix (on-demand)

Reference-only detail split out of [`mandrel-deliver.md`](../mandrel-deliver.md).
Nothing here is a new MUST — it is the mechanics an operator consults when the
matching lever is engaged.

## Ranges (`4922 - 4926`) {#ranges}

A contiguous span is a first-class id shape — `/mandrel-deliver 4922 - 4926`
means exactly the five ids in it.

**Pass the span through; never expand it by hand.** Every id-list flag on the
delivery path takes range tokens — `resolve-stories.js --ids`,
`deliver-run.js --stories` and `--handoff`, and
`plan-run-epilogue.js --stories`. Normalize the operator's spacing away and hand
the scripts one unspaced token (`--ids 4922-4926`), mixed freely with singles
and commas (`--ids 4901,4922-4926`); overlaps dedupe. A hand-typed enumeration
is where an id gets dropped or invented, and the drop is silent.

The shared expander (`lib/util/parse-id-list.js`) refuses rather than guesses:

| Input | Outcome |
| --- | --- |
| `4922-4926`, `4922 - 4926` | Expands to the inclusive span. En and em dashes, and a `#` on either endpoint, are accepted too. |
| `4926-4922` | Refused — write it low-to-high. |
| `1-4926` | Refused — above the 50-id span cap (`MAX_RANGE_SPAN`). |
| `4922-`, `-4926`, `4922-4923-4924` | Refused as a malformed token. |

The cap is per range token, not per run: a 60-Story delivery is still two
ranges.

## Sequencing edge cases (`deliver-run.js` over `stories-wave-tick.js`)

**What "discovered, not declared" means concretely.** `resolve-stories.js` reads
the graph from live state as the union of the Story bodies' `depends_on` edges
and GitHub's native `blocked_by` edges, resolving each blocker against its real
issue state. That is why there is no batch label to pass and why a blocker that
landed in an unrelated run is simply seen as done. A blocker outside the set
that is not done is listed in `unmetBlockers[]`: `state` says whether it is
`open` or `unreadable`, `blocks` which Stories wait on it. A set of one Story
exits 3 on it; a larger set exits 0, and the beat reports it as `wedged`.

**A Story with no `agent::*` label is refused.** The audit sweep files Stories
deliberately without one — their bodies are audit prose, not a scoped change
with verifiable acceptance criteria. Route it through `/mandrel-plan` first,
which applies `agent::ready` at the end of planning. `--allow-unlabelled` is
the deliberate escape hatch.

**Inspecting a beat without taking one.** `deliver-run.js` writes — the ledger,
the prompts. The tick underneath it is read-only and answers "what *would* the
next beat do?":

```bash
node .agents/scripts/stories-wave-tick.js --stories <id,id,...> --probe-live
```

Its envelope is the beat's scheduling half verbatim — `ready`, `inFlight`,
`inFlightReservation`, `footprintGuard`, `foreignHeld`, `wedged`. Read it when
a slot is unfilled and you want to know why before acting. Do **not** drive a
run from it: without the ledger the init window reopens, and the same Story is
handed out twice.

**The non-zero exit codes.** **2** — `cycleError`: the graph is
self-referential; fix `depends_on`, do not retry. **3** — `wedged`: nothing
dispatchable and nothing in flight, with the undone Stories and their unmet
blockers named; land a blocker or add it to `--ids`. **4** — `blocked`: a Story
carries `agent::blocked` with `blockedReason`, the protocol's HITL pause
([`instructions.md` § 1.J](../../instructions.md)). Blocked outranks a wedge,
but not a cycle. Only an operator-owned block lands here: a close that ends
`blocked.recovery: "agent"` leaves its Story `agent::closing` (in flight), and
you fix and resume it before the next close.

**Resuming an exit-4 `blocked`.** Read the friction comment with
`gh issue view <id> --comments`, and resume only once the operator has
unblocked it:
`node .agents/scripts/update-ticket-state.js --ticket <id> --state agent::ready`.
Do not poll the label yourself while waiting — the HITL pause is the operator's
turn, not a slow beat. A resumed Story runs like any other.

Each beat re-probes live state: it re-resolves the graph, classifies **done**
(`agent::done` or a closed issue — including foreign blockers that landed in
another run), and derives **in-flight** from live `agent::executing` /
`agent::closing` labels. You never compute `done` or `in-flight`.

**The run ledger closes the init window, and you maintain nothing.** How
`deliver-run.js` records each handed-out id, filters the ledger against live
state and reports a ledgered id still at `agent::ready` in
`stalledDispatch[]` is in `node .agents/scripts/deliver-run.js --help`. A
missing or corrupt ledger costs one extra beat of the init window, never the
run.

**A spawn that never reached init is the ledger's one sharp edge.** It stays
withheld as in flight on every later beat — an empty `ready[]` with a
non-zero `inFlight` that reads like a healthy wait — and `stalledDispatch[]`
names it with its own `stalledDispatchReason`, not a footprint withhold and
not a foreign lease. It is a report, not a release: a slow init and a dead spawn look identical, and
auto-releasing would re-dispatch a live Story onto its own branch. So the
operator owns the call: confirm no worker is running, remove the id from
`dispatched` in `<tempRoot>/run-<id>/ledger.json` (deleting the file works too,
at the cost of reopening the init window for the rest), and beat again with
`--run-id <id>` so the same run directory is reused.

**Cross-run de-confliction is automatic.** A Story another
operator is delivering is withheld without any bookkeeping from you: the probe
reads the Story's assignee lease and, when it belongs to a different operator,
withholds the Story and reports it in the envelope's
`foreignHeld: [{ id, holder }]` (with `foreignHeldReason`). That is not a
failure or a wedge — this run picks the Story up once their lease clears. Init
is the backstop: it refuses a Story already labelled `agent::executing`, or one
whose lease a different operator holds, unless you pass `--steal`.
Assignee-based withholding needs `github.operatorHandle` set (in
`.agentrc.local.json`); without it the probe logs a warning and leans on init's
lease refusal alone.

**Overlapping footprints are reserved across beats, not just within one.** A
Story sharing a **concrete** path with a still-implementing Story is withheld
and named in `inFlightReservation: { available, withheld: [{ id, blockedBy,
reason, source, paths }], note }`, where `reason` is `in-flight-earlier-beat` or
`foreign-lease`. Like `foreignHeld` this is neither a failure nor a wedge — the
Story re-admits automatically once its blocker leaves the in-flight set. A
**glob** footprint (or the UNKNOWN sentinel for an unparseable body) reserves
nothing across beats; it still serializes its own beat. Reservation is a
`--probe-live` capability: under `--dag` the report is `available: false` and
selection de-conflicts within the beat only.

**Beat-local skips are reported too**, in `footprintGuard: { mode, withheld,
advisory, note }`. Every entry in **either** report carries the colliding
`paths` and one `source` tag, `declared-overlap`: both Stories' `changes[]`
named the path, or one declared a glob. A declared footprint is the whole
footprint — `changes[]` is the only evidence a collision is scored against.

**`delivery.deliverRunner.footprintGuard`** selects what a collision does:

| Mode | Effect |
| --- | --- |
| `enforce` (default) | A collision withholds the Story. Keep this unless you have a reason — the guard encodes delivery-time-only knowledge (open implementation windows, foreign leases, ground moved since planning) no `depends_on` edge can carry. |
| `advisory` | Collisions are still **detected** and listed in `footprintGuard.advisory`, but never withhold; dispatch follows the declared `depends_on` edges alone. A throughput trade for a run whose ordering is fully declared. |

## Dispatch mechanics (role-scoped by default)

**Read the mode; never infer it from shape.** Before spawning anything, read
the Story's `dispatchMode` from the resolver envelope (`stories[].dispatchMode`,
from `resolveStoryDispatchMode` in `lib/orchestration/complexity-gate.js`,
which decides on the resolved set size alone). The rule is digest § 1: a
one-Story run is `inline`, every Story of a multi-Story run is `subagent`
however lite its body. A Story with `dispatchMode: "inline"` executes
[`deliver-story.md`](deliver-story.md) **inline in this session** — no
`story-worker` boot — threading the same `docsDigestPath` / `checklistPath` /
change-set discipline as a spawned worker.

**Issue a beat's spawns in one turn.** A beat hands you a ready set, not a
queue: those Stories have no dependency edge between them and no shared write
paths. Dispatch them the way
[`parallel-tooling.md`](parallel-tooling.md) Rule 3 prescribes — **N `Agent`
calls issued together in a single assistant turn**, one per ready Story, not
`Agent` → wait → `Agent`. Serial dispatch costs the run a full Story's
implementation time per sibling for nothing. Respect
`delivery.deliverRunner.concurrencyCap`: when the ready set exceeds it, slice
into batches of `cap` and dispatch each batch in its own turn.

**Dispatch each `ready` Story (role-scoped by default).** When
`delivery.routing.roleScopedAgents` is enabled (the **default**) and the host
exposes agent dispatch, spawn each ready Story as its own
`subagent_type: story-worker` sub-agent — it boots on the role-scoped
[`story-worker`](../../agents/story-worker.md) context (its own system prompt, no
entry-doc @-closure) carrying every worker MUST standalone. The sub-agent
runs init → implement → the one `story-handoff.js` command, and stops at its
`ready` envelope with the branch pushed; **you**
own Step 3, serialized — see `/mandrel-deliver` § Closing what the workers hand back.

**The beat writes the prompt; you pass the file.** Each `ready[]` entry carries
a `promptPath` under `<tempRoot>/run-<id>/`, and that file is the whole spawn
payload: the Story id, the `workCwd` conventions, the `docsDigestPath` (null
when `project.docsContextFiles` is unset), the `checklistPath` — the
footprint-matched write-time audit checklist built from the Story's declared
`changes[]` / `references[]`, null when nothing matched, at the same
Story-scoped path `single-story-init.js` returns in its envelope — the Story's
`## Context` and `## References` sections verbatim when present, and the tail
(`story-handoff.js`). It
names no workflow doc as a mandatory read. An unmatched checklist costs nothing: the maker-blind close-scope pass
still covers the Story.

**Inline fallback (`roleScopedAgents: false` / no-nesting harness).** When the
kill-switch is off, or the host cannot spawn a sub-agent at this nesting depth,
do **not** stall: read [`deliver-story.md`](deliver-story.md) **in full** and
execute it directly, in this turn, following that same dispatch prompt. Under
`--yes` / injected helper content, execute directly without a re-read turn. The
engine, gates, and terminal envelope are identical either way — only the
isolation differs.

## Intent phrases (what replaced the flag table)

`/mandrel-deliver` has no operator-facing flags. The scripts still take every flag they
always did — the workflow fills them in from what the operator said, the same
derive-then-announce contract `/git-deliver` uses for its terminal level.

| The operator says | You pass | Effect |
| --- | --- | --- |
| "I'll merge it myself", "don't wait", "just open the PR" | `--no-wait-merge` | Rest at `agent::closing` for a human land |
| "wait for the merge", "land it" | `--wait-merge` | Close-and-land — already the default (`delivery.routing.closeAndLand`) |
| "deliver it anyway", "ignore the blocker" | `--ignore-blockers` | Forwarded to `resolve-stories.js`: a lone Story goes ahead of a blocker that is not done |
| "take the lease", "steal it", "it's mine, override" | `--steal` | Forwarded to `single-story-init.js` |
| "one at a time", "sequentially", "no parallelism" | `--concurrency 1` | Serialize a multi-Story run |
| "run <n> at once" | `--concurrency <n>` | One-run cap only |

Two rules keep this honest:

1. **Announce before acting.** Name the intent you read and the flag it fills
   in. A misread phrase is then visible in one line rather than discovered at
   the terminal envelope.
2. **Silence means config, not a literal.** With no intent phrase, omit the
   flag entirely so `delivery.deliverRunner.concurrencyCap` (and any
   `.agentrc.local.json` override) wins. Filling in the config default as a
   literal silently defeats that override — the failure this table most easily
   causes.

`--yes` is deliberately **absent** from the table. It is not an intent an
operator expresses; it is a runner asserting *nobody is at the keyboard*, and
it changes fail-closed behavior (it auto-proceeds `/mandrel-plan`'s gates). Cron, `/loop`, and headless dispatch set it. An attended run
never does, however the operator phrases their impatience.

## Operator-merge implies no-wait

`--no-auto-merge` and `delivery.ci.autoMerge: "strict"` leave the PR
deliberately un-armed: there is nothing for close to land, so the Story rests
at `agent::closing` for the human merge and is **not** flipped to
`agent::blocked` — `--wait-merge` does not override this, because the operator
owning the merge is a decision to respect, not a fault to report. A genuine
*arm failure* is the opposite case: nobody chose it, so close still waits and
still blocks.

## Per-run epilogue (N>1)

Once the sequence reports `epilogueDue: true` (every Story done), keyed on the
delivered id set:

```bash
node .agents/scripts/plan-run-epilogue.js --stories 101,102
```

Its steps — the follow-up roll-up and the read-only container-Epic report —
are in its `--help`.

**The audit roster is opt-in.** `--audit-roster` posts a cross-Story lens
roster, and the host MUST then walk every listed lens against the combined
diff, one `auditor` sub-agent per lens. That walk is expensive, so **the
operator asks for it** — exactly as for the pre-mortem plan critic.

A single-Story run skips the epilogue — follow-ups are captured on merge
confirm instead (`captureStoryFollowUps`).

## Container-Epic rollup (every N)

`epic-rollup.js` derives a container Epic's state from its children at
**every edge that changes a child's state** — the `agent::executing` flip in
`single-story-init.js`, the post-land tail (the tail's `epicRollup` step), and
`plan-persist`'s supersede close (`supersede.epicRollup`) — so it holds at
**N=1**, where no epilogue runs.

- **Status** follows the children's composition (`deriveParentState` mapped
  onto the board's three options): any **open** child executing or blocked →
  `In Progress`, every child `agent::done` or closed → `Done`. A **closed**
  child contributes no `agent::*` state at all. It is written **directly**,
  never via a label: the container carries no `agent::*` label by
  construction, which keeps it out of the bare `/mandrel-deliver` ready list.
- **Owner** — `github.operatorHandle` is added to the Epic while any child is
  in flight, through the additive assignees endpoint, and is never removed.
- **Closure** is one-way: a container whose children are all finished closes,
  as `completed` when at least one child landed and as `not_planned` when none
  did. A reopened child moves Status back to `In Progress` and does **not**
  reopen the issue.
- The parent lookup resolves the native parent edge in **one** call
  (`getParentIssue`), falling back to a `type::epic` scan for a child linked by
  checklist alone. An authoritative "no parent" narrows that scan to Epics
  whose body checklist names the Story (no per-Epic native read); only a
  degraded lookup reads every scanned Epic's native children. Children are the body checklist **union** the native
  sub-issue edges — the same reader `/mandrel-deliver`'s expansion uses.
- A checklist row citing an id that resolves to nothing is **dropped with a
  warning** when the native read succeeded; an unresolvable *native* edge
  still fails the read. An Epic-typed child is refused by name
  (`epic-typed-child`) and neither blocks nor advances the parent.
- Every step is best-effort and never throws: a stale container costs
  tidiness, not a landed Story's envelope.

## What runs, by scope {#scopes}

| Scope | What runs | Mechanism |
| --- | --- | --- |
| **Per-Story (always)** | Gates, branch discipline, close-and-land | `deliver-story` / `single-story-close` |
| **Per-Story (handoff)** | `verify[]` entries · `acceptance[]` judged by a fresh reviewer | `story-handoff.js` + `acceptance-check.js` |
| **Per-Story (derived level)** | Review depth | `review-depth.js` + `code-review.js` |
| **Per-run (N>1)** | Follow-up roll-up · container-Epic report (· audit roster on `--audit-roster`) | `plan-run-epilogue.js` once at run end |
| **Per-Story land tail** | Follow-up capture · status resync · Epic rollup · ref cleanup · base fast-forward | `single-story-close/phases/post-land.js` (in-process, per-step reported) |

## Async merge-confirm mode (`delivery.mergeWatch.mode: "async"`)

In async mode the close arms auto-merge and probes the PR **once**. A
definitive probe settles as in sync mode — merged lands, closed or a red
required check (the head-anchored predicate) blocks, a red advisory gate
blocks. A probe whose checks have not started or are still running returns
`pending` with a `nextCommand` at once, no sleep: CI never reddens inside the
first minute, so a second probe could only hold the serialized slot. Two
shapes poll on inside the ~60s window: checks already **green** (the merge is
imminent — observed at the green cadence, it saves a whole confirm
invocation) and a red rollup still awaiting its confirming probe. When a close returns that `pending` envelope, launch its
`nextCommand` (`single-story-confirm-merge.js … --wait`) as a **background**
invocation with the explicit timeout (`timeout: 7200000` on Claude Code —
[`parallel-tooling.md`](parallel-tooling.md) Rule 2; its completion
re-invokes the agent) and
move on to the next Story; `single-story-confirm-merge.js` is idempotent and
owns the whole tail, and `deliver-recover.js` recovers an orphaned confirm. Do
not foreground-poll the merge. The cumulative `maxBudgetSeconds` give-up is
unchanged.

**On a multi-Story run the beat adds `--merge-watch-mode async` for you.** Close
sees one Story and cannot see run topology — `deliver-run.js` can: every
`close[]` command it renders carries the flag when the run holds more than one
Story and omits it for a run of one. Run the command it printed verbatim rather
than composing your own. Under `sync` each serialized close would hold the
foreground for its full merge wait before the next may start — the run's
dominant serialized cost, paid per sibling. Expect a `pending` envelope from
each async close — that is the designed ending here, not a failure.

The flag overrides `delivery.mergeWatch.mode` for that invocation only; the
config default stays `"sync"`. A slow-CI solo consumer may opt into `"async"`
for the same reason — a foreground wait longer than the host tool ceiling
expires `pending` anyway. Otherwise a one-Story run keeps `sync`: there is no
sibling to unblock, and the foreground wait is the cheapest path to `landed`.

**Exception — a time-limited host.** On a host that limits background
commands (a cloud session, a `-p` run, an Agent SDK application, CI) a
one-Story close also runs with `--merge-watch-mode async`. Close itself stays
in the foreground, now bounded to the gates plus the ~60s probe, and the long
merge wait moves into the background confirm that carries the explicit
timeout. A local session need not pass the flag.

**A merge-queue ejection is settled from one probe.** When a close-armed PR
reads out of the queue with no auto-merge request (GraphQL only — over REST
queue membership is unreadable and the wait is unchanged), the wait reads
the `merge_group` run that ejected it, on the
`gh-readonly-queue/<base>/pr-<n>-<parentSha>` ref, and the run of the entry
it was built on. An **inherited** ejection (the run was cancelled, or the
entry ahead failed or was cancelled) re-arms once per ejecting run, at most
three times per head; the fourth counts as the PR's own. An **own** ejection
blocks at once with block class `queue-ejected`: the CI digest is written
from the queue run (run link, failed jobs, failure signature) and nothing is
re-armed. To resume, fix the failure on `story-<id>` in the Story worktree,
commit, re-run `story-handoff.js` to push the new head, then run the
friction comment's resume command. An unreadable ejecting run keeps today's
one blind re-arm per head. The ejection path never re-arms a PR close did
not arm, under `ci.autoMerge: strict`, or one `orchestrate.releaseVeto`
holds.

**Over REST the wait polls a queued PR more slowly.** Where GraphQL is refused
(a cloud session), every poll sends the ETag of the last answer, and GitHub
charges nothing for an unchanged one. A green PR on a merge-queue base, which
no poll can land, is then polled after 30s, growing to about two minutes, and
the wait still ends when it would have. So on that base a merge, a close, a
red required check (a re-run that turns red included), a conflict and a
disarmed auto-merge may each be seen up to about two minutes later than at the
usual 10s; a red that needs a confirming probe takes 30s more, as before.
While checks run, on a base with no queue, and over GraphQL, nothing is seen
later than before.

**A session that receives pull request events need not poll.** Where the host
delivers a pull request's events (reviews, check results, the merge) to the
session, do not launch the background confirm. End the turn, and run one short
resume in the foreground on each event, and once more when
`maxBudgetSeconds` is due, so that a merge no event announced, or a PR that
never merges, still settles:

```bash
node .agents/scripts/single-story-confirm-merge.js --story <id> --wait --max-wait-seconds 60
```

A `pending` envelope means wait for the next event; `landed`, `blocked` and
`failed` end the wait as usual. It must be `--wait`: without it the command
only asks whether the PR has merged, so it does not merge a green PR that
close owns, sync a conflicted one, or handle a red check. Schedule the last
resume with the host's own timer, never a `sleep`. A host with neither events
nor a timer launches the background confirm above.

## Close-out audit {#closeout-audit}

`deliver-recover.js` names the next command for one stranded Story;
`closeout-audit.js` finds every landed Story whose close-out did not finish
(the last 24 hours of merged `story-<id>` PRs, or the ids you pass). Run it
dry first and read each drifted row's fix; `--execute` then repairs through
the seams that already own each step. Its checks, repair order and exit
codes are in `node .agents/scripts/closeout-audit.js --help`. A row still
drifted after `--execute` names the seam that refused — clear that cause
(commit the dirty tree's work, push unpushed commits) and re-run.

## Preflight (before close) {#preflight}

Digest § 5 states the rule: `story-handoff.js` runs close's own `typecheck`,
`lint` and `format` gates, the quality preview and the shipped standalone
ratchets in the worktree, after the base merge and **before** the credited
run, because a fix commit afterwards would void that run's credit. Which
checks run, in what order, how the fast lane, the admitted lanes, ratchet
coverage and credit re-keying behave, and what a finding carries are printed
by `node .agents/scripts/story-handoff.js --help`.

- **Why it exists.** Close runs typecheck, lint and the maintainability half
  of the preview, but a regression found there still costs a close
  round-trip, and a type error found after the suite costs the whole
  lock-plus-suite phase. Seconds of preflight in the worktree is cheaper than
  either.
- **A finding is one `fix-required`.** Fix every finding it lists, commit,
  and re-run the handoff; the next pass judges the new HEAD. A baselines
  finding names its regressed rows and the kind's diff-scoped remedy command
  from the `check-baselines --format text` report — run that, not a
  whole-tree refresh.
- **A `test-weakening` finding** names the test file, its kind (skipped,
  deleted or stripped) and the trailer that clears it. Restore the test, or
  add `Test-weakening: <path> — <reason>` to a branch commit when the Spec
  sanctions it; the held review reads that reason as a claim to check.
- **A `crap-floor` finding** names each method. Lower its complexity, or
  re-run at the same HEAD to accept the rise, which the post-capture gate and
  a `baseline-refresh:` row rewrite then judge. `--only mi` runs the
  maintainability half alone.
- **Lanes are per host.** Leave `delivery.execution.preflightConcurrency` at
  `1` unless the host can afford overlap; a host that can sets a higher value
  in its `.agentrc.local.json`, and a host with no overlay, such as a cloud
  session, stays serial.
- **Close stays authoritative.** Its `quality-preview-crap` gate scores a
  fresh capture after `coverage-capture`; a preflight pass never skips it,
  and close does not run the standalone ratchets — CI stays their backstop.
- **Ad-hoc read of the checks registry.** `node .agents/scripts/diagnose.js
  --scope all` runs the `lib/checks/` registry read-only and prints its
  findings, outside any run.

## Credited run (situational) {#credited-run}

Digest § 5 states the rule and both invocations; which depositor runs, how
the seat and post-capture steps follow it, and how each re-run skips are in
`story-handoff.js --help`. This is what surrounds them.

- **Why the capture.** On a capture-active project close registers
  `coverage-capture` instead of the plain `test` gate, so an evidence-gate
  `test` deposit buys nothing there: close logs `no credited capture stamp
  covers this change set` and pays the whole suite on the serialized tail. The
  worker's capture writes the content-digest stamp in the worktree, and
  close's capture then exits on its freshness probe without spawning the
  coverage gate's `captureScript`. The stamp (beside its artifact) holds two digests — the scorable sources and
  every suite input (all tracked and dirty paths but `baselines/` and the
  coverage directory) — so any later commit or base-sync outside baseline
  JSON spends it, and close re-captures.
- **A skip line is not credit.** A `no changed files … — skipping capture`
  line is never credit; the handoff picks the `test` depositor for that
  case.
- **Runner shapes.** A bare `npm test` earns the `test` credit **only** where
  the project's test script routes through mandrel's own runner, which prints
  the outcome. On any other runner it deposits nothing and prints nothing, so
  silence is never evidence of credit.
- **Own-fix delta refresh.** A small fix to your own code after the credited
  capture spends the stamp; by default the next capture re-runs the Story's
  whole affected scope. With `coverage.ownFixDeltaMaxFiles` at `N >= 1` and
  `captureScope: affected`, it re-measures only the delta when HEAD's
  first-parent chain splits into base-sync merges sharing no suite input or
  config with the Story and own commits touching at most `N` suite-input
  files, with no config, no deleted or renamed suite input, no test
  file and none reachable from the base. Any other shape logs
  `delta refresh not eligible (own-fix: …)` and captures as before. Rows
  outside the delta are kept and can go stale either way, so validate against
  full captures before raising the cap
  ([configuration](../../docs/configuration.md)).
- **Background dispatch.** If the handoff outruns the host's sync Bash ceiling,
  dispatch it in the **background** with an explicit timeout
  (`timeout: 7200000` on Claude Code, the 2-hour maximum) — its completion
  re-invokes you; never spawn a task to poll or `sleep`-loop against it. On a
  host stop notice, re-run it once; a second stop is the blocked path
  ([`parallel-tooling.md`](parallel-tooling.md) Rule 2).
- **Between handoffs.** Run the scoped projects for the roots you changed,
  not the whole suite; only the one run needs credit.
- **A seat refusal** names the fix: re-run the digest § 5 capture, then seat.
  It refuses when no coverage-capture stamp is fresh for the tree, or when
  the CRAP seat resolves fewer than every in-scope method — the artifact's
  coordinates predate the tree.
- **A consumer check that sees a missing row.** Key it on
  `MANDREL_HANDOFF_STEP`: during `preflight` it may downgrade a missing
  baseline row for change-set files, which the seat writes later. Stale and
  extra rows stay the consumer's to keep fatal, and the downgrade is sound
  only with a re-asserting check declared in `delivery.handoff.postSeatChecks`
  (a non-zero exit there is `fix-required` naming the check; nothing is
  pushed).
- **A post-capture finding** names the gate and its kinds, with the log as
  evidence; a duplication-scoring entry also lists each row raised over
  `BASELINE_REF`, base → head, with the re-score's clone partners. Fix and
  re-run.

**Findings in one run.** `story-handoff.js --report-all` lists every
preflight, `verify[]` and post-capture finding in one `fix-required` without spawning a
suite, crediting, seating, committing or pushing; post-seat checks wait for a
real run, because it seats nothing.

## Held review at hand-off {#held-review}

The one home of this rule; the digest and the worker contract point here.
`story-handoff.js` starts the Story-scope code review once the whole
preflight is clean, so it runs alongside the suite, and awaits it after the
push. When it starts, what stops it, how a CRITICAL interacts with the other
steps, and how the review cap counts rounds are in `story-handoff.js --help`;
the diff digest a deposit is keyed on, and when close adopts one, are in
`story-review-compute.js --help`. The same computation stands alone for a
manual re-run:

```bash
node <main-repo>/.agents/scripts/story-review-compute.js --story <storyId> --cwd <workCwd>
```

- **A CRITICAL is the worker's to fix.** The handoff settles `fix-required`
  naming the deposit, with every other finding in the same envelope. Fix,
  commit, and re-run the handoff; the retry awaits the held review first, so
  a CRITICAL that is still there costs no other step. A CRITICAL still
  blocking after verification gets one class sweep: every other location of
  the same defect joins its `instances`, so one fix commit covers the class
  (at most three classes a run, never a checker-backed family). The
  verifier, the sweep and the re-check of an earlier CRITICAL run on the
  primary review's CLI, never the other one: a missing CLI leaves the
  CRITICAL blocking.
- **An unmet `acceptance[]` item is a CRITICAL** naming the criterion, raised
  by one separate call for the whole change and exempt from the class sweep.
  Fix the gap; a criterion that is wrong is the operator's to override. With
  no review CLI or verdict it is a recorded degradation under
  `delivery.codeReview.onNoVerdict`.
- **A review `error` never blocks** — close computes the review itself.
- **`blocked` with cause `review-cap`** fires on one of three triggers,
  `cap` being `delivery.codeReview.maxRounds`: one CRITICAL survived
  `cap` runs (a re-raise counts only when a verifier confirmed it, or no
  verifier ran); `2 × cap` stalled rounds, each with an earlier open
  CRITICAL still there; or `4 × cap` CRITICAL rounds of any kind. Rounds
  that each find something new, the earlier ones fixed, do not block before
  the last. The friction comment names the trigger and each open CRITICAL. Once an
  operator clears the block, a fix that reviews clean hands off: the cap is
  checked only on a CRITICAL. A run whose CRITICALs are all backed by an
  installed checker settles `fix-required` naming the checker instead — fix
  what the checker reports.
- **An adopted review is still a review.** The CRITICAL halt and
  `--override-review-block` apply to an adopted result unchanged. Anything
  short of CRITICAL goes in the hand-off as the severity tally.
- **Measuring the reviewer.** Every disposition lands in a ledger;
  `node .agents/scripts/review-dispositions-report.js [--since <YYYY-MM-DD>] [--json]`
  prints its per-provider precision and false-blocker rates.

## Handoff telemetry {#handoff-telemetry}

Per-step durations, the `cause` beside `failedStep`, `attempt`, and the one
`signals.ndjson` record per run are described in `story-handoff.js --help`.
Read `cause` to branch, never `detail`; close telemetry counts handoff
attempts in its `handoff` block, apart from close's own `retries`.

## Gate output {#gate-output}

Where close writes gate output, and its push, PR-trailer, delta re-credit and
early merged-PR behaviour, are in `single-story-close.js --help`. What follows
is what an exit code means and what to do about it. A gate exiting `75` (its
full-suite lock wait expired) logs a deferred line and the close settles
`pending`; one exiting `124` (the suite outran its timeout) logs a timeout
line naming host contention — neither is reported as failing tests. A
coverage-capture exiting `76` (the consumer's capture script declared its
slice over this host's budget, so nothing ran) follows
`delivery.quality.gates.coverage.onOverBudget`, and under
`coverage.suiteOfRecord: "ci"` the credited suite — the capture or the
`test` depositor — is deferred before anything spawns (no lock, no
credit). A deferral reports the gate `deferred`, the
coverage-reading gates `skipped` (`coverage-deferred-ci`), settles the
handoff `ready` with a `coverage` field, and puts a `Coverage-deferred:
<reason>` key line in the PR body. CI's `ciRatchetCheck` job then runs
`node .agents/scripts/coverage-ratchet.js --artifact <path> --head <sha>`,
and confirm-merge holds `agent::done` until that check is green. Under the
default `block`, or `suiteOfRecord: "ci"` with no `ciRatchetCheck`, the
handoff settles `blocked` and close fails, naming the keys.
A credited suite exiting `77` (the consumer's `test` or capture script
confirmed it lost workers to host memory and no test failed) is never read
as failing tests: the handoff settles `blocked` with `reason:
host-resources`, records no credit, copies any consumer `hostResources`
counts line into the envelope and appends a `host-resources` friction
record; close logs the suite gate as `host-resources` with its own hint.
`onOverBudget` never governs it. A second `124` at the same HEAD stays
`fix-required` but points at `coverage.timeoutMs`, an exit-76 declaration
or a quieter host instead of a plain re-run.

Every full-suite run ends on `⏲ suite timings: lockWaitMs=… hostWaitMs=…
testRunMs=…`. The handoff envelope carries its credited run's figures as
top-level `lockWait` / `suiteTimings` (null when the depositor ran no suite).
The close terminal's `suiteTimings` names its `source`: `close` when close
spawned the suite, `credited-run` when it honoured the handoff's credit;
`spawns[]` lists every spawn of that run. A `lockWaitMs` large next to
`testRunMs` is serialization behind sibling suites, not a slow suite — the
cue for `delivery.execution.workloads`. The
`coverage.timeoutMs` clock starts at spawn, never in the lock queue; a suite
that writes `$MANDREL_SUITE_READY_FILE` when its tests start (after a
consumer load gate) gets a fresh bound for them, so worst-case wall is lock
wait + 2 × `timeoutMs`.
