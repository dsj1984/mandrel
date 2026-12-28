# ADR 20261228-cloud-session-workers: A cloud run hands each Story to a new cloud session, and only that lifts the worktree clamp

**Status:** Accepted
**Date:** 2026-12-28
**Surface:** `.agents/scripts/lib/wave-runner/tick-inputs.js`
**Story:** #6543
**Amends:** [`20260917-5357`](20260917-5357.md)

### Context

[`20260917-5357`](20260917-5357.md) clamps the dispatch cap to 1 when worktree
isolation is off, because workers would share one checkout. A Claude Code cloud
session always has isolation off, so a multi-Story run there delivered one Story
at a time. A worker in its own cloud session has its own machine and clone, so
the reason for the clamp does not reach it.

### Decision

- **Each worker is a separate cloud session**, started by the orchestrating
  session with whatever session-starting tool its host lists.
- **The clamp is lifted by a statement, not by detection.**
  `deliver-run.js --cloud-workers` says that every Story of the run gets its own
  session. A script cannot see the host's tools, so nothing infers it. Without
  the flag the clamp holds as before, and outside a cloud session the flag is
  refused, so it cannot unclamp a shared checkout.
- **A cloud worker lands its own Story.** Close trusts only a handoff receipt in
  its own clone, so a parent close would run every gate again. Closes were
  serialized to protect a shared main checkout, which these do not have; close's
  own base sync handles a base that moved.
- **It has its own cap**, `delivery.deliverRunner.cloudConcurrencyCap`,
  default 8. `concurrencyCap` stays sized to one machine.

### Alternatives considered

- **Sub-agents in worktrees inside one cloud machine.** Rejected: about 4 CPUs
  and 16 GB would carry every worker and its test suite.
- **Lift the clamp whenever `CLAUDE_CODE_REMOTE` is set.** Rejected: a cloud
  session without the tool would put several workers in one checkout, the defect
  the clamp exists for.
- **Start sessions from a script** (`claude --cloud`, a routine). Rejected for
  now: its sign-in inside a cloud machine is unverified, and a routine needs a
  stored token.

### Consequences

- The session-starting tool is not in Claude Code's public documentation. The
  workflow looks for it at run time and falls back to one Story at a time with
  one notice, so a host change costs throughput and never correctness.
- `capPrecedence.source` gains `cloud-config`.
- The parent has no documented completion signal from a child session. It relies
  on live GitHub state, which each beat reads.
