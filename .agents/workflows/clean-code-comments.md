---
description: >-
  Audit every code comment in scope and leave only the ones that earn their
  place: agents classify each comment, a maker-blind skeptic re-checks the
  consequential verdicts, and scripts delete or trim behind text, trim-subset
  and token-equality checks. Excuses become issues grouped by root cause,
  architecture-significant decisions become ADRs, and the result lands as one
  comment-only PR per area.
claude-description: Clean up code comments.
---

# /clean-code-comments

Read every comment, keep the ones a maintainer would miss, and remove the
rest without changing a single token of code. **Agents judge; scripts edit.**
No agent in this workflow writes to a source file: classifiers and the skeptic
write verdict files, and `comment-audit.js` applies them behind mechanical
checks.

A whole-repository run is expensive (the first one cost about 700 agents and
64M tokens over 16,400 comments), so the run opens with a cost preview and a
scope argument. It is **operator-attended**: every gate is a spend or an
outward write, and there is no unattended mode.

## Slash Command

```text
/clean-code-comments [<path-or-glob> ...] [--changed [--base <ref>]] [--exclude <glob> ...] [--resume <run-id>]
```

### Arguments

| Name | Required | Shape / Example | Notes |
| --- | --- | --- | --- |
| `<path-or-glob>` | no | `src/billing` | Limits the audit to these paths. Omitted, with no `--changed`, the scope is the whole tracked tree. |
| `--changed` | no | `--changed --base origin/main` | Only files changed against the base ref (default `origin/<baseBranch>`). |
| `--exclude` | no | `--exclude 'legacy/**'` | Repeatable. Paths to leave alone, on top of the built-in exclusions. |
| `--resume` | no | `--resume 20261206-all` | Continue an existing run: skip Phase 0 and dispatch only batches with no valid verdict. |

`<run-id>` is `<YYYYMMDD>-<scope-slug>`. Every artifact lives under
`temp/comment-audit/<run-id>/` (the **run directory**); it is the run's whole
state, so an interrupted run resumes from it.

The script documents its own flags:
`node .agents/scripts/comment-audit.js --help`.

## Charter

This is the instruction the workflow carries out. The classifier and skeptic
dispatches quote its CATEGORIES, ACTIONS, JSDOC and EVIDENCE sections verbatim.

```text
Audit every code comment in scope and leave the codebase with only the comments that earn their place. You judge; scripts edit. Never edit a source file yourself.

SCOPE
- In scope: every comment in tracked source files in the requested paths (or the files changed against the base ref), tests included.
- Out of scope, never classified and never edited: generated code (linguist-generated paths, files whose head says generated or do-not-edit), fixtures and snapshots, vendored and minified files, lockfiles, and anything gitignored.
- Kept automatically, never classified: linter, formatter, type-checker and coverage directives; shebangs; licence and copyright headers; source-map and triple-slash reference comments; bundler and purity annotations.

CATEGORIES — give each comment exactly one, testing in this order
1. Excuse — admits or licenses a shortcut the code actually takes: a hack, a workaround with no stated external cause, a swallowed error, a known-wrong result, a compatibility shim nothing uses, a duplicated constant or copy of logic, a truncating single-page read, a test that asserts nothing or mutates the working tree. The comment is evidence of a defect, not the defect. A comment explaining a real external constraint (a platform bug, a spec requirement, a measured performance reason) is Valuable, not an Excuse.
2. Decision Record — states a non-obvious choice between alternatives and why. Mark it architecture-significant only when it constrains more than one module, fixes a public or consumer-facing contract, or records a rejected alternative a future change would plausibly re-propose. Rationale local to one function or file is NOT architecture-significant: it stays in the code as a Valuable comment.
3. Stale — describes code, behaviour, names, files, flags or tickets that no longer match what is there. Verify before you claim it: open the thing the comment refers to. Ticket and change history ("Story 1234 added...", "previously this...", "no longer...") is stale by definition; when a live reason sits beside it, trim to the live reason.
4. Tautology — says only what the adjacent code already shows to a reader who knows the language.
5. Frivolous — no information a maintainer would miss: banners, separators, jokes, commented-out code, empty comments, restated file names.
6. Valuable — everything else: the why, an invariant, a trap, a unit, a non-obvious contract, a constraint from outside the file.

ACTIONS — the category fixes the action
- Valuable: keep. Or trim, when part of it is tautology, stale history or filler: keep the useful part and drop the rest.
- Tautology, Frivolous: delete.
- Stale: delete, or trim to the part that is still true.
- Excuse: delete, and name the root cause so an issue is filed against the hack. Describe the defect in the code, not the wording of the comment.
- Decision Record, architecture-significant: record it as an ADR; the comment is deleted once the ADR is accepted. Otherwise treat it as Valuable.
- A trim may only remove words. Never reword, summarise, correct or add. If the useful part cannot be kept by deletion alone, keep the whole comment.
- When unsure between deleting and keeping, keep. About two comments in three in a healthy codebase are Valuable.

JSDOC
- Judge the prose of a JSDoc block. Do not judge its type tags: a script keeps every tag whose type says something the code does not show (object shapes, unions, generics, typedef references, any @type, and all @typedef, @callback, @property, @template tags) and lets go only of tags whose type is a bare primitive or void and whose text adds nothing. A tag's description is prose and is yours to judge.

ISSUES AND ADRS
- Excuses become issues grouped by root cause, one issue per defect however many comments point at it, each listing every location and quoting each comment.
- Several comments recording one decision become one ADR.

DELIVERY
- Changes land as one pull request per area of the tree, each containing comment edits only, so each stays reviewable and mergeable while the base branch moves.

EVIDENCE
- Every verdict carries a one-sentence reason. A Stale verdict names what you checked. An Excuse verdict names the hack and where it is.
```

