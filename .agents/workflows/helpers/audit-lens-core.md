# Audit lens core (shared contract)

> **Single source of truth for every audit lens's shared machinery.**
> Each `audit-<lens>.md` workflow references this file instead
> of re-stating the blocks below. A lens carries only its own frontmatter, a
> short preamble, its `{{changedFiles}}` fence, and its genuinely lens-specific
> dimensions / detection batteries / applicability gates / boundary
> demarcations. Everything a lens shares with every other lens — the read-only
> constraint, scope interpretation, the report format, the severity scale, the self-cross-check, and the execution
> strategy — lives here.
>
> This file absorbs the three retired helpers `audit-severity-scale.md`,
> `audit-self-check.md`, and `audit-dual-path.md`.

## Read-only constraint {#read-only}

Every audit lens is a **read-only** analysis. Do **not** modify application
code, styles, configuration, dependencies, branches, or labels. Surfacing the
findings is the deliverable; fixing them is a separate pass. The **only** write
a lens performs is its report and the rendered view of it (plus, where a lens explicitly declares
it, a single measurement/baseline artifact named in that lens's own
Constraint). A lens that names a stricter or looser read-only carve-out in its
own body (e.g. performance's non-mutating measurements, quality's permitted
committed-baseline reads, data-model's opt-in read-only database carve-out)
refines this shared constraint for that lens only.

**Deliberate shortcuts are decisions.** In every lens, a `shortcut:` comment
that names a ceiling and a trigger
(convention: `code-quality-guardrails.md` § Deliberate shortcuts) is a decision,
not a finding, unless the lens can show the ceiling is already crossed at the
expected load. A marker with no trigger, or one whose trigger has fired, is
`/audit-exceptions`' finding, not the reading lens's.

## Scope interpretation (Story / plan-run mode) {#scope-interpretation}

Each lens carries its own `{{changedFiles}}` fence, filled by whoever
dispatches the lens, and reads it as follows:

- When the caller gives the lens a change set (an operator auditing a finished
  Story or run names its changed files), the fence holds that file list.
  **Restrict analysis to those files** (and their direct dependencies when the
  lens explicitly calls for cross-file reasoning).
- Otherwise — for a plain manual `/audit-<lens>` invocation — the fence renders the
  literal string `{{changedFiles}}`. Treat that as **no scope filter — run the
  lens codebase-wide** exactly as if the block were absent.

A handful of lenses deliberately deviate (documentation intersects the fence
with its config-driven target set; the whole-project lenses — adrs,
navigability, red-team, resilience — read it only as a hint about where to look
first). Those lenses state their deviation in their own Scope section; every
other lens follows the rule above verbatim.

## Lens applicability {#applicability}

Some lenses only apply to some projects. No tool decides that before the lens
runs: the auditor checks it first, by the rule in the lens's own Applicability
section, and when in doubt the lens applies — a wasted run is recoverable,
silently dropped coverage is not.

### Web-target check {#web-target}

The project has a rendered frontend when any of these holds:

- `planning.navigation.routeGlobs` in `.agentrc.json` is non-empty.
- `package.json` declares a web framework (`react`, `next`, `vue`, `svelte`,
  `astro`, `nuxt`, `remix`, `gatsby`, `@angular/*`), or cannot be parsed.
- A tracked `.html`, `.css`, `.jsx` or `.tsx` file sits in the project's own
  source. Skip `.agents/`, dependencies, build output, tests and fixtures.

### Not-applicable report {#not-applicable}

Write a valid report with no findings, whose `summary` starts with
`**Not applicable** —` and says what the lens needs and what you checked for
it. Run the check command on it, then stop. An empty report that does not say
so reads as a clean audit.

## Ecosystem detection & the absent-vs-inapplicable rule {#ecosystem-detection}

A lens's Step 0 instruments are ecosystem-specific, so detect the ecosystems
from repo-observable manifests **before** running any rung:

| Ecosystem | Detected by |
| --- | --- |
| JS / TS | `package.json` |
| Python | `pyproject.toml`, `setup.cfg`, `requirements*.txt` |
| Go | `go.mod` |
| Rust | `Cargo.toml` |
| CI — GitHub Actions | `.github/workflows/*.yml` / `*.yaml` |
| CI — Google Cloud Build | `cloudbuild*.yaml` |
| CI — GitLab CI | `.gitlab-ci.yml` |
| CI — Azure Pipelines | `azure-pipelines.yml` |

Run the rung for **every** detected ecosystem — a polyglot repo gets more than
one — and name the detected set in `summary`. Then:

- **Absent is a gap.** A scanner for a **detected** ecosystem that is not
  installed is a gap: record it as a Low-severity `Standardization` finding
  (recommend adopting it) and fall through to the next rung or a manual read.
- **Inapplicable is never a finding.** A scanner for an ecosystem that is
  **not detected** is inapplicable — skip it silently. It is never a finding,
  not even a Low one (`actionlint` on a repo with no `.github/workflows/` is
  inapplicable, not missing).
- **Non-JS fallback.** Where a lens's JS rung reads a Mandrel-shipped script
  or a committed `baselines/*.json` file that does not exist in the consumer,
  measure with the ecosystem's own instrument instead of reporting the missing
  script or baseline:

| Dimension | Python | Go | Rust |
| --- | --- | --- | --- |
| Complexity | `radon cc -s -a` | `gocyclo` | `cargo clippy` (cognitive_complexity) |
| Dead code | `vulture` | `staticcheck` (U1000) | `cargo +nightly udeps`, rustc dead_code warnings |
| Duplication | `pylint --disable=all --enable=duplicate-code`, or `jscpd` | `jscpd` | `jscpd` |
| Import graph / cycles | `pydeps --show-cycles`, `import-linter` (`lint-imports`) | `go vet`, `go list -deps` | `cargo modules` |
| Coverage | `coverage report` / `pytest --cov` (coverage.py, pytest-cov) | `go test -cover` | `cargo llvm-cov`, `cargo tarpaulin` |
| Dependency CVEs | `pip-audit` | `govulncheck` | `cargo audit` |
| Profiling | `py-spy record`, `python -m cProfile` | `go test -cpuprofile`, `pprof` | `cargo flamegraph` |

## The report {#report-envelope}

Each lens writes exactly one report, as **data**, to
`{{auditResultsDir}}/audit-<lens>-results.json` (the lens preamble names its own
path). A dispatched run gets the anchor substituted; on a manual
`/audit-<lens>` invocation it renders the literal string `{{auditResultsDir}}`.
Treat that literal as `<project.paths.tempRoot>/audits/audit-results` —
**`temp/audits/audit-results` by default**, created if absent — and write the
report there, mirroring the `{{changedFiles}}` manual-run rule above. That
folder holds lens reports only: any other artifact a lens writes (an
introspected schema, `perf-baseline.json`, profiler output) goes under
`{{auditOutputDir}}`, read on a manual run as `<project.paths.tempRoot>/audits`.

[`audit-report.schema.json`](../../schemas/audit-report.schema.json) defines
the format:

```json
{
  "lens": "security",
  "summary": "The lens's headline read, in markdown.",
  "findings": [
    {
      "title": "Login query concatenates user input",
      "severity": "high",
      "dimension": "Injection",
      "files": ["src/auth/login.js", "src/db/query.js"],
      "location": "src/auth/login.js:42",
      "currentState": "What is there, and why it is a problem.",
      "recommendation": "How to remediate it, and why it matters.",
      "acceptance": "A test sends a quote in the email and gets a 401.",
      "extra": { "CWE ID": "CWE-89" }
    }
  ],
  "dropped": [{ "title": "Weak hash in a fixture", "reason": "test seam" }],
  "sections": [{ "heading": "Hardening", "body": "- Add a CSP header." }]
}
```

- **`title`** is the issue alone, on one line. The primary file is put in front
  of it for you, and together they are the finding's identity across runs.
- **`severity`** is one of `critical | high | medium | low | info`.
- **`files`** lists every file the finding is about, the primary one first, as
  plain paths from the repository root. Line numbers go in `location`. Leave it
  empty only when no file is involved.
- **`acceptance`** is the command or observable that proves the finding
  remediated: a grep that now returns empty, an added regression test, or a
  re-run of the lens.
- **`extra`** holds the fields the lens adds, by label. **`sections`** holds the
  tables and lists it adds, in markdown. The lens's **Report additions** names
  both, and its `dimension` values.

**The file must be valid JSON.** A long field often quotes code, so escape every
quote, backslash and line break in it; markdown inside a field is fine. Before
you return, run:

```bash
node .agents/scripts/audit-report.js <report path>
```

It checks the report and names each problem by its place in the file: fix the
file and run it again until it exits 0. It then writes the readable view,
`audit-<lens>-results.md`, beside the report: findings worst first, with the
counts worked out for you. Never write or edit that view yourself.
`/audit-to-stories` reads only the JSON, and refuses to file from a report that
is not valid.

## Severity scale {#severity-scale}

Every finding grades its `severity` on the ordered scale below. **The code owns this vocabulary**: it is defined in
[`lib/findings/severity.js`](../../scripts/lib/findings/severity.js)
(`SEVERITIES`), and every level here comes from that module. A surviving **Critical** finding halts the delivery gate
(`lib/audit-suite/findings.js#hasSurvivingCritical`).

Grade on **exactly** these five levels, in lower case. Any other word makes the
report invalid.

- **Critical** — an active, exploitable, or data-losing defect that must be
  fixed before the change can ship (e.g. a leaked secret, an auth bypass, a
  guaranteed production outage or data-loss path).
- **High** — a serious correctness, security, or maintainability risk that
  should be fixed promptly, but does not by itself block the release.
- **Medium** — a real problem worth scheduling; contained blast radius, or a
  reasonable workaround exists.
- **Low** — minor or cosmetic; fix opportunistically.
- **Info** — the canonical floor: a real, grounded observation worth recording
  that asks for no scheduled work (a documented deviation worth noting, a
  measurement that is fine today and worth watching). A finding that cannot clear the evidence bar below is **dropped**, not filed as `Info`.

## Self-cross-check (the false-positive bar) {#self-cross-check}

A finding goes in the report only when it clears the bar and the exclusion
list below. The bar filters and tightens findings; it never invents new ones.
It is the one false-positive filter every execution path applies — no separate
adversarial reviewer runs after it.

### Per-finding evidence bar (keep or drop)

Keep a finding only when **all** of the following hold. Drop it otherwise.

- **Grounded location** — it names a concrete `path:line` (or a concrete
  symbol / config key) that you have actually read, not a hypothetical or a
  "somewhere in the codebase" claim.
- **Reproducible evidence** — the problem is backed by an observable: a tool
  reading (a baseline row, a complexity or duplication number, a failing
  command), a quoted code snippet, or a specific standard it violates. A
  finding whose entire basis is "this looks wrong" does not clear the bar.
- **In-scope** — when a change-set scope filter was supplied (the fence
  resolved to a file list), the finding lives in that scope or a direct
  dependency the lens explicitly reasons across. A finding outside the scope
  filter is dropped, not reported.
- **Actionable** — the recommendation is specific enough to execute. Drop
  vague exhortations ("improve error handling generally") that carry no
  concrete change.

### Exclusion list (never a finding)

Treat the following as **out of scope by construction** and drop any finding
that rests on one of them:

- **Sanctioned test seams** — exports consumed only by tests, and other
  deliberate test-only patterns. Never a production defect.
- **Entry points & public API surface** — CLI mains, `bin/` scripts, declared
  `exports` / `bin` / `main`, and barrel contracts consumed out-of-tree. A
  zero in-repo consumer count is not death.
- **Dynamic / framework reachability** — symbols reached via `import()`,
  string-keyed dispatch, decorators, lifecycle listeners, or convention-loaded
  plugin directories. Invisible to static analysis, not dead.
- **Intentional, documented deviations** — a pattern an in-tree comment, ADR,
  or config explicitly sanctions. Cite it and drop the finding.
- **Style-only nits already enforced by a formatter/linter** — do not
  re-litigate what the committed tooling already governs.

> **Boundary with the dead-wiring mandate.** The architecture and quality lenses
> are required to report shipped seams with no live production caller (their own
> bodies carry the mandate). The exclusions above **bound** that mandate rather
> than cancelling it: a test seam, a CLI entry point, a declared `exports`
> surface, or a dynamically-reached symbol is still never a finding. What the
> mandate targets is the case none of those cover — an **internal** seam that a
> delivery shipped and nothing in production ever calls. When a candidate is
> genuinely one of the exclusions, cite the exclusion and drop it.

### Recording the outcome

List every finding you dropped in `dropped[]`, with its title and the bar or
exclusion it failed, so the filtering is auditable and never silent. Write `[]`
when you kept them all.

## Runtime pass scaffold {#runtime-pass}

Some lenses corroborate their static findings against a live target. Static
detection is the default and always runs; the runtime pass is **conditional** —
it runs only when a live target and the browser tooling are both available, and
its absence never blocks the static report. The steps below are shared by every
lens that has one, so a lens documents only its own probe.

1. **Resolve the target from config — never a hardcoded URL.** Resolve through
   the consumer's `qa.environments.<env>.baseUrl` with the command the QA
   workflows use. It writes nothing:

   ```bash
   node .agents/scripts/qa-ledger.js start --mode explore --env <env>
   ```

   `<env>` resolves by exact name or origin match, and `environment` in the
   output is the target. With no argument, leave `--env` out, show
   `environments` as `name → baseUrl` and let the operator pick. When it says
   the project has not bound the QA harness, no target is configured.
2. **Sample routes from the navigability SSOT.** Draw the routes to exercise
   from the consumer's route/nav registry (`planning.navigation.navRegistry` /
   `routeGlobs` — the same SSOT
   [`/audit-navigability`](../audit-navigability.md) reads), sampling a
   representative set (key personas' landing routes plus any route in the
   change-set scope) rather than a single hardcoded page.
