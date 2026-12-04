---
name: code-review-and-quality
description:
  Runs the disciplined post-green refactor pass — the behaviour-preserving
  CRAP and duplication reduction the opt-in `delivery.refactorStage`
  checkpoint invokes after the suite is green. The held code review's rubric
  is the reviewer prompt, not this skill.
---

# Code Review and Quality

## Policy Capsule

- **Refactoring is post-green.** Run the pass only when the suite is already green and the gates pass; never refactor from red.
- **Behaviour is preserved.** Inputs, outputs, side effects, error semantics and ordering MUST be identical before and after.
- **Tests stay unmodified.** Existing tests MUST keep passing without edits; if a test had to change, behaviour changed — revert.
- **Target by measurement, not smell.** Pick the highest-CRAP well-covered functions and the largest verbatim duplications from `check-baselines.js`; an uncovered high-CRAP function is a missing-test problem, not a refactor target.
- **Lower CRAP by lowering complexity, and remove duplication at the root** — extract one well-named helper rather than leaving near-copies.
- **Do no harm.** CRAP must not rise and maintainability must not fall on any touched file, and no gate, floor or threshold may be retuned to make the pass "succeed".
- **One isolated commit per refactor**, separate from feature or fix work, with no dead code left behind.

## Long-form reference — read on demand

The capsule above is the contract. The step-by-step pass and its exit
checklist live in the on-demand sibling
[`reference.md`](reference.md#post-green-refactor-pass).
