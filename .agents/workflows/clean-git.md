---
description: >-
  Tidy the local checkout in four phases: fast-forward `main`, prune stale
  remote-tracking refs, sweep merged branches (squash-aware), and triage
  `git stash` entries — each step gated by operator confirmation.
claude-description: Tidy the local checkout by updating main and pruning merged branches, refs and stashes.
---

# /clean-git [--fast-forward-main] [--prune-remotes] [--branches] [--stashes] [--execute] [--remote] [--yes] [--include-content-merged] [--drop-stashes <ref>] [--exclude <pattern>] [--json]

`/clean-git` folds the four cleanup steps operators routinely run by hand
after a busy session into a single pipeline with per-step confirmation. It is a
**recovery tool**, not a routine chore: the delivering flows already reap their
own merged refs and fast-forward the base branch (see
[`rules/git-conventions.md` § Local checkout hygiene](../rules/git-conventions.md)).
Reach for it when the automated hygiene left an unusual state behind.

> **When to run**: after a session that landed several PRs, or before starting a
> new Story, to put the local checkout into a known tidy state.
>
> **Persona**: `devops-engineer` — git guidance comes from the always-on
> [`rules/git-conventions.md`](../rules/git-conventions.md), which needs no
> skill citation.

The enumeration + reap logic lives in
[`clean-git.js`](../scripts/clean-git.js) — it computes the candidate list,
the skip taxonomy, the detection signals, and the JSON envelope, and prints them
itself. Without `--execute` the script is a **dry-run preview**; nothing is
mutated. When no phase flag is passed, **all four phases run** sequentially; a
phase flag narrows the run. A failure in one phase does not short-circuit the
others — each runs and reports independently. The script documents its own
flags: `node .agents/scripts/clean-git.js --help`.

## Phases

| Phase | What it does | Safety contract |
| --- | --- | --- |
| **fast-forward-main** | `git fetch origin <base>` then `git merge --ff-only origin/<base>`. | Skipped silently on a dirty tree or a non-fast-forward; otherwise prompts `Fast-forward main by N commit(s)?`. Checks out `<base>` first when HEAD is elsewhere, then restores the prior branch after the merge, even a failed one (best-effort: a failed restore warns and leaves HEAD on `<base>`). |
| **prune-remotes** | `git fetch --prune origin` to drop `refs/remotes/origin/*` GitHub already deleted. | Prompts before pruning. Runs as its own phase regardless of `--remote`. |
| **branches** | Reaps merged local branches (squash-aware: merged-PR, git-ancestry, and content-equivalence signals), removing an attached worktree first. Also enumerates **remote-only** merged branches. | Prints the candidate list, then prompts `Reap N merged branch(es)?`. `--remote` is required **on top of** `--execute` to delete any `origin/<branch>`. `content-merged` candidates carry a weaker-signal warning, and under `--yes` their **remote** ref is withheld unless `--include-content-merged` is passed (their local ref still goes — it is recoverable from the remote). |
| **stashes** | Lists every stash and triages it. | Interactive: `drop / keep / quit` per entry (default `keep`). Under `--yes` / `--json`, drops require an explicit `--drop-stashes <ref>` allowlist (repeatable) — there is no "drop all". |

## Constraint

> [!WARNING] `--execute` mutates state: it can fast-forward `main`, delete local
> branches, delete remote refs (with `--remote`), and drop stashes. Without
> `--execute` the script only previews.

Two consequences the flag list alone does not carry: `--remote` deletions cannot
be undone without re-pushing, and `--exclude '<pattern>'` is the **only** way to
protect an in-scope merged-PR branch you want to keep.

That irreversibility is why `--yes` and `content-merged` do not combine on their
own. Content-equivalence says "applying this branch to the base changes nothing"
— which is true of a squash-merged branch and equally true of one whose every
change was reverted. An operator answering the prompt sees the weaker-signal
note and decides; an unattended run has nobody to decide, so it withholds the
remote delete and says so, and `--include-content-merged` is the decision made
in advance.

Do **not** run with `--execute` if there is unmerged work that needs saving. The
fast-forward phase skips on a dirty tree (safe), but the branches phase reaps any
merged-PR branch in scope unless `--exclude`d.

## Examples

```bash
# Preview all four phases (no mutation).
node .agents/scripts/clean-git.js

# Run everything non-interactively, including origin refs. Branches detected
# only by content-equivalence keep their origin ref — see the note below.
node .agents/scripts/clean-git.js --execute --remote --yes

# Same, but also delete the origin refs of content-merged branches. Nobody is
# watching, so opting in is the whole confirmation this delete ever gets.
node .agents/scripts/clean-git.js --execute --remote --yes \
  --include-content-merged

# Only fast-forward main.
node .agents/scripts/clean-git.js --fast-forward-main --execute

# Only sweep merged branches + their origin refs.
node .agents/scripts/clean-git.js --branches --execute --remote

# Drop specific stashes under --yes.
node .agents/scripts/clean-git.js --stashes --execute --yes \
  --drop-stashes 'stash@{0}' --drop-stashes 'stash@{2}'
```
