# Gates and Baselines — Reference (on-demand)

**Read this when** a refresh is actually in front of you and the Policy Capsule
in [`SKILL.md`](SKILL.md) does not settle it. The capsule is the contract; this
file is when to refresh and the procedure.

## Where the roster and commands live

- **Snapshots:** each file under `baselines/` is one gate kind's snapshot.
  Duplication has none: its check scans both sides, and a rise is accepted by
  the body line the capsule describes, not by this procedure.
- **Commands:** the `package.json` scripts named for the kind —
  `<kind>:update` (diff-scoped), `<kind>:reanchor` (full re-anchor) where the
  kind has both scopes, and its `:check` script.

A refresh is **not** a regression entry — it tells the ratchet that the new
baseline key is intentional, so the gate compares future runs against the
refreshed snapshot rather than the prior one.

**When to refresh:** a file rename/move detached a CRAP key; a method
rename inside a file produced a phantom new + phantom deleted key (escomplex
keys CRAP rows on `<file>::<methodName>`); an operator-approved complexity bump
or perf delta needs to be enshrined as the new floor; a dead-export gate
flagged a signed-off API-surface change. If the underlying change is an
**unintentional** regression, do not refresh — remediate first.

## Procedure

1. **Run the matching command for your reason** — `:update` after a code
   change, `:reanchor` for a stale baseline — on the Story branch (HEAD must
   already be the Story branch, not `main`).
2. **Verify the diff is scoped** to the relevant `baselines/<kind>.json` (and
   possibly cosmetic `package-lock.json` churn). Unrelated files → STOP, the
   refresh is contaminated. Judge contamination by **which files** changed, not
   how many rows moved inside the baseline: a `:reanchor` legitimately rewrites
   most of its own file, so say in the commit body that the breadth is a
   re-anchor and not a mass regression.
3. **Author the commit.** Stage the baseline file(s) explicitly and commit with
   the subject the capsule pins. The `baseline-refresh:` token must be in the
   subject of the commit that rewrites the row — a later commit carrying the
   token does not acknowledge rows an earlier untagged commit changed:

   ```bash
   git add baselines/<kind>.json
   git commit -m "$(cat <<'MSG'
   chore(baselines): baseline-refresh: <kind> for <reason> (refs #<storyId>)

   <body: what changed and why the new floor is correct.>
   MSG
   )"
   ```

   Do NOT pass `--no-verify`.
4. **Re-run the gate** — `node .agents/scripts/check-baselines.js`. If it still
   fails, a sibling kind drifted; repeat from step 1 for that kind.

**Squash merges.** A squashing merge queue keeps only the PR title as the
subject, so close writes a `Baseline-refresh: <kind>[, <kind>]` line into the
PR body naming the kinds your tagged commits changed, and keeps it in step on
a reused PR. The gate reads that line from commit bodies, so the squash
commit still acknowledges the refresh — provided the repository squashes with
GitHub's `PR_BODY` message. Under `COMMIT_MESSAGES` or blank messages the body
never reaches the squash commit: put `baseline-refresh:` in the PR title.

Why the marker is a subject token is recorded in
[ADR 20260906-5160b](https://github.com/dsj1984/mandrel/blob/main/docs/decisions/20260906-5160b.md).

## Red Flags

- CI failures ignored or silenced; tests disabled in CI to make the pipeline
  pass.
- A new required gate merged red on pre-existing findings, blocking every
  downstream PR.
- `baseline-refresh:` as the leading subject token instead of after a
  Conventional-Commits type — commitlint rejects it.
- An empty-body refresh — unreviewable, hides the operator decision.
- A refresh commit whose diff touches unrelated files (contaminated refresh).
- Refreshing to paper over an unintentional regression.

## Verification

- [ ] Any newly introduced gate is green at merge (advisory-first or
      baseline-in-same-change).
- [ ] A baseline refresh carries `baseline-refresh:` in the subject of the
      commit that rewrites the row, a non-empty body, staged explicitly, no
      `--no-verify`.
- [ ] `check-baselines.js` passes against the refreshed snapshot.
