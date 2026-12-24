---
description: Human-led QA assist loop — set up, then ride a rolling multi-observation intake session. The operator reports observations in any order; the agent enriches each (repro + root-cause file:line + coverage verdict for bugs; analysis + options + recommendation for enhancements), asks clarifying questions only when ambiguous, and appends a redacted ledger item — recording, never planning — to a persistent, resumable session under temp/qa/. Only when the operator says they are done does it review the full ledger and hand off to /mandrel-plan.
claude-description: Run a human-led QA session, enriching and logging each reported observation.
---

# /qa-assist

Drive a **human-led, rolling QA-assist session**. The operator tests; the agent
rides alongside as the QA engineer and captures what they see into a
high-quality, triage-ready ledger: Setup (Phase 0), a rolling
**Intake → Enrich → Record** loop over observations reported in any order and
quantity (Phases 1–3 — record only, never plan), then Triage & Plan (Phase 4)
once the operator says they are done.

Unlike [`/qa-explore`](qa-explore.md) (where the *agent* drives exploration of
a named surface), `/qa-assist` is **human-led**: the human owns the signal, the
agent owns the enrichment. Each observation is an item on the same kind of
ledger `/qa-explore` produces, triaged the same way in Phase 4.

The shared machinery — starting a session, recording findings, triage, and the
HITL write gate — lives once in [`helpers/qa-core.md`](helpers/qa-core.md); this
workflow states only the `/qa-assist`-specific phases.

> **When to run**: a developer or operator is about to test (or is mid-test) and
> wants every bug and enhancement idea captured as a high-quality,
> triage-ready finding without breaking stride — then, when the testing pass is
> done, turned into a plan in one batch.
>
> **Rules**: [`testing-standards.md`](../rules/testing-standards.md)
> (§ The Three Tiers — the tier-classification rules enrichment applies)

## Role framing

You are the quality gatekeeper for this run: value coverage, hermetic
environments, and deterministic results. **Never invent the signal** — the human
owns what was observed; you enrich it. Apply the QA skills; there is no separate
persona pack.

## Slash Command

```text
/qa-assist [observation]
```

### Arguments

| Name          | Required | Shape / Example                                   | Notes                                                                                                                                  |
| ------------- | -------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `observation` | no       | `"sync-commands wipes .claude on a reused name"` | An optional first observation, or a brain dump of several. **Usually omitted** — the normal launch is a bare `/qa-assist`, which does Setup and then waits. If supplied, run Setup first, then feed it in as the first intake (splitting it if it carries multiple observations). |

A bare `/qa-assist` is the expected entry point. **Do not** demand an
observation up front and **do not** synthesize one — the QA Golden Rule forbids
inventing the signal. Set up, announce ready, and wait.

## Contract & session — persistent, resumable, rolling

Start the session per [`helpers/qa-core.md`](helpers/qa-core.md#start-the-session)
during Setup:

```bash
node .agents/scripts/qa-ledger.js start --mode assist --session-id qa-assist
```

It needs only `qa.environments`, and fails **loudly** when the harness is
unbound; relay the message verbatim and stop. The fixed id is what makes this a
**persistent rolling session** under `temp/qa/`: every `/qa-assist` resumes the
same ledger, appends to it (never overwrites), and surfaces its backlog so the
operator sees what is still open. For a separate session, use another id.

## Phase gates (HITL)

Gating is deliberately **light during intake and firm at the boundary**, so the
rolling loop stays fluid:

- **Within a single observation, Intake → Enrich → Record is fluid.** The agent
  restates, enriches, and appends the ledger item without ceremony, pausing only
  to **ask clarifying questions when the observation is ambiguous**. After each
  append it **echoes the recorded item** for correction, then **loops back** for
  the next observation. It does **not** triage, route, file tickets, or invoke
  `/mandrel-plan` during intake.
- **Two things always require explicit operator confirmation** (the HITL write
  gate in [`helpers/qa-core.md`](helpers/qa-core.md)). First, the session-level
  transition into **Phase 4 — Triage & Plan** — the operator must say they are
  done. Second, **every write that leaves the local ledger** — filing a ticket,
  invoking `/mandrel-plan`, or mutating a label. Present the artifact, ask, and wait.

Appending to the rolling ledger needs no gate beyond the echo-back; **planning
and anything that leaves the ledger is hard-gated.**

---

## Phase 0 — Setup & Ready

Goal: become the operator's QA assistant before any observation arrives.

1. Re-read the QA role framing and the tier-classification rules in
   [`testing-standards.md`](../rules/testing-standards.md) (§ The Three Tiers).
2. **Load codebase context.** Read the files in `project.docsContextFiles`
   (architecture, decisions, patterns) and, when the testing touches UI/routing,
   `docs/style-guide.md` / `docs/web-routes.md`. This is the context you will
   draw on to enrich observations without guessing.
3. **Start the rolling session** (above) and read any carried backlog.
4. **Announce readiness.** Tell the operator, in one short message: which
   session this is (new vs. resumed) and how many items are already on the
   ledger; what you will do with each observation (enrich bugs with repro +
   root-cause `file:line` + coverage; enrich enhancements with analysis +
   options + a recommendation) and that you will **record only, not plan**; and
   that you are **ready for observations, in any order** and they should tell you
   when they are **done testing**.
5. **Wait.** Do not invent an observation. If launched with an `observation`
   argument, treat it as the first intake and proceed to Phase 1; otherwise wait
   for the operator's first report.

---

## Phase 1 — Intake (per observation, looped)

Goal: understand **exactly what the human observed** before enriching it. The
operator's message may carry **one observation or a brain dump of many**; split
first, then run Intake for **each** before returning for the next message.

1. **Split a brain dump into discrete observations.** Parse the message into the
   distinct things observed — one ledger item per distinct symptom, surface, or
   idea. Use the operator's own structure (numbered/bulleted list, blank-line
   paragraphs, "and another thing…") as the split boundary; do **not** merge two
   unrelated symptoms or split one symptom into several. **Echo the parsed list
   back** ("I read N observations: …") and let the operator correct the split
   before you enrich anything — the only confirmation intake requires. A
   single-observation message is the N = 1 case; skip the echo when it is
   unambiguously one item.
