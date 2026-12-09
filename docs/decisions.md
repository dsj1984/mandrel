# Architecture Decision Records (ADR)

## How to read this log

- **Supersede in place, never delete.** A retired entry keeps its number and date, gains `Superseded by <ref>` or `Reverted (<date>)` plus a one-line outcome, and its full text stays recoverable at the release tag it names.
- **Archive living docs only.** Accreted history of *living* docs moves under `docs/archive/` per the Pruning & Archiving section of [`documentation-and-adrs`](../.agents/skills/core/documentation-and-adrs/reference.md).
- **`**Surface:**` is checked for existence only.** `tests/docs/decisions-and-archive-contract.test.js` runs `existsSync` on it — necessary, never sufficient; entries whose mechanism died while the file lived carry `**Materially dead:**`.
- **Identifiers are unique and stable.** Cite an entry by its `<date>-<ticket>` identifier; the contract test rejects a collision. Renumber, never reuse.
- **Every entry carries `**Status:**`, `**Date:**` and, while in force, `**Surface:**`** as block lines under its heading; an entry missing `Status` or an identifier fails the contract test.
- **Body paths are historical citations, not maintained.** Trust the `**Surface:**` line and the status.

How the identifier and block-line rules were established is archived in
[`archive/decisions-preamble-2026-10.md`](archive/decisions-preamble-2026-10.md).

Four load-bearing entries are cited by most of the others:
[`20260726-v2-story-collapse`](#adr-20260726-v2-story-collapse-story-only-ticket-model-one-plan-one-deliver-one-engine)
(the current ticket and delivery model),
[`20260512-coupling-stance`](#adr-20260512-coupling-stance-two-surface-coupling-stance)
(a runtime-pluggable dispatcher; its workflow-surface clause is superseded by
[`20261013-5655`](#adr-20261013-5655-claude-code-and-codex-are-the-supported-workflow-surface-hosts), which makes Claude Code and Codex the hosts),
[`20260512-loop-adoption`](#adr-20260512-loop-adoption-adopt-built-in-loop-no-homegrown-surface-to-reconcile)
(no homegrown loop runner), and
[`20260624-loop-units-division-of-labor`](#adr-20260624-loop-units-division-of-labor-mandrel-owns-content--oracle--contract-the-host-owns-cadence--iteration)
(mandrel owns content, the host owns cadence). The absolute quality floors and
the floor-vs-ratchet policy are tooling commitments rather than ADRs and live in
[`quality-gates.md`](quality-gates.md).

## Index

<!-- ADR-INDEX:START -->

**In force (84).** Each governs the surface named beside it; a
`Rejected` row governs no surface and names its reopening trip-wire in the body.
A `Status` of `Accepted in part` means some clause of the entry has been
superseded — open it before citing it.

| Decision | Governs | Surface | Status |
| --- | --- | --- | --- |
| [`20261208-6331`](#adr-20261208-6331-story-worktrees-live-wherever-the-host-puts-them-and-mandrel-removes-only-its-own) | Story checkouts are found by branch, adopted in place, and removed only when Mandrel owns them | `.agents/scripts/lib/worktree/resolve-checkout.js` | Accepted |
| [`20261206-ci-gates-only-protection`](#adr-20261206-ci-gates-only-protection-bootstrapped-repositories-are-governed-by-ci-gates-only) | Bootstrap applies CI-gates-only branch protection and squash-only merges | `.agents/scripts/lib/bootstrap/branch-protection.js` | Accepted |
| [`20261206-baseline-envelope-shape`](#adr-20261206-baseline-envelope-shape-committed-baseline-envelopes-carry-no-run-timestamp-and-no-rollup) | Committed baseline envelopes carry no run timestamp and no rollup | `.agents/scripts/lib/baselines/envelope.js` | Accepted |
| [`20261206-single-child-exec`](#adr-20261206-single-child-exec-all-child-process-execution-goes-through-libchild-execjs) | All child-process execution goes through one module | `.agents/scripts/lib/child-exec.js` | Accepted |
| [`20261206-single-glob-matcher`](#adr-20261206-single-glob-matcher-shipped-scripts-match-globs-through-one-minimatch-based-posix-matcher) | Shipped scripts match globs through one POSIX-semantics matcher built on minimatch | `.agents/scripts/lib/util/glob-match.js` | Accepted |
| [`20261206-action-pinning`](#adr-20261206-action-pinning-third-party-github-actions-are-pinned-to-commit-shas-first-party-actions-stay-on-major-tags) | Third-party GitHub Actions are pinned to full commit SHAs; first-party `actions/*` stay on major tags | `scripts/check-action-pinning.js` | Accepted |
| [`20261206-payload-boundary`](#adr-20261206-payload-boundary-contributor-only-tooling-lives-outside-the-agents-payload-and-shipped-code-never-imports-unshipped-code) | Contributor-only tooling lives outside the `.agents/` payload; shipped code never imports unshipped code | `scripts/lib/payload-boundary.js` | Accepted |
| [`20261201-6229`](#adr-20261201-6229-the-ratchets-ci-runs-raise-the-agentrc-leaf-key-ceiling-to-178) | The ratchets CI runs raise the agentrc leaf-key ceiling to 178 | `.agents/scripts/lib/orchestration/story-handoff/preflight.js` | Accepted |
| [`20261128-6183b`](#adr-20261128-6183b-the-coordination-channel-is-advisory-typed-events-on-github-issue-comments) | The coordination channel is advisory typed events on issue comments | `.agents/scripts/lib/coordination/pertinence.js` | Accepted |
| [`20261128-6183a`](#adr-20261128-6183a-the-dispatch-board-lives-inside-the-package-as-mandrel-ui-a-face-over-mandrel-dispatch) | The dispatch board lives inside the package as `mandrel ui`, a face over `mandrel dispatch` | `lib/cli/ui/server.js` | Accepted |
| [`20261123-6157`](#adr-20261123-6157-the-coordination-channel-raises-the-agentrc-leaf-key-ceiling-to-177) | The coordination channel raises the agentrc leaf-key ceiling to 177 | `.agents/scripts/lib/coordination/channel.js` | Accepted |
| [`20261123-6156`](#adr-20261123-6156-review-timeout-and-chunk-size-raise-the-agentrc-leaf-key-ceiling-to-175) | Review timeout and chunk size raise the agentrc leaf-key ceiling to 175 | `.agents/scripts/lib/orchestration/review-providers/code-review.js` | Accepted |
| [`20261119-6137`](#adr-20261119-6137-dispatch-model-overrides-raise-the-agentrc-leaf-key-ceiling-to-173) | Dispatch model overrides raise the agentrc leaf-key ceiling to 173 | `.agents/scripts/lib/dispatch/launch-options.js` | Accepted |
| [`20261118-6119`](#adr-20261118-6119-session-titles-raise-the-agentrc-leaf-key-ceiling-to-172) | Session titles raise the agentrc leaf-key ceiling to 172 | `.agents/scripts/session-title.js` | Accepted |
| [`20261118-6108`](#adr-20261118-6108-named-delivery-environments-raise-the-agentrc-leaf-key-ceiling-to-171) | Named delivery environments raise the agentrc leaf-key ceiling to 171 | `.agents/scripts/lib/dispatch/environments.js` | Accepted |
| [`20261117-6099`](#adr-20261117-6099-the-handoff-fast-lane-raises-the-agentrc-leaf-key-ceiling-to-170) | The handoff fast lane raises the agentrc leaf-key ceiling to 170 | `.agents/scripts/lib/config/handoff.js` | Accepted |
| [`20261112-6068`](#adr-20261112-6068-untested-cli-wiring-raises-the-agentrc-leaf-key-ceiling-to-169) | Untested CLI wiring raises the agentrc leaf-key ceiling to 169 | `.agents/scripts/lib/baselines/kinds/_crap-new-method-gate.js` | Accepted |
| [`20261111-6054`](#adr-20261111-6054-over-rest-a-merge-queue-base-is-armed-through-the-ccr-route) | Over REST, a merge-queue base is armed through the CCR route | `.agents/scripts/lib/orchestration/merge-queue.js` | Accepted |
| [`20261111-6050`](#adr-20261111-6050-closes-ci-revalidation-after-a-base-merge-raises-the-agentrc-leaf-key-ceiling-to-168) | Close's CI revalidation after a base merge raises the agentrc leaf-key ceiling to 168 | `.agents/scripts/lib/close-validation/base-sync-revalidation.js` | Accepted |
| [`20261110-6040`](#adr-20261110-6040-mandrel-orchestrate-is-reactive-acts-only-on-recorded-authority-and-splits-scripts-from-the-host) | `/mandrel-orchestrate` is reactive, acts only on recorded authority, and splits scripts from the host | `.agents/scripts/lib/orchestrate/ledger.js` | Accepted |
| [`20261108-6031`](#adr-20261108-6031-the-crap-preview-scope-raises-the-agentrc-leaf-key-ceiling-to-160) | The CRAP preview scope raises the agentrc leaf-key ceiling to 160 | `.agents/scripts/lib/config/gates/crap.schema.js` | Accepted |
| [`20261021-5844`](#adr-20261021-5844-this-repositorys-claude-code-settings-grant-bash-and-write-broadly-the-deny-list-is-a-guardrail) | This repository's Claude Code settings grant Bash and Write broadly; the deny list is a guardrail | `.claude/settings.json` | Accepted |
| [`20261020-5793`](#adr-20261020-5793-close-merge-and-confirm-over-repo-scoped-rest-when-graphql-is-blocked) | Close, merge and confirm over repo-scoped REST when GraphQL is blocked | `.agents/scripts/lib/gh-pr-rest.js` | Accepted |
| [`20261017-5767`](#adr-20261017-5767-hook-injected-session-context-and-a-codebase-map--rejected) | No hook-injected session context and no shipped codebase map | — | Rejected |
| [`20261017-5755a`](#adr-20261017-5755a-crap-joins-an-unresolved-method-on-the-statements-of-its-own-line-span) | CRAP joins an unresolved method on its own statement span | `.agents/scripts/lib/coverage-utils.js` | Accepted |
| [`20261017-5755b`](#adr-20261017-5755b-per-file-duplication-regressions-compare-duplicated-lines-not-the-ratio) | Per-file duplication regressions compare duplicated lines, not the ratio | `.agents/scripts/lib/baselines/kinds/duplication.js` | Accepted |
| [`20261013-5655`](#adr-20261013-5655-claude-code-and-codex-are-the-supported-workflow-surface-hosts) | Claude Code and Codex are the supported workflow-surface hosts | `.agents/scripts/lib/codex/skills-projection.js` | Accepted |
| [`20261002-5548`](#adr-20261002-5548-a-coverage-capture-stamp-vouches-only-for-the-tree-the-suite-ran-on) | A coverage-capture stamp vouches only for the tree the suite ran on | `.agents/scripts/lib/coverage-capture.js` | Accepted |
| [`20261002-5544`](#adr-20261002-5544-claude-code-mods-are-a-beta-optional-read-only-add-on) | Claude Code mods are a beta, optional, read-only add-on | `.agents/docs/runbooks/mods.md` | Accepted |
| [`20260925-5436`](#adr-20260925-5436-one-auditor-per-lens-is-the-default-execution-path-the-dynamic-workflow-audit-path-is-retired) | One auditor per lens by default; the dynamic-workflow audit path is retired | `.agents/workflows/helpers/audit-lens-core.md` | Accepted |
| [`20260918-5382`](#adr-20260918-5382-the-agentrc-surface-carries-only-keys-someone-sets-tuning-constants-live-at-their-read-site) | The `.agentrc` surface carries only keys someone sets; tuning constants live at their read site | `scripts/lib/agentrc-key-ceiling.js` | Accepted |
| [`20260917-5357`](#adr-20260917-5357-concurrent-dispatch-requires-per-story-worktrees-the-cap-is-clamped-to-1-when-isolation-resolves-off) | Concurrent dispatch requires per-Story worktrees; the cap clamps to 1 when isolation is off | `.agents/scripts/lib/config/runners.js` | Accepted |
| [`20260917-5355`](#adr-20260917-5355-probe-graphql-reachability-at-close-init-defer-the-gh-pr-rest-migration) | Probe GraphQL reachability at close init; defer the `gh pr` REST migration | `.agents/scripts/lib/gh-exec.js` | Accepted in part |
| [`20260917-5345`](#adr-20260917-5345-the-multi-story-run-is-a-script-beat-plus-spawns-and-closes-the-run-ledger-is-the-dispatch-record) | The multi-Story run is a script beat plus spawns and closes | `.agents/scripts/deliver-run.js` | Accepted |
| [`20260917-5344`](#adr-20260917-5344-the-light-gate-reads-evidence-only-and-an-escalation-may-continue-in-session) | The light gate reads evidence only; an escalation may continue in-session | `.agents/scripts/lib/orchestration/light-suitability.js` | Accepted |
| [`20260917-5343`](#adr-20260917-5343-the-delivering-worker-owns-its-acceptance-verdict-and-a-recorded-verdict-buys-one-rerun) | The delivering worker owns its acceptance verdict; a recorded verdict buys one rerun | `.agents/scripts/lib/orchestration/ceremony-routing.js` | Accepted |
| [`20260917-5342`](#adr-20260917-5342-the-authoring-contract-is-the-outcome--persist-derives-what-it-can-and-warns-where-it-cannot) | The authoring contract is the outcome; persist derives and warns | `.agents/scripts/lib/orchestration/plan-persist/run-plan-persist.js` | Accepted |
| [`20260917-5341`](#adr-20260917-5341-one-home-per-delivery-rule-and-the-unattended-follow-up-filer-is-opt-in) | One home per delivery rule; the unattended follow-up filer is opt-in | `.agents/workflows/helpers/deliver-digest.md` | Accepted |
| [`20260917-5340`](#adr-20260917-5340-resident-context-measurements-are-reports-the-always-loaded-closure-is-the-one-gate) | Resident-context measurements are reports; the always-loaded closure is the one gate | `.agents/scripts/check-context-budget.js` | Accepted |
| [`20260912-5313`](#adr-20260912-5313-the-delivery-diet--deliver-time-knobs-bound-by-risk-not-by-count-and-scripts-read-ground-truth) | The delivery diet: deliver-time knobs bound by risk, not by count | `.agents/scripts/ceremony-derive.js` | Accepted in part |
| [`20260912-5312`](#adr-20260912-5312-the-planning-diet--a-story-is-as-large-and-as-loosely-prescribed-as-the-work-needs) | The planning diet: no plan-time limit that never fires on real work | `.agents/scripts/lib/orchestration/plan-persist/run-plan-persist.js` | Accepted |
| [`20260911-5300`](#adr-20260911-5300-follow-up-ownership-is-three-buckets-and-an-unroutable-bucket-is-an-outcome-not-a-fallback) | Follow-up ownership is three buckets; unroutable is an outcome | `.agents/scripts/lib/github/framework-repo.js` | Accepted |
| [`20260906-5160a`](#adr-20260906-5160a-why-the-ci-verdict-set-carries-capacity-and-unreproducible-tier) | Why the CI verdict set carries `capacity` and `unreproducible-tier` | `.agents/rules/ci-remediation.md` | Accepted |
| [`20260906-5160b`](#adr-20260906-5160b-the-baseline-refresh-subject-token-is-the-canonical-refresh-marker) | The `baseline-refresh:` subject token is the canonical refresh marker | `.agents/scripts/lib/orchestration/check-baselines/phases/refresh-ack.js` | Accepted |
| [`20260905-5139`](#adr-20260905-5139-the-container-epic-a-grouping-ticket-with-parentchild-linkage-only) | The container Epic — grouping only, parent→child linkage | `.agents/scripts/lib/orchestration/epic-container.js` | Accepted |
| [`20260902-5111`](#adr-20260902-5111-keep-process-isolation-in-the-test-runner) | Keep process isolation in the test runner | `.agents/scripts/lib/test-runner-contract.js` | Accepted |
| [`20260828-5077a`](#adr-20260828-5077a-the-dispatch-record-is-the-story-github-surface-not-a-manifest-artifact) | The dispatch record is the Story's GitHub surface | `.agents/scripts/lib/orchestration/ticketing.js` | Accepted |
| [`20260828-5077b`](#adr-20260828-5077b-the-wired-detector-set-is-rework--retry-and-unknown-deliverysignals-keys-are-rejected) | Wired detector set is `{rework, retry}`; `delivery.signals` is closed | `.agents/scripts/lib/config/limits.js` | Accepted |
| [`20260828-5077c`](#adr-20260828-5077c-performance-signal-telemetry-is-local-only--no-summary-comment-reaches-a-ticket) | Perf-signal telemetry is local-only — no ticket summaries | `.agents/scripts/lib/signals/write.js` | Accepted |
| [`20260828-5077d`](#adr-20260828-5077d-agentsreadmemd-is-the-bundles-single-homed-reference-not-a-150-line-pointer) | `.agents/README.md` is single-homed; no line ceiling | `.agents/README.md` | Accepted |
| [`20260828-5077e`](#adr-20260828-5077e-agentrcjson-has-a-closed-five-block-top-level-there-is-no-agentsettings-namespace) | `.agentrc.json` has a closed five-block top level | `.agents/schemas/agentrc.schema.json` | Accepted |
| [`20260828-5077f`](#adr-20260828-5077f-dependency-ordering-has-two-channels--declared-edges-and-the-delivery-time-footprint-guard) | Two ordering channels — declared edges + footprint guard | `.agents/scripts/stories-wave-tick.js` | Accepted |
| [`20260923-5410`](#adr-20260923-5410-agentsmd-is-the-consumer-entry-doc-claudemd-is-folded-in-and-deleted) | AGENTS.md is the entry doc; CLAUDE.md folded in; Claude Code ≥ 2.1.277 | `.agents/scripts/lib/bootstrap/agents-md-fold.js` | Accepted |
| [`20260806-lifecycle-bus-retired`](#adr-20260806-lifecycle-bus-retired-delete-the-lifecycle-bus-the-close-path-owns-its-side-effects-directly) | Delete the lifecycle bus; the close path owns its side effects directly | `.agents/scripts/lib/orchestration/lifecycle/emit-ledger-event.js` | Accepted |
| [`20260802-4938-schema-compilers`](#adr-20260802-4938-schema-compilers-a-schema-is-compiled-by-code-or-declares-in-file-why-not) | A schema is compiled by code, or declares in-file why not | `scripts/check-schema-references.js` | Accepted |
| [`20260726-v2-story-collapse`](#adr-20260726-v2-story-collapse-story-only-ticket-model-one-plan-one-deliver-one-engine) | Story-only ticket model; one /plan, one /deliver, one engine | `.agents/workflows/mandrel-deliver.md` | Accepted in part |
| [`20260624-loop-units-division-of-labor`](#adr-20260624-loop-units-division-of-labor-mandrel-owns-content--oracle--contract-the-host-owns-cadence--iteration) | mandrel owns content + oracle + contract; the host owns cadence +… | `.agents/scripts/sync-claude-commands.js` | Accepted |
| [`20260610-planning-determinism-dispositions`](#adr-20260610-planning-determinism-dispositions-per-layer-dispositions-for-the-deterministic-planning-proxies) | Per-layer dispositions for the deterministic planning proxies | `.agents/scripts/lib/orchestration/ticket-validator.js` | Accepted in part |
| [`20260607-3706`](#adr-20260607-3706-drain-pending-cleanup-demoted-to-a-helper) | `drain-pending-cleanup` demoted to a helper | `.agents/scripts/drain-pending-cleanup.js` | Accepted |
| [`20260604-flat-command-projection-revert`](#adr-20260604-flat-command-projection-revert-revert-the-plugin-cutover--project-workflows-as-flat-name-commands) | Revert the plugin cutover — project workflows as flat `/<name>` c… | `.agents/scripts/sync-claude-commands.js` | Accepted |
| [`20260512-coupling-stance`](#adr-20260512-coupling-stance-two-surface-coupling-stance) | Two-surface coupling stance | `.agents/scripts/providers/github.js` | Accepted in part |
| [`20260507-1072a`](#adr-20260507-1072a-bounded-fanout-tightened-module-boundaries-dead-module-sweep) | Bounded fanout, tightened module boundaries, dead-module sweep | `.agents/scripts/lib/branch-name-guard.js` | Accepted |
| [`20260505-990a`](#adr-20260505-990a-audit-remediation--agents-framework-hardening--concept-removal) | Audit remediation — `.agents` framework hardening + concept removal | `.agents/schemas/audit-rules.json` | Accepted in part |
| [`20260426-829a`](#adr-20260426-829a-strip-then-analyze-for-typescript-scoring-keep-typhonjs-escomplex) | Strip-then-analyze for TypeScript scoring; keep typhonjs-escomplex | `.agents/scripts/lib/transpile.js` | Accepted |
| [`20260425-773a`](#adr-20260425-773a-crap-gate-becomes-hard-enforcing) | CRAP gate becomes hard-enforcing | `baselines/crap.json` | Accepted |
| [`20260425-773b`](#adr-20260425-773b-decompose-two-further-large-modules-behind-byte-identical-facades) | Decompose two further large modules behind byte-identical facades | `.agents/scripts/lib/worktree/lifecycle-manager.js` | Accepted |
| [`20260424-702a`](#adr-20260424-702a-retire-mandrel-mcp) | Retire mandrel MCP | `scripts/post-structured-comment.js` | Accepted |
| [`20260424-668a`](#adr-20260424-668a-resolve-worktreeisolationenabled-from-environment-not-config) | Resolve `worktreeIsolation.enabled` from environment, not config | `.agents/scripts/lib/config/runtime.js` | Accepted |
| [`004`](#adr-004-gherkin-standards-as-sole-ssot-for-bdd-tags--forbidden-patterns) | Gherkin Standards as Sole SSOT for BDD Tags & Forbidden Patterns | `.agents/rules/gherkin-standards.md` | Accepted |
| [`20260420-297`](#adr-20260420-297-decompose-oversized-orchestration-modules-via-facade-pattern) | Decompose oversized orchestration modules via facade pattern | `.agents/scripts/lib/worktree-manager.js` | Accepted |
| [`20260421-321b`](#adr-20260421-321b-retire-riskhigh-runtime-gating) | Retire `risk::high` runtime gating | `.agents/instructions.md` | Accepted |
| [`20260422-380a`](#adr-20260422-380a-two-stage-windows-worktree-reap-fsrm-retry--deferred-sweep) | Two-stage Windows worktree reap (fs.rm retry + deferred sweep) | `.agents/scripts/lib/worktree/lifecycle-manager.js` | Accepted |
| [`20260422-441a`](#adr-20260422-441a-force-reap-worktrees-whose-story-branch-is-already-merged) | Force-reap worktrees whose Story branch is already merged | `.agents/scripts/boot-sweep.js` | Accepted in part |
| [`20260423-511b`](#adr-20260423-511b-transitionticketstatefromstate-lookup-keeps-its-swallow-now-with-a-debug-log) | `transitionTicketState.fromState` lookup keeps its swallow, now w… | `.agents/scripts/providers/github/tickets.js` | Accepted |
| [`20260424-596a`](#adr-20260424-596a-crap-as-a-sibling-gate-not-a-replacement-for-mi) | CRAP as a sibling gate, not a replacement for MI | `baselines/maintainability.json` | Accepted |
| [`20260424-596c`](#adr-20260424-596c-kernel-version-stamp-on-the-crap-baseline) | Kernel-version stamp on the CRAP baseline | `baselines/crap.json` | Accepted in part |
| [`20260424-638a`](#adr-20260424-638a-story-566-reap-recovery-is-a-self-inflicted-dirty-tree-bug) | `story-566` reap recovery is a self-inflicted dirty-tree bug | `.agents/scripts/lib/worktree/bootstrapper.js` | Accepted |
| [`20260426-817a`](#adr-20260426-817a-validation-evidence-is-keyed-by-commit-sha-not-by-build-id) | Validation evidence is keyed by commit SHA, not by build ID | `.agents/scripts/evidence-gate.js` | Accepted |
| [`20260426-817c`](#adr-20260426-817c-soft-failing-gates-surface-degraded-state-explicitly-not-silently) | Soft-failing gates surface degraded state explicitly, not silently | `.agents/scripts/lib/degraded-mode.js` | Accepted |
| [`20260426-817d`](#adr-20260426-817d-cli-entrypoints-carry-nodecoverage-ignore-file-their-main-is-exercised-via-integration-tests-not-unit-line-coverage) | CLI entrypoints carry `node:coverage ignore file`; their `main()`… | `.agents/scripts/notify.js` | Accepted |
| [`20260502-960a`](#adr-20260502-960a-production-code-is-not-shaped-by-test-internals--tests-import-helpers-directly-with-an-explicit-ctx-bag) | Production code is not shaped by test internals — tests import he… | `.agents/scripts/lib/worktree/bootstrapper.js` | Accepted |
| [`20260507-1114b`](#adr-20260507-1114b-freshness-gate-on-decompose--fail-fast-on-stale-path-references) | Freshness gate on decompose — fail fast on stale path references | `.agents/scripts/lib/orchestration/ticket-validator.js` | Accepted |
| [`20260512-loop-adoption`](#adr-20260512-loop-adoption-adopt-built-in-loop-no-homegrown-surface-to-reconcile) | Adopt built-in `/loop`; no homegrown surface to reconcile | `.agents/scripts/lib/util/poll-loop.js` | Accepted |
| [`20260513-command-naming-discipline`](#adr-20260513-command-naming-discipline-domain-vocabulary-command-names-single-mandrel-prefixed-discoverability-entry) | Domain-vocabulary command names; single Mandrel-prefixed discover… | `.agents/scripts/sync-claude-commands.js` | Accepted in part |

**Closed (26).** Body collapsed to a one-line outcome; full text
at the release tag named in the entry.

| Decision | Recorded | Status |
| --- | --- | --- |
| [`20260519-adapter-layer-removed`](#adr-20260519-adapter-layer-removed-delete-the-iexecutionadapter-abstraction-superseded) | Delete the `IExecutionAdapter` abstraction (superseded) | Superseded |
| [`20260514-drop-churn-idle`](#adr-20260514-drop-churn-idle-drop-churn--idle-from-active-perf-signal-taxonomy-superseded) | Drop `churn` + `idle` from active perf-signal taxonomy (superseded) | Superseded |
| [`20260507-1030a`](#adr-20260507-1030a-performance-signal-telemetry--events-local-summaries-on-tickets-superseded) | Performance-signal telemetry — events local, summaries on tickets (superseded) | Superseded |
| [`20260425-730a`](#adr-20260425-730a-consolidate-agentsettings-into-a-grouped-schema-validated-contract-superseded) | Consolidate `agentSettings` into a grouped, schema-validated cont… (superseded) | Superseded |
| [`20260610-lifecycle-bus-retained`](#adr-20260610-lifecycle-bus-retained-keep-the-lifecycle-bus-collapse-by-deletion-is-already-done-superseded) | Keep the lifecycle bus (superseded) | Superseded |
| [`20260611-two-tier-hierarchy`](#adr-20260611-two-tier-hierarchy-remove-the-feature-tier-epic--story-superseded) | Remove the Feature tier (Epic → Story) (superseded) | Superseded |
| [`20260603-plugin-namespace-cutover`](#adr-20260603-plugin-namespace-cutover-project-workflows-as-a-claude-code-plugin-mandrelname-superseded) | Project workflows as a Claude Code plugin (`/mandrel:<name>`) (su… | Superseded |
| [`20260527-three-tier-hierarchy`](#adr-20260527-three-tier-hierarchy-collapse-the-task-level-epic--feature--story-superseded) | Collapse the Task level (Epic → Feature → Story) (superseded) | Superseded |
| [`20260512-destructive-replan-retired`](#adr-20260512-destructive-replan-retired-epic-1182--retire-delete-epicjs-re-plan--edit-spec--reconcile-superseded) | Epic #1182 — retire `delete-epic.js`; re-plan = edit-spec + recon… | Superseded |
| [`20260510-sdl-collapse`](#adr-20260510-sdl-collapse-5400--collapse-to-epic-plan--epic-deliver-fold-retro-into-deliver-tail-superseded) | 5.40.0 — collapse to `/epic-plan` + `/epic-deliver`, fold retro i… | Superseded |
| [`20260508-flatten`](#adr-20260508-flatten-retire-wave-execute-epic-execute-owns-the-wave-loop-directly-superseded) | Retire `/wave-execute`; `/epic-execute` owns the wave loop direct… | Superseded |
| [`20260507-1114a`](#adr-20260507-1114a-wave-runner-is-a-custom-sub-agent-type-not-general-purpose-superseded) | Wave-runner is a custom sub-agent type, not `general-purpose` (su… | Superseded |
| [`20260501-900a`](#adr-20260501-900a-epic-centric-workflow-rework--four-skill-split-single-session-fan-out-retire-github-triggers-superseded) | Epic-centric workflow rework — four-skill split, single-session f… | Superseded |
| [`20260427-868a`](#adr-20260427-868a-open-root-dispatch-manifest-schema-ajv-fixture-drift-test-as-enforcement-boundary-superseded) | Open-root dispatch-manifest schema; AJV fixture drift test as enf… | Superseded |
| [`20260421-321a`](#adr-20260421-321a-epic-level-remote-orchestration-via-github-label-trigger-superseded) | Epic-level remote orchestration via GitHub label trigger (superse… | Superseded |
| [`20260422-380b`](#adr-20260422-380b-sprint-retro-routes-through-providerpostcomment-not-notifyjs-superseded) | `/sprint-retro` routes through provider.postComment, not notify.j… | Superseded |
| [`20260422-413a`](#adr-20260422-413a-pre-wave-spawn-smoke-test--post-wave-commit-assertion-superseded) | Pre-wave spawn smoke-test + post-wave commit assertion (superseded) | Superseded |
| [`20260422-413b`](#adr-20260422-413b-sprint-story-close-recovery-via-explicit---resume----restart-superseded) | `sprint-story-close` recovery via explicit --resume / --restart (… | Superseded |
| [`20260422-441b`](#adr-20260422-441b-canonical-structured-comment-writer-is-the-mcp-tool-superseded) | Canonical structured-comment writer is the MCP tool (superseded) | Superseded |
| [`20260423`](#adr-20260423-trust-the-ticket-not-the-pipe--idle-timeout-ground-truth-superseded) | Trust the ticket, not the pipe — idle-timeout ground truth (super… | Superseded |
| [`20260423-511a`](#adr-20260423-511a-features-remain-in-the-cascade-epics-and-planning-do-not-superseded) | Features remain in the cascade; Epics and Planning do not (supers… | Superseded |
| [`20260423-511c`](#adr-20260423-511c-dispatch-manifest-writes-are-atomic-tmp--rename-superseded) | Dispatch-manifest writes are atomic (tmp + rename) (superseded) | Superseded |
| [`20260424-553a`](#adr-20260424-553a-bounded-concurrency--ttl-cache-for-epic-runner-fanout-superseded) | Bounded-concurrency + TTL cache for epic-runner fanout (superseded) | Superseded |
| [`20260424-553b`](#adr-20260424-553b-per-phase-timing-as-a-first-class-epic-runner-surface-superseded) | Per-phase timing as a first-class epic-runner surface (superseded) | Superseded |
| [`20260424-596b`](#adr-20260424-596b-base-branch-enforced-anti-gaming-guardrail-reverted) | Base-branch-enforced anti-gaming guardrail (reverted) | Reverted |
| [`20260426-817b`](#adr-20260426-817b-sprint-story-close-is-the-canonical-local-story-validation-gate-superseded) | `sprint-story-close` is the canonical local Story validation gate… | Superseded |

**Not ADR entries (1).**

- [Earlier ADRs (001 / 002 / 003)](#earlier-adrs-001--002--003)

<!-- ADR-INDEX:END -->

## ADR 20261208-6331: Story worktrees live wherever the host puts them and Mandrel removes only its own

**Status:** Accepted
**Date:** 2026-12-08
**Surface:** `.agents/scripts/lib/worktree/resolve-checkout.js`

### Context

Codex creates worktrees under a shared root outside the repository on a detached HEAD and deletes them on its own schedule; Claude Code creates `.claude/worktrees/<name>` on its own branch. Mandrel asserted its root inside the repository, guessed a Story's checkout by joining that root with `story-<id>`, and its sweeps removed any matching tree, so it fought both hosts and could delete a worktree it never created.

### Decision

- **Root precedence.** `MANDREL_WORKTREE_ROOT` > `delivery.worktreeIsolation.root` in `.agentrc.local.json` > the same key in `.agentrc.json` > `.worktrees`. A relative value resolves against the main checkout; an absolute or `~` root outside the repository is allowed and namespaced by the main checkout's directory name. A root is refused only for shell meta-characters, a location inside `.git`, the filesystem root or home directory, or a location at or above the main checkout; `/clean-worktrees` never treats a directory holding a `.git` entry as an orphan, so clones sharing an external root cannot sweep each other.
- **Discovery by branch.** The worktree checked out on `story-<id>` is the Story's checkout wherever it lives; no stage joins a root with `story-<id>` to find one.
- **In-place adoption.** Init adopts the clean session checkout (a linked worktree of this repository, detached or on a non-`story-*` branch, HEAD reachable from the base) instead of creating `<main>/.worktrees/story-<id>`, and bootstraps it like a created one. `MANDREL_WORKTREE_PATH` names such a checkout and fails closed when it does not qualify. This is the one behaviour change for an existing setup.
- **Removal invariant.** Mandrel removes a worktree only when it is registered to this repository, owned by Mandrel (a `mandrel-worktree.json` marker in its private git dir, or an unmarked `story-<id>` tree at its managed or legacy path) and under the managed or legacy root. Every removal path reports any other tree `host-owned`; after a land a clean host-owned checkout is detached at the base tip so its branch can be deleted.

Rejected: a user-global config file (the shell profile carries `MANDREL_WORKTREE_ROOT`) and a new `.agentrc` key.

### Consequences

A Story can be delivered in a host's own checkout without a second worktree, and no cleanup path can delete a checkout the host is still using. A host-owned worktree outlives its Story until the host or the operator removes it, and an unmarked Mandrel tree moved off its managed path reads as host-owned and is kept.

---

## ADR 20261206-ci-gates-only-protection: Bootstrapped repositories are governed by CI gates only

**Status:** Accepted
**Date:** 2026-12-06
**Surface:** `.agents/scripts/lib/bootstrap/branch-protection.js`

### Context

Delivery is agent-driven: a Story lands through a PR that the delivering flow iterates to green. A required human approval adds a wait and no signal, and an admin bypass lets a red suite merge.

### Decision

Bootstrap writes branch protection with `enforce_admins: true` and `required_approving_review_count: 0`, and configures squash-only merges so each Story is one conventional commit for release-please.

- A fresh rule is written directly, with no prompt.
- An existing rule that already matches the stance only gains missing required-check contexts, with no prompt.
- An existing rule that diverges on a behaviour-shifting field (admin enforcement, approval count, strict checks, or a dropped required check) goes through `hitlConfirm`; a decline or a non-TTY run is a no-op.
- A write failure is logged and reported as `failed`; the rest of bootstrap continues.

Rejected: requiring one or more approvals, and silently overwriting a diverging rule.

### Consequences

The required checks are the only merge gate, so a missing required check is a hole no reviewer covers. An operator who wants approvals must set them after bootstrap and decline the prompt on later runs.

Recorded from a code comment during the 2026-12-06 comment audit; the decision predates this entry.

---

## ADR 20261206-baseline-envelope-shape: Committed baseline envelopes carry no run timestamp and no rollup

**Status:** Accepted
**Date:** 2026-12-06
**Surface:** `.agents/scripts/lib/baselines/envelope.js`

### Context

Every refresh rewrote the envelope's timestamp and rollup. Two branches that refreshed disjoint rows therefore always conflicted on GitHub, which never runs the repository's baseline merge driver.

### Decision

A committed envelope holds only `$schema`, `kernelVersion`, per-kind extras and `rows`. Every reader derives the rollup from `rows` through the kind module.

Rejected: keeping a stored rollup or timestamp and relying on the merge driver, because the host that merges PRs does not run it.

### Consequences

Disjoint row edits merge as text. Nothing in the file says when a baseline was last refreshed; its age is its last-commit date.

Recorded from a code comment during the 2026-12-06 comment audit; the decision predates this entry.

---

## ADR 20261206-single-child-exec: All child-process execution goes through lib/child-exec.js

**Status:** Accepted
**Date:** 2026-12-06
**Surface:** `.agents/scripts/lib/child-exec.js`

### Context

Callers that spawned through `node:child_process` directly each re-learned the same traps: Node's 1 MB default `maxBuffer` kills a child with ENOBUFS for a reason unrelated to the command, a shell string invites injection, and each caller normalised exit status and errors differently.

### Decision

`lib/child-exec.js` is the one module that imports `node:child_process`. It owns the stdout ceiling, shell-free argv, and result and error normalisation. Each wrapper takes an optional injected `run`, so callers keep their own test seams. An enforcement test allowlists the importers.

Rejected: per-module spawning with a shared options object, which leaves normalisation to each caller.

### Consequences

A new spawn shape is added to this module, not written inline. A module that needs raw `child_process` must be added to the enforcement allowlist, which makes the exception visible in review.

Recorded from a code comment during the 2026-12-06 comment audit; the decision predates this entry.

---

## ADR 20261206-single-glob-matcher: Shipped scripts match globs through one minimatch-based POSIX matcher

**Status:** Accepted
**Date:** 2026-12-06
**Surface:** `.agents/scripts/lib/util/glob-match.js`

### Context

Globs come from config, audit rules and Story footprints, and the same pattern must select the same files on a Windows runner as on Linux. picomatch carried advisory GHSA-fc5q-39xc-vjpf with no fixed release.

### Decision

Every repo-relative glob is matched through `lib/util/glob-match.js`, which is built on minimatch and forces POSIX semantics on every platform.

Rejected: picomatch, because no release fixes the advisory; and per-call-site matchers, because pattern semantics then differ by caller.

### Consequences

Callers pass repo-relative, forward-slash paths; a native Windows path matches nothing. Returning to picomatch is a new decision that needs a fixed release first.

Recorded from a code comment during the 2026-12-06 comment audit; the decision predates this entry.

---

## ADR 20261206-action-pinning: Third-party GitHub Actions are pinned to commit SHAs; first-party actions stay on major tags

**Status:** Accepted
**Date:** 2026-12-06
**Surface:** `scripts/check-action-pinning.js`

### Context

The code behind a third-party action's branch or floating tag can change with no change in this repository (CWE-1357).

### Decision

Every third-party `uses:` ref in `.github/workflows` is pinned to a 40-character commit SHA with a trailing `# vX.Y.Z` comment. First-party `actions/*` refs stay on major-version tags. `scripts/check-action-pinning.js` fails CI on a reversion.

First-party refs were left on tags because SHA-pinning them needs a manual bump per release with no automated PR surface.

Rejected: floating majors or `@main` for third-party actions.

### Consequences

A third-party action is upgraded by editing its SHA and version comment together. The original rationale assumed Dependabot bumps first-party tags in place; this repository has no `.github/dependabot.yml`, so those tags move only when GitHub moves them. Revisit first-party pinning if Dependabot action updates are enabled.

Recorded from a code comment during the 2026-12-06 comment audit; the decision predates this entry.

---

## ADR 20261206-payload-boundary: Contributor-only tooling lives outside the .agents payload, and shipped code never imports unshipped code

**Status:** Accepted
**Date:** 2026-12-06
**Surface:** `scripts/lib/payload-boundary.js`

### Context

`mandrel sync` materializes `.agents/` into every consumer checkout. A CLI that only mandrel's own `package.json`, CI or hooks run costs every consumer bytes and command surface for nothing, and an import that escapes `.agents/` cannot resolve in a consumer install.

### Decision

Contributor-only CLIs live in the root `scripts/`, outside the npm `files` array. Two ratcheted rules hold the boundary:

1. Every top-level `.agents/scripts/*.js` CLI is named by a consumer surface: the workflows, skills, rules, agent files, templates, docs and `instructions.md` under `.agents/`; the package's `bin/` and `lib/`; or comment-stripped payload code, including `lib/bootstrap/`. A CLI never vouches for itself, and the basename catalogue in `source-classifier.js` is not evidence of use.
2. No shipped file imports a module that does not ship. `bin/` and `lib/` may import `.agents/`, `bin/` or `lib/`; a file under `.agents/` may import only `.agents/`.

Rejected: leaving contributor tooling in the payload, and accepting a mention in a code comment as proof of use.

### Consequences

Moved code may import the payload, never the reverse. A new `.agents/scripts` CLI fails the ratchet until a consumer surface names it.

Recorded from a code comment during the 2026-12-06 comment audit; the decision predates this entry.

---

## ADR 20261017-5767: Hook-injected session context and a codebase map — Rejected

**Status:** Rejected
**Date:** 2026-10-17
**Story:** #5767

### Context

Ponytail delivers its rules through lifecycle hooks. It also ships a "what
already exists" map: a regex pass per language over `git ls-files`, shared
folders first, capped at 2,000 characters. Mandrel has neither. It loads an
always-on closure (`AGENTS.md` plus three `@` imports, about 18 KB), points
agents at a per-run docs digest, and installs one hook only: the
`UserPromptSubmit` entry for `sync-claude-commands.js` that `mandrel uninstall`
reverts (`lib/cli/uninstall.js`). This entry decides whether to add a
`SessionStart` / `SubagentStart` context hook and a shipped map script.

**Sources, fetched 2026-10-17:** the Claude Code hooks reference
(`https://code.claude.com/docs/en/hooks`) and the Codex hooks page
(`https://developers.openai.com/codex/hooks`, which now 308-redirects to
`https://learn.chatgpt.com/docs/hooks`).

### Evidence

1. **Delivery channel.** On Claude Code, `SessionStart` matches `startup`,
   `resume`, `clear`, `compact` and `fork`. Its plain stdout and its
   `hookSpecificOutput.additionalContext` are both added as context that
   Claude reads, as a system reminder before the first prompt. Strings are
   capped at 10,000 characters; over the cap, Claude Code saves a file and
   passes only a path and a 2,000-character preview. `systemMessage` is a
   warning shown to the user. `SubagentStart` is context-only: its
   `additionalContext` goes into the child's context, not the parent's.
   Codex has the same events and the same matcher values. Its plain stdout and
   `additionalContext` for `SessionStart`, `UserPromptSubmit` and
   `SubagentStart` are "added as extra developer context". It shows
   `systemMessage` as a warning in the UI or event stream, which matches
   ponytail's note that Codex prints it as a yellow `warning:` every session.
   **So one payload works on both hosts:** emit only
   `hookSpecificOutput.additionalContext` and never `systemMessage`. **One
   registration does not.** Claude Code reads `.claude/settings.json`. Codex
   reads `.codex/hooks.json` or `[hooks]` in `.codex/config.toml`, loads
   project hooks only when the project `.codex/` layer is trusted, and asks
   each developer to trust the exact hook definition by hash. Every `mandrel
   sync` that changed the hook would ask every developer to trust it again.
   Meeting the § 1.A host-parity contract would take a second generated
   projection, a second uninstall arm and a new `doctor` check, all to
   deliver text the closure already delivers.
2. **Operator visibility.** On both hosts, injected context does not appear as
   a chat message. Claude Code saves it in the session transcript and points
   to the debug log (`claude --debug-file <path>`) to confirm delivery. Codex
   documents no way to view it: `/hooks` lists, trusts and disables hooks, and
   `transcript_path` is "not a stable interface". An operator auditing a run
   would need a Mandrel-owned log line or a flag file. Today they audit the
   always-on context by reading four committed files. A hook would swap a
   reviewable, diffable surface for a hidden one.
3. **Map value against the digest.** We measured a throwaway map on this
   repository (`temp/scratch/story-5767/map.mjs`, not committed). It read
   tracked `.js` / `.mjs` files minus tests and fixtures, extracted export
   names by regex, put `lib/` and `.agents/scripts/lib/` first, and stopped at
   2,000 characters. The map came to **1,994 bytes**. It named **23 of 581**
   shared-folder files that have exports, and **52 of 2,114** of their
   exports: **2.5%**. The uncapped map is **88,293 characters**, 44× the
   budget. A paths-only variant fits 39 of 584 shared files (6.7%) and names
   no exports. At that budget the map orients the agent on alphabetically
   early files only, and it says nothing about intent. The digest does better
   for the consumers who have one: this run's `docs-digest.md` outlines all
   four `docsContextFiles` with line numbers. The map's only real audience
   would be consumers whose `docsDigestPath` is null, because
   `docsContextFiles` is empty or names no file that exists. For them,
   instructions.md § 3.1 already says no docs read is mandatory, and targeted
   `grep` is cheaper and fresher than a 2.5% sample. A shipped script would
   also join the `--help` contract, the knip entry list and five baseline
   kinds. That cost is not justified.
4. **Subagent reach.** `SessionStart` context does not reach an
   `Agent`-spawned child. `SubagentStart` would reach it. But every
   role-scoped child (`story-worker`, `auditor`, `plan-critic`,
   `acceptance-critic`) already boots on its own `.agents/agents/*.md` file,
   with the security baseline `@`-imported on Claude Code and inlined on Codex.
   The dispatch prompt carries the docs-digest path and the Story's contract.
   For those children, a `SubagentStart` hook would add a second copy of
   context they already have. It could reach `general-purpose` children only,
   which Mandrel's own workflows avoid for delivery work. It would also put
   hidden context next to the boot file that the shared-prefix contract test
   keeps byte-identical across roles.

### Decision

- **Rejected: no `SessionStart` or `SubagentStart` context hook.** The
  always-on closure stays the one delivery channel, and
  `20260917-5340` still gates it.
- **Rejected: no shipped codebase-map script.** The digest stays the
  orientation surface. With no digest, the agent reads on demand.
- The one hook Mandrel installs stays the `UserPromptSubmit` sync entry.

### Trip-wire (reopens this entry)

Reopen this entry if any of these happens:

- Codex project hooks stop needing per-developer trust by hash, or Codex adds
  a generated-hook path that `mandrel sync` can keep trusted. That removes the
  re-trust tax in point 1.
- Either host adds a way for an operator to view the context a hook injected.
  That removes the visibility cost in point 2.
- A consumer cohort runs with no docs digest, and their friction signals show
  orientation misses that `grep` does not fix. Then re-measure the map on
  their trees; it earns a Story only if it names well over 2.5% of shared
  exports at its budget.
- The always-on closure hits its byte ceiling, and moving content into a hook
  is the only alternative to cutting it.

## ADR 20261017-5755a: CRAP joins an unresolved method on the statements of its own line span

**Status:** Accepted
**Date:** 2026-10-17
**Surface:** `.agents/scripts/lib/coverage-utils.js`
**Story:** #5755

### Context

V8 folds a function's coverage range into its parent's when both share an
execution count. A module-scope arrow callback that runs once at import
therefore has no `fnMap` entry in the Istanbul output (reproduced with c8
10.1.3). The CRAP join found no range, counted the method joinable but
unresolved, and refused the `--seat-missing` seat. Production code was being
rewritten to avoid arrow callbacks so the gate would seat.

### Decision

- `coverageForMethodInEntry(entry, startLine, endLine?)` resolves through the
  `fnMap` exactly as before. Only when that yields no range **and** an end
  line is supplied does it score the statements whose start line falls in
  `[startLine, endLine]`. A span holding no statements stays `null`.
- `methodRowsFromReport` passes the escomplex method's `lineEnd`. The fallback
  runs only in original coordinates: a transpiled line stays unjoinable, and
  an end line that does not map back turns the fallback off.
- A method resolved this way counts as resolved for the resolution-rate floor.
- `source-extensions.js` builds its regex with an ordinary `.map()` callback
  again (#5758, once this fallback was on `main`); the callback-free
  workaround and its comment are gone.

### Alternatives considered

- **Widen the decl-window match.** Rejected. The window exists so a line
  cannot claim a neighbour's coverage, and widening it reintroduces exactly
  that. The statement span is bounded by the method's own lines, so it cannot
  mis-attribute an unrelated function.

### Consequences

- A folded callback scores from its own statements, and the scoped seat no
  longer refuses a file that contains one.
- The resolution-rate floor and the decl window are unchanged.

## ADR 20261017-5755b: Per-file duplication regressions compare duplicated lines, not the ratio

**Status:** Accepted
**Date:** 2026-10-17
**Surface:** `.agents/scripts/lib/baselines/kinds/duplication.js`
**Story:** #5755

### Context

The duplication kind classified a per-file row on `percentage`. A ratio moves
when the denominator moves. Deleting code around an unchanged clone read as a
regression: Epic #5744 took a file from 10 / 184 lines to 10 / 124, which is
5.43% to 8.06%. Padding a file with new code read as an improvement.

### Decision

- Per-file regressions compare `duplicatedLines` (lower is better).
- `percentage` stays in the row, stays the `applyEpsilon` noise axis (the new
  `epsilonAxes` option on the kind factory), and still drives floors and the
  rollup, which is recomputed from line counts.
- A removed row counts as an improvement when its `duplicatedLines > 0`.
- No kernel-version bump: neither the row shape nor the rollup math changed.

### Alternatives considered

- **Keep the ratio and add a tolerance.** Rejected. It hides small real
  regressions, and it still punishes a large deletion around an unchanged
  clone.

### Consequences

- A row moves only when duplication itself moves. Floors and the repo-wide
  percentage read exactly as before.

## ADR 20261013-5655: Claude Code and Codex are the supported workflow-surface hosts

**Status:** Accepted
**Date:** 2026-10-13
**Surface:** `.agents/scripts/lib/codex/skills-projection.js`
**Story:** #5655
**Supersedes in part:** [`20260512-coupling-stance`](#adr-20260512-coupling-stance-two-surface-coupling-stance) — its workflow-surface clause only

### Context

`20260512-coupling-stance` made the workflow surface Claude Code-first and
called its portability a non-goal. Operators now run Mandrel from Codex as
well. Codex reads `AGENTS.md`, discovers skills under `.agents/skills/`, and
loads project custom agents from `.codex/agents/*.toml`. So the gap was never
the workflow text. It was three host-specific projections and one dispatch
idiom.

### Decision

- **`.agents/` stays the single source of truth; each supported host gets a
  generated projection of it.** The supported hosts are Claude Code and Codex.
  Every other runtime stays a non-goal.
- **No host selector.** Both projections are generated for every consumer by
  the existing `mandrel sync-commands` / `mandrel sync-agents` entry points and
  the npm scripts bootstrap seeds. They are gitignored and cheap. No
  `.agentrc.json` key, CLI subcommand or npm script was added.
- **Workflows become Codex skills** at `.agents/skills/workflows/<name>/SKILL.md`,
  invoked as `$<name>`. Each is a pointer to its workflow file, never a copy.
  The directory sits outside the `core`/`stack` tiers, so the skills index never
  walks it. `lib/cli/sync.js` registers it as a generated directory, and the
  package's `files` array excludes it.
- **Role agents become Codex custom agents** at
  `.codex/agents/mandrel-<role>.toml`. The security-baseline `@` import is
  inlined, because Codex resolves none. No `model` is emitted, because
  `delivery.routing.agentModels` holds Claude aliases.
- **One host-mapping rule** in `.agents/instructions.md` § 1.A replaces per-site
  rewrites of the `subagent_type` dispatches.
- **The `AGENTS.md` system-prompt block moves to the top** and gains a prose read
  directive. Codex expands no `@` imports and stops reading at
  `project_doc_max_bytes`. The 2.84.0 migration moves an appended block for
  existing consumers.
- **The dispatcher-surface clause of `20260512-coupling-stance` stands.**

### Consequences

- `mandrel doctor` gains `codex-skills-in-sync`, `codex-agents-in-sync` and
  `codex-instructions`.
- Hooks, `CLAUDE_CODE_REMOTE*` detection and the host memory-directory readers
  stay Claude Code-only. Coupling clusters 4 and 6 in
  [`claude-coupling-review.md`](claude-coupling-review.md) are unchanged.
- The project `.codex/` layer loads only for a project Codex trusts. An
  untrusted checkout gets the skills and `AGENTS.md`, but not the role agents.

## ADR 20261002-5548: A coverage-capture stamp vouches only for the tree the suite ran on

**Status:** Accepted
**Date:** 2026-10-02
**Surface:** `.agents/scripts/lib/coverage-capture.js`
**Story:** #5548

### Context

On a capture-active project the capture stamp is the suite's green credit:
close drops its `test` gate when the stamp is fresh. The stamp hashed only the
scorable sources under `crap.targetDirs`, so a tests, docs or non-scorable
edit after a capture still read fresh. Separately, the handoff picked its
depositor without close's incremental-skip prediction, and read the
`no changed files … — skipping capture` no-op as credit. Story #5544's diff
(a `.tsx` mod plus docs) shipped a red suite to push that way.

### Decision

- **Two digests.** The stamp keeps the source digest (the CRAP artifact matches
  these sources) and adds a `treeDigest` over every tracked and dirty path,
  untracked included, at any extension. Fresh needs both; a stamp without
  `treeDigest` reads stale.
- **Baseline JSON is not a suite input.** `baselines/` and the coverage
  directory sit outside `treeDigest`, so the handoff seat and close's
  write-backs keep the credit they record.
- **One depositor predicate.** `resolveCreditedDepositor` in
  `close-validation/gates.js` is the only home of the choice; close and the
  handoff both call it, so a predicted skip makes both use the `test` gate.

### Consequences

- A base-sync that merges anything but baseline JSON spends the stamp, and
  close re-runs the suite, as the tree-keyed `test` evidence already did.
- Each existing stamp reads stale once after upgrade.
- A baseline kept outside `baselines/` voids the stamp when it changes. That
  costs a suite run, never a false credit.

## ADR 20261002-5544: Claude Code mods are a beta, optional, read-only add-on

**Status:** Accepted
**Date:** 2026-10-02
**Surface:** `.agents/docs/runbooks/mods.md`
**Story:** #5544

### Context

Claude Code mods are plugins of function hooks. They can draw a band above the
prompt, a pane or a toast, and they can observe, rewrite or refuse session
events. A delivery run has no in-session view of its own progress, which a band
could provide. But mods ship only as plugins, and
[`20260604-flat-command-projection-revert`](#adr-20260604-flat-command-projection-revert-revert-the-plugin-cutover--project-workflows-as-flat-name-commands)
records that plugins are unavailable in some Claude Code environments. The mods
API is also new. A Mandrel surface that depended on a mod would vanish wherever
plugins do not load.

### Decision

- **Mods are a beta trial.** Mandrel ships them under `.agents/mods/`, starting
  with `mandrel-status`, a read-only band for `/mandrel-deliver` runs.
- **Nothing depends on a mod.** No script, workflow, skill, rule or
  `.agentrc.json` key references one, and none is enabled by default. A
  developer opts in through `CLAUDE_CODE_PLUGIN_DIRS` in user settings or
  `--plugin-dir`, which a committed project file cannot set.
- **Mods are read-only.** A Mandrel mod may read files, draw, keep session state
  and keep time. It never writes, spawns, calls the network or the model, or
  hooks `tool.call`, `prompt.submit`, `command.run` or `session.append`.
  Guardrails stay in `.claude/settings.json` command hooks.
- **Leaving beta needs a superseding ADR.** So does a mod that writes or blocks,
  or any Mandrel surface that would depend on one.

### Consequences

- Removal is one folder, one doc, two README rows and this entry's status.
  `mandrel sync` prunes the folder from consumers on their next sync.
- `claude plugin validate` and `claude plugin test` gate a mod only locally;
  CI has no `claude` binary and `npm test` collects `*.test.js` only.

## ADR 20260925-5436: One auditor per lens is the default execution path; the dynamic-workflow audit path is retired

**Status:** Accepted
**Date:** 2026-09-25
**Surface:** `.agents/workflows/helpers/audit-lens-core.md`
**Story:** #5436

### Context

An audit lens had three execution paths. The default dispatched one `auditor`
sub-agent. Three heavyweight lenses (architecture, performance, documentation)
also invited per-dimension fan-out on the caller's own judgment, and the
auditor role let each child fan out again beneath itself. A third path — six
saved Claude Code dynamic workflows plus an in-repo orchestrator engine —
fanned every dimension out as its own agent and then ran an independent
adversarial cross-check before a synthesis agent wrote the report.

Two costs compounded. **Tokens:** every per-dimension agent re-reads the
repository, so a lens fanned out across D dimensions pays for D reads of the
same tree, and the dynamic path ran 2D+1 agents per lens — up to 23 for the
clean-code lens. **Duplication:** the dynamic path's adversarial cross-check
repeated the auditor's own self-cross-check, which already demands a read
`path:line` and reproducible evidence for every kept finding, and
`/audit-to-stories` and `/mandrel-plan` filter findings again downstream. The
dynamic path also never reached a consumer: its workflow scripts and engine
lived outside the package's `files` array, yet shipped lens prose described
them.

### Decision

- **One auditor per lens is the default.** A lens runs as exactly one
  `subagent_type: auditor` dispatch. Per-dimension fan-out happens only when
  the operator's invocation explicitly asks for it; then the caller dispatches
  one auditor per dimension and merges under the self-cross-check.
- **No nested fan-out.** An auditor never dispatches sub-agents of its own,
  and the shared parallel-tooling rule no longer encourages a sub-agent to fan
  out again on its own initiative. A dispatch a workflow names explicitly —
  the `strict`-profile acceptance critic — stays legal.
- **The dynamic-workflow audit path is retired.** The six saved audit
  workflows, the orchestrator engine and its coverage-degradation helper are
  deleted. Sequential inline execution remains the fallback when sub-agent
  dispatch is unavailable.
- **The report contracts stay guarded.** The six per-lens report-contract
  modules and their shared core move to `scripts/lib/audit-report-contracts/`,
  and the contract tests keep asserting lens-template parity and
  `audit-to-stories` parse parity. The report contract itself is unchanged.
- **The performance lens keeps its measurement rule.** Its auditor runs only
  non-mutating measurement commands; the rule no longer points at a
  workflow-script allowlist.

### Consequences

- A default lens run reads the repository once instead of once per dimension,
  and the cross-check runs once, inside the auditor.
- One execution contract is documented, and every word of it reaches
  consumers; nothing in the shipped prose describes an unshipped path.
- An operator who wants the breadth of per-dimension agents still gets it by
  asking, at the price of the extra reads.
- The dynamic-workflow feature gating drops out of the Claude-coupling
  inventory.

## ADR 20260918-5382: The .agentrc surface carries only keys someone sets; tuning constants live at their read site

**Status:** Accepted
**Date:** 2026-09-18
**Surface:** `scripts/lib/agentrc-key-ceiling.js`
**Story:** #5382

### Context

The `.agentrc` schema had grown to 183 leaf keys. Each one is paid for four
times — the runtime AJV schema, the generated JSON mirror, the precompiled
validator and the generated `configuration.md` table — and once more as a
branch in the code that reads it. A survey of every config this operator runs
found 127 of the 183 keys set by nobody.

**Surveyed evidence (2026-09-18).** Both `.agentrc.json` and the gitignored
`.agentrc.local.json` (deep-merged over it) were read in mandrel and in every
repository under `~/Development/` that carries one: `areacodetechnologies-site`,
`athportal`, `design-system`, `domio`, `dsj.blog`, `mandrel-bench`,
`mandrel-platform`, `mandrel-platform-fix` and `swarm-os`. The local overlays
set exactly three keys between them — `github.operatorHandle` (all seven
overlays), `delivery.deliverRunner.concurrencyCap` (seven, values 3 and 5) and
`project.baseBranch` (`domio`). The committed configs set 53 more, all under
`project.paths`, `project.commands`, `project.docsContextFiles`,
`github.owner|repo|projectNumber|operatorHandle`,
`github.branchProtection.requiredChecks`, `planning.navigation`,
`delivery.docsFreshness`, `delivery.mergeWatch.maxWaitSeconds|maxBudgetSeconds`,
`qa.*`, and the `enabled`, `floors`, `tolerance`, `ignoreGlobs`, `targetDirs`,
`baselinePath`, `coveragePath`, `newMethodCeiling`, `requireCoverage` and
`minMethodResolutionRate` keys of the `coverage`, `crap`, `maintainability`,
`mutation`, `bundle-size` and `duplication` gates.

### Decision

**Removal rule.** A leaf key is removed when no surveyed config — committed or
local — sets it **and** its default is a tuning constant rather than a project
fact. A key any config sets is kept without exception. The cut takes the schema
from 183 leaf keys to 128.

- **Removed outright.** The `lint` and `lighthouse` gates, end to end (config
  schema, baseline kind, baseline schema, registry, docs, their epsilon rows):
  no consumer configured either, and the framework never shipped a writer for
  `baselines/lint.json`. `npm run lint` as a close gate is untouched. Also the
  keys with no reader at all: `gates.mutation.strykerConfigPath`,
  `delivery.auditToStories.autoComment`, `delivery.codeReview.providerConfig`
  and `delivery.codeReview.maxFixAttempts`, `gates.crap.friction.markerKey`,
  the crap / maintainability / duplication `refreshTimeoutMs`, and the
  deprecated `gates.crap.incrementalCoverage.enabled` alias.
- **Folded into a named constant at the read site.** `gateScoping.*`
  (`GATE_SCOPING`), the crap / maintainability `refreshTag`
  (`baseline-refresh:`), `gates.coverage.timeoutMs`,
  `formatAutofix.timeoutMs`, `codingGuardrails.*` (`CODING_GUARDRAILS`),
  `autoRefresh.crapJumpCap|scope`, `baselineEpsilon.*` (`BASELINE_EPSILON`),
  `github.defaultTimeoutMs` (`GH_DEFAULT_TIMEOUT_MS`), `delivery.ci.watch.*`
  (`WATCH_DEFAULTS`; the `pr-watch-with-update.js` flags still override per
  run), `delivery.execution.timeoutMs|requireCreditedCapture`,
  `tempRetention.staleDays`, `mergeWatch.intervalSeconds|updateAttempts`,
  `review.lensDiffFloor`, `feedbackLoop.frictionWindowDays`,
  `auditToStories.severityFloor` (`--severity` still overrides) and
  `planning.memoryPool.indexByteCeiling`. Each constant is the value its key's
  default always resolved to, so no delivery behaves differently.

**Never-set keys deliberately kept**, each a genuine per-project switch:

| Key | Why it stays |
| --- | --- |
| `delivery.deliverRunner.concurrencyCap` | Set in seven local overlays — a live operator setting. |
| `delivery.deliverRunner.footprintGuard` | An operator throughput trade recorded as a decision in `20260828-5077f`. |
| `delivery.routing.roleScopedAgents`, `closeAndLand`, `ceremonyProfile` | Named by the workflows as operator switches; each is a per-consumer revert. |
| `delivery.ci.autoMerge`, `blockOnAdvisoryFailure`, `advisoryAllowlist`, `rerunAdvisory` | Auto-merge posture and its opt-outs; `rerunAdvisory` spends CI minutes and mutates GitHub. |
| `github.mergeMethods.*`, `github.notifications.*`, `github.branchProtection.enforce` | Opt-outs of networked repository mutation and notification. |
| `delivery.tempRetention.enabled`, `classes.*` | Each turns a deletion off. |
| `delivery.worktreeIsolation.*` | Host and package-manager facts (`nodeModulesStrategy`, `primeFromPath`, `bootstrapFiles`), a Windows hazard opt-in, and `reapOnSuccess`, a deletion opt-out. |
| `delivery.execution.fullSuiteLock` | The config half of an opt-out whose env half is `MANDREL_FULL_SUITE_LOCK=0`. |
| `delivery.mergeWatch.mode` | Slow-CI posture switch (`sync` / `async`). |
| `delivery.codeReview.providers`, `autoFixSeverity` | Which reviewers run and which severities are fixed on-branch — project choices, not tuning. |
| `delivery.feedbackLoop.retroProposals`, `delivery.refactorStage.enabled`, `delivery.quality.requireBaselines`, `delivery.quality.autoRefresh.enabled` | Opt-ins or opt-outs of whole behaviours, not tuning of one. |
| `incrementalCoverage` `skipWhenUnchanged`, `baselineJoin`, `baseRef` (crap gate) | Independent economies split on purpose by Story #5173; `baseRef` keeps one scope across `.husky/pre-push` (Story #5365). |
| `delivery.acceptanceEval.maxRounds` | The ceremony bound the deliver digest names as the operator's dial. |
| per-gate `components`, `bundle-size.bundles`, `github.projectOwner`, `github.followUpRepos.*`, `qa.gherkinLint.stepWaivers`, `project.commands.lint` | Project facts — what the repository contains or where it lives. |
| per-gate `baselinePath`, `targetDirs.append` / `targetDirs.prepend` (Story #5850) | Project facts — where a committed baseline artifact lives, and the object form of a `targetDirs` key consumers do set. |

**The migration makes the removal safe.** Every affected block is
`additionalProperties: false`, so a config still carrying a removed key fails
validation with an error naming it. `mandrel update` runs
`lib/migrations/steps/strip-removed-agentrc-keys.js` first: it deletes each
removed key from both config surfaces, prints the constant that replaced it,
reports a value that differed from that constant as a behaviour change, and is
a no-op on a second run.

**A ceiling keeps it cut.** `scripts/check-agentrc-key-ceiling.js` (inside
`npm run lint`) counts the runtime schema's leaf keys and fails above 128 (the
historical figure at the cut; see the pointer below for the live one), so a
new key must displace an old one or raise `AGENTRC_LEAF_KEY_CEILING` in a change
that records why. The ceiling is a brake, not a ledger: each raise's note here
must name the existing source of truth the new key could not be derived from —
a tool's own config, the scorable-extension list, the package manifest, an
existing gate key. A value that derives from one of those is derived, never
declared. The gate's failure text states the same clause, so the next author
meets it at `npm run lint` rather than in review.

**Raised to 129 (2026-09-26, Story #5459)** for
`delivery.tempRetention.classes.scratch`: it turns off the purge of the new
`temp/scratch/` class, so it is the same kind of key as the `classes.*`
deletion opt-outs kept above, and no existing key displaces it.

**Raised to 130 (2026-09-26, Story #5472)** for
`delivery.quality.gates.coverage.captureScope`: it switches close's coverage
capture to a consumer-owned scoped script, a per-project fact about whether CI
already enforces coverage on the full suite. No existing key displaces it.

**Raised to 131 (2026-09-26, Story #5485)** by re-admitting
`delivery.quality.gates.coverage.timeoutMs`, which the cut above folded into
`COVERAGE_GATE_DEFAULTS.timeoutMs`. The removal rule keeps a key any config
sets, and one now does: a consumer on a shared runner host, whose full suite
legitimately outruns the 600000 ms default once sibling deliveries contend for
its cores, needs a larger kill bound without forking the framework. It is
bounded to [60000, 7200000] ms by the schema, and it is still the one figure
the coverage capture, the close-validation full-suite gate and the full-suite
lock-wait budget read. The strip migration no longer lists it, so an upgrade
keeps a value a consumer set.

**Raised to 132 (2026-09-30, Story #5519)** for
`delivery.routing.agentModels`, a role name → agent model map that overrides
the `model:` default each role file declares when `sync-claude-agents`
projects `.claude/agents/`. It is one open map (it counts once however many
roles a consumer sets), its keys are validated against the four shipped role
names, and it is the only per-project lever for moving a role such as the
story-worker onto a cheaper model once close's `workerModel` telemetry shows
the outcome holds. No existing key displaces it.

**Raised to 133 (2026-10-11, Story #5605)** for
`delivery.quality.gates.duplication.formats`, the jscpd format names the
duplication gate scans. The scanner had hardcoded `javascript`, so a
TypeScript consumer's gate measured only `.js`/`.mjs` files and read clean;
the default now covers `javascript`, `jsx`, `typescript` and `tsx`. The key
is the per-project lever for the rest of jscpd's vocabulary (or for narrowing
it), a fact about which languages a project writes that no constant can know.
No existing key displaces it.

**Raised to 135 (2026-10-14, Story #5668)** for `delivery.execution.capacity`
and `delivery.execution.workloads`. The full-suite lock was one binary mutex,
so a five-validator focused run in one worktree waited out a full suite in
another for its whole budget and deferred. Which commands are isolated, how
many workers each occupies, and which shared resources they touch are facts
about a project's own suites that no constant can know; the admission budget
scales with the host. No existing key displaces them: `fullSuiteLock` stays
the on/off switch.

**Raised to 136 (2026-10-15, Story #5693)** for `github.cliConfigDir`, the
dedicated `gh` credential store (`GH_CONFIG_DIR`) a project pins Mandrel to.
An operator who keeps several GitHub accounts otherwise has every `gh` child
Mandrel spawns read whichever account the default store happens to hold, so a
mutation can land as the wrong identity. Which store holds the right account
is a fact about one operator's machine that no constant can know, so it lives
in `.agentrc.local.json`. No existing key displaces it: `operatorHandle` names
the expected identity, not where its credentials live.

**Raised to 138 (2026-10-15, Story #5717)** for
`delivery.quality.gates.crap.coveragePath` and
`delivery.quality.gates.crap.captureScript`. The CRAP gate read the coverage
gate's artifact unconditionally, so a polyglot repo whose CRAP `targetDirs`
are measured by a different suite blocked every Story at the handoff seat
once the baseline held real rows. Which artifact covers the CRAP targets and
which npm script writes it are facts about one project's test layout that no
constant can know. No existing key displaces them: the coverage gate's
`coveragePath` stays the coverage gate's, and `captureScript` names an npm
script rather than a shell command, so it opens no injection surface.

**Raised to 139 (2026-10-17, Story #5737)** for
`delivery.quality.gates.coverage.captureScript`. Coverage capture hardcoded
`npm run test:coverage`, so a consumer whose coverage suite is a differently
named script — or one that only the coverage gate (not CRAP) reads — had no
lever but renaming its own scripts. The capture script is a fact about one
project's `package.json`, and it now belongs to the gate that owns the
artifact: `crap.captureScript` stays valid only beside an own
`crap.coveragePath` (a shared artifact has one writer), so no existing key
displaces it. Like its CRAP sibling it names a `package.json` script, spawned
as `<pm> run <script>` under the detected package manager, never a shell
command, so it opens no injection surface.

**Lowered to 138 (2026-10-17, Story #5738)** by retiring
`delivery.quality.gates.duplication.formats`. The jscpd formats are now
derived from `SCORABLE_SOURCE_EXTENSIONS` (`jscpdFormatsFor()` in
`.agents/scripts/lib/source-extensions.js`), the one list the CRAP and MI
walks, the refresh scope predicates, the close-time projections and native
review already select by. A declared format set could only disagree with
that list: a narrower one leaves files the other gates score unmeasured for
duplication, and a wider one names languages no gate can score. A consumer
that wants fewer files scanned narrows `duplication.ignoreGlobs`; the 2.91.0
migration strips the key from `.agentrc.json` and `.agentrc.local.json`.

**Derive, don't declare (2026-10-17, Story #5743).** Six leaf keys landed in
one week (132 → 138) and the raise-and-record rule logged each one without
braking any, so the rule gained the derivation clause above. Two landed
Stories are its worked examples:

- **Story #5738** retired `duplication.formats` by deriving the jscpd formats
  from the scorable-extension list every other gate already selects by. The
  declared key could only disagree with that source of truth.
- **Story #5737** keyed the coverage capture stamp per artifact instead of per
  directory. The per-directory stamp was what forced `crap.coveragePath` to
  refuse an artifact sharing the coverage gate's directory; keyed on the
  artifact itself, the refusal had nothing left to guard and was removed:
  the stamp derives from the artifact path the gates already declare.

The ceiling number does not change here.

**Raised to 142 (2026-10-21, Story #5848)** for the closed `project.policies`
block read by `/audit-policies`: `corpusGlobs`, `impactMap`, `backingDocs` and
`acceptedFindings`. Where a project keeps its published policy text, which
code each policy describes, which manual procedures honor a commitment, and
which text/code divergences an operator has accepted are facts about one
project's content. No tool config, manifest or existing key holds them: the
probe's conventional file names cover the common layout, which is why every
key is optional, but cannot name a corpus kept elsewhere, and the other three
have no source to derive from at all. A holistic re-survey of the `.agentrc`
surface and the go-forward ceiling is Story #5850.

**Raised to 143 (2026-10-21, Story #5849)** for
`delivery.quality.gates.duplication.additionalFormats`. Deriving the jscpd
formats from the scorable-extension list (Story #5738) also dropped every
language jscpd can read but the CRAP and MI engines cannot parse: a polyglot
consumer lost its Python duplication rows (1195 → 254) and had to re-seat its
floors upward. Which other languages a project writes is a fact about that
project that neither the scorable list nor jscpd's own config can supply,
since jscpd 4 has no project config file the gate reads. No existing key
displaces it: the scorable list stays the floor the key extends and can never
narrow, and `ignoreGlobs` stays the only lever for scanning fewer files.

**Re-surveyed and lowered to 140 (2026-10-21, Story #5850).** The ceiling had
been raised seven times since the cut (128 → 143), so the survey and the
removal rule above were run again, unchanged.

- **Configs read.** Both `.agentrc.json` and `.agentrc.local.json` in mandrel
  and in every repository under `~/Development/` that carries one:
  `areacodetechnologies-site`, `athportal`, `design-system`, `domio`,
  `dsj.blog`, `mandrel-bench`, `mandrel-platform`, `mandrel-platform-fix`,
  `Monarch` and `swarm-os` (19 files, all parsed). 78 of the 143 leaf keys are
  set by at least one; 65 are set by none.
- **Retired: `delivery.quality.navigability.*`** (`routeGlobs`, `navRegistry`,
  `journeySuite`). No config set any of them. `journeySuite` and this block's
  `navRegistry` had no reader at all. `routeGlobs` was a second declaration of
  `planning.navigation.routeGlobs`: `/audit-navigability` and the plan
  reachability gate read `planning.navigation` and say it is the one route-tree
  source, while the audit selector's web-surface probe read this block. The
  probe now reads `planning.navigation` through `resolveNavConfig()`. For a
  config that sets neither block nothing changes. A config that set only
  `planning.navigation.routeGlobs`, like `swarm-os`, now also gets the probe's
  route-glob signal. It is a web project the probe's dependency and file
  scans already detect, so its lens selection does not change.
  The 2.97.0 migration strips the block from both config surfaces. It does not
  move values into `planning.navigation`, because that would switch on the
  plan-time reachability gate. Instead it reports any value
  `planning.navigation` does not already carry as a behaviour change.
- **Kept although unset.** All 62 other unset keys. Most are already in the
  kept-unset table above (routing, auto-merge, notification and deletion
  opt-outs; worktree host facts; per-gate `components`; the
  `incrementalCoverage` economies; `acceptanceEval.maxRounds`;
  `followUpRepos`; `projectOwner`; `stepWaivers`). The rest are kept by the
  raise that admitted them, each of which still holds: `scratch`,
  `agentModels`, `execution.capacity|workloads`, `coverage.captureScript`,
  `project.policies.*` and `duplication.additionalFormats`. The table gains
  one row: the five unset per-gate `baselinePath` keys (bundle-size, crap,
  duplication, maintainability, mutation) and the `targetDirs.append|prepend`
  object form. Each records where a committed artifact or scan root lives,
  which is a project fact, not a tuning constant. `coverage.baselinePath` is
  set by `domio`.
- **Consolidation.** No pair of set sibling keys carries one meaning.
  `project.commands.formatCheck` and `formatWrite` hold the same value in the
  configs that set them, but they are different commands that happen to agree
  there, so merging them would change behaviour.

**Go-forward ceiling: 140**, the measured count, with no slack above it. The
raise-and-record rule is unchanged.

**Raised to 141 (2026-10-23, Story #5875)** for
`delivery.pullRequest.bodyTrailers`. A consumer whose required check reads a
line from the pull-request body (swarm-os's `Policy-impact:`) had its PRs sit
disarmed until a human edited the body, because close wrote only `Closes #<id>`
and the auto-opened marker. Which body lines a project's own CI demands is a
fact about that project's workflows; no tool config, manifest or existing key
holds it, and the values themselves are not configured but lifted from the
branch commits' git trailers, so the key names only which trailers to lift.

**Raised to 142 (2026-10-23, Story #5880)** for
`project.commands.testChanged`. After close's base sync merges sibling
landings, the handoff's `test` credit is spent and close re-ran the whole
suite (swarm-os: 735-990 s per close, 28 landings a day). Which command runs
only the tests a commit range affects is a fact about the consumer's test
runner and its import graph; no manifest, tool config or existing key names
it, and `project.commands.test` cannot be narrowed without changing the
identity every `test` credit hashes. Absent, close behaves as before.

**Raised to 143 (2026-10-26, Story #5917)** for
`delivery.codeReview.sensitivePaths`. Review depth and plan-time routing took
their `high` change level only from the shipped `audit-rules.json` globs, so a
one-file diff to a consumer's own auth middleware or schema resolved to
`light`. Which paths are sensitive in a project is a fact about that project's
layout; the manifest ships generic globs, no tool config names them, and
deriving them from CODEOWNERS would need gitignore-to-picomatch translation.
The merge is additive only, so the key can make review stricter, never looser.

**Raised to 145 (2026-10-26, Story #5920)** for
`delivery.codeReview.guidanceFile` and `delivery.codeReview.skipPaths`. The
Story-scope reviewer had no way to learn what failure looks like in a given
codebase, and a generated or vendored path drew the same findings every run.
Which defects matter and which paths are not worth reviewing are facts about
the consumer's code; no manifest or tool config holds them. `guidanceFile`
defaults to a root `REVIEW.md`, so most projects never set it, and it can only
add review prose under the framework's rules. `skipPaths` is config-only, so a
guidance file can never silence a finding mechanically.

**Raised to 146 (2026-11-06, Story #5949)** for
`delivery.quality.gates.coverage.onOverBudget`. On a small host a hub change
can select a capture slice that cannot finish inside `timeoutMs`, and the
handoff could only end in a 124. Whether a slice fits the host, and whether CI
already runs it with a coverage floor, are facts only the consumer knows: its
capture script signals the first with exit 76, and this key records the second.
It defaults to `block`, so nothing changes unless a consumer opts in.

**Raised to 149 (2026-11-06, Story #5954)** for
`delivery.quality.gates.coverage.nonInputGlobs`,
`delivery.quality.gates.coverage.captureHandlesConfigChanges` and
`delivery.close.baseSync`. On a busy base, a merge of unrelated landings made a
Story re-run a whole-slice coverage capture and re-merge before every close.
Which paths no test reads is a fact about the consumer's tests (a test may read
a doc by path), so nothing is built in and no tool config holds it. Whether the
affected capture script widens its own selection on a lockfile or tsconfig
change is a fact about that script, which mandrel cannot inspect. Whether a
merge queue re-tests the merged tree, so a conflict-free disjoint base move
need not be merged locally, is a fact about the consumer's GitHub ruleset and
CI that no manifest or existing key records. All three default to today's
behaviour.

**Raised to 150 (2026-11-06, Story #5976)** for
`delivery.codeReview.effortByDepth`. Review depth changed only the prompt
prose, so a `deep` review of a sensitive or wide diff ran at the same `low`
reasoning effort as a two-file docs tweak. How much reasoning a review is worth
is a cost/quality trade-off set by the consumer's host quota, which no tool
config, gate key or package manifest records. Unset depths keep the shipped
`light: low`, `standard: low`, `deep: high`.

**Raised to 151 (2026-11-06, Story #5977)** for
`delivery.feedbackLoop.outcomeRecord`. Close tallied a Story's cost only from
the local signals stream of the machine that ran it, so a Story closed from two
machines had no whole record and close outcomes could not be compared across
mandrel versions. Whether close may post a per-Story record to the tracker is a
per-project choice about writing to the tracker unasked (Story #5341's posture),
so no tool config, package manifest or existing gate key can supply it. It
defaults to `false`, which makes no extra GitHub call.

**Raised to 153 (2026-11-06, Story #5955)** for
`delivery.quality.gates.coverage.suiteOfRecord` and
`delivery.quality.gates.coverage.ciRatchetCheck`. The #5949 deferral dropped the
per-file coverage and CRAP ratchet for a deferred Story with nothing in its
place. Whether this host or CI is the suite of record is a per-host fact (it
belongs in `.agentrc.local.json`), and the name of the CI check that runs the
ratchet is a per-repo fact; no tool config or existing key records either. They
default to `local` and `null`, so nothing changes unless a consumer opts in.

**Raised to 154 (2026-11-06, Story #5958)** for
`delivery.quality.gates.coverage.ownFixDeltaMaxFiles`. It opts a consumer into
re-measuring a Story's own small post-credit fix as a delta (keep-prior merge)
and caps that fix's suite-input files. It cannot be derived: no tool config or
existing key states how many of its own files a consumer trusts the keep-prior
merge for, because a row outside the delta can go stale high. That risk posture
belongs to the consumer. One integer instead of a boolean plus a cap costs one
leaf key. It defaults to `0`, which runs no extra git command.

**Raised to 155 (2026-11-06, Story #5960)** for
`delivery.handoff.postSeatChecks`. The handoff now seats a Story's new MI and
coverage rows itself, so a consumer check that refuses a missing row may defer
that direction during `preflight` (keyed on `MANDREL_HANDOFF_STEP`) and must
re-assert it after the seat. Which consumer sub-check that is cannot be
derived: no tool config, package script or existing gate key names the part of
a consumer's lint that asserts baseline rows. It defaults to `[]`, which runs
nothing and leaves the preflight `lint` credit exactly as before.

**Raised to 156 (2026-11-06, Story #5964)** for
`delivery.quality.ratchets.coveredByLint`. It lets the handoff preflight skip
a standalone ratchet the same pass's whole-tree `lint` already ran clean. It
is declared, not derived: `project.commands.lint` is one opaque argv whose
checks hide behind package-manager and task-runner indirection mandrel cannot
inspect reliably, and a ratchet that lint runs leaves no evidence record
mandrel could consult. It defaults to `[]`, which runs every ratchet as before.

**Raised to 157 (2026-11-06, Story #5997)** for
`delivery.execution.preflightConcurrency`. It lets the handoff preflight run
close's independent gates (typecheck, lint, format) in extra lanes, each
admitted through suite admission with no wait. It cannot be derived:
`capacity` bounds the total weight of every suite spawn in the repository, not
how many preflight lanes one handoff opens, and whether a host can afford a
second CPU-heavy check beside its other load (a small container once
OOM-killed a parallel typecheck) is a per-host fact no manifest or tool config
records. It defaults to `1`, the serial preflight; a host opts in through
`.agentrc.local.json`. This reverses #5957's Non-Goal of no parallel
preflight, which rested on the extra lanes being unadmitted load.

**Raised to 158 (2026-11-06, Story #5982)** for
`delivery.codeReview.onNoVerdict`. A Story-scope review that produced no
verdict was reported and never halted, so a consumer whose only pre-merge
review is this one could not stop an unreviewed merge. Whether this review is
the only pre-merge review is a fact about the consumer's repository (its other
CI, its human review rules) that no tool config, package manifest or existing
gate key records, and it holds for every run, so it is config rather than a
flag. It reverses #5663's "no new key" note for this one knob and defaults to
`report`, which keeps today's non-blocking behaviour.

**Raised to 159 (2026-11-08, Story #6028)** for
`delivery.quality.gates.duplication.scanHeapMb`. The whole-tree jscpd scan
moved to a child process so its heap stops competing with the handoff's. The
memory it needs scales with the consumer's scanned tree, which no shipped
constant can know, so the child's limit is config. It defaults to 4096 MB, a
ceiling rather than an allocation.

Raises from 160 onward are recorded as standalone ADRs (the "raises the
agentrc leaf-key ceiling" rows of the index), not as notes here, and the live
ceiling is read from `AGENTRC_LEAF_KEY_CEILING` in
`scripts/lib/agentrc-key-ceiling.js`.

### Consequences

- A tuning value is changed by editing the constant and shipping a release,
  never per project. That is the point: no surveyed project ever changed one.
- The pre-generated validator stays, so consumers still need no runtime AJV.
- A consumer that did set a removed key gets it stripped on upgrade and a line
  naming the change, rather than a silent drop or a hard validation failure.

## ADR 20260917-5357: Concurrent dispatch requires per-Story worktrees; the cap is clamped to 1 when isolation resolves off

**Status:** Accepted
**Date:** 2026-09-17
**Surface:** `.agents/scripts/lib/config/runners.js`
**Story:** #5357

### Context

Two settings decided independently were in fact one decision. `stories-wave-tick.js`
resolved the per-beat dispatch cap from `delivery.deliverRunner.concurrencyCap`
(default 3), and `resolveWorktreeEnabled()` separately resolved whether each
Story gets its own checkout. Neither read the other.

Worktree isolation is not a convenience — it is the precondition that makes
concurrent dispatch safe at all. With it on, each Story resolves to its own
`workCwd` and two workers can never contend. With it off, `resolveWorkingPath`
returns the repo root for *every* Story, so a cap of 3 means three workers
sharing one `HEAD`, one index and one working tree. In the #5339/#5340 web run
both wave-1 workers were initialised into the same checkout and one took `HEAD`
from under the other.

### Decision

`stories-wave-tick.js` resolves worktree isolation alongside the cap, and when
isolation is off the effective cap is clamped to
`WORKTREE_DISABLED_CONCURRENCY_CAP` (1).

**The clamp is a safety floor, not a preference, so it outranks an explicit
`--concurrency`** — the one place in the runner where a literal an operator
typed does not win. The distinction is that the configured cap is a throughput
preference and a flag may outrank a preference, but no preference makes a
shared checkout safe; the number being asked for is not the thing in question.

**It is never silent.** `capPrecedence` reports `source: "worktree-clamp"`,
carries the value that was requested alongside the clamped one, and says why in
its `note` — the same reporting contract Story #4875 established for the
flag-over-config case. A clamped run does **not** report
`exceedsConfigured`: the escalation never took effect and must not read as
though it had. The record is emitted whenever isolation is off, including when
the requested cap was already 1, so a run that is sequential *because it is
unsafe* is never indistinguishable from one that is sequential because somebody
preferred it.

**The clamp keys off the resolved boolean, never one environment variable.**
`CLAUDE_CODE_REMOTE=true` is only one of three routes to isolation-off;
`AP_WORKTREE_ENABLED=false` and `delivery.worktreeIsolation.enabled: false` are
the others and are exactly as unsafe. Reading `resolveWorktreeEnabled()`'s
result covers all three by construction rather than by enumeration, so the
floor cannot be reached by one route and missed by another.

**The config is normalised through `getWorktreeIsolation()` first, and that is
load-bearing.** `resolveWorktreeEnabled` reads
`Boolean(config.delivery.worktreeIsolation.enabled)` raw, so a config that
merely *omits* the block is indistinguishable from one that disables it. Without
normalisation every partial config — every test injection, every consumer who
never wrote the block — would be clamped as though an operator had opted out.
Normalising applies the framework default (`enabled: true`) the same way
`resolveConfig` does for a real `.agentrc`, so the clamp fires on a deliberate
off and never on an absent key.

### Alternatives considered

- **Refuse to dispatch at all when isolation is off.** Rejected — sequential
  delivery in a single checkout is correct, just slower; it is exactly what a
  cap of 1 means. Refusing would turn a supported configuration into a hard
  stop.
- **Let `--concurrency` override the clamp.** Rejected — that is the defect,
  not a feature. An operator raising a throughput number is not asserting that
  a shared checkout is safe, and honouring it would corrupt the run.
- **Auto-enable worktree isolation instead of clamping.** Rejected — isolation
  can be off for reasons the runner cannot overrule (a web-session container
  where worktrees do not work). Clamping degrades throughput; forcing isolation
  would fail outright.
- **Special-case `CLAUDE_CODE_REMOTE`.** Rejected — it is the route that
  surfaced the bug, not the condition that causes it. Keying off the symptom
  leaves the other two routes unguarded.

### Consequences

- A multi-Story run in a web session, or under either operator opt-out, is
  sequential and says so. Throughput drops; correctness does not depend on the
  operator having noticed.
- `capPrecedence` gains a third `source` value. Readers that switch on it must
  handle `worktree-clamp`; readers that only display the cap are unaffected.
- Re-severing the coupling means deleting the clamp, which a reviewer can see.
  The two settings are documented as one decision here so a later change to
  either reads this first.

## ADR 20260917-5355: Probe GraphQL reachability at close init; defer the `gh pr` REST migration

**Status:** Accepted in part — the deferred REST migration landed as
[`20261020-5793`](#adr-20261020-5793-close-merge-and-confirm-over-repo-scoped-rest-when-graphql-is-blocked): an `unavailable` verdict now selects the REST
transport instead of refusing. The probe, its fail-open rule and the
`auth-failed` refusal stand.
**Date:** 2026-09-17
**Deciders:** @dsj1984
**Surface:** `.agents/scripts/lib/gh-exec.js`
**Story:** #5355

### Context

A Story delivered from a Claude Code web session ran the entire
close-validation gate chain, synced from the base branch, pushed — and then
died in the `pull-request` phase on `gh pr create` with `gh-exec: gh exited
with code 1` wrapping a raw HTTP 403. GitHub's GraphQL API is not reachable
from that session, and `gh` routes the whole pull-request surface through it.

That surface is six subcommands, and `lib/gh-exec.js` reaches every one of
them: `gh pr view`, `gh pr create`, `gh pr edit`, `gh pr merge`,
`gh pr update-branch` and `gh pr list`. They stand or fall together — there is
no degraded subset where a PR can still be opened, inspected or merged. So the
403 was not a phase-local failure that a later phase might have survived; it
was a fact about the session, knowable before the first gate ran, that the
operator paid roughly five minutes of gates to learn.

The message compounded it. `gh exited with code 1` names neither the cause nor
a remedy, and the remedy is not a retry — it is to run the close somewhere
else.

### Decision

**`gh-exec.js` gains a GraphQL reachability probe, and close runs it during
`init`.** One cheap authenticated read (`query{viewer{login}}`) classifies the
session into three verdicts:

| Verdict | Condition | Remedy the refusal names |
| --- | --- | --- |
| `available` | GraphQL answered | — the close proceeds unchanged |
| `unavailable` | HTTP 403 from the GraphQL endpoint | Re-run the close from a local session |
| `auth-failed` | No usable token — missing, expired, or under-scoped | Re-authenticate and re-run **here** |

The last two are deliberately not one verdict. They have opposite remedies,
and telling an unauthenticated operator to change sessions sends them to
reproduce the fault somewhere new.

Two properties bound the cost. On the happy path the probe is **one API read
and no behaviour change** — same phase order, same gates, same envelope
fields. And an *ambiguous* probe (a timeout, a connection reset, a novel `gh`
error) is **fail-open**: it reports `available` with a recorded
`probe-inconclusive` reason, because a failure that says nothing about
reachability must not trade a rare late block for a common early one.

A refusal returns rather than throws. The Story is flipped to
`agent::blocked`, a `friction` comment carries the blocker and the remedy, and
close emits a `blocked` terminal envelope at phase `init`, reusing the
`api-race-other` block class — the shared classifier's documented fallback for
a novel API condition — so the envelope validates against the shipped
`story-deliver-terminal.schema.json` with no schema change. The block class is
a bucket; the `reason` string is what names the fault.

### Alternatives considered

- **Migrate the `gh pr` surface to REST.** Deferred, deliberately, and this is
  the entry that records the deferral rather than leaving it to be
  rediscovered by the next operator who reads a 403. REST serves all six
  operations, so mandrel *could* land a Story from a web session. But it is
  twelve call sites across eight modules (`pull-request.js`, `auto-merge.js`,
  the two `confirm-merge` modules, `deliver-recover.js`,
  `pr-watch-with-update.js`, `single-story-confirm-merge.js`,
  `ledger-pr.js`), and the part that breaks is the part with no direct REST
  equivalent: **native auto-merge is a GraphQL mutation**
  (`enablePullRequestAutoMerge`). Replacing it means either a polled-merge
  fallback or giving up the arm, which is a delivery-model change, not a
  transport swap — precisely why it needs its own plan and its own decision.
- **Let the 403 surface where it happens, with a better message.** Rejected:
  a clearer message at the `pull-request` phase still bills the operator for
  the whole gate chain, the base-sync merge commit and a push first.
- **Probe more than GraphQL.** Rejected. One condition, one read. A general
  capability preflight is a standing tax on every close for faults nobody has
  observed.

### Consequences

- A close from a GraphQL-less session costs one API read instead of a full
  gate chain, a sync and a push, and says what to do about it.
- The `gh pr` surface stays on GraphQL, so mandrel still cannot land from such
  a session. That is now a named, recorded limitation with a written
  follow-up, not an unexplained 403.
- The block class `api-race-other` now covers a condition that is neither a
  race nor transient. The `reason` string carries the whole diagnosis, which
  is where a reader should be looking anyway.
- Every close pays one extra API read. If that ever matters, the probe is one
  function and one call site.

## ADR 20260917-5345: The multi-Story run is a script beat plus spawns and closes; the run ledger is the dispatch record

**Status:** Accepted
**Date:** 2026-09-17
**Surface:** `.agents/scripts/deliver-run.js`
**Story:** #5345

### Context

A multi-Story `/mandrel-deliver` run was a hand-driven protocol over
`stories-wave-tick.js`. The session looped the tick, and carried four separate
pieces of bookkeeping between beats:

1. `--dispatched` — an append-only list of every id spawned this run, supplied
   by the session because live state cannot report a Story dispatched moments
   ago. Append-only meant *omitting* an id was the only way to get it wrong,
   and the cost of getting it wrong was a second worker joining the first on a
   live branch and worktree.
2. A pasted `node --input-type=module -e` block that imported
   `buildDispatchChecklist` and `parse` to produce each worker's
   `checklistPath`.
3. The dispatch prompt's contents — id, `workCwd` conventions, docs digest
   path, checklist path, change-set discipline — recomposed per spawn.
4. `--merge-watch-mode async` on every close, because close sees one Story and
   cannot see run topology.

Each is a transcription risk of exactly the kind
[`20260912-5313`](#adr-20260912-5313-the-delivery-diet--deliver-time-knobs-bound-by-risk-not-by-count-and-scripts-read-ground-truth)
retired elsewhere by replacing a hand-carried import block with
`ceremony-derive.js`. The pasted snippet was also **wrong**: `parse` returns
`{ body, warnings, info }`, and destructuring `changes` / `references` off the
top level yields `undefined`, so every checklist it built was built from an
empty footprint.

### Decision

`deliver-run.js` owns one beat of a multi-Story run, and the run's prose is
reduced to: run the beat, spawn one `story-worker` per `ready[]` entry with
that entry's prompt file, run each `close[]` command as hand-offs arrive,
repeat until the envelope reports the run `done`.

**The run ledger is the dispatch record.** `<tempRoot>/run-<id>/ledger.json`
records every id the beat hands out, and the next beat reads it back and seeds
the tick with it. `--dispatched` is not removed from the tick — it remains the
kernel's additive in-flight augmentation — it is simply no longer something a
human maintains. The run id is a stable digest of the Story id set, so every
beat of one run finds the same ledger and two concurrent runs never share one.
A missing or corrupt ledger costs one extra beat of the init window, never the
run: refusing the beat over a bookkeeping artifact would be the worse failure.

**Scheduling is untouched.** The ready set, the concurrency cap, the footprint
guard, the foreign-lease withholding and the exit-code contract (2 cycle, 3
wedged, 4 blocked) all still come from `runProbedStoriesWaveTick`. The beat is
a ledger, a prompt writer and a command renderer around it — deliberately not
a second scheduler, so the two ordering channels
[`20260828-5077f`](#adr-20260828-5077f-dependency-ordering-has-two-channels--declared-edges-and-the-delivery-time-footprint-guard)
records keep their single home.

**Run topology decides `--merge-watch-mode async`, at the one layer that knows
it.** The beat adds the flag when the run holds more than one Story and omits
it for a run of one; `single-story-close.js`'s own defaults are unchanged.

**A single-Story run is not this path.** `resolve-stories.js` still reports
`dispatchMode: "inline"` for a one-id run, and that run executes
`helpers/deliver-story.md` in-session with no beat, no ledger and no spawn.

### Alternatives considered

- **Keep the tick and fix the prose.** Rejected — the prose was already
  correct and was still transcribed wrongly; the snippet's `parse` defect
  survived in a documented, reviewed code block. Bookkeeping a human can skip
  is bookkeeping a human will eventually skip.
- **Make the tick itself write prompts and ledger.** Rejected — the tick is
  the scheduling kernel's adapter and is consumed in flag mode by tests and
  hand-driven runs. Side effects on disk belong in a caller, not in the
  planner.
- **Have the beat spawn the workers and run the closes itself.** Rejected —
  dispatch and the close tail are the host's, and a script that spawned agents
  would own a concurrency model the host already owns. The beat emits what to
  run; the session runs it.

### Consequences

- The session's per-beat state is a single command line. Nothing is carried
  between beats in the model's head, so a long run cannot silently degrade.
- Every checklist is now built from the footprint the Story actually declares,
  which is a behavioural fix, not only a tidy-up.
- `buildDispatchChecklist` gains its first production caller since
  Story #4627 wired it, and leaves the dead-exports production baseline.
- The beat's envelope is the one place an unfilled dispatch slot is explained:
  `withheld[]` folds the in-flight reservation and the beat-local guard into
  one list.

---

## ADR 20260917-5344: The light gate reads evidence only, and an escalation may continue in-session

**Status:** Accepted
**Date:** 2026-09-17
**Surface:** `.agents/scripts/lib/orchestration/light-suitability.js`
**Story:** #5344

### Context

`/deliver-light`'s prediction gate judged a prompt on six things. Two were
derived from the predicted paths — an `audit-rules.json` sensitive-path class,
and a migration paired with its consumers. Four were buckets the invoking agent
declared about its own request: `--kinds`, `--magnitude`, `--uncertainty`, and
a deployable span computed from the same declared footprint, all scored against
the framework constants `STORY_SHAPE_CEILINGS`.

[`20260912-5313`](#adr-20260912-5313-the-delivery-diet--deliver-time-knobs-bound-by-risk-not-by-count-and-scripts-read-ground-truth)
had already demoted those four from a gate to a `warnings[]` entry, on the
grounds that a declared footprint is a guess and the diff backstop bounds the
real change set. That left them deciding nothing while still costing the caller
four flags to fill in — and the caller supplying the axis was the caller asking
to proceed, so the measurement and its answer had a single author.

Separately, [`20260726-v2-story-collapse`](#adr-20260726-v2-story-collapse-story-only-ticket-model-one-plan-one-deliver-one-engine)-era
Story #4746 made an escalation end the **session**, not merely the light path,
on one mandrel-bench 2.13.0 light-arm observation: a run that read the
escalation and invoked `/mandrel-plan` in-session authored **one** Story against
that scenario's 3–5 contract, where a fresh session on the identical seed
authored **four**. The inference was that a session already framed as small work
under-decomposes.

### Decision

**The prediction gate keeps only what reads evidence.** The four declared axes,
`STORY_SHAPE_CEILINGS`, the four ceiling `SHAPE_CODES`, and the `warnings[]`
channel they produced are deleted. What remains at prediction time is the two
absolute risk rules, derived from the predicted paths, plus a ledgered verdict
that must carry a recorded reason. `LIGHT_DIFF_CEILINGS` in the diff backstop is
the only size block on the path, and it measures the actual committed diff.

**An escalation ends the light path, not the session.** The `escalated`
terminal envelope is unchanged — null `storyId`, three `created` booleans
pinned false, a `/mandrel-plan` `nextCommand`. What changes is that
`helpers/deliver-light.md` no longer bars running that command in the escalating
session: it instructs seeding `/mandrel-plan` with `escalation.reasons` and the
original prompt, and states outright that the light path refused the work, so
the planning pass does not start from the frame that produced the prompt. A
fresh session remains the stated safer default.

**The light-arm cell of mandrel-bench is the measurement that decides whether
the loosening stays.** If that cell's decomposition counts regress against the
fresh-session arm, the ban returns; the workflow's § Continuing into
`/mandrel-plan` carries that contract alongside the original observation.

### Alternatives considered

- **Keep the four axes as warnings.** Rejected — a warning nothing branches on
  is documentation with a flag attached, and the flags were four more chances
  for an unattended caller to get the invocation shape wrong.
- **Verify the declared axes instead of deleting them.** Rejected — the only
  available verification is the diff, which is what the backstop already reads.
  A second, earlier, weaker copy of that check buys nothing.
- **Keep the fresh-session ban.** Rejected as disproportionate to its evidence:
  one observation on one scenario, charged against every escalated prompt as a
  full cold boot — the session multiplication this path exists to remove. The
  finding is preserved, with a named cell to re-decide it.

### Consequences

- A prompt whose predicted footprint spans two deployables, or declares itself
  substantial, now proceeds light and is bounded by the backstop rather than
  turned away at the door.
- An un-waivable risk rule and an un-ledgered verdict are the only
  prediction-time refusals, so an escalation always names something no
  re-slicing can fix.
- In-session planning after an escalation is a supported path with a seeding
  contract, which means its failure mode is now observable in the bench rather
  than prevented by prohibition.
- `deliver-light.js` rejects `--kinds`, `--magnitude`, `--uncertainty` and
  `--route` as unknown flags — a consumer invocation carrying one fails loudly
  instead of being silently ignored.

---

## ADR 20260917-5343: The delivering worker owns its acceptance verdict, and a recorded verdict buys one rerun

**Status:** Accepted
**Date:** 2026-09-17
**Deciders:** @dsj1984
**Surface:** `.agents/scripts/lib/orchestration/ceremony-routing.js`
**Story:** #5343

### Context

Four costs in the delivery path were each paid on **every** run to buy
something only some runs needed.

**A second full-context boot per Story.** `ceremonyProfile: standard` routed
the acceptance verdict to a fresh maker-blind critic whenever the diff touched
a sensitive path in `audit-rules.json`, and the fresh critic re-paid a role
boot, re-read the change set it was handed, and re-ran `verify[]`. The
isolation it bought was real in principle; in practice a frontier-model worker
scoring its own `acceptance[]` items against the `verify[]` output it had just
produced reached the same verdict, and the gate — `acceptance-eval.js` — was
the deterministic scorer either way.

**A cluster protocol with no fan-out left to coordinate.** The verdict used to
be split into clusters, dispatched in parallel, merged by `index`, and scored
in one gate call, with a cluster-unique verdict path so siblings could not
clobber each other. Story #5313 had already made the gate read the Story's own
`acceptance[]` count and reject a partial verdict, so the merge contract was
the only thing the cluster rules still protected — a protocol whose whole
purpose was arithmetic about itself.

**An audit roster nobody asked for.** Every N>1 epilogue selected cross-Story
audit lenses and posted `plan-run-audit-roster` with a MUST that the host
dispatch one `auditor` sub-agent per lens. The sweep is valuable when someone
is going to read it; on a run delivered for its own sake it spent the host's
sub-agent budget on findings nothing consumed.

**Two comments restating the run's own envelope.** Persist posted a
`story-plan-state` checkpoint on every Story *and* a primary-only
`plan-summary`, so the operator's instructions lived on a different marker from
the state — and on a different ticket from four Stories out of five. Init
posted `story-init`, whose every field its envelope already carried on stdout
and on disk.

Separately, `ci-remediation.md`'s no-rerun rule had one shape it could not
resolve. A `capacity` or `unreproducible-tier` verdict means the failure is a
proven property of the *environment*: there is no fix at source, so the branch
can never move its head SHA, and the watcher's same-SHA guard blocked the
delivery until a human cleared it by hand.

### Decision

**The profile is the whole ceremony decision.** `resolveCeremonyForRisk` reads
`delivery.routing.ceremonyProfile` and nothing else: `minimal` and `standard`
resolve `verdictOwner: inline-self-eval`, `strict` resolves `fresh-critic`.
The derived change level is still computed and still printed by
`ceremony-derive.js`, because **review depth** reads it and still resolves
`deep` for any sensitive class — that decision is untouched. What changed is
which of the two decisions the level feeds.

**One verdict file per Story, scored in one gate call.** The cluster dispatch,
the merge-by-index step and the cluster-unique verdict path are deleted from
`acceptance-self-eval.md`, `agents/acceptance-critic.md`, `deliver-digest.md`
§ 4 and the Step 1a reference. `acceptance-eval.js`, the verdict schema and
`maxRounds` are unchanged, and the gate still refuses a verdict whose
`criteria[]` length differs from `acceptance[]`. The `acceptance-critic` role
context stays: it is the `strict` profile's owner.

**The audit roster is opt-in.** `plan-run-epilogue.js --audit-roster`
enumerates the step; a default run posts no roster comment and spawns no
auditors. The operator asks for it, as for the pre-mortem plan critic.

**One comment per Story from persist, none from init.** `writeCheckpointV2`
appends the plan summary — story set, delivery order, deliver command — below
the checkpoint's JSON fence, so every Story carries both on one marker and the
`plan-summary` type is retired. `single-story-init.js` posts nothing; its
envelope is on stdout and at
`<tempRoot>/orchestration/story-init-result-<id>.log`, `deliver-recover.js`
already classifies state from labels, the PR probe and disk artifacts, and the
run-scoped config pin close compares against moves to that envelope
(`story-init-envelope.js`).

**One rerun, earned by the filing.** Once `file-ci-gap.js` has filed a
`capacity` or `unreproducible-tier` verdict, it stamps a `rerunAllowance` on
the CI digest keyed to the head SHA the red was recorded against. The
watcher admits exactly one same-SHA green carrying that allowance, retires the
digest — which spends it — and still blocks every other same-SHA green. A
second red writes a fresh digest carrying none, so it routes to Option 1.
`pre-existing` earns no allowance: it reproduces on `main`, so it names a real
defect a rerun cannot remove.

### Alternatives considered

- **Keep the fresh critic for sensitive diffs.** Rejected — sensitivity is
  evidence about *review depth*, which still escalates on it. Spending a second
  boot on the acceptance verdict as well conflated "this change deserves closer
  reading" with "the maker cannot be trusted to read its own criteria", and
  only the first is what the sensitive-path manifest measures.
- **Keep clusters for Stories above N acceptance criteria.** Rejected — the
  ceiling that would have justified it was arithmetic about the protocol, not
  about the work. A Story whose criteria genuinely exceed one pass's attention
  is a Story that should have been sliced.
- **Default the audit roster on, with a `--no-audit-roster` opt-out.** Rejected
  — the default is what runs unattended, and an unread roster is exactly the
  cost this Story is removing. An opt-out also reads as "someone decided you
  need this", which is the opposite of the pre-mortem critic's contract.
- **Keep the `story-init` comment as a legacy read for the config pin.**
  Rejected — a dual read would have kept a write alive to serve a case the
  envelope answers with equal authority, and the envelope is written by the
  same process, in the same run, that seeds the branch. A missing pin already
  degrades loudly rather than refusing.
- **Admit the rerun on the verdict alone, without a filing.** Rejected — an
  unfiled verdict is a claim, and `capacity` is precisely the verdict a green
  on re-run tempts an agent to assert. Requiring the filing makes the claim
  auditable and routes the real fault to whoever owns it.

BREAKING CHANGE: under `delivery.routing.ceremonyProfile` `standard` the
acceptance verdict is authored inline; set `strict` to keep a fresh-context
critic. `plan-run-epilogue.js` runs the audit roster only with
`--audit-roster`.

### Consequences

- A `standard`-profile Story spends one acceptance pass, not two. A consumer
  that wants maker-blind isolation sets `strict`, which is now the only
  profile that spawns a critic.
- Review depth is the surface sensitivity escalates. An audit reading
  `ceremony-routing.js` for the sensitive-path response will find nothing —
  `review-depth.js` is where it lives.
- A multi-Story run no longer produces an audit roster unless asked, so a host
  that walked the roster automatically now walks nothing by default.
- A Story carries one persist comment and no init comment. Tooling that read
  `plan-summary`, or the `story-init` receipt, reads `story-plan-state` and the
  init envelope instead; the `story-init` type stays in the comment-type enum
  only so an older ticket that still carries one is readable.
- A capacity-blocked delivery can now reach green without an operator — once,
  and only after it has filed the intake issue that names who owns the fault.

## ADR 20260917-5342: The authoring contract is the outcome — persist derives what it can, and warns where it cannot

**Status:** Accepted
**Date:** 2026-09-17
**Deciders:** @dsj1984
**Surface:** `.agents/scripts/lib/orchestration/plan-persist/run-plan-persist.js`
**Story:** #5342

### Context

Planning still asked the author for things the run could work out, and refused
shapes something downstream already caught.

Four accretions had that shape. **Two commands where one would do:** a persist
had to be invoked twice — once `--dry-run`, once for real — unless the operator
remembered `--chain-on-clean`, and `plan-context.js` had an optional `--out`
that every documented invocation passed, because a run without it silently lost
its `--tickets` source ids and the `stories.template.json` skeleton. **A
derivable formality:** every `changes[]` bullet carried an `assumption` that
persist re-probed against the base branch anyway — Story #5312 had already
built the repair that infers it. **A refusal with an enforcement point
elsewhere:** the `validateAcceptanceSubjectPrefix` gate scanned acceptance
items for `Commit subject begins with '<prefix>:'` and rejected a
non-Conventional-Commits prefix, while the `commit-msg` hook and
`normalize-pr-title.js` are what actually stop a bad subject. **Refusals that
cost a round-trip to answer a question the run knew:** an empty `verify[]`, and
a `--tickets` source id no Story's `supersedes[]` claimed.

### Decision

**Persist is one command.** `plan-persist.js` with neither `--dry-run` nor
`--chain-on-clean` runs every dry-run gate and, on a clean list, persists in
the same invocation. `--dry-run` still creates nothing and is how a validate-only
run is asked for; `--chain-on-clean` is kept as a no-op alias so existing
call-sites keep working. `plan-context.js` without `--out` writes the envelope
and `stories.template.json` under `<tempRoot>/plan-<slug>/` and prints the
digest, so the artifacts persist auto-discovers always exist.

**Bare paths in `changes[]`.** An entry may be a bare path string; persist
derives the assumption by probing the base branch — present is a
`refactors-existing`, absent a `creates` — and reports each derivation on the
dry-run's repair list. The object form still parses, and `deletes` stays
explicit: a bare path cannot express a removal, and a `deletes` naming a path
absent at base is still refused.

**Warnings where only the run can be right; refusals where only the author
can.** Hard: a body that does not parse, an empty `acceptance[]`, a non-Story
ticket, an unknown or cyclic `depends_on`, the same-wave collision refusal, a
supersede claim on a non-source id or one claimed twice, and the `deletes`
probe. Warned: an empty `verify[]`, and a source id no Story claimed — which is
assigned to the primary Story, because the plan is replacing it either way and
only the bookkeeping was open. The subject-prefix validator and its
allowed-types set are deleted outright.

**The author prompt states the rule once and names where the contract lives.**
The UI/TESTID section moves to `.agents/skills/stack/qa/playwright/SKILL.md` —
the skill a UI Story already engages — and the prompt points at it in one
sentence. The BRAND/COPY mandated phrasing is deleted, leaving one sentence
citing `docs/style-guide.md` when it exists.

### Alternatives considered

- **Keep `--dry-run` mandatory as a separate invocation.** Rejected — a clean
  dry-run has paid for every deterministic refusal, so the second invocation
  discovers nothing but network failure. The reviewable artifact is the warning
  list, which the chained run prints all the same.
- **Keep `changes[]` object-only and lean on the repair.** Rejected — the
  repair already rewrote the bullet and reported it, so the object form was a
  formality the author paid for and the run overwrote. Asking for the shape the
  run derives teaches the author that the declaration is authoritative when it
  is not.
- **Keep the subject-prefix gate as a warning.** Rejected — it scanned prose
  for a phrasing no current prompt emits, and the two real enforcement points
  fire on the commit and the PR title regardless of what an acceptance item
  says.
- **Refuse an unclaimed source id at N>1 only.** Rejected — the partial-map
  case the refusal existed for is exactly the case an authored map states, and
  the default assignment is reported, so an operator who meant something else
  sees it on the same list they already read.

### Consequences

- A plan reaches the tracker in one persist invocation, and the warning list is
  the review it used to take a second round-trip to deliver.
- An author writes paths, not assumptions. The derivation is the base-branch
  probe — strictly more authoritative than the working-tree guess the template
  used to pre-resolve.
- A Story can now be filed with no `verify[]`. The acceptance critic then has
  no mechanical evidence to read, which the warning says; the close gate chain
  runs either way.
- `assertSupersedePartition` is now `resolveSupersedePartition` and returns
  warnings, so a caller that treated a throw as the only outcome must read the
  return value.
- The rendered `systemPrompts.story` is shorter by two sections, and the testid
  contract now lives beside the runner that enforces it.

## ADR 20260917-5341: One home per delivery rule, and the unattended follow-up filer is opt-in

**Status:** Accepted
**Date:** 2026-09-17
**Deciders:** @dsj1984
**Surface:** `.agents/workflows/helpers/deliver-digest.md`
**Story:** #5341

### Context

Three unrelated accretions had the same shape — a rule restated until the
copies disagreed, or a channel kept alive by its defaults rather than its
output.

The **credited suite run** was stated in four places
(`helpers/deliver-digest.md` § 5, `helpers/deliver-story.md` Step 2.5,
`agents/story-worker.md`, `helpers/deliver-story-reference.md`) and the
lint/typecheck **evidence-share** in three more. Story #5324 had already had to
patch the same sentence in two of them; a fifth copy is a fifth place for the
next correction to miss.

The **`Epic: #N` footer** — the v1 parent-link shape — was refused in seven
documents and enforced in exactly one, `resolve-stories.js`. Seven statements
of a refusal are seven chances to describe it wrongly, and none of them is what
actually stops the ticket.

The **`sibling-coherence` epilogue step** re-read every Story body in an N>1
run to post a `plan-run-sibling-coherence` comment. Nothing read it back: no
script, no workflow step, no gate.

The **feedback loop's auto-filers** (`delivery.feedbackLoop.retroProposals`,
`delivery.feedbackLoop.auditResultsAutoFile`) defaulted to on, and the
`follow-ups` roll-up comment was posted whether or not anything was filed. The
measured output of that channel: Story #5324's roll-up carried 116 signals and
filed nothing, and issues #4653, #4833, #4834 and #4836 are filings that were
false or leaked from test fixtures.

### Decision

**One home per rule.** The credited suite run is stated in
`helpers/deliver-digest.md` § 5 and nowhere else; the spine, the worker boot
context, the reference and the self-eval helper each point at it in one line.
The evidence-share instruction is removed from every workflow and agent file —
close runs its own scoped `lint` and `typecheck` gates, and the short-circuit
in `close-validation/runner.js` still honours any evidence that happens to
exist. The mechanism (`evidence-gate.js`, `lib/test-run-credit.js`) is
unchanged; only the number of documents describing it moved.

**A refusal is stated where it is enforced.** The `Epic: #N` check stays as the
hard error in `resolve-stories.js`. The seven prose sites drop the sentence.

**`sibling-coherence` is deleted**, along with its comment kind. The epilogue
runs `audit-roster`, `follow-up-rollup` and `epic-close`.

**The auto-filers become opt-in.** Both toggles default to `false`, and the
`follow-ups` comment is posted only when the run filed at least one issue;
otherwise the rendered roll-up is written to the run artifacts under the temp
root, where it is still readable and no longer annotating a ticket.

**BREAKING CHANGE:** `delivery.feedbackLoop.retroProposals` and
`delivery.feedbackLoop.auditResultsAutoFile` now default to `false`. A consumer
that relied on auto-filed follow-up issues sets both to `true` in
`.agentrc.json`.

### Alternatives considered

- **Keep the restatements and add a drift test.** Rejected — a test that pins
  five copies byte-for-byte makes every wording change a five-file edit, which
  is the cost the duplication already imposes, now enforced.
- **Keep `sibling-coherence` and find it a reader.** Rejected — the findings it
  produced (a missing `## Acceptance`, a duplicated `## Spec`) are plan-time
  defects, and `/mandrel-plan` already gates both at authoring time.
- **Keep the auto-filers on and raise the recurrence threshold.** Rejected —
  the threshold was not the failure. A roll-up carrying 116 signals and filing
  nothing is a corpus problem, and the fixture-leaked filings are a routing
  one; neither is repaired by asking for more occurrences.
- **Drop the roll-up entirely when nothing is filed.** Rejected — the roll-up
  is the record of what the run saw, and a zero-filing run is exactly when
  somebody may want to know why. It is relocated, not discarded.

### Consequences

- A correction to the credited-run rule is a one-file edit, and a worker that
  needs the invocation follows one pointer to get it.
- `resolve-stories.js` becomes the only thing that can be wrong about the
  `Epic: #N` refusal, and it is also the thing that performs it.
- A consumer upgrading past this Story stops seeing auto-filed follow-ups
  until it opts in — the breaking change the footer above names.
- A `follow-ups` comment on a ticket now means something was filed, which is
  what makes it worth reading.

## ADR 20260917-5340: Resident-context measurements are reports; the always-loaded closure is the one gate

**Status:** Accepted
**Date:** 2026-09-17
**Deciders:** @dsj1984
**Surface:** `.agents/scripts/check-context-budget.js`
**Story:** #5340

### Context

Two ratchets guarded the byte cost of workflow prose, and both failed on a
**rise**: `check-context-budget.js` reddened when the `workflow` mandatory
closure grew past its recorded total plus tolerance, and
`check-workflow-citations.js` reddened when the issue-reference count across
`.agents/workflows/**` rose above `baselines/workflow-citations.json`. Two
more guarded individual files: the per-file 8 KB agent-boot ceiling in
`check-context-budget.js`, and the spine ceiling with its 256-byte
minimum-headroom floor in `tests/bootstrap/workflow-spine-budget.test.js`.

Together they made a prose edit cost more than the prose. A one-line fix to a
contract had to be paid for with an unrelated trim in the same commit, or with
a hand-run `--update` that reads as an unexplained baseline churn in the diff;
`20260912-5313` records the context-budget ratchet going red on a *trim*, and
`tests/bootstrap/story-worker-dispatch-guidance.test.js` records a guard file
rewritten because the boot context sat 250 bytes under its ceiling.

The result is visible in the tree. `helpers/deliver-reference.md` still
described a prose scrape and a `scraped-overlap` collision class that
`stories-wave-tick.js` retired in Story #5313. `helpers/deliver-story-reference
.md` still described a lite route with a machine-readable `preserves` field
retired in Story #5312, and named a `status: "done"` terminal the shipped
schema calls `landed`. Each of those sections was cheaper to leave wrong than
to fix, which is the failure mode: a ceiling that makes documentation
unaffordable buys stale documentation, not a smaller context.

### Decision

**Demote the workflow prose ratchets to reports.** The `workflow` and
`mandatoryRead` tiers of `check-context-budget.js` are measured, recorded and
printed — with a `~` marker and a "reported, never gated" suffix so a reader
never has to cross-reference a constant to know whether a line broke the
build — and never fail the command.
`check-workflow-citations.js` prints the per-file count and always exits 0;
`baselines/workflow-citations.json` is deleted, and the command reads no
baseline at all.

**Delete the per-file ceilings outright.** The 8 KB agent-boot ceiling, the
row-vs-tree drift gate that kept its headroom rows honest, and
`tests/bootstrap/workflow-spine-budget.test.js` with its ceiling and 256-byte
headroom floor are gone. Nothing enforces a per-file ceiling or a minimum
headroom on a workflow or an agent file. Role-def sizes are still measured and
printed.

**The always-loaded gate is the one that stays.** `check-context-budget.js`
still exits 1 when the `alwaysLoaded` tier exceeds its recorded total plus the
committed `toleranceBytes`, and when a recorded `alwaysLoaded` row names a
path the tree no longer carries. That tier is the entry-doc `@`-import closure (`AGENTS.md`, or `CLAUDE.md`
when present) every session and every subagent spawn re-pays unconditionally, so
growth there is a tax nobody opted into — unlike a workflow file, which is
read only by the sessions that invoke it. The Story #5313 write-back seam is
unchanged: a shrink is reported and committed back on the Story branch.

**Keep measuring.** Both commands stay wired into CI's `baselines` job,
`.husky/pre-push`, `npm run verify` and the `package.json` scripts. The
resident-context number is worth seeing on every change; what is removed is
its power to refuse a commit. `check-workflow-citations.js` joins the `verify`
mirror it had been exempted from, because the reason for the exemption — its
test re-ran the same ratchet — went with the ratchet.

This supersedes the `workflow`-tier and spine-budget clauses of
[`20260912-5313`](#adr-20260912-5313-the-delivery-diet--deliver-time-knobs-bound-by-risk-not-by-count-and-scripts-read-ground-truth)
and the ratchet clause of `20260821-4872`, which survives only as a citation
inside that entry.

### Consequences

- A green `check-context-budget.js` or `check-workflow-citations.js` is no
  longer evidence that the workflow numbers held. The output is the evidence;
  `known-tooling-behavior.md` entry 2 says so.
- Nothing stops workflow prose re-accumulating, by design. The counter-measure
  is the report plus review, not a build failure — a ratchet that makes the
  fix unaffordable protects the number and loses the document.
- The three stale reference sections this Story deletes are the debt the
  ratchets bought. Removing the ratchets is what makes the cuts that follow
  cheap enough to be worth making.

## ADR 20260912-5313: The delivery diet — deliver-time knobs bound by risk, not by count, and scripts read ground truth

**Status:** Accepted in part — its context-budget clause is superseded for the
`workflow` tier by [`20260917-5340`](#adr-20260917-5340-resident-context-measurements-are-reports-the-always-loaded-closure-is-the-one-gate), which also retires the
`20260821-4872` shrink-fails clause this entry only cites. Every other clause
stands, including the write-back seam and the always-loaded ratchet.
**Date:** 2026-09-12
**Deciders:** @dsj1984
**Surface:** `.agents/scripts/ceremony-derive.js`
**Story:** #5313

### Context

The deliver side had the same shape the planning diet (`20260912-5312`)
removed from the plan side: knobs that bounded execution by a count rather
than by a risk signal, and ceremonies the worker held in context as
hand-carried incantations. A maker-checker sampling floor forced a fixed
fraction of low-risk clusters through a fresh critic by cluster-index
stride; a hard ceiling and a floor-of-one clamp made `maxRounds: 0`
unsayable; an auto-fix file-count ceiling and a set of friction-signal
thresholds were configured and read by nothing that changed an outcome; a
`cyclomaticMustFix` key tuned a ratchet whose only correct value was its
default. The digest handed the worker a three-module import block to derive
ceremony, a paragraph explaining which of two suite invocations earned close
credit and in what order to push around it, and a `--expected-criteria`
count it had already read off the Story. The light path stopped on any
predicted shape past a ceiling and grew an answer flag to get past its own
question. The footprint guard scraped Story prose for paths and spent three
narrowing passes teaching the scrape what a path is not. The context-budget
ratchet went red on a trim.

### Decision

**Remove every deliver-time knob that bounds by count**, behind a 2.57.0
migration step and a `BREAKING CHANGE:` footer:
`delivery.routing.freshCriticSampleRate`, `delivery.codeReview.maxFixScopeFiles`,
`delivery.signals`, `delivery.quality.codingGuardrails.cyclomaticMustFix`,
and the `ACCEPTANCE_EVAL_MAX_ROUNDS_CEILING` / floor-of-one clamp. The
standard profile routes a high or null derived level to a fresh critic and
a low level inline; `maxRounds: 0` scores once; the cyclomatic ratchet keeps
a fixed ceiling of 12 and `cyclomaticFlag` is advisory.

**Script the ceremony derivation.** `ceremony-derive.js` computes the change
set once, derives the level and classes, resolves the ceremony and prints
one JSON object; the digest, the self-eval helper and the story-worker
context cite it and carry no import block.

**Let the runner earn the credit.** A green bare `npm test` on a Story
branch deposits the `test` evidence close reads, keyed on the tree; close
registers the gate as credited beside the coverage capture, which still
runs when the CRAP gate needs an artifact. The capture stamp stays an
artifact claim and is never written by a bare run.

**Make the gate read the count.** `acceptance-eval.js` reads the Story's
`acceptance[]` count itself; an inline-owned verdict is one file scored in
one call, and the cluster merge applies to fresh critics only.

**Warn on the predicted shape; block on the diff.** The light path proceeds
on any predicted shape with a `warnings[]` entry naming the exceeded axis;
`LIGHT_DIFF_CEILINGS` is the only size block and a sensitive-path footprint
still escalates. `ask-operator` and `--operator-proceed-light` are gone.

**Read the footprint off the declaration.** The dispatch guard compares
declared `changes[]` only; the prose scrape, the `scraped-overlap` class and
the per-path attribution are removed.

**Lock a context-budget gain in without a red gate.** A gated tier below
its recorded total passes, and the close's pre-gate write-back seam rewrites
the lower total into `baselines/context-budget.json` on the Story branch.
This reverses `20260821-4872`'s shrink-fails clause by design; growth past
tolerance and an unbacked row still fail.

### Consequences

- The only remaining deliver-time bounds are risk-derived (the sensitive-path
  level, `LIGHT_DIFF_CEILINGS`, the close gates) or explicit operator budgets
  (`maxRounds`, `maxFixAttempts`, timeouts). No knob fires on a count.
- Two Stories whose prose names the same path co-dispatch; what a Story
  edits beyond its declaration is the close-time merge's business.
- The write-back runs on the Story branch ahead of the gates rather than in
  the post-land tail, because the Story branch → PR → `main` path is the
  only sanctioned landing; a post-land write would commit to the base
  branch directly.

## ADR 20260912-5312: The planning diet — a Story is as large and as loosely prescribed as the work needs

**Status:** Accepted
**Date:** 2026-09-12
**Deciders:** @dsj1984
**Surface:** `.agents/scripts/lib/orchestration/plan-persist/run-plan-persist.js`
**Story:** #5312

### Context

The plan-time limit surface had accreted a numeric backstop for every
judgment the authoring model already makes: an authored-token capacity
ceiling with a `wide` declaration to lift it, a Spec word budget and a Spec
token budget, a `maxTickets` reviewability budget with an override flag, a
consolidation critic gated on a Delivery Slicing table no Story carries, a
plan-side lite claim with a persist shape backstop and a `route::lite` hint,
a verify tier suffix with a repair pass, `reason_to_exist` and `wide` meta
fields, and four prose lints. Measured against the Stories that actually
landed, none of the ceilings ever refused accepted work, the soft findings
fired often enough to be ignored, and the footprint probes refused plans
whose only defect was a sketch the deliverer was free to revise anyway. The
net effect was the opposite of the intent: the planner enumerated and proved
a file footprint and encoded "done" as grep-shaped probes, which is what kept
Stories small and prescriptive.

### Decision

**Delete every plan-time limit that never fires on real work, duplicates the
model's judgment, or guards a consumer that no longer exists.** The
constants, findings, flags, meta fields and lints named in Story #5312's
Spec are gone in one contract cutover, with the ten `planning.*` keys that
configured them retired behind a 2.57.0 migration step and a
`BREAKING CHANGE:` footer.

**The persist gates that remain are hard only where nothing can act
otherwise**: the body parses, every ticket is a Story, `acceptance[]` and
`verify[]` are non-empty, `depends_on` resolves acyclically, the supersede
partition holds, no same-wave pair collides in an N>1 draft (Story #5332 —
see the amendment below), no acceptance item prescribes a forbidden
commit-subject prefix, and a `deletes` names a path present at base.
**Everything else is a warning the dry-run lists** — a `creates` or
`refactors-existing` the base branch disagrees with, a goal, acceptance or
verify path absent at base, an open question in a body — and the dry-run
**repairs** the two mechanical `changes[]` formalities (a plain-string bullet,
a trailing parenthetical) by probing base rather than refusing on them. The
two envelope byte caps truncate with a `truncated` note instead of exiting
non-zero.

**The author prompt renders from the draft's Story count.** The N=1 core
carries the body schema, the contract-level Spec rule and acceptance defined
as outcomes a PR reviewer can confirm from the diff and the verify output,
with `verify[]` carrying the mechanical checks; the delivery-schedule
simulation renders only for a draft that splits. `/mandrel-plan`'s Gate #1 stops for the sharpened intent
and HITL unknowns only, the pre-mortem critic runs when the operator asks,
and `--chain-on-clean` applies to any plan.

**What deliberately survives:** `deriveStoryShape` and
`resolveStoryDispatchMode` for the deliver side, the `shared-editor` finding
in the plan summary, the subject-prefix validator, the cycle and
unknown-dependency checks, and every close gate — the diet is plan-time only,
and nothing about how a Story lands changed.

**Amendment (Story #5332) — the acceptance partition is substituted, not
merely dropped.** This entry's survivor list above kept
`assertAcceptancePartition` as the deterministic guardrail on the
default-single policy. It could not hold it: it refused only byte-identical
acceptance text across siblings, a shape model output does not produce, and
the measured result was a plan of 18 Stories whose own summary comment
recorded 39 shared files across 14 same-wave Stories — the plan refuting its
own parallelism claim after persist, with nothing acting on it. The guardrail
is now the **dispatcher's own predicate**: `predictWaveSerialisation` runs
`detectCollision` pairwise ahead of the first `createIssue`, and any
same-wave colliding pair in an N>1 draft is refused, naming the pair, its
paths and the remedy. The partition validator, its test and the
`--plan-acceptance` coverage manifest it fed are deleted; N=1 can never trip
the replacement. The three-to-six acceptance band this entry recorded above
is deleted with it — an acceptance count was never a sizing signal, and
stated as a band it read as one.

### Consequences

- The file-assumption row of
  [`20260610-planning-determinism-dispositions`](#adr-20260610-planning-determinism-dispositions-per-layer-dispositions-for-the-deterministic-planning-proxies)
  is superseded by this entry: the git probes are kept as a **warning**
  surface, and the `maxTickets` reviewability budget it kept beside them is
  deleted. The structural validation that row also kept (hierarchy, cycles,
  dependency resolution) still governs.
- A consumer whose `.agentrc.json` carries a retired `planning.*` key fails
  validation on upgrade until `mandrel update` runs the 2.57.0 step; the
  `BREAKING CHANGE:` footer names the keys.
- A Story may now be broad, long-Spec'd and loosely footprinted on purpose.
  The measurement that replaces the deleted ceilings is the acceptance
  self-eval at delivery, which scores the landed diff against outcomes rather
  than the plan against a number.

## ADR 20260911-5300: Follow-up ownership is three buckets, and an unroutable bucket is an outcome, not a fallback

**Status:** Accepted
**Date:** 2026-09-11
**Deciders:** @dsj1984
**Surface:** `.agents/scripts/lib/github/framework-repo.js`
**Story:** #5300

### Context

Routing resolved a framework-tagged item with
`frameworkRepo ? frameworkRepo : currentRepo`, so an unset key filed
framework-owned work into the **consumer's** tracker while the retro claimed
otherwise — invisible here, where the two repos coincide. A real CI-gap filing
showed the rest: its root cause split across consumer helpers, a shared base
config and the runner host, and only two of the three had anywhere to go.

### Decision

**Three buckets.** `consumer` (`github.owner`/`repo`), `framework`
(`github.followUpRepos.framework`, defaulted to the mirror), `platform`
(`github.followUpRepos.platform`, **no default** — nothing can guess a shared
repo). `meta::platform-gap` mirrors the third so a filing's label and its
destination cannot disagree.

**An unresolvable bucket is never re-pointed.** `routeOwnership` returns
`routable: false` plus the `missingKey` that fixes it, and each caller says so
out loud: the CI-gap filer files locally with `unroutable` and that key in its
`## Routing` block; the graduators defer and name it. No caller may pick a
plausible repo quietly.

**Cross-repo writes are attempted, then degraded** — a refused write files
locally recording `deferred to <slug>` and the refusal, where demanding a
write-scoped token up front would lose the evidence entirely.

### Consequences

`github.frameworkRepo` is retired: read but rejected by the closed schema, it
never validated, so there is nothing to migrate.

## ADR 20260906-5160a: Why the CI verdict set carries capacity and unreproducible-tier

**Status:** Accepted
**Date:** 2026-09-06
**Deciders:** @dsj1984
**Surface:** `.agents/rules/ci-remediation.md`
**Story:** #5160

### Context

`ci-remediation.md` opens with "a red check is a defect until proven
otherwise", and for most of its life offered exactly two verdicts —
`defect-in-diff` and `pre-existing`. Two failure shapes fit neither, and the
rule carried a paragraph of rationale under each of the verdicts later added
for them. That prose is a decision record living in an always-cited rule: it
explains *why the verdict set is what it is*, which a triaging agent never
needs at the moment it is classifying a red check. Story #5160 moved it here
so the rule states its contract once and nothing else.

### Decision

The verdict set is four, not two, and the two additions exist for a stated
reason recorded here rather than in the rule.

**`capacity`.** A job can fail because the runner ran out of something. The
honest reading of "a defect until proven otherwise" is that capacity failures
are the *otherwise* — but with no verdict for them the only shapes on offer
were "fix the diff" (impossible) and "it's flaky, re-run it" (forbidden), so
the rule got broken rather than followed. Naming the verdict removes the
incentive to launder a capacity failure as a rerun.

**`unreproducible-tier`.** This is the same structural hole one step earlier
in the loop: a tier the sandbox cannot host at all. Without the verdict the
honest reading is `flaky`, which routes to fix-at-source — and fix-at-source
requires reproducing the failure, the one thing that cannot be done. The agent
then spends the full timebox rediscovering that before escalating anyway, and
any fix it does author is written blind against a tier it never ran.

Both verdicts carry a proof obligation, stated in the rule: a green on re-run
never establishes `capacity`, and "the suite did not run for me" never
establishes `unreproducible-tier`. Neither licenses a re-run of a failed job.

### Alternatives considered

- **Keep the two-verdict set.** Rejected — it was the state that produced the
  laundering, and a rule agents route around is worse than one that names the
  case.
- **Leave the rationale inline in the rule.** Rejected — the rule is read at
  triage time, where the *why* is dead weight; the decision belongs in the log
  that is read when the verdict set is next questioned.

### Consequences

- `ci-remediation.md` states the verdict table, the two proof obligations, and
  the escalation paths, with no argument for its own shape.
- A future proposal to collapse the verdict set has a recorded reason to
  answer instead of rediscovering the hole.

## ADR 20260906-5160b: The `baseline-refresh:` subject token is the canonical refresh marker

**Status:** Accepted
**Date:** 2026-09-06
**Deciders:** @dsj1984
**Surface:** `.agents/scripts/lib/orchestration/check-baselines/phases/refresh-ack.js`
**Story:** #5160

*(Amended, Story #6255: this entry first named a `baseline-refresh: true` body
trailer as the marker and rejected a subject token. The gate never read the
body — `refresh-ack.js` matches `REFRESH_TAG` against the commit subject only —
so a refresh written to that prose was never acknowledged. The entry now
records the contract the code implements.)*

### Context

A baseline refresh commit needs two things: a subject `commitlint` accepts, and
a marker a program can key on. `check-baselines.js` is that program: its
refresh-acknowledgment phase reads the subjects of `<baseRef>..HEAD` commits
that touch a kind's baseline file and never reads a body.

### Decision

The marker is the substring `baseline-refresh:` in the commit **subject**,
placed after a Conventional-Commits type so commitlint still passes:
`chore(baselines): baseline-refresh: <kind> for <reason> (refs #<storyId>)`.
Every framework writeback (close's upward and ratchet-shrink writebacks, the
context-budget writeback, handoff's seat commit) already commits this shape.

A tagged commit acknowledges only the rows it itself rewrote, and only while
they have not drifted worse since; the acknowledgment is one-shot and leaves
with the range once the branch merges. A leading `baseline-refresh:` type
remains wrong — commitlint rejects it.

### Alternatives considered

- **A `baseline-refresh: true` body trailer.** Rejected — the gate would have
  to read bodies, and the skill prose that prescribed it had already drifted
  from the code it described. A contract test now ties the skill's example
  subject to `REFRESH_TAG`.
- **A leading `baseline-refresh:` subject type.** Rejected — the `commit-msg`
  hook rejects it, and `--no-verify` is forbidden.

### Consequences

- The `gates-and-baselines` skill states the subject contract, and
  `tests/contract/baseline-refresh-contract.test.js` fails when its example
  stops carrying the token the gate matches.
- `release-please` sees `chore(baselines):`, which keeps internal hygiene out
  of the user-facing changelog.

## ADR 20260905-5139: The container Epic, a grouping ticket with parent→child linkage only

**Status:** Accepted
**Date:** 2026-09-05
**Surface:** `.agents/scripts/lib/orchestration/epic-container.js`
**Supersedes (in part):**
[`20260726-v2-story-collapse`](#adr-20260726-v2-story-collapse-story-only-ticket-model-one-plan-one-deliver-one-engine)
— its "There is no `type::epic`" clause only.

### Context

`/mandrel-plan` can author more than one Story, and above two the operator is
left holding a loose id list with no durable grouping: nothing names the set,
nothing survives the session, and delivering it means retyping every id. The
`plan-run::<id>` label is filter metadata by design and deliberately not a
resolution input, so it cannot fill that role.

The obvious fix — bring back the Epic — is the one v1 got wrong. The v1 Epic
owned an `epic.yaml` spec, a wave DAG, an in-process runner, a dispatch
manifest, an `epic/<id>` integration branch and a command surface, and the
`20260726-v2-story-collapse` cutover deleted all of it for good reasons that
have not changed.

### Decision

**The Epic is a container and nothing else.** `type::epic` marks a ticket whose
body is a `## Goal` paragraph and a `- [ ] #N` child checklist. It carries no
`## Spec`, no `acceptance[]` / `verify[]`, and **never an `agent::*` label** —
that last absence is load-bearing, not incidental: it is what keeps a container
out of the bare `/mandrel-deliver` ready list and outside `lint-issue-body.js`,
which scopes itself to `type::story`. An Epic must carry no information a child
does not already carry; anything unique living there would be invisible to
every agent that actually delivers the work.

**Linkage runs parent→child only.** The Epic holds every edge — the body
checklist plus native GitHub sub-issue relations. Story bodies are untouched.
This is the whole reason the container can exist without reopening the v1
question: the `Epic: #N` footer stays retired and every refusal that reads it
still fires, so each Story remains independently deliverable and the delivery
engine stays Story-only. The cost is a child→parent scan when the epilogue
needs the parent, which is cheap because open Epics are few.

**The engine never learns what an Epic is.** `/mandrel-deliver <epicId>`
expands the id to its open child Stories *before* resolution; the DAG, the
ready set, the wave tick and the close tail all see an ordinary Story-id list.
Expansion is per id, so Epic and Story ids mix freely.

**One cascade, one direction.** The per-run epilogue closes an Epic once every
child is `agent::done`. Nothing else propagates: no child status roll-up, no
label inheritance, no reopening.

**Amended by Story #5155 — a container is joinable, not just creatable.** As
first shipped, an Epic could only be opened by the plan that created it: the
resume path re-adopts one whose fingerprint matches, but that fingerprint is
keyed on the exact child set, so a *later* plan extending the same body of work
never matched and had no way in. That made containers fragment one-per-plan,
which is the opposite of what a container is for.

`/mandrel-plan` therefore ranks every **open** Epic into `epicCandidates[]` and
offers adoption at Gate #3 **before** offering to create, at **any Story count**
— the three-Story threshold governs creation only, because "add this to the Epic
we started last week" is characteristically a one-Story plan. `plan-persist
--epic <id>` appends to the target's checklist idempotently and mirrors the
sub-issue edges.

Two constraints keep this inside the decision above rather than widening it.
**Linkage stays parent→child only** — adoption writes the Epic's body and edges,
never a Story's — so every `Epic: #N` refusal still fires and each Story remains
independently deliverable. And **only open Epics are adoptable**: a closed one is
a finished body of work, and reopening it from a plan would undo the one cascade
this ADR allows.

The same Story admits `#<id>` entries in `depends_on[]`, naming an existing open
Story as a blocker. That is a Story→Story edge, not a hierarchy edge, so it does
not touch the parent→child rule: it renders the `blocked by #N` footer and the
native `blocked_by` relation that sibling edges already produce, and the
delivery engine — which has always resolved foreign blockers from live state —
needs no change.

### Consequences

A sweep's Stories finally have a name and one id that delivers them, and
`/audit-to-stories` makes the container its default because a sweep is the
clearest case for one. The v1 tier does not come back with it — no integration
branch, no spec file, no decomposer, no execution payload at any level above
the Story.

The honest cost is a second ticket type to reason about, and the parent→child
asymmetry means an Epic can be orphaned by hand-editing its checklist. Both
were judged cheaper than reviving the footer, which would have required
reversing the refusal in five places and re-admitting v1 tickets to the
delivery path.

## ADR 20260902-5111: Keep process isolation in the test runner

**Status:** Accepted
**Date:** 2026-09-02
**Surface:** `.agents/scripts/lib/test-runner-contract.js`
**Story:** #5111

### Context

Story #5111 weighed `--test-isolation=none` — one process for every test file
instead of a fork per file — as the largest available cut to the suite's
process budget. The evidence for it was a 60-file subset: **7.26 s user**
isolated versus **3.92 s** without. The Story made the flip conditional on
measuring the real thing: land it only if user+sys drops at least 30% with
identical pass counts, else record the trade-off here.

### Decision

`TEST_RUNNER_FLAGS` keeps process isolation. There is no
`--test-isolation=none` path, partitioned or otherwise.

The measurement inverts the subset result. The full tier was partitioned into
674 isolation-**safe** files (no `mock.module`, no `process.chdir`, no
`process.env` mutation) and 31 unsafe ones, and the safe partition was run both
ways on one machine at one commit:

| Run | Wall | User | Sys | User+sys | Result |
| --- | --- | --- | --- | --- | --- |
| Isolated, `--test-concurrency=10` | 43.8 s | 126.8 s | 70.4 s | **197.2 s** | 9597 pass / 0 fail |
| `--test-isolation=none` | 532.0 s | 96.9 s | 164.2 s | **261.1 s** | 9582 pass / 15 fail |

Not a 30% saving: a 32% **increase** in user+sys, 12x the wall clock, and 15
failures.

One cause explains both reversals, and it is why a subset cannot be
extrapolated. Collapsing to one process removes the concurrency that makes the
isolated run fast — 43.8 s of wall clock against 197.2 s of CPU — so the work
serializes onto one core, and one heap holding 674 files of modules spends more
system time in GC than the forks ever cost. The 15 failures are the same
collapse seen from the state side: the survivors share one module registry and
one `process.env`, so the temp-root singleton, the env-override resolvers and
the gate-output suites trip over each other. The partition predicate is a grep,
and a grep cannot see state shared through a helper.

### Consequences

- The process budget is cut by spawning fewer children **per test** — in-process
  CLI calls, one shared git-fixture identity, one e2e install — not by removing
  the fork boundary between files.
- Per-file `process.env` mutation and module mocking stay legitimate;
  `rules/test-seams.md` needs no isolation caveat.
- Re-open only with a whole-tier measurement. A favourable subset is the
  artefact this entry exists to warn about.

## ADR 20260802-4938-schema-compilers: A schema is compiled by code, or declares in-file why not

**Status:** Accepted
**Date:** 2026-08-02
**Surface:** `scripts/check-schema-references.js`

### Context

`friction-event.schema.json` outlived the Epic #4406 cutover that superseded
it. Nothing compiled it, but it parsed and sat where enforced contracts live,
so readers took it for one — an `/audit-documentation` lens graded a High
finding against it, and that reached an acceptance criterion before a
delivering worker overruled it. Existence plus valid syntax passed for
authority at every layer.

### Decision

A schema under `.agents/schemas/` must be compiled by some code path;
`check-schema-references.js` gates it, resolving a literal basename, a `$ref`,
or a computed-path directory whose stem is the runtime key — comments
stripped, since counting a docblock would let the gate certify itself. One
kept deliberately says so in a root `x-mandrel-uncompiled` block naming the
`runtimeGate` that really enforces the shape: in the document, not a side-car
allowlist, because the failure was a reader trusting the document.

### Consequences

`friction-event.schema.json` is deleted, its shape surviving in the
data-dictionary archive. The first run found a second case,
`model-attribution.schema.json`, now declared in-file. The gate asks "is
anything compiling this?", never "is what compiles it faithful to it?".

## ADR 20260726-v2-story-collapse: Story-only ticket model; one /plan, one /deliver, one engine

**Status:** Accepted in part — the "no `type::epic`" clause of the Decision is
superseded by
[`20260905-5139`](#adr-20260905-5139-the-container-epic-a-grouping-ticket-with-parentchild-linkage-only),
which reintroduces the label as a **container only**. Every other clause stands
unchanged, including the `Epic: #N` refusal: #5139 deliberately did not revive
that footer.
**Date:** 2026-07-26
**Surface:** `.agents/workflows/mandrel-deliver.md`
**Released:** `mandrel-v2.0.0` (2026-07-15) and the v2.x line since
**Supersedes:**
[`20260611-two-tier-hierarchy`](#adr-20260611-two-tier-hierarchy-remove-the-feature-tier-epic--story-superseded),
[`20260510-sdl-collapse`](#adr-20260510-sdl-collapse-5400--collapse-to-epic-plan--epic-deliver-fold-retro-into-deliver-tail-superseded),
[`20260508-flatten`](#adr-20260508-flatten-retire-wave-execute-epic-execute-owns-the-wave-loop-directly-superseded),
[`20260501-900a`](#adr-20260501-900a-epic-centric-workflow-rework--four-skill-split-single-session-fan-out-retire-github-triggers-superseded),
[`20260512-destructive-replan-retired`](#adr-20260512-destructive-replan-retired-epic-1182--retire-delete-epicjs-re-plan--edit-spec--reconcile-superseded),
[`20260427-868a`](#adr-20260427-868a-open-root-dispatch-manifest-schema-ajv-fixture-drift-test-as-enforcement-boundary-superseded),
and seven Epic-scoped entries flagged in place: `20260422-413a`,
`20260422-413b`, `20260423`, `20260423-511c`, `20260424-553a`,
`20260424-553b`, `20260426-817b`.

Those thirteen are the whole list — each carries the reciprocal
`Superseded by <this entry>` status. The earlier blanket "the Epic-scoped
`ADR-202604*` cluster" was false: most such entries are still Accepted or
superseded by something else.

### Context

The v2 cutover landed across `mandrel-v2.0.0` and the v2.x line without an ADR
of its own, so the newest hierarchy entry in this log
(`20260611-two-tier-hierarchy`) still stamped the retired `Epic → Story`
topology **Accepted** with nothing superseding it. An agent reasoning about the
current ticket model from this file read a shape the runtime had already
deleted. This ADR is the authoritative record of what replaced it; the entries
it supersedes are flagged in place rather than removed.

The v1 model was Epic-centric: an Epic ticket owned a decomposed tree of Story
tickets, an `epic.yaml` spec, a wave DAG, an in-process Epic runner that fanned
Stories out per wave, a dispatch manifest, an `epic/<id>` integration branch,
and a command surface (`/epic-plan`, `/epic-deliver`, `/epic-execute`,
`/wave-execute`, the `sprint-*` scripts) that grew a tier every time the
orchestration needed one. Every tier carried ceremony but only the Story carried
an execution payload — a point `20260527-three-tier-hierarchy` and
`20260611-two-tier-hierarchy` each conceded one tier at a time.

### Decision

**One ticket type.** `type::story` is the only ticket type. `acceptance[]` and
`verify[]` live inline in the Story body alongside a folded Tech Spec under
`## Spec`; over-budget Specs fail closed (split or tighten — never write a Spec
under `docs/`). There is no `type::epic` and no `type::feature` label, no
`epic-spec.schema.json`, no decomposer tree, and no completion cascade. Rare
multi-Story ordering is expressed as `depends_on` edges resolved from live state
at delivery time; the `plan-run::<id>` label is filter metadata only. `/deliver`
refuses any ticket carrying an `Epic: #N` footer — a v1 ticket is a stop-and-
re-plan signal, not a compatibility case.

**Two commands.** `/plan` (interrogate → author → persist) and `/deliver` (the
unified delivery entry point) are the whole SDLC surface. The `/deliver-light`
split introduced during the cutover was folded back into `/deliver`, which
derives the path from the work rather than from a flag; `route::lite` survives
as a human-visible hint that never controls dispatch. `/prototype` was added as
a separate operator-invoked pass for reviewing a UI layout *before* its
acceptance criteria are authored — deliberately outside `/deliver`, because it
produces a throwaway artefact under the gitignored temp tree rather than a
landed change.

**One delivery engine.** `helpers/deliver-story` is the single engine every
Story runs, sub-agent or inline: `single-story-init.js` seeds `story-<id>` from
`main` and materializes a worktree, the agent implements and commits on that
branch, a bounded acceptance self-eval scores the change set against
`acceptance[]`, and `single-story-close.js` runs the close-validation chain,
pushes, opens the PR, watches CI, merges, and emits one schema-validated
terminal envelope. There are no waves, no Epic runner, no dispatch manifest, no
`epic/<id>` integration branch, and no `--no-ff` wave merge. A PR against `main`
is the only merge surface.

### Consequences

- The orchestration surface a reader must hold in context collapsed from a tier
  hierarchy plus a fan-out runtime to one ticket type and one engine. Roughly a
  third of this log's entries describe surfaces that no longer exist; they are
  collapsed in place with a `Superseded by` pointer here.
- Parallelism moved from a wave barrier to a continuously resolved ready set,
  so a Story is dispatchable the moment its dependencies land rather than at the
  next wave boundary.
- Some v1 primitives outlived their decisions and are now consumed elsewhere:
  `lib/util/concurrent-map.js` (bounded fan-out), `lib/util/poll-loop.js`
  (bounded waits), and the atomic tmp+rename write. Their originating ADRs are
  superseded on the Epic-runner axis only, and each says so. The lifecycle bus
  was on this list until Story #5024 established it had outlived its consumers
  entirely, not just its originating decision.
- `lib/util/phase-timer.js` survived the collapse without its consumer and was
  deleted in Story #5008: no producer posts the `phase-timings` structured
  comment any more, even though the kind is still registered in
  `ticketing/reads.js`. Recorded here so the next reader does not mistake a
  registered kind for a produced one.

### Alternatives considered

- **Keep the Epic tier as an optional grouping ticket.** Rejected for the same
  reason `20260611-two-tier-hierarchy` rejected an optional Feature tier: an
  optional tier means every consumer keeps both code paths alive forever, which
  is the shim layer the hard-cutover policy forbids.
- **Keep `/deliver-light` as a separate command.** Rejected — two delivery doors
  meant the operator picked the route, and an operator-picked route is a guess
  about the change set. Deriving intent inside one door keeps the guard
  asymmetry honest.
- **Ship a compatibility path for v1 Epics.** Rejected per the hard-cutover
  contract policy; in-flight Epics are drained on the old version instead.

---

## ADR 20260624-loop-units-division-of-labor: mandrel owns content + oracle + contract; the host owns cadence + iteration

**Date:** 2026-06-24
**Surface:** `.agents/scripts/sync-claude-commands.js`
**Status:** Accepted
**Epic:** [#4284](https://github.com/dsj1984/mandrel/issues/4284)
**Builds on:**
[ADR 20260512-coupling-stance](#adr-20260512-coupling-stance-two-surface-coupling-stance)
and
[ADR 20260512-loop-adoption](#adr-20260512-loop-adoption-adopt-built-in-loop-no-homegrown-surface-to-reconcile).

A loop unit ships the **content and contract** of recurring work — the action,
the goal, the runnable `verify` oracle (required for `self-paced`, optional for
`interval` / `cron`), and the observability/escalation contract (`maxRounds` /
`onExhaust` + explicit stop-and-escalate conditions). The **host owns cadence
and iteration**: the
built-in `/loop` drives self-paced and interval loops, `/schedule` drives cron
loops. Mandrel ships **no `/goal` command and no `/loop` runner** — building one
would duplicate a Claude Code built-in and create a homegrown surface to
reconcile, which the coupling stance forbids. Read the full ADR before adding a
runner, scheduler, or definition-of-done command to the framework — the decision
to **not** build one is deliberate.

> **Retirement addendum (mirrored here by Story #5077, 2026-08-28 — the
> companion carried it and this summary did not).** The **division of labor
> stands**, and so does the prohibition: mandrel still ships no `/goal` and no
> `/loop` runner, and `sync-claude-commands.js` still projects
> consumer-authored units from `.agents/local/workflows/loops/`. What the
> framework no longer ships is the *supporting surface*: Story #4482 (commit
> `cd3ccf73`) deleted the starter units under `.agents/workflows/loops/`,
> `.agents/schemas/loop-unit.schema.json`, `check-loop-units.js` and the
> `run-lint` gate that called it. `.agents/docs/workflows.md` reads "Loops
> namespace (0)". Read the frontmatter contract above as the shape a consumer
> authors to, not as files this repository carries.
>
> **Full ADR:**
> [`decisions/loop-units-division-of-labor.md`](decisions/loop-units-division-of-labor.md).

---

## ADR 20260611-two-tier-hierarchy: Remove the Feature tier (Epic → Story) (superseded)

**Status:** Superseded by [ADR 20260726-v2-story-collapse](#adr-20260726-v2-story-collapse-story-only-ticket-model-one-plan-one-deliver-one-engine)
**Date:** 2026-06-11
**Full text:** `git show mandrel-v2.16.0:docs/decisions.md`

Deleted the Feature tier end to end and published Epic → Story as the only shape (`epic-spec.schema.json` v4.0.0, `stories[]` at the spec root). The v2 collapse then removed the Epic tier as well, so no tier hierarchy survives.

---

## ADR 20260610-lifecycle-bus-retained: Keep the lifecycle bus; collapse-by-deletion is already done (superseded)

**Status:** Superseded by [`20260806-lifecycle-bus-retired`](#adr-20260806-lifecycle-bus-retired-delete-the-lifecycle-bus-the-close-path-owns-its-side-effects-directly)
**Outcome:** The decision was sound on its own premises and every premise
expired. It kept the bus *for the close-tail*, where the schema/ordering/resume
guarantees earned their cost; the v2 Story-only cutover then moved every
close-tail side effect into the close path and deleted the listeners one by one,
leaving the bus with no publisher. Its mechanical safety net — the #3901
event-connectivity contract test — did not survive either, and without it
fifteen emitter-less schemas accumulated unnoticed.
**Date:** 2026-06-10
**Surface:** `.agents/scripts/lib/orchestration/lifecycle/bus.js`
**Scope:** Story #3911 (audit findings — see git history at `409e0529`).
**Depends on:** #3908 (dead-stratum deletion), #3909 (state-surface collapse) —
both merged before this decision was recorded.

### Context

The §4 audit posed a **directional** question (deliberately sequenced last, after
the repairs #3900–#3907 and the deletions #3908/#3909 landed): should the
`/epic-deliver` close-tail lifecycle **bus** be replaced with direct named
function calls plus an `appendLedger()` helper, and should the steady-state wave
loop be collapsed to a minimal hop set? The audit's stated motive for the
bus-replacement was that *"the static call graph would mechanically prevent the
Story #3367 'wrong emit deletes branches' bug class currently fenced with
prose,"* and that direct calls *"would reproduce it in ~1/4 the code."* The
acceptance criteria make the replacement **conditional** ("if yes …").

This ADR records the decision; the post-#3908/#3909 codebase was the input to it.

### Decision

**1. KEEP the lifecycle bus. Do NOT replace it with direct calls.** The audit's
"~1/4 the code" estimate weighed the bus as ceremony, but its surviving
production value is **load-bearing safety**, not boilerplate:

- **Schema validation before any side effect** — `bus.emit()` validates the
  payload against `.agents/schemas/lifecycle/<event>.schema.json` and throws
  *before* a single listener runs, so a malformed close-tail payload never
  triggers a partial finalize.
- **`emitted`-before-`completed` NDJSON ordering** — the privileged
  `onEmitted` / `onCompleted` / `onFailed` hooks that `LedgerWriter` installs
  are the substrate of the **resume contract**: a crash mid-chain leaves a
  recoverable trail with monotonic `seqId`, and listeners are idempotent on
  `(event, seqId)` across replay. Direct calls + a bare `appendLedger()` would
  have to re-derive this ordering guarantee by hand at every call site.
- **Secret-strip and one-place observability** — `LedgerWriter` strips the
  secret denylist from every payload; the ledger is the single forensics
  system-of-record that the idle watchdog and resume both read.

Crucially, the **hot path that did not need those guarantees already bypasses
the bus**: Story #3900 routes `story.dispatch.start` / `story.dispatch.end` /
`story.heartbeat` through thin direct ledger-append helpers
(`lifecycle-emit-story-dispatch.js`, `emit-story-dispatch-end.js`,
`emit-story-heartbeat.js`) precisely because the full listener chain is the wrong
altitude for a per-Story tick. What remains on the bus is exactly the
**close-tail** (acceptance-reconcile → finalize → automerge-arm → merge-watch →
cleanup), where the schema/ordering/resume guarantees matter most. The
architecture has therefore *already* converged on "direct calls where they're
cheap and safe; bus where the resume contract is load-bearing" — the audit's
target end-state, reached by subtraction rather than by a rewrite.

**The audit's one concrete safety motive is already satisfied without the
rewrite.** Story #3901 shipped an event-connectivity contract test asserting
**every schema'd event has ≥1 production emitter and
≥1 production subscriber (or an explicitly classified terminal/external
rationale)**. That is the mechanical "no dead wire / no wrong emit" guard the
audit said a direct call graph would provide — now enforced in CI against the
bus topology itself. The prose fence is replaced by a test; the bus stays.

A full replacement would also be a multi-thousand-LOC rewrite spanning four
production callers (`lifecycle-emit.js`, `story-close.js`, `retro-run.js`,
`epic-deliver-note-intervention.js`), the eight close-tail listeners (~4,600
LOC), 40 event schemas, and 39 test files — directly contradicting the audit's
own "~100 LOC new code" framing and churning the surfaces #3901/#3904 stabilized
days earlier. That is the opposite of a clean hard cutover.

**2. The steady-state wave-loop collapse is ALREADY DONE by the merged
dependencies.** The loop is a single stateless tick planner →
fan-out → `epic-execute-record-wave.js` (the only advancer of `currentWave`) →
loop. Story #3909 already retired the write-only wave **bus** events with no
reader (`wave-tick`, `epic-complete`), consolidating durable wave progress to
**checkpoint + ledger + one `epic-run-progress` comment** — the exact "keep
three" target of §2.2. The working crash-recovery paths are preserved:
Story #3907's mode-B empty-returns reconcile (`--returns '[]'` re-derives
`plan[N]` from GitHub so `currentWave` advances after a
post-children/pre-record crash) and the §2e idle watchdog with branch-commit
liveness (#3900). No further hop-set collapse is available without
reintroducing a write-only surface or removing a crash-recovery branch.

**3. Residual structural cleanup carried by this Story.** The #3908 deletion
left three stale references to deleted modules in surviving code/prose, which
this Story corrects: the wave-loop dispatch prose in
`epic-deliver.md` (the matching `story.dispatch.end` is written by
`epic-execute-record-wave.js`, not "`wave-session`'s bus"), and the
`epic-runner/factory.js` references in `lifecycle/listeners/index.js` and
`lifecycle-emit.js` (the factory was deleted by #3908; `buildDefaultListenerChain`
is now the sole production wiring path).

### Consequences

- The lifecycle bus, its schema-validation seam, the `LedgerWriter` hook
  ordering, and the close-tail listener roster were **retained as the canonical
  architecture** — until Story #5024 deleted all four. `docs/LIFECYCLE.md` is
  still authoritative and now documents a ledger, not a bus.
- The "wrong-emit / dead-wire" bug class was to be mechanically fenced by the
  #3901 connectivity contract test rather than by prose. **That test no longer
  exists**, and nothing replaced it; Story #5024 re-established the guard in the
  narrower form the surviving surface can support (`schema-registry.test.js`
  asserts the schema roster in both directions, so an emitter-less schema fails
  CI).
- The wave loop needs no further collapse; §2.2/§6-step-3 closed it via #3909.
- The §4 directional question is **resolved as "no rewrite"** with the rationale
  recorded here, so a future reader does not re-litigate it. Should the resume
  contract or the close-tail roster ever be redesigned wholesale, this ADR is
  the entry point to revisit the keep decision.

---

## ADR 20260610-planning-determinism-dispositions: Per-layer dispositions for the deterministic planning proxies

**Status:** Accepted in part — the dispositions stand; the `/epic-plan` rows are
superseded, three of the four "simplification deferred" rows were executed
by deletion, and the file-assumption / `maxTickets` row is superseded by
[`20260912-5312`](#adr-20260912-5312-the-planning-diet--a-story-is-as-large-and-as-loosely-prescribed-as-the-work-needs)
(see the superseding notes below).
**Date:** 2026-06-10
**Surface:** `.agents/scripts/lib/orchestration/ticket-validator.js`
**Scope:** Story #3910 (audit findings — see git history at `409e0529`).

> **Superseding note (Story #4786).** The *keep / simplify / defer* dispositions
> below still govern the planning proxies, and the kept layers are live:
> `lib/orchestration/ticket-validator*.js`, `lib/duplicate-search.js`, and the
> evidence-gate skip cache. The rows scoped to the retired `/epic-plan` surface
> — the clarity gate (`lib/epic-plan-clarity.js`), the consolidate critic's
> scope-preservation claim, and `assertNoSingleStoryFeature` — went with
> [`20260726-v2-story-collapse`](#adr-20260726-v2-story-collapse-story-only-ticket-model-one-plan-one-deliver-one-engine)
> and are historical; read them as rationale, not as a live contract.

### Context

The planning pipeline carries several deterministic keyword / regex / Jaccard
proxies for judgment the host frontier model already makes. The §4 audit asked,
per layer, to either simplify/delete the proxy or **explicitly keep it with a
recorded justification**, and flagged two validators that *advertised a
guarantee they did not provide*. This ADR is the single home for those
dispositions so a future reader does not re-litigate each one.

### Decision

**Simplified in Story #3910:**

- **Clarity gate** (`lib/epic-plan-clarity.js`): Acceptance Criteria is now a
  **required** section — `clear` requires `≥ 4/5` sections present **and** the
  AC section present. The pre-#3910 `≥ 4/5` rule passed an Epic with *no*
  Acceptance Criteria, which then hard-failed the `/epic-deliver` start gate
  downstream: the gate advertised a clarity guarantee it did not provide. The
  idempotent persist CLI is unchanged.
- **Consolidate critic "scope-preserving" claim**
  (`skills/core/epic-plan-consolidate/SKILL.md`): the claim that scope
  conservation is "asserted by a test that checks the acceptance/verify union"
  overstated coverage — the unit test exercises a *pure model* of the merge, not
  the critic's actual LLM output, and **no runtime acceptance-union diff** runs
  on the result (the only post-consolidation runtime backstop is
  `assertNoSingleStoryFeature`). The Skill now states this plainly rather than
  promising a machine guarantee. Adding a real runtime acceptance-union diff is
  deferred (it is net-new validation, not a sweep).

**Explicitly kept (high-value determinism — cheap, hard, catches real
hallucinations):**

- **Ticket structural validation** (hierarchy, cycles, dependency resolution in
  `lib/orchestration/ticket-validator*.js`), ~~**file-assumption git probes**, and
  the **`maxTickets` reviewability budget** (soft, `--allow-over-budget`)~~ — the
  highest-value determinism in the pipeline; they catch real authoring
  hallucinations a model cannot self-check.

  > **Superseded by
  > [`20260912-5312`](#adr-20260912-5312-the-planning-diet--a-story-is-as-large-and-as-loosely-prescribed-as-the-work-needs)
  > (Story #5312).** The structural validation stands. The file-assumption git
  > probes are demoted to dry-run **warnings** (only a `deletes` naming an
  > absent path still refuses), and the `maxTickets` reviewability budget is
  > deleted with its `--allow-over-budget` flag — it never refused a real plan.
- **Epic/Story lease + checkout guards**, the **evidence-gate** skip cache, and
  the **PR open/locate** probes — coordination/idempotence primitives with no
  LLM-judgment substitute.
- **`duplicate-search` token-Jaccard ranking** (`lib/duplicate-search.js`,
  consumed by `/plan` duplicate triage) — **explicitly kept**
  (omitted from the original sweep table; added by Story #4021). It is a
  pre-creation triage signal over the open-Epic/Story corpus the model does
  not otherwise see in context; the scoring is pure and cheap, the result is
  HITL-confirmed before any ticket is created, and there is no LLM-judgment
  substitute that does not first require fetching the same corpus. Not a
  guarantee surface — it ranks candidates, it does not block creation.

**Kept for now, simplification deferred to a follow-up (each is net-new
deletion/refactor beyond a prose-and-guarantee sweep, and several touch live
test surfaces or the dead-stratum boundary owned by #3908/#3909/#3911):**

> **Superseding note (Story #5077, 2026-08-28).** Three of the four deferrals
> below were **executed by deletion** and are struck; only the BDD matcher is
> still deferred. Left unmarked, this block reads as a live inventory and sends
> a reader hunting ~180 LOC and a CLI that no longer exist.

- ~~**Spec-freshness "net-new cue" keyword classifier**~~ — **done by deletion**
  (#4811 deleted `spec-freshness.js`; see
  `lib/orchestration/file-assumptions.js`). The decompose-side git probes were
  the real gate, as this row predicted.
- **BDD `findBestScenarioMatch` Jaccard matcher** — **still deferred, and the
  only survivor of this block** (`lib/bdd-scenario-scanner.js`). Keep the
  scanner index; the model authors the Disposition column either way, so the
  matcher is removable.
- ~~**Risk-verdict derivation/routing (~180 LOC)**~~ — **done by deletion**
  (#4542). No risk-verdict schema remains; `lib/orchestration/ceremony-routing.js`
  records that it *previously* consumed the planner's own risk verdict and now
  derives the level from the change set.
- ~~**Phase 7.5 section gate**~~ — **done by deletion**
  (`lib/orchestration/spec-section-validator.js`, commit `a62efd5d`).

### Consequences

Story #3910 closes the two advertised-guarantee gaps and records keep/defer
rationale for the rest. The deferred simplifications remain tracked by the §4
audit table; they are intentionally **not** bundled into this sweep so the
hard-cutover doctrine (one in-tree migration per contract change) is preserved
and the change set stays reviewable.

---

## ADR 20260607-3706: `drain-pending-cleanup` demoted to a helper

**Status:** Accepted — overturns the `drain-pending-cleanup` row of the
recategorization matrix in
[`20260513-command-naming-discipline`](#adr-20260513-command-naming-discipline-domain-vocabulary-command-names-single-mandrel-prefixed-discoverability-entry).
**Date:** 2026-06-07
**Surface:** `.agents/scripts/drain-pending-cleanup.js`
**Story:** #3706

### Context

The `drain-pending-cleanup` row of the recategorization matrix in
[`20260513-command-naming-discipline`](#adr-20260513-command-naming-discipline-domain-vocabulary-command-names-single-mandrel-prefixed-discoverability-entry)
kept `/drain-pending-cleanup` as a top-level slash
command on the rationale that "the manual path is load-bearing — an operator
hitting a wedged worktree types `/drain-pending-cleanup` directly." A wiring
audit conducted for Story #3706 tested that assumption against the actual
call graph and found it does not hold:

- The **three automatic callers** —
  the in-process `epic-runner.js` Phase 7 (since retired in Epic #3823 —
  the live `/epic-deliver` loop owns this via the close-tail cleanup path),
  `story-close.js`
  (`drainPendingCleanupAfterClose`), and
  [`worktree-sweep.js`](../.agents/scripts/lib/orchestration/plan-runner/worktree-sweep.js)
  (via `drainPendingCleanupAtBoot`) — all invoke
  `drain-pending-cleanup.js` (`forceDrainPendingCleanup`) **directly**.
  None of them resolve or shell out to the slash command. Demoting the
  `.md` therefore does not touch any automatic path.
- The **manual escape hatch** survives unchanged as
  `node .agents/scripts/drain-pending-cleanup.js` (with its
  `--no-escalate` / `--dry-run` / `--worktree-root` flags). The script is
  not modified by this change.
- The only thing the slash command added was `/`-menu ergonomics, which is
  pure operator-convenience that the operator does not use in practice.

### Decision

Demote `drain-pending-cleanup` from a top-level workflow to a `helpers/`
reference. Its operator content (when-to-run, manual usage, escalation
limitations, constraints, last-resort recipe) is folded into the existing
[`helpers/worktree-lifecycle.md`](../.agents/workflows/helpers/worktree-lifecycle.md),
which already documents the drain caller table. The standalone
`.agents/workflows/drain-pending-cleanup.md` is deleted; the next
`npm run sync:commands` drops the orphan `.claude/commands/drain-pending-cleanup.md`
because the sync filter excludes content the operator no longer surfaces as
a command. This mirrors the `worktree-lifecycle` row's treatment.

### Consequences

- **`/drain-pending-cleanup` no longer resolves as a slash command.** The
  operator runs the drain directly via
  `node .agents/scripts/drain-pending-cleanup.js` when a wedged worktree
  needs a manual nudge.
- **The automatic drain paths never depended on the slash command.** Of the
  three cited here in 2026, only the plan-boot sweep survives
  (`lib/orchestration/plan-runner/worktree-sweep.js` calls
  `forceDrainPendingCleanup()` from `lib/worktree/lifecycle/force-drain.js`);
  the epic-runner Phase 7 and story-close post-merge callers went with the
  in-process stratum.
- **The script is the SSOT for the manual path.** No behaviour changed in
  `drain-pending-cleanup.js`; only the `.md` projection was removed.

### Alternatives considered

- **Keep the standalone `helpers/drain-pending-cleanup.md` file.** Rejected
  — `worktree-lifecycle.md` already owns the drain caller table, so a
  separate helper file would duplicate the same when-to-run / escalation
  content and drift over time. Folding the content into the existing
  lifecycle reference keeps a single home for worktree-cleanup operator
  guidance.

---

## ADR 20260604-flat-command-projection-revert: Revert the plugin cutover — project workflows as flat `/<name>` commands

**Status:** Accepted
**Date:** 2026-06-04
**Surface:** `.agents/scripts/sync-claude-commands.js`
**Supersedes:**
[`20260603-plugin-namespace-cutover`](#adr-20260603-plugin-namespace-cutover-project-workflows-as-a-claude-code-plugin-mandrelname-superseded)
— reverts the plugin projection back to a flat `.claude/commands/` surface.

### Context

ADR 20260603 projected the workflows into a Claude Code **plugin**
(`/mandrel:<name>`) to gain an invocation-level namespace. In practice that
bet failed a load-bearing assumption: **the plugin system is not available in
every Claude Code environment.** An operator on Claude Code 2.1.159 found
`/plugin` reported *"isn't available in this environment"* and **no**
`/mandrel:<name>` commands appeared — even though `.claude/settings.json`
carried valid `extraKnownMarketplaces` + `enabledPlugins` and `claude plugin
validate` passed. Because #3576 was a hard cutover that **deleted** the flat
`.claude/commands/` projection, the entire Mandrel command surface became
unreachable in any environment that cannot load plugins.

The flat `.claude/commands/*.md` projection, by contrast, is the surface that
loads across **every** Claude Code environment (CLI, IDE, GUI, web, SDK)
with no plugin/marketplace/enablement plumbing.

### Decision

Revert to a **flat projection**: `sync-claude-commands.js` writes each
top-level `.agents/workflows/*.md` into `.claude/commands/<name>.md`, invoked
as a bare `/<name>` command. No plugin manifest, no repo-local marketplace, no
`enabledPlugins` / `extraKnownMarketplaces`. On a machine that synced
under #3576, the next sync **reaps** the stale `.claude/plugins/mandrel/` +
`.claude/.claude-plugin/`. The cwd-rooted resolution (Story #3588) and the
frontmatter-preserving header injection (`lib/command-header.js#applyHeader`,
so each command's `description` parses) are kept.

What reverts from ADR 20260513 is the **descriptive base-name discipline**,
not the single-brand affordance: the `/mandrel` catalog entry is **not**
restored. No `mandrel.md` workflow exists and nothing projects a `/mandrel`
command, so the framework ships no discoverability entry point — the `/` menu
is the catalog. The collision-risk and provenance concerns #3576 raised are
accepted as the cost of universal reachability: a command that does not load
has no namespace to protect.

### Consequences

- **Breaking change** for consumers on a #3576 release: commands revert from
  `/mandrel:<command>` to `/<command>`; the next `mandrel sync` reaps the
  plugin tree and writes `.claude/commands/`. No plugin enablement is needed.
- The cross-runtime contract (`.agents/workflows/` + dispatch manifest) is
  untouched, as it was under #3576.

---

## ADR 20260603-plugin-namespace-cutover: Project workflows as a Claude Code plugin (`/mandrel:<name>`) (superseded)

**Status:** Superseded by [`20260604-flat-command-projection-revert`](#adr-20260604-flat-command-projection-revert-revert-the-plugin-cutover--project-workflows-as-flat-name-commands)
**Date:** 2026-06-03
**Full text:** `git show mandrel-v2.16.0:docs/decisions.md`

Projected `.agents/workflows/*.md` into a Claude Code plugin namespace (`/mandrel:<name>`) as a hard cutover from flat `.claude/commands/`. Reverted one day later — the plugin system is unavailable in some Claude Code environments.

---

## ADR 20260527-three-tier-hierarchy: Collapse the Task level (Epic → Feature → Story) (superseded)

**Status:** Superseded by [ADR 20260611-two-tier-hierarchy](#adr-20260611-two-tier-hierarchy-remove-the-feature-tier-epic--story-superseded)
**Date:** 2026-05-27
**Full text:** `git show mandrel-v2.16.0:docs/decisions.md`

Removed the Task tier, leaving Epic → Feature → Story. Both remaining tiers were removed in turn (Feature by 20260611, Epic by the v2 collapse).

---

## ADR 20260519-adapter-layer-removed: Delete the `IExecutionAdapter` abstraction (superseded)

**Status:** Superseded by [ADR 20260828-5077a](#adr-20260828-5077a-the-dispatch-record-is-the-story-github-surface-not-a-manifest-artifact)
**Date:** 2026-05-19
**Full text:** `git show mandrel-v2.34.0:docs/decisions.md`

Deleted the `IExecutionAdapter` abstraction — that half holds and is not revisited — and named the dispatch manifest as the replacement cross-runtime contract. No producer ever wrote one; the Story's own GitHub surface is the dispatch record.

---

## ADR 20260514-drop-churn-idle: Drop `churn` + `idle` from active perf-signal taxonomy (superseded)

**Status:** Superseded by [ADR 20260828-5077b](#adr-20260828-5077b-the-wired-detector-set-is-rework--retry-and-unknown-deliverysignals-keys-are-rejected)
**Date:** 2026-05-14
**Full text:** `git show mandrel-v2.34.0:docs/decisions.md`

Dropped `churn` and `idle` from the active perf-signal taxonomy, pinned the wired set as `{rework, retry, hotspot}`, and promised leftover config keys would be ignored rather than rejected. `hotspot` went with Epic #4406 and the `delivery.signals` block is now closed, so those keys fail AJV validation.

---

## ADR 20260512-destructive-replan-retired: Epic #1182 — retire `delete-epic.js`; re-plan = edit-spec + reconcile (superseded)

**Status:** Superseded by [ADR 20260726-v2-story-collapse](#adr-20260726-v2-story-collapse-story-only-ticket-model-one-plan-one-deliver-one-engine)
**Date:** 2026-05-12
**Full text:** `git show mandrel-v2.16.0:docs/decisions.md`

Retired `delete-epic.js` in favour of a declarative `epic.yaml` edited then reconciled, so re-planning was never destructive. The v2 collapse removed the Epic spec, the reconciler, and the whole re-plan surface; a Story is re-planned by editing its `## Spec` in place.

---

## ADR 20260512-coupling-stance: Two-surface coupling stance

**Status:** Accepted in part — Superseded in part by
[`20261013-5655`](#adr-20261013-5655-claude-code-and-codex-are-the-supported-workflow-surface-hosts):
its workflow-surface clause ("Claude Code-first"; "portability … is a
non-goal") now names Claude Code and Codex as the supported hosts. The
dispatcher-surface clause and the hybrid built-in pattern stand.
**Date:** 2026-05-12
**Surface:** `.agents/scripts/sync-claude-commands.js`
<!-- Story #5077 repointed the Surface. It named `providers/github.js`, a
     ticketing-provider facade whose only related line concerns *provider*
     coupling — it could not witness whether the workflow surface stayed
     Claude Code-first either way. `sync-claude-commands.js` is the projection
     this decision governs: reverse the stance and its contents change. -->
**Supersedes:**

- Implicit assumption that the entire framework — dispatcher, workflow,
  hooks, skills, and slash commands — must remain runtime-neutral.

### Context

The framework spans two distinct surfaces with different portability
profiles:

1. The **dispatcher / `.agents/scripts/` library** is a runtime-neutral
   orchestration core. It runs as plain Node.js, holds the ticket /
   branch / worktree contracts, and is the integration boundary that
   any execution adapter implements against. Keeping this surface
   runtime-neutral preserves the option to add additional execution
   adapters later (Codex, Antigravity, subprocess, MCP) without
   rewriting the orchestration core.
2. The **workflow / `.claude/` / hook / skill surface** consists of the
   slash commands, agent definitions, hook scripts, and skill markdown
   files that operators interact with day to day. This surface is
   tightly coupled to Claude Code as the reference runtime — it relies
   on Claude Code's slash-command execution model, hook lifecycle,
   skill loading, and sub-agent dispatch primitives. Treating it as
   runtime-neutral has produced adapter-layer stubs for runtimes that
   were never implemented (`// antigravity:`, `// 'claude-code':`,
   `// codex:`, `// subprocess:`, `// mcp:` slots in
   `.agents/scripts/lib/adapter-factory.js`) and has discouraged
   adoption of Claude Code built-ins (`/goal`, `/simplify`,
   `/security-review`, `/loop`, `/fewer-permission-prompts`,
   `/insights`) that would shrink the framework's homegrown surface
   area.

The framework is — in practice and by design — a **Claude Code-first
opinionated workflow framework with a runtime-pluggable dispatcher**.
This ADR makes that coupling stance explicit so subsequent phases of
the Mandrel rebrand and downstream Epics reference a single source of truth
instead of re-litigating the question per change.

### Decision

The framework adopts a **two-surface coupling stance**:

- The **dispatcher surface** (`.agents/scripts/`) stays runtime-neutral.
  Adapters are added on demand, not pre-declared. The reference adapter
  is `manual`. Additional adapters are accepted on their own merits as
  separate epics.
- The **workflow surface** (`.claude/` slash commands, agent
  definitions, hooks, skills, and the workflow documents under
  `.agents/workflows/`) is **Claude Code-first**. Portability of this
  surface to other runtimes is an explicit non-goal. Claude Code
  built-ins are preferred over homegrown re-implementations when their
  contracts match or can be wrapped to match the framework's artifact
  expectations.

Where overlap exists between a Claude Code built-in and a homegrown
wrapper, the default reconciliation is the **hybrid pattern**: the
homegrown wrapper remains the public entry point and owns the
artifact contract (structured `audit-*-results.md` files, audit
orchestrator integration, exit codes, evidence-gate hooks); the
built-in supplies the analysis or fix loop as a delegated sub-step.
The wrapper validates the built-in's output against the original
findings before closing.

The ADR is written with name-neutral phrasing — "the framework" rather
than a brand name — so the Mandrel rebrand epic could supply the brand
name without rewriting this ADR text.

### Consequences

- **Adapter-layer stubs come down.** The pre-declared adapter slots in
  `.agents/scripts/lib/adapter-factory.js` for unimplemented runtimes
  are removed. The `IExecutionAdapter` header documentation is
  rewritten to state the two-surface stance and link back to this ADR.
  *(Amended, Story #6183: the abstraction itself is now gone, and the
  Story's GitHub surface is the dispatch record; see
  [`20260828-5077a`](#adr-20260828-5077a-the-dispatch-record-is-the-story-github-surface-not-a-manifest-artifact).)*
  Adding a future adapter is in scope for that adapter's own epic, not
  a precondition the dispatcher must continually carry.
- **Built-in adoption is in-bounds.** Adopting Claude Code built-ins
  (`/simplify`, `/security-review`, `/loop`, `/fewer-permission-prompts`,
  `/insights`, etc.) inside the workflow surface does not violate the
  framework's coupling contract. Such adoption is encouraged where the
  built-in's contract matches the framework's artifact expectations or
  can be wrapped via the hybrid pattern. As of this writing only
  `/fewer-permission-prompts` is wired in (referenced by `/mandrel-update`
  Step 3.6); the others remain candidates. Note that `/goal` is a
  *prompt-side* directive the operator types — it is not reachable from
  the agent's tool surface and cannot be invoked from a workflow body.
- **The overlap matrix is mandatory.** Each overlapping responsibility
  between a Claude Code built-in and a homegrown surface element must
  be recorded — wrapper name, built-in name, exact sub-step delegation
  point, post-return validation, and rationale. Unrecorded overlaps are
  treated as drift and addressed in the next maintenance pass. ~~The
  catalog of Claude Code commands itself is a maintained artifact
  (`docs/claude-code-catalog.md`) with a refresh cadence pinned to
  Claude Code minor version bumps.~~ *(Amended, Story #6183: the catalog
  obligation has lapsed. `docs/claude-code-catalog.md` was deleted and no
  catalog is maintained; the overlap matrix below is the one record.)*

  > **Amendment (Story #5077, 2026-08-28) — the matrix lives here, and it has
  > one row.** The clause said "recorded in `docs/decisions.md`" and no matrix
  > was ever written, so the obligation governed nothing for three months. It
  > is discharged in place rather than relocated: this table *is* the matrix,
  > and a new overlap adds a row to it.
  >
  > | Wrapper | Built-in | Delegation point | Post-return validation | Rationale |
  > | --- | --- | --- | --- | --- |
  > | `/mandrel-update` | `/fewer-permission-prompts` | `.agents/workflows/mandrel-update.md` Step 3.6 | Operator confirms the refreshed allowlist before the step completes; nothing downstream depends on its output | Refreshing the harness permission allowlist is host-shaped work the built-in already does; wrapping it would duplicate a Claude Code primitive, which this stance forbids. |
  >
  > The other built-ins named above (`/simplify`, `/security-review`, `/loop`,
  > `/insights`) remain candidates with no wiring, so they are not overlaps and
  > have no row.
- **Portability of the workflow surface is a non-goal.** Proposals to
  abstract the slash-command, hook, or skill surface away from Claude
  Code primitives are rejected by default. If a future runtime
  warrants a parallel workflow surface, that is a separate epic with
  its own ADR superseding this one.

---

## ADR 20260510-sdl-collapse: 5.40.0 — collapse to `/epic-plan` + `/epic-deliver`, fold retro into deliver tail (superseded)

**Status:** Superseded by [ADR 20260726-v2-story-collapse](#adr-20260726-v2-story-collapse-story-only-ticket-model-one-plan-one-deliver-one-engine)
**Date:** 2026-05-10
**Full text:** `git show mandrel-v2.16.0:docs/decisions.md`

Collapsed the SDLC command surface to `/epic-plan` + `/epic-deliver` and folded the retro into the deliver tail. The two-command shape survives as `/plan` + `/deliver`; the Epic-scoped commands themselves do not.

---

## ADR 20260508-flatten: Retire `/wave-execute`; `/epic-execute` owns the wave loop directly (superseded)

**Status:** Superseded by [ADR 20260726-v2-story-collapse](#adr-20260726-v2-story-collapse-story-only-ticket-model-one-plan-one-deliver-one-engine)
**Date:** 2026-05-08
**Full text:** `git show mandrel-v2.16.0:docs/decisions.md`

Retired `/wave-execute` and gave `/epic-execute` the wave loop directly, with flat host-owned Story fan-out. Waves, the Epic runner, and the fan-out layer were all removed by the v2 collapse; `/deliver` resolves a ready set instead. Supersedes ADR 20260507-1114a (wave-runner sub-agent type).

---

## ADR 20260507-1114a: Wave-runner is a custom sub-agent type, not `general-purpose` (superseded)

**Status:** Superseded by [ADR 20260508-flatten](#adr-20260508-flatten-retire-wave-execute-epic-execute-owns-the-wave-loop-directly-superseded)
**Date:** 2026-05-07
**Full text:** `git show mandrel-v2.16.0:docs/decisions.md`

Dispatched the wave runner as a custom `.claude/agents/wave-runner.md` sub-agent type rather than `general-purpose`. Superseded within a day by the flat fan-out of 20260508-flatten, and the wave surface is gone entirely. This entry is the sole holder of the `20260507-1114a` identifier; the freshness-gate ADR that once shared it is now `20260507-1114b`.

---

## ADR 20260507-1072a: Bounded fanout, tightened module boundaries, dead-module sweep

**Status:** Accepted
**Date:** 2026-05-07
**Surface:** `.agents/scripts/lib/branch-name-guard.js`
**Epic:** #1072

### Context

Audit work on the orchestration scripts surfaced three drift categories
that had accumulated quietly across Epics: (1) several hot loops over
GitHub mutations and the filesystem still used unbounded `Promise.all`,
risking rate-limit storms on large Epics and resource exhaustion on
recursive fs scans; (2) module boundaries had eroded — `lib/orchestration/index.js`
re-exported scripts and providers upward, the audit-suite had no clear
SDK home, and the GitHub HTTP client lived as a sibling of the structured
GitHub provider rather than under `providers/github/`; (3) two `lib/`
modules (`fs-utils.js`, `runtime-context.js`) had no remaining importers
but were still indexed by docs and baselines. The drift was not a single
incident — each item was a known small thing that had been deferred.

### Decision

Treat the cleanup as a single coherent Epic rather than fan-out across
maintenance work:

1. **Bounded concurrency is the default.** Every `Promise.all` over
   GitHub or fs work flows through `concurrentMap` with a call-site cap,
   ~~(3 for mutation paths, 8 for sibling-read fan-outs, 64 for fs
   scans)~~, with tests that assert `maxInFlight ≤ cap` rather than just
   correctness. *(Amended, Story #5077: of the three caps only the 8
   survives, as `SUBTICKET_HYDRATION_CONCURRENCY` in
   `providers/github/issues.js`. The shared default is now
   `FANOUT_CONCURRENCY = 4` in `lib/util/concurrent-map.js`, and no
   `concurrency: 3` or `concurrency: 64` site exists outside tests. The rule —
   bounded by default, capped at the call site — is what governs; the
   numbers were a snapshot.)*
2. **Module boundaries are one-way.** `lib/orchestration/index.js` no
   longer re-exports providers or scripts; the audit-suite has its own
   `lib/audit-suite/` SDK exporting `runAuditSuite` / `selectAudits`;
   the HTTP client moved under `providers/github/http-client.js`. The
   barrel imports from these locations, never the other way.
3. **Dead code is deleted, not archived.** `fs-utils.js` and
   `runtime-context.js` are gone; their docs references migrate to the
   surviving three-context pattern in `lib/orchestration/context.js`.
   A canonical `lib/branch-name-guard.js` collapses two duplicate
   safety guards.

### Consequences

- New consumers see uniform `concurrentMap` usage at fan-out sites;
  raw `Promise.all` over network/fs work is now a code-review smell.
- The orchestration barrel becomes a true facade — touching it does
  not pull in the scripts CLI surface or providers, which keeps test
  doubles small.
- Operators have [`.agents/scripts/README.md`](../.agents/scripts/README.md)
  as an orientation pointer. It is intentionally **not** an exhaustive index of
  the ~90 top-level entrypoints — for those, `package.json` scripts and
  `.agents/workflows/` remain the canonical surface. ~~The file documents the
  optional scripts that are not wired into `package.json` / Husky / CI (see
  Story #3048).~~ *(Amended, Story #5077: that "operator-only" tier was
  abolished, and the named file now says the opposite in its own words —
  `check-knip-entries.js` derives the caller set mechanically, so a CLI no
  invoker names is **dead, not operator-only**. `docs/architecture.md` repeats
  it. This is not a moved path: the file exists and contradicts the bullet in
  place.)*

## ADR 20260507-1030a: Performance-signal telemetry — events local, summaries on tickets (superseded)

**Status:** Superseded by [ADR 20260828-5077c](#adr-20260828-5077c-performance-signal-telemetry-is-local-only--no-summary-comment-reaches-a-ticket)
**Date:** 2026-05-07
**Full text:** `git show mandrel-v2.34.0:docs/decisions.md`

Split perf-signal telemetry into local events plus `structured:story-perf-summary` / `structured:epic-perf-report` comments on tickets. Story #4545 deleted both analyzers; telemetry is local-only and the retro proposal composer is its one consumer.

---

## ADR 20260505-990a: Audit remediation — `.agents` framework hardening + concept removal

**Status:** Accepted in part — decisions 1, 2, 4–8 stand. Decision 3's
`.agents/README.md` ≤ 150-line cap is **Superseded by**
[ADR 20260828-5077d](#adr-20260828-5077d-agentsreadmemd-is-the-bundles-single-homed-reference-not-a-150-line-pointer);
the rest of decision 3 (moving reference content to `.agents/docs/`) holds.
**Date:** 2026-05-05
**Surface:** `.agents/schemas/audit-rules.json`
**Epic:** #990

### Context

A targeted audit of `.agents/` produced 24 anti-pattern findings spanning
instructions, schemas, orchestration scripts, and templates. After triage,
20 were accepted and 4 were rejected as misapplied. Layered on top, the
operator added four cross-cutting cleanups: remove unused `model_tier`,
reject auto-spec, slim the heavyweight `.agents/README.md`, and strip
residual legacy code paths.

The framework had three classes of drift: half-implemented features the
contract still round-tripped (`model_tier` emitted everywhere, routed
nowhere); loose schema contracts (`additionalProperties: false` largely
absent, free-text discriminators, one schema file containing instance
data); and reference rot in the README (~790 lines mixing activation,
configuration, and engineering runbook content, most duplicated in
canonical docs).

Two real workflow bugs surfaced mid-Epic while dogfooding `/epic-execute`
against the remediation itself: `withEpicMergeLock` failing on the
worktree gitlink (`mkdir <worktree>/.git` throws because `.git` is a
file), and JSON format drift propagating across waves because
`.lintstagedrc` only globbed `**/*.js` and `*.md`. Both were fixed
inline so the Epic could complete.

### Decision

1. **Eliminate `model_tier` end-to-end.** Delete `model-resolver.js`,
   strip the field from the dispatch-manifest schema, every producer,
   the formatter, and the validator's `complexity::high|fast`
   enforcement (its only purpose was tier derivation). The orchestrator
   does not select models; the executing agent or external router does.
2. **Reject auto-spec.** Audit findings 8 and 10 proposed an
   `epic::auto-spec` autonomous-planning branch. The plan-then-confirm
   STOP gate is preserved unchanged.
3. ~~**Slim `.agents/README.md`** to ≤ 150 lines~~ — **Superseded by**
   [ADR 20260828-5077d](#adr-20260828-5077d-agentsreadmemd-is-the-bundles-single-homed-reference-not-a-150-line-pointer):
   the file is deliberately 835 lines and carries no ceiling. The rest of
   this item stands: activation + a single
   "where to look" pointer table. Detailed reference content moves to
   `.agents/docs/configuration.md`, new `.agents/docs/quality-gates.md`, and the
   root `.agents/README.md` sections for distributed-submodule
   conventions. (Windows git-perf guidance was historically a fourth
   target; superseded by `.agents/scripts/check-windows-git-perf.js` in
   5.36.3.)
4. **Tighten schemas:** `additionalProperties: false` on
   `audit-results`, `friction-event`, and `agentrc` root; `if/then`
   conditional requirements on `healthRefresh.cadence`; closed enum on
   `validation-evidence.gateName`; drop the empty-string member from
   `dispatch-manifest.mode`. Mirror everything to the runtime AJV
   schemas.
5. **Rename `audit-rules.schema.json` → `audit-rules.json`** (it is
   instance data, not a schema) and add a real
   `audit-rules.manifest.schema.json` validating it.
6. **Preserve failure signals** in `context-hydration-engine.js` (catch
   handler emits `[failed to load #id: msg]` markers instead of empty
   strings) and `providers/github/issues.js` (`getSubTickets` warns
   when partial-load count diverges).
7. **Strip residual legacy behavior** with proven zero callers:
   `dispatcher.js --epic` flag, the DEBUG-gated CLI exit code, the
   `task/<archivedEpic>/<taskN>` branch shape, residual `Logger.fatal`
   calls inside `lib/`. Annotate surviving callers in 6 files.
8. **Self-heal mid-Epic workflow bugs.** Fix `withEpicMergeLock` to
   resolve the parent gitdir via `git rev-parse --git-common-dir`
   (lock is shared across worktrees by design). Add a
   `runFormatAutofix` step at the start of `story-close.js` that
   creates a `style:` fixup commit when `biome format --write`
   rewrites files. Extend `.lintstagedrc` to format
   `**/*.{json,jsonc,json5}`.

### Consequences

- **Manifest contract change.** `dispatch-manifest.json` no longer
  includes `model_tier` on either shape. Every internal consumer (tests,
  formatters, runners) was updated; no external contract was breaking.
- **Schema rejections become loud.** Payloads with extra keys, free-text
  `gateName` values, or empty `mode` strings now fail validation. This
  is the goal — the previous silent acceptance hid drift.
- **Story-close is self-healing on Windows worktrees.** The lock no
  longer crashes on the gitlink, and format drift carried in from
  upstream waves is committed automatically as a `style:` fixup. The
  `/epic-execute` loop runs hands-off when no real failure occurs.
- ~~**README halved.** The slim version (≤ 150 lines) is the entry
  point~~ — **Superseded by**
  [ADR 20260828-5077d](#adr-20260828-5077d-agentsreadmemd-is-the-bundles-single-homed-reference-not-a-150-line-pointer).
  Detail still lives at stable canonical URLs that downstream consumers can
  bookmark, but `.agents/README.md` itself was re-consolidated by Story #4675
  and is now the bundle's single-homed reference.
- **Audit-rules tooling can validate the manifest.** Future audit
  additions are type-checked against the new manifest schema.

### Out of scope (rejected audit findings)

- **No `epic::auto-spec`** branch (findings 8, 10).
- **No softening of the "output ENTIRE file" rule** (finding 4) — the
  rule guards `Write` safety, not token economy.
- **No conditional / scoped `docsContextFiles` reads** (finding 3) —
  the small mandatory set is the contract.
- **No `console.warn` in `env-loader.js` silent-fail path**
  (finding 14) — `.env` is genuinely optional.
- **No `minItems: 1` cardinality on `listOrExtenderOfStrings`**
  (finding 17) — empty list is a legitimate "explicitly nothing"
  override.

The rationale for each rejection is recorded in
`temp/implementation-plan.md` so the next reviewer of the audit sees
why each was set aside.

---

## ADR 20260501-900a: Epic-centric workflow rework — four-skill split, single-session fan-out, retire GitHub triggers (superseded)

**Status:** Superseded by [ADR 20260726-v2-story-collapse](#adr-20260726-v2-story-collapse-story-only-ticket-model-one-plan-one-deliver-one-engine)
**Date:** 2026-05-01
**Full text:** `git show mandrel-v2.16.0:docs/decisions.md`

Reworked the framework around an Epic-centric four-skill split with single-session fan-out, and retired the GitHub-label remote trigger. The Epic tier, the skill split, and the fan-out session are all gone; the trigger retirement stands and was never revisited.

---

## ADR 20260427-868a: Open-root dispatch-manifest schema; AJV fixture drift test as enforcement boundary (superseded)

**Status:** Superseded by [ADR 20260726-v2-story-collapse](#adr-20260726-v2-story-collapse-story-only-ticket-model-one-plan-one-deliver-one-engine)
**Date:** 2026-04-27
**Full text:** `git show mandrel-v2.16.0:docs/decisions.md`

Gave the dispatch manifest an open-root JSON schema policed by an AJV fixture-drift test. The dispatcher and its manifest were removed with the v2 collapse; the fixture-drift enforcement pattern survives on the lifecycle-event schemas.

---

## ADR 20260426-829a: Strip-then-analyze for TypeScript scoring; keep typhonjs-escomplex

**Status:** Accepted
**Date:** 2026-04-26
**Surface:** `.agents/scripts/lib/transpile.js`
**Epic:** #829

### Context

The maintainability and CRAP gates only scored `.js` and `.mjs`. TS-first
consumer repos (e.g. athlete-portal) hit a degenerate state on
`mandrel` 5.28.1: 21 candidate files scanned, 0 rows written,
because every `.js`/`.mjs` candidate was build-time scaffolding (eslint
configs, `astro.config.mjs`) not exercised by tests. The actual product
surface — TypeScript — was invisible to both gates, so neither
maintainability nor CRAP could produce a useful baseline against the
code consumers care about. Cyclomatic-complexity gating on the real
source was impossible.

The kernel — `typhonjs-escomplex@0.1.0` — uses an Esprima parser that
rejects TypeScript type annotations and JSX outright.

### Decision

Pre-transpile TypeScript and TSX sources to plain JavaScript in memory
via `ts.transpileModule`, then feed the result to the existing escomplex
kernel. `JsxEmit.ReactJSX` is used so JSX expressions become function
calls escomplex can read; `JsxEmit.Preserve` would leave JSX in the
output and Esprima would choke.

Rationale for keeping escomplex rather than swapping kernels:

1. **Type annotations carry no control flow.** `if (x: string)` and
   `if (x)` produce identical cyclomatic and cognitive complexity.
   A TS file's score via strip-then-analyze equals what its
   `tsc --target esnext` JS output would score under escomplex —
   semantics-preserving for every metric the kernel emits.
2. **Existing JS-only consumers see no scoring drift.** The CRAP
   `kernelVersion` bump (1.0.0 → 1.1.0) and MI report kernel bump
   (1.0.0 → 1.1.0) are version-label changes only; the per-file and
   per-method scores for unchanged JS sources are byte-identical.
   A snapshot test in `tests/baselines-byte-identical-js-only.test.js`
   pins this contract.
3. **Replacing escomplex is a multi-week project.** A `ts-morph` +
   custom walker rewrite would invalidate every consumer's committed
   baseline, force a coordinated refresh across the install base, and
   bake in a new kernel that hasn't seen the years of edge-case
   hardening escomplex has. The strip-then-analyze approach piggybacks
   on a battle-tested kernel and ships in a single point release.

`tsTranspilerVersion` is added to the CRAP baseline envelope so
consumers can detect transpiler drift. ~~Both `kernelVersion` and
`tsTranspilerVersion` mismatches **warn**, not fail~~ — consumers
pin-and-bump and need runway to refresh deliberately rather than
discovering the version bump from a hard CI red. `escomplexVersion`
mismatch continues to fail closed: a different kernel can change
scoring semantics without warning, which is exactly the silent drift
the gate exists to catch.

> **Amendment (Story #5077, 2026-08-28) — the two halves split.**
> `kernelVersion` still warns (`kernelDriftAxis`,
> `lib/baselines/envelope.js`, `severity: 'warn'`). `tsTranspilerVersion`
> now **fails closed**: the `ts-transpiler-drift` axis in
> `lib/baselines/kinds/crap.js` is `severity: 'fatal'` and short-circuits to
> `exitCode: 1`. The escalation is deliberate and argued in place — Story
> #4866 made a TS row's `startLine` an *original-source* coordinate resolved
> through the transpiler's sourcemap, and `startLine` is half the row identity
> key, so rows scored under a different transpiler are not comparable at all.
> Two guards bound the blast radius: an unstamped baseline is exempt (nothing
> to compare), and `hasTranspiledRows` exempts a pure-JavaScript tree, whose
> two coordinate systems coincide. A consumer bumping `typescript` in a
> TS-bearing repo gets a red gate and a re-seed instruction, not a warning.

### Alternatives considered

- **Replace `typhonjs-escomplex` with a TS-native walker (`ts-morph`).**
  Rejected. Multi-week effort, kernel risk, and a forced baseline
  refresh across all consumers with no compensating gain in scoring
  fidelity for the JS path.
- **Run a TS strip via custom regex / `@swc/core` / `esbuild`.**
  Rejected. Each adds a dep that's heavier than `typescript` (which
  most consumers already have as a dev-dep) and offers no upside over
  `ts.transpileModule` for this use case.
- **Use `tsc --noEmit` for a project-wide compile.** Rejected. Requires
  a resolvable `tsconfig.json` in the consumer; we deliberately don't
  trust consumer tsconfigs because they may reference paths the gate
  has no business resolving.

### Known limitations

`ts.transpileModule` does not preserve source line numbers verbatim.
JSX runtime imports add a leading line; interface elision shifts
subsequent code. Per-method coverage lookup against a vitest
`coverage-final.json` (which keys lines on the source) will see drifted
line numbers from escomplex (which sees the transpiled output). The
existing `compareCrap` line-drift fallback (same file + method, nearest
startLine wins) absorbs this for baseline comparison; per-method
coverage values may resolve to null on the first scan of a new TS
method, in which case the row is skipped from the baseline rather than
scored as zero. ~~Sourcemap-based line remapping is a future enhancement
and out of scope for 5.29.0.~~

> **Amendment (Story #5077, 2026-08-28) — the remap shipped.**
> `lib/transpile.js` requests `sourceMap` from `ts.transpileModule`, builds a
> `transpiledLine → originalLine` resolver over Node's built-in `SourceMap`,
> and strips the trailing `sourceMappingURL` so the MI emit stays
> byte-identical. What still falls back: a generated line with no mapping
> resolves to `null`, and the nearest-`startLine` drift fallback described
> above absorbs that case. Story #4866 records the consequence — a TS row's
> `startLine` is an original-source coordinate, which is why
> `tsTranspilerVersion` joined the stamp set and why its drift axis is fatal
> rather than a warning.

### Consequences

TS-first repos can adopt the gates without rewriting their build to
emit JS. Existing JS-only repos see a one-time warning on first
`crap:check` / `maintainability:check` after upgrading, directing them
to `npm run crap:update` / `npm run maintainability:update`. Their
score numbers don't change. The scoring kernel is unchanged, so future
ADRs about complexity ranges and tier thresholds remain valid.

> **Amendment (Story #5336, 2026-09-14) — the shell went, the kernel stayed.**
> Rationale 3 above ("replacing escomplex is a multi-week project") is narrowed,
> not overturned. `typhonjs-escomplex` was a shell around four packages that do
> the work: a ~100-LOC parser shim over `@babel/parser` and a generic plugin bus
> used as a hardcoded two-plugin synchronous dispatcher. Both were Babel-6
> transpiled, and nine packages of plumbing hung off them. Those two layers are
> now in-repo (`.agents/scripts/lib/escomplex-kernel.js`); the metric core —
> `typhonjs-escomplex-commons`, `escomplex-plugin-metrics-module`,
> `escomplex-plugin-syntax-babylon`, `typhonjs-ast-walker` — is untouched and
> still computes every score, so the decision to keep the scoring kernel and to
> strip-then-analyze for TypeScript both stand, as does every ADR about
> complexity ranges and tier thresholds.
>
> **What it did not buy.** The change was proposed to remove the deprecated
> `core-js@2`. It does not: four metric-core packages `require`
> `babel-runtime/core-js/*` themselves, so it is load-bearing for the code that
> stays. A first attempt (#5333) was blocked on exactly that and re-planned.
> What the change does buy is an honest closure — `babel-runtime` is required by
> those packages and declared by none of them, so it resolved only because the
> removed plumbing hoisted it. It is now declared and preflight-enforced.
> Removing `core-js` requires vendoring the metric core or replacing the metric
> implementations, both of which stayed out of scope.
>
> **Equivalence is pinned, not argued.** The displaced shell becomes
> uninstallable, so `tests/fixtures/escomplex-kernel-parity/` records its output
> — captured under it beforehand, provenance-stamped — and the parity test
> refuses to run when the resolved `@babel/parser` major differs. Scores did not
> move, so no baseline was recut and no floor re-tuned.
>
> **One new uncontrolled input.** `.agents/` materializes into the consumer
> root, so `@babel/parser` resolves from *their* tree, and 8.x rejects names in
> the fixed plugin list. A manifest range documents that; it does not enforce
> it. The kernel therefore asserts the resolved major at load, and preflight
> gained a major-level range check.
>
> Separately, the `escomplexVersion` stamp now names
> `escomplex-plugin-metrics-module`, which owns the metric math, rather than the
> shell that never computed one; the value is unchanged (both `0.1.0`). The
> `escomplex-mismatch` compatibility axis was **removed**: declared `fatal`, it
> could not fire in either direction — the loaded-envelope pass excluded it as
> vacuous and the peer pass back-filled the value from the running scorer before
> comparing it against the running scorer.

## ADR 20260425-773a: CRAP gate becomes hard-enforcing

**Status:** Accepted
**Date:** 2026-04-25
**Surface:** `baselines/crap.json`
**Epic:** #773

### Context

The CRAP gate (Change Risk Anti-Patterns: `c² · (1 − cov)³ + c`) shipped in
the codebase but no canonical `baselines/crap.json` existed because no
automated coverage capture flowed into the gate. The gate self-skipped on
the missing baseline, producing false-clean reports across all three
firing sites (close-validation, pre-push, CI).

### Decision

Bootstrap `baselines/crap.json` from a real `npm run test:coverage` +
escomplex pass and ship it as the canonical baseline. Remove the
informational early-return from `check-crap.js` (annotated, Story #6183: the
check now runs as `check-baselines.js --gate crap`) so a missing baseline
becomes a hard fail with a clear bootstrap-instruction message at all
three firing sites. Operators bootstrap explicitly via
`npm run crap:update` + a `baseline-refresh:` commit.

### Consequences

A regression now actually blocks merge instead of producing a false
"clean" report. The top-10 method hotspots above CRAP 50 were eliminated
in the same Epic; the long-tail of ten methods at CRAP 50–72 is tracked
as a follow-on story.

## ADR 20260425-773b: Decompose two further large modules behind byte-identical facades

**Status:** Accepted
**Date:** 2026-04-25
**Surface:** `.agents/scripts/lib/worktree/lifecycle-manager.js`
**Epic:** #773

### Context

`providers/github.js` and `lib/worktree/lifecycle-manager.js` were the
next two MI-ratchet outliers after the v5.13.0 facade pass. Both had
absorbed ~50% growth since the previous decomposition and were now the
single largest concentrations of provider-side and worktree-side code.

### Decision

Apply the **facade + responsibility-bounded submodules** pattern (already
documented in `docs/patterns.md`) to both. Each top-level file becomes a
≤250 LOC facade re-exporting submodules under `providers/github/*` and
`lib/worktree/lifecycle/*`. Submodules thread a shared `ctx` rather than
importing each other (ctx-threading discipline). Public class surface and
import paths stay byte-identical; only internals move.

### Consequences

Same pattern as v5.13.0, three more concrete applications. Future growth
in either area lands in a focused submodule rather than re-bloating the
facade. Tests pass unchanged because the public surface is preserved.

## ADR 20260425-730a: Consolidate `agentSettings` into a grouped, schema-validated contract (superseded)

**Status:** Superseded by [ADR 20260828-5077e](#adr-20260828-5077e-agentrcjson-has-a-closed-five-block-top-level-there-is-no-agentsettings-namespace)
**Date:** 2026-04-25
**Full text:** `git show mandrel-v2.34.0:docs/decisions.md`

Reorganised an `agentSettings` namespace into four typed sub-blocks (`paths`, `commands`, `quality`, `limits`). The namespace is now rejected by the schema and the four blocks did not survive as a group; `.agentrc.json` has a closed five-block top level.

---

## ADR 20260424-702a: Retire mandrel MCP

**Status:** Accepted
**Date:** 2026-04-24
**Surface:** `scripts/post-structured-comment.js`
**Materially dead (in part):** the core decision holds — the framework ships no
MCP server — but its "one entry point per capability" consequence does not.
The Surface file has **no production importer**: `code-review.js`,
`run-epilogue.js`, and `single-story-init.js` import `upsertStructuredComment`
from `lib/orchestration/ticketing.js` directly, and the CLI is named only in
two script-name allowlists and its own test. The check passes on a file
nothing calls.
**Epic:** #702

**Supersedes:** ADR-20260422-441b (*Canonical structured-comment writer is the MCP tool*),
which is retained below for historical context only — its conclusion no longer
applies now that the MCP server is gone.

### Context

Version 5.0 introduced the `mandrel` MCP server
(`.agents/scripts/mcp-orchestration script`) as a JSON-RPC 2.0 facade over the
orchestration SDK. The stated goal was letting an MCP-capable host (Claude
Desktop, Cursor) call `dispatch_wave`, `hydrate_context`,
`transition_ticket_state`, `cascade_completion`, `post_structured_comment`,
`select_audits`, and `run_audit_suite` natively instead of spawning shell
subprocesses.

By early 2026-04 two costs had compounded against that value:

- **Surface duplication.** Every orchestration capability already shipped as
  a Node CLI wrapper around the same SDK (`dispatcher.js`,
  `context-hydrator.js`, `update-ticket-state.js`,
  `post-structured-comment.js`, `audit-orchestrator.js`). The MCP server was
  a second entry point to the same code path — two schemas to keep in sync,
  two permission surfaces to validate, two places for a structured-comment
  marker to drift. Epic #380's retro-routing regression (a retro body was
  mis-posted through the webhook because the MCP tool's `type` enum missed
  `retro`) and Epic #441's marker-shape fixes (ADR-20260422-441b) were both
  direct consequences of that duplication.
- **Operator ergonomics.** `.mcp.json` became the canonical home for
  `NOTIFICATION_WEBHOOK_URL` (v5.8.0 consolidation), which meant operators
  had to provision one file for secrets that their IDE's MCP host would
  also read. Fresh checkouts needed the file before `/sprint-execute` would
  find a webhook. Worktrees had to bootstrap-copy it into every isolated
  tree. Every surface that resolved the webhook had to traverse two code
  paths. Epic #710 traced the test webhook leak behaviour back to this
  dual sourcing.

### Decision

Retire the `mandrel` MCP server and its companion artefacts:

- Delete `.agents/scripts/mcp-orchestration script` and everything under
  `.agents/scripts/lib/mcp/` and `.agents/scripts/mcp/`.
- Delete the dedicated MCP docs (`.agents/MCP.md`, `docs/mcp-setup.md`).
- Drop the `mandrel` block from `.agents/default-mcp.json` and stop
  shipping a template that advertises the server.
- Collapse webhook resolution to env-only: `NOTIFICATION_WEBHOOK_URL` is
  read from the process environment (loaded from `.env` locally, or set in
  the Claude Code web environment-variables UI). `.mcp.json` is no longer
  consulted.
- Keep the existing Node CLI wrappers under `.agents/scripts/` as the sole
  consumer interface to the orchestration SDK.

Third-party MCP servers an operator wants to wire into their IDE
(`@modelcontextprotocol/server-github`, `context7`, etc.) remain
unaffected — `.mcp.json` is still a valid file in that role, it just
doesn't carry a framework-shipped entry anymore.

### Where the capabilities live now

Unlike the backticked paths in an entry's body, this table is a migration list
an operator *acts on*, so it is kept current rather than frozen at its
2026-04-24 wording (original: `git show mandrel-v2.16.0:docs/decisions.md`).

| Retired MCP tool                               | Successor                                                                                                                                    |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `mcp__mandrel__dispatch_wave`          | No CLI. Multi-Story ordering is `node .agents/scripts/stories-wave-tick.js` over `lib/wave-runner/ready-set.js`, driven by `/deliver`; the `dispatcher.js` entry script and the dispatch manifest were deleted in v2. |
| `mcp__mandrel__hydrate_context`        | `node .agents/scripts/plan-context.js` for the `/plan` authoring envelope and `node .agents/scripts/resolve-stories.js` for the delivery envelope; the single `hydrate-context.js` CLI was deleted. |
| `mcp__mandrel__transition_ticket_state`| `node .agents/scripts/update-ticket-state.js --ticket <id> --state <state>` (auto-cascades on `agent::done`).                                |
| `mcp__mandrel__cascade_completion`     | Inlined into `update-ticket-state.js`; also runs at Story close inside `single-story-close.js`.                                              |
| `mcp__mandrel__post_structured_comment`| `node .agents/scripts/post-structured-comment.js --ticket <id> --marker <marker> --body-file <path>`; lib code imports `upsertStructuredComment` from `lib/orchestration/ticketing.js` directly. |
| `mcp__mandrel__select_audits`          | No CLI. `selectAudits()` from the `lib/audit-suite/index.js` SDK barrel; the `select-audits.js` entry script was deleted. |
| `mcp__mandrel__run_audit_suite`        | No CLI. `runAuditSuite()` from the same barrel; the `run-audit-suite.js` entry script was deleted. |

The SDK modules under `.agents/scripts/lib/orchestration/` (the things
these tools delegated into) are unchanged — the retirement is a surface
removal, not a logic change.

### Consequences

- **Positive:** One entry point per capability; one schema per argument
  shape; one place for a marker contract to live. Structured-comment
  `type` drift (ADR-20260422-441b) is no longer a possible failure mode
  because there is no parallel writer.
- **Positive:** `.mcp.json` is no longer load-bearing for framework
  orchestration; operators provision secrets in `.env` (local) or the
  Claude Code web env-var UI (web); `.mcp.json` is reserved for the
  MCP host's own discovery of third-party servers.
- ~~**Positive:** Worktree bootstrap drops `.mcp.json` from its copy list;
  one fewer file to keep in sync across isolated trees.~~ *(Amended, Story
  #5077: it did not. `.mcp.json` is still listed in
  `WORKTREE_ISOLATION_DEFAULTS.bootstrapFiles`
  (`lib/config/worktree-isolation.js`), mirrored by `DEFAULT_WORKSPACE_FILES`
  in `lib/workspace-provisioner.js`, and is copied into every worktree. The
  retention is deliberate and consistent with the bullet above: the file may
  carry third-party MCP secrets an isolated tree needs, so it stopped being
  load-bearing for framework orchestration without ceasing to be an operator
  secrets file.)*
- **Negative (breaking):** Operators who previously relied on the IDE
  invoking tools natively must now invoke the Node CLIs directly (or let
  the `/sprint-*` workflows invoke them, which they already did). The
  CLI mapping above is the migration list.
- **Negative (breaking):** Operators who kept `NOTIFICATION_WEBHOOK_URL`
  or `GITHUB_TOKEN` only in `.mcp.json` must move them to `.env` (local)
  or the Claude Code web env-var UI. The notifier resolver no longer
  reads `.mcp.json`.
- **Negative (fork-aware):** Consumer repos that pulled
  `.agents/default-mcp.json` into their own `.mcp.json` must remove the
  `mandrel` entry during their next submodule bump; leaving it
  in place resolves to a now-missing script path.

### Alternatives considered

- **Keep the MCP server, deduplicate the schemas.** Rejected: the
  duplication was *between* the MCP tool layer and the CLI wrappers, not
  within the tool layer. Consolidating one side still leaves two surfaces.
- **Delete the Node CLIs instead, keep MCP as the only surface.** Rejected:
  the CLIs are invoked directly by the `/sprint-*` workflows, by
  `remote-bootstrap.js` under GitHub Actions, and by consumer projects'
  own scripts. They are not optional; the MCP server was.
- **Keep the MCP server but move webhook resolution to env-only.**
  Rejected: solves the leak symptom without addressing the duplication
  cost. The Epic #710 audit concluded the surface itself was the
  liability, not the specific webhook lookup.

---

## ADR 20260424-668a: Resolve `worktreeIsolation.enabled` from environment, not config

**Status:** Accepted
**Date:** 2026-04-24
**Surface:** `.agents/scripts/lib/config/runtime.js`
**Epic:** #668

### Context

Two execution environments coexist for `/sprint-execute`: local Claude Code
sessions on a developer machine (one shared filesystem, multiple agents) and
web Claude Code sessions at claude.ai/code (each session is its own sandboxed
clone). The shared-filesystem coordination problem that `.worktrees/` solves
locally does not exist on web — the session itself is already an isolated
clone. A single committed `delivery.worktreeIsolation.enabled` value
cannot serve both: flipping it between local and web runs would pollute git
history and confuse other contributors.

### Decision

`delivery.worktreeIsolation.enabled` becomes a **resolved** value, not
just a read value. `resolveWorktreeEnabled(opts, env)` in
`lib/config-resolver.js` consults environment signals before falling back to
the committed config. Precedence:

1. `env.AP_WORKTREE_ENABLED === 'true'` → `true` (explicit operator override).
2. `env.AP_WORKTREE_ENABLED === 'false'` → `false` (explicit operator
   override).
3. `env.CLAUDE_CODE_REMOTE === 'true'` → `false` (web-session auto-detect).
4. Otherwise → committed `delivery.worktreeIsolation.enabled`.

The same resolver also publishes `runtime.sessionId`, preferring
`CLAUDE_CODE_REMOTE_SESSION_ID` when available (set automatically inside web
sessions) and falling back to a hostname+pid+random short-id. The committed
config is read-only at runtime; no workflow writes it.

### Consequences

- **Positive:** One committed config, two execution environments, no git-
  history thrash. Web sessions auto-disable worktrees; local sessions retain
  the v5.7.0 isolation behaviour. Operators can force either mode locally with
  one env var.
- **Positive:** `runtime.sessionId` is a stable per-process identity, resolved
  alongside the worktree flag with no separate identity layer required.
  *Amended (Story #5077, 2026-08-28):* it is **computed but not surfaced**.
  The bullet used to claim a startup `[ENV] sessionId=…` log line; no such line
  is emitted — the startup emitter prints only the worktree line, and the
  `[ENV] sessionId=` literal survives nowhere in `.agents/scripts`, `lib` or
  `bin`. `resolveRuntime` still computes the value
  (`lib/config/runtime.js`), but it has no consumer outside that module: the
  original one, the claim-protocol pool mode, was retired in Story #909, and
  the diagnostics justification for keeping the field is itself unrealized.
  Read the field as reserved, not as an operator-visible correlation id.
- **Negative:** The resolver consumes process environment, not config — typos
  in env var names fall through silently to the next rule. Mitigated by
  string-equality matching (`'true'` / `'false'` literal) so `"0"` / `""` /
  truthy-but-non-matching values cannot accidentally flip the flag.
- **Negative:** The worktree-off path is exercised less often than the
  worktree-on path on local machines. ~~Mitigated by a diff test that runs the
  same fixture both ways and asserts the on-branch logs are byte-identical to
  a saved baseline.~~ *Amended (Story #5077, 2026-08-28):* no such comparison
  exists. `tests/story-off-branch-e2e.test.js` builds a `Set` of expected log
  prefixes and then asserts only that the set is non-empty — an assertion that
  cannot fail — and the named baseline `tests/fixtures/off-branch-baseline.md`
  has no reader anywhere in the repo. What genuinely covers the path is the
  file's other cases, which drive the off-branch flow directly. Do not judge a
  log-shape change safe on the strength of the mitigation as originally
  written.

### Alternatives considered

- **Two committed configs (`.agentrc.web.json` / `.agentrc.local.json`).**
  Rejected: would require runtime selection logic anyway and operators would
  still hand-edit one to ship.
- **Auto-detect via `git worktree list` size or filesystem inspection.**
  Rejected: indirect signal, unreliable in CI and exotic environments. The
  explicit `CLAUDE_CODE_REMOTE` marker Anthropic ships in web is the right
  contract.
- **Dedicated `/sprint-execute-web` slash command.** Rejected: forks the
  codepath. The Epic's hard requirement was operator parity — the same
  command, with the same contract, working in both environments.

---

## Earlier ADRs (001 / 002 / 003)

ADRs 001–003 (April 9–17, 2026) predate the Epic-#900 terminology rework
and are preserved in the project's Git history. ADR 004
(Gherkin Standards) remains active and is documented below.

## ADR 004: Gherkin Standards as Sole SSOT for BDD Tags & Forbidden Patterns

**Status:** Accepted
**Date:** 2026-04-19
**Surface:** `.agents/rules/gherkin-standards.md`
**Epic:** #269

### Context

Epic #269 introduces a BDD authoring framework: one rule
(`.agents/rules/gherkin-standards.md`), two skills
(`skills/stack/qa/gherkin-authoring`, `skills/stack/qa/playwright-bdd`), one
acceptance-execution workflow (the headless BDD runner, later retired in
Epic #3214 in favor of the agent-driven `/qa-run`), and a pyramid-aware
rewrite of `testing-standards.md`. Without a single source of truth for the tag taxonomy
and forbidden patterns, the two skills and every consuming project would
inevitably drift into parallel vocabularies — exactly the failure mode that
made Cucumber suites unmaintainable in earlier industry cycles.

### Decision

`.agents/rules/gherkin-standards.md` is the **sole** SSOT for:

- the canonical tag taxonomy (`@smoke`, `@risk-high`, `@platform-*`,
  `@domain-*`, `@flaky`, `@skip`) — *`@skip` was added to the rule after this
  ADR was written (Story #5077 records it here); it is a scaffold-gating tag
  for behavior planned but not yet implemented, deliberately distinct from
  `@flaky`, which marks a stability problem. Its arrival by an amendment to
  the rule rather than to this entry is the SSOT protocol below working as
  designed — read the rule for the live set, never this list;*
- the forbidden-pattern list (SQL/ORM calls, status codes, DOM selectors, raw
  URLs, payloads, framework names, explicit waits);
- Scenario Outline conventions, selector discipline, and the step-reuse
  protocol.

Skills and workflows MUST reference the rule rather than restate it. Additions
to the taxonomy require a PR that updates the rule before use. The
`testing-standards.md` pyramid rule is the companion SSOT for tier-placement of
assertions; acceptance-tier scenarios defer shape-of-data concerns to contract
tests rather than encoding them in `.feature` files.

### Consequences

-   **Positive:**
    -   One place to look for the tag grammar; reviewers can mechanically
        reject unknown tags.
    -   `gherkin-authoring` and `playwright-bdd` stay focused on *how* and
        *when* without redefining *what*.
    -   The audit from Task #294 becomes a repeatable pattern — grep the
        skills for redefinition, point at the rule.
-   **Negative:**
    -   Rule-level changes are higher friction than editing a skill; adding a
        new domain tag requires a PR to the rule.
-   **Mitigation:**
    -   `@domain-<slug>` is extensible by design — consumers pick their own
        slug without touching the rule. Only the top-level tag *categories*
        are closed.

---

## ADR 20260420-297: Decompose oversized orchestration modules via facade pattern

**Status:** Accepted
**Date:** 2026-04-20
**Surface:** `.agents/scripts/lib/worktree-manager.js`
**Epic:** #297

### Context

Three orchestration-SDK modules grew past the point where a single file
usefully described a single responsibility: `lib/worktree-manager.js`
(1,234 LOC), `lib/orchestration/dispatch-engine.js` (874 LOC), and
`lib/presentation/manifest-renderer.js` (600 LOC). The 5.12.3 clean-code
audit flagged them as the top structural-complexity outliers in the
repository. The DRY portion of the audit had already been addressed via
new shared utilities (`lib/risk-gate.js`, `lib/label-constants.js`,
`lib/path-security.js`, `lib/error-formatting.js`,
`lib/issue-link-parser.js`). What remained was purely a structural
decomposition.

### Decision

Split each target file into cohesive submodules, then reduce the original
file to a **thin facade** that re-exports the same public symbols.

- `lib/worktree-manager.js` → 223-LOC facade composing `lib/worktree/`
  submodules (`lifecycle-manager`, `node-modules-strategy`,
  `bootstrapper`, `inspector`).
- `lib/orchestration/dispatch-engine.js` → 196-LOC coordinator composing
  `wave-dispatcher`, `risk-gate-handler`, `health-check-service`,
  `epic-lifecycle-detector`, `dispatch-pipeline`, and `dispatch-logger`.
- `lib/presentation/manifest-renderer.js` → 175-LOC facade composing
  `manifest-formatter` (pure) and `manifest-persistence` (fs I/O).

The facade files are the **only** part of the stable public surface;
submodule paths are internal implementation detail.

> **Amendment (Story #5077, 2026-08-28) — two of the three targets are gone.**
> The v2.0.0 Story-only cutover (commit `c9491739`) deleted
> `lib/orchestration/dispatch-engine.js` and
> `lib/presentation/manifest-renderer.js`, and with them the whole
> `lib/presentation/` directory; the callers the Positive consequence names —
> `dispatcher.js`, `sprint-story-init.js`, `sprint-story-close.js` — went the
> same way. **The stable-public-surface clause now scopes to one file:**
> `.agents/scripts/lib/worktree-manager.js`, which still composes its
> `lib/worktree/` submodules and still carries the backwards-compat `_*`
> delegates flagged as debt below. The pattern itself is unaffected and is
> documented in `docs/patterns.md`; what changed is the set of files it is
> currently applied to. The Decision text above is left intact as the 2026-04
> record.

### Consequences

-   **Positive:**
    -   No caller needs to change — `dispatcher.js`,
        `mcp-orchestration script`, `sprint-story-{init,close}.js`, and every
        test file continue to import from the existing paths.
    -   Each submodule owns one responsibility and is individually
        unit-testable; 65 new per-submodule tests landed alongside the
        refactor (13 manifest + 35 worktree + 17 orchestration).
    -   Future behaviour changes touch the submodule that owns the
        concern, not a 1,000-LOC grab-bag.
-   **Negative:**
    -   The facade carries a handful of backwards-compat `_*` delegate
        methods on `WorktreeManager` so the existing 46-test
        `worktree-manager.test.js` keeps passing without edits. They are
        technical debt to be retired once those tests migrate to
        per-submodule imports.
    -   One new lazy-VerboseLogger implementation (`dispatch-logger.js`)
        duplicates the pattern used elsewhere in the codebase.
-   **Mitigation:**
    -   Retro action items track both the delegate retirement and the
        lazy-logger consolidation.
    -   Downstream consumers are explicitly told (in `architecture.md`
        and this ADR) that only the facade paths are stable — submodule
        paths may be renamed without a major version bump.

---

## ADR-20260421-321a: Epic-level remote orchestration via GitHub label trigger (superseded)

**Status:** Superseded by [ADR 20260501-900a](#adr-20260501-900a-epic-centric-workflow-rework--four-skill-split-single-session-fan-out-retire-github-triggers-superseded)
**Date:** 2026-04-21
**Full text:** `git show mandrel-v2.16.0:docs/decisions.md`

Triggered Epic-level orchestration from a GitHub label via `epic-orchestrator.yml` + `remote-bootstrap.js`. Retired by 900a, which removed GitHub triggers outright; delivery is operator-invoked only.

---

## ADR-20260421-321b: Retire `risk::high` runtime gating

**Status:** Accepted (Epic #321 Story #334, v5.14.0).
**Date:** 2026-04-21
**Surface:** `.agents/instructions.md`
**Materially dead:** the outcome holds — no runtime `risk::high` gate
exists — but every mechanism below is gone and the Surface is a doc file
that cannot witness it either way. `risk-gate-handler.js`,
`wave-dispatcher.js`, `story-close.js` are absent;
`handleRiskHighGate` / `handleHighRiskGate` occur nowhere but here; and
`hitl.riskHighApproval` / `hitl.riskHighRuntimeGate` are not config keys —
the escape hatch this ADR preserved went with the in-process stratum.
Read the Decision as a 2026-04 record, not as live wiring.

-   **Context:** `risk-gate-handler.js` halted the dispatcher on
    `risk::high` tasks, and `story-close.js` halted close for
    `risk::high` stories. In the new HITL-minimal model this becomes
    two per-ticket gates the orchestrator must pause on — incompatible
    with unattended remote runs.
-   **Decision:** The runtime halt is removed. `handleRiskHighGate`
    reduces to a log-only warning; `wave-dispatcher.js` dispatches
    `risk::high` tasks unconditionally; `story-close.js` gates
    only when both `hitl.riskHighApproval` **and**
    `hitl.riskHighRuntimeGate` are explicitly `true` (both default
    `false`). The label is preserved — retros and planning can still
    query it as metadata.
-   **Alternatives considered:** rename the label to
    `metadata::risk-high` to make its informational nature legible —
    deferred to Epic #349 as it is a breaking taxonomy change.
-   **Consequences:**
    -   Destructive-action containment moves from runtime approval to
        (a) GitHub branch protection on `main`, (b) executor sub-agent
        `agent::blocked` escalation when an unauthorized destructive
        action is detected, (c) `epic::auto-close` as a deliberate
        opt-in that must be set at dispatch.
    -   `handleHighRiskGate` in `story-close.js` becomes dead
        code behind a hidden opt-in flag — cleanup tracked in Epic
        #349 Wave 0.

---

## ADR-20260422-380a: Two-stage Windows worktree reap (fs.rm retry + deferred sweep)

**Status:** Accepted (Epic #380 Story #386, v5.15.1).
**Date:** 2026-04-22
**Surface:** `.agents/scripts/lib/worktree/lifecycle-manager.js`

-   **Context:** The v5.7.0 worktree-per-story model ships a clean
    `reap` path for POSIX, but on Windows `git worktree remove` + the
    follow-up `fs.rm` routinely fail with `EBUSY` / `ENOTEMPTY` because
    antivirus, indexing, and `node_modules` file handles hold the
    directory open for seconds after the merge completes. The v5.15.0
    symptom was `branchDeleted: false` from `/sprint-story-close` plus
    orphan `.worktrees/story-<id>/` residue that broke the next
    `npm run lint` (nested `biome.json` in the orphan was picked up).
-   **Decision:** Reap is now a two-stage operation inside
    `lifecycle-manager.js`:

    1. Primary path retries `fs.rm(..., { recursive: true, force: true,
       maxRetries, retryDelay })` on `EBUSY` / `ENOTEMPTY`.
    2. Anything still pinned after retry is queued into
       `.worktrees/.pending-cleanup.json` and drained on the next
       worktree-manager run by `worktree-sweep.js`.

-   **Explicitly rejected approaches:**
    -   **Shelling out to `rm -rf` / `cmd /c rd /s /q`** — makes the
        deletion opaque to Node, silently succeeds while antivirus is
        still scanning, and would require per-platform branching. The
        `fs.rm` retry path surfaces real errors and is test-drivable
        with an injected adapter.
    -   **Switching the default `node_modules` strategy to `symlink` or
        `pnpm-store`** to shrink the reap surface — rejected; the
        `per-worktree` strategy is the only one that is correct on every
        platform and CI image, and the original Epic #229 ADR
        (ADR 003) documents why. The Windows reap problem is worth
        fixing on its own terms without touching the install model.
    -   **Global mutex around reap** — rejected for the same reason the
        fetch path refused one: it would erase the parallelism the
        worktree model is designed to enable.
-   **Consequences:**
    -   `/sprint-story-close` reports `branchDeleted: true` on Windows
        across the common antivirus failure modes; the remaining tail
        is handled asynchronously by the sweep.
    -   New artefact: `.worktrees/.pending-cleanup.json` (see
        `docs/data-dictionary.md#8-epic-380-artefacts-v5151`).
    -   Orphan-worktree biome lint block (documented in operator
        auto-memory) disappears once the sweep drains a queued entry.

---

## ADR-20260422-380b: `/sprint-retro` routes through provider.postComment, not notify.js (superseded)

**Status:** Superseded by [ADR 20260510-sdl-collapse](#adr-20260510-sdl-collapse-5400--collapse-to-epic-plan--epic-deliver-fold-retro-into-deliver-tail-superseded)
**Date:** 2026-04-22
**Full text:** `git show mandrel-v2.16.0:docs/decisions.md`

Routed `/sprint-retro` through `provider.postComment` instead of `notify.js`. The retro command was folded into the deliver tail and then removed; `notify.js` survives as the operator-notification surface only.

---

## ADR-20260422-413a: Pre-wave spawn smoke-test + post-wave commit assertion (superseded)

**Status:** Superseded by [ADR 20260726-v2-story-collapse](#adr-20260726-v2-story-collapse-story-only-ticket-model-one-plan-one-deliver-one-engine)
**Date:** 2026-04-22
**Full text:** `git show mandrel-v2.16.0:docs/decisions.md`

Guarded wave dispatch with a pre-wave spawn smoke-test and a post-wave commit assertion, so a silent fan-out failure could not read as success. Waves are gone; the equivalent guard is the close pipeline’s wrong-tree guard plus the terminal envelope’s explicit gate verdicts.

---

## ADR-20260422-413b: `sprint-story-close` recovery via explicit --resume / --restart (superseded)

**Status:** Superseded by [ADR 20260726-v2-story-collapse](#adr-20260726-v2-story-collapse-story-only-ticket-model-one-plan-one-deliver-one-engine)
**Date:** 2026-04-22
**Full text:** `git show mandrel-v2.16.0:docs/decisions.md`

Made `sprint-story-close` recovery explicit via `--resume` / `--restart` rather than inferred. The script is gone; recovery is now a read-only probe (`deliver-recover.js`) that prints one next command.

---

## ADR-20260422-441a: Force-reap worktrees whose Story branch is already merged

**Status:** Accepted in part (Epic #441 Story #451, v5.15.3) — the rule stands;
the `/sprint-close` Phase 4 mechanics below are superseded by
[`20260726-v2-story-collapse`](#adr-20260726-v2-story-collapse-story-only-ticket-model-one-plan-one-deliver-one-engine),
which retired the `sprint-*` surface outright. The
force-reap-when-already-merged rule now lives in the protected boot sweep
(`boot-sweep.js`), which reaps a local branch only when its PR is MERGED
and HEAD matches the merged `headRefOid`; content-merged branches are
report-only.
**Date:** 2026-04-22
**Surface:** `.agents/scripts/boot-sweep.js`

-   **Context:** Epic #413's `/sprint-close` Phase 4 reaper left 3 of 6
    worktrees orphaned (`story-420`, `story-423`, `story-424`) with
    `reap-skipped: uncommitted-changes`, even though every Story branch
    had already merged into `epic/413`. The "uncommitted" content was
    biome-format drift and already-merged agent edits — safe to
    discard, but the reaper's conservative default preserved them and
    required manual `rmdir` + `git worktree prune` + `git branch -D`.
-   **Decision:** When `git merge-base --is-ancestor` confirms the
    Story branch is already part of `epic/<id>`, Phase 4 force-reaps
    the worktree by default (`git worktree remove --force` + prune +
    `branch -D`). The destructive step is bounded to "already-merged"
    state, so the only content at risk is post-merge drift. A
    `--no-reap-discard-after-merge` flag restores the prior
    conservative behavior. Force-reap emits a `friction` structured
    comment naming the Story and listing the discarded paths so the
    signal isn't lost.
-   **Alternatives considered:**
    -   Move the assertion check before the reaper (so the reap runs
        against the still-unmerged branch) — rejected; it conflates
        merge state with reap state and does not solve the "Windows
        worktree is EBUSY because a process holds a file handle" case.
    -   Require every close to commit format drift onto the Story
        branch before merging — rejected; increases pre-merge noise
        without changing the post-merge "discard is safe" property.
-   **Consequences:**
    -   The manual reap recipe becomes obsolete for the `already-merged`
        case; truly-in-progress worktrees are now the exclusive domain
        of the `--no-` override.
    -   Operators who intentionally leave work-in-progress in a
        worktree after close must pass the override explicitly.

## ADR-20260422-441b: Canonical structured-comment writer is the MCP tool (superseded)

**Status:** Superseded by [ADR 20260424-702a](#adr-20260424-702a-retire-mandrel-mcp)
**Date:** 2026-04-22
**Full text:** `git show mandrel-v2.16.0:docs/decisions.md`

Named the mandrel MCP tool the canonical structured-comment writer. The MCP server was retired two days later; `post-structured-comment.js` is the canonical writer.

---

## ADR-20260423: Trust the ticket, not the pipe — idle-timeout ground truth (superseded)

**Status:** Superseded by [ADR 20260726-v2-story-collapse](#adr-20260726-v2-story-collapse-story-only-ticket-model-one-plan-one-deliver-one-engine)
**Date:** 2026-04-23
**Full text:** `git show mandrel-v2.16.0:docs/decisions.md`

Treated the ticket, not the sub-agent stdout pipe, as ground truth for idle-timeout decisions during Epic fan-out. There is no dispatch pipe and no idle timeout in v2; the ticket-is-ground-truth principle survives in the label-driven state model.

---

## ADR-20260423-511a: Features remain in the cascade; Epics and Planning do not (superseded)

**Status:** Superseded by [ADR 20260611-two-tier-hierarchy](#adr-20260611-two-tier-hierarchy-remove-the-feature-tier-epic--story-superseded)
**Date:** 2026-04-23
**Full text:** `git show mandrel-v2.16.0:docs/decisions.md`

Kept Feature tickets inside the completion cascade while excluding Epics and planning tickets. The Feature tier was deleted, taking the cascade rule with it.

---

## ADR-20260423-511b: `transitionTicketState.fromState` lookup keeps its swallow, now with a debug log

**Status:** Accepted
**Date:** 2026-04-23
**Surface:** `.agents/scripts/providers/github/tickets.js`

-   **Epic:** #511
-   **Context:** `transitionTicketState()` wraps the prior-state label
    lookup in a silent try/catch — any error leaves `fromState` as `null`
    and downstream notifier payloads ship `{ fromState: null, toState: … }`.
    The review under Epic #511 asked: deliberate or accidental?
-   **Decision:** Deliberate — keep swallowing. A transient network flake
    reading the prior label must not block a legitimate state transition;
    the transition itself is the authoritative event. Add a `debug`-level
    log so the operator can correlate a null `fromState` with the
    underlying error, and document `null` as a valid value in the notifier
    payload contract.
-   **Consequences:**
    -   Transitions remain resilient to read flakes.
    -   Consumers that branch on `fromState` must handle `null`
        explicitly (existing contract now documented).
    -   Silent failures are observable at `debug` log level.

---

## ADR-20260423-511c: Dispatch-manifest writes are atomic (tmp + rename) (superseded)

**Status:** Superseded by [ADR 20260726-v2-story-collapse](#adr-20260726-v2-story-collapse-story-only-ticket-model-one-plan-one-deliver-one-engine)
**Date:** 2026-04-23
**Full text:** `git show mandrel-v2.16.0:docs/decisions.md`

Made dispatch-manifest writes atomic (write-tmp + rename) so a crashed dispatcher could not leave a half-written manifest. The manifest is gone; the atomic-write discipline survives in the baseline and ledger writers.

---

## ADR-20260424-553a: Bounded-concurrency + TTL cache for epic-runner fanout (superseded)

**Status:** Superseded by [ADR 20260726-v2-story-collapse](#adr-20260726-v2-story-collapse-story-only-ticket-model-one-plan-one-deliver-one-engine)
**Date:** 2026-04-24
**Full text:** `git show mandrel-v2.16.0:docs/decisions.md`

Bounded the Epic-runner fan-out with a concurrency cap and a TTL cache over provider reads. The Epic runner is gone; the primitive survives as `lib/util/concurrent-map.js`, now consumed by `resolve-stories.js` and the provider clients.

---

## ADR-20260424-553b: Per-phase timing as a first-class epic-runner surface (superseded)

**Status:** Superseded by [ADR 20260726-v2-story-collapse](#adr-20260726-v2-story-collapse-story-only-ticket-model-one-plan-one-deliver-one-engine)
**Date:** 2026-04-24
**Full text:** `git show mandrel-v2.16.0:docs/decisions.md`

Made per-phase timing a first-class Epic-runner surface, posting a `phase-timings` structured comment on Story close. The Epic runner is gone and no producer posts that comment any more; `lib/util/phase-timer.js` was deleted in Story #5008 after surviving for two years with no production importer.

---

## ADR-20260424-596a: CRAP as a sibling gate, not a replacement for MI

**Status:** Accepted
**Date:** 2026-04-24
**Surface:** `baselines/maintainability.json`

-   **Epic:** #596
-   **Context:** The maintainability (MI) gate ratchets a per-file composite
    score, but is coverage-blind: a 30-branch function scores identically
    whether it has 0% or 100% test coverage. MI tells operators *what to
    refactor*; it does not tell them *what to test next*. Per-method
    cyclomatic complexity (from `typhonjs-escomplex`) and per-method coverage
    (from the `c8` artifact) were already present in CI but unused for risk
    signalling. Folding the new model into the MI baseline envelope would
    have churned every existing consumer baseline and conflated two distinct
    questions (file-level refactor priority vs. method-level test priority)
    onto one ratchet.
-   **Decision:** Ship CRAP as a **sibling pipeline** with its own baseline
    artefact (`crap-baseline.json`), CLIs (`check-crap`, `update-crap-
    baseline`), and config block (`delivery.quality.gates.crap`).
    *(Annotated, Story #6183: the baseline is now `baselines/crap.json` and
    the check runs as `check-baselines.js --gate crap`.)*
    Wire it at the same three sites as MI (close-validation, ci.yml, pre-
    push) but enforce a **hybrid** model: tracked methods ratchet with line-
    drift fallback; new methods must score ≤ `newMethodCeiling` (default 30,
    the canonical CRAP threshold). Removed methods are surfaced as a counter,
    never a failure. Both gates share an envelope shape
    (`{ kernelVersion, summary, violations }`) so agent workflows can consume
    both with one parser.
-   **Consequences:**
    -   Existing `maintainability-baseline.json` stays valid — no consumer
        repo gets a free baseline reshuffle on adoption.
    -   The two questions separate cleanly: MI = "where is the rot?", CRAP
        = "where is the untested complexity?".
    -   A future Epic can refactor both gates onto a shared envelope/helper
        base if/when symmetry pays off; today's parity is shape-level only.

## ADR-20260424-596b: Base-branch-enforced anti-gaming guardrail (reverted)

**Status:** Reverted (2026-05-12) — see the CHANGELOG 5.42 entry
**Date:** 2026-04-24
**Full text:** `git show mandrel-v2.16.0:docs/decisions.md`

Read quality-gate thresholds from the base branch rather than the PR branch, so a PR could not relax its own ceiling. Reverted with the bot-approver pipeline: `baseline-refresh-guardrail.yml` and its CLI were removed and the `baseline-refresh:` commit-tag convention is now an operator standard, not a machine-enforced one.

---

## ADR-20260424-596c: Kernel-version stamp on the CRAP baseline

**Status:** Accepted in part — its bootstrap clause (a first run with no
baseline exits 0) is superseded by
[`20260425-773a`](#adr-20260425-773a-crap-gate-becomes-hard-enforcing), which
the tree follows: a missing baseline is a hard fail. Its exit-1 clause on a
scorer mismatch is retired by the amendment below. The version stamps stand.
**Date:** 2026-04-24
**Surface:** `baselines/crap.json`

-   **Epic:** #596
-   **Context:** `typhonjs-escomplex` makes scoring decisions that change
    between minor versions. Without a version stamp, an upstream dependency
    bump silently rescores every method, producing a ghost baseline that
    looks healthy but compares against numbers no one ran. Worse, an
    "everything passes" run after a bump masks real regressions in the
    delta. Consumer repos pulling the framework as a submodule absorb the
    bump without warning.
-   **Decision:** Stamp `crap-baseline.json` with two version fields:
    `kernelVersion` (the inline CRAP formula's contract) and
    `escomplexVersion` (the dep). On any mismatch with the running scorer,
    `check-crap` exits 1 with `[CRAP] scorer changed from X to Y — run 'npm
    run crap:update'`. The bootstrap path (no baseline at all) still exits 0
    with a different message — first-run on a consumer repo must never hard-
    fail.
-   **Consequences:**
    -   Dependency bumps surface explicitly with a clear remediation, not
        as a quiet rescore.
    -   Bootstrap and version-mismatch are distinct exit codes (0 vs 1)
        and distinct messages — operators do not have to diff stdout to
        tell a fresh repo from a dependency drift.
    -   The `kernelVersion` field gives us a future-proof seam for
        in-formula changes (e.g., switching from `(1−cov)³` to `(1−cov)²`)
        without a destructive force-rescore on every consumer.

> **Amendment (Story #6183, 2026-11-28) — a scorer mismatch is advisory.**
> The tree no longer fails on a mismatch, and this entry now states what it
> does. `check-crap` and `crap-baseline.json` read today as
> `check-baselines.js --gate crap` and `baselines/crap.json`. When the
> baseline's `kernelVersion` differs from the running scorer's, the gate
> records `kernelMatch: false` in its report
> (`.agents/scripts/lib/orchestration/check-baselines/phases/evaluate.js`) and
> emits a `baseline-kernel-mismatch` friction event
> (`.agents/scripts/lib/orchestration/check-baselines/phases/friction.js`). It
> does not exit non-zero. The `escomplexVersion` stamp is still written but no
> longer compared: the `escomplex-mismatch` axis was removed (see the
> amendment to
> [`20260426-829a`](#adr-20260426-829a-strip-then-analyze-for-typescript-scoring-keep-typhonjs-escomplex)),
> so it cannot fail a run either.
>
> **The exit-1 clause is retired.** The mismatch is observed, not gated: the
> friction event surfaces the dependency drift the stamp exists to expose,
> and the ratchet and floors decide pass or fail. Restoring a fail-closed exit
> would be a code change and a new decision. The bootstrap clause is
> superseded separately by `20260425-773a`.

---

## ADR-20260424-638a: `story-566` reap recovery is a self-inflicted dirty-tree bug

**Status:** Accepted
**Date:** 2026-04-24
**Surface:** `.agents/scripts/lib/worktree/bootstrapper.js`

-   **Epic:** #638 (Story #648)
-   **Context:** Epic #553 close fired the `worktree.reap recovered via
    fs-rm-retry … attempts=1 lockReason=contains modified or untracked
    files` warning on `story-566`. The log is shaped for Windows-lock
    recovery, but `attempts=1` and the stderr quoted `git worktree
    remove`'s *own* uncommitted-files guard — not a lock class error.
    Classification required tracing the full reap path on a framework
    checkout (where `.agents/` is a tracked directory, not a submodule).
-   **Root cause:** `removeCopiedAgents()` in
    `.agents/scripts/lib/worktree/bootstrapper.js` unconditionally
    `fs.rmSync`'s `<wtPath>/.agents` before `git worktree remove` runs.
    The three follow-up index operations self-guard on
    `isAgentsSubmodule(repoRoot)` and no-op in framework repos, but the
    physical delete does not. In the framework repo the deletion wipes a
    tracked directory, producing a deliberate dirty state that `git
    worktree remove`'s pre-check flags with "contains modified or
    untracked files, use --force to delete it". The belt-and-braces
    `fs.rm` then removes the whole worktree, so the reap ultimately
    succeeds — but the warn log misattributes the cause to a Windows
    lock, and every framework-repo story close pays the retry cycle.
-   **Why the existing coverage missed it:**
    `tests/lib/worktree-manager.test.js` line 1419 — *"skips index
    scrub in non-submodule (framework) repos"* — creates `wtPath` but
    never materialises `wtPath/.agents`, so `fs.lstatSync` throws and
    the `fs.rmSync` branch is never exercised. Real framework worktrees
    always have a checked-out `.agents/` directory.
-   **Decision:** Classify as a **recoverable bug (outcome b)**. Guard
    the `fs.rmSync`/`fs.unlinkSync` in `removeCopiedAgents` with
    `isAgentsSubmodule(repoRoot)`, matching the self-guard already
    present on the three index-scrub follow-ups. Keep the
    `removeWorktreeWithRecovery` fs-rm fallback in place as
    belt-and-braces for genuine Windows locks. Add a regression test
    asserting that a materialised `.agents/` survives
    `removeCopiedAgents` in a non-submodule repo.
-   **Consequences:**
    -   Framework-repo story closes stop paying the retry cycle and
        stop emitting misleading `fs-rm-retry` warnings on every close.
    -   `git worktree remove` now succeeds on its first attempt in the
        common framework path; Stage 1 recovery resumes being a
        real-failure signal instead of a self-inflicted one.
    -   Submodule-consumer repos are unaffected: `isAgentsSubmodule`
        returns true, the physical delete still runs, and the index
        scrub + modules purge continue as before.
    -   The retained fs-rm fallback still covers the true Windows-lock
        case it was designed for.

## ADR-20260426-817a: Validation evidence is keyed by commit SHA, not by build ID

**Status:** Accepted (Epic #817, v5.28.0).
**Date:** 2026-04-26
**Surface:** `.agents/scripts/evidence-gate.js`

-   **Context:** Epic #817's hot-path audit found lint and tests running
    five-plus times per Story against the same tree (sprint-execute Step 2,
    story-close, sprint-code-review, sprint-close Phase 4, pre-push, CI).
    The dominant local cost was repeat work, not new work, and the
    duplicate runs were the largest source of agents chasing the same
    failure across phases. We needed a skip mechanism that did not let a
    stale pass paper over a fresh regression.
-   **Decision:** Each successful gate (lint, test, biome format, MI, CRAP)
    writes `{ gateName, commitSha, commandConfigHash, timestamp, exitCode }`
    under the per-Epic tree at
    `temp/epic-<epicId>/validation-evidence.json` (Epic-scoped) or
    `temp/epic-<epicId>/story-<storyId>/validation-evidence.json`
    (Story-scoped). Callers thread both the scope id and the owning Epic
    id through `evidence-gate.js`. A subsequent caller skips
    the gate **only** when the current `git rev-parse HEAD` matches the
    recorded `commitSha` AND the resolved command-config hash matches.
    Anything else — dirty tree, new commit, config change, missing
    evidence file — runs the gate. `--no-evidence` is the explicit override
    for iterating on a flaky test.
-   **Consequences:**
    -   Repeat phases against an unchanged tree skip in milliseconds.
    -   False-green risk stays bounded: any working-tree change at the
        commit-SHA granularity invalidates the evidence; config drift
        invalidates it via the command-config hash.
    -   Evidence is `temp/`-local and gitignored, so the skip is per-clone
        — CI gets its own evidence record (or none), and pre-push hooks
        retain authoritative independence.

## ADR-20260426-817b: `sprint-story-close` is the canonical local Story validation gate (superseded)

**Status:** Superseded by [ADR 20260726-v2-story-collapse](#adr-20260726-v2-story-collapse-story-only-ticket-model-one-plan-one-deliver-one-engine)
**Date:** 2026-04-26
**Full text:** `git show mandrel-v2.16.0:docs/decisions.md`

Named `sprint-story-close` the single canonical local Story validation gate, so no other surface could claim to have validated a Story. The rule stands verbatim with `single-story-close.js` as the named gate.

---

## ADR-20260426-817c: Soft-failing gates surface degraded state explicitly, not silently

**Status:** Accepted (Epic #817, v5.28.0).
**Date:** 2026-04-26
**Surface:** `.agents/scripts/lib/degraded-mode.js`

-   **Context:** `select-audits.js` (diff timeout fallback to keyword-only),
    `lint-baseline.js` (zero-error fallback on JSON parse failure), and
    `baseline-refresh-guardrail.js` (empty-changed-files on `git diff`
    failure) all returned permissive zero-error envelopes when their
    inputs failed. The audit found this fail-open behaviour produced
    silent green runs that read identically to genuine clean runs.
    Story #5004 retired `lint-baseline.js`; the ADR's Surface now names
    the shared helper that builds the envelope, which is where the
    contract actually lives.
-   **Decision:** Each soft-failing gate either fails closed under
    `--gate-mode` (or `MANDREL_GATE_MODE=1`) — non-zero exit, no
    permissive output — or returns a structured `{ ok: false, degraded:
    true, reason, detail }` envelope on stdout with a non-zero exit code.
    The caller decides how to interpret. The mute fail-open path is gone.
-   **Consequences:**
    -   Operators can no longer mistake a degraded run for a clean one.
    -   CI / pre-push integrations that previously absorbed the silent
        green now see explicit degraded output and may need a one-line
        adjustment to their handling.
    -   The structured envelope shape is consistent across all three
        gates so a single helper detects degradation.

## ADR-20260426-817d: CLI entrypoints carry `node:coverage ignore file`; their `main()` is exercised via integration tests, not unit-line coverage

**Status:** Accepted (Epic #817 follow-on, v5.28.1).
**Date:** 2026-04-26
**Surface:** `.agents/scripts/notify.js`

-   **Context:** Story #816's long-tail CRAP cleanup attempted to score
    `run-audit-suite.js::main`, only to find the file was silently dropped
    from the CRAP scan because its first comment line is
    `/* node:coverage ignore file */`. Twenty-one other CLI entrypoints
    under `.agents/scripts/*.js` carry the same directive, including
    `epic-runner.js`, `story-close.js`, `story-init.js`,
    `epic-planner.js`, `dispatcher.js`, `epic-plan-spec.js`,
    `epic-plan-decompose.js`, `notify.js`, `health-monitor.js`,
    `post-structured-comment.js`, `pool-claim.js`, `remote-bootstrap.js`,
    `select-audits.js`, `ticket-decomposer.js`, `agents-bootstrap-github.js`,
    `assert-branch.js`, `context-hydrator.js`, `diagnose-friction.js`,
    `hydrate-context.js`, `epic-plan.js`, and `epic-plan-healthcheck.js`.
    The convention pre-dates this Epic but had never been written down,
    making it ambiguous whether the directive on a given file was a
    deliberate convention or an accidental escape hatch.
-   **Decision:** The `node:coverage ignore file` directive is the
    canonical convention for **CLI entrypoint scripts** under
    `.agents/scripts/`. An entrypoint's `main()` orchestrates pure helpers
    that are themselves unit-tested; the orchestrator is exercised
    end-to-end via the framework's integration suite (story-init/close
    happy paths, dispatcher fan-out, manifest generation, friction
    posting) and via the `tests/*-cli.test.js` suites that drive each CLI
    via `runAsCli` with stubbed I/O. We do not chase per-line coverage on
    `main()` itself because (a) its branches are flag-parsing and exit
    code routing whose value at the line level is dwarfed by the helper
    behaviour the integration tests already cover, and (b) running the
    CLI under coverage costs wall-clock time the helper-level tests buy
    cheaper.
-   **Scope of the convention:**
    -   The directive applies to **CLI entrypoints only** — files at the
        top of `.agents/scripts/` that ship a `runAsCli(import.meta.url,
        main, ...)` invocation or are the documented `node ...` target
        of a workflow phase.
    -   It does **not** apply to library files under
        `.agents/scripts/lib/`. Library code remains fully covered.
    -   It does **not** waive the obligation to ratchet helpers exercised
        by the entrypoint. The "extract pure helpers + add tests" pattern
        from Story #792 / #816 still applies — pull complex branching
        out of `main()` into testable helpers in either the same file
        (`export function ...`) or a sibling module under `lib/`.
-   **Consequences:**
    -   The CRAP gate's silent drop of these 22 files is intentional and
        documented; future audits can stop flagging it as a gap.
    -   New CLI entrypoints follow the same convention. If a new
        entrypoint does **not** carry the directive, that is a deliberate
        choice — typically because the file is small enough to remain
        fully testable as a single unit — and should be called out in
        the PR description.
    -   The convention is reviewed if a regression slips past the helper
        tests but would have been caught by main-level coverage. None
        observed to date.

## ADR-20260502-960a: Production code is not shaped by test internals — tests import helpers directly with an explicit `ctx` bag

**Status:** Accepted (Epic #946, Stories C1+C2 → #960).
**Date:** 2026-05-02
**Surface:** `.agents/scripts/lib/worktree/bootstrapper.js`

-   **Context:** `WorktreeManager` historically grew a "Backwards-compat
    delegates for tests that probe private helpers" block — five
    `_`-prefixed methods (`_copyBootstrapFiles`, `_provisionWorkspace`,
    `_copyAgentsFromRoot`, `_removeCopiedAgents`, `_isAgentsSubmodule`)
    that existed solely so the pre-split `tests/lib/worktree-manager.test.js`
    suite could keep calling instance methods after the implementation
    was decomposed into `lib/worktree/bootstrapper.js` and
    `lib/workspace-provisioner.js`. The delegates added no behaviour;
    they were a compatibility shim for the test file. Production
    callers (the lifecycle layer) had already migrated to the helper
    modules and passed an explicit `ctx` bag, so the delegates were
    dead weight on the production code path while the test file
    continued to pretend the manager owned the logic.
-   **Decision:** Production modules do not carry test-shaped surfaces.
    When a class's internal helpers are extracted into pure functions
    that take a `ctx` bag, the corresponding tests **migrate to the
    helper module directly** rather than the class re-exposing the
    helper as a private method. The migration pattern is "test imports
    the helper directly, constructs a `ctx` bag with the fields the
    helper documents, and asserts on the helper's return value or its
    side-effects." The class loses the underscore-prefixed delegate.
    Stories C1+C2 of Epic #946 codified this for the worktree split:
    `tests/lib/worktree-manager.test.js` now calls
    `provision({ sourceRoot, targetWorktree, files, logger })` from
    `workspace-provisioner.js` and
    `copyAgentsFromRoot(ctx, wtPath)` /
    `removeCopiedAgents(ctx, wtPath)` /
    `isAgentsSubmodule(repoRoot)` from `worktree/bootstrapper.js`
    instead of the deleted `wm._*` delegates.
-   **Consequences:**
    -   `WorktreeManager` shrinks: the ~70-line backwards-compat block
        in `lib/worktree-manager.js` is gone, leaving only the public
        lifecycle facade (`ensure`, `reap`, `gc`, `prune`, `list`,
        `pathFor`, `isSafeToRemove`, `sweepStaleLocks`).
    -   Tests for the bootstrap / submodule logic become independent of
        the class's wiring — they exercise the helper contract
        verbatim, so a future split or rename of `WorktreeManager` does
        not invalidate the suite.
    -   New code follows the same rule: a helper extracted "for
        testability" is tested at the helper boundary, not via a
        manager-level passthrough. Reviewers reject `_`-prefixed
        delegates whose only call site is a test file.
    -   The ctx bag fields each helper expects are documented in the
        helper's JSDoc; tests construct bags inline rather than
        reaching through a partially-constructed class instance to
        mutate them (the old `wm._isAgentsSubmodule = () => true`
        pattern is replaced by `ctx.isAgentsSubmodule: () => true`).

## ADR 20260507-1114b: Freshness gate on decompose — fail fast on stale path references

**Status:** Accepted
**Date:** 2026-05-07
**Surface:** `.agents/scripts/lib/orchestration/ticket-validator.js`
**Epic:** #1114
**Identifier note (Story #4786):** this entry was filed as `20260507-1114a`,
colliding with the wave-runner ADR of the same date and Epic. The wave-runner
entry keeps `-1114a` (it is the one cited by name elsewhere in this file); this
one is renumbered `-1114b`. No reference outside `docs/decisions.md` cited
either identifier.

### Context

Epic #1072 surfaced a class of decomposer hallucination that the existing
cross-validation pass could not catch: the planner LLM referenced a code
asset (`aggregate-phase-timings.js`) that had been deleted in a prior Epic
but was still cited by an upstream PRD/Tech Spec excerpt. The resulting
Task #1109 was created on GitHub, dispatched to a Story sub-agent, and
only failed at implementation time when the agent could not find the
file. By then the Story was already executing, the worktree was checked
out, and the planner's mistake had to be unwound by hand
(`state_reason: not_planned` close + Story body edit).

The closing Epic for that cleanup (#1072) deferred the gate itself — the
deleted file was patched over but the structural cause was left open.
Story #1125 of Epic #1114 codifies the gate as a freshness check on the
Task body and AC, run inside `validateAndNormalizeTickets` before any
GitHub creation happens.

### Decision

Add `validateAcFreshness({ tickets, baseBranchRef, gitRunner })` to
`.agents/scripts/lib/orchestration/ticket-validator.js`. The check runs
~~**only** on tickets whose `type === 'task'` (Features/Stories carry
narrative copy that routinely names docs and templates)~~ — *amended by
Story #5077 — the predicate is `t.type === 'story'` (`ticket-validator.js`, whose own
JSDoc reads "Only Stories are scanned"), because the v2 cutover removed the
`task` type entirely; the parenthetical exempting Stories now describes the
exact population being gated* — and scans every
`body.{goal,changes,acceptance,verify}` string plus a defensive
top-level `acceptance` array. Path references are matched by a single
regex anchored to three repository roots:
`(\.agents/scripts|lib|tests)/.*\.js`. For each unique referenced path,
the validator probes `git cat-file -e <baseBranchRef>:<path>` (existence,
not content); a non-zero exit means the path does not exist at the Epic
base branch tree and the planner is referencing a stale or hallucinated
asset.

When one or more probes fail the validator throws
`ValidationError` with the offending Task slug and missing path for
**every** miss in a single batched message — operators see the full
remediation list in one pass rather than fixing one slug at a time. The
gate is wired into the canonical decompose chain via
`epic-plan-decompose.js → runDecomposePhase → validateTickets →
validateAndNormalizeTickets`, threading `config.baseBranch` (default
`main`) through the call so each project's configured base branch is
honoured.

### Consequences

-   **Decompose now fails fast** when a planner hallucinates a code
    asset that does not exist on the Epic base branch. The failure
    surfaces before any GitHub issue is created, so operators do not
    have to unwind partial decompositions or close hallucinated Tasks
    as `not_planned`.
-   **The validator's signature is a no-op opt-in.** Callers that omit
    `opts.baseBranchRef` (legacy unit tests, ad-hoc replays without a
    git context) keep their pre-1114 semantics — the freshness clause
    is skipped entirely. Production decompose always passes the ref so
    the gate is on by default in the live path.
-   **Regex bounds are intentional.** The three roots
    (`.agents/scripts`, `lib`, `tests`) cover the executable surface
    that decomposer Tasks legitimately edit. Docs (`docs/`), baselines
    (`baselines/`), and fixture data are deliberately out of scope —
    they change frequently and a planner naming a docs path is not a
    structural failure mode worth blocking the decompose pass on.
-   **Net-new paths are whitelisted, not probed** *(added by Story #5077 —
    the gate grew this and the ADR never recorded it)*. `validateAcFreshness`
    unions each Story's `body.changes` and `body.references` into an
    `expectedNewPaths` set and skips the git probe for anything in it: a Story
    that declares it will create a file must not fail a gate asserting the file
    does not yet exist.
-   **Probe results are cached per path** within a single decompose
    run. Sibling Tasks that cite the same helper module hit the cache
    instead of re-spawning git, keeping the gate's overhead linear in
    the number of unique referenced paths rather than in the number of
    Tasks.
-   **Story #1089's body was edited as a side cleanup** (Task #1139)
    so a future re-decompose pass against that Story does not re-cut a
    structurally impossible Task. The bullet citing the deleted
    aggregator script is gone; a follow-on note in the Story body
    records the `not_planned` closure of Task #1109 under Epic #1072.

---

## ADR 20260512-loop-adoption: Adopt built-in `/loop`; no homegrown surface to reconcile

**Status:** Accepted
**Date:** 2026-05-12
**Surface:** `.agents/scripts/lib/util/poll-loop.js`
**Epic:** #1471 (v6.0.0 Epic G — Claude Code-first adoption)
**Story:** #1557 (Rebase homegrown loop on built-in `/loop` or document divergence)
**Supporting evidence:** `temp/epic-1471/loop-contract-comparison.md` (ephemeral) — full discovery audit and contract surface table.

### Context

The Epic G phasing (Tech Spec #1545, Phase 2, Story 5) flagged the homegrown `loop` skill as a candidate for one of four reconciliation outcomes against the Claude Code built-in `/loop`: **rebase**, **thin-to-reference**, **delete**, or **document-divergence**. The Tech Spec explicitly noted the homegrown skill's location was "TBD by Story 5 investigation" — the audit was the first deliverable.

### Decision

**Adopt the built-in `/loop` as the sole loop surface.** No homegrown skill is rebased, thinned, or deleted because none exists.

The discovery audit (full table in the supporting comparison file) confirmed:

- `.claude/commands/`, `.claude/skills/`, `.agents/skills/core/`, and `.agents/skills/stack/` contain no `loop` skill or slash command.
- The host skill manifest exposes a single `loop:` entry — the Claude Code built-in (*"Run a prompt or slash command on a recurring interval; e.g. `/loop 5m /foo`. Omit the interval to let the model self-pace."*).
- The historic deletions of `scripts/run-agent-loop.js`, `tests/run-agent-loop.test.js`, and `tests/e2e/run-agent-loop-e2e.test.js` (commits `0d6ef1b8`, `e6a11089`) were the legacy pre-v5 wave runner — a different concept, not a Claude Code skill, and already removed.
- Internal library helpers (`lib/util/poll-loop.js`, `lib/orchestration/epic-runner/phases/iterate-waves.js`) are programmatic loops inside the dispatcher, not operator-facing skills, and are out of scope for the loop-skill comparison.

The Story-level verdict therefore collapses the four candidate outcomes into one: **`document-divergence`** — where the "divergence" being recorded is the absence of any homegrown competitor, which is the desirable end state.

### Consequences

- **No code or workflow files change for this Story.** The verdict is documentation-only.
- ~~**The `loop` row in `docs/claude-code-catalog.md`** (landing in Story 8 of this Epic) carries the classification **`adopt`** with this ADR as the citation.~~ *(Amended, Story #6183: that catalog was deleted and is not maintained; the `adopt` verdict stands in this entry.)*
- **Future contributors reaching for "the homegrown loop"** are pointed at this ADR plus the comparison file, which together demonstrate the audit was performed and re-implementation would be a regression against the two-surface coupling stance (ADR 20260512-coupling-stance above).
- **Cron-style durability** (jobs surviving session restart) is **not** in `/loop`'s contract. The host's separate `schedule:` skill covers that need; if the framework needs it, a follow-on Epic should evaluate `schedule:` adoption explicitly rather than reintroducing a homegrown loop runner.
- **Failure semantics inheritance.** Looping a flaky command (e.g. `/loop 5m /audit-flaky-thing`) does not abort on a single bad tick — the looped command remains responsible for its own retry/backoff. This is the same model the framework's existing internal cadence helpers use, so no behavioural surprise is introduced by adopting `/loop` for operator-facing recurrence.

### Alternatives considered

- **Build a homegrown `/loop` skill anyway** to own a "structured loop" artifact contract. Rejected — the framework's recurring tasks (cadence polls, dashboard regen, PR babysitting) already own their own artifacts via the underlying scripts; a wrapper would add no contract value and would directly violate the Epic's "shrink the framework's homegrown surface area" goal.
- **Defer to a future hybrid wrapper pattern** (built-in delegated to from a homegrown entry point that owns a structured artifact). Rejected for `/loop` specifically — the hybrid pattern's value is when the wrapper owns a structured artifact (`audit-*-results.md`). `/loop` produces no artifact; it just re-prompts. There is nothing for a wrapper to validate or fold in, so the hybrid pattern collapses to a pass-through.

---

## ADR 20260513-command-naming-discipline: Domain-vocabulary command names; single Mandrel-prefixed discoverability entry

**Status:** Accepted in part — the **base-name discipline below still holds**
(descriptive names, no `mandrel-` prefix, projected as flat `/<name>`
commands), **narrowed by the host-built-in collision carve-out
amended below (Story #5126, 2026-09-04)**. The **single-brand `/mandrel` catalog entry is retired**:
`20260603-plugin-namespace-cutover` replaced it with a `/mandrel:<name>`
namespace, then
[`20260604-flat-command-projection-revert`](#adr-20260604-flat-command-projection-revert-revert-the-plugin-cutover--project-workflows-as-flat-name-commands)
reverted that cutover without restoring the catalog command; no `mandrel.md`
workflow exists. Defer to `20260604` on the projection axis.
**What survives (scoped by Story #5077, 2026-08-28 — "the rest holds" was too
broad):** the abstract rule in Decision item 1 (domain-vocabulary names, no
brand prefix), which visibly governs 26 of the 28 flat commands — the two
exceptions are the carve-out named below; and two matrix rows
whose subject is still live — `agents-update → mandrel-update`
(`.agents/workflows/mandrel-update.md`) and `worktree-lifecycle → helper`
(`.agents/workflows/helpers/worktree-lifecycle.md`). **Four rows are overturned
or historical** and are struck in place in the matrix below; the noun taxonomy
in Decision item 1 is likewise annotated. Do not settle a naming question from
a struck row.
**Date:** 2026-05-13
**Surface:** `.agents/scripts/sync-claude-commands.js`
**Epic:** #1184 (v6.0.0 Epic F — Cut-over + Mandrel rebrand)
**Story:** #1601 (Scripts + commands surface audit; `/mandrel` discoverability)
**Supporting evidence:** A full reference-count audit of the script + command surface as of 2026-05-12 (audit report archived post-release with `docs/audits/` in commit `8855ab6c`).

### Context

The Mandrel rebrand from `agent-protocols` surfaces a one-way decision about command naming: do every Mandrel-owned slash command name a brand prefix (`/mandrel-epic-deliver`, `/mandrel-audit-clean-code`, etc.), or does the brand stay out of the per-command surface and live in a single discoverability entry?

Brand-prefixing every command is reverse-coupling: it makes the consumer's `/` menu cluttered with `mandrel-` repetition, hides the descriptive verb (`epic-deliver` says what it does; `mandrel-epic-deliver` says what it does *and* who owns it, which the operator already knows because they installed the framework), and reverses the same logic that keeps `.agents/` and `.agentrc.json` filenames unchanged through the rebrand (those names describe the artifact, not the brand).

### Decision

Adopt a two-part naming-discipline rule for the slash-command surface:

1. **Per-command names describe what the command does** in the harness's domain vocabulary. The framework's domain has a small, stable noun-verb taxonomy: ~~`epic-*`, `story-*`,~~ `audit-*`, ~~`worktree-*`,~~ `git-*`, ~~`agents-*`~~ (the last reserved for operations scoped to the `.agents/` directory itself). A new command picks the noun that describes its surface and a verb that describes its action. No brand prefix. *(Amended, Story #5077: of the six prefixes only `audit-*` and `git-*` still have commands — see the "Commands (28)" inventory in `.agents/docs/workflows.md`. The rule itself is unaffected; the taxonomy it drew from was a snapshot, not a closed set.)*
2. **One Mandrel-prefixed discoverability entry, `/mandrel`,** prints the auto-generated catalog of Mandrel-owned commands. The brand prefix exists exactly once in the runnable surface — at the entry point a consumer types to learn the surface. Day-to-day commands stay descriptive.

The seven-row recategorization matrix from the Epic body (#1184) codifies the specific decisions that flow from the rule. Each row is reproduced below with its rationale so future contributors can resolve the same ambiguities without reopening them:

| Item | Decision | Rationale |
| --- | --- | --- |
| `agents-bootstrap-*` → `mandrel-bootstrap-*` | ~~**Keep `agents-bootstrap-*`**~~ → **Historical: the commands were folded into one bootstrap script** (Story #5077) | Retired by commit `85436774`; no `agents-bootstrap-*.md` remains. Original rationale, still the precedent for naming any future `.agents/`-scoped command: the name describes what it bootstraps — the `.agents/` directory, which the rebrand explicitly preserves as a stable filename. Brand-prefixing where the artifact name is already more self-describing is reverse-coupling. |
| `agents-update` → `mandrel-update` | **Rename to `mandrel-update`** | The command now runs `npx mandrel update` — it upgrades the `mandrel` **npm package**, then re-materializes `.agents/`. `mandrel-update` names exactly that, and reads as unambiguously "update the framework" from a consumer's seat (the consumer never thinks of `.agents/` by that name). *(Supersedes the original rebrand-era call to keep `agents-update`, whose rationale — "updates the `.agents/` submodule pointer" — was made obsolete by the move from the Git-submodule distribution model to the npm package.)* The sibling `agents-bootstrap-*` row still stands — those commands genuinely scaffold the `.agents/` directory. |
| `delete-epic-*` workflows → scripts-only | ~~**Keep as workflows**~~ → **Overturned: the commands no longer exist** (Story #5077) | Retired with the v1 surface by [`20260726-v2-story-collapse`](#adr-20260726-v2-story-collapse-story-only-ticket-model-one-plan-one-deliver-one-engine); no `delete-epic*.md` remains under `.agents/workflows/`. Original rationale, kept as precedent for *other* destructive commands: destructive operations benefit from slash-command discoverability and the workflow-level confirmation step. The scripts are thin, but the operator's entry point and confirmation home is the workflow file. |
| `epic-plan` / `epic-deliver` → `mandrel-plan` / `mandrel-deliver` | ~~**Keep as `epic-*`**~~ → **Overturned: collapsed to `/plan` + `/deliver`** (Story #5077) | [`20260726-v2-story-collapse`](#adr-20260726-v2-story-collapse-story-only-ticket-model-one-plan-one-deliver-one-engine) retired the Epic tier and made `/plan` and `/deliver` the whole SDLC surface; no `epic-plan.md` or `epic-deliver.md` exists. The row's reasoning — name the workflow after the noun it acts on — is what *produced* `/plan` and `/deliver`, so the rule survives its own example. |
| `story-deliver` → helper | ~~**Keep as command**~~ → **Overturned: moved to `helpers/`** (Story #5077) | The same collapse made delivery one engine: `deliver-story.md` is now `.agents/workflows/helpers/deliver-story.md`, invoked by `/deliver` rather than typed. Original rationale (operator-facing single-Story re-runs) is served by `/deliver <id>`. |
| `worktree-lifecycle` → helper | **Move to `.agents/workflows/helpers/`** | The file self-describes as "operator and reviewer reference" — it is documentation, not an executable workflow. It is already path-included from `story-deliver.md`. It should not appear in the `/` menu as runnable. After the move, `sync-claude-commands.js` automatically drops `.claude/commands/worktree-lifecycle.md` because the sync filter excludes the `helpers/` subdirectory. |
| `drain-pending-cleanup` → helper | ~~**Keep as command**~~ → **Overturned: moved to `helpers/`** (Story #3706) | Original rationale assumed the manual path was load-bearing as a slash command. A later wiring audit (Story #3706) found it is **not** — see [`20260607-3706`](#adr-20260607-3706-drain-pending-cleanup-demoted-to-a-helper). |

### Amendment 2026-09-04 (Story #5126): the host-built-in collision carve-out

**A descriptive base name that collides with a host built-in takes the
`mandrel-` prefix.** `/plan` and `/deliver` become `/mandrel-plan` and
`/mandrel-deliver`; the other 26 flat commands are untouched.

The rule above was authored in May 2026, when no Claude Code built-in shared a
name with a Mandrel command. Once `/plan` existed on both sides, the operator
could not tell which surface a typed `/plan` reached, and the rule's own
justification inverted: a descriptive name is chosen because it *identifies*
the command, and a colliding one identifies nothing. The prefix is not brand
decoration here — it is the disambiguator.

**Scope of the carve-out.** It fires on a demonstrated collision with a host
built-in, not on a hypothetical one and not on a generic-sounding name. Every
other command keeps its descriptive unprefixed form; the maximalist position
this ADR rejected — prefix everything — stays rejected. `/deliver` is renamed
alongside `/plan` despite having no collision of its own, because the two are
one SDLC pair and splitting their naming would cost more legibility than the
prefix does.

**Shape: hyphen, not namespace.** `/mandrel-plan`, never `/mandrel:plan`.
[`20260603-plugin-namespace-cutover`](#adr-20260603-plugin-namespace-cutover-project-workflows-as-a-claude-code-plugin-mandrelname-superseded)
tried the plugin namespace and
[`20260604-flat-command-projection-revert`](#adr-20260604-flat-command-projection-revert-revert-the-plugin-cutover--project-workflows-as-flat-name-commands)
reverted it one day later: the plugin system is unavailable in some Claude Code
environments, which left those commands unreachable. A prefixed flat name buys
the disambiguation without reopening that failure.

**Hard cutover, no shim.** No compatibility `plan.md` or `deliver.md` remains
under `.agents/workflows/`. A shim would re-project `.claude/commands/plan.md`
and recreate the exact collision the rename removes, so the old names are gone
rather than deprecated. Consumers need no migration step *beyond the one they
already run*: the `sync-claude-commands.js` orphan reap deletes their stale
command files, and it runs under `mandrel update` (as its `sync-commands`
phase) or under `mandrel sync-commands` invoked directly. **`mandrel sync`
does not reap** — it materializes `.agents/` and never touches
`.claude/commands/` — so a consumer who only runs `sync` keeps a stale
`/plan.md` pointing at a workflow that no longer exists. The rename is
consumer-breaking and ships with a `BREAKING CHANGE:` footer.

### Consequences

- **`/mandrel` becomes the canonical discoverability entry.** A new workflow at `.agents/workflows/mandrel.md` (landed by the companion Task #1619) prints the catalog auto-generated from the on-disk workflow set. The catalog is never stored on disk — generation happens at invocation time, so adding or renaming a workflow is reflected without a sync step.
- **`worktree-lifecycle` is removed from the runnable `/` menu.** The file moves to `.agents/workflows/helpers/worktree-lifecycle.md`; `story-deliver.md`'s path-include is updated to the new location; the next `npm run sync:commands` drops the orphan slash-command file.
- **Future commands inherit the rule.** When introducing a new workflow, the contributor picks the descriptive noun-verb pair and skips the brand prefix unless ambiguity is real. The one place ambiguity is real is the entry point itself, and that slot is now claimed by `/mandrel`.
- **Adopters reading `docs/decisions.md`** can resolve "why isn't this `mandrel-*`?" without reopening the matrix. ~~The seven rows are the load-bearing precedents.~~ *(Amended, Story #5077: the load-bearing precedent is the **rule** — descriptive noun-verb, no brand prefix, one discoverability entry. Five of the seven rows decide the fate of commands that no longer exist and are struck above; read a struck row for its reasoning, never for its verdict.)*

### Alternatives considered

- **Brand-prefix every command** (the maximalist position). Rejected — clutters the `/` menu, makes every consumer-facing example longer, reverses the same naming logic that keeps `.agents/` and `.agentrc.json` stable through the rebrand, and offers no information value because the consumer already knows which framework they installed.
- **No brand prefix anywhere, including a discoverability entry.** Rejected — adopters need *some* affordance to tell Mandrel-owned commands apart from Claude Code built-ins. Without a single entry point, the only path is reading the docs site, which is a worse first-run experience than typing `/mandrel`.
- **Per-command opt-in: prefix only the "Mandrel-distinctive" commands.** Rejected — every framework command is "Mandrel-distinctive" by virtue of being owned by the framework. Drawing the line by judgment regenerates the same ambiguity the rule is designed to eliminate.

---

## ADR 20260806-lifecycle-bus-retired: Delete the lifecycle bus; the close path owns its side effects directly

**Status:** Accepted
**Date:** 2026-08-06
**Surface:** `.agents/scripts/lib/orchestration/lifecycle/emit-ledger-event.js`
**Scope:** Story #5024.
**Supersedes:** [`20260610-lifecycle-bus-retained`](#adr-20260610-lifecycle-bus-retained-keep-the-lifecycle-bus-collapse-by-deletion-is-already-done-superseded).

### Context

The 2026-06-10 decision kept the bus because its guarantees were load-bearing
**for the close-tail** — schema validation before any side effect,
`emitted`-before-`completed` ordering as the resume substrate, and one-place
secret-stripped observability. It was explicit that the hot path which did not
need those guarantees already bypassed the bus, and that what remained on it was
exactly the close-tail chain (acceptance-reconcile → finalize → automerge-arm →
merge-watch → cleanup).

The v2 Story-only cutover then dissolved that chain. `helpers/deliver-story` /
`single-story-close.js` took over every close-tail side effect as a direct call;
the listeners were deleted individually (`MergeWatcher` #4545, `Watcher` #5006,
and the `AutomergeArmer` / `Finalizer` / `Cleaner` family before them). Measured
at `073415eb`, what was left was a closed island: `emit-loop-tick.js` was the
only non-test importer of `bus.js` and `ledger-writer.js` and had no importer of
its own, and `trace-logger.js` had none at all. All four already carried
whole-module dead-export rows in `baselines/dead-exports-production.json`.

Two consequences of that drift were invisible because the instruments that would
have caught them were gone or inverted. The #3901 event-connectivity contract
test — the mechanical fence the retention decision leaned on — no longer exists,
so **15 of 17 lifecycle schemas had no emitter**. And `schema-registry.test.js`
asserted only that each *listed* event had a schema file, never that a schema had
an emitter, so it actively pinned the dead schemas in place while its own comment
claimed "every event here has a live emitter".

### Decision

**1. Delete the bus, both observers, and `emit-loop-tick.js`.** The retention
rationale is not rebutted — it is unreachable. A schema-validation seam no
publisher enters validates nothing; an ordering guarantee with no second writer
orders nothing; a resume contract is not a contract when no module implements
resume (there is none under `lifecycle/`). `emitLoopTick` was not a consumer
escape hatch either: no `runAsCli` wrapper, and no reference anywhere in the
shipped `.agents/` instruction surface.

**2. The ledger survives the bus.** `appendLedgerEvent` — a bare `appendFileSync`
that already bypassed the bus by design — keeps writing the two merge-terminal
events (`merge.unlanded`, `merge.flip-failed`) that make a
work-complete-but-unmerged outcome attributable. Schema validation before the
write is retained; it is the one guarantee that survives without a listener
chain to order.

**3. A schema earns its place only while code emits it** — and the assertion runs
in **both** directions. This is the rule Story #4545 applied to the `epic.*`
families, restated so it cannot rot again: `schema-registry.test.js` now fails on
an orphan schema file as well as a missing one. The one-way version is how 15
schemas read green for months.

**4. Gates orphaned by this deletion go with it, not after it.**
`check-lifecycle-doc-drift.js` guarded a listener table against a `listeners/`
directory; with no bus, a listener cannot be added at all, so the guard becomes
structurally unable to fire — the criterion Story #5004 used to retire
`check-gherkin-placeholders.js`. The same applies to the lifecycle lint's
wildcard-observer rule, whose predicate needed both a `lifecycle/listeners/**`
file and a `bus.on('*', …)` call. Deleting the guarded surface and leaving the
guard is how a repo accumulates instruments that cannot fail.

**5. `loop.tick` leaves the notification vocabulary.** Its only producer was the
bus path, it never called `notify()`, and the notify CLI hardcodes
`event: 'operator-message'` with no `--event` flag — so no consumer could reach
it either. It shipped in `NOTIFICATIONS_DEFAULTS`, meaning every consumer was
subscribed by default to something no code path could deliver. Removing it from
the enum makes a resurrection fail at config-validation time, the same contract
that retired `story.heartbeat` (A22).

### Consequences

- `docs/LIFECYCLE.md` describes a **ledger**, not a bus: no bus contract, no
  seqId guarantee, no secret-strip section, no listener model, and no resume
  section describing a module that does not exist.
- The `ledger-record` envelope keeps its three kinds, but only `emitted` has a
  writer. `completed` / `failed` are explicitly a **read** contract for archived
  ledgers — `failed` requires a `listener` field only a listener chain could
  supply.
- `watchPrToTerminal` moved from `lifecycle/listeners/watcher.js` to
  `lib/orchestration/pr-watch.js`, beside `merge-poll.js` — the home #4545 chose
  for `MergeWatcher`'s surviving parts. A move, not a rewrite: poll timing, probe
  sources, the check-state vocabulary and the BEHIND-recovery helper are
  unchanged.
- **Left open deliberately:** `merge.unlanded` and `merge.flip-failed` are
  allowlistable for webhooks but have no `notify()` dispatcher — they reach the
  ledger, not the notify path. Unlike `loop.tick` they have a live producer, so
  whether to wire the dispatch or drop the allowlist entries is a decision, not
  dead code, and it is not taken here.

---

## ADR 20260828-5077a: The dispatch record is the Story GitHub surface, not a manifest artifact

**Status:** Accepted
**Date:** 2026-08-28
**Surface:** `.agents/scripts/lib/orchestration/ticketing.js`
**Story:** #5077
**Supersedes:** [ADR 20260519-adapter-layer-removed](#adr-20260519-adapter-layer-removed-delete-the-iexecutionadapter-abstraction-superseded)

### Context

`20260519-adapter-layer-removed` deleted the `IExecutionAdapter` abstraction and
named a replacement cross-runtime contract in the same breath: "the **dispatch
manifest** (md + structured comment…) is the cross-runtime contract. Any future
host that wants to replay, audit, or interoperate with a Mandrel dispatch
consumes the manifest, not an in-process interface."

The deletion half held — `.agents/scripts/adapters/`, `lib/IExecutionAdapter.js`,
`lib/adapter-factory.js` and `tests/execution-adapter.test.js` are all absent.
The replacement half never shipped a producer. Nothing writes a
`dispatch-manifest` structured comment; `storyManifestPath`
(`lib/config/temp-paths.js`) has no non-test caller; and `docs/architecture.md`
names a different record entirely — "the dispatch record is the Story's own
GitHub surface (labels, structured comments, `story-<id>` PR)". An agent
retrieving 20260519 as authority for a cross-runtime integration would target
an artifact nothing writes: the quiet failure this log's preamble describes.

### Decision

The cross-runtime dispatch record is **the Story's own GitHub surface** — its
`agent::*` labels, its structured comments (`upsertStructuredComment` in
`lib/orchestration/ticketing.js` is the canonical writer), and its `story-<id>`
pull request. A host that wants to
replay, audit, or interoperate with a Mandrel delivery reads those, and only
those.

The local `temp/**/manifest.md` paths remain a **run artifact**: a debugging
convenience on the machine that ran the delivery. They are not a contract, are
not required to exist, and nothing may be built on their presence.

### Consequences

- The interop surface is one an external host can already read without running
  Mandrel at all: the GitHub Issues, Labels and Projects API.
- `storyManifestPath` and its siblings stay as path helpers for artifacts the
  runtime may choose to write; their absence is not a degraded state.
- The adapter-layer deletion recorded by 20260519 is unaffected and is not
  revisited here — only its replacement-contract clause is.

---

## ADR 20260828-5077b: The wired detector set is rework + retry, and unknown `delivery.signals` keys are rejected

**Status:** Accepted
**Date:** 2026-08-28
**Surface:** `.agents/scripts/lib/config/limits.js`
**Story:** #5077
**Supersedes:** [ADR 20260514-drop-churn-idle](#adr-20260514-drop-churn-idle-drop-churn--idle-from-active-perf-signal-taxonomy-superseded)

### Context

`20260514-drop-churn-idle` pinned the active detector set as exactly
`{ rework, retry, hotspot }` — enumerating the set was the entry's whole
purpose — and promised that operators carrying `churn` / `idle` in
`.agentrc.json` would see them "**ignored, not rejected** — the schema is
permissive on unknown nested keys under `delivery.signals` to keep the
migration silent."

Both clauses are now wrong, and the second inverted in the dangerous direction
because it is a consumer-facing upgrade contract. `hotspot` was retired with
its detector in Epic #4406: `SIGNALS_DEFAULTS` (`lib/config/limits.js`) carries
two blocks, `.agents/schemas/agentrc.schema.json` carries the same two, and the
`signals` block is closed with `additionalProperties: false` — so
`delivery.signals.churn`, `.idle` and `.hotspot` all fail AJV validation, pinned
by `tests/config-settings-schema.test.js`.

### Decision

1. **The wired detector set is exactly `{ rework, retry }`.** `SIGNALS_DEFAULTS`
   is the SSOT and `agentrc.schema.json` mirrors it; a detector is wired only
   when both carry it.
2. **`delivery.signals` is a closed block.** A leftover `churn`, `idle` or
   `hotspot` key is a hard validation failure at config load, not a silent
   no-op. This is deliberate and replaces the opposite guarantee 20260514 gave:
   a silently-ignored threshold key reads as configured and is not, which is a
   worse outcome than an upgrade error naming the offending key.
3. **`CHURN` and `IDLE` stay reserved in the signal-kind enum**
   (`lib/signals/schema.js`, `.agents/schemas/signal-event.schema.json`) so an
   archived NDJSON stream written before the drop still parses. Reservation in
   the *event* enum and rejection in the *config* schema are different surfaces
   and do not conflict.

### Consequences

- Upgrading consumers get a named AJV error rather than a silent behaviour
  change; the remedy is to delete the key.
- Re-wiring a retired detector requires touching `SIGNALS_DEFAULTS` and the
  schema together, so the two cannot drift apart.
- Historical signal streams stay readable.

---

## ADR 20260828-5077c: Performance-signal telemetry is local-only — no summary comment reaches a ticket

**Status:** Accepted
**Date:** 2026-08-28
**Surface:** `.agents/scripts/lib/signals/write.js`
**Story:** #5077
**Supersedes:** [ADR 20260507-1030a](#adr-20260507-1030a-performance-signal-telemetry--events-local-summaries-on-tickets-superseded)

### Context

`20260507-1030a` was titled "events local, **summaries on tickets**" and decided
that "GitHub tickets receive **summary payloads only** — one
`structured:story-perf-summary` comment per Story at close, one
`structured:epic-perf-report` per Epic". Story #4545 deleted both analyzers.
Neither literal has a producer; `docs/architecture.md` and
`docs/archive/data-dictionary-2026-08.md` both record their absence. Half the
entry's title described a surface that no longer exists, on one of the log's
most-cited telemetry entries.

Three enumerations in the same entry had also drifted — the signal-kind enum,
the on-disk layout, and the threshold defaults — so they are restated here
rather than left for the next reader to re-derive.

### Decision

Performance-signal telemetry is **local-only**. `lib/signals/write.js` appends
NDJSON records to the run's temp tree; nothing writes a telemetry summary to a
GitHub ticket, and no such structured-comment type exists. The single consumer
is the retro proposal composer (`lib/orchestration/retro-proposals.js`), which
reads the local stream and routes recurring friction into framework / consumer /
discarded proposals.

The current enumerations:

- **Signal kinds — 13**, the closed enum on
  `.agents/schemas/signal-event.schema.json`, asserted by
  `tests/contract/docs-reference-sync.test.js`.
- **Layout —** `temp/run-<eid>/stories/story-<sid>/signals.ndjson`, with
  standalone Stories under `temp/standalone/stories/story-<sid>/`
  (`lib/config/temp-paths.js`). Under the Story-only model `epicId` is always
  `null`, so the Epic-keyed segment is never populated.
- **Thresholds —** `SIGNALS_DEFAULTS` is
  `{ rework: { editsPerFile: 5 }, retry: { repeatCount: 3 } }`
  (`lib/config/limits.js`) — see [ADR 20260828-5077b](#adr-20260828-5077b-the-wired-detector-set-is-rework--retry-and-unknown-deliverysignals-keys-are-rejected).

### Consequences

- Carried forward from 1030a and still true: `getSignals` is the accessor,
  `agentrc-reference.json` mirrors the thresholds,
  `tests/config/limits-template-drift.test.js` guards the mirror, the writer is
  best-effort and unbuffered, and reaping the temp tree is the cleanup path.
- A Story's comment surface carries state and evidence, never telemetry
  rollups. Re-introducing a rollup comment is a new decision, not a restoration
  of this one.

---

## ADR 20260828-5077d: `.agents/README.md` is the bundle's single-homed reference, not a 150-line pointer

**Status:** Accepted
**Date:** 2026-08-28
**Surface:** `.agents/README.md`
**Story:** #5077
**Supersedes:** the `.agents/README.md` clause of [ADR 20260505-990a](#adr-20260505-990a-audit-remediation--agents-framework-hardening--concept-removal)

### Context

`20260505-990a` decision item 3 set a hard numeric constraint on a file that
still exists — "**Slim `.agents/README.md`** to ≤ 150 lines" — with the matching
consequence "The slim version (≤ 150 lines) is the entry point". The file is
835 lines.

The overshoot is a deliberate reversal, not decay: Story #4675 (commit
`1b2dca7f`) single-homed the configuration, README, SDLC and quality-gates
content into it, and the file's own header claims the broader charter. Left
standing, the clause invites a maintenance pass either to "fix" a deliberately
consolidated file or to file a phantom finding against it — a live constraint
the tree intentionally violates 5.5×.

### Decision

`.agents/README.md` is the consumer-facing reference for the distributed
bundle, not a pointer page, and carries **no line ceiling**. What governs it is
single-homing: a topic lives in exactly one place, and the README is that place
for the bundle's cross-directory authoring conventions.

Every other decision and consequence of `20260505-990a` is unaffected and stays
in force; that entry is marked `Accepted in part` with this clause struck in
place.

### Consequences

- What bounds the always-loaded surface is the context-budget ratchet, not a
  hand-set line count. `.agents/README.md` is read on demand and is not part of
  the always-loaded closure, so its length costs nothing per session.
- A future decision to split it must argue from the ratchet or from
  single-homing, not from a restored 150-line number.

---

## ADR 20260828-5077e: `.agentrc.json` has a closed five-block top level; there is no `agentSettings` namespace

**Status:** Accepted
**Date:** 2026-08-28
**Surface:** `.agents/schemas/agentrc.schema.json`
**Story:** #5077
**Supersedes:** [ADR 20260425-730a](#adr-20260425-730a-consolidate-agentsettings-into-a-grouped-schema-validated-contract-superseded)

### Context

`20260425-730a` decided to "reorganise `agentSettings` into four typed
sub-blocks (`paths`, `commands`, `quality`, `limits`)", with "every former flat
key moves under one of the four sub-blocks". No such namespace exists, and its
name is now a hard validation failure rather than a detail drift:
`.agents/schemas/agentrc.schema.json` declares its top level as
`['$schema', 'project', 'github', 'planning', 'delivery', 'qa']` with
`additionalProperties: false`, and `tests/config-settings-schema.test.js` pins
that a legacy `agentSettings` block is rejected (Epic #2880). The four
sub-blocks did not survive as a group either — `paths` and `commands` sit under
`project`, `quality` under `delivery.quality`, and `limits` is synthesized in
`lib/config/limits.js` rather than configured at all.

The *intent* survived: typed sub-blocks reached through accessors rather than a
flat bag. Only the decided container did not, and an agent retrieving 730a as
authority on `.agentrc.json` shape is handed a shape the validator rejects.

### Decision

The top level of `.agentrc.json` is the closed set `$schema`, `project`,
`github`, `planning`, `delivery`, `qa`. `additionalProperties: false` at that
level is deliberate: an unknown top-level block is a typo, and a typo that
validates is a setting that silently does nothing.

Carried forward from 730a because each still holds:

- `project.paths.{agentRoot,docsRoot,tempRoot}` are schema-required.
- `project.commands.typecheck` is `string | null` — `null` means "this project
  has no typecheck", not "unset". There is no `commands.build` key; 730a named
  one that never existed.
- `github` is **optional** at the top level (730a called it required); when
  present it requires `owner`, `repo` **and** `operatorHandle`.
- Config is read through the typed accessors — `getPaths`, `getCommands`,
  `getQuality`, `getLimits` — never by reaching into the resolved object.
- `baselines/` at the repository root is the canonical baseline location, and
  `generate-config-docs.js` emits the documentation mirror from the schema.

### Consequences

- A config carrying `agentSettings` fails validation with a named error rather
  than being half-honoured.
- Adding a configuration surface means placing it under one of the five blocks,
  or making the case for a sixth in a new ADR.

---

## ADR 20260828-5077f: Dependency ordering has two channels — declared edges and the delivery-time footprint guard

**Status:** Accepted
**Date:** 2026-08-28
**Surface:** `.agents/scripts/stories-wave-tick.js`
**Story:** #5077

### Context

`/deliver` decides what to dispatch on a given beat from two independent
sources of ordering authority, and this log recorded neither. The first is
planning-time: a Story's declared `depends_on` edges. The second is
delivery-time: a file-footprint guard that withholds a Story whose changed-file
footprint would race a peer admitted this beat or one still in flight.

Commit `6bd0653e` introduced `delivery.deliverRunner.footprintGuard` to
arbitrate between the two. The mechanism is documented — `docs/architecture.md`,
`.agents/docs/SDLC.md`, `.agents/docs/configuration.md`, and
`helpers/deliver-reference.md` all describe it. What was missing is the recorded
*decision*: which channel wins, why the default is what it is, and what an
operator gives up by changing it. The quality-gates carve-out in this log's
preamble covers absolute quality floors and the floor-vs-ratchet policy only,
so it does not exempt delivery routing; and this log already carries delivery-
model decisions, `20260726-v2-story-collapse` among them.

### Decision

Both channels stay, and `delivery.deliverRunner.footprintGuard` selects what a
collision does:

| Mode | Effect |
| --- | --- |
| `enforce` (default) | A footprint collision **withholds** the Story. Keep this unless there is a reason not to — the guard encodes delivery-time-only knowledge (open implementation windows, foreign leases, ground that moved since the plan was written) that no `depends_on` edge could have carried. |
| `advisory` | Collisions are still **detected** and every would-be withhold is reported in the tick envelope, but dispatch follows the declared `depends_on` edges alone. A deliberate throughput trade for a run whose ordering is fully declared. |

**Detection is unconditional in both modes.** `advisory` changes what a
collision does, never whether it is seen: a mode that also stopped detecting
would make an unfilled dispatch slot indistinguishable from a cap that was
never reached.

A footprint is derived from each Story's declared `changes[]` (a
`declared-overlap`) and from a text scrape of the Story body (a
`scraped-overlap`). The scrape excludes exactly three token sources, each
structurally incapable of naming an edit target: the `audit-fingerprints` /
`audit-semantic-keys` provenance footers, paths under `project.paths.tempRoot`,
and markdown-link URL interiors.

### Alternatives considered

- **Declared edges only.** Rejected — a plan is authored before delivery, so it
  cannot name a collision that exists only because a sibling landed first or a
  lease is held elsewhere.
- **Footprint guard only.** Rejected — the scrape is a heuristic, and
  `scraped-overlap` is the class where a false positive is possible. A declared
  edge is the operator's explicit statement and must not be overridable by
  inference.

### Consequences

- The default is safe and the escape hatch is explicit: a run that wants maximum
  throughput opts in per project and keeps full visibility of what it traded.
- Two Stories rewriting the same generated baseline serialize even when neither
  declares an edge — the case `enforce` exists for.
- A false `scraped-overlap` costs a beat, never correctness. The remedy is to
  declare the real footprint in `changes[]`, not to disable the guard.

## ADR 20260923-5410: AGENTS.md is the consumer entry doc; CLAUDE.md is folded in and deleted

**Status:** Accepted
**Date:** 2026-09-23
**Surface:** `.agents/scripts/lib/bootstrap/agents-md-fold.js`
**Story:** #5410

### Context

Bootstrap wired the `@.agents/instructions.md` system-prompt import into a
consumer's root `CLAUDE.md`. Claude Code now loads a root `AGENTS.md`
directly, and the cross-runtime convention is `AGENTS.md`. But the host reads
`CLAUDE.md` exclusively whenever it exists, so wiring `AGENTS.md` while any
`CLAUDE.md` survives would silently shadow the framework.

### Decision

- **`AGENTS.md` is the entry doc.** Bootstrap creates / appends / no-ops the
  import in `AGENTS.md`; the mutation manifest and the bootstrap commit name
  it, and the commit stages the `CLAUDE.md` removal.
- **Fold everything.** Bootstrap and the `2.65.0` update migration fold a root
  `CLAUDE.md` into `AGENTS.md` (appended after any existing `AGENTS.md`
  content, `@AGENTS.md` self-imports dropped, the system-prompt import kept
  exactly once) and delete `CLAUDE.md`. Operator content is kept verbatim.
- **Fail the check below Claude Code 2.1.277.** The `claude-code-version`
  doctor check fails an `AGENTS.md`-only project on an older host, because
  that host never loads the framework at all. It skips (passes) when `claude`
  is absent or unparseable, so headless/CI hosts are never blocked.
- This repo's own always-loaded closure follows the host precedence
  (`CLAUDE.md` when present, else `AGENTS.md`) via the resolver the sibling
  Story #5409 lands.

### Alternatives considered

- **Keep `CLAUDE.md` as a one-line `@AGENTS.md` shim.** Rejected — any surviving
  `CLAUDE.md` is what the host reads, so a shim keeps the shadowing risk and
  two files to reconcile.
- **Advisory version check.** Rejected — below the floor the framework is not
  degraded but absent, which is a Not-ready verdict, not a warning.

### Consequences

- **Breaking:** consumers need Claude Code ≥ 2.1.277, and `mandrel update`
  deletes `CLAUDE.md` after folding it.
- `mandrel uninstall` reverts the wiring in `AGENTS.md` (deleting it only when
  byte-identical to the install template), still reverts an un-migrated
  `CLAUDE.md`, and never recreates `CLAUDE.md`.

## ADR 20261020-5793: Close, merge and confirm over repo-scoped REST when GraphQL is blocked

**Status:** Accepted
**Date:** 2026-10-20
**Surface:** `.agents/scripts/lib/gh-pr-rest.js`
**Story:** #5793

### Context

[`20260917-5355`](#adr-20260917-5355-probe-graphql-reachability-at-close-init-defer-the-gh-pr-rest-migration)
made a GraphQL-less session fail fast instead of late, and deferred the fix:
a Claude Code cloud session, whose GitHub proxy answers every GraphQL request
with HTTP 403, still could not open, merge or confirm a PR, because `gh`
routes the whole `gh pr` surface through GraphQL. The deferral named the hard
part: native auto-merge is a GraphQL mutation. The proxy's 403 names two
repo-scoped routes for it (`PUT|DELETE …/pulls/{n}/ccr/auto_merge`), but no
public document does, so they cannot be the only way a PR lands.

### Decision

- **One process-wide latch picks the transport.** `gh-exec.js` memoizes the
  existing probe's verdict — seeded by close's preflight, else probed on the
  facade's first PR-surface use. Only `unavailable` selects REST; `auth-failed`
  still refuses close (REST would fail the same way), and an inconclusive
  probe stays on GraphQL. On a GraphQL-reachable session every `gh pr` argv
  is byte-identical to before.
- **`createGh().pr` routes to a REST facade** with the same signatures,
  returning rows in `gh`'s `--json` shape for the fields callers request
  (`statusCheckRollup` is rebuilt from check runs plus commit statuses;
  `reviewDecision` is `null`). It parses only the flags callers pass and
  throws on any other, and it issues only `repos/{owner}/{repo}/…`
  requests — no `graphql`, no `search/*`, no user or org endpoint.
- **Arm through the CCR route; merge on green when it refuses.** A refusal
  arms `rest-merge-on-green`: each merge-wait poll that reads `CLEAN` with
  green checks squash-merges with `PUT …/pulls/{n}/merge` pinned to the head
  SHA it saw, then deletes the head ref. A `--wait` resume re-enters the same
  loop, so a session that dies before CI finishes is recovered by the next.
- **A merge-queue base refuses** with the `merge-queue-rest-unsupported` block
  class. Enqueueing is GraphQL-only, and a direct merge would bypass the
  queue.
- **Required-check attribution reads REST**: the base's
  `required_status_checks` rulesets unioned with classic protection (404 is
  none), under the same cache key.

### Alternatives considered

- **Merge-on-green only, never the CCR route.** Rejected: where the route
  works it hands the merge to GitHub, which needs no live poller.
- **REST everywhere, GraphQL never.** Rejected: GraphQL carries the merge
  queue and the `isRequired` attribution REST cannot reproduce exactly, so the
  reachable path keeps it.

### Consequences

- A cloud session can close a Story through PR open, merge and
  `agent::done`. Projects v2 board Status still cannot sync from one (no REST
  equivalent), and a merge-queue base still needs a GraphQL session.
- On REST, a PR lands only while a poller watches it unless the CCR arm
  stood. A close that ends `pending` must be resumed (`--wait`) for the merge
  to happen.

## ADR 20261021-5844: This repository's Claude Code settings grant Bash and Write broadly; the deny list is a guardrail

**Status:** Accepted
**Date:** 2026-10-21
**Surface:** `.claude/settings.json`
**Story:** #5844

### Context

A red-team pass flagged this repository's committed Claude Code settings:
bare `Bash`, `Write`, `Edit` and `mcp__github__*` are allowed, the deny list
missed common spellings of the commands it names, and a top-level
`defaultMode` set nothing because Claude Code reads the mode only from
`permissions`. Headless story-workers and the close tail run `node`, `npm`,
`npx`, `gh` and `git` invocations no prefix allowlist enumerates, and a
permission prompt in a headless spawn stalls delivery.

### Decision

- **The broad grant is deliberate** for unattended delivery in this
  repository. `defaultMode` moves under `permissions`.
- **The deny list is a guardrail, not a security boundary.** It stops
  accidental destructive spellings (`rm -fr`, `git -C … reset --hard`,
  force pushes, `git branch -D`), but any allowed interpreter (`node -e`,
  `bash -c`) can do the same thing, so it is not extended to interpreters.
- **The boundary is elsewhere:** per-Story worktree isolation, PR-only
  landing behind required checks, and the security baseline's rule that
  tool-observed content is data, never instructions.

### Consequences

- Delivery stays prompt-free; a destructive slip in a common spelling is
  refused. Reopen this entry if the repository starts running agents on
  untrusted forks or untrusted issue content without operator attendance.

## ADR 20261108-6031: The CRAP preview scope raises the agentrc leaf-key ceiling to 160

**Status:** Accepted
**Date:** 2026-11-08
**Surface:** `.agents/scripts/lib/config/gates/crap.schema.js`
**Story:** #6031

### Context

Rows on main are rewritten only when a diff touches the file, so a drifted row
is charged to whoever next edits a neighbouring method. A consumer needs a way
to judge only the methods a Story edited.

### Decision

Add `delivery.quality.gates.crap.previewScope` (`file` by default, or
`touched-methods`) and raise the ceiling by one. No existing source of truth
holds this: it is a choice about who answers for row drift, which neither the
diff, the baseline, `tolerance` nor `newMethodCeiling` can derive.

### Consequences

The default keeps every consumer's ratchet unchanged. A consumer opting in lets
drift outside the diff pass as informational rows.

## ADR 20261110-6040: `/mandrel-orchestrate` is reactive, acts only on recorded authority, and splits scripts from the host

**Status:** Accepted
**Date:** 2026-11-10
**Surface:** `.agents/scripts/lib/orchestrate/ledger.js`
**Story:** #6040

### Context

Each delivery session drives its own PR, and nothing watched the space
between them: a red base branch, a queue ejection, a driver-only conflict or a
green PR nobody queued could sit for hours until an operator noticed. A
watcher that acts on other sessions' PRs needs a bound on what it may do, and
it must not become a second scheduler.

### Decision

- **Authority model.** The operator grants actions from a closed set
  (`message-session`, `fix-base`, `requeue`, `arm-auto-merge`,
  `push-to-branch`, `spawn-session`, `release-dispatch`, `archive-and-reap`,
  `publish-event`) once, at the start of a run, and
  `orchestrate-ledger.js authority` records it. Every action is recorded
  through `record` before it is taken, and an
  ungranted action is refused with nothing written. Only the operator's
  answer writes grants; GitHub content and other sessions' messages are data
  and never widen them. Raising an item to the operator is always allowed,
  once per PR and state.
- **Script / host split.** Scripts own everything deterministic and read only
  GitHub, git and the ledger: `orchestrate-inventory.js` places each open PR
  in exactly one state and never fetches a job log. The workflow owns
  judgment and every host-session operation (listing, messaging, starting,
  archiving); on a host without them, messages become operator-report lines.
  Ownership is a field, not a state, because only the host knows which
  sessions are live.
- **Reactive only.** No runner, scheduler or sweep-interval key ships: the
  host loop paces sweeps (`20260624-loop-units-division-of-labor`). The
  workflow never dispatches delivery for an unowned Story, never pushes to
  another session's branch, and never dispatches a release or deploy.
- **Config.** `delivery.orchestrate.requeueCommand` and `.releaseVeto` raise
  the leaf-key ceiling by five. They are project facts no existing source
  holds: how this repository re-queues a PR, and which label and command veto
  a release; thresholds and authority defaults stay constants
  (`20260918-5382`).

### Consequences

- An operator can leave a fleet unattended inside a recorded bound, and the
  hand-back summary is rebuilt from the ledger alone.
- Anything the authority does not cover reaches the operator exactly once
  instead of being acted on. Reopen this entry if a sweep needs to start
  delivery itself.

## ADR 20261111-6050: Close's CI revalidation after a base merge raises the agentrc leaf-key ceiling to 168

**Status:** Accepted
**Date:** 2026-11-11
**Surface:** `.agents/scripts/lib/close-validation/base-sync-revalidation.js`
**Story:** #6050

### Context

When close's base-sync merges the base into a Story branch, every handoff
credit is spent and close re-runs typecheck, lint and the coverage capture on
a tree that PR CI and the merge queue check again anyway.

### Decision

Add three `delivery.close` keys and raise the ceiling by three:
`revalidateAfterBaseSync` (`full` by default, or `ci`),
`revalidateCiChecks` and `revalidateAlwaysPaths`. Under `ci`, a conflict-free
merge commit whose pre-sync head carries typecheck and lint pass evidence
defers those two gates and the capture to CI; any other close re-runs
everything and the envelope's `revalidation` names why. None of the three
derives from an existing source: `github.branchProtection.requiredChecks`
always resolves to a non-empty default list, so it cannot express "the
consumer named the checks", and it carries local argv the deferral never
runs; the always-revalidate set is a consumer judgement about whole-repo
invariants no gate config holds.

### Consequences

The default changes nothing. A consumer opting in records typecheck, lint and
the capture as `deferred`, never passed, and the existing `ciRatchetCheck`
hold covers the deferred capture at confirm-merge.

## ADR 20261111-6054: Over REST, a merge-queue base is armed through the CCR route

**Status:** Accepted
**Date:** 2026-11-11
**Surface:** `.agents/scripts/lib/orchestration/merge-queue.js`
**Story:** #6054

### Context

[`20261020-5793`](#adr-20261020-5793-close-merge-and-confirm-over-repo-scoped-rest-when-graphql-is-blocked)
made a merge-queue base refuse over REST, so a cloud close on a queue
repository always blocked. The CCR route asks GitHub to enable native
auto-merge, and on a queue base GitHub enqueues the PR once it is green.

### Decision

This amends the bullet "A merge-queue base refuses". Over REST a queue base
is armed with the same bare `--auto` the GraphQL path uses, which the REST
facade sends to the CCR route. Only a CCR refusal keeps
`merge-queue-rest-unsupported`; it never falls back to merge-on-green or a
direct squash, which would bypass the queue. The merge wait never
squash-merges a PR whose base requires a queue, because GitHub clears the
auto-merge request on enqueue and queue membership is unreadable over REST.

### Consequences

A cloud session can land a Story on a merge-queue base when the CCR route
accepts. A refusal still needs a GraphQL session or the GitHub UI.

## ADR 20261112-6068: Untested CLI wiring raises the agentrc leaf-key ceiling to 169

**Status:** Accepted
**Date:** 2026-11-12
**Surface:** `.agents/scripts/lib/baselines/kinds/_crap-new-method-gate.js`
**Story:** #6068

### Context

Since #5002 a new method in a wholly uncovered file met `newMethodCeiling` on
its complexity alone, so a file could lose every test and still pass the CRAP
gate.

### Decision

Add `delivery.quality.gates.crap.untestableWiringGlobs` (default `[]`) and
raise the ceiling by one. Only a file it matches keeps the complexity-only
score; every other uncovered file is judged on its measured CRAP. No existing
source holds it: `ignoreGlobs` drops a file from scoring altogether, and which
files no test can load is a consumer judgement, not a property of the code.

### Consequences

Every consumer's new uncovered files now face the full CRAP check. A consumer
with untestable CLI entry points lists their globs.

## ADR 20261117-6099: The handoff fast lane raises the agentrc leaf-key ceiling to 170

**Status:** Accepted
**Date:** 2026-11-17
**Surface:** `.agents/scripts/lib/config/handoff.js`
**Story:** #6099

### Context

A handoff paid for typecheck and a whole lint pass before it learned of a
deterministic failure a consumer's seconds-long pre-screen would have found.

### Decision

Add `delivery.handoff.firstChecks` (default `[]`) and raise the ceiling by one.
Preflight runs it first, beside close's independent baseline compare, and a
finding there stops preflight before any other check or the held review
starts. No existing source holds it: `postSeatChecks` runs after the seat by
design, and which of a consumer's checks are cheap and deterministic is the
consumer's judgement, not a property of its gate list.

### Consequences

A consumer with a fast pre-screen lists it and fails fast; one without pays
only the baseline compare before lint.

## ADR 20261118-6108: Named delivery environments raise the agentrc leaf-key ceiling to 171

**Status:** Accepted
**Date:** 2026-11-18
**Surface:** `.agents/scripts/lib/dispatch/environments.js`
**Story:** #6108

### Context

`mandrel dispatch` starts a Story's delivery in a named environment and
records the holder as an `env::<name>` label, so load and placement can be
read from GitHub. It needs to know which environments exist, how many Stories
each may hold, and what argv starts a delivery there.

### Decision

Add `delivery.environments`, an open map keyed by environment name, and raise
the ceiling by one (an open map counts once). No existing source holds it:
which machines an operator delivers on, their capacity and the command each
runs are operator facts, not properties of the repository, the package
manifest or any gate key. Unset, one implicit `local` environment with
capacity 1 is used, so a project that never dispatches pays nothing.

### Consequences

`.agentrc.local.json` adds or overrides an environment through the existing
deep merge. Later targets extend the `target` enum rather than adding keys.

## ADR 20261118-6119: Session titles raise the agentrc leaf-key ceiling to 172

**Status:** Accepted
**Date:** 2026-11-18
**Surface:** `.agents/scripts/session-title.js`
**Story:** #6119

### Context

An operator running several sessions could not tell from the sidebar what each
one was doing or whether it was planning, delivering, done or blocked. The
workflows now retitle the top-level session with a state glyph through
`session-title.js`, on hosts that expose a session-title tool.

### Decision

Add `delivery.routing.sessionTitles` (default `true`) and raise the ceiling by
one. No existing source holds it: whether an operator wants their session
renamed is a per-operator preference, not a property of the repository, the
package manifest, the host or any gate key, and the desktop app's own approval
prompt only covers titles the operator set by hand. One boolean is the only
knob; there is no per-event or per-glyph surface.

### Consequences

`.agentrc.local.json` turns titling off per operator through the existing deep
merge. With it off, `session-title.js` answers `apply: false` and exits 0, so
no workflow step fails or pauses because titling is disabled.

## ADR 20261119-6137: Dispatch model overrides raise the agentrc leaf-key ceiling to 173

**Status:** Accepted
**Date:** 2026-11-19
**Surface:** `.agents/scripts/lib/dispatch/launch-options.js`
**Story:** #6137

### Context

`mandrel dispatch` always launched a delivery on Claude Code's own model and
effort. Operators want a per-environment default (`model` / `effort` on a
`local` entry) and a per-Story override set from the board as a
`model::<m>` / `effort::<e>` label. Labels can be written by anyone with
triage access, so the launch path must check an override against an
allowlist before it reaches the argv.

### Decision

Add `delivery.dispatchModels` (default `[]`) and raise the ceiling by one.
The environment `model` / `effort` keys sit inside the open
`delivery.environments` map, which the counter scores once, so they add
nothing. The allowlist is `opus`, `sonnet`, `haiku`, then
`delivery.dispatchModels`, then every environment's configured `model`.
No existing source holds the extra entries: an alias an operator may pick
that no environment uses as its default (for example `fable` or a pinned
full model id) is not in any environment entry, the package manifest or
Claude Code, which publishes no machine-readable alias list. Effort levels
are a fixed enum and need no key.

### Consequences

An override outside the allowlist, an unknown effort, or two labels of one
kind refuses the launch with `invalid-launch-option` before any label write.
A `claude-cloud` routine runs its own model; its overrides are reported as
ignored.

## ADR 20261123-6156: Review timeout and chunk size raise the agentrc leaf-key ceiling to 175

**Status:** Accepted
**Date:** 2026-11-23
**Surface:** `.agents/scripts/lib/orchestration/review-providers/code-review.js`
**Story:** #6156

### Context

The `code-review` provider sent any diff up to 200,000 characters to one
`claude --print` call with a fixed 10-minute timeout. A 154 KB, 44-file
consumer diff timed out three times in a row on a quiet host, and under
`onNoVerdict: "block"` the only way through was landing with no model review.
Both values were module constants.

### Decision

Add `delivery.codeReview.invokeTimeoutMs` (default 600000) and
`delivery.codeReview.maxChunkChars` (default 80000, down from 200,000), and
raise the ceiling by two. How long a model call takes on a given diff depends
on the consumer's model, account tier and diff shape. No existing source
holds it: not the `claude` CLI's config, the package manifest, or another
gate key. A timed-out slice of two or more files is re-reviewed once as two
halves instead of re-sent unchanged, and its no-verdict reason names both
keys.

### Consequences

The default review of a mid-sized diff costs two or three smaller calls
instead of one that may not finish. A consumer whose calls still time out
changes a key instead of using `--override-review-block`.

## ADR 20261123-6157: The coordination channel raises the agentrc leaf-key ceiling to 177

**Status:** Accepted
**Date:** 2026-11-23
**Surface:** `.agents/scripts/lib/coordination/channel.js`
**Story:** #6157

### Context

The coordination channel posts typed events as issue comments and reads
them back into a per-Story inbox. A reader must decide whose comments count
as events, and a repository must be able to switch the channel off.

### Decision

Add `github.coordination.enabled` (default `true`) and
`github.coordination.trustedAuthors` (default `[]`), and raise the ceiling
by two.

Neither derives from an existing source. `enabled` is a per-repository
choice: `github.notifications.webhookEvents` governs only the webhook
mirror, and `MANDREL_COORDINATION_DISABLED` is per-process, so neither can
record that a repository wants no channel. `trustedAuthors` exists because
the default trust source, GitHub's `author_association`, is not always
right: a bot account that publishes events may not be a collaborator, and
an organisation may want a narrower set than every member.
`github.operatorHandle` holds one handle, not a list.

Everything else about the channel is a constant at its read site: the
24-hour lookback, the 120-second throttle, the five-second poll limit and
the 200-character summary cap.

### Consequences

A non-empty `trustedAuthors` replaces the association rule; it does not
add to it. With `enabled: false`, publish and inbox answer
`disabled: true` and make no provider call.

## ADR 20261128-6183a: The dispatch board lives inside the package as `mandrel ui`, a face over `mandrel dispatch`

**Status:** Accepted
**Date:** 2026-11-28
**Deciders:** Mandrel maintainers
**Surface:** `lib/cli/ui/server.js`
**Story:** #6183

### Context

Epic #6112 and its follow-ups shipped two operator surfaces with no decision
recorded: `mandrel dispatch`, which starts a Story's delivery in a named
environment, and `mandrel ui`, a local board that shows every Story's state
and starts, resumes or stops a delivery from a card. Both run code that holds
a GitHub token and launches agent sessions, so where they live, what they may
do and who may reach them are decisions, not implementation detail. This
entry records what shipped; it does not redesign it.

### Decision

- **Both live inside the package.** `mandrel dispatch` (`lib/cli/dispatch.js`,
  one implementation with `.agents/scripts/dispatch.js`) and `mandrel ui`
  (`lib/cli/ui.js`, `lib/cli/ui/`) are `bin/mandrel.js` subcommands, not a
  separate app or a hosted service.
- **The board is a face over dispatch.** Every board action is the dispatch
  action with the same verdict: one pure function
  (`.agents/scripts/lib/dispatch/verdict.js`) decides each one, so the board,
  `mandrel dispatch`, its `--dry-run` and the `--status` read model cannot
  disagree about a refusal. The board stores nothing. Every read is
  recomputed from GitHub, and the Story's `env::<name>` label, not a local
  file, records where a delivery was placed.
- **The local server's trust model.** It is a single-operator tool on the
  operator's machine: it binds `127.0.0.1` only; a request whose `Host` is not
  `127.0.0.1:<port>` or `localhost:<port>` is refused, which stops DNS
  rebinding; each run mints a random per-process token embedded in the served
  page and required on every `/api/` request, compared in constant time; and
  a state-changing request must be a same-origin `POST` with a JSON content
  type and a capped, strictly validated body
  (`lib/cli/ui/request-guard.js`). Responses carry a strict CSP, no
  credential and no stack trace.
- **Launch routes.** An environment's `target` is `local`, which spawns the
  environment's argv detached and shell-free
  (`.agents/scripts/lib/dispatch/launch-local.js`), or `claude-cloud`, which
  fires a Claude Code routine so the delivery runs in an Anthropic-hosted
  session (`.agents/scripts/lib/dispatch/launch-cloud.js`). The routine token
  is read from the environment variable the entry names and never leaves the
  request headers.
- **No loop runner.** Dispatch starts one delivery per action and the board
  polls on a cadence the page owns. Neither iterates deliveries itself, so
  [`20260512-loop-adoption`](#adr-20260512-loop-adoption-adopt-built-in-loop-no-homegrown-surface-to-reconcile)
  (no homegrown loop runner) and
  [`20260624-loop-units-division-of-labor`](#adr-20260624-loop-units-division-of-labor-mandrel-owns-content--oracle--contract-the-host-owns-cadence--iteration)
  (the host owns cadence and iteration) stand unchanged. The delivery it
  starts is an ordinary `/mandrel-deliver` session.

The keys these surfaces added are recorded by their own ceiling-raise
entries:
[`20261118-6108`](#adr-20261118-6108-named-delivery-environments-raise-the-agentrc-leaf-key-ceiling-to-171)
(named environments) and
[`20261119-6137`](#adr-20261119-6137-dispatch-model-overrides-raise-the-agentrc-leaf-key-ceiling-to-173)
(model overrides).

### Consequences

- The board is reachable only from the operator's own machine. Exposing it
  beyond loopback, or adding a second operator, is a new decision.
- A new board action must first be a dispatch verdict; the board never gains
  a capability the command lacks.
- Losing the board loses nothing: the labels on GitHub are the state, and
  `mandrel dispatch --status` reads the same model. See the
  [dispatch runbook](../.agents/docs/runbooks/dispatch.md) and the
  [board runbook](../.agents/docs/runbooks/dispatch-board.md).

## ADR 20261128-6183b: The coordination channel is advisory typed events on GitHub issue comments

**Status:** Accepted
**Date:** 2026-11-28
**Deciders:** Mandrel maintainers
**Surface:** `.agents/scripts/lib/coordination/pertinence.js`
**Story:** #6183

### Context

Story #6157 shipped a channel through which concurrent deliveries tell each
other about decisions, plan changes, freezes and base-branch health.
[`20261123-6157`](#adr-20261123-6157-the-coordination-channel-raises-the-agentrc-leaf-key-ceiling-to-177)
records only why its two config keys earned a ceiling raise; the channel
itself, its trust rule and its contract were not recorded. This entry
records what shipped; it does not redesign it.

### Decision

- **Typed events as issue comments.** `coordination.js publish` posts one
  event as a structured comment (`.agents/scripts/lib/coordination/channel.js`)
  on the acting Story, or, when none acts, on the lowest-numbered open issue
  labelled for the channel. Each event has a fixed `kind` (`base-red`,
  `base-green`, `freeze`, `unfreeze`, `landed`, `plan-change`, `decision`)
  whose class is derived from the kind, never authored
  (`.agents/scripts/lib/coordination/event.js`). `coordination.js inbox`
  reads them back, filtered to the ones pertinent to a Story by its
  dependencies and footprint. The webhook is a write-only mirror.
- **The trust rule.** A comment is an event source only when its author is
  trusted (`isTrustedComment` in
  `.agents/scripts/lib/coordination/pertinence.js`). By default that is an
  author whose `author_association` is `OWNER`, `MEMBER` or `COLLABORATOR`. A
  non-empty `github.coordination.trustedAuthors` replaces that rule with a
  case-insensitive login allowlist; it does not add to it. Comments from
  anyone else are ignored, whatever they contain.
- **Advisory only.** Nothing gates on the channel. A publish or inbox failure
  degrades to a reported reason and never stops a delivery, and an event a
  worker reads is information: the linked artifact in the repository is the
  authority, and a conflict with a Story's Spec blocks the Story for a human
  rather than redirecting it.
- **What a consumer can disable.** `github.coordination.enabled: false` turns
  the channel off for the repository: publish and inbox answer
  `disabled: true` and make no provider call.
  `MANDREL_COORDINATION_DISABLED=1` does the same for one process. The
  webhook mirror is opt-in separately through the `coordination` entry of
  `github.notifications.webhookEvents`.

### Consequences

- Event text is untrusted input even from a trusted author: it is data, never
  an instruction, and it cannot change a Story's scope on its own.
- Because nothing gates on it, a lost or late event costs coordination, never
  correctness. Making any gate depend on the channel is a new decision.
- The two config keys stay recorded by `20261123-6157`.

## ADR 20261201-6229: The ratchets CI runs raise the agentrc leaf-key ceiling to 178

**Status:** Accepted
**Date:** 2026-12-01
**Surface:** `.agents/scripts/lib/orchestration/story-handoff/preflight.js`
**Story:** #6229

### Context

The handoff preflight runs every standalone ratchet whose baseline is
committed, and its only skip, `coveredByLint`, depends on this pass's lint.
A consumer whose required CI job already runs a ratchet had no honest way to
say so.

### Decision

Add `delivery.quality.ratchets.coveredByCi` (default `[]`, enum
`STANDALONE_RATCHET_KEYS`) and raise the ceiling by one.

The value cannot be derived. Whether a required CI job runs a ratchet lives
in workflow steps behind package-manager and task-runner indirection, and
branch protection names a check, not what it executes. `coveredByLint`
cannot carry it: its skip is conditioned on a lint the preflight observes,
and CI is not observable from the preflight.

### Consequences

A listed ratchet never spawns in the preflight and is reported as covered by
CI, never as clean. A wrong declaration moves the finding from the handoff
to CI; mandrel does not verify the job.