3. **Run the lens's own probe** against each sampled route. That step, and only
   that step, is the lens's to document.
4. **Median-of-3 or provisional.** Any runtime measurement is subject to
   run-to-run variance: capture a **median-of-3** (three runs per route, report
   the median) before treating a number as authoritative. A single-run value is
   reported **provisional** and never drives a Critical/High verdict on its own.
5. **Leave the environment as you found it.** Reset any emulation — viewport,
   device profile, colour scheme — before finishing, so a following lens or QA
   run does not inherit it.

**Skip reasons, and how to report them.** The pass is skipped, never faked,
for any of the reasons below that applies to the lens's probe, and `summary`
says which. A lens whose probe has further skip conditions
lists them in its own body:

| Condition | Reported as |
| --- | --- |
| No `qa.environments` target is configured | `skipped — no target configured` |
| The browser tooling is unavailable in this runtime | `skipped — browser tooling unavailable` |
| A database probe finds no opted-in `database` block on the target | `skipped — no database target configured` |

The browser-tooling row is the one an unattended sweep meets: a scheduled run has no browser
MCP server attached, so a lens that treated "cannot drive" as "nothing found"
would report a clean runtime section it never ran. Do not invent a URL, do not
start an arbitrary dev server, and do not fall back to a static-only claim
dressed as a runtime one — name the skip and let the static findings stand on
their own.

