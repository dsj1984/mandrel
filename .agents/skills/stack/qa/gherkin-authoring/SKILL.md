---
name: gherkin-authoring
description:
  Authors `.feature` files that stay business-readable, translate cleanly from
  PRD acceptance criteria, and reuse a shared step-definition library. Use
  when writing or editing scenarios — the SSOT enforcement rules live in
  `.agents/rules/gherkin-standards.md`; this skill shows authors how to apply
  them.
---

# Skill: gherkin-authoring

## Policy Capsule

- Write `Given` clauses as stative preconditions, `When` as a single business action, and `Then` as a user-visible outcome.
- Use `Background` only when every scenario in the file genuinely shares the precondition with no per-scenario variation.
- Complete the step-reuse sequence in [`gherkin-standards.md` § Step Reuse](../../../../rules/gherkin-standards.md#step-reuse--grep-before-you-write) before authoring any scenario text; that rule is the only home for it.
- Author one scenario per PRD acceptance criterion; use a Scenario Outline only for a bounded matrix.
- Tags, forbidden step content, the single `When` and the Examples cap are [`gherkin-standards.md`](../../../../rules/gherkin-standards.md)'s, and `check-gherkin-corpus.js` checks them.
- Use third-person present-tense, role-qualified actors (`the billing-admin`), never first person.

The enforcement rules — tag taxonomy, forbidden patterns, Outline conventions,
selector discipline, step reuse — live in
[`.agents/rules/gherkin-standards.md`](../../../../rules/gherkin-standards.md),
which is the SSOT. This skill shows authors **how** to apply those rules; read
the rule for the **what**.

## Long-form reference — read on demand

The step-definition library layout and the pre-PR authoring checklist live in
the on-demand sibling [`reference.md`](reference.md). Open a section only when
the task engages it.

- [Step-Definition Library Structure](reference.md#step-definition-library-structure)
- [Authoring Checklist](reference.md#authoring-checklist)

## Cross-References

- SSOT rules: [`.agents/rules/gherkin-standards.md`](../../../../rules/gherkin-standards.md).
- Runtime wiring: [`playwright-bdd`](../playwright-bdd/SKILL.md).
- Browser-level conventions: [`playwright`](../playwright/SKILL.md).
- Test-layer scope: [`testing-standards.md`](../../../../rules/testing-standards.md).
- Example feature: [`examples/invoice-issue.feature`](./examples/invoice-issue.feature).
