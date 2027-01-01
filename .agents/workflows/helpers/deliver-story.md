---
description:
  Execute one Story end-to-end: init, implement in a worktree, hand off with one
  command, close, and loop until the pull request merges.
---

# /deliver-story #[Story ID]

```text
single-story-init.js → implement and commit → story-handoff.js
  → single-story-close.js → loop on its status until the PR merges
```

Steps 0–2 belong to whoever implements. Step 3 belongs to the session that took
the operator's request, never to a spawned worker. Every script documents its
own flags — run it with `--help`. When a step fails in a way this file does not
settle, read [`deliver-story-reference.md`](deliver-story-reference.md).

## Rules for every step

- **Paths.** Prefix every Edit/Write/Read path with the absolute worktree root,
  the `workCwd` init returns. `cd` moves the shell only, so an unprefixed path
  edits the main checkout.
- **Land or block.** Worktree → `story-<id>` → handoff → PR to `main` is the
  only sanctioned landing. Never commit to or push to `main`, never bypass a
  hook, never merge the PR by hand.
- **Long commands.** Start the handoff and every merge confirm in the
  **background** with an explicit timeout (`timeout: 7200000`). Their
  completion re-invokes you: never poll, never `sleep`-loop. On a host stop
  notice re-run the command once; a second stop is a block.
- **State.** Move labels only with
  `node .agents/scripts/update-ticket-state.js --ticket <id> --state <state>`.
- **Blocked.** When you cannot go on, set `agent::blocked`, comment the decision
  you need on the Story, and stop. The same failure surviving the same fix
  three times is one of those cases.
- **Unblocked.** Once the blocker is answered or gone, move the Story back
  before any other work: `--state agent::closing` when its PR is open, else
  `agent::executing`. Then apply the `sessionTitle` the command prints. Never
  work on under `agent::blocked`.

## Step 0 — Initialize

From the **main checkout**, synchronously, at the maximum Bash timeout (the
install can take minutes):

```bash
node .agents/scripts/single-story-init.js --story <storyId>
```

It takes the lease, seeds the branch and the worktree, and sets
`agent::executing`. Capture `workCwd`, and apply a non-null `sessionTitle`.
`remoteVerified: false` → it already set `agent::blocked`: stop.

## Step 1 — Implement

1. Read the `type::story` body: its `## Spec`, `acceptance[]` and `verify[]`
   are the contract. Open other docs only where the Story points at them. After
   a context summary, re-derive progress from `git log` on `story-<id>` before
   continuing.
2. Commit per cohesive step on the Story branch, `(refs #<storyId>)` in each
   subject. Run typecheck, lint and the scoped tests as you go, not the whole
   suite.
3. **App check**, when the project ships `.claude/skills/verify/SKILL.md` and
   the change touches a screen: read that skill as a document, follow it for
   the changed screens, try one thing that should fail, compare with any
   reference image the Spec names, and fix what is wrong. Then add
   `--app-check checked|not-possible --app-evidence "<text>"` to Step 2, saying
   what you opened and saw, or why it was not possible.

## Step 2 — Hand off

After the last implementation commit, run one command. It checks, pushes and
reviews the branch, and a fresh reviewer judges every `acceptance[]` item. It
is the only place the gates run, so do not run them first.

```bash
node <main-repo>/.agents/scripts/story-handoff.js --story <storyId> --cwd <workCwd>
```

| Outcome | Exit | You do |
| --- | --- | --- |
| `ready` | 0 | Go to Step 3. A worker returns the envelope and stops. |
| `fix-required` | 2 | Fix what `cause` and the findings name, in a new commit, and run the same command again. A base conflict: `git merge origin/<base>` in `workCwd`, resolve, commit. |
| `blocked` | 1 | It already set `agent::blocked` and commented. Cause `light-scope`: run its `nextCommand`, not the handoff again. Any other: relay it and stop. |

Apply a non-null `sessionTitle` whatever the outcome: the run changed the label.

Two commit-body lines answer a finding you cannot fix; the reviewer checks each
as a claim. `Verify-waiver: <command> — <reason>` skips a `verify[]` entry that
fails for a reason outside your change, and
`Test-weakening: <path> — <reason>` allows a test the Spec removes.

## Step 3 — Close and land

```bash
node <main-repo>/.agents/scripts/single-story-close.js --story <storyId> --cwd <main-repo>
```

Run it in the **foreground**. Never background it, never delegate it to a
child, and never end your turn while it is still running. On a host that limits
background commands (cloud, `-p`, Agent SDK, CI) add
`--merge-watch-mode async`, which moves the long merge wait into the background
confirm.

### Drive to merge {#drive-to-merge}

**The land is yours until the PR merges.** Close prints one envelope between
`--- STORY DELIVER TERMINAL ---` markers. Do what its `status` says, and repeat
until `landed` or an operator owns the next move:

| `status` | Exit | You do |
| --- | --- | --- |
| `landed` | 0 | The PR merged and the Story is `agent::done`. Finish at § Return. |
| `pending` | 3 | Nothing is broken. Run `nextCommand`: a confirm in the background, a close in the foreground. When the operator owns the merge, relay it and stop. |
| `blocked` | 1 | `blocked.recovery: "agent"`: fix it now (below), then run `nextCommand`. `"operator"`: relay it and stop. |
| `failed` | 1 | Fix what `failure` and `phase` name, then run `nextCommand` (below). |
| `escalated` | 2 | A prompt was refused before any Story existed. `nextCommand` is the `/mandrel-plan` call that takes the work ([light path](deliver-light.md#escalation-is-terminal)). |

- **`failed` at `base-sync`, a conflict** → the labels are untouched. Resolve it
  in the worktree: `git merge origin/<base>` in `workCwd`, fix, commit, and
  re-run close (`nextCommand`). Block only if you cannot.
- **`failed` at `close-validation`** → the branch had no `ready` handoff, close
  ran one, and it found something. Fix, commit, run `nextCommand` (the handoff)
  until `ready`, then close again.
- **A red required check** (`checks-failed`) → read
  `temp/story-<id>-ci-digest.md`, fix at source per
  [`ci-remediation.md`](../../rules/ci-remediation.md), commit, push
  `story-<id>`, then run
  `single-story-confirm-merge.js --story <id> --wait`. It waits, re-arms and
  lands. Never re-run the failed job: a green on the same commit is refused.
- **Any other `agent` block** → apply the remedy in the Story's friction
  comment.

### A lost envelope {#recover}

**Read it from disk before doing anything else.** Close writes each envelope to
`temp/orchestration/story-deliver-terminal-<storyId>.json`, and the handoff
keeps its own under `envelope` in `story-handoff-<storyId>.json` beside it;
branch on it as above. No file: ask
`node .agents/scripts/deliver-recover.js --story <storyId>`, which changes
nothing and prints the one next command. When it answers `run-in-flight`, a
handoff or close is alive: wait, and never start another underneath it.

## Return {#return-contract}

Relay the envelope's facts, never one you wrote yourself. Its fields are the
[terminal schema](../../schemas/story-deliver-terminal.schema.json)'s. Report
state, not process: the Story, the PR, a `tail` step that reads `false` (it
degrades the report, not the land), and the work you noticed but left alone, or
"none". Apply its non-null `sessionTitle`; a non-empty `nextActions[]` ends the
turn on the closing card.
