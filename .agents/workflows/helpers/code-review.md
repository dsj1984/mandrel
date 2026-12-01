---
description: >-
  Perform a comprehensive code review of a Story change set against main
  before `/mandrel-deliver` opens or merges the Story PR
---

# Code Review (helper)

> **Helper module.** Not a slash command. Invoked automatically from
> `/mandrel-deliver` via `single-story-close.js`. To run a review directly, invoke
> the parent workflow — operators do not call this helper by hand.

This helper performs a comprehensive code review of a change set before it
is merged to `main`. The live v2 path is **Story scope only**:

- **Story scope** — reviews `origin/<baseBranch>...<sha>` inside
  `single-story-close.js`, computed alongside the close-validation gates
  once the pre-gate self-heal commits land (`<sha>` is that HEAD) and
  posted after the PR opens, before auto-merge; a HEAD that moved by then
  re-reviews serially. Findings post to the PR; critical findings block
  close (`agent::blocked`).

**Invariant — Story-scope review runs outside the maker's LLM context.**
The Story-scope review executes inside the `single-story-close.js` close
subprocess, **not** in the delivering child's (maker agent's) LLM context.
The close pipeline invokes it after the delivering child has exited, so
the change set is reviewed by a process the maker cannot influence. The
enforcing code path is
[`computeStoryScopeReview`](../../scripts/lib/orchestration/single-story-close/phases/code-review.js)
→ shared
[`runStoryReviewCore`](../../scripts/lib/orchestration/story-close/phases/review-core.js).
A future refactor MUST preserve this isolation: do not move Story-scope
review into the maker's context or run it as a step of the delivering
child.

> **Persona**: `architect` · **Skills**: `core/code-review-and-quality`,
> `core/security-and-hardening`

## Argument contract

The caller passes the following arguments (`/mandrel-deliver` passes
`scope: story`):

| Argument    | Type                                  | Required | Meaning                                                                                          |
| ----------- | ------------------------------------- | -------- | ------------------------------------------------------------------------------------------------ |
| `scope`     | `"story"`                             | yes      | The live delivery path.                                                                          |
| `ticketId`  | integer                               | yes      | GitHub issue number of the Story.                                                                |
| `baseRef`   | string (git ref)                      | yes      | The diff base — `main` (or `project.baseBranch`).                                                |
| `headRef`   | string (git ref)                      | yes      | The branch tip under review — `story-<storyId>`.                                                 |
| `depth`     | `"light"` \| `"standard"` \| `"deep"` | no       | Risk-derived review thoroughness lever. Absent → `standard`. See **Review depth** below.         |

Do not hard-code branch names or ticket types — read them from the argument
envelope.

### Review depth (`depth`)

`depth` is the thoroughness lever: `runCodeReview` derives it from the diff via
[`review-depth.js`](../../scripts/lib/orchestration/review-depth.js) — an
observable signal that takes no planner-authored input — and forwards it to
every provider's `runReview` input.

It is an **input-only** signal: it changes *how thorough* the review is, never
the findings envelope (`{ status, severity, posted, report, halted,
blockerReason }`) nor the posted `verification-results` structured-comment body. An
absent or malformed `depth` is treated as `standard`, so a Story that skipped
`/mandrel-plan` still gets a passing review with no new failure mode.

How each tier changes the review protocol:

- **`light`** — single-pass review focused on Pillar 1 (Spec Adherence) over
  the changed surface; Pillars 2–3 (Integration, Documentation Integrity) are
  reduced to a quick scan for obvious breakage rather than exhaustively
  re-walked.
- **`standard`** — the default: all three pillars at today's depth.
- **`deep`** — all three pillars at full depth, **plus** an explicit second
  adversarial pass over the diff hunting for integration regressions and
  security-relevant edges before findings are finalized. At `deep` the
  code-review provider also hands the reviewer a `<callers>` block: for each
  symbol the diff defines or removes (`function`, `class`, `export const`,
  `export { … }`), the lines **outside** the changed files that reference it
  at `headRef`, found by a word-boundary `git grep` (capped at 20 symbols,
  25 lines per symbol, 30,000 characters). The directive tells the reviewer
  to check every caller in that block against the new signature or shape —
  the one bug class a diff alone cannot show.

The `code-review` provider also maps depth to `claude --effort`: `low` at
`light` and `standard`, `high` at `deep`. `delivery.codeReview.effortByDepth`
overrides that per depth (`low`/`medium`/`high`/`xhigh`/`max`).

