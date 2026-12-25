---
description: >-
  The multi-Story half of /mandrel-deliver: the deliver-run.js beat loop, the
  serialized closes and the pending merge confirmations. Read only by a run that
  resolved to more than one Story.
---

# Delivering several Stories (helper)

> Read this only when `resolve-stories.js` returned more than one Story. You
> are the orchestrator: workers implement in parallel, you close. How one Story
> closes and what each `status` asks of you is
> [`deliver-story.md`](deliver-story.md) Step 3. Edge cases (an unfilled slot, a
> stalled dispatch, a foreign lease) are in
> [`deliver-reference.md`](deliver-reference.md#sequencing).

## 1. Announce

Present the resolved order and proceed — do not wait for confirmation; the
operator can interject to change it. `dag[]` and `done[]` are for that
presentation only: every beat re-resolves the graph from live state.

## 2. The beat

One command per beat, repeated until the envelope reports `done: true`:

```bash
node .agents/scripts/deliver-run.js \
  --stories <id,id,...> [--handoff <id>]...
```

Pass the ids of `stories[]`, the same list on every beat, and never an Epic id.
The run ledger under `<tempRoot>/run-<id>/` keeps the accounting, so you carry
nothing from one beat to the next.

**Do not add `--concurrency` unless the operator explicitly asked** for a cap
("one at a time" → `--concurrency 1`, "run 5 at once" → `--concurrency 5`): an
explicit value beats the config, a `.agentrc.local.json` override included.

On exit **0**, act on every part of the envelope:

- **`ready[]`** → spawn one `subagent_type: story-worker` per entry, **all in
  one turn**, each with its `promptPath` file as the whole prompt. With
  `delivery.routing.roleScopedAgents: false` spawn `general-purpose` instead,
  with the same file. On a host that cannot spawn, walk
  [`deliver-story.md`](deliver-story.md) Steps 0–2 yourself, one entry after
  another.
- **`close[]`** → run each command as § 3 says.
- **`confirm[]`** → run every command verbatim, on every beat. Each is a closed
  Story still owing its `agent::done` flip and land tail. It never gates `done`.
- **`blocked[]`** → a sibling is paused while the rest still move: relay
  `blockedReason` once and keep beating.
- **`stalledDispatch[]`** → these ids were handed out but still read
  `agent::ready`. For a beat or two that is a worker starting; after that a
  spawn that never started, which beating again cannot clear. Relay
  `stalledDispatchReason` and let the operator decide; never edit the ledger
  for them.
- **`sessionTitle`**, when not null → apply it. Titles come from the beat, not
  from each Story's close.
- **All of them empty** → work is in flight. Wait for a worker or a confirm to
  come back, then beat again.
- **`done: true`** → every Story landed and the run is over. No command follows.

Any other exit stops the loop. **2** (`cycleError`): the graph refers to
itself; fix the `depends_on` edges, never retry. **3** (`wedged`): nothing can
be dispatched and nothing is in flight; land the blocker it names, or add it to
the run. **4** (`blocked`): the
[HITL pause](../../instructions.md), reached only once nothing else can move;
surface it, wait for the operator, never poll
([resuming](deliver-reference.md#resume-blocked)).

## 3. Close one Story at a time {#close}

Implementation runs in parallel; closing does not. Two closes would race on the
base branch, the merge queue and the main checkout, so a worker that hands back
during a close waits its turn.

1. **A worker returns.** Its report names a pushed branch and holds no terminal
   envelope. That is expected: only close mints one. Never dispatch the Story
   again on it, since a second init under a live branch ends in two closes. A
   report that names no pushed branch: ask `deliver-recover.js --story <id>`
   for the one next command.
2. **Beat with `--handoff <id>`**, and run the `close[]` command it prints
   verbatim, in the foreground. It already carries `--merge-watch-mode async`.
   Add `--worker-tokens <n>` when the host reported the worker's total tokens.
3. **Expect `pending`.** That is the designed ending here: launch the
   envelope's `nextCommand` in the background with the explicit timeout, and
   start the next close.
4. **When a confirm returns**, act on its `status`. A block you can fix leaves
   its Story at `agent::closing`: fix and resume it before the next close.

## 4. Finish

Repeat each worker's list of work it left alone in the closing summary. When
the run stopped on a block instead, end on the closing card with the close
envelope's `nextActions[]`.

An operator who wants audits after a run names the lenses: dispatch one
`auditor` per lens, all in one turn, each with the run's changed files.
