<!--
  GENERATED FILE — do not edit by hand.
  Source of truth: `.agents/workflows/*.md` front-matter `description:`.
  Regenerate with: node .agents/scripts/generate-workflows-doc.js
  Drift is gated by `npm run docs:check`.
-->

# Workflow (Slash-Command) Reference Index

This is an **auto-generated reference index** of every slash command shipped
under `.agents/workflows/` (top-level only — `helpers/` are path-included
modules, not runnable commands). The canonical workflow narrative lives in
[`SDLC.md`](https://github.com/dsj1984/mandrel/blob/main/docs/SDLC.md) — read that first to understand how the commands
compose. This file is only for "which command does X?" lookups.

Every command file lives at `.agents/workflows/<name>.md` and is projected
into a flat `.claude/commands/` tree by `npm run sync:commands` (kept
current at install time and on every `mandrel sync`/`update`) so it shows
up as a bare `/<name>` slash command (e.g. `/mandrel-deliver`). The projection
writes only `.claude/commands/<name>.md` — there is no plugin manifest and no
marketplace listing. The commands load in every Claude Code environment.

**Codex.** The same sync also writes one Codex skill per command to
`.agents/skills/workflows/<name>/SKILL.md`, invoked as `$<name>` (e.g.
`$mandrel-plan`; loop units as `$loops-<name>`). Each skill points Codex at
the workflow file and passes the text after `$<name>` as its arguments.
A `$loops-<name>` unit runs once per invocation: Codex has no `/loop`
cadence, so re-invoke it (or schedule it) to iterate. At close, the default
review chain's `llm-review` entry reviews through the CLI of the host that
started the delivery: each Codex skill exports `MANDREL_HOST=codex`, so a
Codex delivery reviews through `codex exec` even when `claude` is also on
PATH. `mandrel doctor`'s `llm-review-provider` check names the CLI that
will serve the invoking host.
`npm run sync:agents` likewise writes the role agents a workflow dispatches
(`subagent_type: <role>`) as Codex custom agents
`.codex/agents/mandrel-<role>.toml`; Codex loads those only in a trusted
project. `mandrel doctor` checks both projections
(`codex-skills-in-sync`, `codex-agents-in-sync`) and that Codex reads the
Mandrel block of `AGENTS.md` (`codex-instructions`). To refresh only the
Codex half, run `node .agents/scripts/sync-codex-skills.js` or
`node .agents/scripts/sync-codex-agents.js`. Setup: the
[`.agents/README.md`](../README.md#running-mandrel-from-codex) Codex section.

Loop units are the one namespaced exception: files under
`.agents/workflows/loops/<name>.md` project to
`.claude/commands/loops/<name>.md` and are invoked as the namespaced
`/loops:<name>` command. On hosts that flatten subdirectory commands the
same unit surfaces under the flat fallback `/loops-<name>`. They are
listed separately in the **Loops namespace** section below.

This index is regenerated from each workflow’s front-matter `description:`
by `node .agents/scripts/generate-workflows-doc.js`; `npm run docs:check`
fails when it drifts from the on-disk workflow set. To change a command’s
description, edit the workflow file’s front-matter and regenerate.

## Commands (42)

| Command | Description |
| --- | --- |
| `/audit-accessibility` | Audit WCAG accessibility conformance (static-first) with an optional runtime verification pass, and produce a structured findings report |
| `/audit-adrs` | Audit the decisions log as a live contract — Accepted ADRs whose claims the tree has outgrown, broken supersede chains, structural gaps, and directional changes that landed with no decision recorded. A deliberately-global lens over whichever decisions-log layout the consumer ships. |
| `/audit-agent-text` | Audit agent-facing prose — entry docs, rules, skills, workflow helpers and agent-read docs — for claims that restate code, duplicate a check, or are never read; classify every claim against grep evidence and emit delete, convert, trim or relocate findings. |
| `/audit-architecture` | Audit architectural boundaries, module coupling, layering violations, and shipped-but-uncalled seams; emit a structured findings report keyed to the canonical severity scale. |
| `/audit-baselines` | Audit the committed baseline surface — dead instruments, stale baselines, cross-gate hotspot clusters, trend drift, and floor-tightening headroom — and emit findings whose remediation burns the measured debt down and tightens the ratchet behind it. |
| `/audit-clean-code` | Audit code smells, dead code, complexity hotspots, and maintainability-index outliers; emit a structured findings report. |
| `/audit-data-model` | Audit the persistence layer as a first-class artifact — model↔migration↔seed drift, constraint completeness, migration hygiene, type fidelity, access-pattern fit, and dead schema — with an opt-in read-only live-schema pass; gated by a persistence-layer applicability probe so DB-less repos skip cleanly. |
| `/audit-dependencies` | Audit `package.json` for unused, outdated, and major-version-stale dependencies; surface Node-engine drift and propose upgrade batches. |
| `/audit-devops` | Audit CI/CD workflows, container images, infrastructure-as-code, and deployment pipelines; surface failure modes and hardening gaps. |
| `/audit-documentation` | Audit the repository's main documentation for staleness, semantic drift, and completeness; emit a structured findings report. |
| `/audit-exceptions` | Audit every exception and escape valve — inline suppressions, tool-config exemptions, dependency overrides, patches and allowlists, CI gate exemptions, test skips and code allowlists — and flag the ones that are dead, expired, orphaned, unjustified, or papering over a real fix. |
| `/audit-lean` | Audit whether code should exist at all — reinvented helpers, stdlib and platform re-implementations, single-implementation abstractions, dependencies carried for a few lines, and semantic near-copies — every finding grounded in a grep before it is judged. |
| `/audit-mobile` | Audit mobile and tablet UX — layout and viewport correctness, touch ergonomics, responsive assets, and whether anything actually verifies them at a small viewport (static-first, with an optional runtime viewport pass) |
| `/audit-navigability` | Audit the whole route tree against the consumer's nav-registry SSOT — every route has a persona nav door and no nav href is dead. A deliberately-global lens exempt from the cross-epic-leak guard and routed onto route-adding change sets. |
| `/audit-performance` | Audit performance by measuring first — profile hot paths, I/O, memory, and payload against the repo's own numbers — and audit interleaving/partial-failure correctness (TOCTOU, unawaited promises, non-atomic writes) as a first-class dimension. |
| `/audit-policies` | Audit a project's published customer-facing policies (Terms, Privacy, Cookie, refund and cancellation, consent and waiver text) against what the code actually does, in both directions — promises the system does not keep and practices no policy discloses. Never edits policy text; every finding names a decision. |
| `/audit-privacy` | Audit logs, telemetry, and persistence paths for PII leakage and retention violations; surface secrets exposure and consent gaps. |
| `/audit-quality` | Audit test coverage gaps, flaky tests, missing assertions, and test-pyramid balance; recommend a remediation batch. |
| `/audit-red-team` | Audit the project as a goal-directed adversary — attack paths that chain two or more crossings, abuse of intended features, agent exposure to hostile repository or inbound content, hostile operations and operator hazards — graded under a reproduced-or-reasoned evidence bar. A deliberately-global lens that runs on any project. |
| `/audit-resilience` | Audit every external dependency, platform binding and cross-service seam: whether failure is bounded, whether the system degrades on purpose, what the user sees, and whether a human is told and how fast. A deliberately-global lens that builds a dependency inventory and follows each failure to a human. |
| `/audit-security` | Audit dependency CVEs, input-validation gaps, secrets handling, auth boundaries, and the trust-boundary attack classes the baseline is silent on (business logic, SSRF/traversal, deserialization, crypto misuse, feature abuse, LLM tool-binding); emit a structured findings report on the canonical severity scale. |
| `/audit-seo` | Audit SEO fundamentals and Generative Engine Optimization signals (meta, structured data, crawlability); only relevant for web targets. |
| `/audit-sre` | "Audit production-readiness for a release candidate: SLOs, observability, runbooks, error budgets, and rollback paths." |
| `/audit-state-machines` | Audit implicit state machines — co-varying flags, status sidecar fields, scattered transitions, state split across systems — and report only the impossible or unhandled combinations the code can reach, each with a traced write path and a sketch of the explicit form. |
| `/audit-to-stories` | Convert findings produced by the audit-\* workflows into actionable GitHub Stories. Reads temp/audits/audit-results/audit-\*-results.md, groups findings cross-audit, deduplicates against existing Issues by fingerprint, and either chains into /mandrel-plan --seed-file or opens standalone Stories. |
| `/audit-ux-ui` | Audit UX/UI consistency and design system adherence |
| `/clean-code-comments` | Audit every code comment in scope and leave only the ones that earn their place: agents classify each comment, a maker-blind skeptic re-checks the consequential verdicts, and scripts delete or trim behind text, trim-subset and token-equality checks. Excuses become issues grouped by root cause, architecture-significant decisions become ADRs, and the result lands as one comment-only PR per area. |
| `/clean-git` | Tidy the local checkout in four phases: fast-forward `main`, prune stale remote-tracking refs, sweep merged branches (squash-aware), and triage `git stash` entries — each step gated by operator confirmation. |
| `/clean-temp` | Clear the temp-tree backlog the land-time purge cannot attribute: sort every top-level entry under the project's tempRoot into framework, closed-issue, aged and kept buckets, preview by default, and delete only confirmed buckets. |
| `/clean-worktrees` | Reclaim disk from dead worktrees: list every worktree of this project as a removal candidate (closed Story, merged branch, orphaned directory, detached HEAD) or as kept with a reason, then remove candidates only on `--execute`. |
| `/git-deliver` | Single ad-hoc delivery command for working-tree changes. Detects the git setup and escalates to the right terminal step — commit only, commit + push, or commit + push + open a PR with native auto-merge — picking the default from observable state and letting flags pin any level explicitly. Replaces the retired git-commit-all, git-push, and git-pr-all trio. |
| `/mandrel-deliver` | Unified delivery entry point. Takes Story ids or a plain-language prompt, derives which path the work belongs on, and lands it via the single deliver-story engine — story-<id> → PR → main. |
| `/mandrel-leverage` | Evidence-cited leverage review — draft five to twelve bets on how the project could be ~10x more useful, reliable or valuable, refute most of them with two maker-blind skeptics each, write the survivors, downgrades and refutations to temp/leverage/<run-id>/bets.md, and hand each survivor to /mandrel-plan behind a HITL gate. |
| `/mandrel-orchestrate` | One session that keeps every in-flight delivery moving — sweep the open PRs into exactly one state each, act only within the authority the operator recorded, message each owner once, close out every landed Story, and print the hand-back summary on stop. Reactive only; the host loop paces the sweeps. |
| `/mandrel-plan` | Unified planning entry point. Interrogate → author → persist. Emits one Story by default; splits into N>1 only under the default-single split policy. |
| `/mandrel-update` | npm-era upgrade wraparound for a Mandrel consumer. Runs `npx mandrel update` (resolve newest published version → install → re-materialize `.agents/` → migrate → doctor → surface changelog) as the single mechanical step, then walks the operator through the judgment wraparound the CLI deliberately leaves unowned: reconcile `.agentrc.json`, install the stabilized quality-gate surface, refresh the harness permission allowlist, reconcile the consumer's `AGENTS.md` / runbooks against the surfaced changelog, and stage + commit the dependency bump the CLI's closing report describes. |
| `/memory-consolidate` | Attended consolidation pass over this project's agent memory pool — merge duplicates, verify claims against the current tree, prune with operator confirmation, rewrite the index, and stamp the pool with the date and entry count the /mandrel-plan advisory measures its next nudge against. |
| `/prototype` | Operator-invoked UI prototype pass. Discovers the consumer's design-system SSOT first, then — only after the operator confirms — writes exactly one self-contained HTML file under the gitignored workspace-root temp tree, so a layout can be reviewed before its UI acceptance criteria are authored. |
| `/qa-assist` | Human-led QA assist loop — set up, then ride a rolling multi-observation intake session. The operator reports observations in any order; the agent enriches each (repro + root-cause file:line + coverage verdict for bugs; analysis + options + recommendation for enhancements), asks clarifying questions only when ambiguous, and appends a redacted ledger item — recording, never planning — to a persistent, resumable session under temp/qa/. Only when the operator says they are done does it review the full ledger and hand off to /mandrel-plan. |
| `/qa-explore` | Agent-led exploratory-QA loop — the agent Plans a surface with an explicit static-vs-drive method choice, drives it (browser MCP or static), and captures ledger items read-only, then Triages — a bounded per-surface session, HITL-gated at every phase transition, routed through the shared dedup/coverage/classification/missing-test/redaction/session core under temp/qa/ |
| `/qa-run` | Drive Gherkin scenarios through a real browser as an agent-driven QA sweep |
| `/review-outside` | Run the outside-model review from a host session: ask the script's own questions through the host's question UI, preview what would leave the machine, stop for the operator's consent before anything is sent, then check each skeleton-only finding against the real code and re-render the report from a verdicts file. Read-only; filing the survivors is left to /audit-to-stories. |

## Loops namespace (0)

Loop units project to `.claude/commands/loops/<name>.md` and are invoked
as `/loops:<name>` (flat fallback `/loops-<name>` on hosts that flatten
subdirectory commands).

> No loop units are shipped yet.
