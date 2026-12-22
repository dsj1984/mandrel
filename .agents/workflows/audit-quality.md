---
description: Audit test coverage gaps, flaky tests, missing assertions, and test-pyramid balance; recommend a remediation batch.
claude-description: Audit test coverage gaps, flaky tests, weak assertions and test-pyramid balance.
---

# Testing & Quality Assurance Audit

Audit the repository's tests, and in Story-scoped mode whether they prove the
Story. The shared lens machinery lives in
[`helpers/audit-lens-core.md`](helpers/audit-lens-core.md). Write the report to
`{{auditResultsDir}}/audit-quality-results.md`. Each finding adds
**Category:**; the report adds **Test Strategy Assessment**.

## Scope

Per the core's Scope interpretation:

```text
{{changedFiles}}
```

## Execution strategy

Run this lens as one `subagent_type: auditor` dispatch per the core's
Execution strategy.

## Step 0 - Mode split + tool-first artifact read (mandatory)

Resolve the mode first:

- **Story-scoped mode** (the fence holds a change set): read the Story's
  `## Goal`, `acceptance[]` / `verify[]` and `## Spec`, and scope the audit to
  the change set and its direct dependencies.
- **Codebase-wide mode** (the fence renders the literal `{{changedFiles}}`
  token): there is **no Story**; do not look for one. Audit the whole test
  surface, ranked.

Then ground every coverage/quality claim in the committed artifacts:

- `baselines/coverage.json` — line/branch coverage; cite the ratio for any file
  you flag as under-tested.
- `baselines/crap.json` — complexity × uncoveredness, the strongest
  coverage-gap signal.
- `baselines/mutation.json` — survivors, where present: code executed without
  being asserted on.

