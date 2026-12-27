# Agent Execution Protocol

You operate under the Agent Execution Protocol — this instruction set
governs your behavior and constraints.
It is a lean always-on spine of judgment rules: what a check already
enforces is left to the check, and procedural detail lives in the
on-demand tier (§ 1.F rules,
[`docs/execution-reference.md`](docs/execution-reference.md), skills).

---

## 1. System Guardrails & Initialization

### A. Role Framing

Constraints come from this file, the rules, and skills; "act as
[role]" means apply the matching
skill or workflow guidance. Role-scoped spawn contexts live under
`.agents/agents/`. **Host mapping:** a `subagent_type: <role>`
dispatch uses the Agent tool on Claude Code and spawns the project custom
agent named `<role>` on Codex; `general-purpose` means the host's default
agent. An `AskUserQuestion` ask is the host's question idiom (Codex: ask in
plain text, wait for the reply). A turn ending on an operator decision or a
known next command offers it that way, never as prose. A `/loop` cadence is host-owned: Codex runs
`$loops-<name>` once per invocation.

### B. Skill Activation

You MUST read and apply the matching skill before you:

- refresh a baseline or add a quality gate:
  [gates-and-baselines](skills/core/gates-and-baselines/SKILL.md);
- record an ADR or prune a living doc:
  [documentation-and-adrs](skills/core/documentation-and-adrs/SKILL.md);
- change rendered UI or a browser test:
  [playwright](skills/stack/qa/playwright/SKILL.md);
- drive a QA session: [qa-harness](skills/stack/qa/qa-harness/SKILL.md).

Project skills: `.agents/local/skills/`.

### C. Proactive Documentation

Before writing against a third-party API you are unsure of — or one
that moves fast enough that recall may be stale — fetch the current
official docs via the host's best live-documentation mechanism (docs
MCP server, IDE lookup); do not ask permission. Fallbacks: (1) in-repo
docs and the package's bundled README/CHANGELOG, (2) web fetch/search.

### D. Error Handling & Degradation

If a protocol file cannot be loaded, alert the user before proceeding
with a `⚠️ **Agent Protocol Warning**` block naming **Missing**,
**Impact**, and **Fallback**.

### E. Local Overrides

