---
description: >-
  Helper — not a slash command. Drive one Gherkin scenario through a real
  browser (navigate, act, assert) under a defined input/output contract, and
  return a single structured per-scenario result. Invoked per scenario by the
  `/qa-run` sweep (Step 3); may also be dispatched in a deferred batched
  sub-agent mode (spec-only).
caller: qa-run.md
---

# helpers/qa-run-scenario — single-scenario driver

> **Not a slash command.** This file lives in `helpers/` and is not projected
> into the mandrel plugin command tree. It is invoked per scenario by the
> [`/qa-run`](../qa-run.md) sweep, which owns environment resolution, scope
> selection, sign-in, and the sweep-level report. This helper owns exactly one
> scenario: drive it, analyze it, and hand back one structured result.

## Overview

`qa-run-scenario` is the **single-scenario worker** for the QA sweep. The
orchestrator ([`/qa-run`](../qa-run.md)) resolves the environment and scope,
signs in each persona once, then calls this helper once per scenario in
selection order. The helper never resolves the contract, never signs in from
cold, and never files tickets — it receives an already-authenticated session
and a single scenario ref, drives it, and returns one per-scenario result the
orchestrator folds into its report.

Factoring the per-scenario procedure here keeps the driving rules
(navigation-first, semantic `Then`, mandatory evidence redaction) in **one
prose home** and lets the orchestrator stay focused on invocation ergonomics,
write-safety, and reporting.

## Input contract

The caller MUST pass a fully-resolved input envelope. The helper does not
re-resolve any of it:

| Field                   | Shape                                                                 | Use                                                                                          |
| ----------------------- | --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `environment`           | `{ name, baseUrl, allowWrites }`                                       | The resolved target (from `start`). `baseUrl` is the navigation root; `allowWrites` gates any mutating `When` step. |
| `writesApproved`        | boolean, `false` when absent                                           | `true` when the operator approved **this** scenario's writes on this read-only environment, in this session ([write approval](../qa-run.md#step-1--resolve-the-environment-then-the-scope)). The helper never sets or infers it. |
| `persona`               | persona name **plus** a confirmed authenticated-session precondition   | The caller MUST have signed this persona in and confirmed the authenticated state (Step 2 of the sweep) **before** calling the helper. This helper does not sign in from cold; it re-verifies the session on entry and drives as that persona. |
| `scenario`              | scenario ref — the `.feature` file path and `(file, line)` locator     | The single scenario to drive. Its `Given/When/Then` steps are the source of truth. |
| `sessionId`             | the id `start` printed                                                 | Names the ledger the findings are recorded on.                                               |
| `designTokens`          | pointer to the token/style source, or `null`                          | When set, spot-check the surface against the tokens; gross violations become findings.       |

**Authenticated-session precondition.** The `persona` input is not a request to
sign in — it is an assertion that the caller has already signed this persona in
and confirmed the authenticated state. On entry the helper re-verifies the
session with a `take_snapshot` (the user menu / persona badge is present)
before driving the scenario; if the session is not authenticated, the helper
returns a `blocked` result rather than attempting a cold sign-in.

## Output contract

The helper returns **one structured per-scenario result**:

```json
{
  "scenario": "<repo-relative file path>:<line>",
  "intent": "<one plain-English line of business intent>",
  "verdict": "pass" | "fail" | "blocked",
  "surface": "<the surface the scenario ended on>",
  "findings": [ /* zero or more ledger items, as `add` printed them */ ]
}
```

- **`intent`** — one plain-English line derived from the `Scenario:` name and
  its `Given/When/Then` (what the user is trying to do and the outcome that
  proves it). Stated for **every** scenario, pass or fail.
- **`verdict`** — `pass` when every `Then` asserted true; `fail` when a `Then`
  did not hold (record the user-visible symptom); `blocked` when the scenario
  could not be driven to a verdict (session not authenticated, a required
  affordance missing, a mutating step excluded by the write guard).
