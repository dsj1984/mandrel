# ADR 20261206-action-pinning: Third-party GitHub Actions are pinned to commit SHAs; first-party actions stay on major tags

**Status:** Accepted
**Date:** 2026-12-06
**Surface:** `scripts/check-action-pinning.js`

### Context

The code behind a third-party action's branch or floating tag can change with no change in this repository (CWE-1357).

### Decision

Every third-party `uses:` ref in `.github/workflows` is pinned to a 40-character commit SHA with a trailing `# vX.Y.Z` comment. First-party `actions/*` refs stay on major-version tags. `scripts/check-action-pinning.js` fails CI on a reversion.

First-party refs were left on tags because SHA-pinning them needs a manual bump per release with no automated PR surface.

Rejected: floating majors or `@main` for third-party actions.

### Consequences

A third-party action is upgraded by editing its SHA and version comment together. The original rationale assumed Dependabot bumps first-party tags in place; this repository has no `.github/dependabot.yml`, so those tags move only when GitHub moves them. Revisit first-party pinning if Dependabot action updates are enabled.

Recorded from a code comment during the 2026-12-06 comment audit; the decision predates this entry.
