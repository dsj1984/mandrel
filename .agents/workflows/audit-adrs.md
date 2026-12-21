---
description: >-
  Audit the decisions log as a live contract — Accepted ADRs whose claims the
  tree has outgrown, broken supersede chains, structural gaps, and directional
  changes that landed with no decision recorded. A deliberately-global lens over
  whichever decisions-log layout the consumer ships.
claude-description: Audit the decisions log for stale ADRs, broken supersede chains and missing decisions.
---

# Decisions-Log (ADR) Audit

Verify that the **decisions log still describes the system that exists**.
Readers take an `Accepted` ADR as the settled answer, so one the tree has
outgrown teaches a wrong contract: that is this lens's central target.

The shared lens machinery lives in
[`helpers/audit-lens-core.md`](helpers/audit-lens-core.md). Write the report to
`{{auditResultsDir}}/audit-adrs-results.md`. Dimension values:
`Decision Drift | Supersede-Chain Integrity | Structure & Status Hygiene |
Missing Decision | Layout Conformance | Consolidation`.

## Applicability & layout detection

The [`core/documentation-and-adrs`](../skills/core/documentation-and-adrs/SKILL.md)
Policy Capsule owns the two layouts. **Both layouts keep the same entry file**,
`decisions.md`, so its presence never identifies the layout. Resolve
`<docsRoot>` from `project.paths.docsRoot` in `.agentrc.json` (default `docs`)
and detect in order:

1. **Neither `<docsRoot>/decisions.md` nor `<docsRoot>/decisions/` exists** →
   emit the not-applicable report below and stop. Never infer decisions from
   commit history.
2. **`decisions.md` only** → **single-file dated-entry layout** (the default).
3. **`decisions.md` + a `decisions/` directory** → an entry file that is
   predominantly an index is the **index + `decisions/` directory** (MADR-style)
   layout, each `decisions/NNNN-*.md` an ADR body. One that also carries full
   bodies is a hybrid, conformant **only** when every file under `decisions/`
   is reachable from the entry file by an index row or an in-entry pointer;
   otherwise a Layout Conformance finding.
4. **`decisions/` only, with no entry file** → a Layout Conformance finding:
   the ADRs are unreachable from the docs context.

**Override.** `--paths <file ...>` audits specific ADR files; `--dir <path>`
treats that directory as the decisions root. There is no `.agentrc.json` key
for the location.

## Whole-log scope (global lens)

This lens **always evaluates the whole decisions log**: a code change elsewhere
is what invalidates an Accepted ADR. It declares `"scope": "global"` in
[`audit-rules.json`](../schemas/audit-rules.json) and is exempt from the
cross-epic-leak guard. **Ignore** the block below as a filter even when it is
populated; use it only as a prioritization hint (claim-check first the ADRs
whose subject the change set touches).

```text
{{changedFiles}}
```

## Execution strategy

Run this lens as one `subagent_type: auditor` dispatch per the core's
Execution strategy. In an operator-requested fan-out on a large log, only the
Decision Drift claim-check (2.1) is worth splitting per batch of entries.

## Step 1: Deterministic structure sweep first

Adjust the paths to the detected layout or override. In order, the commands
list the entry file and ADR bodies; the status lines; the entry headings; each
entry's size, largest first (ignore non-entry headings); the file's total size;
and broken links and ADR cross-references.

```bash
ls docs/decisions.md docs/decisions/*.md 2>/dev/null
grep -rn '^\*\*Status:\*\*\|^- \*\*Status:\*\*' docs/decisions.md docs/decisions/ 2>/dev/null
grep -n '^## ' docs/decisions.md 2>/dev/null
awk '/^## /{if(n)print c"\t"n; n=$0; c=0} {c+=length($0)+1} END{if(n)print c"\t"n}' docs/decisions.md 2>/dev/null | sort -rn
wc -c docs/decisions.md 2>/dev/null
node .agents/scripts/check-doc-links.js
```

Resolve each of these from that output as a **Structure & Status Hygiene**
finding:

1. **Canonical sections.** Status, Date, Deciders, Context, Decision,
   (Alternatives Considered), Consequences. A missing `Status`, `Context`,
   `Decision` or `Consequences` is a finding, a missing `Status` the most
   severe; `Alternatives Considered` is optional.
2. **Status vocabulary.** `Accepted`, `Superseded by <ref>`, `Deprecated` or
   `Reverted (<date>)`; any other word is a finding.
   A reverted decision was **undone** rather than replaced, so it correctly has
   no successor ref.
3. **Unique, stable ids.** No shared id/anchor; MADR files use zero-padded
   sequential numbers matching their heading id.
4. **Parseable dates.** Every `Date` parses and none is in the future.
5. **Link integrity.** What `check-doc-links.js` finds inside the decisions
   surface; the rest is `audit-documentation`'s.