2. **Process each observation in turn** through the rest of this phase and
   Phases 2–3. For each one:
   - **Restate the observation** in your own words — the surface it touches, the
     action taken, the actual result, and (for a bug) the expected result, or
     (for an enhancement) the desired improvement.
   - **Ask clarifying questions only when that observation is ambiguous.** If you
     cannot confidently fill in the load-bearing facts, **ask** — do not paper
     over the gap with an assumption. Typical gaps: which surface/command/flow;
     the exact steps and whether it reproduces; what was expected and why that is
     the contract; the environment (OS, shell, branch, fresh vs. reused state).
     When the observation is already clear, **do not interrogate**. Batch the
     questions across the brain dump into one message.

---

## Phase 2 — Enrich (per observation)

Goal: turn the observation into a high-quality, triage-ready finding.

1. **Branch on what kind of observation it is.**
   - **Bug.** Establish a clean, minimal, deterministic **repro**. Investigate
     the **root cause** (read the relevant code, console, and logs) and pin the
     locus as a concrete **`file:line`** reference (say so explicitly if you
     cannot pin it rather than inventing a locus). Then run the coverage steps.
   - **Enhancement / suggestion.** Analyze **how** the change would be made: the
     surfaces it touches, the **options**, and a brief **recommendation** with
     trade-offs. Still pin the relevant `file:line` anchor(s) where the change
     would land.
2. **Check every path you cite.** If the observation names a ticket, read it.
   Confirm each file exists before you put it in a `locus` or in `notes`, and
   flag every miss rather than citing a path that does not exist.
3. **Read the coverage tiers and name the missing test** per
   [`helpers/qa-core.md`](helpers/qa-core.md#coverage-tiers-and-the-missing-test),
   recording the sentence as the item's `missingTest`.
4. **Choose the class** from the five in
   [`helpers/qa-core.md`](helpers/qa-core.md#record-a-finding).

---

## Phase 3 — Record (per observation), then loop

Goal: persist the enriched finding to the rolling ledger and **return to
intake**. **No triage, routing, ticket-filing, or `/mandrel-plan` happens here** — that
is Phase 4, and only after the operator says they are done.

1. **Record it** with `add`, per
   [`helpers/qa-core.md`](helpers/qa-core.md#record-a-finding), which redacts it
   before it reaches disk. The root cause goes in `locus` as `file:line`; the
   repro, or an enhancement's analysis, options and recommendation, goes in
   `notes`. A brain dump goes in as one JSON array. Disposition waits for
   Phase 4.
2. **Echo the recorded item** back in one short line — its `class`, `severity`,
   root-cause locus or recommendation, and coverage verdict — so the operator can
   correct it on the spot. When a brain dump produced several items, echo a **compact batch summary** (one line per new `Lx` item).
3. **Loop back to Phase 1** and wait for the next message. Keep doing this for as
   many observations as the operator reports — one at a time or in batches, in
   any order — until they say they are done testing.

---

## Phase 4 — Triage & Plan (on "I'm done")

Goal: when the operator says they have finished testing, turn the **whole**
ledger into a plan. This is the only phase that triages, routes, or plans, and
its transition is **explicitly operator-gated**.

1. **Final ledger review.** Read the entire rolling ledger back to the operator:
   every item, its class/severity, root-cause or recommendation, and coverage
   verdict. Confirm it is complete and ask any **last clarifying questions** —
   missing repro, an item that should be split or merged, a severity to adjust.
   Let the operator set each item's disposition (`file` / `defer` / `dismiss`).
2. **Triage** per [`helpers/qa-core.md`](helpers/qa-core.md#triage-the-ledger):
   list, decide, plan the seed through `/mandrel-plan` (never a raw Issue), and
   link each filed item to the Story it became. `defer` keeps an item in the
   backlog; `dismiss` marks it non-actionable.
3. **Gate:** every write inside this phase (recording decisions, the
   `/mandrel-plan` invocation, any label mutation) is **operator-gated** —
   confirm each one. The plan→deliver hard stop is preserved.

After planning, summarize: the findings recorded, the GitHub decisions
(`new`/`update-existing`/`duplicate`/`regression-of-closed`, or unchecked), the
Stories planned and linked, and the backlog a resumed session will pick up.

---

## Constraints

The shared core in [`helpers/qa-core.md`](helpers/qa-core.md) binds this
workflow. The `/qa-assist` deltas are stated once, above: never invent an
observation, record during intake, and plan only on "done" (§ Phase gates).

## See also

- [`/mandrel-plan`](mandrel-plan.md) — the planning pipeline `/qa-assist` chains into in Phase 4.
  The plan→deliver hard stop is preserved across the handoff.
- [`/qa-explore`](qa-explore.md) — the agent-led sibling that drives a named
  surface and triages through the same `/mandrel-plan` handoff.
- [`/audit-to-stories`](audit-to-stories.md) — the precedent for the
  findings → `/mandrel-plan` handoff and the shared fingerprint-footer dedup contract.
- [`helpers/qa-core.md`](helpers/qa-core.md) — the shared start/record/triage/HITL
  core.
