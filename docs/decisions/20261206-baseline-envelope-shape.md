# ADR 20261206-baseline-envelope-shape: Committed baseline envelopes carry no run timestamp and no rollup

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
