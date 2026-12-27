---
name: documentation-and-adrs
description:
  The decisions-log and living-doc contracts. Use when recording, superseding
  or collapsing an architecture decision (ADR), choosing a decisions-log
  layout, or pruning history out of a living doc.
---

# Documentation and ADRs

## Policy Capsule

- Write an ADR for a decision that would be expensive to reverse (framework, data model, auth strategy, API architecture, hosting). Record why, and what was rejected.
- Follow the log's own layout. Mandrel supports two: the **single-file dated-entry** `docs/decisions.md` (default) and the **index + `docs/decisions/` directory** (one file per ADR). See [Decisions-log layouts](reference.md#decisions-log-layouts).
- Give each ADR the canonical sections: **Status, Date, Deciders, Context, Decision, (Alternatives Considered), Consequences**.
- Use one of these statuses: `Proposed`, `Accepted`, `Superseded by ADR-XXX`, `Deprecated`, or `Reverted (<date>)`. A proposed decision is still under discussion and binds nothing. A reverted decision was **undone** rather than replaced, so it has no successor to point at.
- Never delete or archive an ADR; supersede it in place. A retired entry may then be [collapsed where it stands](reference.md#collapsing-a-retired-entry).
- Prune a living doc by moving its history to `docs/archive/`, never by deleting it. See [Pruning & Archiving](reference.md#pruning--archiving).
- Update user-facing docs in the same change that makes them wrong.
