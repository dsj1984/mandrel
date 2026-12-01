---
description:
  Execute one Story end-to-end: story-<id> from main, implemented in a worktree
  (optional ## Slicing checkpoints), profile-resolved ceremony, PR against main.
mandatoryReads: [deliver-digest.md]
---

# /deliver-story #[Story ID]

> **Lean spine.** Happy path + gate list; edge-case, recovery and reference
> detail lives in [`deliver-story-reference.md`](deliver-story-reference.md)
> ("reference" below). Invoked by [`/mandrel-deliver`](../mandrel-deliver.md).
> **Read [`deliver-digest.md`](deliver-digest.md) once, first** — the one
> bundled read every delivery needs. Steps cite it as "digest § N".

## Overview

The **one** delivery engine in v2:

```text
single-story-init.js → implement + commits → acceptance-eval.js --init
  → score → story-handoff.js (preflight, credited run, push, review)
  ──hand-off──▶ single-story-close.js (gates, PR → main, agent::closing)
  → CI watch + merge → single-story-confirm-merge.js (agent::done)
```

Engine traits and prerequisites: reference § Engine invariants.

## Who owns which step

Steps 0–2 belong to whoever implements. **Step 3 belongs to the orchestrator
that dispatched the work**, never to a spawned worker.

- **Inline dispatch** (a one-Story run — digest § 1): one session is both
  roles and walks Steps 0→7, no hand-off.
- **Sub-agent dispatch**: the `story-worker` boots on the `promptPath`
  `deliver-run.js` wrote for it (its role file carries every worker MUST),
  stops at Step 2.5 with `story-handoff.js` `ready` and returns a hand-off; the dispatching `/mandrel-deliver` session runs Step 3
  **in its own turn** and **serializes the tail — one close at a time across
  the run**, even though implementation ran in parallel (reference § Step 3).

**A worker returning no terminal envelope is expected, not a failure** — only
Step 3 mints one. Never re-dispatch the Story on it; resume per § Recovery
(reference § Idempotence).

## Step 0 — Initialize (`single-story-init.js`)

From the **main checkout**, **synchronously** with the maximum Bash timeout —
the per-tree install can take minutes; never `run_in_background`:

```bash
node .agents/scripts/single-story-init.js --story <storyId>
```

Every script below documents its own flags — run it with `--help`.
It validates `type::story`, takes the Story lease, seeds `story-<id>` from
`baseBranch`, materializes a worktree and flips `agent::executing` (reference
§ Step 0). Capture `workCwd` from the envelope.

**Land or block.** `remoteVerified: false` → flip `agent::blocked` quoting
`remoteProbe.detail` and stop. Implementing outside the worktree/branch/PR path,
or committing to local `main`, is forbidden.

**Step 0.5 — `cd "<workCwd>"`**, and prefix every path-based
Edit/Write/Read with that absolute worktree root — the `cd` alone does not
scope those tools (reference § Worktree scope).

## Step 1 — Implementation

One branch, one PR to `main`, commits against the inline `acceptance[]` /
`verify[]` and `## Spec`:

1. Read the Story body; its acceptance criteria are the contract. Docs are
   digest-first; read a caller-provided `checklistPath` first, and walk any
   `## Slicing` rows as **intra-session checkpoints** (reference § Step 1).
   After a context summary, re-derive progress from `git log` on
   `story-<id>` against the `## Slicing` rows (each checkpoint is a commit
   boundary) before continuing.
2. Implement and commit on the Story branch, iterating with quick advisory
   gates (`typecheck`, `lint`, scoped tests) — the full chain runs in Step 3,
   and the **one** full-suite run at Step 2.5.

**Coordination events.** Init, `acceptance-eval.js`, `story-handoff.js` and
close each print the events pertinent to the Story on stderr and carry them
as `coordination` in their envelope. They inform; nothing gates on them. At
each commit checkpoint run `coordination.js inbox --story <storyId>` and
apply [`story-worker.md`](../../agents/story-worker.md) § Coordination events
([runbook](../../docs/runbooks/coordination-channel.md)).

### Step 1a — Bounded acceptance self-eval loop (**required**)

Start from the skeleton — `acceptance-eval.js --story <storyId> --init --cwd
<workCwd>` writes one empty record per `acceptance[]` item and prints the
change set and verdict owner — fill it, and score it with `acceptance-eval.js`;
**digest § 4** carries the invocations and the proceed / redraft / block
contract; per-round mechanics live in
[`acceptance-self-eval.md`](acceptance-self-eval.md). **`proceed`** →
Step 2. **`block`** → **do not close**: post a `friction` comment and flip
`agent::blocked` (reference § Step 1a).

## Step 2 — Ceremony (the profile alone)

The acceptance verdict owner comes from `delivery.routing.ceremonyProfile` and
nothing else — not the diff, not the dispatch mode, never a planner-authored
verdict; `--init` prints it, resolved by `ceremony-routing.js` (**digest § 3** is the rule's one home; edge cases
are reference § Step 2). Hard gates always run in Step 3 — do **not** pre-run
the chain here; Step 2.5's credited suite run is the sole exception.

### Step 2.5 — `story-handoff.js`, then hand off

After the self-eval loop's last fix commit, run the one tail command —
**digest § 5** is its only home: preflight, base merge, the one credited
suite run, `--seat-missing`, the push with its remote-ref check, and the held
review, settling `ready`, `fix-required` (fix, commit, re-run it) or
`blocked` (it flips `agent::blocked`).

On `ready` (sub-agent dispatch only) return the hand-off — its envelope
(Story id, branch, pushed head SHA, review tally), `workCwd`, self-eval
verdict, `verify[]` evidence — and stop. Do not open the PR or compose a
terminal envelope.

## Step 3 — Close and land (`single-story-close.js`)

**The orchestrator's step** (§ Who owns which step), run in the **foreground**,
serialized against sibling Stories. An inline run titles the session
`--event landing --ids <storyId>` as close starts
([runbook](../../docs/runbooks/session-titles.md#when-the-stage-changes)):

```bash
node <main-repo>/.agents/scripts/single-story-close.js --story <storyId> --cwd <main-repo> \
  [--worker-tokens <n>] [--worker-model <model>] [--worker-effort <level>]
```

When the host reported a total-token figure for the story-worker's Agent
dispatch, pass it as `--worker-tokens <n>` — close records it in its
result's local `telemetry`; omit it when the host reports none. Every close
command deliver-run renders (a multi-Story run, or a one-Story resume) already
carries `--worker-model`, plus `--worker-effort` when the worker ran at a
resume effort. With `delivery.feedbackLoop.outcomeRecord` on, each close also
updates the Story's `story-outcome` comment, which
`node .agents/scripts/story-outcomes-report.js` rolls up.

**The whole delivery tail** — gates, PR, merge wait, `agent::done` flip,
post-land tail in one process. Never background it, never delegate it to a
child, and never end your turn while it is still running: "close is running"
is not a return value. On a host that limits background commands (cloud,
`-p`, Agent SDK, CI) a one-Story close still runs in the foreground but adds
`--merge-watch-mode async`, so its merge wait moves into the background
confirm (reference § Async merge-confirm mode). Gate output is captured.

### Drive to merge {#drive-to-merge}

**Once the PR is open, the land is yours until it merges.** A red check, a
conflict or a slow CI run is the next step of the delivery, not where it
ends. Loop on the envelope's `status` (**digest § 6**) until `landed`:

1. **`landed`** → Step 7.
2. **`pending`** → run `nextCommand`, always in the background with an
   explicit timeout (`timeout: 7200000`): it waits for the whole remaining
   merge budget. Resume when it exits; never end the turn on prose over an
   unconfirmed merge.
3. **`failed`** → diagnose, fix, re-run close; a `phase: base-sync`
   conflict comes back with labels untouched — resolve it in `workCwd`,
   commit, run `nextCommand`, and take the blocked path only if you cannot.
4. **`blocked`, `blocked.recovery: "agent"`** (the Story stays
   `agent::closing`) → apply the friction comment's remedy in this turn:
   read the CI digest, fix at source per
   [`rules/ci-remediation.md`](../../rules/ci-remediation.md), commit, push,
   re-watch, then run `nextCommand` (reference § Step 4).
5. **Pause only** on `blocked.recovery: "operator"` (close already set
   `agent::blocked`), a PR a human closed, a `capacity` /
   `unreproducible-tier` verdict filed with `--block`, or the third failure
   with the same fix shape ([`instructions.md` § 1.I](../../instructions.md)) — for the last two, flip
   `agent::blocked` with `update-ticket-state.js` and say why. When the
   operator clears the block and tells this session to carry on, retitle
   before the next command (§ Return contract).

Internals, merge-wait budgets, the slow-CI **async** confirm mode, the
`autoMerge` policy and every close flag: reference § Step 3.

## Step 7 — Return contract {#return-contract}

Relay the validated envelope close emits between its
`--- STORY DELIVER TERMINAL ---` markers — never free-form prose, never a
hand-composed object. Statuses, exits and fields: **digest § 6** (SSOT: the
shipped [schema](../../schemas/story-deliver-terminal.schema.json)).
`pending` is the only sanctioned no-merge ending.

**Inline run: title the end state here** — the top-level session only:
`node .agents/scripts/session-title.js --event delivered --ids <storyId>` on
`landed`, `--event blocked --ids <storyId>` on an operator pause. On an
in-session resume after that pause, retitle `--event landing` inside close,
`--event deliver` before it
([runbook](../../docs/runbooks/session-titles.md#when-the-stage-changes)).

## Steps 4–6 — Recovery (**recovery-only**) {#recover}

A `landed` envelope means everything ran — go to Step 7. Enter recovery **only**
when [§ Drive to merge](#drive-to-merge) routes you there; procedures are
reference §§ Step 4–6.
Two rules the spine keeps: a red **disarms auto-merge**,
so only a green on a NEW head SHA re-arms it — a re-run is refused; fix at source
and push ([`rules/ci-remediation.md`](../../rules/ci-remediation.md)). And a
`tail.*: false` degrades the report, never the land.

**Watch exit codes** — `pr-watch-with-update.js` exits 0 green, 1 on a genuine
red, 2 slow-but-not-red (still-running, unresolved, or `notYetStarted`). Never
route a 2 onto the red path: nothing is broken and no digest exists to read.
Which slow condition, and what to do: reference § Step 4.

**Lost envelope first: read it off disk.** Close persists each to
`temp/orchestration/story-deliver-terminal-<storyId>.json`; branch on it per
digest § 6. Otherwise do not guess — probe **read-only** with
`node .agents/scripts/deliver-recover.js --story <storyId>`; it prints the
**one** next command with its evidence, never a menu. A live close answers
`close-in-flight`: wait, never re-init underneath it.

## Idempotence & constraints

Every script no-ops safely on re-run (reference § Idempotence). **Never** push
the Story branch to `main` — the PR is the only merge surface. Report state,
not process. Drive `agent::*` through
`update-ticket-state.js --ticket <id> --state <state>`.

## See also

[`deliver-digest.md`](deliver-digest.md), [`/mandrel-deliver`](../mandrel-deliver.md),
[`deliver-story-reference.md`](deliver-story-reference.md).