6. **Collapsed entries.** A retired entry collapsed per the skill's
   [Collapsing a retired entry](../skills/core/documentation-and-adrs/reference.md#collapsing-a-retired-entry)
   convention carries `Status`, `Date`, a one-line outcome and a `Full text`
   line, and is exempt from item 1's `Context`, `Decision` and `Consequences`.
   No `Full text` line, one naming a branch, or a ref that does not resolve
   (`git cat-file -e <ref>:<path>`) is a finding; so is a collapsed `Accepted`
   entry.

## Step 2: Evaluation dimensions

### 2.1 Decision Drift — **`Accepted` entries only**

Extract each **Accepted** entry's load-bearing claims (scripts, files,
directories, commands, flags, config keys, contracts, mechanisms) and verify
each against the current tree. Flag a mechanism that no longer exists, a
replaced contract, a path or command that resolves to nothing, a constraint the
tree routinely violates.

Never claim-check a `Superseded` or `Deprecated` entry: it is supposed to
describe a retired world. Those get only the chain checks (2.2), the Step 1
structure checks and the uncollapsed-body check (2.6).

**Remediation is supersede or amend, never a silent edit or deletion.** Say
which: amend when the decision holds and only details moved; supersede when the
decision no longer describes what the project does.

Severity: **High** — the code contradicts the central decision; **Medium** —
supporting details drifted while the decision holds; **Low** — cosmetic
staleness (an old path in an aside, a renamed tool in an example).

### 2.2 Supersede-Chain Integrity

- **Every supersede reference resolves** to an existing heading anchor or file.
- **No cycles**, and no entry superseding itself.
- **Index ↔ entry agreement** — an index or summary-table row's status matches
  the ADR body's.
- **Partial supersessions name what survives.** An unscoped "partly superseded"
  is a finding.
- **No two Accepted entries contradict each other** on one subject; the earlier,
  never marked superseded, is the finding.

### 2.3 Structure & Status Hygiene

Promote the Step 1 items here, tersely: the entry and the missing or malformed
element.

### 2.4 Missing Decision

A directional change that landed with **no** decision recorded. Search only
since the newest entry's `Date`:

```bash
git log --since=<newest-ADR-date> --pretty='%h %s' -- . | head -50
```

Flag only **directional** changes: a mechanism retired, a contract cut over, a
dependency or platform swapped, an architectural seam moved. Never routine
features, fixes or refactors. If nothing directional landed, record a single
`Info` observation.

### 2.5 Layout Conformance

An unreferenced ADR body under `decisions/`, a `decisions/` directory with no
entry file, or an index that disagrees with the directory about which ADRs
exist.

### 2.6 Consolidation

Every task that loads the docs context pays for the entry file, so report where
the same decisions fit in fewer bytes. Name the entries and their Step 1 sizes
in Current State.

- **Roll-up cluster.** Three or more `Accepted` entries recording successive
  settings of one parameter or successive amendments to one decision (a ceiling
  raised one entry at a time), replaceable by one current-state statement.
  Distinct mechanisms sharing a file or subsystem are **not** a cluster. One
  finding per cluster. Remediation: one new ADR stating the standing decision,
  its current value and the rule that the next such change **amends** it; mark
  each member `Superseded by <roll-up>` and collapse it per the convention in
  Step 1 item 6.
- **Uncollapsed retired entries.** `Superseded`, `Deprecated` or `Reverted`
  entries whose full body still sits in the entry file. One aggregated finding;
  collapse each per the same convention. Never reported for files under
  `decisions/`.
- **Oversized body.** An `Accepted` body in the entry file over **8 KB**.
  Remediation: move it verbatim to `decisions/<id>.md`, leaving the heading,
  status lines, a one-paragraph decision and a pointer.
- **Outgrown log.** An entry file with more than **30** in-force bodies or over
  **100 KB**. One finding recommending the index + `decisions/` directory
  layout. It **replaces** the Oversized-body findings (list the largest entries
  as evidence); roll-up and uncollapsed findings are still reported.

The three thresholds are defaults an operator may override when invoking the
lens.

Severity: **Medium** — an outgrown log, or a roll-up cluster of five or more
entries; **Low** — every other. A Consolidation finding is never High.

## Not-applicable report

With no decisions log and no `--paths` / `--dir` override, emit this and stop:

```text
# Decisions-Log (ADR) Audit Report

## Executive Summary

**Not applicable** — this project keeps no decisions log (no `decisions.md`
entry file and no `decisions/` directory under the configured docs root), so
the ADR lens has nothing to inspect and was skipped.

Self-cross-check: kept 0 / dropped 0.
Severity tally: Critical 0 / High 0 / Medium 0 / Low 0

## Detailed Findings

_None — lens not applicable._
```

## Constraint (lens-specific carve-out)

The single write is the report: never edit, supersede, collapse, move,
renumber, reformat or delete an ADR. Run `check-doc-links.js` in its default
read-only mode only. Documentation staleness outside the decisions surface
belongs to [`audit-documentation`](audit-documentation.md); architectural
boundary violations belong to `audit-architecture`. Judge whether a recorded
decision still matches the tree, never whether it was a good one.

## Report additions

Beyond the core's skeleton (Executive Summary + Detailed Findings), the report
shows what was claim-checked versus only chain-checked:

```markdown
# Decisions-Log (ADR) Audit Report

## Decision Coverage

| ADR | Status | Checked |
| --- | --- | --- |
| [id, title] | [Accepted · Superseded · Deprecated · Reverted] | [Claims + chain · Chain only] |
```