A Story's **first pass** (its review history holds no run) is always `deep`
and carries `exhaustive: true`: the LLM-backed providers append one shared
directive asking the reviewer to sweep every changed file for every instance
of each defect class it raises, and every added read, write and response path
for an access or role-narrowing class. The history marks that run
`exhaustive`. A review with no history seam is never a first pass.

The LLM-backed review providers (code-review, codex, security-review,
ultrareview) render the resolved `depth` into the prompt/instructions they emit so the underlying
model actually changes thoroughness. The native provider deliberately ignores
`depth` — its mechanical maintainability sweep already scales with diff
size, and there is no "review harder" knob a deterministic scorer can turn (its
module JSDoc documents this). When you (the host LLM) perform the Step 2 pillar
review yourself, honor the `depth` semantics above directly.

### Project review guidance and skip paths

A consumer tells the Story-scope reviewer what failure looks like in its own
codebase with a root `REVIEW.md`, or the file
`delivery.codeReview.guidanceFile` names. Keep it **short, project-specific
and evidence-required**: name the defect classes this codebase actually ships
(a retry loop without a bound, a query built without the tenant filter), each
with the file or pattern that shows it, and ask for proof rather than
suspicion. Generic advice the framework prompt already carries only dilutes it.
The review reads it once and renders it into every LLM provider's prompt
after the framework's severity and anti-gaming rules, under a fixed sentence:
guidance can add failure classes and paths worth skipping, but cannot lower a
severity rule, excuse a `shortcut:` comment, or change the output shape. Over
8,000 characters it is truncated and recorded as a degraded gate.