- **`surface`** — the surface the scenario ended on (for failure triage).
- **`findings`** — zero or more ledger items (shape:
  [`qa-core.md` § Record a finding](qa-core.md#record-a-finding)), each already
  redacted and on the session ledger, as the `added` list of `add` returned
  them.

The caller aggregates these results into its sweep report (per-scenario
`intent + verdict` lines, totals, failure triage). The helper never files
tickets and never renders the sweep-level report.

## Driving rules (non-negotiable)

These are the load-bearing invariants of a real-browser QA sweep. They are
**not** relaxable per scenario.

### Navigation-first — never URL-jump

Start the scenario at a **root** (the app's home/dashboard after sign-in,
anchored on `environment.baseUrl`) and reach the surface under test **only by
navigating UI affordances** — click nav links, menu items, buttons, and follow
the same paths a real user would. **Never** `navigate_page` directly to a deep
link to set up a `Given`. URL-jumping bypasses the app's real authorization and
routing flows, which both masks access-control gaps and produces findings that
do not reflect a user-reachable state. Driving via affordances keeps the agent
inside the app's genuine flows and surfaces broken navigation, guard
redirects, and dead links as findings rather than hiding them.

Map the Gherkin steps to browser actions:

- **`Given`** — establish state by navigating from the root via affordances
  (navigate to the starting surface, seed via UI where the manifest does not
  pre-seed).
- **`When`** — perform the user action: `click`, `fill_form`,
  `evaluate_script` (only for app-provided hooks, never to fabricate the
  outcome), then `wait_for` the resulting transition. **Write guard:** when
  `environment.allowWrites` is `false` and `writesApproved` is not `true`, a
  `When` step that mutates persisted state MUST NOT be executed. The
  orchestrator excludes those scenarios from the selection, so one that reaches
  this helper is returned `blocked`. An approval covers the scenario's own
  steps and nothing else.
- **`Then`** — assert the outcome semantically (below).

### Semantic Then assertion against the accessibility snapshot

Assert every `Then` **semantically** against the accessibility snapshot from
`take_snapshot` — match on roles, accessible names, labels, and visible text
that express the user-visible outcome ("a banner with text _Invoice sent_ is
visible", "a row for _ACME Corp_ appears in the invoices table"). **Do not**
assert against brittle DOM/CSS/XPath selectors, and **do not** assert on HTTP
status codes, response bodies, or DB rows — those are contract-tier concerns
that belong in contract tests, not in a user-journey sweep (see
[`.agents/rules/testing-standards.md`](../../rules/testing-standards.md)
§ Assertion Placement). A `Then` that can only be expressed as a wire-shape or
DB check is a signal the scenario is mis-tiered, not a reason to break the
semantic rule.

Before driving the scenario, state its **business intent** in one plain-English
line (the `intent` output field). Keep it to one line sourced from the
`Scenario:` name and steps — the `.feature` file is the source of truth; do not
paraphrase every step or leak implementation detail.

### Record findings, redacted

Per surface visited, capture console (`list_console_messages`) and network
(`list_network_requests`), and record what went wrong before moving on. Pipe the
whole console log in; the command drops non-errors and allowlisted noise:

```bash
node .agents/scripts/qa-ledger.js add --session-id <sessionId> --console --surface /invoices --environment staging <<'JSON'
[{ "level": "error", "text": "TypeError: total is undefined" }]
JSON
```

Send each message once: a browser's log keeps earlier surfaces' messages, and an
error already recorded in this sweep does not need a second item.

Record each failed or error-status request, each gross design-token violation
and each `Then` that did not hold as an item of its own, per
[`qa-core.md` § Record a finding](qa-core.md#record-a-finding). `add` redacts
tokens, session cookies and PII before anything reaches disk
([`security-baseline.md`](../../rules/security-baseline.md)), so raw console or
network output never goes into a file, a finding or chat.

## Sequential-only driving (a live browser is a shared resource)

Scenarios are driven **one at a time, never concurrently**. A live browser
surface is a single shared resource; parallel drivers would race on navigation
and cross-contaminate evidence, so parallel driving is ruled out. Today the
`/qa-run` sweep calls this helper **inline**, one scenario per turn. A future,
**not-yet-enabled** batched sub-agent dispatch mode — which would still run
sub-agents sequentially, one per persona group, re-verifying auth on entry and
honoring the same input/output contract — is specified in
[`qa-run-scenario-reference.md`](qa-run-scenario-reference.md). Do not implement
that mode as live behavior from the spec alone.

## Constraints

- **Always** re-verify the authenticated session on entry; never sign in from
  cold in this helper.
- **Always** navigate from the root via UI affordances. **Never** URL-jump to a
  deep link to set up a scenario.
- **Always** assert `Then` outcomes semantically against the accessibility
  snapshot. **Never** assert via DOM/CSS/XPath selectors, HTTP status codes,
  response bodies, or DB rows inside a scenario.
- **Always** record evidence through `qa-ledger.js add`, which redacts it, and
  return the item it prints, never the raw capture.
- **Never** execute a mutating `When` step under `environment.allowWrites:
  false` without `writesApproved: true` — return `blocked` instead.
- **Never** file tickets or render the sweep report — return one structured
  per-scenario result and let the orchestrator aggregate.
