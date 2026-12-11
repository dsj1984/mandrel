# ADR 20261206-payload-boundary: Contributor-only tooling lives outside the .agents payload, and shipped code never imports unshipped code

**Status:** Accepted
**Date:** 2026-12-06
**Surface:** `scripts/lib/payload-boundary.js`

### Context

`mandrel sync` materializes `.agents/` into every consumer checkout. A CLI that only mandrel's own `package.json`, CI or hooks run costs every consumer bytes and command surface for nothing, and an import that escapes `.agents/` cannot resolve in a consumer install.

### Decision

Contributor-only CLIs live in the root `scripts/`, outside the npm `files` array. Two ratcheted rules hold the boundary:

1. Every top-level `.agents/scripts/*.js` CLI is named by a consumer surface: the workflows, skills, rules, agent files, templates, docs and `instructions.md` under `.agents/`; the package's `bin/` and `lib/`; or comment-stripped payload code, including `lib/bootstrap/`. A CLI never vouches for itself, and the basename catalogue in `source-classifier.js` is not evidence of use.
2. No shipped file imports a module that does not ship. `bin/` and `lib/` may import `.agents/`, `bin/` or `lib/`; a file under `.agents/` may import only `.agents/`.

Rejected: leaving contributor tooling in the payload, and accepting a mention in a code comment as proof of use.

### Consequences

Moved code may import the payload, never the reverse. A new `.agents/scripts` CLI fails the ratchet until a consumer surface names it.

Recorded from a code comment during the 2026-12-06 comment audit; the decision predates this entry.
