# ADR 20260726-v2-story-collapse: Story-only ticket model; one /plan, one /deliver, one engine

**Status:** Accepted in part — the "no `type::epic`" clause of the Decision is
superseded by
[`20260905-5139`](20260905-5139.md),
which reintroduces the label as a **container only**. Every other clause stands
unchanged, including the `Epic: #N` refusal: #5139 deliberately did not revive
that footer.
**Date:** 2026-07-26
**Surface:** `.agents/workflows/mandrel-deliver.md`
**Released:** `mandrel-v2.0.0` (2026-07-15) and the v2.x line since
**Supersedes:**
[`20260611-two-tier-hierarchy`](20260611-two-tier-hierarchy.md),
[`20260510-sdl-collapse`](20260510-sdl-collapse.md),
[`20260508-flatten`](20260508-flatten.md),
[`20260501-900a`](20260501-900a.md),
[`20260512-destructive-replan-retired`](20260512-destructive-replan-retired.md),
[`20260427-868a`](20260427-868a.md),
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

**Amended by Story #6460.** The `plan-run::<id>` label is gone: persist neither
creates nor applies one. Ordering still comes only from `depends_on` edges.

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
