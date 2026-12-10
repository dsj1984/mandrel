# ADR 20261206-single-glob-matcher: Shipped scripts match globs through one minimatch-based POSIX matcher

**Status:** Accepted
**Date:** 2026-12-06
**Surface:** `.agents/scripts/lib/util/glob-match.js`

### Context

Globs come from config, audit rules and Story footprints, and the same pattern must select the same files on a Windows runner as on Linux. picomatch carried advisory GHSA-fc5q-39xc-vjpf with no fixed release.

### Decision

Every repo-relative glob is matched through `lib/util/glob-match.js`, which is built on minimatch and forces POSIX semantics on every platform.

Rejected: picomatch, because no release fixes the advisory; and per-call-site matchers, because pattern semantics then differ by caller.

### Consequences

Callers pass repo-relative, forward-slash paths; a native Windows path matches nothing. Returning to picomatch is a new decision that needs a fixed release first.

Recorded from a code comment during the 2026-12-06 comment audit; the decision predates this entry.
