# ADR 20260610-planning-determinism-dispositions: Per-layer dispositions for the deterministic planning proxies

**Status:** Accepted in part — the dispositions stand; the `/epic-plan` rows are
superseded, three of the four "simplification deferred" rows were executed
by deletion, and the file-assumption / `maxTickets` row is superseded by
[`20260912-5312`](20260912-5312.md)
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
> [`20260726-v2-story-collapse`](20260726-v2-story-collapse.md)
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
  > [`20260912-5312`](20260912-5312.md)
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
