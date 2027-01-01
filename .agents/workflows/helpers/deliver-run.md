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
  --stories <id,id,...> [--handoff <id>]... [--epic <id>]
```

Pass the ids of `stories[]`, the same list on every beat, and never an Epic id.
When the operator named exactly one Epic and nothing else, add `--epic <id>` to
every beat, so the titles keep naming the Epic.
The run ledger under `<tempRoot>/run-<id>/` keeps the accounting, so you carry
nothing from one beat to the next. In a Claude Code cloud session, read
[§ 4](#cloud) before the first beat.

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
  `blockedReason` once and keep beating. The title turns blocked only when the
  whole run is paused (exit 4).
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

## 4. In a cloud session: one new session per Story {#cloud}

A Claude Code cloud session (`CLAUDE_CODE_REMOTE=true`) has one checkout and no
worktrees, so a plain beat there hands out one Story at a time. Separate cloud
sessions lift that limit: each has its own machine and clone.

**Look for the tool first.** Among the tools this session lists, loaded or
deferred, search the `mcp__claude-code-remote__*` server for one that starts a
new cloud session, and read its schema before you call it. Claude Code does not
document that tool, so go by what the session lists, never by a remembered name.

- **There is none, or it refuses** → tell the operator once that the run
  delivers one Story at a time, and follow §§ 2–3 without the flag.
- **There is one** → add `--cloud-workers` to every beat. The cap is then
  `delivery.deliverRunner.cloudConcurrencyCap` (default 8), and §§ 2–3 change
  as follows.

| Part of the beat | With `--cloud-workers` |
| --- | --- |
| `ready[]` | Start one cloud session per entry, all in one turn, on this repository, its base branch and this session's own cloud environment. The text of the `promptPath` file is the whole prompt: the new session cannot read your disk, so never send the path. Note which session has which Story. |
| `close[]`, § 3 | Not used, and `--handoff` is refused. Each session closes and lands its own Story: it alone has the handoff receipt close trusts, and no two of them share a checkout. |
| `confirm[]` | The Story's own session runs it. Run an entry here only when that session ended without finishing. |
| `stalledDispatch[]` | Expected while a new session clones and installs. Look at the session before you call it stalled. |
| `blocked[]` | Relay it with a link to the session that has the Story. |

**Between beats**, act on a completion notice when the host sends one. When it
sends none, wait about ten minutes in one background command, then beat. Every
beat reads live state, so a run that was paused or restarted goes on with the
same command. If the run ledger was lost with its machine, first check that no
session is already on a Story that still reads `agent::ready`.

## 5. Finish

Repeat each worker's list of work it left alone in the closing summary. When
the run stopped on a block instead, end on the closing card with the close
envelope's `nextActions[]`.

An operator who wants audits after a run names the lenses: dispatch one
`auditor` per lens, all in one turn, each with the run's changed files.
