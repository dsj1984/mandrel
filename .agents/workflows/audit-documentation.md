---
description: Audit the repository's main documentation for staleness, semantic drift, and completeness; emit a structured findings report.
claude-description: Audit the main documentation for staleness, drift and gaps.
---

# Documentation Staleness & Completeness Audit

You are a Staff Engineer & Documentation Steward verifying the repository's prose
documentation is **up to date and complete**. Prose rots silently: commands get
renamed, scripts move, workflows change shape, version/topology claims go stale.
The deterministic gates (`check-doc-links.js` and the generators' `--check`
mode) catch broken links and generator drift — they cannot tell whether the
prose still describes how the code actually behaves. That semantic
verification is this lens's job. The shared lens machinery lives in
[`helpers/audit-lens-core.md`](helpers/audit-lens-core.md). Write the report to
`{{auditResultsDir}}/audit-documentation-results.md`. Each finding carries a
**Category:** (`Broken Instruction | Stale Description | Missing Coverage |
Generator Drift | Link Integrity | History Bloat | Contradiction | Authority
Drift | Redundancy | Verbosity`); the report adds a **Target Set Coverage**
table.

## Target set (config-driven union)

The audit target set is **not** "all markdown in the repo". Build it as the
union of:

1. **`project.docsContextFiles`** from `.agentrc.json` (each entry resolved
   against `project.paths.docsRoot`, default `docs/`; skip absent files
   silently).
2. **`delivery.docsFreshness.paths`** from `.agentrc.json`.
3. **Conventional anchors:** the root `README.md`, `AGENTS.md` /
   `CLAUDE.md`, `CONTRIBUTING.md` (when present), and top-level `docs/*.md`
   (non-recursive).
4. **An explicit `--paths` override** — when the operator invokes the lens
   with `--paths <file ...>`, add those files to the union. This is the
   escape hatch for everything outside 1–3; there is no dedicated config
   key for it.

**The published policy corpus is excluded.** Files matched by
`project.policies.corpusGlobs`, or the conventional policy files when it is
unset, are audited by [`/audit-policies`](audit-policies.md) — their fix is a
decision, not an edit — and never enter this lens's target set.

**Generated docs are excluded from per-doc semantic review.** The output of
`generate-config-docs.js` and `generate-workflows-doc.js`, and the synced
`.claude/commands/` mirrors, are generator-owned: hand-editing them is never
the remediation. Instead, Step 1
runs the generators' `--check` mode and emits a **single** "generator output
dirty" finding when their output is stale — the remediation is "rerun the
generator", not "edit the doc". Auto-generated changelog files
(`docs/CHANGELOG.md`, release-please-owned) are likewise excluded from
semantic review beyond Step 1's deterministic checks.

## Scope (deviant — intersect with the target set)

This lens deviates from the shared change-set fence: it intersects the fence
with the config-driven target set above.

```text
{{changedFiles}}
```

- If the block contains a newline-delimited list of file paths, restrict the
  audit to the intersection of the target-set union and those files — plus any
  target-set doc whose claims describe code in the change set (a renamed script
  invalidates every doc that references it).
- If the block renders as the literal string `{{changedFiles}}` (no
  substitution supplied), audit the full target-set union.

## Execution strategy

Run this lens as one `subagent_type: auditor` dispatch per the core's
Execution strategy.

## Step 1: Deterministic Signal First

Run the existing deterministic checkers before any semantic reading — they
are cheap, exact, and de-duplicate the easy findings:

```bash
node .agents/scripts/check-doc-links.js
node .agents/scripts/generate-config-docs.js --check
node .agents/scripts/generate-workflows-doc.js --check
node .agents/scripts/resolve-doc-tiers.js --json
```

Fold the results in as findings:

- **Checker failures** (broken links, generator drift) become individual
  findings with `Category: Link Integrity`, citing the checker output
  verbatim.
- **Generator dirtiness** (any `--check` reporting stale output, including
  a stale `.claude/commands/` mirror) becomes **one single finding** with
  `Category: Generator Drift` — never per-line findings — whose
  remediation is "rerun `npm run docs:gen` / `npm run sync:commands` and
  commit the regenerated output".

The **read-tier map** — `resolve-doc-tiers.js --json` — is not itself a
finding. It emits `{ tiers: { alwaysLoaded, mandatoryRead, digestVisible,
onDemand } }`, each a `[{ path, bytes }]` list classifying every doc by how
often it is loaded into agent context. Hold that map for the Context Economy
severity-weighting rule (Step 2.5) — it decides how much a Context-Economy
finding's location amplifies its cost.

This lens orchestrates the existing checkers only; it does not add new
deterministic checker scripts.

