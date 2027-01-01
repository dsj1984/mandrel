---
description: >-
  On-demand reference for the delivery path: id ranges, multi-Story sequencing
  edge cases, how the handoff works inside, the merge wait and the container-Epic
  rollup. Read a section only when a delivery file sends you to it.
---

# /mandrel-deliver — reference appendix (on-demand)

Nothing here is a new MUST. The steps are in
[`deliver-story.md`](deliver-story.md) and, for several Stories,
[`deliver-run.md`](deliver-run.md).

## Ranges (`4922 - 4926`) {#ranges}

A contiguous span is a first-class id shape — `/mandrel-deliver 4922 - 4926`
means exactly the five ids in it.

**Pass the span through; never expand it by hand.** Every id-list flag on the
delivery path takes range tokens — `resolve-stories.js --ids`,
`deliver-run.js --stories` and `--handoff`. Normalize the operator's spacing away and hand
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

## Sequencing edge cases (`deliver-run.js`) {#sequencing}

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

**Explaining an unfilled slot.** Peek at what comes next:

```bash
node .agents/scripts/deliver-run.js --stories <id,id,...> --peek
```

It reads the run's ledger, changes nothing, and exits with the code the real
command would. Its envelope is the scheduling half: `ready`, `inFlight`,
`capPrecedence`, `inFlightReservation`, `footprintGuard`, `foreignHeld`,
`blocked` and `wedged`. Pass the run's `--run-id`, `--concurrency` and
`--cloud-workers` when the run carries them. It takes no `--handoff`.

**A spawn that never reached init is the ledger's one sharp edge.** It stays
withheld as in flight — an empty `ready[]` with a non-zero `inFlight` that reads
like a healthy wait — and only `stalledDispatch[]` names it. It is a report, not
a release: a slow init and a dead spawn look identical, and auto-releasing would
re-dispatch a live Story onto its own branch. So the operator owns the call:
confirm no worker is running, remove the id from `dispatched` in
`<tempRoot>/run-<id>/ledger.json` (deleting the file works too, at the cost of
reopening the init window for the rest), and go on with `--run-id <id>` so the
same run directory is reused. A missing or corrupt ledger costs one extra pass
through the init window, never the run.

**Cross-run de-confliction is automatic.** A Story another operator is
delivering is withheld with no bookkeeping: the probe reads the Story's assignee
lease and, when it belongs to a different operator, reports the Story in
`foreignHeld: [{ id, holder }]` (with `foreignHeldReason`). That is not a
failure or a wedge — this run picks the Story up once their lease clears. Init
is the backstop: it refuses a Story already labelled `agent::executing`, or one
whose lease a different operator holds, unless you pass `--steal`.
Assignee-based withholding needs `github.operatorHandle` set (in
`.agentrc.local.json`); without it the probe logs a warning and leans on init's
lease refusal alone.

**Overlapping footprints are reserved.** A Story sharing a **concrete** path
with a still-implementing Story is withheld and named in the peek's
`inFlightReservation: { available, withheld: [{ id, blockedBy, reason, source,
paths }], note }`, where `reason` is `in-flight-earlier-beat` or
`foreign-lease`. Like `foreignHeld` this is neither a failure nor a wedge — the
Story re-admits automatically once its blocker leaves the in-flight set. A
**glob** footprint (or the UNKNOWN sentinel for an unparseable body) reserves
nothing for later; it still serializes the Stories it is considered beside.

