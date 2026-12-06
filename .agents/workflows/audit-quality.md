---
description: Audit test coverage gaps, flaky tests, missing assertions, and test-pyramid balance; recommend a remediation batch.
claude-description: Audit test coverage gaps, flaky tests, weak assertions and test-pyramid balance.
---

# Testing & Quality Assurance Audit

You are a Principal SDET & Quality Architect auditing the repository's testing
infrastructure, coverage, flaky tests, mocking strategy, and test-pyramid
balance — and, in Story-scoped mode, evaluating the implemented tests against
the Story under audit. The shared lens machinery lives in
[`helpers/audit-lens-core.md`](helpers/audit-lens-core.md). Write the report to
`{{auditResultsDir}}/audit-quality-results.md`. Each finding carries a
**Category:** (`Flakiness | Coverage | Performance | Mocking | Test Plans`); the
report adds a **Test Strategy Assessment** table (Unit / Integration / E2E /
Test Plans / Property-Based Testing: Healthy / Needs Work / Missing, or `N/A`
for Property-Based Testing when no module is a candidate).

## Scope

Per the core's Scope interpretation:

```text
{{changedFiles}}
```

## Execution strategy

Run this lens as one `subagent_type: auditor` dispatch per the core's
Execution strategy.

## Step 0 - Mode split + tool-first artifact read (mandatory)

**Resolve the mode first**, then read the numbers before judging. The two modes
do not share a Step 0 — a codebase-wide run must not try to read a Story it was
never given.

- **Story-scoped mode** (the change-set fence is populated with a change set):
  read the Story under audit — its `## Goal`, inline `acceptance[]` /
  `verify[]`, and folded `## Spec` — to identify the target features, and scope
  the audit to the change set and its direct dependencies.
- **Codebase-wide mode** (the fence renders the literal `{{changedFiles}}`
  token): there is **no Story** — do not look for one. Audit the whole test
  surface, ranked (below).

**Read the committed test-quality artifacts as evidence** (both modes). This
lens grounds every coverage/quality claim in the metrics the delivery gates
already compute and commit, rather than prose-scanning the tests:

- `baselines/coverage.json` — per-file line/branch coverage. Cite the covered
  ratio for any file you flag as under-tested.
- `baselines/crap.json` — the CRAP score (complexity × uncoveredness). A high
  CRAP row is a measured "complex **and** under-tested" hotspot — the single
  strongest coverage-gap signal.
- `baselines/mutation.json` — mutation-testing survivors where present: tests
  that execute code without asserting on it (coverage without confidence).

