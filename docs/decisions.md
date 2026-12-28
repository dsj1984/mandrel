# Architecture Decision Records (ADR)

## How to read this log

- **This file is the index; each decision is its own file.** Every ADR, in force or retired, lives at `decisions/<identifier>.md` with its heading as the file's H1. Read the index, then open the one decision you need.
- **A new decision is a new file plus an index row.** Create `decisions/<identifier>.md` carrying `**Status:**`, `**Date:**` and `**Surface:**` block lines, then add its row to the In force table.
- **Supersede in place, never delete.** A retired decision keeps its file, number and date: change its `**Status:**` to `Superseded by <ref>` or `Reverted (<date>)` plus a one-line outcome, move its row to the Closed table, and collapse the file in place to its block lines and a `**Full text:**` pointer to the release tag that still carries the body.
- **Archive living docs only.** Accreted history of *living* docs moves under `docs/archive/` per the Pruning & Archiving section of [`documentation-and-adrs`](../.agents/skills/core/documentation-and-adrs/reference.md).
- **`**Surface:**` is checked for existence only.** `tests/docs/decisions-and-archive-contract.test.js` runs `existsSync` on it — necessary, never sufficient; entries whose mechanism died while the file lived carry `**Materially dead:**`.
- **Identifiers are unique, stable, and equal the file name.** Cite a decision by its `<date>-<ticket>` identifier; the contract test rejects a collision or a file whose name differs from its H1. Renumber, never reuse.
- **Every decision carries `**Status:**`, `**Date:**` and, while in force, `**Surface:**`** as block lines under its H1; a file missing `Status` or an identifier fails the contract test.
- **Body paths are historical citations, not maintained.** Trust the `**Surface:**` line and the status.
- **A `**Full text:**` pointer names the old single-file log.** `git show <tag>:docs/decisions.md` is where a collapsed body lived at that tag.
- **ADRs 001–003** (April 9–17, 2026) predate the Epic-#900 terminology rework and survive only in Git history; ADR [`004`](decisions/004.md) (Gherkin Standards) remains in force.

How the identifier and block-line rules were established is archived in
[`archive/decisions-preamble-2026-10.md`](archive/decisions-preamble-2026-10.md).

Four load-bearing entries are cited by most of the others:
[`20260726-v2-story-collapse`](decisions/20260726-v2-story-collapse.md)
(the current ticket and delivery model),
[`20260512-coupling-stance`](decisions/20260512-coupling-stance.md)
(a runtime-pluggable dispatcher; its workflow-surface clause is superseded by
[`20261013-5655`](decisions/20261013-5655.md), which makes Claude Code and Codex the hosts),
[`20260512-loop-adoption`](decisions/20260512-loop-adoption.md)
(no homegrown loop runner), and
[`20260624-loop-units-division-of-labor`](decisions/20260624-loop-units-division-of-labor.md)
(mandrel owns content, the host owns cadence). The absolute quality floors and
the floor-vs-ratchet policy are tooling commitments rather than ADRs and live in
[`quality-gates.md`](quality-gates.md).

## Index

<!-- ADR-INDEX:START -->

**In force (77).** Each governs the surface named beside it; a
`Rejected` row governs no surface and names its reopening trip-wire in the body.
A `Status` of `Accepted in part` means some clause of the entry has been
superseded — open it before citing it.

