# Execution Reference (on-demand)

Reference-only material extracted from
[`.agents/instructions.md`](../instructions.md) so the always-loaded system
prompt stays lean (Story #4332). Nothing here is a per-task MUST — it is
detail an agent consults **only when the relevant lever is in play** (tuning
log verbosity, reasoning about the token budget). The always-loaded protocol
links here from the sections that used to inline this content.

---

## Friction telemetry

Reference mechanics behind the optional friction-telemetry tool pointed at
from [`instructions.md` § 1.H](../instructions.md). Capture is a **tool, not a
mandate** — reach for `diagnose-friction.js` when a wrapped command's failure
shape is worth attributing; the detail below is consulted only when reasoning
about **where** a friction record lands and **how** it is validated.

- **Canonical record + schema validation**: `diagnose-friction.js` appends one
  `kind: friction` record, validated write-time against
  `signal-event.schema.json`, to the per-run/per-Story `signals.ndjson`
  stream on local disk (under `temp/run-<id>/`). The retro roll-up reads that
  stream back to aggregate
  friction into routed proposals; nothing is posted to the GitHub ticket at
  capture time.
- **Standalone context**: Outside a delivery run there is no `temp/run-<id>/`
  stream to anchor to, so the record lands on the **standalone signal stream**
  (`temp/standalone/stories/story-<sid>/signals.ndjson`) under the same
  canonical schema.
- **Never silently dropped**: The signal is never silently dropped — a
  best-effort write failure is logged, not swallowed into a promise of a
  side-file that no reader consumes.

---

## Story outcome record

With `delivery.feedbackLoop.outcomeRecord: true`, every close and
confirm-merge terminal upserts one `story-outcome` comment on the Story, so
attempts from any machine add to one record (a re-run confirm-merge on a
landed Story adds nothing). `story-outcomes-report.js [--since <YYYY-MM-DD>]
[--json]` rolls the records up by gate and mandrel version; details in
[`configuration.md`](configuration.md). Off by default.

---

## GitHub request usage

Every Mandrel command that calls GitHub appends one line at exit to
`<tempRoot>/gh-usage.ndjson` (rotated once to `.1` at 1 MiB). Recording is
always on, local and best-effort: a failed write changes neither the output
nor the exit code.

- **What a line holds:** script name, Story id when the command was given one,
  `local` or `cloud`, start time, duration, and one count per method and
  endpoint shape, split into `ok`, `notModified` (a free 304), `refused` (by a
  rate limit) and `error`. `limits` holds the last limit and remaining figures
  an answer carried.
- **What it never holds:** a title, body, token, login, owner, repository,
  branch, label, search text or URL. A shape keeps only fixed route words
  (`GET repos/{owner}/{repo}/issues/{number}`); every other segment is a
  placeholder and the query is dropped. Other `gh` commands record only the
  command and subcommand (`pr view`).
- **What is counted:** each `gh` process Mandrel starts, retries included, and
  each Projects v2 request sent without `gh`. Not counted: `git`, a request
  held back because its limit is known to be used up (it is never sent), and
  `gh` commands an agent types itself.
- **Figures are a floor.** One call counts as one, but a paginated call or a
  built-in `gh` command can send several requests; the report marks those rows
  `+`. A command killed by a signal writes no line.

`node .agents/scripts/gh-usage-report.js [--since <YYYY-MM-DD>] [--json]` adds
the lines up by command, endpoint, UTC hour the command started, and host,
largest first, with refused and not-modified requests in their own columns and
an estimate per Story. It leaves out calls no limit is charged for
(`gh api rate_limit`, `gh auth token`). Close also prints its own total on one
stderr line, because a cloud session's temp folder is lost.

---

## Anti-thrashing: attack the premise

Procedure behind the Re-Plan step of
[`instructions.md` § 1.I](../instructions.md). A failed fix that is retried
in a new variant usually still rests on the same wrong belief; this step
names that belief and removes it before anything else is tried.

1. **Trigger.** The *second* attempt resting on the same premise fails the
   same gate or check. The three-strike escalation budgets in
   [`ci-remediation.md`](../rules/ci-remediation.md) and
   [`deliver-story-reference.md`](../workflows/helpers/deliver-story-reference.md)
   are unchanged — they bound total iterations; this step defines what the
   Re-Plan inside them does.
2. **Identify the premise** — the belief both fixes assumed to be true.
3. **Enumerate what holds it** — each file, config, ref, process, or actor
   whose state the premise depends on — and verify each with a read or a
   command, never from recall. Name the one that actually owns the
   imbalance.
4. **Remove or falsify before the next fix.** Change the owner, or prove the
   premise false and adopt the replacement premise. No further fix attempt
   until this is done.
5. **Unverifiable premise = blocker.** If the premise cannot be checked,
   yield per [§ 1.J](../instructions.md) (`agent::blocked`) rather than
   guess.
6. **Stop summary** names the premise and its verdict: held, falsified, or
   unverifiable.

**Worked example.** Two baseline refreshes failed the same ratchet because
both assumed "the recorded baseline row is stale". Enumerating the
comparison's inputs showed the base ref was a stale local `main`; the
premise was false, and the fix belonged to the base ref, not the row.

---

## Durable local slash commands

Reference mechanics behind the local-override pointer in
[`instructions.md` § 1.E](../instructions.md). Any `.md` at
`.agents/local/workflows/<name>.md` is projected into
`.claude/commands/<name>.md` by `sync-claude-commands.js` as `/<name>`. The
`.agents/local/` subtree is exempt from `mandrel sync`'s prune pass, so these
commands survive `npm install`, `mandrel sync`, and `mandrel update`. A core
payload command of the same basename wins — the local copy is ignored with a
`shadowed` warning.

---

## Log-level control

The orchestrator logger (`lib/Logger.js`) emits progress/trace output based on
the `AGENT_LOG_LEVEL` environment variable:

- `silent` — only `fatal` emits; useful for script embedding where the caller
  owns presentation.
- `info` — default. Emits `info` / `warn` / `error` / `fatal`.
- `verbose` — adds `debug` trace output (`Logger.debug`) on top of the `info`
  set.

Unrecognized `AGENT_LOG_LEVEL` values fall back to `info`. There is no
`debug` level alias.

This is a diagnostic knob: set it when you need quieter script embedding
(`silent`) or a deeper trace (`verbose`). This table is the SSOT for the
levels; the optional friction-capture tool it sits beside is pointed at from
[`instructions.md` § 1.H](../instructions.md), and that tool's record-landing
and schema mechanics are in [§ Friction telemetry](#friction-telemetry) above.

---

## FinOps & token budgeting (economic guardrails)

Mandrel does **not** enforce live LLM spend from response metadata. It bounds
one thing, a **fixed framework constant** rather than an operator knob that
**fails closed**: the assembled `/mandrel-plan` context envelope. Plan-time
Story sizing is not bounded (retired by Story #5312). Your host runtime
(editor / CLI) owns session quota and hard stops. Consult this section when
reasoning about why `/mandrel-plan` refused an over-ceiling envelope, or when
choosing the session effort and model for a command.

> **There is no configurable context budget.** `planning.context.maxBytes` /
> `summaryMode` were removed outright in Story #4541, along with the
> `applyBudget` pass they fed: that pass lost its last caller in the v2
> cutover, and it was already bounding a field the envelope builders discarded
> before shipping the raw seed anyway. The schema now **rejects**
> `planning.context`, so a config carrying it fails loudly rather than silently
> capping nothing. The ceiling below is the replacement and the only live bound
> on planner-context size. Separately, the `ContextEnvelope` SDK this section
> used to credit with limiting hydrated prompt size had no production caller
> and was deleted in Story #5005; only its `estimateTokens` helper survived,
> now private to `lib/audit-suite/checklist-threading.js` (Story #5312 deleted
> `spec-spill.js` with the Spec token budget).

### Planner-context envelope (`/mandrel-plan`)

- **`PLAN_CONTEXT_ENVELOPE_BYTE_CEILING`** (`lib/orchestration/plan-context.js`):
  256 KB (≈64K tokens at the ≈4-chars/token estimate) on the serialized
  envelope `buildPlanContext` assembles, checked at the single choke point
  every mode returns through. A measured seed-mode envelope on this repo's
  thin `.feature` corpus is ~120 KB — `docsContext` (~63 KB) and
  `systemPrompts` (~54 KB) are the bulk of the fixed floor, every other field
  under 1 KB. That is **not** representative of every consumer: Story #4977
  measured `bddScenarios` at 118 KB on a consumer with a mature Gherkin
  corpus — larger than `docsContext` and `systemPrompts` combined, leaving
  ~5.5% headroom instead of ~2×. `bddScenarios` is now truncated to
  `BDD_SCENARIOS_BYTE_BUDGET` (`lib/bdd-scenario-budget.js`, ≤24 KB,
  reported via `truncated` / `totalScenarios` / `includedScenarios` rather
  than silently dropped) before it reaches the envelope, deliberately a fixed
  framework constant rather than an `.agentrc.json` knob — the same reasoning
  Story #4811 applied when it retired the codebase snapshot. The
  operator-supplied seed remains the one field with no cap and no elision
  path.
- **On refusal**, the error names the envelope's largest fields and the
  remedy that follows the single largest one (`OVERSIZE_FIELD_REMEDIES` in
  `plan-context.js`) — trim the seed, plan fewer `--tickets` source issues in
  one run, or trim `docsContextFiles`, depending on which field actually blew
  the budget. The seed itself is carried **verbatim** by design — it is the
  operator's request, and summarizing it silently would degrade planning
  quality precisely when the input is richest — so it alone has no elision
  path to fall back on. Raising the ceiling needs a measured justification.

### Session-mass capacity (plan-time sizing)

- **Retired (Story #5312).** `DEFAULT_MODEL_CAPACITY` and the plan-time
  Story sizing ceilings are gone: a Story is as large as the work needs, and
  nothing at plan time scores its authored mass.
- **Host runtime**: session billing, quota exhaustion, and operator overrides
  are enforced by your provider (e.g. Claude Code), not by Mandrel scripts.

### Session effort and model

Effort is the operator's dial, set once per session. Pick it deliberately up
front, because changing effort mid-session invalidates the prompt cache for
everything that follows.

- **Recommended session effort.** `medium` for `/mandrel-deliver`: Stories
  are well-scoped by construction, so delivery rarely needs more. `high` for
  `/mandrel-plan`: a Spec defect costs a redraft or a blocked Story
  downstream, which is dearer than the planning turn.
- **Recommended models.** Fable for the leading session, set explicitly
  rather than trusting the client default (recent Claude Code builds have been
  reported to default to a small model), and Opus for workers:
  `delivery.routing.agentModels: { "story-worker": "opus" }`. Without that
  override `story-worker` and `plan-critic` run on
  whatever the session runs on (`model: inherit`); `auditor` and
  `comment-classifier` pin `sonnet`.
- **Re-choose effort when the model changes.** An effort level does not mean
  the same amount of work on another model, so do not carry one over.
- **Role agents.** `story-worker` declares no effort and inherits the
  session's (Story #5426), resumed or not. The evaluator roles
  (`plan-critic`, `auditor`) pin `medium`;
  `comment-classifier`, a high-volume judging pass, pins `low`.
- **Where pins live.** Effort and model pins belong only on role agents under
  `.agents/agents/`, never in workflow or command frontmatter: a command that
  pinned its own effort would change effort mid-session and break the prompt
  cache.
