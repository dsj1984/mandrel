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

A base URL must be HTTPS unless it is loopback, and a secret-pattern hit in the outbound text refuses the run with no override.

Rejected: routing the call through a second host CLI, which ties the outside reader to whichever CLIs an operator has installed and signed in to.

### Credentials

A key is resolved per provider in this order: the environment variable the preset names, then one line piped with `--api-key-stdin`, then, in the terminal wizard only, a prompt with echo off.

The second and third sources are an exception to the rule that secrets come from environment variables, and [`security-baseline.md`](../../.agents/rules/security-baseline.md) records it under Secrets Management: a credential the operator types at an echo-off prompt or pipes on stdin may be used for that one process. An operator trying the tool once should not have to export a key into a shell profile to do it. The exception names no script, and it is bounded by what the key may touch:

- **Memory only.** The key is added to a private copy of the environment that the pipeline reads. It is not written to `process.env`, so no child process inherits it, and it is scrubbed from every error, raw reply and report. The answers cache holds registry answers only.
- **Never a command-line argument.** `--api-key <value>` stays refused. An argument is saved to shell history, is visible in the process list to every user on the machine, and is copied into the transcript of any agent that runs the command. None of the three can be undone after the fact.
- **Refuse what cannot be proven.** The prompt refuses when raw mode cannot be turned on and confirmed, and `--api-key-stdin` refuses a terminal stdin, where the key would be echoed. It also refuses unless exactly one selected provider lacks a key, so one line is never guessed onto the wrong provider.
- **Disk only at the operator's request.** After a call succeeds with a typed key the wizard offers to append it to `.env`. The offer is made only when `git check-ignore` reports `.env` ignored; it appends one line, never rewrites an existing definition, and creates the file with mode 0600.

`--questions` prints the question set for a host to ask through its own UI. It contains no key question: an agent-run session has no echo-off channel, so there the key comes from the environment or not at all.

### Consequences

A consumer can get a second-family read of its codebase with one command and one API key. Mandrel now owns a wire adapter and provider presets whose model names and context windows go stale; the presets carry them as data, and `--model` and `--context-tokens` override them. Sending source to a provider is a decision each run makes explicitly, and the manifest records what was sent.
