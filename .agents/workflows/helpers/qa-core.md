---
description: >-
  Helper — not a slash command. The shared core the three QA workflows
  (/qa-run, /qa-explore, /qa-assist) consume: starting a session, recording a
  finding, triaging the ledger into a plan seed, and the HITL write gate. Each
  workflow states only its mode-specific phases and points here for the rest.
caller: qa-run.md, qa-explore.md, qa-assist.md
---

# helpers/qa-core — shared QA harness core

> **Not a slash command.** Consumed by reference from [`/qa-run`](../qa-run.md),
> [`/qa-explore`](../qa-explore.md), and [`/qa-assist`](../qa-assist.md).

One command, `node .agents/scripts/qa-ledger.js`, owns every deterministic
step: contract, session, environment, scenario selection, redaction, ids,
validation, dedup and the plan seed. It has three verbs, prints JSON on stdout,
and never files, plans or labels anything on GitHub. Run it with `--help` for
its flags. You own the judgment: what to look at, what a finding means, and
what to ask the operator.

## Start the session

Run this once, up front, before any QA work, with the mode of your workflow
(`run`, `explore` or `assist`):

```bash
node .agents/scripts/qa-ledger.js start --mode explore --env local
```

It writes nothing. The envelope carries:

- **`sessionId`**, **`ledgerPath`** (always under `temp/qa/`, one item per
  line, never committed) and **`resumed`**. Pass `--session-id <id>` to resume a
  session, and pass the printed id to every later call.
- **`backlog`** — the items still open from earlier runs. Tell the operator
  what is on it.
- **`environment`** — `name`, `baseUrl`, `signInSeam`, `allowWrites` and
  `database`. `isDefault: true` means nobody chose it: when **`environments`**
  lists more than one, show them as `name → baseUrl` and ask before going on.
- **`personas`**, **`fixturesManifest`** and **`designTokens`**, `null` or
  empty when the project declares none.
- For a sweep, **`scenarios`**, or **`selectable`** when no selector was given.

**A failure is loud, and it ends the run.** Relay the message verbatim and stop.
There is no auto-detection: never invent an environment, a feature folder or a
sign-in seam. Exploring and assisting need only `qa.environments`. A sweep also
needs `personas`, `fixturesManifest` and feature folders: `qa.featureRoot` when
set, otherwise the `featureRoots` of every app under `qa.gherkinLint.scopes`.