| Decision | Governs | Surface | Status |
| --- | --- | --- | --- |
| [`20261228-cloud-session-workers`](decisions/20261228-cloud-session-workers.md) | A cloud run hands each Story to a new cloud session that lands it; only that lifts the worktree clamp | `.agents/scripts/lib/wave-runner/tick-inputs.js` | Accepted |
| [`20261224-friction-stays-local`](decisions/20261224-friction-stays-local.md) | Friction records stay on disk for a reader to open; nothing files, rolls up or ledgers them | `.agents/scripts/lib/observability/signals-writer.js` | Accepted |
| [`20261224-coordination-channel-removed`](decisions/20261224-coordination-channel-removed.md) | Parallel Stories are kept apart by the dispatch guards, not by a channel of event comments | `.agents/scripts/lib/wave-runner/footprint.js` | Accepted |
| [`20261224-duplication-scored-from-git`](decisions/20261224-duplication-scored-from-git.md) | The duplication gate scans the branch and its merge base, and commits no rows | `.agents/scripts/lib/baselines/duplication-two-sided.js` | Accepted |
| [`20261224-maintainability-gate-retired`](decisions/20261224-maintainability-gate-retired.md) | The maintainability index gates nothing; cyclomatic, CRAP, duplication and coverage each measure one clear thing | `lib/migrations/steps/retire-maintainability-gate.js` | Accepted |
| [`20261221-6410`](decisions/20261221-6410.md) | The handoff runs the Story's checks and a fresh reviewer judges its acceptance criteria | `.agents/scripts/lib/orchestration/review-providers/acceptance-check.js` | Accepted |
| [`20261217-6394`](decisions/20261217-6394.md) | This repository's Claude Code settings deny GitHub's publishing tools, keep `--force-with-lease`, and start in auto mode | `.claude/settings.json` | Accepted |
| [`20261210-agentrc-leaf-key-ceiling`](decisions/20261210-agentrc-leaf-key-ceiling.md) | Each leaf-key ceiling raise names the source the new key could not be derived from; one line per key | `scripts/lib/agentrc-key-ceiling.js` | Accepted |
| [`20261209-6332`](decisions/20261209-6332.md) | llm-review runs through the delivery host's CLI, pinned per Story, with no fallback | `.agents/scripts/lib/orchestration/review-providers/llm-review-selection.js` | Accepted |
| [`20261208-6331`](decisions/20261208-6331.md) | Story checkouts are found by branch, adopted in place, and removed only when Mandrel owns them | `.agents/scripts/lib/worktree/resolve-checkout.js` | Accepted |
| [`20261206-ci-gates-only-protection`](decisions/20261206-ci-gates-only-protection.md) | Bootstrap applies CI-gates-only branch protection and squash-only merges | `.agents/scripts/lib/bootstrap/branch-protection.js` | Accepted |
| [`20261206-baseline-envelope-shape`](decisions/20261206-baseline-envelope-shape.md) | Committed baseline envelopes carry no run timestamp and no rollup | `.agents/scripts/lib/baselines/envelope.js` | Accepted |
| [`20261206-single-child-exec`](decisions/20261206-single-child-exec.md) | All child-process execution goes through one module | `.agents/scripts/lib/child-exec.js` | Accepted |
| [`20261206-single-glob-matcher`](decisions/20261206-single-glob-matcher.md) | Shipped scripts match globs through one POSIX-semantics matcher built on minimatch | `.agents/scripts/lib/util/glob-match.js` | Accepted |
| [`20261206-action-pinning`](decisions/20261206-action-pinning.md) | Third-party GitHub Actions are pinned to full commit SHAs; first-party `actions/*` stay on major tags | `scripts/check-action-pinning.js` | Accepted |
| [`20261206-payload-boundary`](decisions/20261206-payload-boundary.md) | Contributor-only tooling lives outside the `.agents/` payload; shipped code never imports unshipped code | `scripts/lib/payload-boundary.js` | Accepted |
| [`20261204-6263`](decisions/20261204-6263.md) | The held review has one rubric source, the reviewer prompt | `.agents/scripts/lib/orchestration/review-providers/code-review.js` | Accepted |
| [`20261111-6054`](decisions/20261111-6054.md) | Over REST, a merge-queue base is armed through the CCR route | `.agents/scripts/lib/orchestration/merge-queue.js` | Accepted |
| [`20261110-6040`](decisions/20261110-6040.md) | `/mandrel-orchestrate` is reactive, acts only on recorded authority, and splits scripts from the host | `.agents/scripts/lib/orchestrate/ledger.js` | Accepted |
| [`20261021-5844`](decisions/20261021-5844.md) | This repository's Claude Code settings grant Bash and Write broadly; the deny list is a guardrail | `.claude/settings.json` | Accepted in part |
| [`20261020-5793`](decisions/20261020-5793.md) | Close, merge and confirm over repo-scoped REST when GraphQL is blocked | `.agents/scripts/lib/gh-pr-rest.js` | Accepted |
| [`20261017-5767`](decisions/20261017-5767.md) | No hook-injected session context and no shipped codebase map | — | Rejected |
| [`20261017-5755a`](decisions/20261017-5755a.md) | CRAP joins an unresolved method on its own statement span | `.agents/scripts/lib/coverage-utils.js` | Accepted |
| [`20261017-5755b`](decisions/20261017-5755b.md) | Per-file duplication regressions compare duplicated lines, not the ratio | `.agents/scripts/lib/baselines/kinds/duplication.js` | Accepted |
| [`20261013-5655`](decisions/20261013-5655.md) | Claude Code and Codex are the supported workflow-surface hosts | `.agents/scripts/lib/codex/skills-projection.js` | Accepted |
| [`20261002-5548`](decisions/20261002-5548.md) | A coverage-capture stamp vouches only for the tree the suite ran on | `.agents/scripts/lib/coverage-capture.js` | Accepted |
| [`20260925-5436`](decisions/20260925-5436.md) | One auditor per lens by default; the dynamic-workflow audit path is retired | `.agents/workflows/helpers/audit-lens-core.md` | Accepted |
| [`20260918-5382`](decisions/20260918-5382.md) | The `.agentrc` surface carries only keys someone sets; tuning constants live at their read site | `scripts/lib/agentrc-key-ceiling.js` | Accepted |
| [`20260917-5357`](decisions/20260917-5357.md) | Concurrent dispatch requires per-Story worktrees; the cap clamps to 1 when isolation is off | `.agents/scripts/lib/config/runners.js` | Accepted |
| [`20260917-5355`](decisions/20260917-5355.md) | Probe GraphQL reachability at close init; defer the `gh pr` REST migration | `.agents/scripts/lib/gh-exec.js` | Accepted in part |
| [`20260917-5345`](decisions/20260917-5345.md) | The multi-Story run is a script beat plus spawns and closes | `.agents/scripts/deliver-run.js` | Accepted |
| [`20260917-5344`](decisions/20260917-5344.md) | The light gate reads evidence only; an escalation may continue in-session | `.agents/scripts/lib/orchestration/light-suitability.js` | Accepted |
| [`20260917-5342`](decisions/20260917-5342.md) | The authoring contract is the outcome; persist derives and warns | `.agents/scripts/lib/orchestration/plan-persist/run-plan-persist.js` | Accepted |
| [`20260917-5341`](decisions/20260917-5341.md) | One home per delivery rule; its opt-in filer has since been deleted | `.agents/workflows/helpers/deliver-reference.md` | Accepted in part |
| [`20260917-5340`](decisions/20260917-5340.md) | Resident-context measurements are reports; the always-loaded closure is the one gate | `.agents/scripts/check-context-budget.js` | Accepted |
| [`20260912-5313`](decisions/20260912-5313.md) | The delivery diet: deliver-time knobs bound by risk, not by count | `.agents/scripts/lib/orchestration/review-depth.js` | Accepted in part |
| [`20260912-5312`](decisions/20260912-5312.md) | The planning diet: no plan-time limit that never fires on real work | `.agents/scripts/lib/orchestration/plan-persist/run-plan-persist.js` | Accepted |
| [`20260911-5300`](decisions/20260911-5300.md) | Follow-up ownership is three buckets; unroutable is an outcome | `.agents/scripts/lib/github/framework-repo.js` | Accepted |
| [`20260906-5160a`](decisions/20260906-5160a.md) | Why the CI verdict set carries `capacity` and `unreproducible-tier` | `.agents/rules/ci-remediation.md` | Accepted |
| [`20260906-5160b`](decisions/20260906-5160b.md) | The `baseline-refresh:` subject token is the canonical refresh marker | `.agents/scripts/lib/orchestration/check-baselines/phases/refresh-ack.js` | Accepted |
| [`20260905-5139`](decisions/20260905-5139.md) | The container Epic — grouping only, parent→child linkage | `.agents/scripts/lib/orchestration/epic-container.js` | Accepted |
| [`20260902-5111`](decisions/20260902-5111.md) | Keep process isolation in the test runner | `.agents/scripts/lib/test-runner-contract.js` | Accepted |
| [`20260828-5077a`](decisions/20260828-5077a.md) | The dispatch record is the Story's GitHub surface | `.agents/scripts/lib/orchestration/ticketing.js` | Accepted |
| [`20260828-5077b`](decisions/20260828-5077b.md) | Wired detector set is `{rework, retry}`; `delivery.signals` is closed | `.agents/scripts/lib/config/limits.js` | Accepted |
| [`20260828-5077c`](decisions/20260828-5077c.md) | Perf-signal telemetry is local-only — no ticket summaries | `.agents/scripts/lib/signals/write.js` | Accepted |
| [`20260828-5077d`](decisions/20260828-5077d.md) | `.agents/README.md` is single-homed; no line ceiling | `.agents/README.md` | Accepted |
| [`20260828-5077e`](decisions/20260828-5077e.md) | `.agentrc.json` has a closed five-block top level | `.agents/schemas/agentrc.schema.json` | Accepted |
| [`20260828-5077f`](decisions/20260828-5077f.md) | Two ordering channels — declared edges + footprint guard | `.agents/scripts/lib/wave-runner/ready-set.js` | Accepted |
| [`20260923-5410`](decisions/20260923-5410.md) | AGENTS.md is the entry doc; CLAUDE.md folded in; Claude Code ≥ 2.1.277 | `.agents/scripts/lib/bootstrap/agents-md-fold.js` | Accepted |
| [`20260802-4938-schema-compilers`](decisions/20260802-4938-schema-compilers.md) | A schema is compiled by code, or declares in-file why not | `scripts/check-schema-references.js` | Accepted |
| [`20260726-v2-story-collapse`](decisions/20260726-v2-story-collapse.md) | Story-only ticket model; one /plan, one /deliver, one engine | `.agents/workflows/mandrel-deliver.md` | Accepted in part |
| [`20260624-loop-units-division-of-labor`](decisions/20260624-loop-units-division-of-labor.md) | mandrel owns content + oracle + contract; the host owns cadence +… | `.agents/scripts/sync-claude-commands.js` | Accepted |
| [`20260610-planning-determinism-dispositions`](decisions/20260610-planning-determinism-dispositions.md) | Per-layer dispositions for the deterministic planning proxies | `.agents/scripts/lib/orchestration/ticket-validator.js` | Accepted in part |
| [`20260607-3706`](decisions/20260607-3706.md) | `drain-pending-cleanup` demoted to a helper | `.agents/scripts/drain-pending-cleanup.js` | Accepted |
| [`20260604-flat-command-projection-revert`](decisions/20260604-flat-command-projection-revert.md) | Revert the plugin cutover — project workflows as flat `/<name>` c… | `.agents/scripts/sync-claude-commands.js` | Accepted |
| [`20260512-coupling-stance`](decisions/20260512-coupling-stance.md) | Two-surface coupling stance | `.agents/scripts/providers/github.js` | Accepted in part |
| [`20260507-1072a`](decisions/20260507-1072a.md) | Bounded fanout, tightened module boundaries, dead-module sweep | `.agents/scripts/lib/branch-name-guard.js` | Accepted |
| [`20260505-990a`](decisions/20260505-990a.md) | Audit remediation — `.agents` framework hardening + concept removal | `.agents/schemas/audit-rules.json` | Accepted in part |
| [`20260426-829a`](decisions/20260426-829a.md) | Strip-then-analyze for TypeScript scoring; keep typhonjs-escomplex | `.agents/scripts/lib/transpile.js` | Accepted |
| [`20260425-773a`](decisions/20260425-773a.md) | CRAP gate becomes hard-enforcing | `baselines/crap.json` | Accepted |
| [`20260425-773b`](decisions/20260425-773b.md) | Decompose two further large modules behind byte-identical facades | `.agents/scripts/lib/worktree/lifecycle-manager.js` | Accepted |
| [`20260424-702a`](decisions/20260424-702a.md) | Retire mandrel MCP | `scripts/post-structured-comment.js` | Accepted |
| [`20260424-668a`](decisions/20260424-668a.md) | Resolve `worktreeIsolation.enabled` from environment, not config | `.agents/scripts/lib/config/runtime.js` | Accepted |
| [`004`](decisions/004.md) | Gherkin Standards as Sole SSOT for BDD Tags & Forbidden Patterns | `.agents/rules/gherkin-standards.md` | Accepted |
| [`20260420-297`](decisions/20260420-297.md) | Decompose oversized orchestration modules via facade pattern | `.agents/scripts/lib/worktree-manager.js` | Accepted |
| [`20260421-321b`](decisions/20260421-321b.md) | Retire `risk::high` runtime gating | `.agents/instructions.md` | Accepted |
| [`20260422-380a`](decisions/20260422-380a.md) | Two-stage Windows worktree reap (fs.rm retry + deferred sweep) | `.agents/scripts/lib/worktree/lifecycle-manager.js` | Accepted |
| [`20260422-441a`](decisions/20260422-441a.md) | Force-reap worktrees whose Story branch is already merged | `.agents/scripts/boot-sweep.js` | Accepted in part |
| [`20260423-511b`](decisions/20260423-511b.md) | `transitionTicketState.fromState` lookup keeps its swallow, now w… | `.agents/scripts/providers/github/tickets.js` | Accepted |
| [`20260424-596c`](decisions/20260424-596c.md) | Kernel-version stamp on the CRAP baseline | `baselines/crap.json` | Accepted in part |
| [`20260424-638a`](decisions/20260424-638a.md) | `story-566` reap recovery is a self-inflicted dirty-tree bug | `.agents/scripts/lib/worktree/bootstrapper.js` | Accepted |
| [`20260426-817a`](decisions/20260426-817a.md) | Validation evidence is keyed by commit SHA, not by build ID | `.agents/scripts/evidence-gate.js` | Accepted |
| [`20260426-817d`](decisions/20260426-817d.md) | CLI entrypoints carry `node:coverage ignore file`; their `main()`… | `.agents/scripts/notify.js` | Accepted |
| [`20260502-960a`](decisions/20260502-960a.md) | Production code is not shaped by test internals — tests import he… | `.agents/scripts/lib/worktree/bootstrapper.js` | Accepted |
| [`20260507-1114b`](decisions/20260507-1114b.md) | Freshness gate on decompose — fail fast on stale path references | `.agents/scripts/lib/orchestration/ticket-validator.js` | Accepted |
| [`20260512-loop-adoption`](decisions/20260512-loop-adoption.md) | Adopt built-in `/loop`; no homegrown surface to reconcile | `.agents/scripts/lib/util/poll-loop.js` | Accepted |
| [`20260513-command-naming-discipline`](decisions/20260513-command-naming-discipline.md) | Domain-vocabulary command names; single Mandrel-prefixed discover… | `.agents/scripts/sync-claude-commands.js` | Accepted in part |