**When `baselines/*.json` do not exist** (a consumer that does not run
Mandrel's baseline gates, or a non-JS repo), measure from the ecosystem's own
tools instead of reporting the missing baseline. Detect ecosystems per the
core's [Ecosystem detection](helpers/audit-lens-core.md#ecosystem-detection).
**Python:**

```bash
coverage report -m            # coverage.py, read an existing .coverage file
coverage json -o -            # per-file covered ratio (or coverage.xml from pytest-cov)
radon cc -s <srcDir>          # complexity, to pair with coverage as a CRAP proxy
mutmut results                # mutation survivors, when a mutmut cache exists
```

Read an existing `.coverage` / `coverage.xml` / `htmlcov/` artifact; do not run
`pytest --cov` yourself (the Constraint below forbids suite runs). With no
coverage artifact at all, record that as a `Coverage` finding — the repo
publishes no coverage signal. The other Python dimensions read non-running
instruments:

| Dimension | Python instrument |
| --- | --- |
| Flakiness | `.pytest_cache/v/cache/lastfailed`, `@pytest.mark.flaky` / `pytest-rerunfailures` markers, `time.sleep` in tests |
| Mocking | `unittest.mock` / `monkeypatch` / `responses` usage density per test file |
| Test data | `conftest.py` fixture scopes (`scope="session"` shared mutable state) |
| Performance & execution | `pytest --collect-only -q` (count by tier), `<testcase time=…>` in an existing JUnit XML, `pytest-xdist` presence |
| Property-based | `hypothesis` in the manifests (dimension 8) |

Go and Rust use the core's fallback table.

**Rank churn-by-coverage.** Order candidate findings by **churn × coverage
gap** — frequently-changed files (`git log --format= --name-only -n 200 | sort
| uniq -c | sort -rn`) that also score low coverage / high CRAP are the
highest-value gaps. Lead the report with them; cap the Detailed Findings at the
top hotspots so the output is an actionable batch, not an exhaustive dump.

**Anchor the rubric** to [`rules/testing-standards.md`](../rules/testing-standards.md):
the three-tier pyramid, assertion-placement, and mocking/isolation MUSTs are the
standard a finding is measured against — cite the rule the test violates rather
than asserting a bare opinion.

Reading these committed artifacts is **read-only** and explicitly permitted (see
the Constraint) — it is not "running the suite".

## Step 1: Context Gathering (Read-Only Scan)

Before generating the report, silently scan the workspace for testing-related
files. Pay special attention to:

- Test configuration files (e.g., `jest.config.js`, `vitest.config.ts`,
  `playwright.config.ts`, `cypress.json`).
- Test directories and files (e.g., `__tests__/`, `spec/`, `e2e/`, `*.test.ts`,
  `*.spec.js`).
- The Story's `acceptance[]` / `verify[]` arrays, to map expected behaviour
  versus implemented tests.
- Mocking and stubbing setups (e.g., `__mocks__/`, `setupTests.js`, MSW
  handlers).
- CI/CD workflow files to understand how and when tests are executed.

## Step 2: Analysis Dimensions

Evaluate the gathered context against the following test quality dimensions:

1. **Coverage vs. Confidence:** Identify areas with missing tests (unit,
   integration, or E2E) or tests that assert trivial things while missing core
   business logic.
2. **Test Fragility & Flakiness:** Spot patterns that lead to flaky tests, such
   as reliance on hardcoded timeouts (`sleep`), improper handling of
   asynchronous code, or shared mutable state between tests.
3. **Mocking & Stubbing Strategy:** Identify over-mocked tests that test
   implementation details rather than behavior, or missing mocks that cause
   tests to inadvertently hit external networks/APIs.
4. **Test Data Management:** Look for hardcoded test data, lack of proper
   setup/teardown (`beforeEach`/`afterEach`), or test pollution.
5. **Performance & Execution:** Find bottlenecks in the test suite, such as
   unnecessary serial execution, heavy setup running too frequently, or
   opportunities for parallelization.
6. **Requirement Alignment:** Cross-reference the Story's `acceptance[]`
   criteria to ensure they have corresponding and complete test coverage.
   Verify that the implementation found in the codebase correctly matches the
   architectural requirements and highlight any inconsistencies or gaps.
7. **Unwired Seams — Coverage Without a Caller (mandatory).** Report code the
   suite **covers** but no live production path **calls**. This is the blind spot
   this dimension exists for, and it is a property of the suite, not of the code:
   a seam with its own passing unit test reports as covered, contributes to the
   coverage number, and is never exercised in assembly — so the suite reads green
   over wiring that has never run once. High coverage is therefore not evidence
   of a live path; it is what conceals a dead one. Cover at least:

   - **A produced-but-never-consumed artifact** — a field, file, or marker the
     code writes that no test and no consumer ever reads back. A writer test that
     asserts on the writer's own output is not a reader.
     `assert(written === expected)` proves the write, never the round-trip.
   - **An optional field nothing populates** — a parameter or config key a
     consumer branches on that only *tests* ever set. The suite covers both
     branches; production has only ever taken the default.

   For each, name the missing test rather than the missing caller: the gap is
   that **no test would fail if the wiring were deleted**. That is the assertion
   to recommend — an integration-tier test that drives the real production entry
   point and fails when the seam is unwired. Grade a dead guard/gate **High** or
   **Critical** (the enforcement has never been in force and the bar reads green
   because it never runs), other dead wiring **Medium**. The core's exclusion
   list bounds this mandate. Route the *architectural* framing of the same defect to
   [`audit-architecture`](audit-architecture.md)'s Shipped-But-Never-Wired
   dimension; this lens owns the **missing-test** framing.
8. **Property-Based Coverage — Invariants Tested Only by Examples.** Flag a
   module whose correctness rests on an invariant but whose tests are all
   hand-picked examples, which structurally cannot reach the inputs nobody
   thought to pick. A module is a candidate **only** on code evidence: a
   documented invariant or "never"/"always" claim in a header comment; an
   explicit state machine or status/label transition table; an
   encode/decode, parse/serialize or normalise pair (round-trip); a
   merge/dedup/sort/scheduler function; bounded-concurrency or retry
   coordination over async I/O; or an idempotency claim. A module with no
   stated or implied invariant is **never** a finding. Rank candidates by
   Step 0's churn × coverage gap and cite their `baselines/` coverage/CRAP row
   where one exists.

   - **Toolchain by ecosystem, never one library.** Detect an existing
     property-testing library from the consumer's manifests (e.g.
     `fast-check` for JS/TS, `hypothesis` for Python, `proptest`/`quickcheck`
     for Rust, `jqwik` for the JVM, `rapid`/`gopter` for Go); recommend the
     ecosystem-idiomatic one only when none is present.
   - Severity: an async/concurrency coordinator, or a guard whose
     invariant protects an irreversible write, tested only by examples →
     **High**; any other invariant-bearing module with example-only tests →
     **Medium**; toolchain absent with no High/Medium candidate → **one Low**
     roll-up finding, not one per module.
   - Category: file under `Coverage`. A property test whose seed is
     neither pinned nor printed on failure goes under `Flakiness`: a red that
     cannot be reproduced breaks the reproducibility the rubric demands.
   - **Vacuous property tests.** An existing property test is itself a
     finding when its generator cannot reach the inputs the stated
     invariant constrains (a domain that excludes the edge, a filter that
     discards it), or when its assertion would hold for any implementation.
     File it under `Coverage` at **Medium**, or **High** under the High
     conditions above. Name the unreachable input or the trivially true
     assertion.
   - **Name the property.** Each finding states the invariant as a testable
     property (e.g. `decode(encode(x)) === x`; "no transition leaves a
     terminal state") plus its generator shape (the input domain to draw
     from) — never a bare "add property tests".