**Same-moment skips are reported too**, in the peek's `footprintGuard: { mode,
withheld, advisory, note }`. Every entry in **either** report carries the
colliding `paths` and one `source` tag, `declared-overlap`: both Stories'
`changes[]` named the path, or one declared a glob. `changes[]` is the only
evidence a collision is scored against.

**`delivery.deliverRunner.footprintGuard`** selects what a collision does:

| Mode | Effect |
| --- | --- |
| `enforce` (default) | A collision withholds the Story. Keep this unless you have a reason — the guard encodes delivery-time-only knowledge (open implementation windows, foreign leases, ground moved since planning) no `depends_on` edge can carry. |
| `advisory` | Collisions are still **detected** and listed in `footprintGuard.advisory`, but never withhold; dispatch follows the declared `depends_on` edges alone. A throughput trade for a run whose ordering is fully declared. |

### Resuming a run that stopped on a block {#resume-blocked}

Read the friction comment with `gh issue view <id> --comments`, and resume only once the operator
has unblocked it:
`node .agents/scripts/update-ticket-state.js --ticket <id> --state agent::ready`.
A resumed Story runs like any other. Do not apply the `sessionTitle` that
command prints: it names one Story, and the next beat titles the run.

## Operator-merge implies no-wait

`--no-auto-merge` and `delivery.ci.autoMerge: "strict"` leave the PR
deliberately un-armed: there is nothing for close to land, so the Story rests
at `agent::closing` for the human merge and is **not** flipped to
`agent::blocked` — `--wait-merge` does not override this, because the operator
owning the merge is a decision to respect, not a fault to report. A genuine
*arm failure* is the opposite case: nobody chose it, so close still waits and
still blocks.

## Container-Epic rollup (every N)

`epic-rollup.js` derives a container Epic's state from its children at
**every edge that changes a child's state** — the `agent::executing` flip in
`single-story-init.js`, the post-land tail (the tail's `epicRollup` step), and
`plan-persist`'s supersede close (`supersede.epicRollup`) — so it holds at
**N=1** as at N>1.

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
  whose body checklist names the Story (no per-Epic native read), and at init
  it ends the rollup with no scan: landing still finds such an Epic. Only a
  degraded lookup reads every scanned Epic's native children. Children are the body checklist **union** the native
  sub-issue edges — the same reader `/mandrel-deliver`'s expansion uses.
- A checklist row citing an id that resolves to nothing is **dropped with a
  warning** when the native read succeeded; an unresolvable *native* edge
  still fails the read. An Epic-typed child is refused by name
  (`epic-typed-child`) and neither blocks nor advances the parent.
- Every step is best-effort and never throws: a stale container costs
  tidiness, not a landed Story's envelope.

## How the handoff works {#handoff}

The one home of this material: `story-handoff.js --help` says how to call it,
and every other delivery file points here. `steps[]` in the envelope names each
step, in this order:

1. **Precheck.** The Story branch is checked out and committed, the Story body
   is readable, the base is the one init started from, a light receipt is still
   small ([§ Light scope](#light-scope)) and the app check is answered.
2. **`base-merge`** merges `origin/<baseBranch>` ahead of every check, so
   close's own sync finds nothing to do. A conflict only in `baselines/*.json`
   resolves itself.
3. **`seat-static`** drops the CRAP rows of methods the change removed, and
   **`restore-banked`** puts back baseline rows an earlier round banked and this
   one needs.
4. **`preflight`**, then **`bank-lower-baselines`** ([§ Preflight](#preflight)).
5. **`verify`** runs the scoped `verify[]` entries ([§ Verify and
   acceptance](#verify)).
6. **`credited-run`**, the one full suite ([§ Credited run](#credited-run)).
7. **`seat`** writes the missing CRAP and coverage rows of changed files, and
   **`post-capture`** judges the committed rows, then each
   `delivery.handoff.postSeatChecks` entry.
8. **`push`** pushes `story-<id>` and confirms the remote ref equals HEAD.
9. **`review`** awaits the held review ([§ Held review](#held-review)).

**What a re-run costs.** Each check keeps its last pass under a digest of the
content it read and a hash of its command. A pass holds as long as both match,
whatever commit is checked out, so a re-run repeats only what your fix touched.
A commit of baseline rows alone voids nothing but `post-capture`, which always
judges the committed rows. An envelope you lost is the `envelope` of
`temp/orchestration/story-handoff-<id>.json`.

**What close trusts.** Close runs no gate of its own. It trusts a `ready`
handoff over the same content, base branch and gate settings. It leaves a clean
base merge on top of one to the base's required CI checks, when it has any. For
any other branch it runs this same handoff itself.

**Findings in one run.** `story-handoff.js --report-all` lists every preflight,
`verify[]` and post-capture finding in one `fix-required`. It spawns no suite
and records, seats, commits and pushes nothing. Post-seat checks wait for a
real run.

**Telemetry.** Branch on `cause`, never on `detail`. Every run appends one
`phase: handoff` record to the Story's `signals.ndjson`.

### Light scope {#light-scope}

A Story whose body carries `<!-- light-receipt -->` has its committed diff
against `origin/<baseBranch>` measured on every run, before anything else is
paid for. The limits are `LIGHT_DIFF_CEILINGS`: 1000 added implementation
lines, 5000 lines added and deleted, and 15 implementation files. Tests, docs,
`**/*.md`, `baselines/**` and lockfiles do not count towards them, because the
framework itself asks for those. Every changed path, those included, is matched
against the refusing sensitive classes. Over a limit, on such a path or
unreadable, the run pushes the branch and ends `blocked` with cause
`light-scope`.

### Preflight {#preflight}

Preflight runs before the suite because a source fix afterwards would void the
suite's credit. A fast lane goes first: the test-weakening scan, each
`delivery.handoff.firstChecks` entry, then the baseline compare. A finding
there stops the run. After it come `typecheck`, `lint` and `format`, the
quality preview and each ratchet with a committed baseline; they all run, and
one `fix-required` lists every finding.

- **A baselines finding** names its regressed rows and the kind's diff-scoped
  remedy command. Run that, not a whole-tree refresh, and follow
  [`gates-and-baselines`](../../skills/core/gates-and-baselines/SKILL.md).
- **A `test-weakening` finding** names the test file and its kind: `skipped` (a
  skip, todo, only or commented-out test was added), `deleted` (the file went
  while its source stayed) or `stripped` (it lost assertions). Restore the
  test, or add `Test-weakening: <path> — <reason>` to a branch commit when the
  Spec sanctions it.
- **A `format` finding** names `project.commands.formatWrite`. Run it on the
  files you changed and commit: the handoff never reformats.
- **A `crap-floor` finding** names each method. Lower its complexity, or re-run
  at the same HEAD to accept the rise, which `post-capture` then judges.
- **A duplication finding** names each file, its duplicated lines and the files
  it shares them with. Share the code; or accept the rise with a
  `Baseline-refresh: duplication` line in a commit body, which covers the rises
  present at that commit only.
- **A banked row can come back.** After a clean preflight one
  `baseline-refresh:` commit banks what the branch lowered (context budget,
  dead exports, cyclomatic). A later round that needs a row gets it back, up to
  the base branch's. Never edit those files by hand to get past a round; a row
  worse than the base is a real finding.
- **Ratchets your lint or CI already runs** and extra preflight lanes are
  configuration: `quality.ratchets.coveredByLint`, `coveredByCi` and
  `execution.preflightConcurrency` in
  [`configuration.md`](../../docs/configuration.md).

### Verify and acceptance {#verify}

- **`verify[]`.** Every scoped entry runs in the worktree, ten minutes each,
  with credential-named variables removed; one `fix-required` names every
  failure. A full-suite entry is covered by the credited run and a `manual:`
  one is skipped. An entry naming a test path that does not exist fails.
- **Waiver.** `Verify-waiver: <command> — <reason>` in a branch commit body
  skips that entry. Without a reason it waives nothing. The envelope lists the
  waivers and the reviewer reads each as a claim.
- **`acceptance[]`.** The worker does not grade its own work: beside the bug
  review, one fresh read-only call judges the whole change against every item,
  given the criteria, the refs and the waivers, never the worker's account. An
  unmet item is a CRITICAL naming it. Fix the gap; an item that is itself wrong
  is the operator's to reword or override. After a reword, run the handoff
  again: it reviews even an unchanged diff, and once every current item is
  judged, the CRITICAL on the old wording settles as withdrawn and counts
  towards no round limit.
- **No verdict** (a missing review CLI, a quota) is a recorded degradation
  under `delivery.codeReview.onNoVerdict`.

### Credited run {#credited-run}

One full suite is the evidence for the whole delivery, and one predicate picks
what runs it: is the coverage or CRAP gate on **and** a `captureScript` set?

- **Yes** →
  `node <main-repo>/.agents/scripts/coverage-capture.js --cwd <workCwd>`,
  behind the full-suite lock. Signal: `Wrote content-digest capture stamp`.
- **No**, or `incrementalCoverage.skipWhenUnchanged` is on and no changed file
  sits under `crap.targetDirs` →
  `node <main-repo>/.agents/scripts/evidence-gate.js --standalone --scope-id
  <storyId> --gate test --worktree <workCwd> -- npm test` (the
  `project.commands.testChanged` run when set and nothing scorable changed).
  Signal: `✓ test passed`.

Credit is read from that **output**, not the exit code: no signal deposits
nothing, and a `no changed files … — skipping capture` line is not credit.
Under `coverage.suiteOfRecord: "ci"` neither runs and CI owns the suite
([configuration](../../docs/configuration.md)).

- **Runner shapes.** A bare `npm test` earns the `test` credit **only** where
  the project's test script routes through mandrel's own runner, which prints
  the outcome. On any other runner silence means no credit.
- **What spends the credit.** The capture's stamp covers every suite input:
  all tracked and dirty paths but `baselines/` and the coverage directory. Any
  other later change makes the next handoff capture again. With
  `coverage.ownFixDeltaMaxFiles` at `N >= 1` and `captureScope: affected`, a
  fix touching at most `N` suite inputs re-measures only its delta; a shape
  that does not qualify logs `delta refresh not eligible (own-fix: …)`. Rows
  outside the delta can go stale, so compare with full captures before raising
  the cap.
- **Between handoffs.** Run the scoped projects for the roots you changed, not
  the whole suite.
- **A seat refusal** means no capture stamp is fresh for the tree, or the
  artifact's coordinates predate it: re-run the capture above, then the
  handoff.
- **A consumer check that sees a missing row** keys on `MANDREL_HANDOFF_STEP`;
  the contract is in
  [`configuration.md`](../../docs/configuration.md#deliveryhandoffpostseatchecks--the-seat-order-and-the-step-env).

### Held review {#held-review}

The Story review starts once the whole preflight is clean, runs beside the
suite, and is awaited after the push. A Story's first review is always
**deep**. A later round takes its depth from its own diff (`review-depth.js`):
the derived level is deep on a sensitive `audit-rules.json` path, else set by
size. No ticket or dispatch mode moves it.

- **A CRITICAL is the worker's to fix.** It aborts a running suite and settles
  `fix-required` with every other finding. Fix, commit, re-run: the next review
  starts beside preflight, and a CRITICAL it reports ends that run at once.
- **One fix covers the class.** A verified CRITICAL is followed by one sweep
  for other places with the same defect, listed in its `instances` (at most
  three classes a run; an unmet acceptance item is never swept).
- **`blocked` with cause `review-cap`** fires on one of three triggers, `cap`
  being `delivery.codeReview.maxRounds`: one CRITICAL survived `cap` rounds (a
  re-raise counts only when a verifier confirmed it, or none ran); `2 × cap`
  stalled rounds, each with an earlier CRITICAL still open; or `4 × cap`
  CRITICAL rounds of any kind. The friction comment names the trigger and each
  open CRITICAL. When the finding is right, commit a fix and re-run the
  handoff: a new commit moves the Story back to `agent::executing`, and the
  counts stand, so a finding still open blocks again. When it is wrong, an
  operator overrides it at close. The handoff clears only the `review-cap`
  block it can prove it set; any other block waits for an operator.
- **A review `error` never blocks**; close computes the review itself. Close
  adopts a matching deposit, CRITICALs included, and `--override-review-block`
  applies to it unchanged.
- **By hand**, and what a deposit is keyed on:
  `node <main-repo>/.agents/scripts/story-review-compute.js --story <storyId>
  --cwd <workCwd>` (see its `--help`).
- **Measuring the reviewer.**
  `node .agents/scripts/review-dispositions-report.js [--since <YYYY-MM-DD>] [--json]`
  prints its per-provider precision and false-blocker rates.

### Suite exit codes and timings {#gate-output}

| Exit | Meaning | What follows |
| --- | --- | --- |
| `75` | The full-suite lock wait expired; nothing ran | Re-run. A close ends `pending` |
| `76` | The consumer's script declared its slice over this host's budget | `coverage.onOverBudget` decides: `block`, or defer to CI |
| `77` | The consumer's script lost workers to host memory; no test failed | `blocked`, reason `host-resources`; never read as failing tests |
| `78` | The declared `delivery.execution.workloads` weight exceeds capacity | Fix the declaration, re-run |
| `124` | The suite outran `coverage.timeoutMs`, usually host contention | Re-run. A second one at the same HEAD needs a longer limit, an exit-76 declaration or a quieter host |

A deferral to CI reports the gate `deferred`, puts a `Coverage-deferred:
<reason>` line in the PR body, and `agent::done` waits for the
`ciRatchetCheck` job, which runs
`node .agents/scripts/coverage-ratchet.js --artifact <path> --head <sha>`
([configuration](../../docs/configuration.md#deferring-coverage-to-ci--onoverbudget-suiteofrecord-and-the-ratchet)).

`lockWait` and `suiteTimings` (`lockWaitMs`, `hostWaitMs`, `testRunMs`) say
where the time went. A `lockWaitMs` large next to `testRunMs` is queueing
behind sibling suites, not a slow suite: the cue for
`delivery.execution.workloads`. The `coverage.timeoutMs` clock starts at spawn,
never in the queue, and a suite that writes `$MANDREL_SUITE_READY_FILE` when
its tests start gets a fresh bound for them, so the worst case is the lock wait
plus 2 × `timeoutMs`.

## Async merge-confirm mode (`delivery.mergeWatch.mode: "async"`) {#async}

In async mode the close arms auto-merge and probes the PR **once**. A
definitive probe settles as in sync mode: merged lands, closed or a red
required check blocks. A probe whose checks have not started or are still
running returns `pending` with a `nextCommand` at once. Two shapes poll on
inside the ~60s window: required checks already **green** (the merge is
imminent) and a red rollup still awaiting its confirming probe. The cumulative
`maxBudgetSeconds` give-up is unchanged, and `deliver-recover.js` recovers an
orphaned confirm.

`--merge-watch-mode` overrides `delivery.mergeWatch.mode` for one invocation;
the config default stays `"sync"`, the cheapest path to `landed` when no
sibling waits. A slow-CI solo consumer may set `"async"`, because a foreground
wait longer than the host tool ceiling expires `pending` anyway.

**A time-limited host.** On a host that limits background commands (a cloud
session, a `-p` run, an Agent SDK application, CI) a one-Story close also runs
async: close stays in the foreground, bounded to the branch check plus the ~60s
probe, and the long merge wait moves to the **background** with an explicit
timeout (`timeout: 7200000` on Claude Code,
[`parallel-tooling.md`](parallel-tooling.md) Rule 2). A local session need not
pass the flag.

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