**Closed (43).** Body collapsed to a one-line outcome; full text
at the release tag named in the entry.

| Decision | Recorded | Status |
| --- | --- | --- |
| [`20261201-6229`](decisions/20261201-6229.md) | The ratchets CI runs raise the agentrc leaf-key ceiling to 178 (superseded) | Superseded |
| [`20261128-6183b`](decisions/20261128-6183b.md) | The coordination channel is advisory typed events on GitHub issue comments (superseded) | Superseded |
| [`20261128-6183a`](decisions/20261128-6183a.md) | The dispatch board lives inside the package as `mandrel ui`, a face over `mandrel dispatch` (reverted) | Reverted |
| [`20261123-6157`](decisions/20261123-6157.md) | The coordination channel raises the agentrc leaf-key ceiling to 177 (superseded) | Superseded |
| [`20261123-6156`](decisions/20261123-6156.md) | Review timeout and chunk size raise the agentrc leaf-key ceiling to 175 (superseded) | Superseded |
| [`20261119-6137`](decisions/20261119-6137.md) | Dispatch model overrides raise the agentrc leaf-key ceiling to 173 (superseded) | Superseded |
| [`20261118-6119`](decisions/20261118-6119.md) | Session titles raise the agentrc leaf-key ceiling to 172 (superseded) | Superseded |
| [`20261118-6108`](decisions/20261118-6108.md) | Named delivery environments raise the agentrc leaf-key ceiling to 171 (superseded) | Superseded |
| [`20261117-6099`](decisions/20261117-6099.md) | The handoff fast lane raises the agentrc leaf-key ceiling to 170 (superseded) | Superseded |
| [`20261112-6068`](decisions/20261112-6068.md) | Untested CLI wiring raises the agentrc leaf-key ceiling to 169 (superseded) | Superseded |
| [`20261111-6050`](decisions/20261111-6050.md) | Close's CI revalidation after a base merge raises the agentrc leaf-key ceiling to 168 (superseded) | Superseded |
| [`20261108-6031`](decisions/20261108-6031.md) | The CRAP preview scope raises the agentrc leaf-key ceiling to 160 (superseded) | Superseded |
| [`20261002-5544`](decisions/20261002-5544.md) | Claude Code mods are a beta, optional, read-only add-on (reverted) | Reverted |
| [`20260917-5343`](decisions/20260917-5343.md) | The delivering worker owns its acceptance verdict, and a recorded verdict buys one rerun | Superseded |
| [`20260519-adapter-layer-removed`](decisions/20260519-adapter-layer-removed.md) | Delete the `IExecutionAdapter` abstraction (superseded) | Superseded |
| [`20260514-drop-churn-idle`](decisions/20260514-drop-churn-idle.md) | Drop `churn` + `idle` from active perf-signal taxonomy (superseded) | Superseded |
| [`20260507-1030a`](decisions/20260507-1030a.md) | Performance-signal telemetry — events local, summaries on tickets (superseded) | Superseded |
| [`20260425-730a`](decisions/20260425-730a.md) | Consolidate `agentSettings` into a grouped, schema-validated cont… (superseded) | Superseded |
| [`20260806-lifecycle-bus-retired`](decisions/20260806-lifecycle-bus-retired.md) | Delete the lifecycle bus; the close path owns its side effects directly (superseded) | Superseded |
| [`20260610-lifecycle-bus-retained`](decisions/20260610-lifecycle-bus-retained.md) | Keep the lifecycle bus (superseded) | Superseded |
| [`20260611-two-tier-hierarchy`](decisions/20260611-two-tier-hierarchy.md) | Remove the Feature tier (Epic → Story) (superseded) | Superseded |
| [`20260603-plugin-namespace-cutover`](decisions/20260603-plugin-namespace-cutover.md) | Project workflows as a Claude Code plugin (`/mandrel:<name>`) (su… | Superseded |
| [`20260527-three-tier-hierarchy`](decisions/20260527-three-tier-hierarchy.md) | Collapse the Task level (Epic → Feature → Story) (superseded) | Superseded |
| [`20260512-destructive-replan-retired`](decisions/20260512-destructive-replan-retired.md) | Epic #1182 — retire `delete-epic.js`; re-plan = edit-spec + recon… | Superseded |
| [`20260510-sdl-collapse`](decisions/20260510-sdl-collapse.md) | 5.40.0 — collapse to `/epic-plan` + `/epic-deliver`, fold retro i… | Superseded |
| [`20260508-flatten`](decisions/20260508-flatten.md) | Retire `/wave-execute`; `/epic-execute` owns the wave loop direct… | Superseded |
| [`20260507-1114a`](decisions/20260507-1114a.md) | Wave-runner is a custom sub-agent type, not `general-purpose` (su… | Superseded |
| [`20260501-900a`](decisions/20260501-900a.md) | Epic-centric workflow rework — four-skill split, single-session f… | Superseded |
| [`20260427-868a`](decisions/20260427-868a.md) | Open-root dispatch-manifest schema; AJV fixture drift test as enf… | Superseded |
| [`20260421-321a`](decisions/20260421-321a.md) | Epic-level remote orchestration via GitHub label trigger (superse… | Superseded |
| [`20260422-380b`](decisions/20260422-380b.md) | `/sprint-retro` routes through provider.postComment, not notify.j… | Superseded |
| [`20260422-413a`](decisions/20260422-413a.md) | Pre-wave spawn smoke-test + post-wave commit assertion (superseded) | Superseded |
| [`20260422-413b`](decisions/20260422-413b.md) | `sprint-story-close` recovery via explicit --resume / --restart (… | Superseded |
| [`20260422-441b`](decisions/20260422-441b.md) | Canonical structured-comment writer is the MCP tool (superseded) | Superseded |
| [`20260423`](decisions/20260423.md) | Trust the ticket, not the pipe — idle-timeout ground truth (super… | Superseded |
| [`20260423-511a`](decisions/20260423-511a.md) | Features remain in the cascade; Epics and Planning do not (supers… | Superseded |
| [`20260423-511c`](decisions/20260423-511c.md) | Dispatch-manifest writes are atomic (tmp + rename) (superseded) | Superseded |
| [`20260424-553a`](decisions/20260424-553a.md) | Bounded-concurrency + TTL cache for epic-runner fanout (superseded) | Superseded |
| [`20260424-553b`](decisions/20260424-553b.md) | Per-phase timing as a first-class epic-runner surface (superseded) | Superseded |
| [`20260424-596a`](decisions/20260424-596a.md) | CRAP as a sibling gate, not a replacement for MI (superseded) | Superseded |
| [`20260424-596b`](decisions/20260424-596b.md) | Base-branch-enforced anti-gaming guardrail (reverted) | Reverted |
| [`20260426-817c`](decisions/20260426-817c.md) | Soft-failing gates surface degraded state explicitly, not silently (reverted) | Reverted |
| [`20260426-817b`](decisions/20260426-817b.md) | `sprint-story-close` is the canonical local Story validation gate… | Superseded |

<!-- ADR-INDEX:END -->