**When `baselines/*.json` do not exist**, measure with the ecosystem's own
tools rather than reporting the missing baseline (core
[Ecosystem detection](helpers/audit-lens-core.md#ecosystem-detection); Go and
Rust use its fallback table). **Python:**

```bash
coverage report -m            # coverage.py, read an existing .coverage file
coverage json -o -            # per-file covered ratio (or coverage.xml from pytest-cov)
radon cc -s <srcDir>          # complexity, to pair with coverage as a CRAP proxy
mutmut results                # mutation survivors, when a mutmut cache exists
```

Read an existing `.coverage` / `coverage.xml` / `htmlcov/`; never run
`pytest --cov`. No coverage artifact at all is a `Coverage` finding.

| Dimension | Python instrument |
| --- | --- |
| Flakiness | `.pytest_cache/v/cache/lastfailed`, `@pytest.mark.flaky` / `pytest-rerunfailures` markers, `time.sleep` in tests |
| Mocking | `unittest.mock` / `monkeypatch` / `responses` density per test file |
| Test data | `conftest.py` fixture scopes (`scope="session"` shared mutable state) |
| Performance & execution | `pytest --collect-only -q` (count by tier), `<testcase time=…>` in an existing JUnit XML, `pytest-xdist` presence |
| Property-based | `hypothesis` in the manifests (dimension 8) |

**Rank churn × coverage gap** (`git log --format= --name-only -n 200 | sort |
uniq -c | sort -rn` against low coverage / high CRAP). Lead the report with the
top hotspots and cap the Detailed Findings there.

Measure findings against
[`rules/testing-standards.md`](../rules/testing-standards.md) (pyramid tiers,
assertion placement, mocking/isolation) and cite the rule the test violates.

## Step 1: Analysis Dimensions

1. **Coverage vs. Confidence:** Missing unit, integration or E2E tests, or
   tests that assert trivia while missing core business logic.
2. **Test Fragility & Flakiness:** Hardcoded timeouts (`sleep`), mishandled
   async, shared mutable state between tests.
3. **Mocking & Stubbing Strategy:** Over-mocked tests of implementation detail;
   missing mocks that let a test hit an external network/API.
4. **Test Data Management:** Hardcoded data, missing setup/teardown, test
   pollution.
5. **Performance & Execution:** Unnecessary serial execution, heavy setup run
   too often, missed parallelization.
6. **Requirement Alignment:** Each Story `acceptance[]` criterion has complete
   test coverage, and the implementation matches the Story's architectural
   requirements.
7. **Unwired Seams — Coverage Without a Caller (mandatory).** Report code the
   suite **covers** but no live production path **calls**: its own unit test
   makes a dead seam read green. Cover at least:

   - **A produced-but-never-consumed artifact** — a field, file or marker no
     test and no consumer reads back. Asserting on the writer's own output
     proves the write, never the round-trip.
   - **An optional field nothing populates** — a parameter or config key a
     consumer branches on that only *tests* ever set.

   Name the missing test, not the missing caller: **no test would fail if the
   wiring were deleted**. Recommend an integration-tier test that drives the
   real production entry point and fails when the seam is unwired. A dead
   guard/gate is **High** or **Critical**; other dead wiring is **Medium**. The
   core's exclusion list bounds this mandate. The *architectural* framing
   belongs to [`audit-architecture`](audit-architecture.md)'s
   Shipped-But-Never-Wired dimension.
8. **Property-Based Coverage — Invariants Tested Only by Examples.** A module is
   a candidate **only** on code evidence: a documented invariant or
   "never"/"always" claim; a state machine or status/label transition table; an
   encode/decode, parse/serialize or normalise pair; a
   merge/dedup/sort/scheduler function; bounded-concurrency or retry
   coordination over async I/O; an idempotency claim. A module with no stated
   or implied invariant is **never** a finding. Rank by Step 0 and cite the
   `baselines/` coverage/CRAP row where one exists.

   - **Toolchain by ecosystem, never one library.** Use the property-testing
     library already in the manifests (`fast-check`, `hypothesis`,
     `proptest`/`quickcheck`, `jqwik`, `rapid`/`gopter`); recommend the
     ecosystem-idiomatic one only when none is present.
   - Severity: an async/concurrency coordinator, or a guard whose invariant
     protects an irreversible write → **High**; any other invariant-bearing
     module → **Medium**; toolchain absent with no High/Medium candidate →
     **one Low** roll-up finding, not one per module.
   - Category: file under `Coverage`. A property test whose seed is neither
     pinned nor printed on failure goes under `Flakiness`.
   - **Vacuous property tests.** A generator that cannot reach the inputs the
     invariant constrains, or an assertion any implementation satisfies, is a
     `Coverage` finding at **Medium** (**High** under the High conditions
     above). Name the unreachable input or the trivially true assertion.
   - **Name the property.** State the invariant as a testable property
     (`decode(encode(x)) === x`; "no transition leaves a terminal state") plus
     its generator's input domain, never a bare "add property tests".

9. **Boundary-Value Coverage — Domain Edges Nobody Picked.** Flag a unit that
   mishandles an input at the edge of its own domain when no test drives that
   edge. **Pure code only**: no external dependency, concurrency or trust
   boundary. Dimension 8 owns a *stated* invariant; this one owns the unstated
   edges. Keep only the edges the unit demonstrably mishandles:

   - **Emptiness and extent** — empty collection or string, single element,
     off-by-one at a length, input larger than any fixture.
   - **Numbers** — zero, negative, `NaN`, `Infinity`, `-0`, max safe integer,
     float for integer, numeric string.
   - **Text** — combining character or surrogate pair, BOM, `CRLF`, trailing
     newline, surrounding whitespace, locale-sensitive compare.
   - **Paths and names** — trailing slash, `..`, absolute for relative, Windows
     separator, case-only difference.
   - **Time** — DST transition, leap day, month end, epoch zero, another
     timezone, a clock that goes backwards.
   - **Presence** — `null` / `undefined` / missing key / empty string, optional
     field at its default, wrong type.
   - **Ordering** — assumed sort stability or single key, insertion-order
     dedup, first-wins or last-wins merges the callers disagree on.

   **The reproduction gate (every finding).** Name all four or drop it:
   (a) **the input** as a concrete value (`[]`, never "an empty collection");
   (b) **the line** — the `path:line` that mishandles it and what it does
   instead; (c) **the producer** — an in-repo call site, config key, CLI flag
   or exported signature that can supply the value, cited by `path:line` (a
   public entry point counts); (d) **the test** — the assertion that would fail
   today, in the tier `rules/testing-standards.md` assigns the unit.

   **Evidence: `reproduced` or `reasoned`.** `reproduced` means you drove the
   unit in a throwaway process and quote the command and the wrong output, e.g.
   `node --input-type=module -e "import { f } from './lib/f.js'; console.log(f([]))"`
   or `python -c`, from the repo root or as a scratch script under `temp/`.
   Permitted only for a unit whose sole side effect is its return value; any
   other stays `reasoned`. **High requires `reproduced`**; a `reasoned` finding
   caps at Medium.

   - Severity: corrupts or silently drops data, feeds an irreversible write, or
     decides a gate or guard → **High**; returns a wrong value or throws on a
     reachable input → **Medium**; wrong message or cosmetic rendering →
     **Low**.
   - Category: file under `Coverage`. Rank by Step 0, cite the `baselines/`
     coverage row where one exists, cap the batch at the top eight and roll the
     remainder into one finding per catalogue row.
   - Not a finding: a defensive check on an input no producer supplies, or an
     edge a sibling owns (cite it when you drop it): an external call's timeout
     or empty-on-outage is `audit-resilience`'s; a check-then-act race
     `audit-performance`'s Interleaving; a trust-boundary input
     `audit-security`'s Tier B; a poisoned or exhausting input
     `audit-red-team`'s Hostile Operations; an empty `catch`
     `audit-clean-code`'s Error Handling.

## Constraint (lens-specific carve-out)

Do NOT **run** the test suite, a coverage run or a mutation run. Reading the
committed artifacts under `baselines/` is required, not a suite run. Dimension
9's reproduction is permitted: one pure unit, one input, a throwaway process
that writes nothing outside the workspace `temp/` tree.

## Report additions

Added to the core's skeleton:

```markdown
# Testing & Quality Assurance Audit

## Detailed Findings

### `path/to/primary-file.ext` — [Short title of the issue]

- **Category:** [Flakiness | Coverage | Performance | Mocking | Test Plans]
- **Severity:** [Critical | High | Medium | Low | Info]
- [Location, Current State, Recommendation & Rationale, Acceptance signal —
  per the core skeleton]

## Test Strategy Assessment

| Layer | Status | Notes |
| --- | --- | --- |
| Unit Testing | [Healthy / Needs Work / Missing] | [Brief reason] |
| Integration Testing | [Healthy / Needs Work / Missing] | [Brief reason] |
| E2E Testing | [Healthy / Needs Work / Missing] | [Brief reason] |
| Test Plans | [Healthy / Needs Work / Missing] | [Brief reason] |
| Property-Based Testing | [Healthy / Needs Work / Missing / N/A] | [Brief reason] |
```

`Property-Based Testing` reads `N/A` when the repo has no candidate module
(dimension 8).