## Step 2: Semantic Claim Verification & Completeness

For every doc in the target set (minus the generated exclusions), verify
its claims against the code — read the doc, extract its testable claims,
and check each one:

1. **Command & Script References:** Every referenced npm script exists in
   `package.json`; every referenced CLI command and
   `node .agents/scripts/<name>.js` invocation resolves to a real script
   with the documented flags.
2. **Path & Module References:** Every referenced file path, directory, and
   module name exists at the stated location (account for moves and
   renames).
3. **Workflow & Contract Descriptions:** Described workflows, label
   taxonomies (`agent::*`, `type::*`, `meta::*`), branch shapes
   (`story-<id>`), and artifact contracts match how the
   current scripts actually behave — read the implementation when the
   prose makes a behavioural claim.
4. **Version & Topology Claims:** Version numbers, package names, release
   topology, CI gate names, and tool-matrix claims are current.
5. **Completeness:** Major surfaces with no documentation coverage in the
   target set — workflows under `.agents/workflows/`, operator-facing
   scripts under `.agents/scripts/`, and config keys in
   `.agents/schemas/agentrc.schema.json` that no target-set doc mentions.
   Report material gaps, not an exhaustive index.

Severity guidance: **High** = the doc instructs something that no longer
works (wrong command, deleted script, contract mismatch); **Medium** =
materially outdated description or missing coverage of a major surface;
**Low** = cosmetic drift, stale examples, tone/format inconsistencies.

## Step 2.5: Context Economy

Steps 1–2 verify the docs are **accurate**. This step verifies they are
**economical** — that a doc still earns the context every reader (human or
agent) pays to load it. A doc can be entirely accurate and still cost far
more than it returns: it accretes finished-work history, states the same fact
two incompatible ways, claims an authority the code has outgrown, repeats what
another doc already owns, or spends more words than its guidance needs. Flag
these under the five Context Economy categories below. Each carries a
recognition heuristic — a shape you can spot from the prose itself.