Title the session `node .agents/scripts/session-title.js --event qa --summary "<surface>"` when it starts and `--event qa-done` with the same summary at the `/mandrel-plan` hand-off ([runbook](../../docs/runbooks/session-titles.md#applying-a-title): load the deferred rename tool before renaming).

## Record a finding

`add` takes one item, or a JSON array of them, on stdin. Pipe it straight in:
a file would put unredacted evidence on disk.

```bash
node .agents/scripts/qa-ledger.js add --session-id <sessionId> <<'JSON'
{
  "title": "Save stays disabled on a valid invoice",
  "class": "product-bug",
  "severity": "high",
  "evidence": "Every field is valid and Save is still disabled",
  "coverage": "/invoices/new",
  "missingTest": "A unit test that a valid form enables Save",
  "locus": "src/invoices/form.js:42",
  "environment": "local",
  "method": "drive",
  "notes": "Repro: open New invoice, fill every field, look at Save."
}
JSON
```

It redacts every text field, assigns the `id`, validates against
[`qa-ledger.schema.json`](../../schemas/qa-ledger.schema.json) and appends. One
bad item rejects the whole call, names the field and writes nothing: fix it and
send it all again. Redaction before disk is mandatory
([`security-baseline.md`](../../rules/security-baseline.md) § Data Leakage &
Logging), so never write to the ledger by hand, and never repeat a secret in
chat.

- **`title`** — names the problem. With the surface, the root-cause file and the
  class it is the item's identity, so the same finding matches again after a
  regrade. Leave severity and counts out of it.
- **`class`** — `product-bug`, `environment-setup`, `tooling-dx`, `test-gap` or
  `enhancement`.
- **`severity`** — `critical`, `high`, `medium`, `low` or `info`, tentative
  until triage.
- **`evidence`** — one line on what was seen. **`coverage`** — the surface, or
  `unknown`.
- **`missingTest`** — see [Coverage tiers](#coverage-tiers-and-the-missing-test),
  or `null`.
- Optional: **`locus`** (the root cause as `file:line`, only when pinned),
  **`environment`**, **`method`** (`drive` or `static`), **`notes`** (repro,
  analysis, options), **`relates`** (ids of related items).

A recorded item is not edited. To correct one, or to split or merge items, `add`
the corrected item and dismiss the old one with `triage --decide`.

**A captured console log** goes in whole, as a JSON array of
`{ "level", "text" }`. Each error the contract's `consoleAllowlist` does not
match becomes one item, `product-bug` and `medium` unless `--class` or
`--severity` says otherwise; other levels are ignored.

```bash
node .agents/scripts/qa-ledger.js add --session-id <sessionId> --console --surface /invoices --environment local <<'JSON'
[{ "level": "error", "text": "TypeError: total is undefined" }]
JSON
```

The allowlist is a noise filter, not a security control: never widen it to
silence a genuine error.

## Coverage tiers and the missing test

For the surface an item points at, gather the tests that exercise it and
classify each by path per
[`testing-standards.md` § The Three Tiers](../../rules/testing-standards.md#the-three-tiers)
— a `.feature` file is **acceptance**, a path containing `/contract/` or
`.contract.test.` is **contract**, and a path containing `.test.` or
`__tests__/` is **unit**; a skipped test leaves its tier uncovered. Then take
the lowest tier with no live test (unit → contract → acceptance) and write one
concrete sentence describing the test that would close it — the item's
`missingTest` (`null` when every tier is covered).

## Triage the ledger

1. **List** the backlog with what GitHub already knows about each item:

   ```bash
   node .agents/scripts/qa-ledger.js triage --session-id <sessionId>
   ```

   `github.decision` is `new`, `update-existing`, `duplicate` or
   `regression-of-closed`, with the matched `issue`. `github.checked: false`
   means the lookup failed and says why: tell the operator the item is
   **unchecked**. It is not new, and it can still be decided.
2. **Decide** each item with the operator: `file`, `defer` or `dismiss`. An item
   an open Story already tracks is linked (step 4), not filed. Then record it:

   ```bash
   node .agents/scripts/qa-ledger.js triage --session-id <sessionId> --decide L1=file,L2=defer,L3=dismiss
   ```

   `seedPath` is one redacted plan seed for the items to file, each with its own
   dedup footer. Leave the footers alone: they are how the next session
   recognises the Story.
3. **Plan.** Once the operator confirms, run the printed `nextCommand`
   (`/mandrel-plan --seed-file <seedPath>`). Never open a raw issue instead.
4. **Link** each filed item to the Story it became:

   ```bash
   node .agents/scripts/qa-ledger.js triage --session-id <sessionId> --link L1=4712
   ```

A deferred item stays in the backlog, and so does a filed one until it is
linked. A dismissed item does not come back.

## The HITL write gate

Never edit source, config or tests in a QA session, in any mode. Capture is
read-only in `/qa-explore` and `/qa-assist`: never change product data.
`/qa-run` may perform a scenario's own mutating `When` step, only where the
environment sets `allowWrites: true` or the operator approved that scenario
in-session. Every other state change lands in
triage, confirmed. A recorded decision, a `/mandrel-plan` run and a label change
are each a **write**: present what will happen, ask, and wait. Never file, promote or label
on your own. The plan→deliver hard stop is preserved: `/mandrel-plan` pauses at
its own gates and never delivers by itself.
