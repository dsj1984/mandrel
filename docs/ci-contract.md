# CI Contract — Local `verify` vs. the Remote Gate

`npm run verify` is the local pre-PR gate. As of Story #4357 it is a **true
CI mirror** for every gate it *can* prove on a developer's machine: it runs
`node scripts/check-npm-audit.js` (CI's SCA step), then `npm run lint`,
the full `npm test` suite, the unified baselines (`check-baselines.js`), and —
as of Story #4549 — the standalone ratchets CI's `baselines` job runs in its
"Architecture Cycle Check" step (all but `check-baseline-scope.js`, which is
not mirrored; see the table below) — the same shape CI runs.

A green `npm run verify` therefore no longer hides a high-severity advisory
that CI's audit step would fail on. It is still **not** a total substitute for
CI: a small set of gates depend on the GitHub Actions environment (a pinned
third-party action, the full remote history, or push-vs-PR scope) and cannot
be reproduced faithfully from a local working tree. Those gates are catalogued
below so a local green is understood as *necessary but not sufficient* — the
authoritative verdict is the CI run on the pull request.

> **Not** a CI-only gate: the SCA audit. `npm run verify` runs
> `node scripts/check-npm-audit.js` locally, mirroring CI. This is independent of
> the pre-push `PREPUSH_AUDIT=1` opt-in (`.husky/pre-push`), which is
> deliberately left off by default and is unchanged — the audit belongs in the
> full `verify` gate, not on every push.

Nor are the architecture ratchets, for the same reason:

> **Not** CI-only gates: the standalone ratchets in CI's "Architecture Cycle
> Check" step. Every ratchet that step runs is pure-Node, baseline-aware and
> full-tree-safe, and `npm run verify` covers all of them but one —
> `check-baseline-scope.js`, listed in the CI-only table below (Story #4549).
> The step itself is the SSOT for the command list —
> [`ci.yml`](../.github/workflows/ci.yml), `baselines` job:
>
> | Ratchet | How `npm run verify` covers it |
> | --- | --- |
> | `check-arch-cycles.js` | Via the `lint` step — `run-lint.js` has run it since Story #3991. Deliberately **not** repeated in `run-verify.js`; doing so would double-pay the gate. |
> | `check-dead-exports.js` | Its own `dead-exports` step (Story #4549). |
> | `check-dead-exports.js --production` | Its own `dead-exports-production` step — added when the production-mode pass (#4582) joined CI's baselines job. |
> | `check-context-budget.js` | Its own `context-budget` step (Story #4549). Since Story #5340 it fails on the `alwaysLoaded` tier alone; its other tiers, and the role-scoped agent-boot sizes, are printed. |
> | `check-workflow-citations.js` | Its own `workflow-citations` step (Story #5340). It is a report, not a gate: it prints the per-file provenance count and always exits 0. Before #5340 it was exempted from the mirror because `tests/check-workflow-citations.test.js` re-ran its ratchet through the `test` step. |
> | `check-knip-entries.js` | Its own `knip-entries` step, run before the dead-exports pair so a knip entry-glob drift names its cause first. |
> | `check-cyclomatic.js` | Its own `cyclomatic` step (Story #5004 closed the omission left by #4923). |
> | `check-schema-references.js` | Its own `schema-references` step (Story #5004 closed the omission left by #4938). |
>
> Before #4549 the latter two sat in a contract hole — omitted from the mirror
> *and* absent from the CI-only table below — reachable locally only by a direct
> invocation or via `npm run quality:preview`, whose `HEAD`-scoped diff (the
> alias passes no `--changed-since`; the script defaults to `HEAD`) makes it a
> pre-commit tool rather than a full-tree gate. That hole
> cost Story #4531 / PR #4548 a full push → CI-red → fix → push round-trip on a
> stray `export default` a local check would have caught in seconds.
> `quality:preview` keeps its existing scope and gate set — the two commands
> serve different moments.

## CI-only gates `npm run verify` cannot prove locally

Since Story #5866 the static guards — action pinning, TruffleHog, `npm run
lint` and the test-portability guard (`scripts/check-test-portability.js`) —
run in the required `baselines` job rather than ahead of the coverage suite in
`validate`, so they no longer lengthen the longest required job. The
`validate-shard` and `e2e` jobs restore the node-pty addon from an `actions/cache`
entry keyed on the runner OS, `.nvmrc` and `package-lock.json`, and skip its
source build on a hit.

Since Story #6193 the required `Validate and Test` check is a fan-in. Three
`validate-shard` jobs (`ubuntu-latest`, `fail-fast: false`) each run
`npm run test:coverage -- --shard <i>/3` inside the test-temp hygiene bracket
and upload their raw V8 dumps, unscored, as one zstd archive. The `validate`
job keeps the `Validate and Test` name, runs with `if: always()`, fails unless
the shard result is `success` and exactly three archives arrived, unpacks them
into `coverage/tmp` with shard-prefixed filenames, and runs
`npm run test:coverage -- --report-only` — `c8 report` over the merged dumps,
which are the same per-process set an unsharded run writes, then the verdict on
the coverage that report just measured: the floors, the new-file minimum, and
each touched file against its row on the base
([rules](quality-gates.md#coverage-baseline-gate)). It never judges the
committed rows; the `baselines` job does. Both jobs check out with
`fetch-depth: 0`, because the base is the merge base with `origin/main` and a
base that does not resolve exits 3. On Windows runners the shared setup action
(`.github/actions/setup`) also caches the installed `node_modules` tree,
keyed on runner OS, architecture, `.nvmrc` and `package-lock.json`, and skips
`npm ci` on a hit; every other runner keeps the setup-node npm cache.

| CI gate                                  | CI step / command                                                                     | Why it is CI-only                                                                                                                                                                       |
| ---------------------------------------- | ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Action pinning                           | `node scripts/check-action-pinning.js` in the `baselines` job (`.github/workflows/ci.yml`) | Guards that every third-party `uses:` ref stays pinned to a full 40-char commit SHA. It gates the workflow-file supply chain — a concern that only exists in the CI/CD surface itself, and there is no `verify` step for it.  |
| TruffleHog secret scan                   | `trufflesecurity/trufflehog@…` action with `--only-verified`, in the `baselines` job (`.github/workflows/ci.yml`) | A pinned third-party GitHub Action that scans the *full fetched git history* for verified secrets. It needs the Actions runner and the action's own container — there is no local `verify` equivalent.                        |
| Test-temp hygiene (`--snapshot` / `--assert`) | `node .agents/scripts/check-test-temp-hygiene.js --snapshot` before the test run, `--assert` after (`.github/workflows/ci.yml`) | Brackets the CI test run (Story #4696): fingerprints the friction / lifecycle / trace NDJSON streams under `temp/` pre-test and fails the build if any stream file was added or grew — catching a test writer that bypasses the scratch seam and pollutes real telemetry. `npm run verify` does not bracket its test run with this snapshot/assert pair. |
| `Windows Smoke` (required) | the `windows-smoke` fan-in job of `.github/workflows/ci.yml` over four `windows-smoke-shard` jobs (`windows-latest`, `fail-fast: false`). Each shard runs `npm run test:quick -- --shard <i>/4`; shard 1 also runs `bootstrap.js --dry-run --assume-yes --skip-github`, `npm run sync:commands`, the config-resolution slice (`tests/shipped-configs-validate.test.js` + `tests/lib/config-resolver.test.js`) and the worktree-manager real-git contract. The fan-in runs on `ubuntu-latest` with `if: always()` and fails unless the shard job's result is `success`, so a failed, cancelled or skipped shard fails the required check | Story #5866 split the leg: the quick tier took 326s there as seven serial argv-chunked spawns, and `run-tests.js` now runs a tier through one in-process `node:test` `run()` call, so `--shard` can divide it across runners. Story #6193 went from two shards to four, since the test step (110-197s) outweighed the fixed checkout-and-setup cost (25-40s) per shard. The only `windows-latest` surface in the repo (Story #3389). It catches Windows-only regressions in worktree path handling, PowerShell/npm wiring, and platform-conditional code — the largest gap a local green on macOS/Linux structurally cannot cover, since no local run executes on Windows. It is **required**: the job is in the branch-protection required-status-check set, so a red `Windows Smoke` blocks the merge. It was advisory until 2026-09-10, deliberately kept out to avoid reintroducing the c8/timing baseline flap that retired the full Windows matrix leg (#1270) — but advisory meant auto-merge landed Windows-only reds on `main` unnoticed: on 2026-09-10 alone `main` went red seven times, and **every** red CI run in that window was this job — two of them from Epic #5286's own Stories, and one of those was only discovered because it failed the 2.55.0 release PR. The flap risk is real and now shows up as a blocked merge rather than a red `main`; if a timing-sensitive assertion starts flapping, fix or quarantine that assertion rather than demoting the leg again. |
| OS-temp-root hygiene (same bracket) | the same `--assert` step, plus `--lint-globs` (`.github/workflows/ci.yml`) | Two further dimensions added in Story #4808, riding the bracket above. **Runtime:** the snapshot also records the `mandrel-suite-*` roots already present in `os.tmpdir()`, and `--assert` fails on any that appeared during the run and survived — i.e. a process minted a suite root and exited without reaping it. Diffing against the snapshot (rather than asserting an empty set) is what keeps a concurrent suite in another checkout from failing this one. **Static:** `--lint-globs` fails when a test file calls `mkdtemp` against `os.tmpdir()` directly instead of `makeTempDir()` from `.agents/scripts/lib/test-temp.js`, catching the next leaking file at authoring time. Both are CI-only for the same reason as the row above; the static one is additionally **off unless `--lint-globs` is passed**, because this script ships in the materialized `.agents/` payload and the rule must not fire on a consumer's tests. |
| Baseline scope | `node scripts/check-baseline-scope.js` in the Architecture Cycle Check step of the `baselines` job (`.github/workflows/ci.yml`) | **Not mirrored by `verify`** (`scripts/run-verify.js` says so in its header). It checks whether each baseline's row set still describes the tree, and is in no local aggregate command — [`known-tooling-behavior.md`](contributing/known-tooling-behavior.md) entry 2 carries the coverage table. |

### Retired: push-scoped maintainability (`BASELINE_SCOPE=full`)

Archived: the deleted `Maintainability Check` step's history (Story #5004) lives in [`docs/archive/ci-contract-2026-10.md`](archive/ci-contract-2026-10.md).

### The real gap, and what now covers it

`check-baselines.js` is a reader: it never re-scores a file, and
`BASELINE_SCOPE=full` **disables its head-vs-base ratchet arm** rather than
widening a re-score — under full scope it checks floors only over the
committed rollup. Without it, each row is compared with the same row on
[the base ref](quality-gates.md#the-base-ref-and-the-tolerance), and a row that
worsened by the gate's `tolerance` or more fails the required `baselines` job.

Full-scope **re-scoring** has only ever existed in two places: the write path
(`*:update -- --full-scope`) and
[`check-baseline-drift.js`](quality-gates.md#check-baseline-driftjs--the-scheduled-full-scope-re-score).
Nothing automated ran the latter — before Story #5004 or after it — so drift in
untouched files has always accumulated invisibly. That is a real hole; it was
simply never the deleted step's to fill.

[`.github/workflows/baseline-drift.yml`](../.github/workflows/baseline-drift.yml)
now fills it: a nightly (05:43 UTC) + `workflow_dispatch` job that re-scores
maintainability and duplication full-scope with `--require-scored`, opens or updates one
`meta::baseline-drift` tracking issue with the report, closes that issue when
the tree comes back clean, and fails the run. It is deliberately off the
per-PR path, so the duplication #5004 removed is not reintroduced. Its first
run on this tree found **20 of 556 rows** drifted beyond the 0.5 tolerance
(all improvements — a slack ratchet, up to 8.5 MI points on one file).

The same check remains available ad hoc, and a consumer materializing
`.agents/` still owns its own schedule:

```bash
node scripts/check-baseline-drift.js --gate maintainability
```

`crap` is the other `DRIFT_KIND` and is **not** in the nightly job yet. Its
drift identity used to carry the start line, so any edit above a method re-keyed
its row (measured: 82 drifted but 1438 added and 898 removed, 853 of those
removals the same method at a new line); #5971 made it `path::method`, and
scheduling the kind is now a separate decision. Coverage and duplication are not `DRIFT_KIND`s at all — coverage
rows carry three metric axes (`lines`/`branches`/`functions`) rather than the
single scalar `KIND_SPECS` assumes, and duplication rows exist only where
clones do, so an appearing or vanishing row is ordinary churn rather than
drift. None of the three were ever in the deleted step, which ran
`--gate maintainability` alone.

`check-baseline-scope.js` (in CI's `baselines` job) covers the adjacent
question — whether the baseline's row set still describes the tree — but not
whether the recorded numbers are still true.

## Scheduled sweeps that run off the per-PR path

Three gates in this repository are **time-triggered rather than diff-triggered**,
because the thing they check can go wrong without anybody's diff causing it.
All three follow the same shape: one reusable tracking issue keyed by **label**
(never a title search — GitHub's issue search index lags, and a lookup that
misses opens a duplicate every night), the issue closed automatically once the
condition clears, and the run failing **last** so a failed scheduled run is the
notification while the issue is the durable surface.

| Workflow | Cadence | What it catches |
| --- | --- | --- |
| [`baseline-drift.yml`](../.github/workflows/baseline-drift.yml) | 05:43 UTC nightly | Baseline rows that no longer describe the tree, in files no recent branch touched — invisible to every diff-scoped enforcement site. |
| [`baseline-drift.yml`](../.github/workflows/baseline-drift.yml), `ruleset-drift` job | 05:43 UTC nightly | A required-status-check context present in only one of `.github/ruleset.json` and the live `main` rules (`node scripts/check-ruleset-drift.js`, Story #5866). The snapshot is not enforcement, so a context missing from the live ruleset stops gating merges silently. Tracking label `meta::ruleset-drift`. |
| [`dependency-audit-cron.yml`](../.github/workflows/dependency-audit-cron.yml) | 04:11 UTC nightly | A high-severity npm advisory published against an already-installed package, which reds `main` between PRs. |

### Why the dependency sweep is not just the required check

`ci.yml`'s required `Dependency Vulnerability Audit (SCA)` step runs
`node scripts/check-npm-audit.js` — `npm audit` at the high threshold,
honoring the reviewed exceptions in `audit-exceptions.json` — and the nightly
sweep is the only other gate invocation in `.github/workflows/`. It runs on push and on pull_request — never in between.
Advisories, though, are published against packages that are *already*
installed, so `main` turns red with no commit to blame. The first PR opened
afterwards becomes the discovery mechanism: its required check fails, and its
author debugs a supply-chain advisory from inside a log that has nothing to do
with their change. That has recurred at least six times.

Renovate does not close this class on its own. It remediates declared
**ranges**, and a transitive-only package — no `dependencies` entry, no
`overrides` entry — has no range for it to raise, so only a lockfile refresh
can move one. `fast-uri` was exactly that shape: the patched release had been
published for ten days, `vulnerabilityAlerts` was enabled at any time, GitHub
Dependabot alerts were on, a weekly `lockFileMaintenance` window had elapsed,
and `main` was still red with zero open dependency PRs.

The sweep uses the **same** invocation as the required step, so the two can
never disagree about what counts as red. It adds detection, not remediation:
the fix is still a standalone `fix(deps)` PR against `main`, and the advisory's
own version range should be read before accepting whatever `npm audit fix
--force` proposes — the parent package's declared range often already admits a
patched version, making the real fix lockfile-only.

### When no patched version exists: `audit-exceptions.json`

Occasionally an advisory covers every published version of a package
(GHSA-vfj7-8cjw-p6xm against `braces <= 3.0.3` was the first), so no lockfile
refresh or `overrides` pin can clear it and `main` would stay red until
upstream ships. `.agents/rules/security-baseline.md` permits deferring a
finding that production code cannot reach, provided it is documented with a
review date — `audit-exceptions.json` is that record. Each entry names the
advisory's GHSA `id`, its `package`, a `reason`, and a `reviewBy` date, and
the gate honors it only while **all** of these hold:

- the advisory is absent from `npm audit --omit=dev` — a production-reachable
  advisory can never be excepted, whatever the entry says;
- today (UTC) is on or before `reviewBy`.

A failing condition leaves the advisory blocking, with the reason named in the
log. An entry that matches no current advisory is **stale** and fails the gate
too, so the file cannot outlive the fix — delete the entry once the patched
release lands in the lockfile. A malformed file fails closed.

## `trust-ci` auto-merge prerequisite: configure required checks

Under the default `delivery.ci.autoMerge: "trust-ci"` policy (Story #4361),
**green required CI is the auto-merge arming signal** — the predicate arms a
merge once every *required* check is green, blocked only by an unresolved
🔴 critical code-review finding or an `agent::blocked` state. This makes the
branch-protection required-check set load-bearing: if a branch has **no
required checks configured** (no ruleset, or one was removed), the
`gh pr checks --required` probe returns an empty set, and there is then **no
CI gate** in front of the arm. Green-with-nothing-to-be-green is treated as
armable, mirroring GitHub's own "no required checks = nothing to gate"
semantics.

Operators running `trust-ci` unattended MUST therefore keep a non-empty
required-status-check set configured on the base branch. In **this**
repository that set is the contexts recorded in
[`.github/ruleset.json`](../.github/ruleset.json). The table below is the
single statement of the required-check set; other docs link here rather
than restating it:

| Required check context     | Produced by                                                    |
| -------------------------- | -------------------------------------------------------------- |
| `Validate and Test`        | the `validate` fan-in job of `.github/workflows/ci.yml` (over the three `validate-shard` jobs) |
| `Dependency Audit`         | the `audit` job of `.github/workflows/ci.yml`                  |
| `baselines`                | the `baselines` job of `.github/workflows/ci.yml`              |
| `install (npm / ubuntu-latest)`   | the Gate profile of `.github/workflows/install-matrix.yml` |
| `install (yarn / windows-latest)` | the Gate profile of `.github/workflows/install-matrix.yml` |
| `Windows Smoke`            | the `windows-smoke` fan-in job of `.github/workflows/ci.yml` (over the four `windows-smoke-shard` jobs) |

> **`.github/ruleset.json` is a non-enforcing snapshot, not the declaration.**
> It is a committed *record* of the live `Protect Main` ruleset (id
> `14286998`) so the intended contract is reviewable in version control —
> **committing an edit to it changes nothing**. The live ruleset is the only
> enforcement source, and an operator MUST re-apply the file out of band
> (`gh api --method PUT repos/dsj1984/mandrel/rulesets/14286998 --input
> .github/ruleset.json`, or the GitHub UI) for a change to take effect. See
> [`.github/README.md`](../.github/README.md) for the full procedure. Read the
> authoritative set off the live ruleset
> (`gh api repos/{owner}/{repo}/rulesets`) whenever it matters.
> `node scripts/check-ruleset-drift.js` compares the two sets of required
> contexts. It exits 1 and names each context found on only one side, and
> `baseline-drift.yml` runs it nightly.

A second confusion is worth stating just as plainly:

> **`.agentrc.json` `requiredChecks` names ARE check contexts.** The
> bootstrap registers each `github.branchProtection.requiredChecks` `name` as
> a required status-check context, so a name must be the *job's display name*
> GitHub reports, not a label for the command it runs. Mandrel's own
> `.agentrc.json` lists the live ruleset's contexts (`Validate and Test`,
> `Dependency Audit`, `baselines`, the two `install (…)` legs, `Windows
> Smoke`), pinned to `.github/ruleset.json` by
> `tests/agentrc-required-checks.test.js`. The shipped default
> (`lint`, `test`, `baselines`) is a consumer default: kept on a CI that
> reports no `lint` or `test` job, it registers contexts no workflow ever
> reports and GitHub holds every PR forever.

Consumers who cannot guarantee a live required-check set should set
`delivery.ci.autoMerge: "strict"`, which restores the prior clean-sprint
predicate (zero interventions, zero 🔴/🟠 findings, clean-sprint retro) as the
arming gate regardless of the required-check configuration.

## Practical implication

Run `npm run verify` before opening a PR for fast, local confidence across
audit + lint + test + baselines + ratchets. Treat every gate in the CI-only
table above as the residual risk that only the CI run on the pull request can
close — do not read a local green as a guaranteed remote green.