9. **Boundary-Value Coverage — Domain Edges Nobody Picked.** Flag a unit
   that mishandles an input at the edge of its own domain when no test
   drives that edge. This dimension owns **pure code only**: a function's
   own input domain where no external dependency, no concurrency and no
   trust boundary is involved. Dimension 8 owns a *stated* invariant; this
   dimension owns the unstated edges every domain has. Walk each candidate
   unit against the edge catalogue and keep only the edges it demonstrably
   mishandles:

   - **Emptiness and extent** — an empty collection or string, a single
     element, the off-by-one at a length (`arr[length]`, a `slice` at the
     end), an input larger than any fixture.
   - **Numbers** — zero, a negative, `NaN`, `Infinity`, `-0`, the max safe
     integer, a float where an integer is assumed, a numeric string.
   - **Text** — a combining character or surrogate pair where `length` is
     read as a glyph count, a BOM, `CRLF`, a trailing newline, surrounding
     whitespace, a locale-sensitive compare.
   - **Paths and names** — a trailing slash, `..`, an absolute path where a
     relative one is assumed, a Windows separator, a case-only difference.
   - **Time** — a DST transition, a leap day, a month end, epoch zero, a
     timezone other than the author's, a clock that goes backwards.
   - **Presence** — `null` versus `undefined` versus a missing key versus an
     empty string, an optional field at its default, a field present with
     the wrong type.
   - **Ordering** — a sort that assumes stability or a single key, a
     deduplication that assumes insertion order, a first-wins or last-wins
     merge the callers disagree on.

   **The reproduction gate (every finding).** "What if it is null" is not a
   finding. A boundary finding names all four of the following or is
   dropped: (a) **the input** as a concrete value, not a class (`[]`, never
   "an empty collection"); (b) **the line** — the `path:line` that
   mishandles it and what it does instead (returns `NaN`, throws
   `TypeError`, drops the last element); (c) **the producer** — an in-repo
   call site, config key, CLI flag or exported signature that can supply
   that value, cited by `path:line` — a value no caller can produce is not a
   finding, and a public entry point counts as a producer; (d) **the test**
   — the assertion that would fail today, in the tier
   [`rules/testing-standards.md`](../rules/testing-standards.md) assigns the
   unit, so the gap is a named missing test and never a bare "add edge-case
   tests".

   **Evidence: `reproduced` or `reasoned`.** A finding is `reproduced` when
   you drove the unit with the input in a throwaway process and quote the
   command and the output line that shows the wrong result — e.g.
   `node --input-type=module -e "import { f } from './lib/f.js'; console.log(f([]))"`,
   `python -c`, or the ecosystem's equivalent, run from the repo root or as
   a scratch script under the workspace `temp/` tree. Importing a module
   into a throwaway process is a read, not the suite run the Constraint
   forbids, and it is permitted only for a unit whose sole side effect is
   its return value — a function that writes a file, sends a request or
   mutates shared state stays `reasoned`. **High requires `reproduced`**: a
   `reasoned` finding caps at Medium whatever its consequence.

   - Severity: the mishandled edge corrupts or silently drops data, feeds an
     irreversible write, or decides a gate or guard → **High**; it returns a
     wrong value or throws on a reachable input → **Medium**; the wrong
     output is a message or a cosmetic rendering → **Low**.
   - Category: file under `Coverage`. Rank candidates by Step 0's churn ×
     coverage gap and cite the `baselines/` coverage row of the branch the
     edge lives on where one exists; cap the batch at the top eight and roll
     the remainder into one finding per catalogue row.
   - Not a finding: a defensive check on an input no producer supplies, or
     an edge a sibling lens owns whole — cite the sibling when you drop it.
     An external call's timeout or empty-on-outage is `audit-resilience`'s;
     a check-then-act race is `audit-performance`'s Interleaving dimension;
     an input crossing a trust boundary is `audit-security`'s Tier B; a
     poisoned or exhausting input is `audit-red-team`'s Hostile Operations;
     an empty `catch` is `audit-clean-code`'s Error Handling.

