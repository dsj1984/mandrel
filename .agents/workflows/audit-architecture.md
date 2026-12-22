---
description: Audit architectural boundaries, module coupling, layering violations, and shipped-but-uncalled seams; emit a structured findings report keyed to the canonical severity scale.
claude-description: Audit module boundaries, coupling, layering violations and uncalled seams.
---

# Architecture & Clean Code Audit

Read-only structural review. Recommendations never alter external APIs or
business logic. The shared lens machinery lives in
[`helpers/audit-lens-core.md`](helpers/audit-lens-core.md). Write the report to
`{{auditResultsDir}}/audit-architecture-results.md`. Each finding adds
**Impact:** and **Category:**; the report adds **Triage Summary** and
**Architecture Guardrail Coverage**.

## Scope

Per the core's Scope interpretation:

```text
{{changedFiles}}
```

## Execution strategy

Run this lens as one `subagent_type: auditor` dispatch per the core's
Execution strategy.

## Step 0: Tool-first detection (mandatory — run before any LLM dimension)

The checkers are the spine of the report; the Step 1 dimensions interpret and
rank what they surface. Drop a structural claim that no tool grounds and no
Step 1 dimension covers, or route it to `audit-clean-code`.

1. **Cycle detection.** Each cycle is an **Automated Architecture Guardrails**
   finding.

   ```bash
   node .agents/scripts/check-arch-cycles.js
   ```

   Checker unavailable: `npx madge --circular <srcDir>` or
   `npx depcruise --validate <config> <srcDir>`.

2. **Dead-export detection.** Cede merely-unreferenced exports to
   `audit-clean-code`'s Dead Code dimension; keep dead *wiring* for dimension 3.
   The checker cannot see a fully-referenced writer with no reader: trace that
   shape by hand.

   ```bash
   node .agents/scripts/check-dead-exports.js
   ```

   Checker unavailable: `npx knip --production`, a silent no-op without the
   `!`-suffixed entry patterns [`audit-clean-code`](audit-clean-code.md)
   documents.

3. **Hotspot ranking.** Rank the implicated modules by fan-in / fan-out and by
   churn (`git log --format= --name-only -n 200 | sort | uniq -c | sort -rn`).
   Lead the Triage Summary with the module high on both.

