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

### Partitioned modes and the fleet

`quick` reads signatures in one call. `standard` and `fleet` read full source, which does not fit one context window, so the script partitions the tracked files and sends one reviewer call per partition; `fleet` does so for two or more providers. The script orchestrates plain API calls itself and uses no host subagent, so a run behaves the same under Claude Code, Codex, CI and a bare shell.

- **A stated budget.** Neither mode sends without `--budget-tokens`. A call that would cross it is not scheduled, calls in flight reserve their estimate, and the run writes a partial report and exits 3. A fan-out whose cost the operator never saw is the failure this prevents.
- **A reply cache.** Each reply is stored under the run's directory, keyed by a hash of provider, model, wire and the logical request, and `--resume` reuses it at no budget cost. It holds request bodies and replies and never a key or an authorization header.
- **Cross-provider challenge.** In `fleet` a finding is argued against by a provider that did not raise it; one that every provider raised independently is not challenged. A model challenging its own finding shares the blind spot that produced it.
- **Synthesis may only reorder and fold.** The synthesis reply can rank findings and fold a duplicate into another of the same severity. A reply that introduces a finding, text or a severity is discarded and the script's own order stands.
- **Grounding copies named fields only.** A kept finding is built from the six fields the findings schema requires of the model, plus the script's own id, grounded evidence, verification state and raiser. Anything else a reply carries is left behind, so a reply cannot mark its own finding as having survived a challenge. The schema itself stays open: rejecting a whole paid reply over one harmless extra field costs more than ignoring the field.

Rejected: dispatching host subagents per partition, which would give each host a different review; and provider batch APIs, which are cheaper but asynchronous and specific to each provider.

### Consequences

A consumer can get a second-family read of its codebase with one command and one API key. Mandrel now owns a wire adapter and provider presets whose model names and context windows go stale; the presets carry them as data, and `--model` and `--context-tokens` override them. Sending source to a provider is a decision each run makes explicitly, and the manifest records what was sent.