## Constraint (lens-specific carve-out)

Do NOT **run** the test suite (do not invoke `npm test`, a coverage run, or a
mutation run — those mutate state and cost minutes). Reading the **committed**
coverage / CRAP / mutation artifacts under `baselines/` is explicitly permitted
and required (Step 0): citing an already-computed metric is read-only analysis,
not a suite run. So is dimension 9's reproduction — one pure unit driven with
one input in a throwaway process — which runs no test file and writes nothing
outside the workspace `temp/` tree.

## Report additions

Beyond the shared skeleton (Executive Summary + Detailed Findings from the
core), this lens's report carries its own title, the `Category` finding field
and a Test Strategy Assessment table:

```markdown
# Testing & Quality Assurance Audit

## Detailed Findings

### `path/to/primary-file.ext` — [Short title of the issue]

- **Category:** [Flakiness | Coverage | Performance | Mocking | Test Plans]
- **Severity:** [Critical | High | Medium | Low | Info]
- [Location, Current State, Recommendation & Rationale, Acceptance signal —
  per the core skeleton]

## Test Strategy Assessment

| Layer                  | Status                                 | Notes          |
| ---------------------- | -------------------------------------- | -------------- |
| Unit Testing           | [Healthy / Needs Work / Missing]       | [Brief reason] |
| Integration Testing    | [Healthy / Needs Work / Missing]       | [Brief reason] |
| E2E Testing            | [Healthy / Needs Work / Missing]       | [Brief reason] |
| Test Plans             | [Healthy / Needs Work / Missing]       | [Brief reason] |
| Property-Based Testing | [Healthy / Needs Work / Missing / N/A] | [Brief reason] |
```

`Property-Based Testing` reads `N/A` when the repo has no candidate module
(dimension 8), so a repo with no invariant-bearing code is not nagged.