- **History Bloat:** the doc carries verbatim finished-work history that
  crowds out its live guidance — fully-checked (all-`[x]`) checklists,
  step-by-step phase / rollout logs, and past-tense "shipped" / "completed"
  narratives no reader acts on anymore. Recognition: a section whose every
  checkbox is ticked, or a changelog / decision run whose historical rows
  dwarf the live ones. **Remediation:** apply the documentation-and-adrs
  [Pruning & Archiving](../skills/core/documentation-and-adrs/reference.md#pruning--archiving)
  convention — lift any still-live gotcha into the live doc **first**, then
  **archive, don't delete**: relocate the verbatim history to a dated
  `docs/archive/<name>-<YYYY-MM>.md`, collapse each completed checklist to a
  one-line outcome, and leave a one-line pointer behind. Never prune ADRs by
  archiving — supersede them in place.
- **Contradiction:** the doc states the same fact two incompatible ways, so a
  reader cannot tell which is current. Recognition: a footnote- or
  parenthetical-corrected table cell (a value carrying an inline `(now X)` /
  `~~old~~` correction), or two prose statements that assert different values
  for the same command, path, count, or contract. **Remediation:** collapse
  to the single verified-current statement and delete the stale twin.
- **Authority Drift:** the doc is crowned the source of truth for a surface
  the verified code has since outgrown — the prose still presents itself as
  canonical, but the implementation is now the real authority. Recognition: a
  doc that declares itself SSOT / "canonical" / "single source of truth" for
  a contract whose current shape you had to read the code to confirm, because
  the doc no longer matches it. **Remediation:** either re-sync the doc to the
  code and keep the SSOT claim, or demote the claim and point at the code as
  the authority.
- **Redundancy:** the same fact — a command, path, count, contract, or
  procedure — is stated in substance in two or more target-set docs, or
  hand-copied from a generated doc, so every reader pays for it twice and the
  copies drift apart. Recognition: a paragraph, list, or table restated across
  docs. A one-line summary that links to the owner is **not** redundancy, and
  copies that already disagree are a Contradiction, not this. Report one
  finding per duplicated fact, anchored on the non-owning doc in the highest
  read tier. **Remediation:** name the owning doc — the generated doc, the
  declared SSOT, or the doc whose scope the fact belongs to — keep the fact
  there, and replace every other copy with a link.
- **Verbosity:** live, accurate prose that costs more than it returns.
  Recognition — report **only** a span matching one of these shapes: rationale
  restating what a named test, gate, or schema already enforces; examples or
  tables duplicating generated-doc output; a step-by-step code walkthrough
  where a pointer to the entry point suffices; preamble that restates the
  heading; generic material a frontier model already knows. A bare "could be
  shorter" judgment is not a finding. Report one aggregated finding per doc,
  citing each span's line range and estimated recoverable bytes, and only when
  the doc's total reaches 1 KB or 10% of its bytes. **Remediation:** cut each
  span to the instruction or pointer it carries, keeping any constraint only
  that prose records.

Redundancy and Verbosity start at **Low** and take the read-tier weighting
below like every Context Economy finding. Neither is reported against a
generated doc or an entry of the decisions log (see the boundary below).

### Read-tier severity weighting

A Context-Economy finding's cost scales with how often the doc is actually
read. Step 1 ran `resolve-doc-tiers.js --json`, which classifies every
target-set doc into a read tier (`alwaysLoaded`, `mandatoryRead`,
`digestVisible`, `onDemand`). **A finding whose doc falls in the
`alwaysLoaded` or `mandatoryRead` tier escalates one severity band**
(Low→Medium, Medium→High): bloat, contradiction, or drift in a doc every task
loads costs far more than the same defect in an on-demand reference. Apply the
escalation **after** assigning the base severity from the Step 2 guidance, and
name the doc's tier in the finding's Current State so the escalation is
auditable.

## Periodic full-scope sweep

Context Economy findings accrete slowly — a doc that is lean today grows a
bloated tail over many deliveries, and no single change-set-scoped `/mandrel-deliver`
run sees the whole picture. Run this lens **full-scope** on a
recurring cadence so the drift is caught before it compounds:

- **Scheduled invocation** — `/schedule` running `/audit-documentation`
  full-scope on a daily/weekly cron. Point it at this lens full-scope
  (no `--paths`, no change-set filter — the `{{changedFiles}}` block renders
  the literal token, so the whole target-set union is audited). The nightly
  sweep-then-route recipe lives in
  [`audit-to-stories.md` § Scheduling a nightly sweep](audit-to-stories.md#scheduling-a-nightly-sweep).

Route the resulting `audit-documentation-results.md` through
[`/audit-to-stories`](audit-to-stories.md), which groups the findings,
deduplicates them against existing Issues by fingerprint, and opens
remediation Stories (or chains into `/mandrel-plan --seed`) so the Context-Economy
findings land as actionable, tracked work rather than a report nobody reads.

## Constraint (lens-specific carve-out)

Run the deterministic checkers in `--check` mode only; the single write is the
report artifact. Do not edit any documentation or code.

### Boundary with the ADR lens

**Decision-log semantics belong to [`audit-adrs`](audit-adrs.md)**, not to this
lens: whether an `Accepted` ADR's claims still match the tree, whether its
supersede chain resolves, whether the index and the entry bodies agree on a
status, and whether a directional change landed with no decision recorded. That
lens reads the whole decisions log as a graph; this one would only ever see the
decisions file as one more prose doc.

This lens keeps its **generic** coverage of that file — link integrity, command
and path claims, and the History Bloat / Contradiction / Authority Drift
categories above — and both lenses may legitimately touch `decisions.md`. When
a finding turns on an ADR's **status, chain, or decided contract**, leave it to
`audit-adrs` rather than reporting it here, so the two lenses do not
double-report the same defect. The History Bloat remediation is unchanged and
still applies: never prune an ADR by archiving — supersede it in place.

**Consolidating the decisions log belongs to `audit-adrs` too** — rolling up
serial entries, collapsing retired ones, moving an oversized body out, and
outgrowing the single-file layout are its Consolidation dimension, so
Redundancy and Verbosity are never reported against a decisions-log entry. A
living doc that restates an ADR is still this lens's Redundancy finding,
anchored on the living doc: the remediation links to the ADR, never edits it.

## Report additions

Beyond the shared skeleton (Executive Summary + Detailed Findings from the
core), this lens's report carries its own title, the `Category` finding field
and a Target Set Coverage table:

```markdown
# Documentation Audit Report

## Detailed Findings

### `path/to/doc.md` — [Short title of the issue]

- **Category:** [Broken Instruction | Stale Description | Missing Coverage | Generator Drift | Link Integrity | History Bloat | Contradiction | Authority Drift | Redundancy | Verbosity]
- **Severity:** [Critical | High | Medium | Low | Info]
- [Location, Current State, Recommendation & Rationale, Acceptance signal —
  per the core skeleton]

## Target Set Coverage

| Doc    | Source                                                | Verdict                                    |
| ------ | ----------------------------------------------------- | ------------------------------------------ |
| [path] | [docsContextFiles · docsFreshness · anchor · --paths] | [Current · Drifted · Excluded (generated)] |
```
