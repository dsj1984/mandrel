# ADR 20261206-single-child-exec: All child-process execution goes through lib/child-exec.js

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
