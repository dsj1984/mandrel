# Documentation and ADRs — Reference (on-demand)

**Read this when** a task engages one of the sections below. The Policy Capsule
in [`SKILL.md`](SKILL.md) is the contract; this file holds the procedures
behind it.

## Decisions-log layouts

Both layouts keep the entry file named `docs/decisions.md` (the
`project.docsContextFiles` default), so its presence never identifies the
layout. Choose one at onboarding:

| Layout | Shape | Template(s) | When to use |
| --- | --- | --- | --- |
| **Single-file dated entries** (default) | One `decisions.md` of append-only `## YYYY-MM-DD — title` entries | [`templates/docs/decisions.md`](../../../templates/docs/decisions.md) | A small project with a handful of decisions |
| **Index + `decisions/` directory** | `decisions.md` is a one-row-per-ADR **index**; each ADR is `decisions/NNNN-*.md` | [`templates/docs/decisions.index.md`](../../../templates/docs/decisions.index.md) + [`templates/docs/decisions/_template.md`](../../../templates/docs/decisions/_template.md) | The log has outgrown one file (dozens of ADRs) |

To adopt the directory layout, replace `decisions.md` with the index variant,
create `decisions/` beside it, and scaffold each ADR from
`decisions/_template.md` with zero-padded sequential numbers (`0001-*.md`,
`0002-*.md`, …).

**Only the index is loaded into task context**; ADR bodies are read by following
a link. `project.docsContextFiles` takes plain filenames, not globs, so a
project that wants a body always loaded lists that file.

### ADR lifecycle

A new ADR is `Accepted` (`Proposed` while still under discussion). When the
decision changes, write a new ADR that references the old one, and change the
old one's status. The old entry keeps its place and identifier, so the chain
stays intact.

#### Collapsing a retired entry

A **retired** entry (`Superseded by <ref>`, `Deprecated` or
`Reverted (<date>)`) MAY be collapsed in place; an `Accepted` ADR is never
collapsed. A collapsed entry keeps its heading (identifier and title), its
`Status` and `Date`, a one-line outcome, and a `**Full text:**` line:

```markdown
## 2025-03-02 — Session tokens in Redis (superseded)

**Status:** Superseded by 2025-09-14 — Stateless sessions
**Date:** 2025-03-02
**Full text:** `git show v1.4.0:docs/decisions.md`

Kept session tokens in Redis; replaced by stateless tokens when the Redis tier was retired.
```

- **Lift live gotchas first.** A trap the body still warns about moves into the
  superseding ADR or a living doc before the body goes.
- **The outcome line says what was decided and what replaced or undid it.**
- **`Full text` names an immutable git ref**: a tag or a full commit SHA at
  which the verbatim body is recoverable (`git show <ref>:<path>`). Never a
  branch name, which moves.
- **Entry-file bodies only.** In the directory layout a retired ADR's file stays
  intact, because it is already read on demand; only its status and index row
  change.

Collapsing is not archiving and not deleting: every supersede reference still
resolves.

## Pruning & Archiving

This is for the accreted history of living docs (changelog entries, completed
rollout checklists, resolved runbook incidents), never for ADRs. Prune when the
live guidance is hard to find among the history, or when a doc loaded on many
tasks carries more history than guidance.

1. **Extract the still-live signal first.** Lift gotchas and hard-won caveats
   into the live doc's standing guidance, or an ADR, before the history moves.
2. **Move the history verbatim** to `docs/archive/<name>-<YYYY-MM>.md`, where
   `<name>` is the source doc's base name and `<YYYY-MM>` the archive date. Do
   not summarize or rewrite it.
3. **Collapse a completed checklist to one line** giving the outcome and date;
   the archived copy carries the detail.
4. **Leave a one-line pointer** in the live doc to where its history went.

Never delete the history instead, even though git has it: a reader finds the
archive from the live doc, not a buried revision.
