# Quality Gates

This is the consumer-facing reference for the quality gates the framework
runs against your repo: the maintainability ratchet, the CRAP per-method
gate, the **absolute quality floors** (values in
[§ Absolute quality floors](#absolute-quality-floors-epic-1184)), the anti-thrashing protocol,
and the concurrent close-safety retry that protects Story-branch pushes
when multiple Stories close in quick succession.

The floor + ratchet duo is intentional: the ratchet protects against
regressions on touched files; the floor enforces an absolute threshold
on every in-scope file regardless of diff scope. See
[§ Absolute quality floors (Epic #1184)](#absolute-quality-floors-epic-1184)
below for the policy and [`docs/decisions.md`](decisions.md) (ADR
20260512-coupling-stance) for the framework-wide stance that motivates
the lift the floor gate represents.

The configuration knobs that drive these gates live in
[`.agents/docs/configuration.md`](../.agents/docs/configuration.md) under
`delivery.quality.*`. This file is the runbook side — what the gate does,
when it fires, and how to bootstrap or refresh it.

The **baseline envelope, per-kind shapes, component model, writer/reader
contract, and floor-override path** are documented in the
[Baseline reference](#baseline-reference) section at the end of this
document. Each per-gate section below cross-links to that section; consult
it once and reuse the context as you read through any individual gate.

> **Story-level gates.** Quality gates run against the Story branch
> after the single Story-implementation phase completes. Friction
> comments flip the Story to `agent::blocked` and post on the Story
> ticket.

---

## Concurrent close safety

`/mandrel-deliver` may close multiple Stories from separate branches in quick
succession; each merges the latest `main` into its Story branch in its own
base-sync phase (`phases/base-sync.js`) before the push, so concurrent closes serialize
through their own worktrees rather than racing one shared branch. The push
does not retry — a rejected push or a real content conflict fails the close
non-zero and leaves the tree clean for manual resolution. See
[`SDLC.md` § Concurrent close](SDLC.md#concurrent-close).

---

## Test runner concurrency

`npm test` (via [`.agents/scripts/run-tests.js`](../.agents/scripts/run-tests.js))
derives `--test-concurrency` from `os.availableParallelism()` at startup,
clamped into `[1, 16]` (`resolveTestConcurrency`). The clamp keeps the value
sane at both extremes: on the GitHub Actions 2-vCPU runner the derived value
matches the host, and on very-wide dev hosts the cap of 16 bounds the
filesystem-race surface from shared FS fixtures (`memfs` mounts, `temp/`
snapshot dirs, the `coverage/` artifact directory shared with the CRAP gate).

The coverage run uses the same clamped value: `npm run test:coverage`
(`scripts/run-coverage.js` in mandrel's own repository) spawns with the
shared `TEST_RUNNER_FLAGS` from `lib/test-runner-contract.js`, so the two
runners cannot disagree on any `node --test` flag. Any change to the clamp
bounds should be validated on both a Windows dev host and a GitHub Actions
runner to confirm it doesn't reintroduce concurrency flakes.

---

## Coverage baseline gate

> Baseline envelope, axes, and component model: see the
> [Baseline reference](#baseline-reference) section below.

`npm run test:coverage` drives `scripts/run-coverage.js` in mandrel's own
repository. It runs the unit-test suite with `NODE_V8_COVERAGE` set,
post-processes the V8 dumps with `c8 report`, then judges
`coverage/coverage-final.json`, the file it just measured. The committed rows
take no part as the measured side: a row says what coverage was when someone
last wrote it, so it cannot show a drop. The run fails on:

- **a floor.** The measured mean over every in-scope file sits below a floor
  in [`.agentrc.json`](../.agentrc.json).
- **a new file under the minimum.** A file the change adds is below
  `newFileMinimum` on any axis, by any amount. `tolerance` never softens it.
- **a touched file that fell.** A file the change touches dropped by the
  gate's `tolerance` (6 points here) or more from its row in
  [`baselines/coverage.json`](../baselines/coverage.json) on
  [the base](#the-base-ref-and-the-tolerance).

A file the change did not touch counts in the totals and never fails the run
on its own. Uncommitted and untracked files count as touched, because the run
measured them. A drop someone accepted passes by the same two rules as in
`check-baselines`: `COVERAGE_REFRESH=1`, or a `baseline-refresh:` commit that
rewrote that file's row. Floors are never waived.

The same rules hold for a bare run and for `--report-only`, so a local capture
finds what CI would. The run writes nothing under `baselines/`. When the suite
is green and only the coverage verdict is red, the last lines say so and name
the files. To accept a drop:

```bash
npm run test:coverage                            # leaves the measured file on disk
npm run coverage:update -- --diff-scope <base>   # rewrites the touched rows
git commit -m "chore(baselines): baseline-refresh: <why>" baselines/coverage.json
```

`npm run coverage:check` is a different question. It runs
[`check-baselines.js`](../.agents/scripts/check-baselines.js) `--gate coverage`,
which compares the **committed** rows with the base and needs no coverage file.
CI's `baselines` job and close run it, and a consumer can run it in a job that
measures nothing.

Scope (include/exclude) and reporters are declared in
[`.c8rc.cjs`](../.c8rc.cjs); the verdict reads the same file, so `c8 report`
and the gate agree on what's in scope. `npm run coverage:reanchor` rewrites
every row from the file on disk.

The files-out-of-scope list is declared in [`.c8rc.cjs`](../.c8rc.cjs) —
thin CLI shells plus the larger Story #1702 carve-out of
top-level/orchestration/git CLIs and `lib/*` glue. The `exclude[]` array is
the **single** declaration: each entry carries its rationale as an inline
comment on the line above it. Story #4922 removed the prose inventory the
header used to duplicate — two copies of one list in one file, 27 files
apart by the time it was measured. Do not reintroduce one. Every excluded
file also carries `/* node:coverage ignore file */` at the top of its source
as a second line of defence.

`.c8rc.cjs`'s `include` globs and `delivery.quality.gates.coverage.targetDirs`
in [`.agentrc.json`](../.agentrc.json) MUST name the same roots — the gate
scores what c8 measures. `tests/c8rc-scope.test.js` asserts both invariants.

---

## Absolute quality floors (Epic #1184)

The per-file ratchet only protects against **regressions** — if a file
has been sitting at 60 % coverage or MI = 58 since the v5 baseline, the
ratchet is perfectly happy to keep it there forever. Epic #1184 layers
an absolute-threshold gate on top of the ratchet that fails the build
when any in-scope file is below floor, regardless of whether the diff
touched it:

This is the one statement of the floor values. Every floor is scoped to
the repo rollup. The **helper default** column is what
[`.agents/scripts/lib/config/quality.js`](../.agents/scripts/lib/config/quality.js)
injects for a consumer whose declared gate omits the `'*'` component key; the
**this repo** column is what this repository configures in
[`.agentrc.json`](../.agentrc.json) under
`delivery.quality.gates.<gate>.floors['*']`. A dash means the key is not set.

| Floor (`gate.floors['*']` key) | Helper default (consumers) | This repo (`.agentrc.json`) |
| --- | --- | --- |
| Coverage — `lines` | ≥ 90 % | ≥ 97.7 % |
| Coverage — `branches` | ≥ 85 % | ≥ 90 % |
| Coverage — `functions` | ≥ 90 % | ≥ 93.5 % |
| Maintainability — `min` | ≥ 70 | ≥ 81.546 |
| CRAP — `max` | ≤ 30 | — |
| CRAP — `p95` | ≤ 20 | — |
| CRAP — `methodsAbove20` | ≤ 50 | ≤ 0 |
| Duplication — `percentage` | — | ≤ 5.9 % |

Floors are enforced against the baseline's `rollup` components — the
`applyFloors` phase compares `rollup["*"]` (and any named component), never
individual rows. Story #4922 corrected this table, which previously read
"per file" and quoted the helper defaults as this repo's coverage floors;
those numbers came from the example in `.agents/docs/agentrc-reference.json`,
which is validated only against itself, and the coverage gate was not
configured at all.

The live coverage floors are derived from the measurement in
[`baselines/coverage.json`](../baselines/coverage.json) — each floor sits
just under its axis's measured rollup. Re-derive them, do not invent them,
whenever the baseline is regenerated wholesale.

This repository's coverage gate declares `tolerance` 6 (absolute) and a
`newFileMinimum` of 90 lines, 80 branches and 90 functions. Six points is
above the largest drop of one file axis between sampled `main` runs (5.8), so
run-to-run noise does not fail a change.

### The base ref and the tolerance

`check-baselines` compares each row with the same row on a base ref:

- **`BASELINE_REF`** wins and is used as given.
- Without it, the base is the **merge base** of `HEAD` and
  `origin/<project.baseBranch>`, or the local `<baseBranch>` when there is no
  such remote ref. The merge base and not the tip, so a branch that is behind
  is not blamed for rows the base improved since.
- `BASELINE_SCOPE=full` compares nothing and checks floors only.

Inside a git repository a base that does not resolve is a config error (exit
`3`) naming the ref and the fetch that fixes it. CI must check out with
`fetch-depth: 0`, or fetch the base branch. A baseline file that does not
exist at a base that does resolve means "no baseline yet": the gate passes and
its line reads `[baseRead=false — compare skipped]`. So does a folder with no
repository.

A row that got worse is tolerated while each worsened axis moved by **less
than** the gate's `tolerance`. `{ "kind": "absolute", "value": N }` is N
points; `{ "kind": "percent", "value": N }` is N percent of the base row's
value, so any rise from 0 fails. A gate that sets no `tolerance` is judged by
its documented default (coverage 0, CRAP 0.05, maintainability 0.5,
duplication 1, bundle size and mutation 0 percent). There is no report-only
switch: a large tolerance does that and keeps the floors. A gate line says
`FAIL` only when that gate fails the run.

The floors are declared in [`.agentrc.json`](../.agentrc.json) under
`delivery.quality.gates.<gate>.floors.*` (the helper defaults are the
table's left-hand column) and resolved at runtime by the shared
helper [`lib/orchestration/check-baselines/phases/floors.js`](../.agents/scripts/lib/orchestration/check-baselines/phases/floors.js).
All four gates run through `check-baselines.js` (coverage,
maintainability, crap, duplication), which invokes the floors phase **after** the
ratchet decision so a file that's below floor but matched the (stale)
baseline still trips the gate.

### When the floor gate fires

- **Pre-push** (`.husky/pre-push`): diff-scoped, fast path only —
  `coverage-capture.js` first, then
  `quality-preview.js --changed-since origin/main` (MI + CRAP preview)
  and `npm run crap:check` (unified dispatcher, compared with
  [the base](#the-base-ref-and-the-tolerance)). Capture leads because the preview's
  CRAP half scores `coverage/coverage-final.json` off disk, so previewing
  first scores whatever artifact an earlier run happened to leave there
  (Story #5356). Full-repo
  lint, docs generation checks, and the complete test suite are **not**
  run on push; use `npm run verify` locally before a PR. CI enforces the
  authoritative full gate set on every PR.
- **CI** (`.github/workflows/ci.yml`): three `validate-shard` jobs run
  **Run Tests with Coverage** (`npm run test:coverage -- --shard <i>/3`),
  and the `validate` fan-in scores their merged dumps
  (`npm run test:coverage -- --report-only`), uploading the `test-results`
  and `coverage-final` artifacts ([CI contract](ci-contract.md)). A separate required **baselines** job runs
  the unified `node .agents/scripts/check-baselines.js --format text`,
  which enforces floors and compares the committed rows with the base across
  every configured gate. (Story #5004 removed a
  `Maintainability Check` step from `validate` that re-ran
  `check-baselines.js --gate maintainability` at the same scope; a later
  correction pass revisited its record of what the step's
  `BASELINE_SCOPE=full` branch did — see `docs/ci-contract.md`.)
- **Nightly** (`.github/workflows/baseline-drift.yml`): the only
  automated **full-scope re-score**. See
  [`check-baseline-drift.js`](#check-baseline-driftjs--the-scheduled-full-scope-re-score)
  below.

### Opt-out

There is no floor opt-out flag on the check path. The `*:update`
baseline-snap scripts snapshot whatever the current numbers are without
floor enforcement **by construction** — they are writers, not gates —
so no disable switch exists or is needed (the floors phase at
[`lib/orchestration/check-baselines/phases/floors.js`](../.agents/scripts/lib/orchestration/check-baselines/phases/floors.js)
has no off switch).

### No silent excludes (`.c8rc.cjs` policy)

The floor gate is only as strict as its scope, so the `exclude` list in
[`.c8rc.cjs`](../.c8rc.cjs) carries three hard requirements that are
enforced by review (and partially by the audit suite):

1. **One-line rationale per entry.** Every file in `exclude[]` MUST carry
   an inline comment on the line(s) directly above it naming *why* it is
   excluded — typically "thin CLI shell, meaningful logic lives in
   `lib/<X>` and is unit-tested there." A bare path with no rationale is a
   review-block, and `tests/c8rc-scope.test.js` fails on one.
2. **`/* node:coverage ignore file */` pragma at source.** Every
   excluded file MUST carry the Node coverage pragma at the top of its
   own source. This is the second line of defence: when `c8 report` and
   the baseline checker disagree about scope (different cwd, different
   glob expansion, partial install), the pragma keeps the file out of
   the gate's numerator from the inside.
3. **Excluded file's callees clear the floor.** A CLI shell is only a
   legitimate exclude if the `lib/` module it wraps actually clears the
   floors in [the floor table](#absolute-quality-floors-epic-1184). Excluding a shell
   that delegates to under-tested helpers re-introduces the very
   risk the floor gate exists to surface; the audit suite spot-checks
   the callee map at exclude-list churn time.

---

## Anti-thrashing protocol

The qualitative anti-thrashing cues are owned by
[`.agents/instructions.md`](../.agents/instructions.md) § 1.I. When they trip, the
friction logger flips the Story to `agent::blocked` and posts a structured
`friction` comment on the Story so the operator has the trace.

---

## Per-Story acceptance gate

The close-validation chain above proves the code is *healthy*; two handoff
steps prove it satisfies *this Story*. `story-handoff.js` runs every scoped
`verify[]` entry in the worktree and refuses a branch where one fails, unless a
`Verify-waiver: <command> — <reason>` commit line waives it. Then the held
review judges every `acceptance[]` item in a fresh, read-only call, and an
unmet one is a CRITICAL. The steps are owned by
[`helpers/deliver-digest`](../.agents/workflows/helpers/deliver-digest.md)
§§ 4–5; the `delivery.codeReview` field reference is in
[`configuration.md`](../.agents/docs/configuration.md).

---

## Removed gates — `lint` and `lighthouse`

Story #5382 removed the `lint` and `lighthouse` baseline gates end to end —
config schema, baseline kind, baseline schema and registry. Neither had a
consumer: the framework never shipped a writer for `baselines/lint.json`, and
the lighthouse gate needed a running deployment no surveyed project wired up.
`npm run lint` still runs as a close gate; only the *baseline ratchet* over lint
counts is gone. A `.agentrc.json` still naming either gate fails validation
with an error naming it; `mandrel update` runs the `strip-removed-agentrc-keys`
migration first, which deletes the block and reports it.

---

## Maintainability ratchet

> Baseline envelope, axes, and component model: see the
> [Baseline reference](#baseline-reference) section below.

A per-file maintainability scoring engine computes composite scores based
on cyclomatic complexity, file length, and dependency counts. The
`baselines/maintainability.json` baseline prevents score degradation
between Stories.

Refresh with `npm run maintainability:update`.

`delivery.quality.gates.maintainability.targetDirs` controls the scanned
directories (see [`configuration.md`](../.agents/docs/configuration.md) for the
default and the deep-merge extender form).

---

## Cyclomatic ceiling ratchet

A fixed per-function complexity ceiling of `12` is enforced by
`check-cyclomatic.js` (`lib/cyclomatic-ceiling.js#CYCLOMATIC_CEILING`; the
`cyclomaticMustFix` config key was retired in Story #5313). It is a
**standalone ratchet** — the same slot as `check-arch-cycles.js`,
`check-dead-exports.js`, and `check-context-budget.js` — not a
`delivery.quality.gates` kind, so it needs no gate block and no floor.

```bash
node .agents/scripts/check-cyclomatic.js            # the gate
node .agents/scripts/check-cyclomatic.js --update   # re-record the breaches
```

`baselines/cyclomatic.json` records, per file, how many functions currently
sit above the ceiling and how bad the worst one is. The gate fails when a
file's over-ceiling count rises (including `0 → 1`, a brand-new breach) or
when its worst function gets worse than recorded. Shrinking and disappearing
are the success signals and never fail.

Recording existing breaches is what makes the ceiling adoptable: a repository
with dozens of over-ceiling functions can turn the gate on today and burn them
down on its own schedule, instead of disabling a gate that fails on the first
commit. Re-run `--update` after a deliberate refactor; that is the only motion
allowed to raise a recorded count, and it shows up in review as a baseline
diff.

The scan reuses `delivery.quality.gates.maintainability.targetDirs` /
`ignoreGlobs` — both instruments read the same coverage-free escomplex
surface, so a separate scope declaration could only ever restate it.

The advisory flag (a fixed `8`) is not gated, and names the ceiling `quality:preview` counts new methods against in its
`new-method count over c=<flag>` column. The preview also lists every scanned
method at cyclomatic 12 or above as an advisory and exits 0 on it.

---

## Gherkin corpus gate (opt-in)

`check-gherkin-corpus.js` is a static gate over a project's `.feature` corpus.
It runs inside `npm run lint` — the same required check as the arch-cycle
ratchet — and it enforces two things:

- **must-compile.** Every in-scope `.feature` is parsed with the real
  `@cucumber/gherkin` parser and a failure is reported at `file:line:column`.
  Re-implementing acceptance is the defect the gate exists to prevent: a
  hand-rolled reader skips what it does not recognise, so a corpus that cannot
  generate reads clean.
- **must-bind.** Every active scenario's steps are resolved against the step
  definitions of **its own scope only**. A file that fails must-compile is
  excluded from must-bind — a broken file parses as an arbitrary subset of
  itself, and linting the remainder buries the one actionable finding.
- **style (advisory).** More than one `@domain-*` tag, more than one `When`,
  an Examples table over 12 rows, or a selector, SQL statement, route path or
  status code in step text is a warning that leaves the exit code alone;
  `--strict` makes it an error. Project-defined tags are never flagged.

The gate is **opt-in**: with no `qa.gherkinLint` block in `.agentrc.json` it
reports that it is not configured and exits 0, even when `.feature` files
exist on disk. An upgrade must never redden the lint of a corpus the consumer
never asked the framework to police. This repository does not configure it.

```jsonc
"qa": {
  "gherkinLint": {
    "scopes": {
      "web": {
        "featureRoots": ["apps/web/tests/features"],
        "stepRoots": ["apps/web/tests/steps"]
      }
    },
    "exemptionTags": ["@skip"],
    "stepWaivers": []
  }
}
```

Inside the opt-in the gate fails **closed**. An unresolvable
`@cucumber/gherkin`, or a scope resolving zero step definitions, exits 1
naming the cause and the remedy — reporting every step as unbound would be the
same blackout in a different costume. The parser is an optional peer
dependency resolved from the consumer project's own module chain, so a
consumer with no BDD tier gains nothing; install it with
`npm install --save-dev @cucumber/gherkin` when enabling the gate.

Two escapes exist because the step index is a source scan (heuristic) while
the parser is exact: `exemptionTags` (default `["@skip"]`) drops a scenario
from must-bind, and `stepWaivers` drops one exact step text. Neither is an
escape from must-compile — a parse error in an exempt scenario's file still
fails the run.

---

## CRAP gate — Consumer onboarding

> Baseline envelope, axes, and component model: see the
> [Baseline reference](#baseline-reference) section below.

A sibling per-method gate alongside the maintainability ratchet. CRAP
scores each JavaScript method via `c² · (1 − cov)³ + c`, combining
kernel-derived cyclomatic complexity with per-method coverage from
the `coverage/coverage-final.json` artifact your test runner already
produces. No new runtime dependencies. Runs at four sites:
`.husky/pre-commit` (staged files), `.husky/pre-push` (diff vs
`origin/main`), close validation (Story close), and `ci.yml` (push + PR).

If you're a consumer repo that installed the framework via the
`mandrel` npm package (`mandrel sync`), this is what you need to know.

### First-run behavior — bootstrap before the first push

Once `baselines/crap.json` exists, the gate is hard-enforcing at all four
firing sites — pre-commit (staged files, via `quality-preview.js --staged`),
pre-push (diff vs `origin/main`), Story close validation, and CI. Before it
exists only the `check-baselines` runs fail: with `crap.enabled: true`,
`npm run crap:check` (`check-baselines.js --gate crap`, which pre-push runs
too) records the missing file as a schema error in its report:

```text
"schemaErrors": [
  {
    "kind": "crap",
    "tag": "read",
    "message": "[baselines/reader] failed to read baseline at <repo>/baselines/crap.json: ENOENT: no such file or directory, open '<repo>/baselines/crap.json'"
  }
]
```

…and exits `2`; CI's `--format text` run prints the same message as a
`! schema error (crap): …` line. Story close registers `check-baselines` only
once some enabled kind has a committed baseline, or when
`delivery.quality.requireBaselines` is set. The pre-commit CRAP preview fails
open (exit `0`) until a baseline exists.

Bootstrap explicitly: run `npm run test:coverage` to
produce `coverage/coverage-final.json`, then `npm run crap:update` to
generate `baselines/crap.json`, and commit the file with a
`baseline-refresh:` tagged subject + non-empty body so the
refresh-guardrail accepts it on the next PR.

If your test runner doesn't produce per-method coverage, see "Disabling the
gate" below.

### Coverage freshness — what triggers a capture

The CRAP scorer treats "no coverage" as "skip the method", so a missing or
stale `coverage/coverage-final.json` silently weakens the gate.
`coverage-capture.js` closes that hole by capturing coverage in-band, and
decides whether it needs to by two rules (Story #5076):

- **The source set is derived, not configured.** Freshness is measured over
  exactly the extensions the CRAP scanner walks — `.js`, `.mjs`, `.cjs`,
  `.ts`, `.tsx`, `.mts`, `.cts` — defined once in
  `.agents/scripts/lib/source-extensions.js`. There is deliberately no
  `.agentrc.json` key for this: a consumer-settable list would be a second
  way to mis-scope the same gate. Formats the engines cannot parse
  (`.astro`, `.vue`, `.svelte`) are not part of it — a project written in
  those still has its `.ts`/`.tsx` measured.
- **Both freshness paths fail closed on an empty source set.** Finding no
  scorable source under `crap.targetDirs` means the check learned nothing,
  so it captures rather than assuming coverage is current, and warns naming
  the configured dirs. If you see that warning, `targetDirs` almost
  certainly does not point at your sources — fix it rather than living with
  a full capture on every run.

**Upgrading from a version before this fix:** a TypeScript project's sources
matched neither path, so the capture was skipped on every run and
`crap:check` compared the committed baseline against itself. The first run
after upgrading captures for real and measures your committed floors for the
first time, which may surface breaches that were always there. That is a
one-off re-baseline (`npm run crap:update`, committed with a
`baseline-refresh:` subject), not a regression.

### Disabling the gate (single-flag opt-out)

If your repo doesn't run coverage, set `enabled: false` in your
`.agentrc.json`:

```jsonc
{
  "delivery": {
    "quality": {
      "gates": {
        "crap": { "enabled": false }
      }
    }
  }
}
```

Every site then skips CRAP with no source edits and no skip message:
`check-baselines` drops a disabled kind before dispatch, so
`npm run crap:check` prints an empty report (`"gates": []`) and exits `0`,
and the CRAP preview scores nothing. The maintainability ratchet keeps
running.

### Extending `targetDirs` without re-listing framework defaults

`targetDirs` (like the other list-valued gate keys) accepts the deep-merge
extender form — `{ "append": [...] }` / `{ "prepend": [...] }` add to the
framework default (`["src"]`), while a plain array replaces it entirely. The
worked example and the general rule live once in
[`configuration.md` § How to extend](../.agents/docs/configuration.md#how-to-extend).

### Interpreting the JSON report

`npm run crap:check` runs the unified dispatcher
(`check-baselines.js --gate crap`), which emits its structured report on
**stdout** — `--format json` is the default (pass `--format text` for the
human-readable summary). There is no file-writing flag; to capture a file
artifact, redirect:

```bash
npm run crap:check > temp/crap-report.json
```

CI does **not** upload a `crap-report` artifact — the `validate` fan-in
uploads `test-results` (the report-and-gate log) and `coverage-final`
(`coverage/coverage-final.json`); each shard uploads its own
`test-results-shard-<i>` log and `coverage-dumps-<i>` archive.

The JSON envelope is the unified check-baselines report (see
[`lib/orchestration/check-baselines/phases/report.js`](../.agents/scripts/lib/orchestration/check-baselines/phases/report.js)):
top-level totals (`totalBreaches`, `totalRegressions`,
`kernelDriftCount`, `schemaErrors`) plus a `gates[]` array where each
gate entry carries its `kind`, breach/regression counts,
kernel-version match info, and per-`components[]` floor `violations[]`
(`axis`, `value`, `floor`, `direction`).

### Refreshing the baseline (when the drift is justified)

`npm run crap:update` regenerates `baselines/crap.json`. The refresh
should land in a commit whose:

1. Subject starts with the configured `refreshTag` (default
   `baseline-refresh:`).
2. Body is non-empty and explains why the refresh is justified.

There is no CI guardrail rejecting unlabeled baseline edits; the convention is
preserved so the operator can grep refresh commits in a PR diff, but
self-policing is the operator's job during `/mandrel-deliver`'s watch loop.

### The per-method coverage join (Story #4775)

CRAP is the only gate that joins two independently-produced artifacts: the
per-method complexity escomplex derives from the source, and the per-function
coverage istanbul derives from the test run. Everything below exists because
that join is silent when it fails — an unresolved method is simply absent from
the baseline, so a broken join looks exactly like a small repo.

**One coordinate system.** For a TS/TSX source, escomplex parses the
*transpiled* output and reports each method's `lineStart` in transpiled
coordinates, while `coverage-final.json` is keyed against the *original*
source. The scorer therefore asks `transpileIfNeeded` for a source map
(`{ withLineMap: true }`, backed by Node's built-in `SourceMap` — no extra
runtime dependency) and remaps each method start into original coordinates
before the lookup. JavaScript is a passthrough: its coordinates already are
original coordinates, so no map is computed and nothing changes. The
maintainability path never requests a map, and the emitted code is
byte-identical either way, so MI scores are unaffected.

**Tolerant matching.** Remapping alone is insufficient: escomplex's method
start and istanbul's `decl.start.line` disagree by a line when a decorator, a
leading `export`, or a wrapped parameter list sits between them. The lookup is
exact-line first (so every already-resolving row keeps its exact prior value),
then innermost containment, then nearest declaration within ±1.

**`requireCoverage: false` means score it.** A method with no coverage entry
scores as 0% covered — `crap = c² + c`, the formula's own treatment of
untested code — and lands in the baseline. It used to be dropped individually
regardless of the flag, which made the flag a no-op for baseline population.
`requireCoverage: true` still skips and counts it.

**The updater fails closed on a thin result.** `update-crap-baseline.js`
reports `resolved/joinable` over files that *have* coverage and refuses to
persist below `delivery.quality.gates.crap.minMethodResolutionRate` (default
`0.75`), naming the worst unresolved files. The floor is not enforced below 25
joinable methods, where a diff-scoped run's rate is noise. A healthy repo
resolves ~98%; the 4–6% signature of a coordinate-system mismatch is far below
the floor.

**Re-derive your floors after adopting this — but do not re-pin `max`.** A
`crap.floors` `max` ceiling pinned before the fix was computed over the
minority of methods the join could see, so it is not a real ceiling — it is an
artefact. The honest scan sees far more (in this repository, 2215 → 4058
visible methods), and the newly-visible methods include the worst ones.

The tempting response — raise `*.max` until the gate is green again — produces a
floor fitted to the tree's current high-water mark, which **can never fire**:
nothing breaches it until something becomes worse than the worst method already
present. Prefer a *count* budget over a max ceiling:

```jsonc
"crap": {
  // Number of methods allowed to score above 20. Ratchet this down; it
  // breaches the moment the count grows, which a `max` ceiling cannot do.
  "floors": { "*": { "methodsAbove20": 40 } }
}
```

`max` remains available and is the right instrument when you genuinely have a
hard per-method ceiling to hold. It is the wrong instrument for absorbing
pre-existing debt.

Note that neither choice is what protects new code. `floors` is an absolute
tree-wide comparison against the rollup; the forward pressure lives in
`newMethodCeiling` (a *new* method scoring above it fails, default 30) and in
`compareCrap`'s ratchet (an *existing* method fails when it regresses against
its own baseline row). Both are unaffected by how much old debt the gate can
now see, and neither consults `floors`.

**Old baselines are invalidated explicitly.** Rows scored by the previous join
are not comparable to rows scored by this one, and neither `kernelVersion` nor
`escomplexVersion` moves (both track the same upstream package). The envelope
therefore carries a `scoringSemantics` stamp; `check-baselines` fails closed on
a mismatch with the exact re-baseline command rather than comparing across the
boundary. Bump the stamp whenever the coverage join, the line coordinate
system, the unresolved-method policy, or the method identity rule changes —
Story #4969 bumped it for the last of these, replacing escomplex's positional
`<anon method-N>` label with an enclosing-scope-path identity, and
`method-identity-v4` refined that identity: an anonymous segment is
`<anchor>(<params>)#<ordinal>`, where the parent is the exact enclosing method
(two closures on one line are siblings, so re-wrapping a line re-keys
nothing), the anchor is the call site (callee chain plus a first string-literal
argument, JSX attribute, property key, declared variable or assignment
target), and the ordinal only breaks ties among same-anchor, same-parameter
siblings. On a key miss `compareCrap` re-pairs anonymous rows by their
ordinal-stripped stem in `startLine` order — a pair within `tolerance` is
**re-keyed** (counted in the human summary, never a regression), while a real
increase still regresses against the closure's own row. A diff-scoped
refresh is refused across a `scoringSemantics` change: it would keep
old-semantics rows under the new stamp, so re-seed with `--full-scope`.

`method-identity-v5` (#5971) extends that identity to named methods and drops
the line from the persisted key. A named method's key is its scope path — the
enclosing method segments joined by `/`, ending in its own name, so a
top-level function keeps its bare name — and a later method that would repeat
an earlier key in the same file gets `#<n>` (n from 1). The CRAP row identity,
merge identity and sort order are `path::method`; `startLine` lives on scan
rows only, for messages and the `--json` report. `compareCrap` buckets every
row — named or anonymous — by `(file, stem)` and aligns in order, so inserting
an earlier namesake re-pairs the later ones instead of reporting them new and
removed — unless the inserted one scored higher than the existing method's
row, which fails safe as that method's regression, so a later namesake added
alongside a real increase cannot hide it. A rename stays one new method plus
one removed row. With no line in the key, per-row `coordinateSystem` / `anonymous` markers, the
`provenanceStamped` stamp, the nearest-line drift arm and the coordinate
compat axes are gone; `tsTranspilerVersion` stays, because a transpiler change
can rename or re-nest emitted methods. The file is grouped by path (see
[Envelope](#envelope)); a baseline in the previous `rows[]` layout or under any
older stamp fails closed naming the full-scope re-seed — no JSON-only migration
can derive scope-path keys, so the re-seed is the migration.

**A stamp newer than the running code is skipped, not failed.** The stamp is
ordered: `current` when it equals the running stamp, `ahead` only when both are
`method-identity-v<N>` and the baseline's N is higher, and `behind` otherwise
(a lower N, an unstamped envelope, or another stamp family). `behind` fails
closed as above, and seat-missing refuses it (exit 1). `ahead` means the code reading the baseline predates it, as
when a Story that moves the stamp runs its handoff seat and close on the main
checkout's older scripts: seat-missing and a diff-scoped `crap:update` leave
the file untouched (`seated: 0`, exit 0), and `check-baselines`, `crap:check`
and the `quality:preview` CRAP leg report the CRAP gate **skipped** and name
both stamps, without reading the envelope's layout. Every other kind is still
checked. For that Story, CI is the CRAP check of record: its `baselines` job
runs `check-baselines.js` from the branch's own checkout. A full-scope
`crap:update` is the operator's explicit re-seed and overwrites an `ahead`
baseline.

---

## Keeping a baseline fresh (Story #4776)

Populating a baseline correctly is only half the loop. The other half is
keeping it correct as the tree grows, and that half has two distinct holes —
one at close time, one over the long run. Both are **advisory**:
`check-baselines` already fails closed on a real regression, and duplicating
that would double-gate the same defect.

### Pre-merge projections — the refresh nudge at close time

Close-validation projects, after its gates pass, which committed baseline rows
the post-merge tree would breach, and names the exact remedy while the operator
still has the branch in hand:

- `lib/close-validation/projections/maintainability.js` — per-file MI.
- `lib/close-validation/projections/crap.js` — per-method CRAP, against each
  method's baseline row or, for methods with no row, `newMethodCeiling`.

Both are wired through `projections/advisories.js`, which
`close-validation/runner.js` calls once. Each self-skips — logging the reason,
never erroring — when its gate is disabled, when no baseline exists, when the
diff has no scorable files, or when the CRAP scorer finds no coverage
artifact. A projected breach never changes the close verdict.

> The maintainability projection shipped in v1 fully written and fully
> unit-tested, and the v2 Epic-tier collapse removed its only caller. It sat
> importable-but-unimported for the whole of v2, so its advisory never fired
> once. `tests/lib/close-validation/runner-projections.test.js` now walks the
> import graph and fails if **any** module under `projections/` is reachable
> from nothing in production — the orphaning itself is the regression.

### Close-time write-backs for the by-hand baselines (Story #5626)

Three baselines had no automated writer: duplication, dead-exports and
cyclomatic moved only when someone ran their updater by hand, so their
ratchets compared a stale committed file against itself and could not fail.
Close's pre-gate seam
(`lib/orchestration/single-story-close/phases/pre-gate-steps.js`) now runs
two more best-effort steps after the maintainability and context-budget
write-backs. Each failure is a named skip and never fails the close; the
authoritative gates run right after.

- **Duplication re-score — both directions, untagged**
  (`story-close/duplication-close-rescore.js`). Re-scores duplication through
  `refreshBaseline({ kind: 'duplication' })`. The jscpd scan always covers the
  whole tree, because clones are pairwise. Only rows for the files changed in
  `<baseBranch>...story-<id>` are rewritten. When a row moved, it commits
  `baselines/duplication.json` with a subject that deliberately omits
  `baseline-refresh:`. A tagged commit would acknowledge the very rise it
  exists to expose. Untagged, a Story that adds clones to a file it changed
  fails the head-vs-base duplication compare at close. A clone in a file with
  no prior row raises the rollup against the floor below.
- **Dead-export + cyclomatic shrink — removals only, tagged**
  (`story-close/ratchet-shrink-writeback.js`). Recomputes the rows with each
  check's own machinery: knip through `lib/dead-exports-knip.js` for both
  `baselines/dead-exports.json` and `baselines/dead-exports-production.json`,
  and `lib/cyclomatic-ceiling.js` for `baselines/cyclomatic.json`. A
  baseline is rewritten only when the new rows are a strict subset of the
  committed ones, or for cyclomatic no worse on either axis. Any addition or
  rise leaves that baseline for its check to fail on. A failed knip run and
  a cyclomatic parse error are skips, never read as "every row removed". The
  deletions and reductions land in one
  `chore(baselines): baseline-refresh: drop burnt-down ratchet rows …` commit.

The duplication floor (`delivery.quality.gates.duplication.floors['*'].percentage`)
sits up to two points above the rollup of the committed baseline
(`tests/baseline-instruments.test.js` holds it there). The denominator is only
the files that hold a clone, so deleting lines from such a file raises the
ratio while duplicated lines fall; the margin keeps that change from failing
the floor without adding a copy.

### `check-baseline-drift.js` — the scheduled full-scope re-score

Every per-PR enforcement site (close-validation, pre-push, CI) is
**diff-scoped**: it compares the files a branch touched against their baseline
rows. A file nobody touches after its row is written is therefore never
re-scored, so drift introduced *indirectly* — a dependency getting more
complex, coverage moving underneath a method — stays invisible indefinitely.
Full-scope scoring on every push is far too expensive to be the answer.

```bash
node scripts/check-baseline-drift.js                     # every kind
node scripts/check-baseline-drift.js --gate crap         # one kind
node scripts/check-baseline-drift.js --tolerance 1 --json
```

It re-scores full-scope through the *same* scorer that writes the baseline
(`refresh-service.resolveDefaultScorer`) — scoring by a second implementation
would report the two implementations' disagreement as drift — and prints a
per-row before/after table for everything that moved beyond the gate's
tolerance, **in either direction**. A row that silently improved is equally
strong evidence the baseline no longer describes the tree.

Exit codes: `0` no drift (or every kind skipped), `1` drift detected, `2` the
check could not run.

**`--require-scored`.** "Every kind skipped" mapping to `0` is a
fail-open trap for the scheduled use this CLI was built for. Measured: with no
`coverage/coverage-final.json` on disk, `check-baseline-drift.js --gate crap`
prints `✅ No baseline drift detected` and exits `0` — a nightly job wired that
way is green and inert. Pass `--require-scored` and any skipped kind exits `2`
instead, naming the kind and the skip reason. Use it in every scheduled
invocation.

For `duplication`, rows exist only where clones exist, so an **added or
removed** row is drift too, not file churn. A file that gained or lost every
clone means the committed baseline no longer describes the tree. The kind's
`presenceIsDrift` flag in `scripts/lib/baselines/drift-detector.js` turns that
on; MI and CRAP keep added/removed informational. The remedy it prints is
`npm run duplication:reanchor`.

This repository schedules the maintainability and duplication kinds (one
`--require-scored` run each) in
`.github/workflows/baseline-drift.yml` (framework repo only — that path is not
part of the materialized `.agents/` payload) — nightly at 05:43 UTC plus
`workflow_dispatch`; it files or updates one
`meta::baseline-drift` issue with the report, closes it when the tree comes
back clean, and fails the run. A consumer materializing `.agents/` still owns
its own schedule.

`crap` is deliberately **not** in that job. Its drift identity used to carry
the method's start line, so anything that shifted a method re-keyed its row:
measured on this tree with a real coverage artifact, 82 rows drifted but 1438
were reported added and 898 removed — 853 of those removals the same method
reappearing at a different line. #5971 made the identity `path::method`,
which removes that churn; the remedy the report prints
(`npm run crap:update -- --full-scope`) still re-measures, pulling in
near-empty coverage entries minted by CLI-spawning tests, so scheduling the
kind remains its own decision.

### `check-baseline-scope.js` — is this baseline still measuring the tree?

Drift detection assumes the row set is right and asks whether its numbers
moved. The prior question went unasked: **does this baseline still describe
the tree at all?** A ratchet is perfectly capable of being green while
measuring almost nothing — a row can point at a file deleted months ago, and
an in-scope file can carry no row whatsoever, and every gate above stays
green.

The scope gate asserts the row set in **both directions**, recomputing each
kind's in-scope file set from the gate's own configuration —
`.c8rc.cjs` `include`/`exclude` for coverage,
`delivery.quality.gates.<kind>.{targetDirs,ignoreGlobs}` for the rest —
through the same helpers the refresh scorers use, so the gate and the
producers cannot disagree about scope:

```bash
npm run baselines:scope                                  # every kind
node scripts/check-baseline-scope.js --kind coverage --json
node scripts/check-baseline-scope.js --strict     # skip attribution
```

Two design constraints are worth knowing before reading a report:

- **Only dense kinds assert `missing`.** `coverage` and `maintainability`
  emit one row per in-scope file, so a file with no row is a real hole. `crap`
  (per-method, coverage-gated), `duplication` (rows only where clones exist),
  and `mutation` are sparse by construction — asserting `missing`
  against them yields hundreds of phantom findings on a healthy tree, so they
  assert `extra` only. `bundle-size` (`bundle`) is not file-keyed and is
  excluded from both.
- **A PR is blocked only for divergence it created.** Whole-tree equality
  would red every open PR the moment anyone lands an in-scope file, so the
  gate blocks on divergence attributable to `merge-base(base, HEAD)..HEAD` and
  warns about the inherited remainder. It fails towards **strict** — every
  finding fatal — when no base resolves, when HEAD is not ahead of it, or when
  the change set edits a baseline or the config defining its scope.

Exit codes: `0` no fatal divergence, `1` fatal divergence, `2` the check could
not run. It runs in the required `baselines` CI job.

### `prune-baseline-orphans.js` — the cheap remedy that makes the gate fair

A hard gate is only defensible while clearing it costs a command. Re-deriving
a whole baseline to express a *deletion* spends a coverage run or a full-tree
MI pass, which is exactly why stale rows accumulate. The pruner is that
deletion, done as arithmetic:

```bash
npm run baselines:prune                                   # write the prune
node scripts/prune-baseline-orphans.js --check     # report only, exit 1
```

It removes exactly two provably-inert row classes across every file-keyed
baseline — a row whose file is **absent** from disk, and a row for a file now
**out-of-scope** under the gate's own `targetDirs`/`ignoreGlobs` — and it is
**measurement-free by contract**: it never adds a row and never re-scores
one; it only drops rows, and readers derive the rollup from what remains. An
unreadable scope config degrades to orphan-only pruning rather than
reading unknown scope as empty scope, which would hand it the whole baseline.

A **missing** row is the one thing the pruner will not fix: a file added
without being measured needs its producer (`npm run coverage:update`,
`npm run maintainability:update`), because inventing a row would be claiming a
measurement nobody took.

**CI does not run the pruner in either mode.** `--check` exits 1 on any stale
row without asking which change set introduced it, so pairing it with
`check-baseline-scope.js` in the required job cancelled that gate's merge-base
attribution: a row inherited from `main` — say one PR deletes a file while a
second, branched earlier, re-adds its row through a baseline refresh — reds
every open PR on divergence its author did not create and cannot fix from
their branch. The scope gate reports that row as an inherited warning; the
pruner is the remedy an operator (or agent) runs with the branch in hand.

---

## Bundle-size ratchet — one-shot refresh/acknowledge (Story #151)

> Baseline envelope, axes, and component model: see the
> [Baseline reference](#baseline-reference) section below.

`check-baselines --gate bundle-size` is a **strict** ratchet: it diffs the
branch's committed `baselines/bundle-size.json` (head) against
[the base's](#the-base-ref-and-the-tolerance) copy using the gate's
`tolerance` (0 percent unless configured), and separately checks the head aggregate against `floors`.
The baseline is generated by `node .agents/scripts/update-bundle-size-baseline.js`
(Story #5672): it weighs every declared `gates['bundle-size'].bundles[]`
artifact already on disk — the raw and gzipped KB summed over every file
the bundle's `path` glob matches — and writes one row per bundle. It is
always a full refresh and **never builds**: run the consumer's build first.
A declared bundle that matches no file fails the refresh rather than being
recorded as 0 KB, and the writer's epsilon is 1 KB, so sub-KB build jitter
never rewrites a row.

This makes an **intentional** bundle-size growth (a framework major bump,
a new dependency, an SSR runtime swap) impossible to land cleanly with the
usual levers: permanently raising `tolerance` in `.agentrc.json` disables
the ratchet for every *future* PR too, not just the one that legitimately
grew.

### `BUNDLE_SIZE_REFRESH=1`

Set the environment variable for the one CI/local run that needs to land
the growth:

```bash
BUNDLE_SIZE_REFRESH=1 npm run bundle-size:check
# or, calling the dispatcher directly:
BUNDLE_SIZE_REFRESH=1 node .agents/scripts/check-baselines.js --gate bundle-size
```

When set (`1` or `true`, case-insensitive), every `bundle-size`
head-vs-base regression is demoted to `unchanged` **for that invocation
only** — the gate compares head-vs-head in effect, so it passes even
though the committed baseline grew. **Floors still apply**: an
acknowledged PR can still fail if the head aggregate breaches the
configured `floors` budget, so a genuinely runaway regression isn't
silently waved through under the guise of "intentional".

Commit the regenerated `baselines/bundle-size.json` (reflecting the real,
larger sizes) in the same PR so the new numbers become the base for the
*next* PR's diff.

### The ratchet returns to full strength automatically

`BUNDLE_SIZE_REFRESH` is read fresh on every invocation and is **never
persisted** — no config write, no committed tag, no lingering state. The
very next `check-baselines --gate bundle-size` run (i.e. the next PR),
without the env var set, re-enforces the ratchet at full strength against
the now-larger committed baseline. There is nothing to remember to reset.

This mirrors the `CRAP_TOLERANCE` env-override precedent (see
[CRAP gate — Consumer onboarding](#crap-gate--consumer-onboarding) above),
but as a true one-shot acknowledgment rather than a run-scoped tolerance
override: `CRAP_TOLERANCE` changes the *threshold*, `BUNDLE_SIZE_REFRESH`
demotes the *outcome* of an already-flagged regression, which is the
correct shape for a gate with no rescoring path of its own.

---

## HITL blocker escalation

`risk::high` is planning/audit metadata only — it never pauses runtime. The
sole runtime HITL pause point is `agent::blocked`. The full model is owned by
[`.agents/instructions.md`](../.agents/instructions.md) § 1.J and
[`SDLC.md` § HITL model](SDLC.md#hitl-human-in-the-loop-model).

---

## Baseline reference

This is the authoritative reference for the canonical baseline shape used
by every quality gate in the framework — `coverage`, `crap`,
`maintainability`, `mutation`, `bundle-size`, and `duplication`. It covers
the envelope, the per-kind shapes, the component model, how paths are
canonicalised, the writer/reader contract, how consumers override floors,
and how kernel-version drift surfaces as friction. The runbook sections
above describe the runtime behaviour of each gate (when it fires, what it
asserts, how to refresh); this section is the data-shape contract those
gates read and write.

Cross-references:

- [`.agents/docs/configuration.md`](../.agents/docs/configuration.md) — the `.agentrc.json`
  configuration surface that backs the gates.
- [`.agents/README.md`](../.agents/README.md) — consumer onboarding.

> `mutation` is a **registered baseline kind with no shipped runner**. The
> envelope, schema, and floor config below describe a `baselines/mutation.json`
> the framework can read and ratchet, but nothing in Mandrel invokes Stryker or
> writes that file: the `update-mutation-baseline.js` refresh CLI was retired
> in #4482 and the `lib/mutation/` snapshot machinery in #5008. Activating the
> gate means shipping a runner first — treat the kind as a reserved slot, not a
> dormant feature.

### Envelope

Every baseline file under `baselines/<kind>.json` shares the same
top-level envelope:

```json
{
  "$schema": ".agents/schemas/baselines/<kind>.schema.json",
  "kernelVersion": "1.1.0",
  "rows": [
    { "path": "<repo-relative-path>", "<axis>": <number>, "...": <number> }
  ]
}
```

| Field           | Purpose                                                           |
| --------------- | ----------------------------------------------------------------- |
| `$schema`       | Per-kind JSON Schema path. Drives validation in the shared AJV.   |
| `kernelVersion` | Version stamp of the writer that produced the file. See below.    |
| `rows`          | Sorted, canonicalised per-file (or per-route/per-bundle) entries. |

CRAP adds its scoring stamps (`scoringSemantics`, `tsTranspilerVersion`)
after `kernelVersion`; they change only when the scorer does. CRAP alone also
replaces `rows` with a grouped `files` object — each canonical path once
(sorted), mapped to `"<method key>": <crap>` entries (sorted by key):

```json
{
  "$schema": ".agents/schemas/baselines/crap.schema.json",
  "kernelVersion": "7.3.2",
  "scoringSemantics": "method-identity-v5",
  "tsTranspilerVersion": "6.0.3",
  "files": {
    "src/a.js": {
      "<anon build/arr.map(r)#0>": 2,
      "build": 6,
      "build/helper": 3
    }
  }
}
```

Each path appears once and each method sits on its own line, so the file
stays a fraction of the `rows[]` size and two branches that change disjoint,
non-adjacent methods — in different files or in one — merge as plain text. A
single layout codec (`.agents/scripts/lib/baselines/codec.js`) encodes on write
and decodes to in-memory `{ path, method, crap }` rows for every reader, the
at-ref loader and the merge driver; every other kind keeps `rows[]`.

The file carries **no run timestamp and no rollup**. Both used to be rewritten
on every refresh, so any two branches that refreshed a baseline conflicted
textually even when their rows were disjoint — and GitHub never runs a custom
merge driver, not for PR mergeability, update-branch, or a merge queue, so a
queue-protected base ejected every second Story. The rollup (the per-component
aggregate the floors check, `*` for the whole repo) is **derived** from
`rows[]` by every reader through the kind module's `rollup(rows)`; freshness is
the file's git history. With `rows[]` sorted by identity and one object per
row, two refreshes that touch disjoint, non-adjacent rows merge as plain text.
`mandrel migrate` (step 2.63.0) rewrites an older baseline to this shape.

The schemas live under [`.agents/schemas/baselines/`](../.agents/schemas/baselines).
The shared AJV instance is built by `buildBaselineSchemaAjv()` in
[`.agents/scripts/lib/baseline-schema-registry.js`](../.agents/scripts/lib/baseline-schema-registry.js).

### Concurrent refreshes — the baseline merge driver

Disjoint, non-adjacent row edits merge as plain text (see § Envelope). Git's
text merge still gets two cases wrong:

- rows that sit **adjacent** in sort order, or that both sides append at the
  tail, touch neighbouring lines, so git conflicts on work that never
  overlapped;
- where it can separate the hunks, it can splice both sides' row lines into a
  row set **neither side scored**. The ratchet then guards a number no scorer
  ever produced.

A baseline is a set of rows keyed by identity, so
[`merge-baseline.js`](../.agents/scripts/merge-baseline.js) merges it as that
wherever git runs it locally. Per row identity the standard 3-way rule applies;
only a genuine double move conflicts, and then markers wrap that row alone.
Stamps merge 3-way too, and a stamp both sides bumped differently conflicts.
GitHub never runs the driver, so on a merge queue those two cases still need a
local rebase.

Row identity comes from the kind module's `rowIdentity(row)`, which is
deliberately not `keyField`: CRAP groups by file (`keyField: 'path'`) but
ships one row per method, so keying on `keyField` would drop every method in a
file but one. `cyclomatic` and both `dead-exports` files merge by row identity
the same way. Any other `baselines/*.json` — `arch-cycles`,
`context-budget` — is handed straight back to `git merge-file`, so registering
the driver cannot change their behaviour.
(The audit sweep keeps no baseline of its own: its cross-run dedup memory is
the provenance footers on the Issues it filed, read from live state — there is
no ledger to merge.)

Registration has two halves:

```bash
# 1. tracked, installed by `node .agents/scripts/apply-quality-bootstrap.js`
#    → .gitattributes:  baselines/*.json merge=mandrel-baseline
# 2. per clone — git will not run a command chosen by whoever wrote the repo
git config merge.mandrel-baseline.driver "node .agents/scripts/merge-baseline.js %O %A %B %P"
```

Only the first ships with the repository, and a clone missing the second
degrades **silently** back to the text merge. `mandrel doctor`'s
`merge-driver` check is the guard: it prints the exact `git config` line
above, and passes as skipped when `.gitattributes` does not declare the
driver at all.

### Per-kind shapes

Each kind contributes a `rows[]` schema and a `rollup` axis set. The
authoritative declarations live in the per-kind modules at
[`.agents/scripts/lib/baselines/kinds/`](../.agents/scripts/lib/baselines/kinds):

| Kind              | Key field | Row axes                                                       | Rollup axes                              |
| ----------------- | --------- | -------------------------------------------------------------- | ---------------------------------------- |
| `coverage`        | `path`    | `lines`, `branches`, `functions`, `statements`                 | `lines`, `branches`, `functions`         |
| `crap`            | `path`    | `method`, `crap` (on disk: `files` grouped by path)            | `max`, `p95`, `methodsAboveCeiling`      |
| `maintainability` | `path`    | `maintainability`                                              | `min`, `p50`, `p95`                      |
| `mutation`        | `path`    | `score`, `killed`, `survived`, `noCoverage`, `timeout`, `total`| `score`, `survived`, `noCoverage`        |
| `bundle-size`     | `bundle`  | `bundle`, `rawKb`, `gzippedKb`                                 | `totalKb`, `gzippedKb`                   |

The `keyField` is the per-row identifier the writer canonicalises and the
component grouper matches against (see below). Bundle-size keys rows on
`bundle`; every other kind keys on `path`.

### Component model

A component is a named bucket of rows that share a floor and a tolerance.
Components let an operator slice a baseline so per-component floors can
be evaluated independently (e.g. `api`, `worker`, `infra` each with its
own coverage floor).

Shape:

```json
"components": {
  "<name>": ["<glob>", "<glob>", "..."]
}
```

Rules:

- The component literally named `*` is the **whole-repo bucket** and
  captures every row regardless of declared globs. Every baseline emits
  `rollup['*']` for backwards compatibility with pre-component gates.
- Glob matching uses
  [`minimatch`](https://github.com/isaacs/minimatch) with `dot: true`, through `lib/util/glob-match.js`.
- **Overlap is allowed by design** — a row matched by two components is
  reported under both.
- When a gate omits `components`, the default is `{ "*": ["**"] }`. The
  resolver lives in
  [`.agents/scripts/lib/baselines/components.js`](../.agents/scripts/lib/baselines/components.js)
  (`resolveComponents` + `groupRows`).

### Path canonicalisation

Every path-like field in a baseline (`rows[].path`, `rows[].route`,
`rows[].bundle`) is canonicalised to a forward-slashed, repo-relative
form before it is written:

- Windows backslashes are normalised to forward slashes.
- Leading `./` is stripped.
- A `.worktrees/<story-worktree>/` prefix — which would leak into a hand-edit
  made inside a story worktree — is stripped.
- Absolute paths are rejected (the writer throws rather than silently
  rewrite identity).

The canonicaliser lives at
[`.agents/scripts/lib/baselines/path-canon.js`](../.agents/scripts/lib/baselines/path-canon.js).
The reader applies a defensive second pass (`canonicaliseRowPath`) when
loading so downstream consumers never have to special-case the worktree
prefix.

### Writer/reader contract

The single funnel for **writing** a baseline is
[`.agents/scripts/lib/baselines/writer.js`](../.agents/scripts/lib/baselines/writer.js)
— `write({ kind, rows, kernelVersion?, prior?, priorEnvelope?, epsilon?, scope? })`:

1. Resolve the per-kind module from the kernel registry.
2. Project every row through `projectRow` (which canonicalises the key
   field and asserts the result with `assertCanonical`).
3. Sort the rows deterministically for stable on-disk diffs.
4. Return the prior envelope unchanged when the rows did not move, so a no-op
   refresh writes nothing.
5. Stamp `$schema`, `kernelVersion`, and any per-kind stamps via
   `buildEnvelope`.
6. Validate the envelope against the per-kind schema via the shared AJV.
7. Return the envelope. `writeFile(absPath, envelope)` is the separate
   serialise + atomic-rename seam.

The single funnel for **reading** a baseline is
[`.agents/scripts/lib/baselines/reader.js`](../.agents/scripts/lib/baselines/reader.js)
— `reader.load(kind, { cwd?, configPath? })`:

1. Resolve the on-disk path from `delivery.quality.gates.<kind>.baselinePath`,
   falling back to the canonical default (`baselines/<kind>.json`).
2. Read the file as UTF-8 JSON.
3. Validate against the per-kind schema.
4. Apply the defensive path canonicalisation pass to `rows[]`.
5. Derive the `*` rollup from the rows through the kind module.
6. Return `{ rollup, rows, kernelVersion, ...stamps }`.

Every gate reads through this module — the unified
[`check-baselines.js`](../.agents/scripts/check-baselines.js) dispatcher
(whose per-kind gate logic lives in
[`.agents/scripts/lib/baselines/kinds/`](../.agents/scripts/lib/baselines/kinds)
— `coverage.js`, `crap.js`, `maintainability.js`,
`mutation.js`, etc.), the audit-suite delta emitter, and the
per-component drift signals. No gate opens
`JSON.parse(readFileSync(...))` of a baseline directly.

`loadFile(absolutePath, { kind? })` is the same contract for ad-hoc
fixture paths; the kind is inferred from `$schema` when not supplied.

### Floor overrides

Consumers override floors per gate in `.agentrc.json` under
`delivery.quality.gates.<kind>`:

```json
{
  "delivery": {
    "quality": {
      "gates": {
        "coverage": {
          "floors": {
            "*": { "lines": 90, "branches": 85, "functions": 90 },
            "api": { "lines": 95, "branches": 90, "functions": 95 }
          },
          "components": {
            "api": ["src/api/**", "src/server/**"]
          }
        }
      }
    }
  }
}
```

Behaviour:

- `floors['*']` is the whole-repo floor. Every gate falls back to `*`
  when a component-scoped floor is not declared.
- A per-component floor overrides `*` for that component only. Other
  components still inherit `*`.
- The `components` map is optional. When omitted, the default
  `{ "*": ["**"] }` applies and only `*` rows are ever evaluated.
- The unified `check-baselines.js` reports breaches per component, with
  `*` always present in the output. The shared baselines kernel
  (`lib/baselines/kernel.js`, via the per-kind rollups in
  `lib/baselines/kinds/`) groups rows by component and names the
  breached component in its output so a `*` rollup is not falsely
  implicated when only a component-scoped floor was crossed.

#### Floor axes must match rollup axes

A configured floor axis is only enforced when the rollup actually exposes
that axis — `check-baselines.js#compareToFloor` skips axes whose value is
missing from the rollup. As of Story #2193, the unified dispatcher
**fails closed** when a configured floor axis is absent from the rollup:
the gate exits non-zero with an actionable error naming the missing axis
and listing the available rollup keys (so a typo like
`{ maintainability: 70 }` against the maintainability rollup — which
exposes `min` / `p50` / `p95` — surfaces immediately instead of silently
passing).

Match the floor axis names to the rollup axes documented in the [Per-kind
shapes](#per-kind-shapes) table above. For maintainability specifically:

```json
{
  "delivery": {
    "quality": {
      "gates": {
        "maintainability": {
          "floors": {
            "*": { "min": 70 }
          }
        }
      }
    }
  }
}
```

The maintainability rollup exposes `min` (lowest per-file `mi`), `p50`
(median), and `p95` (95th percentile); a floor on `min` is the framework
default and enforces a hard lower bound on individual files. Floors keyed
on the legacy `maintainability` axis (which never appears in the rollup)
are rejected with an explanatory error.

For the full configuration surface (every gate-level key with defaults
and types) see [`.agents/docs/configuration.md`](../.agents/docs/configuration.md) and the
`delivery.quality.*` section.

#### Shipped surface vs follow-up

The unified [`check-baselines.js`](../.agents/scripts/check-baselines.js)
ships **floor + tolerance + schema + kernel-mismatch** logic and is the
**only** baseline gate. Epic #1943 (Story #1981) absorbed the per-kind
regression / scope / git-base-ref logic and deleted the per-kind
`check-<kind>.js` CLIs (no `check-coverage.js`, `check-crap.js`, or
`check-maintainability.js` exists in `.agents/scripts/`; see the
`baselines` job comment in `.github/workflows/ci.yml` and the
Story #2210 note in
`.agents/scripts/lib/close-validation/gates.js`). Consumers wire only
the unified `baselines` status check into branch protection (see
`.agentrc.json` → `github.branchProtection.requiredChecks`).

### Kernel-version friction

Every per-kind module exports a `kernelVersion()` function that returns
the writer's version of the analysis it produces. The writer stamps the
version on the envelope; the reader returns it; the unified gate
compares it against the running kernel.

When `baseline.kernelVersion !== runningKernelVersion`, the gate emits a
`baseline-kernel-mismatch` friction signal (suppressed with
`--no-friction`) but does **not** change its exit code — kernel drift is
advisory. The friction record points the reviewer at the regenerate
workflow for the kind in question.

Refresh paths:

- `npm run test:coverage` then `npm run coverage:update`
  (`node .agents/scripts/update-coverage-baseline.js`) — rewrites
  `baselines/coverage.json`.
- `node .agents/scripts/update-duplication-baseline.js` — rewrites
  `baselines/duplication.json` (needs `jscpd` 4 or 5, an optional peer
  dependency the consumer installs).
- Build, then `node .agents/scripts/update-bundle-size-baseline.js` —
  rewrites `baselines/bundle-size.json`.
- `node .agents/scripts/update-crap-baseline.js` — rewrites
  `baselines/crap.json`.
- `node .agents/scripts/update-maintainability-baseline.js` — rewrites
  `baselines/maintainability.json`.

After a kernel bump, regenerate every baseline whose `kernelVersion`
drifted, then commit the refreshed files. The writer guarantees
deterministic ordering and canonical paths, so the diff is the kernel
delta and nothing else.

### Baseline source of truth

- [`.agents/docs/configuration.md`](../.agents/docs/configuration.md) — full `.agentrc.json`
  surface.
- [`.agents/scripts/lib/baselines/`](../.agents/scripts/lib/baselines) —
  source of truth for the writer, reader, kernel registry, components
  resolver, envelope schemas, and per-kind modules.