4. **Non-JS ecosystems.** Run each detected rung per the core's
   [Ecosystem detection](helpers/audit-lens-core.md#ecosystem-detection); Go and
   Rust use its fallback table. **Python** (rank hotspots from the `pydeps`
   graph):

   ```bash
   pydeps <package> --show-cycles --no-output   # import graph / cycles
   lint-imports                                 # import-linter layer contracts
   vulture <srcDir>                             # dead-export / dead-wiring candidates
   radon cc -s -n C <srcDir>                    # complex units to check for interleaved I/O
   ```

A checker for a **detected** ecosystem that exits non-zero is itself an
**Automated Architecture Guardrails** finding (the guardrail is broken). An
absent checker is the core's Low `Standardization` gap.

## Step 1: Analysis Dimensions

Grade **Impact** (this lens's label for severity) on the core's
[Severity scale](helpers/audit-lens-core.md#severity-scale):
`Critical | High | Medium | Low | Info`, no other word. A data-losing or
release-blocking architectural defect is **Critical**; a grounded observation
that asks for no work is **Info**. Grade the risk itself, independent of the
**Category** effort axis: Quick Wins typically land High and Structural Changes
Medium/High, but neither is derived from the other.

> **Boundary with `audit-clean-code`.** It owns over-engineering &
> abstractions, cognitive load & nesting, dead code & redundancy, naming &
> self-documentation, and coupling & cohesion; do not duplicate them. It asks
> whether a symbol is referenced at all; this lens asks whether a **live
> production path** reaches it.

1. **Testable Surface (Humble-Object Boundary):** Flag modules that interleave
   I/O (`fs`, `child_process` / `exec` / `spawn`, network, database, GUI or
   terminal rendering) with a branch, calculation or validation rule that can
   then only be exercised by standing up the real thing. Name the
   module/function, the trapped logic, the I/O it is bound to, and the seam:
   the pure function or port to extract and where the I/O adapter calls it (per
   the unit-tier mocking rule in
   [`rules/testing-standards.md`](../rules/testing-standards.md)).
   - **High** — a substantial decision surface (multiple branches, a
     non-trivial algorithm, a validation/parsing rule) reachable only through
     the live environment.
   - **Medium** — moderate logic mixed with I/O, contained to one module, with
     a feasible seam.
   - **Low** — thin or incidental coupling; extraction is optional polish.

2. **Automated Architecture Guardrails:** Are the project's boundaries encoded
   as **deterministic, automated checks** rather than convention? Where the
   project's shape makes the axis relevant, assess:
   - Layer direction (no upward imports).
   - Feature / module boundaries (no sibling-internal imports).
   - Server/client separation, both ways.
   - Workspace package boundaries (declared siblings only; no cross-package
     deep imports into `src/`).
   - Public entrypoints (imports only via declared `exports` / barrel).
   - Circular dependencies between modules or packages.
   - Forbidden deep imports (past `index.ts`, from `dist/`, private
     `_internal` paths).

   Evidence to look for:
   - **Documented architecture boundaries** — `docs/architecture.md`, ADRs
     (`docs/adr/**`, `docs/decisions/**`), package READMEs, module-level docs.
   - **Automated boundary checks** — `package.json` scripts, CI workflows,
     module-shape tests, ESLint (`eslint-plugin-boundaries`,
     `eslint-plugin-import` `no-restricted-paths` / `no-internal-modules`,
     `@nx/enforce-module-boundaries`), `.dependency-cruiser.*`, `madge`,
     `tsconfig` `references`, package `exports` / `main` / `types`, custom
     scripts in `scripts/` or `tools/`.

   Recommendations MUST prefer the lightest **project-local** tooling (an ESLint
   rule, a `dependency-cruiser` config, an npm script, a CI step). They are
   advisory: never propose new Mandrel quality gates, baseline kinds,
   close-validation steps, dependencies or harness subsystems.

   **Scope-mode behavior.** Maturity is a repo-wide property. When the
   `{{changedFiles}}` fence holds a file list, skip the per-axis evaluation, set
   `Current Maturity` to `Not Assessed — scoped run` and mark the remaining
   coverage fields `n/a`.

3. **Shipped-But-Never-Wired Seams (mandatory).** Report shipped code that
   **no live production caller** ever reaches. A green suite is not evidence of
   a live path; only a caller is. Walk each seam **from the consumer
   backwards** and name the production entry point you traced to, or state that
   you could not reach one, which is the finding. Cover at least:

   - **A produced-but-never-consumed artifact.** Something computed, stamped,
     written or returned that nothing downstream reads: an envelope field no
     consumer parses, a file or log never opened, a marker with no reader.
   - **An optional field nothing populates.** A parameter, config key or schema
     property a consumer branches on that no caller ever sets, so the default
     silently *is* the behaviour.
   - **An exported seam with no in-tree caller** that the core's exclusion list
     does not bless (test seam, CLI/`exports` entry point, dynamic
     reachability). Cite the exclusion and drop it when one applies.

   A dead *guard, gate, or enforcement path* is **High** or **Critical**: the
   protection has never been in force. Dead reporting or convenience wiring is
   **Medium**. The **Acceptance signal** must prove the path is live: a test
   that fails when the caller is removed, or a trace from the production entry
   point to the seam. A unit test of the seam itself is not that signal.

### Maturity Rubric

Pick the highest level the evidence supports.

| Level | Definition |
| --- | --- |
| **Strong** | Documented boundaries **and** an automated check **and** CI fails the build on violation. |
| **Partial** | Documented boundaries **or** an automated check exists, but the pair is incomplete or CI does not enforce it. |
| **Missing** | Neither exists, in a codebase whose shape (layered, multi-package, server/client split, feature-sliced) would benefit. |
| **Not Applicable** | No meaningful layering to guard (single-package utility, one-file script, flat content repo). |

## Report additions

Added to the core's skeleton:

```markdown
# Architecture & Clean Code Review

## Detailed Findings

### `path/to/primary-file.ext` — [Short title of the issue]

- **Dimension:** [the Step 1 dimension]
- **Impact:** [Critical | High | Medium | Low | Info]
- **Category:** [Quick Win | Structural Change]
- [Location, Current State, Recommendation & Rationale, Acceptance signal —
  per the core skeleton]

## Triage Summary

### Quick Wins (Low Effort, High Impact)

- [List 2–3 immediate, safe refactors.]

### Structural Changes (Medium/High Effort, Architectural Impact)

- [List 2–3 larger refactors.]

## Architecture Guardrail Coverage

- **Current Maturity:** [Strong | Partial | Missing | Not Applicable | Not Assessed — scoped run]
- **Documented Boundaries / Automated Checks Found / CI Enforcement / Axes Covered / Recommended Next Step:** [per the Maturity Rubric — a single lightest project-local improvement, advisory only, no Mandrel-owned harness changes]
```