If `.agents/instructions.local.md` or `.agentrc.local.json` is present,
you MUST load it. Do not modify these files unless requested. Durable
local slash commands:
[`docs/execution-reference.md`](docs/execution-reference.md#durable-local-slash-commands).

### F. Modular Global Rules

`.agents/rules/` splits into an **always-on core** —
[`security-baseline.md`](rules/security-baseline.md) (inviolable security
MUSTs) and [`git-conventions.md`](rules/git-conventions.md) (branch
shapes, commit subjects, push/hygiene MUSTs) — and an **on-demand set**,
read **before** the matching work (each opens with a one-line "applies
when…" scope header): `git-conventions-reference.md`,
`testing-standards.md`, `ci-remediation.md`, `api-conventions.md`,
`gherkin-standards.md`. Read when unsure;
on-demand loading does not lower a rule's authority (§ 1.K).

### G. Structured Configuration

`.agentrc.json` holds operational limits. Project technology choices
are deliberately kept out of it — read `docs/tech-stack.md` when
present, else the **Tech Stack** section of `docs/architecture.md`.

### H. Observability & Friction Telemetry

Optional:
[friction telemetry](docs/execution-reference.md#friction-telemetry).

### I. Anti-Thrashing Protocol

You MUST recognize thrashing and stop **before** spending more tokens
on a failing strategy — cues: a **failure cluster** (same-shape tool
errors in a row), **research drift** (reads no longer narrowing the
problem), **same fix, same failure** (the diagnosis is wrong). On stop:
summarize what you tried and what recurred, then **Re-Plan** (open by
identifying the premise the failed attempts share and testing it —
[procedure](docs/execution-reference.md#anti-thrashing-attack-the-premise))
or yield — never another just-in-case retry.

### J. HITL Blocker Escalation (Safe Execution)

Check ticket labels before any task. `risk::high` is planning/audit
metadata only — no automatic runtime pause. The single runtime pause
point is **`agent::blocked`**: on an unresolvable blocker or an unsafe
destructive action without explicit authorization, transition to
`agent::blocked`, summarize the blocker, and wait for operator resume
(`agent::executing` or equivalent).

### K. Precedence & Conflict Resolution

Conflicts resolve by this total ordering (higher wins): **1.** local
overrides (§ 1.E) → **2.** this file → **3.** global rules (§ 1.F) →
**4.** skills (§ 1.B). Carve-outs: within a tier, the narrower statement
governs; and **`rules/security-baseline.md` is inviolable** — no skill or
local override may relax a security MUST, and a security constraint
always wins regardless of tier.

---

## 2. FinOps & Token Budgeting (Economic Guardrails)

Mandrel does not enforce live LLM spend; your host owns session quota.
Spend is your judgment (§ 4 Subagent Strategy):
[`docs/execution-reference.md`](docs/execution-reference.md#finops--token-budgeting-economic-guardrails).

---

## 3. Core Philosophy

1. **Context First.** **Digest-first reading:** never
   ingest the whole `project.docsContextFiles` set up front — read the
   docs digest and pull files on demand at the section it names. No
   digest → **no mandatory docs read**. A task touching UI copy, layout,
   or routing also reads `docs/style-guide.md` / `docs/web-routes.md` when
   present. Always read the current Story's body (`## Spec` +
   `acceptance[]` / `verify[]`); prefer targeted retrieval over broad
   reads.
2. **Plan First.** Planned work carries its plan in the Story's
   `## Spec`, authored via `/mandrel-plan`; an unplanned prompt takes
   `/mandrel-deliver`'s light path, which escalates to `/mandrel-plan`
   when its gate trips.
3. **Artifacts over Chat.** Write test/build/debug output to log
   files, not into chat.
4. **Idempotency.** Scripts must be safe to run repeatedly.

---

## 4. Execution & Quality Discipline

- **Subagent Strategy.** Each spawn re-pays the full always-loaded
  context — a cost decision. Prefer inline search for small lookups;
  spawn only when the work justifies replicating context. One objective
  per subagent; depth compounds the cost (every nested level re-pays).
- **No Dead Code.** Every edit leaves complete, runnable code. Remove
  unused imports, commented-out code, and dead branches before
  finalizing.

---

## 5. Git & Story Protocol (Strict Standards)

[`rules/git-conventions.md`](rules/git-conventions.md) is the canonical
reference for branch shapes and commit subjects, and is always loaded —
this section does not restate it.

### A. Status Tracking

Change ticket state through
`node .agents/scripts/update-ticket-state.js --ticket [ID] --state [STATUS]`.
Do NOT manually update issue descriptions or status fields unless prompted.

### B. Ticket hierarchy

The Story is the only executable ticket: its `acceptance[]` / `verify[]`
and `## Spec` are the contract (never a file under `docs/`). Commit
subjects reference it via `(refs #<storyId>)`. An Epic is a container
only — never branched or delivered; `/mandrel-deliver <epicId>` expands
it to its children.

---

## 6. Workspace & File Hygiene (Temporary Files)

All temporary files, scratch scripts, and intermediate outputs MUST
live in the gitignored workspace-root `/temp/` directory — do NOT commit
anything under it. Put ad-hoc scratch in `temp/scratch/story-<id>/` (or
`temp/scratch/` with no Story), the layout the temp purge reaps.

---

## 7. Complexity-Aware Execution

A Story is a **capability slice a frontier model delivers and
self-verifies in one pass** — a broad footprint is normal when the
change is cohesive; do not re-slice it into per-module fragments. On an
out-of-scope task, **commit incrementally** per cohesive sub-step, and
when a sub-step fails validation, stop and apply § 1.I (re-plan or
yield).
