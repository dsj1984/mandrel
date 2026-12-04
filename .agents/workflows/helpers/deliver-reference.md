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
landed in an unrelated run is simply seen as done.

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
turn, not a slow beat. Effort escalation on resume is automatic: the next beat's
`ready[]` entry for that Story carries `effort` (`high` after one prior block,
`xhigh` after two or more), which you pass as the Agent call's `effort`, and a
one-Story resume dispatches a worker for it. Only the inline fallback
(`delivery.routing.roleScopedAgents: false`, or a harness that cannot nest
spawns) keeps the operator step: raise session effort one step before resuming,
and raise effort before switching models
([effort escalation](../../docs/execution-reference.md#session-effort-and-model)).

Each beat re-probes live state: it re-resolves the graph, classifies **done**
(`agent::done` or a closed issue — including foreign blockers that landed in
another run), and derives **in-flight** from live `agent::executing` /
`agent::closing` labels. You never compute `done` or `in-flight`.

**The run ledger closes the init window, and you maintain nothing.** Until
`single-story-init.js` publishes `agent::executing`, a just-dispatched Story
still reads `agent::ready`, and an unaugmented beat would hand it out again.
`deliver-run.js` records every id it hands out in
`<tempRoot>/run-<id>/ledger.json` and seeds the next beat with it. The ledger
is additive, not authoritative — the probe unions it into the label-derived set
and filters it against live state, so an id that has gone `agent::done` drops
out. A missing or corrupt ledger costs one extra beat of the init window, never
the run. The run id is a stable digest of the Story id set, so every beat of
one run finds the same ledger; `--run-id` pins it explicitly.

**A spawn that never reached init is the ledger's one sharp edge.** If a spawn
dies before `single-story-init.js` runs, the id stays ledgered and is withheld
as in flight on every later beat — an empty `ready[]` with a non-zero
`inFlight` that reads like a healthy wait. The beat names it: every ledgered id
live state still reports as `agent::ready` appears in `stalledDispatch[]`, with
the recovery in `stalledDispatchReason` — its **own** reason, not a footprint
withhold and not a foreign lease.

It is a report, not a release: a slow init and a dead spawn look identical, and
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
change-set discipline as a spawned worker. It does not touch the acceptance
verdict owner ([`deliver-digest.md`](deliver-digest.md) § 3).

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
runs init → implement → the skeleton-scored self-eval (`acceptance-eval.js
--init`, then one scoring call) → the one `story-handoff.js` command, and
stops at its `ready` envelope with the branch pushed; **you**
own Step 3, serialized — see `/mandrel-deliver` § Closing what the workers hand back.

**The beat writes the prompt; you pass the file.** Each `ready[]` entry carries
a `promptPath` under `<tempRoot>/run-<id>/`, and that file is the whole spawn
payload: the Story id, the `workCwd` conventions, the `docsDigestPath` (null
when `project.docsContextFiles` is unset), the `checklistPath` — the
footprint-matched write-time audit checklist built from the Story's declared
`changes[]` / `references[]`, null when nothing matched, at the same
Story-scoped path `single-story-init.js` returns in its envelope — the Story's
`## Context` and `## References` sections verbatim when present, and the tail
(`acceptance-eval.js --init`, whose one `files` list goes to the verdict
owner — never let a critic re-derive the diff — then `story-handoff.js`). It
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

This executes, in order:

- `follow-up-rollup` — friction follow-ups across every Story in the run
  (files issues when auto-file is on; posts `follow-ups`).
- `epic-close` — **reports** which of the run's container Epics its land tails
  left closed and which are still open. **Read-only** — the last Story's own
  land tail already derived the container from a complete child set.

**The audit roster is opt-in** (Story #5343). Add `--audit-roster` and the run
also selects cross-Story audit lenses over the combined landed tip and posts
`plan-run-audit-roster` on the primary Story — and the host MUST then walk
every listed lens against the combined diff, one `auditor` sub-agent per lens.
That walk is expensive, so **the operator asks for it** — exactly as for the
pre-mortem plan critic. Without the flag no roster comment is posted and no
auditor is spawned.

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

## Ceremony (profiles + two scopes)

The ceremony rule is digest § 3: `delivery.routing.ceremonyProfile` alone names
the acceptance verdict owner; the change level derived from the Story's own
diff selects **review depth**.

| Profile | Acceptance verdict owner | When to use |
| --- | --- | --- |
| `minimal` | Inline self-eval | Tiny trusted N=1 Stories |
| `standard` | Inline self-eval | Default |
| `strict` | Fresh-context critic | High-assurance / regulated surfaces |

| Scope | What runs | Mechanism |
| --- | --- | --- |
| **Per-Story (always)** | Gates, branch discipline, close-and-land | `deliver-story` / `single-story-close` |
| **Per-Story (profile)** | Acceptance verdict owner (the rule: digest § 3) | `ceremony-routing.js` |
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

## Close-out audit {#closeout-audit}

`deliver-recover.js` names the next command for one stranded Story;
`closeout-audit.js` finds every landed Story whose close-out did not finish.
It checks each Story whose `story-<id>` PR merged in the last 24 hours
(`--since-hours <n>`), or exactly the ids passed with `--story`. For each
Story it reports `story-state`, `board-status`, `remote-branch`,
`local-branch`, `worktree` and `scratch` as `ok`, `drift` or `unknown`, each
with one line of evidence and the command that fixes it. It is a dry run by
default. `--execute` repairs each drift through the seam that already owns
it: confirm-merge goes first, then the status resync, the branch delete, the
protected sweeps and the per-Story temp purge. All repairs run under the
sweep lock, and the audit re-probes after them. A row stays drifted, with
its reason, when a seam refuses (dirty tree, unpushed work, the running
tree). An `unknown` row is never repaired. Exit 0 means nothing remains
drifted, 2 means drift remains, and 1 means the audit could not run. With
`--json`, stdout carries one `closeout-audit` envelope.

## Preflight (before close) {#preflight}

Digest § 5 states the rule: `story-handoff.js` runs, after the base merge
and before the credited suite run, close's own `typecheck`, `lint` and
`format` gates, `quality-preview.js --changed-since origin/<baseBranch>
--crap-floor`, then the shipped standalone ratchets CI's `baselines` job runs —
`check-dead-exports.js` (default and `--production`), `check-arch-cycles.js`
and `check-cyclomatic.js` — in the worktree. It runs **before** the credited
run because a fix commit afterwards would void that run's credit.

- **The fast lane runs first.** Each `delivery.handoff.firstChecks` entry,
  in config order, then close's independent baseline compare
  (`check-baselines`, scoring committed rows, so under admitted lanes it waits
  for the overlapped duplication re-score to join; the first checks run beside
  that scan). A finding there settles `fix-required` naming the check and
  quoting its failure rows, and none of typecheck, lint, format,
  quality-preview, the ratchets or the held review starts; `--report-all`
  lists it and runs the rest. A clean lane runs the checks below; the held
  review starts only once all of them are clean.
- **One pass, every finding.** After the fast lane, every check runs, even
  after a finding. Any finding settles one `fix-required` whose `detail` lists
  each finding on its
  own line, in check order, and whose `findings[]` carries `{ check, detail,
  evidencePath }` per failing check; the envelope's `evidencePath` is the
  first one's in check order. No suite runs before the credited run. Only a
  fully clean preflight is skipped on a re-run at the same HEAD.
- **Serial by default; admitted lanes per host.** With
  `delivery.execution.preflightConcurrency` at `1` (the default) the checks
  run one after another, exactly as before. A host that can afford overlap
  sets a higher value in its `.agentrc.local.json` (copied into every
  worktree); a host with no overlay, such as a cloud session, stays serial.
  Above 1 the step runs one **base lane**, which takes every check in order
  unadmitted, and up to N − 1 **admitted lanes**. An admitted lane takes only
  a deposited check whose gate close runs in its independent bucket
  (`isIndependentGate`: today `typecheck`, `lint` and `format`, never
  `quality-preview` or a ratchet), admits it through `withSuiteAdmission`
  under close's argv for that gate with no wait, and runs it inside the
  reservation. A miss (exit 75 or 78) hands the check back to the base lane
  in order, records no finding and retires that lane; a check that throws
  once admitted is not a miss and fails the step as it would serially. No
  lane aborts another. The step result gains
  `concurrency: { requested, admitted }`, and each passed deposit missing
  from the evidence store afterwards is re-recorded with close's command
  hash. Suite admission off
  (`fullSuiteLock: false`, `MANDREL_FULL_SUITE_LOCK=0`) or an inherited
  suite reservation keeps the step serial, with one progress line naming
  why.
- **Ratchets your lint runs.** A ratchet listed in
  `delivery.quality.ratchets.coveredByLint` is skipped (`⏭ <key> covered by
  lint`) only once this pass's whole-tree `lint` exited 0, run or credited
  from fresh evidence; a failing lint spawns no covered ratchet, and an
  absent or changed-file-scoped lint covers nothing.
- **Ratchets CI runs.** A ratchet listed in
  `delivery.quality.ratchets.coveredByCi` never spawns (`⏭ <key> covered by
  CI`), whatever this pass's lint did; it is reported as skipped, never
  clean, and wins over `coveredByLint`. Use it when a required CI job, not
  the lint command, runs the ratchet.
- **Typecheck, lint and format are close's credit.** The handoff takes the
  entries from close's `buildDefaultGates` (same config, base branch,
  worktree and evidence root) and runs them through `evidence-gate.js
  --standalone --gate <name>`, so each pass lands in close's evidence store
  keyed to the post-merge HEAD and tree, with close's command hash. A
  disabled gate (`project.commands.typecheck: null`, or `formatCheck`)
  deposits nothing; `format` runs the argv close's runner scopes to the
  changed files and deposits nothing when that scoping skips it. Close on
  the handed-off HEAD skips each as `evidence-match`, and a consumer
  `pre-push` hook running the same argv through `evidence-gate.js --gate
  typecheck` replays the deposit. A baselines-only seat commit re-keys the
  `lint` and `typecheck` records to the seated HEAD (handoff state
  `preflightCredits`); `format` is not carried (its argv names the changed
  files). Any other commit, or a close-time base move, re-runs them.
- **Why.** Close runs typecheck, lint and the maintainability half of the
  preview (`quality-preview-mi`), but a regression found there still costs a
  close round-trip, and a type error found after the suite costs the whole
  lock-plus-suite phase. Seconds of preflight in the worktree is cheaper than
  either.
- **The CRAP half never captures.** It scores a fresh coverage artifact
  when one matches the tree and triggers no capture of its own. With none,
  `--crap-floor` scores every method at full coverage, where CRAP equals
  cyclomatic complexity — the lowest score any test can reach — and reports
  only a baselined method whose complexity exceeds its baseline CRAP beyond
  the tolerance, or a new method whose complexity exceeds
  `newMethodCeiling`. Such a finding settles `fix-required` with cause
  `crap-floor` before the suite, naming each method; lower its complexity,
  or re-run at the same HEAD to accept the rise (handoff state
  `crapFloorHead`), which the post-capture gate and a `baseline-refresh:` row
  rewrite then judge. A new commit judges the floor again. `--only mi` runs
  the maintainability half alone.
- **Ratchets run only when seeded.** Each runs only when its committed
  baseline (`baselines/dead-exports.json`, `dead-exports-production.json`,
  `arch-cycles.json`, `cyclomatic.json`) exists, and is judged by its exit
  code and `(gate fail)` line; the finding names the offending `+` / `!`
  rows. Close does not run them — CI stays their backstop.
- **Findings quote their rows.** A non-ratchet finding (lint, format,
  quality-preview) quotes the failing lint, biome or guard lines it parsed —
  at most 10, via `lib/failure-rows.js` — and falls back to the bare
  `<key> finding` text when none parse. A baselines finding, at post-capture
  or close, names its regressed rows and the kind's diff-scoped remedy
  command from the `check-baselines --format text` report.
- **Close stays authoritative.** Its `quality-preview-crap` gate scores a
  fresh capture after `coverage-capture`; a preflight pass never skips it.
  The handoff's post-capture step (§ Credited run) runs that gate early too.
- **Ad-hoc read of the checks registry.** `node .agents/scripts/diagnose.js
  --scope all` runs the `lib/checks/` registry read-only and prints its
  findings, outside any run.

## Credited run (situational) {#credited-run}

Digest § 5 states the rule and both invocations; this is what surrounds them.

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
- **Predicted skip.** With `incrementalCoverage.skipWhenUnchanged` on and no
  changed file under `crap.targetDirs`, the capture would run nothing, so
  the shared predicate (`resolveCreditedDepositor`, `skipBranch: true`)
  picks the `test` depositor for both close and the handoff. A `no changed
  files … — skipping capture` line is never credit. On this branch the
  depositor is scoped: with `project.commands.testChanged` set, the handoff
  runs `evidence-gate.js … --gate test --changed-since <merge-base> --
  <testChanged>` and close registers the same run as its `test` gate, keyed
  on `git merge-base origin/<baseBranch> HEAD` (substituted for a literal
  `$MANDREL_CHANGED_SINCE` and set in the env). A green run credits close's
  full-suite `test` identity with `scope: delta`, so close at that HEAD skips
  the gate and the base-moved delta re-credit still applies. Unset
  `testChanged` or an unreadable merge-base falls back to the full
  `project.commands.test`, logging which reason applied. An exit 76 from any
  `test` form settles by `coverage.onOverBudget`, as the capture's does.
  Under `coverage.suiteOfRecord: "ci"` none of this runs: the `test`
  depositor is deferred to CI like the capture (no lock, no credit, the
  `Coverage-deferred:` marker), after the changed-tests guard when
  `testChanged` is set.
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
- **Redraft rounds.** Run the scoped projects for the roots you changed plus
  `verify[]`, not the whole suite; only the one run needs credit.
- **Seating new rows (`--seat-missing`).** Close fails a Story whose own
  new files or methods have no baseline row, so `story-handoff.js` seats them
  in `<workCwd>`, in two steps. `seat-static`, after the base merge and
  before preflight, runs
  `node .agents/scripts/update-maintainability-baseline.js --seat-missing`
  (MI is static, so it voids no credit) unless the MI gate is disabled.
  `seat`, after the credited capture, runs
  `node .agents/scripts/update-crap-baseline.js --seat-missing` (CRAP gate
  on) and `node .agents/scripts/update-coverage-baseline.js --seat-missing`
  (capture depositor with the coverage gate on; never on the `test` path or
  under a coverage deferral). Each scores the files changed since the
  `origin/<baseBranch>` merge-base — after the base merge that is the base
  tip, so a file only the merge brought in is never seated — and writes
  **only** rows whose key (path, or path and method for CRAP) is absent:
  every existing row stays byte-identical, including rows whose scores moved
  (re-scoring stays close's auto-refresh). It prints `seated: N`; `seated: 0`
  writes nothing. Each step commits its rows as `chore(baselines):
  baseline-refresh: seat rows for new methods (refs #<id>)` and skips at an
  unchanged HEAD on a re-run.
- **Seat refusals.** The CRAP and coverage seats exit non-zero and write
  nothing unless a coverage-capture stamp is fresh for the tree; the CRAP
  seat also needs method resolution over the in-scope files at exactly
  100% — a lower rate means the artifact's coordinates predate the tree. The
  refusal names the fix: re-run the digest § 5 capture, then seat. A changed
  file the fresh artifact did not measure is named in the coverage seat's
  log and never seated at 0%.
- **Step env (`MANDREL_HANDOFF_STEP`).** Every child the handoff spawns gets
  `MANDREL_HANDOFF_STEP` set to the running step (`base-merge`,
  `seat-static`, `preflight`, `credited-run`, `seat`, `post-capture`,
  `push`), layered over any inherited value. It is the one contract a
  consumer check keys on to downgrade a missing baseline row for change-set
  files during `preflight`, before the seat can write it; stale and extra
  rows stay the consumer's to keep fatal.
- **Post-seat checks (`delivery.handoff.postSeatChecks`).** After close's
  post-capture gates pass, the handoff runs each declared `{ cmd, args }` in
  `<workCwd>` without a shell, with `MANDREL_HANDOFF_STEP=post-capture`; a
  non-zero exit is `fix-required` naming the check, and nothing is pushed.
  While any is declared, preflight runs close's `lint` argv bare and holds
  its credit: a baselines-only seat commit re-keys it, any other commit drops
  it, and the one `lint` pass record is written only once every post-seat
  check passed at HEAD. Under a coverage deferral the checks are skipped and
  no `lint` record is written, so close runs lint itself. A preflight
  downgrade is sound only with the re-asserting check declared here.
- **Duplication re-score.** After the base merge and before preflight, the
  handoff runs close's own duplication re-score (`duplication-rescore` in
  `steps[]`) over the same scope close uses, and commits any moved row with
  close's **untagged** subject — never `baseline-refresh:`, which would let
  refresh-ack launder the rise. It precedes every credit, so its commit voids
  no lint/format credit, `test` credit or capture stamp, and close's re-score
  over the same tree and base reports `unchanged`. Best-effort: a failed scan
  or refused commit settles `error` and the run continues; close's re-score
  stays authoritative. A re-run at the HEAD it settled skips it. When
  preflight lanes are admitted (`delivery.execution.preflightConcurrency`
  above 1, suite admission on, not inside a suite reservation, not
  `--report-all`), the re-score scan instead overlaps preflight: it writes
  nothing while the checks run, and a moved row is committed at a join
  before the independent baseline compare, which then scores the new HEAD.
  The commit touches only the duplication baseline, so the preflight credits,
  a held lint and the static-seat marker re-key onto it. `steps[]` lists
  `duplication-rescore` just before `preflight`, with
  `concurrentWith: "preflight"` and its own scan time as `durationMs`.
- **Post-capture checks.** After depositor and seat, the handoff runs close's
  `quality-preview-crap` entry — only when the depositor is
  `coverage-capture`, so a project with no capture keeps its CRAP behaviour —
  and every registered `check-baselines` entry (`single`, or `independent`
  plus `coverage`), each with close's argv and env (`BASELINE_REF`). A
  non-zero exit is `fix-required` naming the gate and its kinds, with the log
  as evidence (a duplication-scoring entry also lists each row raised over
  `BASELINE_REF`, base → head, with the re-score's clone partners); nothing is pushed. They are pure scoring: no lock, no suite,
  no evidence, so close re-scores them. A re-run at a credited, unchanged
  HEAD skips them.
- **Seat order vs credit.** Neither capture-stamp digest reads
  `baselines/`, so a baseline-JSON-only seat commit leaves it fresh and the
  capture credit stands. The evidence-gate `test` credit is keyed on the tree, so on that
  path the handoff seats first — MI is static and needs no coverage — then
  runs the suite.

**Findings in one run.** Without a fresh coverage artifact the preflight CRAP
preview prints one `crap-coverage-not-fresh` line and passes. Seat-static also
prunes the CRAP rows of change-set methods that no longer exist. Post-capture
runs every coverage-reading gate and post-seat check, then lists every finding
in one `fix-required`. `story-handoff.js --report-all` lists every preflight
and post-capture finding the same way, always ends `fix-required`, and spawns
no suite, records no credit, seats, commits and pushes nothing, and runs no
review; post-seat checks wait for a real run, because it seats nothing.

## Held review at hand-off {#held-review}

The one home of this rule; the digest and the worker contract point here.
`story-handoff.js` starts the Story-scope code review once the whole
preflight is clean, before the credited run (and before a `test`-depositor
seat, whose generated-only commit keeps the digest), so it runs alongside
the suite, and awaits it after the push, skipping the computation when a
deposit already matches the diff digest. A preflight finding starts no
review: its fix changes the diff, so that review would be thrown away, and
the Story's exhaustive first pass is spent on a diff every static check
passed. A precheck refusal, a base merge that does not settle (conflict,
failed fetch, missing merge driver) or any stop before preflight starts no
review either. The envelope's `reviewMs` sits beside the run's
`suiteTimings`. The same computation stands alone for a manual re-run:

```bash
node <main-repo>/.agents/scripts/story-review-compute.js --story <storyId> --cwd <workCwd>
```

- **What it does.** It runs close's own review computation (the configured
  provider chain) against `origin/<baseBranch>...story-<id>`, posts nothing,
  takes no full-suite lock, and writes
  `temp/orchestration/story-review-<id>.json` beside the terminal envelope,
  keyed on the **diff digest**: sha256 of the three-dot diff less every
  section the reviewer sees stubbed — `linguist-generated`, `baselines/*.json`
  and configured gate `baselinePath`s, lockfiles, and agentRoot files whose
  head blob equals the installed package's (a failed lookup keeps its class),
  every `index` line dropped and every hunk header reduced to a bare `@@`
  (offsets and function-context trailer gone) — `git patch-id --stable`'s
  sameness. Every `+`, `-`, context, path and mode line still counts, so a
  change a reviewer could see moves it; the reviewer itself still gets the
  unreduced diff. It never stops the handoff on a provider throw — the step reports
  `error` and close computes the review itself.
- **A CRITICAL is the worker's to fix.** The handoff settles `fix-required`
  naming the deposit. On a first run it never cuts preflight short: every
  check runs to its own result. One that has landed before the credited run
  would begin stops the handoff there — no `test`-depositor seat, no run, no
  full-suite lock, no credit, no push. One that lands while the run is in
  flight aborts it (the SIGTERM a Ctrl-C sends; the child frees the
  full-suite lock), records no credit and pushes nothing; a CRITICAL after the
  run still settles after the push. Any earlier stop still awaits the review
  and appends its result to `steps[]` once, so no provider is orphaned and one
  envelope carries both findings, each with its own evidence path. A review
  that blocks outranks the first stop; a review CRITICAL beside another
  fixable stop **leads** it: `failedStep` is `review`, `cause`
  `review-critical`, `reviewRound` is set, and `detail` lists the open
  CRITICALs before `also: <step>: <its finding>`, so the round it spent is
  one the worker saw. A review `error` never blocks. Fix, commit, and re-run
  the handoff.
- **The fix is retried review-first.** When the previous run (its state file
  holds `{ state, envelope }`) stopped on `review-critical` and its preflight
  had passed at that run's head, the next run merges the base, then awaits
  the held review before the duplication re-score, the static seat and
  preflight. Still CRITICAL → it settles at once and lists every step it did
  not run as `skipped` (`review-first retry: held review still CRITICAL`).
  Clean → it continues as a normal handoff, and close adopts the deposit. Any
  other prior stop, no state file, and `--report-all` run as before.
- **The round cap is script-enforced.** A *CRITICAL round* is a run in
  `story-review-history-<id>.json` holding a CRITICAL that is not
  `unverified`, not `ungrounded`, not overridden, and not one its installed
  deterministic checker verifies: a `comment-cites-ticket` finding with every
  location in a file `check-comment-citations.js` reads, in a run where that
  checker ran (pass or fail, never error) — installed by listing it in
  `delivery.handoff.firstChecks`; an adopted deposit adds no run. A run whose surviving CRITICALs are all
  checker-backed settles `fix-required` naming the checker, never
  `review-cap`. When the review settles CRITICAL, the envelope (and the
  handoff telemetry record) carries `reviewRound: { round, cap, persistent,
  ceiling }`: `cap` is `delivery.acceptanceEval.maxRounds` read by the
  acceptance gate's own rule (below 1 counts as 1), `persistent` the most
  counted runs one still-open CRITICAL survived (at least 1), and `ceiling`
  is `2 × cap`. A run counts as a **surviving** CRITICAL only with evidence it
  is still there: the reviewer raised it again at an overlapping location
  (same id, a shared file within 10 lines), or a recheck voter answered
  `confirmed` for a carried one. A same-id finding at a non-overlapping
  location starts its own count; a carried one whose recheck ended
  `uncertain` or `errored` (an errored voter is retried once) still settles
  `fix-required` but adds nothing; and one re-opened after settling `fixed`
  or `refuted` counts from the re-opening run. The handoff settles `blocked`
  (cause `review-cap`) when **one CRITICAL survives `cap` runs** — the worker's
  fixes are not removing it — or when the CRITICAL rounds reach the
  **ceiling**, so rounds that each find something new still stop. It flips
  `agent::blocked` and posts a `friction` comment naming the trigger, then
  each open CRITICAL's title, a finding family once. The cap is
  checked only on a CRITICAL,
  so once an operator clears the block a fix that reviews clean hands off.
  Anything else goes in the hand-off as the severity tally.
- **Close adopts, else computes — and deposits.** When the deposit's digest
  equals the digest of the diff at close's held-review start, close starts no
  review and posts the deposit after PR-open. A base-sync merge that moves
  only offsets or `index` lines, or a seat commit that writes only generated
  baselines, keeps the deposit; a commit that changes a reviewed line does
  not, and close reviews as it would without one. Close deposits every
  non-degraded review it computes, keyed on the SHA it reviewed: the held
  review when it settles (posted or discarded alike) and the serial post-PR
  review before it posts — so a retry on the same diff adopts it. A degraded
  result is never deposited, and a failed write is one `REVIEW` warning. The
  CRITICAL halt and `--override-review-block` apply to an adopted result
  unchanged.
- **A deposit close never adopts is posted at land.** A Story landed without
  close (push plus confirm-merge, or the boot sweep) gets the deposit matching
  its merged head posted by the land tail before the temp purge, else an
  `Unreviewed` marker naming `no-deposit` or `stale-deposit`, and a
  `review-recorded-at-land` friction signal.
- **Measuring the reviewer.** Every disposition lands in a ledger;
  `node .agents/scripts/review-dispositions-report.js [--since <YYYY-MM-DD>] [--json]`
  prints its per-provider precision and false-blocker rates.

## Handoff telemetry {#handoff-telemetry}

Every `steps[]` entry carries `durationMs` (the review's is `reviewMs`); a
skip that reuses a result already recorded for this HEAD adds
`skippedByCredit: true`. A stopped envelope names a `cause` from a closed set
beside `failedStep`, and every envelope an `attempt` (`null` on a failed
read). After the state write, each run appends one record to the Story's
`signals.ndjson` (`phase: handoff`, `emitter.tool: story-handoff`): a `retry`
when refused, a `trace` when ready. A step that throws settles
`fix-required` with cause `other`, so the run still writes both. Details
carry step names, durations and the cause — never a file path. Close telemetry counts them in its `handoff`
block, apart from close's own `retries`. Best-effort: a failed write never
changes the status or exit code.

## Gate output {#gate-output}

Close writes gate lines to `temp/orchestration/close-gates-<storyId>.log` and
reports a one-line digest on success; a failed gate replays its tail inline.
`AGENT_LOG_LEVEL=verbose` restores live streaming. A gate exiting `75` (its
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

The close terminal's `pushOutcome` (also on the close result) reads its
`phaseDurations.push`: `pushed`, or `skipped-already-at-head` when origin
already held the Story-branch tip, so no `git push` (and no `pre-push`) ran.
`--skip-validation` always pushes; an unreadable tip or `ls-remote` pushes.

**Delta re-credit after a base move.** When close's base sync merged
incoming paths (`BASE MOVED`), the `test` gate is the suite gate, the
pre-sync head holds `test` credit and `project.commands.testChanged` is set,
close runs that command instead of the full suite, with the pre-sync head in
`MANDREL_CHANGED_SINCE`, under the full-suite lock. Its log and progress line
read `test (delta since <sha12>, <n> incoming path(s))`; a green run deposits
`test` evidence for the merged tree (`scope: delta`, `since: <sha>`) under
the full-suite identity, so a re-close is credited, and a red one fails the
close like a red full run. An incoming coverage-config file or Story file,
no credit, no command, or coverage-capture running the suite logs
`test delta re-credit not eligible (<reason>)` and runs the full suite — the
same delta rules as the coverage capture's own delta refresh.

**PR-body trailers.** Close appends each git trailer named in
`delivery.pullRequest.bodyTrailers` (last branch commit carrying it wins) to
the PR body it opens; workers record one with `git commit --trailer`.

**Early merged-PR probe.** Before any sync or gate, close reads the head's
pull requests; a merged one whose head every surviving branch tip equals
short-circuits to the land tail instead of re-validating landed work.
