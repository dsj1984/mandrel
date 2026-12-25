---
description: >-
  Reclaim disk from dead worktrees: list every worktree of this project as a
  removal candidate (closed Story, merged branch, orphaned directory, detached
  HEAD) or as kept with a reason, then remove candidates only on `--execute`.
claude-description: Reclaim disk by listing and removing dead git worktrees.
---

# /clean-worktrees [--execute] [--yes] [--json]

Every Story worktree carries its own `node_modules`, so a worktree left behind
costs gigabytes. [`boot-sweep.js`](../scripts/boot-sweep.js) already removes
the ones that may go, once per `/mandrel-deliver` run, by the same rule this
command uses ([What cleans up by itself](helpers/worktree-lifecycle.md#what-cleans-up-by-itself)).
`/clean-worktrees` is the **recovery tool** for what that sweep leaves: trees
kept by `delivery.worktreeIsolation.reapOnSuccess: false`, directories git no
longer registers, and trees that belong to no Story.

The enumeration, classification and removal live in
[`clean-worktrees.js`](../scripts/clean-worktrees.js), which documents its own
flags: `node .agents/scripts/clean-worktrees.js --help`.

## Steps

1. **Preview.** Run `node .agents/scripts/clean-worktrees.js` (dry-run, the
   default). It prints one row per worktree — class, path, size, branch/HEAD,
   action — and removes nothing. Show the operator the table.
2. **Confirm.** Ask the operator which candidates to remove. Do not proceed
   on your own judgment.
3. **Remove.** Re-run with `--execute`. In a terminal it asks per entry;
   `--execute --yes` removes every non-`detached` candidate without asking.
   `--json` emits the envelope, including `bytesReclaimed`.

## Classes

| Class | Candidate when |
| --- | --- |
| `closed-story` | It serves a Story that landed, or one closed any other way when its commit is on the remote. |
| `merged-branch` | It serves no Story and is on a branch whose PR is MERGED and whose HEAD is the merged head. |
| `orphan-dir` | A directory under `.worktrees/` that `git worktree list` does not register. |
| `detached` | Either of the two above, with a detached HEAD instead of a branch. |

Everything else is **kept** with its reason: the main checkout, an open Story,
an unmerged branch, a dirty tree, unpushed commits, a tree in use, a tree the
host owns, a tree under `git worktree lock`.

## Constraint

> [!WARNING] `--execute` deletes worktree directories. Without it the script
> only previews.

- **Project-scoped.** Only worktrees inside the invoking checkout's project
  root are candidates; one registered elsewhere is reported, never removed.
- **Unique work survives.** A dirty tree is never removed. Commits no
  remote-tracking ref contains keep the tree too, unless its Story landed: a
  landed Story's remote branch is normally gone, and the local branch stays, so
  no commit is lost.
- **Live trees survive.** The tree this process runs from is never removed;
  on macOS and Linux a tree any live process uses is refused outright.
- **`detached` needs a person.** A live session may own a detached tree (a blanket prune once destroyed a live delivery's
  worktree), so it is removed only on a per-entry interactive yes — never
  under `--yes`.
- **Removal goes through the worktree removal seam** (Windows lock retry and
  the pending-cleanup hand-off), never raw deletion.
- **Branches are untouched.** Deleting local or remote branches is
  [`/clean-git`](clean-git.md)'s job.
