---
description: >-
  npm-era upgrade wraparound for a Mandrel consumer. Runs `npx mandrel update`
  (resolve newest published version → install → re-materialize `.agents/` and
  migrate → doctor → surface changelog) as the single mechanical step, then
  walks the operator through the judgment wraparound the CLI deliberately
  leaves unowned: reconcile `.agentrc.json`, install the stabilized
  quality-gate surface, refresh the harness permission allowlist, reconcile
  the consumer's `AGENTS.md` / runbooks against the surfaced changelog, and
  stage + commit the dependency bump the CLI's closing report describes.
claude-description: Upgrade Mandrel in this project and reconcile config, gates and docs.
---

# /mandrel-update

> **Upgrade owner.** The mechanical upgrade is owned end to end by the
> [`mandrel update`](https://github.com/dsj1984/mandrel/blob/main/lib/cli/update.js) CLI under the npm distribution
> model. This workflow wraps that CLI: it runs
> `npx mandrel update`, then walks the operator through the
> **distribution-agnostic judgment steps** the CLI deliberately does **not**
> perform — config reconciliation, the quality-gate installs, the
> permission-allowlist refresh, the consumer-side changelog reconciliation,
> and the stage-and-commit of the dependency bump.

The upgrade contract, in brief: the version only moves on explicit
invocation (no `postinstall` drift — teammates track the committed
lockfile pin, and CI's `npm ci` honours it); majors apply like any other
bump (Mandrel ships hard cutovers — the surfaced changelog is the
migration guide); the CLI **never mutates git** — it reads the index and
**reports** whether the bump is staged, so the operator follows that
report rather than an assumption; and the only authoritative writer of the
generated `.claude/commands/` tree is
[`sync-claude-commands.js`](../scripts/sync-claude-commands.js), invoked by
the CLI's sync step.

> **Persona**: `devops-engineer` · **Skills**:
> `core/gates-and-baselines`, `core/documentation-and-adrs`

## Step 0 — Detect the install state and pick the invocation form

In a consumer project `mandrel` is usually a local devDependency and **not**
on `PATH`, so the bare `mandrel <subcommand>` form fails before any CLI
logic runs. Detect and route:

- `command -v mandrel` prints a path → global install; the bare form works.
- `node_modules/.bin/mandrel` exists → local devDependency; use
  `npx mandrel <subcommand>` (the default form the rest of this workflow
  uses — it is harmless on a global install too).
- Neither → run `npm install -D mandrel` first, then `npx mandrel`.

## Step 0.5 — First-run preflight (before any bump)

```bash
node .agents/scripts/mandrel-update-preflight.js
```

Catches three day-0 failure modes before anything bumps, printing a JSON
envelope (`{ ok, blocked, findings[] }`) plus a human-readable report:

- **consumer-shape** — **blocker** (exit 2): `package.json` lists `mandrel`
  **and** `.agents/` exists. On failure, STOP — you are not in a consumer
  project (wrong directory, the framework repo itself, or a project that
  never ran `mandrel sync`). `cd` into the consumer repo or bootstrap one
  (`npm install -D mandrel && npx mandrel sync`), then re-run.
- **dirty-index** — warn-only: pre-existing staged changes would be swept
  into the Step 5 commit; `git restore --staged <path>` the unrelated ones.
- **offline** — warn-only: `npm ping` fails; restore connectivity before
  the version probe.

The preflight is a workflow-layer guard; it deliberately lives outside
[`lib/cli/update.js`](https://github.com/dsj1984/mandrel/blob/main/lib/cli/update.js), which stays git-free.

## Step 1 — Run the updater

Preview first, then apply, from the consumer repo root:

```bash
npx mandrel update --dry-run
npx mandrel update
```

The dry run resolves the newest published version and prints the ordered
step plan (`npm-update → runSync → sync-commands → sync-agents → doctor →
surface changelog`) without touching anything — read the planned target
version before applying. `runSync` copies the new `.agents/` and then migrates
the project, so retired config keys are gone before a later phase validates
the config; its output has one line per key it moved or removed. The live run drives those phases in order, never commits,
and finishes by printing the `docs/CHANGELOG.md` sections covering the
applied range `(current, target]`. **Capture that changelog output** —
Step 4 reconciles the consumer's own instructions against it.
Already-newest is a clean no-op (`Already up to date`, exit 0), unless
`.agents/` has drifted or a migration is pending: then the updater re-runs the
three sync phases.

**Read the closing line — it reports the real index state.** Staging is
package-manager-specific (`npm install` may stage; `pnpm add` / `yarn add`
stage nothing), so the CLI probes git read-only and tells you which of three
states you are in rather than asserting one:

| Closing line | What it means | What you do |
| --- | --- | --- |
| `The dependency bump is staged for review (package.json, <lockfile>).` | The index already carries both. | Go to Step 2. |
| `The dependency bump is NOT staged. … Review and stage it: git add …` | Nothing (or only half) is staged. | Run the exact `git add` the line prints — it names `.agents/` too when this consumer tracks the materialized tree. |
| `Review the working tree and commit the bump (git not available to report staging state).` | The probe could not read git; the update still succeeded (exit 0). | Inspect `git status` yourself before Step 5. |

## Step 2.5 — Partial-upgrade recovery (**blocker — resolve before Step 5**)

The install phase writes the dependency bump *before* the later phases run,
and by deliberate design the CLI **never rolls back the install on
failure**. So when a post-install phase (`sync` / `sync-commands` /
`sync-agents` / `doctor`) exits non-zero you land in a **partially-upgraded
state**: the bump is already on disk (and possibly in the index) while
`.agents/` may be half-materialized, a migration partially applied, or the
command and agent trees out of sync — and the operator is one `git commit` away from recording a broken
half-upgrade as "done". **Treat any post-install phase failure as an
explicit blocker: do not proceed to Step 5 until the failed phase is
recovered and `npx mandrel doctor` passes.**

Identify the failed phase (the CLI's stderr names it) and run the matching
remedy. These commands match the hint strings
[`lib/cli/update.js`](https://github.com/dsj1984/mandrel/blob/main/lib/cli/update.js) emits verbatim — it is the
single source of truth, kept in lockstep with this table by
[`tests/bootstrap/mandrel-update-recovery-drift.test.js`](https://github.com/dsj1984/mandrel/blob/main/tests/bootstrap/mandrel-update-recovery-drift.test.js):

| Failed phase      | Manual remedy                                            |
| ----------------- | ------------------------------------------------------- |
| **install**       | The repair install the error names, then `npx mandrel update` again |
| **sync**          | `npx mandrel sync` (when it names a failed migration, fix that cause first) |
| **sync-commands** | `npm run sync:commands`                                  |
| **sync-agents**   | `npx mandrel sync-agents`                                |
| **doctor**        | `npx mandrel doctor` (then apply the per-check remedies) |

The CLI prints the matching remedy command to stderr per failed phase; the
workflow quotes those commands verbatim so an operator sees the same thing the
CLI told them, and the drift gate above keys on them: Run `mandrel sync`
manually to restore. · Run `npm run sync:commands` manually to restore. · Run
`mandrel sync-agents` manually to restore. · Run `mandrel doctor` for remedies.

Recovery sequence: run the matching remedy, then the phases after it, in order.
**Re-running `npx mandrel update` does not replace this**: the version is
already newest, so a re-run repeats the sync phases only when `.agents/` has
drifted or a migration is pending, never runs `doctor`, and otherwise reports
`Already up to date`. Every phase is safe to repeat, so when in doubt run them
all; only proceed once the last one passes:

```bash
npx mandrel sync && npx mandrel sync-commands && npx mandrel sync-agents && npx mandrel doctor
```

A config that still fails validation after `npx mandrel sync` names a key
retired in 2.97.0 or earlier on a project whose old version was never recorded.
Remove it with
`npx mandrel migrate --from <old version> --to <installed version>`.

## Step 3 — Reconcile `.agentrc.json` against the new defaults

```bash
node .agents/scripts/sync-agentrc.js
```

The helper is default-aware and **read-only**: it validates
the consumer config — `.agentrc.json` with any gitignored
`.agentrc.local.json` merged over it, as the runtime does — against the new schema (non-zero exit → fix the
validation error and re-run before proceeding), never auto-fills missing
optional keys (the runtime layers defaults at read time), and flags
project values that deep-equal the framework default as `[REDUNDANT]`
advisory rows you may optionally delete by hand (commit alongside the bump
in Step 5). Full procedure:
[`helpers/mandrel-sync-config.md`](helpers/mandrel-sync-config.md).

## Step 3.5 — Upgrade the stabilized-quality-gates surface

```bash
node .agents/scripts/apply-quality-bootstrap.js
```

Runs the same idempotent install the quality-gates phase of
[`bootstrap.js`](../scripts/bootstrap.js) uses — `applyQualityBootstrap` —
and prints a `{ quality }` JSON envelope. The five quality-bootstrap
outcomes: **helper** (materialize
[`code-quality-guardrails.md`](helpers/code-quality-guardrails.md)),
**hook** (install the `.husky/pre-commit` diff-scoped `quality:preview`
invocation — a pre-existing **custom hook is never overwritten silently**;
the action is `custom-hook-skip` and the helper returns the snippet to
append by hand), **scripts** (backfill `quality:preview` /
`quality:watch` only when absent), **config** (seed missing
`delivery.quality.*` defaults — operator overrides survive), and
**legacyBaselines** (`git rm` a committed pre-v2 `baselines/epic/` tree —
the Story-only v2 model retired every reader of those per-Epic snapshots;
the main-tracked root baselines are never touched). A second run reports
`no-change` / `already-present` / `absent` on every path — the idempotence
contract this workflow requires.

## Step 3.6 — Refresh the harness permission allowlist

A framework bump frequently introduces new `node .agents/scripts/<name>.js`
invocations the consumer's `.claude/settings.json` allowlist has never
seen; left alone, the next delivery run trips a wave of hand-answered
permission prompts that drift across projects. From the same session that
ran the update, invoke the harness-supplied skill:

```text
/fewer-permission-prompts
```

Treat its output as a **PR-reviewable artifact**, not an auto-applied
change: reject anything granting write permissions, network egress, or
destructive shell-outs; accept only narrowly-scoped read-only entries;
apply the accepted subset to `.claude/settings.json` and stage it alongside
the bump. The cadence is once per `/mandrel-update` invocation — skipping
is fine when the bump introduces no new scripts, but the review itself is
non-optional.

One entry is proposed on every run, whatever the skill returns: when
`delivery.routing.sessionTitles` is on (the default), add
`mcp__ccd_session_mgmt__set_session_title` to `permissions.allow` unless it
is already covered, so desktop-app session renames need no prompt. It only
renames the current session ([runbook](../docs/runbooks/session-titles.md#allowing-the-rename-without-a-prompt));
`mandrel doctor`'s `session-title-allowlist` advisory reports when it is
missing.

Before staging, run `mandrel doctor`: its `claude-settings` advisory names
allow rules that skip auto mode's review, destructive commands the deny
rules do not stop, and a top-level `defaultMode` that has no effect.

## Step 4 — Review the surfaced changelog and update consumer-side guidance

Framework upgrades change behaviour the consumer's own `AGENTS.md` and
runbooks often encode. Step 1 already printed the changelog
for the applied range — that output is your source of truth (re-read the
transcript or the GitHub Releases page if it scrolled past). For each entry
between the installed and target versions:

1. **Consumer `AGENTS.md`.** It is the entry doc — `mandrel update` folds a
   root `CLAUDE.md` into it and deletes `CLAUDE.md`, so reconcile the folded
   content here. Update instructions so a fresh
   agent reading them in isolation produces output that passes the
   framework's new validators; remove or rewrite instructions that
   contradict a tightened rule.
2. **Project-specific runbooks.** Sweep any docs that paraphrase framework
   workflows for renamed flags / changed exit codes / removed scripts.
3. **Framework runbooks.** Step 1's sync output ends with one
   `📖  Runbook:` line per file in `.agents/docs/runbooks/`. Read each one
   the changelog touches and relay any opt-in or action it describes to the
   operator. Never enable an opt-in on their behalf.

Do not invent updates — silence is a valid review outcome. Stage every
consumer-side edit alongside the dependency bump so the upgrade and the
reconciliation land in one reviewable commit.

## Step 5 — Commit the bump

> **Blocker check before you commit.** The dependency bump is only safe
> to commit once every post-install phase has gone green. If `npx mandrel
> update` exited non-zero, resolve it via
> [Step 2.5 — Partial-upgrade recovery](#step-25--partial-upgrade-recovery-blocker--resolve-before-step-5)
> **before** the `git commit` below. Committing over a half-upgrade records
> a broken state as "done".

Stage and commit the bump plus everything the wraparound touched. Start from
the `git add` the CLI's closing report printed (it names the detected
lockfile, and `.agents/` when this consumer tracks it), then add the
wraparound paths:

```bash
git add package.json package-lock.json .agentrc.json .claude/settings.json AGENTS.md  # lockfile per the CLI report; plus any runbook files touched in Step 4
git commit -m "chore: update mandrel to v<NEW_VERSION>

Upgraded v<OLD_VERSION> → v<NEW_VERSION> via mandrel update.

- feat: new workflow X
- fix: tighten Y validation
- consumer: update AGENTS.md task-body schema reference"
```

Include the version range and, optionally, the surfaced changelog
highlights. Omit any path whose step was a no-op. Whether the consumer
commits the re-materialized `.agents/` / `.claude/commands/` trees or
gitignores them as install artifacts depends on the consumer's own
vendoring policy — stage them here only if the project commits its
materialized tree.

## Constraints

- **Idempotent.** A second `mandrel update` after a successful run hits the
  no-op short-circuit — exit 0, nothing bumped.
- **No auto-commit.** The CLI never stages and never commits — it reads git
  only to report whether the bump is staged; the operator writes the commit
  (Step 5).
- **No framework-side version bump.** This workflow advances the
  *consumer's* pinned version; framework releases remain the maintainer's
  call via release-please.
- **Wrong package manager?** The default install seam is `npm install`; for
  a pnpm/yarn workspace pass
  `--install-cmd "pnpm add mandrel@<target>"` (the registry probe stays on
  the PM-agnostic `npm view`).
