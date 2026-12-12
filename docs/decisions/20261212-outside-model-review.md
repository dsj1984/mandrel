# ADR 20261212-outside-model-review: The outside-model review calls a model API directly, opt-in and outside the delivery review chain

**Status:** Accepted
**Date:** 2026-12-12
**Surface:** `.agents/scripts/outside-review.js`

### Context

Every review Mandrel ran reached a model through the CLI of the host that wrote the code (`claude --print`, `codex exec`). A model does not reliably see its own family's blind spots: decisions it never recorded, the first plausible design it never challenged, a gate it satisfied instead of the problem. A reader from another family can, but no host CLI reaches one.

### Decision

`outside-review.js` is Mandrel's first direct model-API surface and the first to send consumer source to a third party. Four constraints follow from that.

- **Opt-in and dry by default.** Nothing invokes the script; an operator runs it. Without `--send` it writes the skeleton and manifest, prints what would leave and where it would go, and makes no network call.
- **Never part of delivery.** It does not join the review chain that [`20261209-6332`](20261209-6332.md) pins to host CLIs, and it gates no close. Its output is an audit report, read by `/audit-to-stories` like any other.
- **No Critical.** The findings schema has no `critical` level. Critical is the level that halts delivery, and a finding no tool has verified must not be able to carry it.
- **The script decides what survives.** Evidence is kept only when the cited text is found in a tracked file; the model's line numbers are discarded for the ones the script finds.

Credentials are read from the environment only. A key on the command line is refused, a base URL must be HTTPS unless it is loopback, and a secret-pattern hit in the outbound text refuses the run with no override.

Rejected: routing the call through a second host CLI, which ties the outside reader to whichever CLIs an operator has installed and signed in to.

### Consequences

A consumer can get a second-family read of its codebase with one command and one API key. Mandrel now owns a wire adapter and provider presets whose model names and context windows go stale; the presets carry them as data, and `--model` and `--context-tokens` override them. Sending source to a provider is a decision each run makes explicitly, and the manifest records what was sent.