## Phase gates (HITL)

Three gates, each asked with the host's question idiom and waited on:

| Gate | After | The operator decides |
| --- | --- | --- |
| **1 — Cost** | Phase 0 | Proceed, narrow the scope, or stop. Auto-proceeds only at five batches or fewer. |
| **2 — Findings** | Phase 3 | Each ADR draft, individually; and whether to file the Excuse issues. |
| **3 — Delivery** | Phase 3 | The area plan. One approval covers exactly the PRs it lists, and says whether to arm auto-merge. |

Nothing in Phase 4 runs before Gate 2 closes: apply reads the outcomes the
gate records.

---

## Phase 0 — Inventory and cost preview

```bash
node .agents/scripts/comment-audit.js inventory [<path-or-glob> ...] \
  [--changed [--base <ref>]] [--exclude <glob>]... --run-id <run-id>
```

The inventory comes from the parser, never a text scan (a scanner undercounts
by about half): the JS/TS family through the syntax tree, and whole-line `#`
comments in YAML files. Consecutive line comments form one block.
Directives, licence headers and shebangs are kept without being classified. A
file that does not parse is listed under `unparseable` and never edited. Other
file types, shell scripts included, are counted under `unsupported` and left
alone: with no parser there is no proof that an edit touched only comments.

It writes `inventory.json` and `batches/batch-NNNN.json` (at most 45 comments
and 14 KB each, with the code around every comment) and prints the preview:
files, comments, what was kept or skipped and why, the batch count, the agent
count and a token estimate.

**Gate 1.** Show the preview. Above five batches, ask before dispatching.

---

## Phase 1 — Classify

Dispatch one `subagent_type: comment-classifier` per batch that has no file
under `verdicts/`, in background waves sized to the host. Each dispatch
carries:

- the Charter's CATEGORIES, ACTIONS, JSDOC and EVIDENCE sections, verbatim;
- `pass: classify`;
- the absolute batch path, `<run-dir>/batches/batch-NNNN.json`;
- the absolute verdict path, `<run-dir>/verdicts/batch-NNNN.json`.

The role file carries the verdict schema and the read-only MUSTs. A classifier
returns one line of counts; never ask it to inline verdicts.

---

## Phase 2 — Skeptic (maker-blind)

```bash
node .agents/scripts/comment-audit.js review --run-id <run-id>
```

`review` validates every verdict file against
[`comment-verdict.schema.json`](../schemas/comment-verdict.schema.json) and the
category-to-action table, and names the batches under `classify.missing` and
`classify.invalid`. Re-dispatch each of those **once**; a batch still without a
valid verdict is left alone, and every comment in it is kept.

It then writes `skeptic/batch-NNNN.json`, holding **only** the Excuse,
Decision Record and Stale verdicts: the three whose consequence is an issue,
an ADR, or a deletion resting on a factual claim. Each entry carries the
comment, its context and the claimed category. It never carries the
classifier's reason.

Dispatch one `comment-classifier` per skeptic batch with `pass: skeptic`, the
same Charter sections, the skeptic batch path, the verdict path
`<run-dir>/skeptic-verdicts/batch-NNNN.json`, and this instruction:

> Assume the claimed category is wrong. For Stale, find what the comment
> refers to and overturn to Valuable if the comment is still accurate. For
> Excuse, overturn to Valuable if the comment explains a real external
> constraint. For Decision Record, re-test the architecture-significant bar.

Run `review` again to confirm the skeptic pass is complete. An Excuse, Decision
Record or Stale verdict the skeptic has not confirmed governs nothing: `report`
and `apply` count it as `unreviewed` and keep the comment. **The skeptic's
verdict is final, and the caller never overrides either pass.** A verdict you
disagree with is corrected by adding the comment's id to
`keep-overrides.json`, which only ever keeps.

---

## Phase 3 — Findings

```bash
node .agents/scripts/comment-audit.js report --run-id <run-id>
```

`report` writes `summary.json` (counts and samples per category),
`excuses.json`, `adr-candidates.json` and `areas.json`.

