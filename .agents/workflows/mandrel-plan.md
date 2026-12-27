---
description:
  Unified planning entry point. Interrogate → author → persist. Emits one
  Story by default; splits into N>1 only under the default-single split policy.
claude-description: Plan work into agent-ready Stories from a prompt, a notes file or existing tickets.
---

# /mandrel-plan

> **Lean spine.** Happy path + gate list; each `ref` link opens the one
> reference section that holds the detail.

## Inputs

Single planning path — there is no Epic/Story router, no split-triage
`epic|story` verdict (Gate #3's container groups, never routes). **Derive the
mode from what the operator typed, announce it, act**:

| Invocation | Mode | Behavior |
| --- | --- | --- |
| `/mandrel-plan` | ask | Ask what to plan; nothing runs first. |
| `/mandrel-plan add a --json flag to doctor` | seed | Ideation from prose → **one Story by default** → persist. |
| `/mandrel-plan temp/notes/idea.md` | seed-file | Same, from notes. An existing file is a path, not prose. |
| `/mandrel-plan 4712[,4713…]` | tickets | Fetch issue(s), analyze into proper Stories (prefer N=1 rewrite). |
| `/mandrel-plan 4712`, already delivered | amends | Amend a shipped Story from a **delta envelope**. |

**Resolving a bare id.** Read live state rather than asking: `agent::done` can
only be amended, an open unplanned issue only planned. **Announce the
derivation**. Ask **only** for an open Story already at `agent::ready`.

## Saying what you want

No flags to remember — state intent; the workflow fills in the CLI
([ref](helpers/plan-reference.md#input-mode)). Run scripts with `--help`.

`--yes` is **runner-set, never operator-typed** — cron, `/loop`, and headless
dispatch set it to mean *nobody is at the keyboard*, which auto-proceeds the
gates below (#1 and #2) and skips #3. Never offer it to an operator.

## Default-single split policy

Author **one Story** unless the pieces have **near-zero overlap** or sit across
an **architectural seam** ([ref](helpers/plan-reference.md#split-policy)).

## Procedure

### 1. Interrogate

```bash
node .agents/scripts/plan-context.js --seed "<seed>"
# or: --seed-file <path> | --tickets 123,456 | --amends #<id>
```

Apply the digest's non-null `sessionTitle` ([runbook](../docs/runbooks/session-titles.md#applying-a-title)).

It writes the envelope and **`stories.template.json`** (step 2's skeleton) to
`<tempRoot>/plan-<slug>/` and prints a digest naming both; `--out` overrides
the path. Persist auto-discovers the envelope from `--plan-dir` and derives
source ids from its `sourceTickets[]`.

The envelope carries docs context, the story-author prompt (`systemPrompts.story`,
plus `systemPrompts.storySplitRules` for an N>1 draft and
`systemPrompts.storyTicketsRules` in tickets mode), `sourceTickets[]`,
`duplicates[]` (open **Stories**, never Epics; the digest names each with its
title, score and link), `epicCandidates[]` +
`dependencyCandidates[]` (Gate #3; path collisions), `priorFeedback` and
advisory `complexitySignals` (**no routing authority**). An envelope over the
planner-context ceiling is written truncated with a `truncated` note, never
refused. `systemPrompts.story` ends with the project's planning guidance
(`planning.guidanceFile`, default a root `PLANNING.md`; at most 8,000
characters, a cut recorded in `planningGuidance`): rules your Spec must state.

**Triage each unknown by resolver** ([ref](helpers/plan-reference.md#unknown-triage)): an
**AFK** unknown (research settles it) is resolved before authoring, never
assumed; a **HITL** unknown goes to Gate #1. Under `--yes` do not ask free-form
operator questions — AFK unknowns are still researched; only HITL unknowns land
in Key Assumptions, each a decision-made-by-default.

**Gate #1** — STOP only when a HITL unknown the operator owns exists or
`duplicates[]` is non-empty (planning a duplicate of open work stays the
operator's call): confirm the sharpened plan intent and settle it. Otherwise
announce the sharpened intent and the advisory line, and continue to
authoring. The advisory line names what the envelope surfaced — any
`duplicates[]` (the stop above), open `intake` rows, a truthy
`memoryPoolAdvisory.recommend`, a truthy `complexitySignals.uiSurface`
naming [`/prototype`](prototype.md) (never invoke it here) — as
**one advisory line** under the gate; the line itself never reroutes the run
([ref](helpers/plan-reference.md#advisory-line)).
A non-null `duplicateCheckError` in the digest means the open Stories could not
be read: tell the operator the duplicate check did not run, never that there
are no duplicates, then continue.
Under `--yes`, auto-proceed.

### 2. Author

**One-shot authoring.** From `stories.template.json`, author `stories.json`
in one pass. `body` is markdown **or** a structured object;
persist parses either, serializes canonical markdown and syncs top-level
`acceptance[]` / `verify[]` in — never dual-author them.

Nothing inventories the repo: read each file you cite.
Fields: [ref](helpers/plan-reference.md#entry-shape).

**Reference image.** When how something looks matters, name an image in
`## Spec` by repo path or issue attachment URL. The deliverer compares the
running app with it.

Artifacts under `temp/plan-<slug>/`: `stories.json` (**length 1 by default**;
a Spec is as long as the work needs, inline, never under `docs/`) and optional
`techspec.md` (**N===1 only**, folded into `## Spec`). Use the envelope
`systemPrompts.story`; split only under the policy above, and when you do,
read `systemPrompts.storySplitRules` too. In **tickets mode** also read
`systemPrompts.storyTicketsRules`.

**Tickets mode:** every Story authors a top-level `supersedes[]`. Persist
refuses an id claimed twice or one that was not a source; an unclaimed source
id is assigned to the primary Story with a warning
([shape](helpers/plan-reference.md#supersedes)).

The maker-blind **pre-mortem** critic is not a step of this spine: only when
the operator asks for it, spawn one fresh `general-purpose` sub-agent on the
draft files with the [charter](helpers/plan-reference.md#pre-mortem).

### 3. Persist

**Gate #2** — STOP for approval before persist when the draft carries **more
than one Story** (a split always earns operator eyes), or when the operator
asked to review: stop here, before the command below. No flag carries it.
Under `--yes`, auto-proceed.

**One-for-one (tickets mode, one source → one Story)** — ask the operator
(the host's question idiom, § 1.A): **Rewrite #N in place (Recommended)** or **File a new Story
and close #N** (`--no-rewrite-source`). Under `--yes`, rewrite
([ref](helpers/plan-reference.md#rewrite-in-place)).

**Gate #3 — adopt, else create.** Offer the top `epicCandidates[]` Epic at
**any N** (`--epic <id>`); else, at **N>2**, a new container (`--epic-title` /
`--epic-goal`). Never unasked ([ref](helpers/plan-reference.md#container-epic)).

**One command, one pass.** Persist runs every gate before its first write —
including the **same-wave collision refusal**, which rejects an N>1 draft whose
siblings declare a common path (merge them, or order them with `depends_on`) —
and, when the gate list comes back clean, creates the issues in the same
invocation:

```bash
node .agents/scripts/plan-persist.js \
  --stories temp/plan-<slug>/stories.json \
  --plan-dir temp/plan-<slug> \
  [--tech-spec temp/plan-<slug>/techspec.md] \
  [--source-tickets 123,456] \
  [--epic <id> | --epic-title "<name>" --epic-goal "<one paragraph>"]
```

The run lists its **persist warnings** (a path in the text or in `references[]`
that is absent at base, an empty `verify[]`, a source id assigned to the primary
Story by default, an open question in a body), the repairs it applied
(both listed in `plan-persist.js --help`), and one line naming the declared paths that
are **new at base**, where a mistyped path shows. Read them; they never stop the
persist. **Exit 3** means a new page has no navigation entry: the refusal says
what to add to `stories.json`.

Persist creates `type::story` issue(s), `blocked by #<id>` footers for every
`depends_on` edge, and on a Gate #3 yes links them under a `type::epic`
container (adopted or new). `agent::ready` is the **last** label written, once
every Story and edge exists. stderr and the JSON on stdout name every Story id
in delivery order, with the deliver command. Tickets mode rewrites a one-for-one
source in place, else comments on and closes each source id
([ref](helpers/plan-reference.md#closing-sources)). A run that failed midway resumes on the same
command, over an unedited draft ([ref](helpers/plan-reference.md#resume)).

After a clean persist, end on the closing question card: the first title of
the session (the result's non-null `sessionTitle`) as a rename ask, then the
result's `nextActions[]` — never a prose "run `/mandrel-deliver`" line
([runbook](../docs/runbooks/session-titles.md#ending-a-workflow)).

## Constraints

- `/mandrel-plan` never starts delivery — its Stories land via
  [`/mandrel-deliver`](mandrel-deliver.md).
- Duplicate search targets open Stories (`type::story`), not Epics; and
  deterministic gates still fail closed under `--yes`.
- A container Epic is never a work item and only an **open** one is adoptable;
  linkage is parent→child only.
- `depends_on` takes a sibling slug or `#<id>` (open Story).

## See also

[`/mandrel-deliver`](mandrel-deliver.md), [`/audit-to-stories`](audit-to-stories.md),
[`/mandrel-leverage`](mandrel-leverage.md) (evidence-cited bets that chain in
as seeds).
