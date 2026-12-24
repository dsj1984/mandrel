---
description: >-
  Per-story git worktree isolation model — configuration, lifecycle,
  node_modules strategies, Windows notes, fallback mode, and human-reviewer
  guidance.
---

# Worktree-per-Story Lifecycle

Parallel Story delivery can race when multiple agents share one working
tree: rapid `git checkout` swaps cause `git add` to sweep another agent's WIP
into the wrong commit. Each Story runs in its own `git worktree` — the one
checked out on `story-<id>` wherever it lives, else one Mandrel creates
under the managed root (`.worktrees/story-<id>/` by default) — so branch
swaps, staging, and reflog activity are isolated per-Story. The main
checkout stays quiet.

This document is the operator and reviewer reference. See
[`/mandrel-deliver`](../mandrel-deliver.md) and [`helpers/deliver-story`](deliver-story.md)
for the broader execution flow.

## Configuration

All knobs live under `delivery.worktreeIsolation` in `.agentrc.json`. The
**key list, types, and accepted enum values are not restated here** — the
runtime schema in `config-resolver.js` validates them and
[`.agents/docs/configuration.md`](../../docs/configuration.md) is generated
from it, so a copy in this file could only drift out of agreement with the
thing that actually enforces it. Read the generated table for the shape.

What that table cannot tell you is which knob to reach for, so this document
covers the judgement instead, each in its own section below:

