---
name: gates-and-baselines
description:
  Governs quality gates and the unified-baseline snapshots. Use when authoring
  a baseline refresh commit (coverage, CRAP, dead-exports), when accepting a duplication rise, when setting up or modifying CI quality gates, or when
  introducing a new gate that asserts on pre-existing state without turning the
  base branch red.
allowed_tools:
  - Read
  - Write
  - Bash
---

# Gates and Baselines

## Policy Capsule

- **No gate may be skipped.** Failing lint means fix lint; a failing test means fix the code, not `.skip` or delete the test. Feed CI failure output back verbatim and reproduce locally before re-pushing.
- **Introducing a gate that asserts on pre-existing state** (doc-drift, lint-vocabulary, dependency-cycle, missing-coverage) MUST land green at merge: either advisory-first (report-only until the backlog is burned down) or with the populated baseline committed in the same change that turns the gate on. Never wire a gate into `requiredChecks` that lands red on latent findings nobody authored.
- **Refresh a baseline only when the change is deliberate** — a rename/move, an operator-approved complexity bump, a signed-off perf delta, an intentional API-surface change. Never refresh to paper over an unintentional regression; fix the regression instead.
- **Pick the refresh that matches why you are refreshing** — the wrong scope silently no-ops. `npm run <kind>:update` is **diff-scoped**: it re-scores only files changed in `origin/main..HEAD` and preserves every other row verbatim; that is what you want after changing code. `npm run <kind>:reanchor` is the same script with `--full-scope` and re-scores every file in every target dir; that is what you want when the baseline is **stale** (a scorer-version bump, a coverage-shape change, accumulated drift), because a diff-scoped run would leave the stale rows exactly as they were.
- Kinds carrying both scopes: `coverage`, `crap`. Dead-exports has no scope axis — knip scores the whole graph, so `npm run dead-exports:update` (both passes) is the only sanctioned way to write `baselines/dead-exports.json` / `baselines/dead-exports-production.json`; never hand-edit them; the handoff itself drops the rows a branch burnt down. Run any refresh on the **Story branch**, never on `main`.
- Verify the refresh diff is scoped to the relevant `baselines/<kind>.json` (plus cosmetic `package-lock.json` churn only). If unrelated files appear, STOP — the refresh is contaminated. Stage baseline files **explicitly** (`git add baselines/<kind>.json`); never `git add -A` in a refresh commit.
- Commit-subject contract: `chore(baselines): baseline-refresh: <kind> for <reason> (refs #<storyId>)`. `check-baselines.js` keys on the **subject**: a commit in `<baseRef>..HEAD` whose subject contains `baseline-refresh:` acknowledges just the rows that commit itself rewrote in `baselines/<kind>.json`. The token follows the Conventional-Commits type, so commitlint passes. Close carries it through a squash merge by writing `Baseline-refresh: <kind>[, <kind>]` into the PR body, which the gate also reads from commit bodies; that needs the `PR_BODY` squash message — under `COMMIT_MESSAGES` or blank messages, put the tag in the PR title. The body is still **mandatory**: what changed and why the new floor is correct.
- **Duplication has no baseline to refresh.** `check-baselines.js --gate duplication` scans the branch and its merge base (jscpd 5, full history). To accept a rise on purpose, put a `Baseline-refresh: duplication` line in the **body** of a branch commit: it accepts the rises present at that commit, and a file that got worse after it still fails. A tagged subject accepts nothing for this kind; close copies the line into the PR body.
- Never pass `--no-verify`; the `commit-msg` hook (commitlint) MUST run and pass.
- After the refresh lands, re-run `node .agents/scripts/check-baselines.js` to confirm the gate passes against the new snapshot; if it still fails, a sibling kind drifted — refresh that kind too.
- Open [`reference.md`](reference.md) only when the task engages it: when to refresh and the step-by-step procedure live there. The per-kind commands are the `<kind>:update` / `<kind>:reanchor` scripts in `package.json`; the snapshots are the files under `baselines/`.
