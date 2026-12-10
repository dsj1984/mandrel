# ADR 20261206-ci-gates-only-protection: Bootstrapped repositories are governed by CI gates only

**Status:** Accepted
**Date:** 2026-12-06
**Surface:** `.agents/scripts/lib/bootstrap/branch-protection.js`

### Context

Delivery is agent-driven: a Story lands through a PR that the delivering flow iterates to green. A required human approval adds a wait and no signal, and an admin bypass lets a red suite merge.

### Decision

Bootstrap writes branch protection with `enforce_admins: true` and `required_approving_review_count: 0`, and configures squash-only merges so each Story is one conventional commit for release-please.

- A fresh rule is written directly, with no prompt.
- An existing rule that already matches the stance only gains missing required-check contexts, with no prompt.
- An existing rule that diverges on a behaviour-shifting field (admin enforcement, approval count, strict checks, or a dropped required check) goes through `hitlConfirm`; a decline or a non-TTY run is a no-op.
- A write failure is logged and reported as `failed`; the rest of bootstrap continues.

Rejected: requiring one or more approvals, and silently overwriting a diverging rule.

### Consequences

The required checks are the only merge gate, so a missing required check is a hole no reviewer covers. An operator who wants approvals must set them after bootstrap and decline the prompt on later runs.

Recorded from a code comment during the 2026-12-06 comment audit; the decision predates this entry.