- `enabled` — the master switch; see [Fallback: single-tree mode](#fallback-single-tree-mode).
- `nodeModulesStrategy`, `primeFromPath`, `allowSymlinkOnWindows` — see
  [node_modules strategies](#node_modules-strategies).
- `root` — where Mandrel creates worktrees; see
  [Location, adoption and ownership](#location-adoption-and-ownership) and
  [Windows notes](#windows-notes) for the long-path constraint on it.
- `reapOnSuccess` — drives the **Reap** phase in the lifecycle table below;
  `false` also stops both automatic sweeps from removing a Story worktree or
  the branch checked out in it. `/clean-worktrees` still offers the tree.
- `bootstrapFiles` — untracked, per-developer files (local env, MCP, and
  `.agentrc.local.json` / `instructions.local.md` overrides) copied into each
  new worktree, because a worktree checkout carries only tracked content and
  would otherwise boot without the operator's local configuration.

Config-load rejects unknown strategies and a `root` holding shell
meta-characters, resolving inside a `.git` directory, naming the filesystem
root or home directory, or resolving to or above the main checkout. A root
outside the repository is allowed; a directory there holding a `.git` entry
(another clone sharing the root) is never swept as an orphan.

## Location, adoption and ownership

- **Root.** `MANDREL_WORKTREE_ROOT` > `.agentrc.local.json` > `.agentrc.json`
  > `.worktrees`; a relative value resolves against the main checkout. An
  external root holds `<root>/<main checkout dir name>/story-<id>`.
- **Discovery.** The worktree checked out on `story-<id>` is the Story's,
  whatever its path; init, close, `deliver-recover`, reap and the sweeps all
  find it that way.
- **Adoption.** Init run inside a clean linked worktree of the repository
  (detached or on a non-`story-*` branch, HEAD reachable from the base) checks
  `story-<id>` out there and bootstraps it (files, hooks, dependencies)
  instead of creating one. `MANDREL_WORKTREE_PATH` names that checkout
  explicitly and fails closed when it does not qualify.
- **Ownership.** `mandrel-worktree.json` in the worktree's private git dir
  records `mandrel` (created) or `host` (adopted). An unmarked tree on
  `story-<id>` at its managed or legacy path is Mandrel's; any other is the
  host's. Mandrel removes only its own worktrees under the managed or legacy
  root: every removal path reports a host-owned one `host-owned`, and after a
  land a clean one is detached at the base tip so the branch can be deleted.

## Lifecycle

| Phase           | When                                                                          | What happens                                                                                                                                                |
| --------------- | ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Sweep**       | Operator-driven (`WorktreeManager.sweepStaleLocks`)                           | Stale `*.lock` files under `.git/` (older than 5 min) are removed before GC.                                                                                |
| **GC**          | Operator-driven (`WorktreeManager.gc`)                                        | Mandrel-owned `story-*` worktrees whose Stories are closed are reaped if clean; host-owned ones are skipped `host-owned`.                                    |
| **Force-drain** | Operator-driven (`drain-pending-cleanup.js`)                                  | Retries the managed root's `.pending-cleanup.json` (`git worktree remove` then `fs.rm`); Windows-only escalation enumerates user-mode handle holders and `taskkill`s them before re-trying. |
| **Ensure**      | `single-story-init.js` (entry for `/mandrel-deliver`); close and the `--wait` resume when it is missing | Reuse the worktree on `story-<id>`, adopt the session checkout (init only), or `git worktree add <root>/story-<id>/` (fetched from origin when no local ref remains). |
| **Run**         | During Story execution                                                        | Agent runs inside the worktree; HEAD/reflog activity is isolated.                                                                                           |
| **Reap**        | After a confirmed merge, in the post-land tail (`tail.worktreeReap`)          | `git worktree remove`, before the local ref reap — refuses a dirty tree. A `pending`, `blocked` or `failed` close keeps the worktree.                       |

The `WorktreeManager` (`.agents/scripts/lib/worktree-manager.js`) is the single
authority for `ensure`, `reap`, `list`, `isSafeToRemove`, `gc`, `prune`, and
`sweepStaleLocks`. No other script may call `git worktree` directly.

Managed Story worktrees are only eligible for `reap`/`gc` when the Story is
merged (or otherwise confirmed closed) so cleanup cannot silently drop an
unlanded branch.

### Stale-lock sweep

Even with per-story worktree isolation, the main repo's `.git/` dir is shared
state — `git worktree add/remove/prune`, `fetch`, auto-gc, and VSCode's git
extension all touch it. A crashed orchestrator can leave an orphaned
`.git/index.lock` (or `HEAD.lock`, `packed-refs.lock`, per-worktree
`index.lock`, etc.) that blocks the next run with a "another git process seems
to be running" error.

`sweepStaleLocks({ maxAgeMs = 300_000 })` removes well-known lock files whose
mtime exceeds the age threshold. Fresh locks (belonging to a legitimate
in-flight op) are skipped. It always runs immediately before `gc`, in the same
entry points (see table below).

### Sweep & GC entry points

Under the v2 single-Story delivery loop, `sweepStaleLocks` and `gc`
remain `WorktreeManager` methods but have **no automatic caller** — the
wave-era dispatch/close hooks that invoked them were deleted with the
epic-runner. The lifecycle surfaces that do run automatically are:

| Entry point                       | Script / caller                                                      | What it cleans                                                                                                          |
| --------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `boot-sweep.js` (once per `/mandrel-deliver` run, and at `/git-deliver`'s boot; facts in its `--help`) | The merged-branch sweep, then `sweepStaleStoryWorktrees` | Merged `story-*` branches (local + origin); the pending-cleanup ledger, retried without ever terminating a process; the worktree of every `agent::done` Story, and of a closed one unless its tree is dirty, unpushed or in use and no merged PR holds its branch. Each kept tree is reported with its reason. |
| Story land (close's wait, or `--wait`)    | The post-land tail's worktree-reap step (`WorktreeManager.reap`)      | The per-Story worktree; on a Windows EBUSY-class lock the entry is deferred into `.worktrees/.pending-cleanup.json`.       |
| Drain pending-cleanup (operator)  | `drain-pending-cleanup.js` (run directly — see below)                 | The pending-cleanup ledger, with optional Windows handle-holder escalation. This is the only path that escalates.         |

Operator takeaway: if worktrees or stale locks accumulate, run
`node .agents/scripts/drain-pending-cleanup.js` — nothing in the
`/mandrel-plan` → `/mandrel-deliver` loop terminates a handle holder, clears a
stale lock or GCs on your behalf. Creating or reusing a Story's worktree drops
that Story's ledger row, so a stale row cannot remove a live checkout.

## Draining the pending-cleanup ledger

`.worktrees/.pending-cleanup.json` accumulates entries when the
post-land tail cannot remove a worktree on Windows because of
an EBUSY-class lock. If the holder is a long-lived user-mode process (a
stranded test runner, a lingering biome/tsc, a node REPL), the lock
never clears and the entry pins.

[`drain-pending-cleanup.js`](../../scripts/drain-pending-cleanup.js)
runs the standard drain *and* enumerates handle holders via
PowerShell `Get-CimInstance Win32_Process`, terminating them with
`taskkill /T /F` before re-trying.

> **Not a slash command (decision overturned).** The drain is **not** a
> `/drain-pending-cleanup` slash command — it was demoted to a
> directly-runnable script. The drain is operator-driven:
> `node .agents/scripts/drain-pending-cleanup.js`.

### When to run it manually

- The close output reports `pending-cleanup persistent-lock: story-N, ...`.
- `git worktree list` shows a Mandrel-owned `story-N` worktree for a closed Story.
- `npm run lint` fails because of a nested `biome.json` in a half-reaped
  worktree.

### Manual usage

```bash
node .agents/scripts/drain-pending-cleanup.js
```

Its flags — the passive `--no-escalate` drain, the `--dry-run` inspection and
the `--worktree-root` override — and its exit behaviour are in `--help`.
Remaining entries are reported on stderr and re-enter the next sweep.

### Escalation limitations

Escalation matches process `ExecutablePath` and `CommandLine`. **Kernel-held
handles are invisible to user-mode enumeration**:

- **Windows Search indexer** (`searchindexer.exe`) — does not record the
  worktree path in command line. Workaround: exclude `.worktrees/` in
  Search Options, or wait for the indexer to release after ~5 min idle.
- **Antivirus** (`MsMpEng.exe`, third-party AV) — same story. Add
  `.worktrees/` to scan exclusions if this recurs.
- **VSCode extension host** — files indexed by an open VSCode workspace.
  Closing the workspace tab releases handles.

When `findHoldersInPath()` returns `[]` for a stuck entry, the script
emits a `no user-mode holders` warning and leaves the entry for the next
sweep — by which time the indexer/AV has usually moved on.

### Drain constraints

- **Never** call `git worktree` directly from inside the drain helper —
  always go through `pending-cleanup.js` / `force-drain.js`. They
  enforce manifest atomicity and Stage-1/Stage-2/Stage-3 ordering.
- **Never** widen `findHoldersInPath()` to kill processes outside the
  worktree path. Match must be rooted at the worktree directory; a
  loose match risks terminating unrelated user processes.
- **Always** treat escalation as best-effort: PowerShell or `taskkill`
  failures must degrade to "leave the entry in the manifest" rather
  than throw — the next sweep retries.
- **Always** preserve the `escalate: false` opt-out path so the
  legacy `drainPendingCleanup` behaviour is reachable when an operator
  needs to inspect without acting.

### Last-resort manual recipe

When even escalation can't clear an entry, the pre-`ff34fa9` recipe still
works:

```bash
cd <main-checkout>
node -e "require('fs').rmSync('.worktrees/story-<id>', {recursive:true,force:true})"
git worktree prune
git branch -D story-<id>
git push origin --delete story-<id>
```

(Direct `rm -rf .worktrees/story-<id>` may be blocked by the global
`Bash(rm -rf *)` deny hook. The Node `fs.rmSync` fallback above avoids
that shell-pattern denial.)

## `.agents` materialization

`.agents/` is a regular tracked directory in every checkout — the framework
repo tracks it directly, and npm-installed consumers materialize it via
`mandrel sync`. Because it is not a git submodule, a per-story worktree
carries no `.agents` gitlink, so `git worktree add` and `git worktree remove`
need no special handling for it: the directory is created and reaped like any
other tracked path.

## node_modules strategies

The strategies, their platform defaults and the `symlink` prerequisites
(`primeFromPath`, `allowSymlinkOnWindows`) are documented once, in
[`configuration.md` § node_modules strategies](../../docs/configuration.md#deliveryworktreeisolation--node_modules-strategies).
The one judgement it leaves out: `pnpm-store` still runs an install in every
worktree and saves time only through pnpm's shared content-addressable store,
so a cold store is no faster than `per-worktree` — prime it once in the main
checkout (`pnpm install --frozen-lockfile`) before parallel Stories pay that
first-run cost side by side.

## Windows notes

- **`core.longpaths=true`** is set on each new worktree to lift the 260-char
  MAX_PATH ceiling. Some older build tools still truncate even with this flag;
  the pre-flight warning below catches those cases before a build breaks.
- **Long-path warning**: when `worktreePath.length + 80` exceeds
  `windowsPathLengthWarnThreshold` (default 240), `WorktreeManager` emits a
  warning locally.
  Relocate `delivery.worktreeIsolation.root` to a shorter prefix (e.g.
  `C:\w`) if you see this.
- **`packed-refs` contention**: two worktrees fetching concurrently can collide
  on `.git/packed-refs.lock`. `gitFetchWithRetry` (`git-utils.js`) retries that
  specific failure up to 3 times with 250/500/1000 ms backoff. Unrelated fetch
  failures surface immediately — no retry.

## Harness-worktree ⇄ consumer-lint-ignore interaction

When an agent's CWD resolves under a harness-managed worktree path the consumer's
lint config ignores (e.g. `.claude/worktrees/`), a `.`-scoped lint can zero-match
and fail falsely. Its signature and the sanctioned consumer-side fix (never a
hook bypass) live in [`rules/git-conventions-reference.md` § Push Validation](../../rules/git-conventions-reference.md).

## Fallback: single-tree mode

Set `delivery.worktreeIsolation.enabled: false` (or omit the block) to
restore v5.5.1 single-tree behavior:

- No `git worktree add` / `remove` calls.
- The `role-scope-guard.js` refusal of a worker commit off `story-<id>`
  (branch-shaped, so it holds without a worktree) and `computeStoryWaves`
  focus-area serialization remain in place as the primary race guards.
- All existing v5.5.1 tests pass in this mode.

Pick single-tree mode when:

- The runner lacks disk/space for parallel `node_modules` trees and pnpm is
  unavailable.
- Windows path limits are unsolvable via the long-path guard.
- You need a minimal-risk environment to debug an unrelated dispatcher issue.

## Reviewer guidance

Human reviewers should **keep using the main checkout** — not a worktree:

- Each Story's diff is reviewed on its PR on GitHub (`story-<id>` → `main`);
  no local branch accumulates a cumulative diff for review.
- Opening a worktree in an IDE can mislead: the working directory looks like the
  main repo but carries a different HEAD. Review from the main checkout.
- `git worktree list --porcelain` on the main checkout enumerates any still
  in-flight story worktrees if you need to inspect one — prefer read-only
  operations (`git log`, `git show`) when you do.

## Constraint

- **Never** call `git worktree` directly — always go through `WorktreeManager`.
  It enforces `storyId`/`branch` validation and path-traversal checks.
- **Only** let `WorktreeManager` pass `--force` after its safety checks have
  established the Story worktree is removable and the plain Windows lock/cwd
  retry has exhausted. Dirty unmerged work must still refuse deletion.
- **Never** commit the `.worktrees/` directory. It must be gitignored.
- **Always** use the main checkout for code review — not a per-story worktree.
- **Always** respect `delivery.worktreeIsolation.enabled: false` as a
  first-class fallback mode, not a degraded one. v5.5.1 single-tree guards
  (the `role-scope-guard.js` off-branch commit refusal, focus-area serialization)
  remain the primary defense in that mode.

## Operator escape hatches

- **Force-remove a worktree**: if a worktree is wedged beyond the framework's
  bounded retry path (e.g. from a crashed agent), operators can manually run
  `git worktree remove --force <path>`. Confirm there is no uncommitted work
  first.
- **Disable temporarily**: flip `enabled: false` in `.agentrc.json`. The next
  `/mandrel-deliver` skips worktree creation entirely.
- **Inspect live worktrees**: `git worktree list --porcelain` on the main
  checkout. Each block shows `worktree <path>` / `branch refs/heads/story-<id>`.
