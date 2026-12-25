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
- `reapOnSuccess` — `false` turns off the **Reap** phase below and stops the
  automatic sweeps from removing a Story worktree or the branch checked out in
  it. `/clean-worktrees` still offers the tree.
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

| Phase | When | What happens |
| --- | --- | --- |
| **Ensure** | `single-story-init.js`; close and the `--wait` resume when the worktree is missing | Reuses the worktree on `story-<id>`, adopts the session checkout (init only), or runs `git worktree add <root>/story-<id>/`. Drops the Story's pending-cleanup row, so a stale row cannot remove a live checkout. |
| **Run** | During Story execution | The agent works inside the worktree; HEAD and reflog activity is isolated. |
| **Reap** | After a confirmed merge, in the post-land tail (`tail.worktreeReap`) | Removes the worktree, then the local branch. A `pending`, `blocked` or `failed` close keeps it. |

Reap refuses a dirty tree, a detached HEAD, a host-owned tree, the tree the
running process was loaded from, and any forced call. On Windows it retries a
removal a file lock stopped, then records the tree in the pending-cleanup list
(`.pending-cleanup.json` in the managed root) for a later sweep.

### Keeping a worktree

`git worktree lock --reason "<why>" <path>` keeps a worktree, untracked files
included, from every cleanup: reap, the boot sweep, `/clean-worktrees`,
`/clean-git` and the retry of the pending-cleanup list. Each reports it as
locked, with your reason and the `git worktree unlock` command, and does not
count it as a failed removal. Once unlocked, the next cleanup treats it like any other. A worktree
is also kept when git cannot say whether it is locked. This is not the file
lock a Windows process holds, which cleanup keeps retrying.

### What cleans up by itself

| Runs | Cleans |
| --- | --- |
| The land of a Story | That Story's worktree, local branch and temp files. |
| `boot-sweep.js`, once per `/mandrel-deliver` run and when `/git-deliver` starts (facts in its `--help`) | Merged `story-*` branches, the pending-cleanup list (never ending a process), the worktrees below, and temp files past 7 days, spent `run-<id>/` folders included. |

The sweep asks one question of each Mandrel-owned Story worktree, and
[`/clean-worktrees`](../clean-worktrees.md) asks the same one:

| The Story | May its worktree go? |
| --- | --- |
| Landed: `agent::done`, or closed with a merged PR that holds the branch | Yes. The local branch stays, so no commit is lost; a detached HEAD that no branch holds keeps the tree. |
| Closed any other way | Only when it is clean, its commit is on the remote and no process uses it. |
| Open, without `agent::done` | No. |

They differ only for a landed Story's worktree that is dirty or in use: the
sweep removes it with its leftovers, `/clean-worktrees` keeps it. Neither
removes a host-owned worktree, a [locked one](#keeping-a-worktree) or the one
it runs from. The sweep reports each worktree it keeps, with the reason.

### What the operator runs

| Command | Use it when |
| --- | --- |
| [`/clean-worktrees`](../clean-worktrees.md) | Worktrees still take up disk after a sweep. |
| `closeout-audit.js --story <id> --execute` | One landed Story left something behind. It touches no other Story's worktree. |
| `drain-pending-cleanup.js` | A Windows lock keeps a worktree in the pending-cleanup list. |

Nothing removes a stale `*.lock` file under `.git/`: after a crashed git
process, check that no git command is running, then delete the file git names.

## Draining the pending-cleanup list

`node .agents/scripts/drain-pending-cleanup.js` works without GitHub. It
retries every row and, on Windows, ends the processes that hold a file in the
worktree before it tries again. It is the only command that ends a process, and
it never deletes a remote branch. Its flags and exit behaviour are in `--help`.
Run it when:

- the close output reports `pending-cleanup persistent-lock: story-N, ...`;
- `npm run lint` fails on a nested `biome.json` in a half-removed worktree.

It finds holders by executable path and command line, so a lock held by the
system stays invisible; it then warns `no user-mode holders` and leaves the row
for the next sweep:

- **Windows Search** (`searchindexer.exe`) and **antivirus** (`MsMpEng.exe`,
  third-party): exclude the managed root from indexing and scanning, or wait a
  few minutes.
- **VS Code**: close the workspace that has the worktree open.

When a row still cannot be cleared, remove the tree by hand from the main
checkout, once you know it holds no work:

```bash
node -e "require('fs').rmSync('.worktrees/story-<id>', {recursive:true,force:true})"
git worktree prune
```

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
- **Long-path warning**: when `worktreePath.length + 80` exceeds 240,
  `WorktreeManager` emits a warning. Relocate
  `delivery.worktreeIsolation.root` to a shorter prefix (e.g. `C:\w`) if you
  see this.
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

With `delivery.worktreeIsolation.enabled: false` every Story runs in the main
checkout:

- No `git worktree add` / `remove` calls.
- The `role-scope-guard.js` refusal of a worker commit off `story-<id>`
  (branch-shaped, so it holds without a worktree) is the primary race guard.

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

- **Never** run `git worktree add`, `remove` or `prune` for a Story from a
  script or an agent: `WorktreeManager`
  (`.agents/scripts/lib/worktree-manager.js`) owns `ensure`, `reap` and
  `prune`, with the id, branch and ownership checks.
- **Never** commit the `.worktrees/` directory. It must be gitignored.

## Operator escape hatches

- **Keep a worktree**: `git worktree lock <path>`
  ([details](#keeping-a-worktree)).
- **Force-remove a worktree**: `git worktree remove --force <path>`, once you
  know it holds no uncommitted work.
- **Disable temporarily**: flip `enabled: false` in `.agentrc.json`. The next
  `/mandrel-deliver` skips worktree creation entirely.
- **Inspect live worktrees**: `git worktree list --porcelain` on the main
  checkout. Each block shows `worktree <path>` / `branch refs/heads/story-<id>`.