## Session title {#session-title}

The top-level caller, never an `auditor` subagent, titles the session `node .agents/scripts/session-title.js --event audit --lens <lens>` when the lens starts and `--event audited --lens <lens>` once its report is written ([runbook](../../docs/runbooks/session-titles.md#applying-a-title): load the deferred rename tool before renaming). The run then ends on the closing question card offering `/audit-to-stories <report>` ([runbook](../../docs/runbooks/session-titles.md#ending-a-workflow)).

## Execution strategy {#execution-strategy}

A lens is a self-contained, read-only unit of work — exactly the shape a
role-scoped subagent is for. Run it along the first path below that is
available; every path writes the **identical** report (above), so downstream consumers (`audit-to-stories`) are agnostic to
which path produced it.

1. **One auditor per lens (the default).** Dispatch the lens as exactly one
   `subagent_type: auditor` call — the standalone boot context in
   [`../../agents/auditor.md`](../../agents/auditor.md) carries the read-only
   MUSTs, the report rules, the severity scale, and the self-cross-check bar, so the child needs only the lens's own dimensions to
   run. The subagent returns the **report path plus the `summary` and the
   counts**; the parent never needs the full
   findings inline. One auditor reads the repo once; per-dimension agents each
   re-read it, so the single dispatch is the cheap path, not a compromise.

   - **Per-dimension fan-out (operator request only).** Fan a lens out only
     when the operator's invocation explicitly asks for it. Then dispatch one
     `subagent_type: auditor` call **per dimension** in a single turn via
     [`parallel-tooling.md`](parallel-tooling.md) Rule 3, and **merge** the
     per-dimension findings under this file's self-cross-check (the merge is
     where cross-dimension duplicates and false positives are dropped). Never
     fan out on your own judgment of a lens's size.
   - **No nested fan-out.** An auditor never dispatches sub-agents of its own.
     The fan-out, when requested, happens once, at the caller.

2. **Sequential inline execution (documented fallback).** When subagent
   dispatch is unavailable, run the lens's steps turn-by-turn in the current
   context exactly as written, ending with the self-cross-check. This changes
   nothing about the report contract.

## Parallel tooling {#parallel-tooling}

When a lens batches independent reads/greps, runs a long shell (a scanner, a
profiler, a suite time), apply [`parallel-tooling.md`](parallel-tooling.md):
batch independent reads in one turn (Rule 1) and run long shells via
`run_in_background` (Rule 2). Rule 3 applies only to the caller of
an operator-requested per-dimension fan-out — never inside an auditor.
