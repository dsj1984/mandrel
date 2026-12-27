# CI Failure Triage & Remediation

This rule applies when a **required** check on a delivery's pull request is red
or repeatedly slow. The merge wait
(`single-story-confirm-merge.js --story <id> --wait`, the same wait close runs)
writes the failing check, run link and failure signature to
`temp/story-<id>-ci-digest.{json,md}`; this rule decides what to do next. A red
or unfinished advisory check never stops a merge: a check that must belongs in
the branch's required checks.

## The two options

**A red check is a defect until proven otherwise, and the fix is to remove the
defect, never to hide it.** A flaky or transient failure is a defect too: it
will fail a future run. There are two options and no others:

1. **Remove the root cause on the branch.** Reproduce the failure, then run the
   same check on an unmodified `main`; if it fails there too, it is
   pre-existing and takes Option 2. Fix at source, commit on `story-<storyId>`,
   push, and run the merge wait again. Per-check fixes are in
   [`deliver-story-reference.md` § Step 4](../workflows/helpers/deliver-story-reference.md#step-4--ci-watch--fix-recovery);
   refresh a baseline only when the diff demonstrably can't be covered.
2. **File the CI-gap intake issue** when the root cause is outside this
   delivery's scope. This command is the only sanctioned filing surface, never
   a hand-run `gh issue create`:

   ```bash
   node .agents/scripts/file-ci-gap.js --story <id> --verdict <verdict> \
     --owner <consumer|framework|platform> --evidence "<proof reading>" [--block]
   ```

   It files in the repository that owns the fault, updates the existing issue
   when the signature repeats, posts the `friction` comment and, with
   `--block`, flips the Story to `agent::blocked`. **`--owner` is your
   judgement from the evidence:** `consumer` is this repository's own code,
   `framework` a Mandrel defect, `platform` a shared base config, runner fleet
   or cross-repo toolchain that neither owns. An unconfigured bucket files
   locally and says so.

## Verdicts

Every red check reaches exactly one verdict. Name it in the `friction` comment.

| Verdict | Evidence | Routes to |
| --- | --- | --- |
| **defect-in-diff** | Reproduces on the branch and not on an unmodified `main` | Option 1: fix at source |
| **pre-existing** | Fails on an unmodified `main` too | Option 2: `--verdict pre-existing`; remediate here only if it blocks this delivery |
| **capacity** | Proven exhaustion of a runner resource (below) | Option 2: `--verdict capacity --block` (`meta::framework-gap` unless `--owner` routes it elsewhere), **and** escalate |
| **unreproducible-tier** | The sandbox cannot run the tier at all, proven by an attempted attach (below) | Option 2: `--verdict unreproducible-tier --block` (`meta::framework-gap` unless `--owner` routes it elsewhere), **and** escalate |
| **governance-label** | A governance check awaited an operator-approved label, and adding it started a fresh run on the same head, which passed | Recovery, not a gap: § Governance-label recovery; files nothing |

Why the set has `capacity` and `unreproducible-tier`:
[ADR 20260906-5160a](https://github.com/dsj1984/mandrel/blob/main/docs/decisions/20260906-5160a.md).

### The `capacity` verdict

The runner ran out of something: no runner provisioned, disk, memory, process,
PTY or file-descriptor limits, a wall-clock timeout with no progress, a
saturated pool.

**Capacity must be proven, not inferred.** Cite the log line naming the
exhausted limit (an OOM kill, `ENOSPC`, `EMFILE`, `forkpty: Device not
configured`, a provisioning error, a no-output timeout) and why the failure is
not specific to this diff. A green on re-run is never evidence: a flaky test
produces the same. Without that reading the verdict is **flaky, not capacity**,
and routes to Option 1.

A proven one is filed as `meta::framework-gap`, or `meta::platform-gap` when
`--owner platform` names a shared fleet, and ends at `agent::blocked` with the
operator, who owns the runner pool. Do not sit in a retry loop.

### The `unreproducible-tier` verdict

The sandbox cannot host the suite, most often a browser suite whose Playwright
`webServer` aborts before any test runs.

**Unreproducible must be proven, not inferred.** "The suite did not run for me"
is what every misconfiguration looks like. Cite both:

- **The attempted attach.** Work the attach-don't-boot steps in the
  [`playwright`](../skills/stack/qa/playwright/SKILL.md) skill and name the step
  that failed, and how. A tier that runs once attached was never unreproducible.
- **The observed signature.** The verbatim line the runner aborted on.

Absent both, the verdict is unavailable and the failure routes as it did before.
Never author a fix for a tier you could not run.

### Governance-label recovery

Some checks stay red until an authorized person approves a label, such as
`migration:destructive-ok`. Adding it starts a **fresh** run on the same head
SHA, which the merge wait would read as a forbidden rerun. Record it instead:

```bash
node .agents/scripts/file-ci-gap.js --story <id> --verdict governance-label --label <name>
```

It refuses, writing nothing, unless the label is still on the PR **and** was
added after the red. On proof it admits that one green and posts a `friction`
comment naming the label, who added it, when, and both runs. Then resume the
merge wait.

## Verifier

The check is resolved only when it is **green with no rerun of the failed job**
and the diff carries no `.skip` / `.only`, no quarantine and no deleted or
loosened assertion introduced to reach green. That holds under every verdict.
You may **not** re-run a failed job to "see if it goes green".

**A rerun is earned by the filing, never by the hope.** An environment fault has
no fix on the branch, so there is one exception: once `file-ci-gap.js` has recorded a
`capacity` or `unreproducible-tier` verdict for the **current head SHA**, you may
rerun the failed job **once** and resume the merge wait.
Reaching the verdict is not enough. `pre-existing` earns none: it is a real
defect on `main`. The allowance is spent when it is honoured, so a second red is
a real red that routes to **Option 1**.

**The merge wait enforces this.** On the first red it disarms native auto-merge
and records the head SHA. When the required checks are green again:

- **New head SHA:** fixed at source; it re-arms auto-merge and continues. This
  is why a fix must be a new commit.
- **Same SHA with a recorded allowance:** admitted once, then the same.
- **Same SHA without one:** it ends `blocked` with `ci-rerun-refused` and flips
  the Story to `agent::blocked`. File the CI gap, or record the governance-label
  recovery when that is what happened.

## Escalation

Flip the Story to `agent::blocked`, post a `friction` comment naming the failing
check, run link, failure signature, verdict and what you tried, and hand back to
the operator under **any** of:

- **Three strikes.** Three remediation iterations on the same failure class
  without convergence: the diagnosis is likely wrong
  ([`instructions.md` § 1.I](../instructions.md)).
- **Timebox.** More than **30 minutes** of active remediation on one failure
  with no green in sight.
- **Clearly environmental → escalate immediately.** A proven `capacity`
  failure, or one outside your control (a registry or network outage, a
  branch-protection or CI misconfiguration, an expired credential): run
  `file-ci-gap.js --block` on the first encounter.
- **Unrunnable tier → escalate immediately.** Work the attach steps once, reach
  `unreproducible-tier` with its two readings, and escalate. The timebox is a
  ceiling here, not a budget to spend.