1. **Group the Excuses by root cause.** Read `excuses.json` and write
   `excuse-groups.json`: one group per defect in the code, however many
   comments point at it.

   ```json
   {
     "groups": [
       {
         "group": "swallowed-errors",
         "title": "Errors are swallowed without a trace",
         "severity": "Medium",
         "rootCause": "What is wrong in the code.",
         "recommendation": "How to fix it and why it matters.",
         "acceptance": "The command or observable that proves it fixed.",
         "ids": ["c0123456789ab"]
       }
     ]
   }
   ```

   `severity` is `Critical`, `High`, `Medium` or `Low`, graded on the defect.
   Every Excuse id belongs to exactly one group.

2. **Draft the ADRs.** Read `adr-candidates.json`: the decisions that survived
   the skeptic at the architecture-significant bar. Merge candidates that
   record one decision, and write `adr-groups.json` as
   `{ "adrs": [{ "slug": "<kebab-case>", "ids": [...] }] }`. Draft each ADR in
   the project's own decisions-log layout, as `/audit-adrs` § Applicability &
   layout detection resolves it and the `documentation-and-adrs` skill defines
   it; the ADR's surface line names the file the comment came from. **A
   project with no decisions log gets no ADR**: say so, and those comments are
   kept.

3. **Re-run `report`.** With every Excuse grouped it writes
   `audit-code-comments-results.json`, an audit report with one finding per
   group, and a readable `.md` view beside it. `excuseReport` in its output is
   the path of the JSON.

**Gate 2.** Show the summary counts and samples. Then:

- show each ADR draft and ask **accept** or **decline**, one at a time;
- ask whether to file the Excuse issues. On yes, hand `excuseReport` to
  `/audit-to-stories <run-dir>/audit-code-comments-results.json`, which owns
  deduplication and creation behind its own gates and labels the Stories
  `audit::custom`.

Record the outcomes in `decisions.json`:

```json
{
  "excuseGroups": { "swallowed-errors": "filed" },
  "adrs": { "poll-not-subscribe": "accepted" }
}
```

An Excuse comment is deleted only when its group is `filed`, and a Decision
Record only when its ADR is `accepted`. A declined group or ADR keeps its
comments.

**Gate 3.** Show `areas.json` (path-prefix areas, none above 200 edited files)
and ask for approval of the delivery plan and whether to arm auto-merge.

---

## Phase 4 — Deliver, one PR per area

Work in **one dedicated worktree** created for the run from the freshly
fetched base branch, so the operator's checkout and any other live session
are never switched or edited.

1. **ADRs first.** Accepted ADRs land in their own `docs:` PR, before any
   comment they replace is deleted.
2. **Then each area**, on a branch cut from the freshly fetched base:

   ```bash
   node .agents/scripts/comment-audit.js apply --run-id <run-id> --area <area>
   node .agents/scripts/comment-audit.js verify --base origin/<baseBranch>
   ```

   `apply` edits a comment only where its text is found (at the recorded
   offset, or at its one exact occurrence when the file has moved on) and
   reports the rest as drifted. It keeps informative JSDoc tags, downgrades a
   trim that adds a word to keep, and leaves untouched any file whose
   non-comment tokens would change. `verify` re-proves, for the whole branch,
   that nothing but comments differs from the base; it must exit 0 **before**
   the formatter runs.

3. **Format, then check.** Run the project's formatter in write mode on the
   files in `touched.txt` only, then the project's typecheck, lint and full
   test commands.
4. **Open the PR** with `/git-deliver --pr`, subject
   `chore(comments): …`, the body carrying the area's `apply-report.json`
   counts and the `verify` result.

**A red test after apply is a comment a test pins.** Add the pinned ids to
`keep-overrides.json`, re-apply the area on a clean branch, and re-run. If one
bisection of the area's files does not attribute the failure to a comment,
stop and report rather than retrying.

---

## Constraints

- **Agents never edit source.** Classifiers and the skeptic write verdict
  files only; every edit is `comment-audit.js apply`.
- **Keep is the safe default.** No valid verdict, a declined decision, a
  drifted comment, a trim that adds a word, a file that fails token equality:
  each one leaves the comment as it was.
- **Comment-only PRs.** An area PR contains comment edits and the formatter's
  reflow of them, nothing else. A fix for an Excuse is its own Story.
- **The caller never overrides a verdict.** `keep-overrides.json` can only
  keep.
- **Operator-attended.** There is no `--yes`.

## See also

- [`/audit-to-stories`](audit-to-stories.md) — files the Excuse findings.
- [`/audit-adrs`](audit-adrs.md) — the decisions-log layouts an ADR follows.
- [`/git-deliver`](git-deliver.md) — opens each area PR.
- [`/mandrel-leverage`](mandrel-leverage.md) — the precedent for maker-blind
  skeptics whose verdict the caller cannot override.