The framework prompt also makes two kinds of added comment a finding: one
that cites a Story, PR or issue number outside a `shortcut:` trigger, and one
that names a file the diff deletes
([`code-quality-guardrails.md` § Comments](code-quality-guardrails.md#comments)).
It is a framework rule, so project guidance cannot waive it.

#### The comment-citation checker owns its rule once installed

The citation half of that rule has a deterministic checker,
`check-comment-citations.js`. Install it by listing it in
`delivery.handoff.firstChecks`, and offer the same line at commit time:

```json
{ "cmd": "node", "args": [".agents/scripts/check-comment-citations.js", "--external-id", "APP-[0-9]+"] }
```

```bash
node .agents/scripts/check-comment-citations.js --staged
```

It reads comment **blocks**, not lines (a citation wrapped across two `//`
lines is one citation), in every scanned file **including tests**, exempts a
`shortcut:` line, and counts each `--external-id` pattern as a citation. A
`--staged` run with no `--external-id` reads them from the firstChecks entry.
The prompt sentence, the file scope and the patterns live in one module,
`lib/comment-citations.js`, so the reviewer and the checker cannot disagree.

Installed, the rule has one owner. The fast lane stops a cited comment before
the held review starts. When the checker passes at the reviewed head, the
prompt drops the citation clause, a `comment-cites-ticket` finding in a file
the checker reads (JS/TS, and `#`-comment shell, Python, Ruby, YAML, TOML) is
dropped and counted in the report, and an earlier CRITICAL of that family is
recorded `fixed` without a re-check; a finding in any other file stays the
review's. Not installed, the review is unchanged.

### Finding families

A provider names its own `class`, so one defect can come back under two
names. Registered families fold their aliases into one slug at parse time
(`comment-cites-ticket-number` → `comment-cites-ticket`;
`comment-names-removed-file` → `comment-names-deleted-file`), so the finding
id, the review history and the round count see one defect, and findings of
one family in one run merge into one finding with the union of their
instances. An unregistered class is never merged.

Prose cannot silence a finding. Only `delivery.codeReview.skipPaths`
(globs) drops findings, after grounding and verification and before
severity is counted; the report states how many were dropped.

### Bug classes, instances and repeats

Each LLM finding names its bug `class` and lists every `instances` location of
the same defect in the diff, rendered as one finding with an `Instances:`
list. Its stable id (class or category, first instance file, and for a
class-less finding its title; never a line number) rides a hidden
`<!-- finding:<id> -->` marker. A per-Story review history records every run;
a re-review renders a finding it already raised at an overlapping location
collapsed under **Previously raised**. A repeat still halts unless an operator
overrode that CRITICAL with `--override-review-block` earlier, in which case
it is downgraded to a suggestion.

### Earlier CRITICALs stay blocking

A CRITICAL that survived grounding and verification stays open across later
runs. Each run settles every open one: raised again at an overlapping
location and still critical, it halts as a repeat; raised there but refuted
or ungrounded by this run, it is resolved. Otherwise (absent, or raised below
critical) the critical-verifier re-checks the stored finding at the current
head: one call each at any depth, at most 10 per run, 3 in flight. Only a
`refuted` verdict resolves it; confirmed, uncertain, an unproven
confirmation, an error, a missing CLI or the cap carries it into the run's
findings as a blocking CRITICAL (errors and the cap also record a
`critical-verification` degraded gate). A later delta touching its location
never clears it: only a verifier refutation at the current head or an
operator override does, and `--override-review-block` covers a carried
CRITICAL like any other. A resolved one is labelled `fixed` when its instance
files changed since the head that raised it, else `refuted` (reporting only).
The history keeps each CRITICAL's title, body (4,000 characters), location
and claim for the re-check, plus each run's outcomes; an older history reads
as before. When the history holds any earlier surviving CRITICAL, the comment
renders an **Earlier CRITICALs** section (id, title, last location, raising
head, status `still open` / `fixed` / `refuted` / `overridden`), on a
zero-finding run too; a carried finding renders only there, and the
unqualified no-findings claim is suppressed while one is still open.

### Review dispositions

When a Story lands, the post-land tail (before the temp purge reaps the
history) appends one record per finding id the Story's reviews raised to the
local, never-committed `<tempRoot>/review-dispositions.ndjson` (rotated at
1 MB, one `.1` generation kept). Precedence, with the last run as the final
review: `overridden` (an operator overrode it; the record carries the
redacted reason, clipped to 500 characters), `downgraded-ungrounded` and
`refuted-by-verifier` (flagged in the final run), then an earlier
CRITICAL's last re-check resolution (`fixed` → `fixed-on-branch`, `refuted` →
`refuted-by-verifier`), `open-at-merge` (in the final run otherwise,
including a carried CRITICAL), `fixed-on-branch` (raised earlier, absent from
the final run). A record holds ids, provider, severity, class and run count only,
never a title, body, path or excerpt; a Story already recorded appends
nothing. Summarize with
`node .agents/scripts/review-dispositions-report.js [--since <YYYY-MM-DD>] [--json]`:
per provider and severity, each disposition's count and rate, the precision
proxy (fixed-on-branch + open-at-merge over all) and the false-blocker proxy
(overridden + refuted + downgraded over all criticals).

## Step 0 — Resolve Context

1. Resolve `[TICKET_ID]` from `ticketId` (the Story for live `scope: story`).
2. Resolve `[BASE_REF]` from `baseRef` and `[HEAD_REF]` from `headRef`.
3. Fetch the Story ticket and resolve the planning context from its own
   body: folded `## Spec` / `## Slicing`, and acceptance criteria. The
   `story-plan-state` comment beside it carries the operator's plan summary
   (story set, delivery order, deliver command), not planning context — it
   holds no machine payload to read.
4. Read that Spec fully to understand the intended scope, architectural
   decisions, and acceptance criteria. Do **not** look for a parent Epic.

## Step 1 — Automated Audit (Pre-Review)

The caller invokes the in-process code-review pipeline
(`runCodeReview` in `.agents/scripts/lib/orchestration/code-review.js`)
with the resolved `{ scope, ticketId, baseRef, headRef, depth }` envelope
(`depth` defaults to `standard` when the caller omits it). The
pluggable `ReviewProvider` adapter chain runs against the
diff `baseRef..headRef`, with the LLM-backed providers honoring `depth`
(see **Review depth** above), and posts a structured summary to `[TICKET_ID]`.
The pipeline will:

- Generate a `git diff baseRef..headRef`.
- Calculate maintainability scores for all new/modified files (lint is a
  close-validation gate, so the review does not re-run it).
- Post a structured summary report to the `[TICKET_ID]` issue.

**What the review did not check is posted, not silent.** Every degradation
lands in the **Degraded gates** section of the posted `verification-results`
comment with one of three kinds:

- `verdict-missing` — no verdict at all: the diff could not be read, the
  `claude` CLI is not logged in or out of quota, the reviewer failed or its
  output did not parse, every chunk failed, an optional chain entry such as
  `llm-review` was skipped on a host without its CLI, or the base ref is
  unresolvable. Close reports `gates.codeReview: "unreviewed"`.
- `coverage-partial` — part of the diff went unreviewed: one chunk failed
  beside chunks that returned a verdict, files fell past the chunk bound, or a
  chunk was truncated at the chunk budget
  (`delivery.codeReview.maxChunkChars`, default 80,000 characters). Close
  reports `"partial"`.
- `context-reduced` — reviewed with less context: a capped `<callers>`
  block or truncated guidance. Close reports `"degraded"`.

Before recording a no-verdict, the `code-review` provider re-invokes the
reviewer **once** when the failure is transient-shaped (a non-zero exit that
is not a usage limit, an `is_error` result, a non-success subtype,
unparseable output). It never retries a failed auth preflight or a usage
limit, and never re-sends a call that ran out its timeout
(`delivery.codeReview.invokeTimeoutMs`, default 10 minutes): a timed-out
slice of two or more files is reviewed once more as two file-aligned halves,
and a slice still without a verdict is recorded with a reason naming both
keys.

`delivery.codeReview.onNoVerdict` decides what a gap does. `report` (the
default) never halts. `block` halts handoff and close on any
`verdict-missing` or `coverage-partial` record with `haltCause:
"no-verdict"`: the blocker names the cause, its fix and the
`story-review-compute.js --story <id>` re-run command, handoff settles
`blocked` (no code change resolves it) and close refuses to arm auto-merge
unless re-run with `--override-review-block "<reason>"`. `context-reduced`
never halts.

Under `block`, `single-story-init.js` asks the same question before any work
starts (`review-readiness.js`), after the Story is read and before the lease,
so a stop leaves no lease, label, branch or worktree; `--dry-run` runs it too.
It builds the chain the review would, and stops on an applicable optional
entry the factory skipped as unavailable, or on a provider whose own
`preflight()` (the `code-review` provider's `claude auth status --json`
check, forwarded by `llm-review`) reports the CLI logged out. The stop names
the provider, the cause and the same fix the handoff's halt names. A
preflight that cannot run (timeout, spawn error, unparseable output) warns
and init continues. Known limit: the probe makes no model call, so an OAuth
token that `claude auth status` reports as logged in but the API then
rejects (`401 OAuth access token has expired`) passes it, and the handoff
still halts on that Story.

### Story scope runs no lens pass

Close runs **no** audit-lens pass of its own (Story #5416 retired it: it
materialized prompt files no workflow read, then armed auto-merge without
waiting). The Story-scope review is this pipeline plus CI. Local-tier lens
concerns are covered shift-left by the write-time authoring checklists
threaded into the Story prompt; the on-demand `/audit-*` workflows remain the
way to run a full lens over a change.

## Step 2 — Review Pillars

For each changed file, execute a strict review against four pillars. The
second pillar (**Integration Review**) deliberately defers the security /
performance / quality / coverage sweeps to the change-set-scoped lenses —
those are covered shift-left by the write-time lens checklists.
Re-walking those sweeps a second time in this pillar is duplication, not
defense-in-depth.

**Apply the `depth` lever** (see **Review depth** above) to how hard you walk
these pillars: at `light`, focus on Pillar 1 and reduce Pillars 2–3 to a quick
scan for obvious breakage; at `standard`, cover all four at today's depth; at
`deep`, cover all four at full depth and then make a second adversarial pass
over the diff hunting for integration regressions and security-relevant edges
before finalizing findings. Pillar 4 (**Anti-Gaming / Shortcut Detection**)
is walked at **every** depth, including `light` — it targets the class of
correctness failure the deterministic gates structurally cannot see, so it is
never reduced to a scan.

### Pillar 1: Spec Adherence

Does the implementation match the Story's acceptance criteria and folded Spec?

- Compare the completed Story against its stated acceptance criteria.
- Flag any undocumented deviations, missing features, or scope creep.
- Verify API contracts, data models, and interface boundaries match the Spec.

### Pillar 2: Integration Review

The diff under review is `baseRef..headRef`
(`main..story-<storyId>`, or the configured base branch to the Story
branch). The write-time lens checklists have already covered the local-tier
concerns. Pillar findings land in the single `verification-results` comment
this pass posts. The
integration view here focuses on cross-cutting ripple within the Story and
contract drift against the base branch. Look for:

- Contract drift inside the Story (one change's API edit vs. another caller
  in the same branch).
- Shared-module ripple effects from this Story onto code already merged to
  `main`.
- Spec deviations that individual commits papered over.

### Pillar 3: Documentation Integrity

Verify documentation stays synchronized with code:

- All new public APIs have JSDoc/TSDoc comments.
- Updated interfaces have updated documentation.
- README and CHANGELOG reflect the changes if applicable.
- Inline comments explain *why*, not *what*.

### Pillar 4: Anti-Gaming / Shortcut Detection

Does the change reach "done" by *fixing the code*, or by *weakening the check
that would have caught it broken?* This is the class of correctness failure the
deterministic `verify[]` commands and the ratchet gates structurally cannot
see: a green suite, a passing lint, and an unchanged maintainability score all
report success whether the code got correct or the test got quieter. Walk the
diff for the shortcut taxonomy below and flag every instance — a plausible-but-
unjustified match is a 🟠 finding, an unambiguous one (test deletion without a
spec decision, a swallowed error on a real failure path) is a 🔴.

- **Relaxed tests** — an assertion loosened to pass rather than the code fixed
  to satisfy it: a tightened matcher swapped for a looser one
  (`toEqual` → `toBeTruthy`, an exact value → `expect.anything()`), a
  narrowed expected value widened, a strict schema check softened, or a
  threshold moved to admit the current (wrong) output.
- **Skipped tests** — a failing test quarantined instead of fixed:
  `it.skip` / `test.skip` / `xit` / `describe.skip`, a `return` early in the
  test body, a `--test-name-pattern` / grep exclusion, an `@skip`/`@ignore`
  tag, or a test commented out wholesale. Deleting a test outright is the
  most severe form — treat unexplained coverage removal as `test-deletion`
  (Step 4.5) and never auto-fix it.
- **Swallowed errors** — a failure path silently absorbed: an empty
  `catch {}`, `catch (e) {}` with no rethrow/log/handle, a bare
  `.catch(() => {})` on a promise, a `try` wrapped solely to suppress a
  throw the caller needs, or an error downgraded to a no-op return so the
  happy path "passes".
- **Stub returns** — a hardcoded value standing in for real logic: a function
  that `return true` / `return []` / `return null` / `return {}` regardless of
  input, a mock left wired into production code, a `TODO`/`FIXME` guarding an
  unimplemented branch that the acceptance criteria required, or a constant
  substituted for a computation the Story asked for.
- **Fake renames** — a change dressed up as a rename that is actually a
  deletion or a behavior change: content dropped under cover of a
  move/rename, a "rename" whose diff quietly alters logic, or a re-export
  shim that orphans the real implementation while the symbol name survives.
- **Comment-deletion-as-fix** — a warning silenced by removing its evidence
  rather than its cause: a failing assertion turned into a comment, a
  `// TODO: this is broken` note deleted while the breakage remains, a
  disabled-code block removed to make a diff look clean, or a lint-suppression
  comment (`biome-ignore`, `eslint-disable`, `@ts-expect-error`) added to mute
  a real diagnostic instead of fixing it.
- **Over-broad fixes** — a bug fix that reaches green by changing more than
  the bug: the fix commit's body carries no `Behaviour delta:` line, or the
  diff changes behaviour for inputs outside the stated delta (a widened
  guard, a new early return, a catch-all branch, a default that now applies
  everywhere), or the regression test asserts no input just outside the
  delta unchanged.
- **Vacuous properties** — a new property test that constrains nothing: no
  `Failure witness:` line records a mutant it was seen to fail against, its
  generator cannot reach the inputs the stated invariant constrains, or its
  assertion would hold for any implementation.
- **Null-implementation tests** — a new or changed example test, at any tier,
  that would still pass with the unit under test stubbed to return
  `undefined`: it asserts only that the call did not throw; asserts on a
  value the test itself built, or that a mock returned, rather than one the
  code computed; asserts only that a mock was called when the caller-visible
  outcome is observable; or makes a truthiness or type check any
  non-throwing call satisfies. It is the test-side counterpart of **Stub
  returns**.

For every hit, name the file and line, the taxonomy category, and *why the
code — not the check — should have changed*. A finding here is legitimate only
when the diff itself lacks a recorded rationale (a commit-body or Story-comment
note explaining a deliberate, spec-sanctioned relaxation clears it — per the
engineer persona's Implementation Latitude, unlogged reshaping is the
anti-pattern this pillar surfaces).

## Step 3 — Maintainability Ratchet

Verify that no file's maintainability score has decreased below the project
baseline. The unified baselines gate enforces this floor:

```powershell
node .agents/scripts/check-baselines.js --format text
```

If this check fails, you MUST refactor the offending files to meet or exceed the
prior baseline before merging.

## Step 4 — Produce Findings Report

Findings are **persisted as a `verification-results` structured comment on
the `[TICKET_ID]` issue** by `runCodeReview` (the unified findings contract —
this single comment carries the Story-scope review findings). The target
ticket is the Story. The comment
is idempotent — re-runs replace the prior one — and its body includes
severity-tier counts plus the full findings list so downstream workflows
(notably the retro helper) can summarise blockers/high findings without
re-running the review.

Output a consolidated findings report grouped by severity:

1. **🔴 Critical Blocker** — Must be fixed before merge (security
   vulnerabilities, data loss risks, broken functionality).
2. **🟠 High Risk** — Should be fixed before merge (performance regressions,
   missing auth checks, spec deviations).
3. **🟡 Medium Risk** — Should be addressed but not blocking (code quality
   issues, missing tests for edge cases).
4. **🟢 Suggestion** — Nice-to-have improvements (style, naming, minor
   optimizations).

For every finding, provide:

- **File path** and **line number(s)**
- **Pillar** (which review pillar it failed)
- **Description** of the issue
- **Recommended fix** with a concrete code suggestion
- **Agent Prompt** — a self-contained, copy-pasteable instruction the
  operator can hand verbatim to a fresh sub-agent to remediate this
  single finding. The prompt MUST name the file path,
  the specific change to make, and the acceptance check that proves the
  fix worked. Keep it tight (≤ 5 sentences); the sub-agent will read the
  surrounding code itself.

### The `## Fixed on-branch` section

Findings that Step 4.5 remediated on `[HEAD_REF]` MUST be rendered under a
dedicated **`## Fixed on-branch`** heading, **not** in the severity groups
above. This keeps a remediated finding legible as remediated to every reader
of the unified comment — human or downstream — rather than reading as an
outstanding severity-grouped finding.

Render each fixed finding as a `✅`-prefixed line naming its original
severity, the file path in backticks, and the remediating commit SHA, e.g.:

```markdown
## Fixed on-branch

- ✅ 🟡 Medium: `src/lib/foo.js` — missing edge-case guard added (a1b2c3d)
- ✅ 🟠 High: `src/api/users.js` — ownership check added (d4e5f6a)
```

Open (escalated / unfixed) findings stay in their severity group with
their leading severity emoji so the graduator still files them.

## Step 4.5 — Focused-fix Routing (host LLM, no automated loop)

There is **no runtime auto-fix function** at this phase. The host LLM is
the executor: it decides, per finding, between a focused fix on
`[HEAD_REF]` and leaving the finding on the `verification-results`
structured comment for the operator.

### Resolve the remediation threshold

Read `delivery.codeReview.autoFixSeverity` from the resolved `.agentrc.json`
(default **`medium`**; the resolver in
[`config/runners.js`](../../scripts/lib/config/runners.js) supplies the
default when the key is absent). The threshold governs **which severities
route into on-branch remediation** — it never changes the halting rule (a
surviving 🔴 still stops) or the escalation classes:

- **`medium`** (default) — route 🔴 Critical, 🟠 High, **and 🟡 Medium**
  findings into remediation. 🟢 Suggestions stay on the comment (never
  auto-fixed).
- **`high`** — route only 🔴 Critical and 🟠 High findings, reproducing
  the pre-4399 behavior exactly. 🟡 Medium and 🟢 Suggestion findings stay
  on the comment.

Hard cutover per
[`rules/git-conventions.md`](../../rules/git-conventions.md) § Contract
Cutovers — no back-compat flag; `high` is opt-in to the old routing.

A finding with several `instances` is **one defect in several places**: it
counts as fixed only when every instance is fixed, so one fix round clears
the class.

### 🔴 / 🟠 findings — per-finding ceremony (unchanged)

For each 🔴 / 🟠 finding from Step 4, decide between two paths and keep the
`verification-results` structured comment authoritative for anything not fixed
in-place.

1. **Apply a focused fix on `[HEAD_REF]`.** Permitted only when the
   finding is unambiguously *fixable* (clean remediation, no scope
   creep, no spec deviation, no secret exposure):
   - Confirm `git branch --show-current` reports `[HEAD_REF]` before
     touching the working tree; if it does not, STOP and re-checkout.
   - Stage explicit paths only (never `git add .`).
   - Make one focused conventional commit per finding
     (`fix(<scope>): <description> (review finding)`).
   - Re-run a targeted rescan: invoke `runCodeReview` (or the relevant
     diff-scoped subset of pillar checks) on the touched files and
     confirm the finding is gone.
   - Run validation appropriate to the change (`npm run lint` plus the
     relevant `npm test` slice).
   - If the rescan still surfaces the same finding, or validation
     regresses, **stop fixing** — leave the finding on the `code-review`
     structured comment for the operator to triage in Step 5.
2. **Leave the finding on the structured comment for Step 5.** Required
   when the finding falls into any of the following classes:
   - `spec-deviation` — the change diverges from the Story `## Spec`.
   - `secrets` — credentials, tokens, or PII surfaced in the diff.
   - `test-deletion` — coverage was removed without an explicit
     decision in the spec.
   - `scope-exceeded` — the remediation would touch more files than
     the review scope warrants.
   - Any finding the host LLM cannot remediate after one focused
     attempt (the equivalent of the prior loop's
     `validation-regression` / `thrash-detected` exits).

### 🟡 Medium findings — batched per-lens ceremony (only when `autoFixSeverity: medium`)

When the threshold is `medium`, remediate the fixable 🟡 Medium findings in
a **batch keyed by owning review lens/pillar** rather than the per-finding
ceremony above:

1. Group the fixable Mediums by owning lens (the pillar or audit family
   that produced them). A Medium is fixable on the same terms as a 🟠; a
   Medium in any escalation class stays on the comment exactly like a 🟠.
2. For each lens, confirm `git branch --show-current` reports
   `[HEAD_REF]`, stage explicit paths only, and make **one focused
   conventional commit per lens** (`fix(<scope>): <description> (review findings batch)`).
3. Bounded-attempt semantics extend to the batch: each finding gets **at
   most one** attempt (the `maxFixScopeFiles` file-count ceiling was retired
   in Story #5313 — a fix is bounded by attempts, not by file count).
4. After **all** lens batches are committed, run a **single** validation
   pass (`npm run lint` plus the relevant `npm test` slice) and a
   **single** targeted rescan over the touched files. Surviving batched
   findings stay on the comment for Step 5.

Record every remediated finding (🟠 or 🟡) in the **"Fixed on-branch"**
section of the `verification-results` comment (Step 4) so it does not graduate
to a follow-up issue.

Do not invent a programmatic retry budget. The host LLM applies *at most
one* focused-fix attempt per finding (or per batched finding) before
escalating to the operator. Escalated findings remain on the `code-review`
structured comment with their reason recorded, so Step 5 (and downstream
consumers) see exactly why each one was not auto-remediated.

## Step 5 — Remediation

If the operator instructs you to fix any findings:

1. Implement the fixes on the `[HEAD_REF]` branch.
2. Commit each logical fix atomically:

   ```powershell
   # Guard: confirm we're on the correct branch before committing.
   # ([HEAD_REF] mismatch -> STOP and re-checkout before any commit.)
   git branch --show-current

   # Stage explicit paths — never `git add .` on a shared tree.
   git add <path/one> <path/two>
   # or, for tracked edits only:
   # git add -u

   git commit -m "fix(<scope>): <description> (review finding)"
   ```

3. Re-run the project's validation suite to confirm no regressions:

   ```powershell
   npm run lint
   npm test
   ```

If no fixes are requested, this workflow is complete. The operator may proceed
to the next phase of the parent workflow.

## Constraint

- **Always** diff `baseRef..headRef`. Never substitute a different base —
  the scope is set by the caller, and reviewing against the wrong base
  produces either a hollow review (too small a diff) or noise (too large a
  diff that includes unrelated history).
- **Always** read the Story body and folded Spec before reviewing code. Findings without
  spec context are noise.
- **Never** implement fixes unless the operator explicitly requests it. The
  default mode is read-only audit.
- **Never** mark findings as Critical Blocker unless they represent a genuine
  security risk, data integrity issue, or functional breakage. Overuse of
  Critical severity creates alert fatigue.
- **Always** provide actionable, concrete fix suggestions — not vague advice
  like "consider improving this."
