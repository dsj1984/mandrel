<!-- GENERATED FILE — do not edit by hand.
     Source of truth: .agents/workflows/audit-adrs.md
     Regenerate: node .agents/scripts/generate-lens-checklists.js
     Drift is gated by: npm run docs:check
-->

# Decisions-Log (ADR) Audit — authoring checklist

> Audit the decisions log as a live contract — Accepted ADRs whose claims the tree has outgrown, broken supersede chains, structural gaps, and directional changes that landed with no decision recorded. A deliberately-global lens over whichever decisions-log layout the consumer sh…

Self-check your change against this lens's concerns before you ship:

- [ ] Neither `<docsRoot>/decisions.md` nor `<docsRoot>/decisions/` exists
- [ ] `decisions.md` only
- [ ] `decisions.md` + a `decisions/` directory
- [ ] `decisions/` only, with no entry file
- [ ] Canonical sections.
- [ ] Status vocabulary.
- [ ] Unique, stable ids.
- [ ] Parseable dates.
- [ ] Link integrity.
- [ ] Collapsed entries.
- [ ] Every supersede reference resolves
- [ ] No cycles
- [ ] Index ↔ entry agreement
- [ ] Partial supersessions name what survives.
- [ ] No two Accepted entries contradict each other
- [ ] Roll-up cluster.
- [ ] Uncollapsed retired entries.
- [ ] Oversized body.
- [ ] Outgrown log.
