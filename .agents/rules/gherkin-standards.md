# Gherkin Authoring Standards

This rule applies when authoring or reviewing a `.feature` file. Scenarios
stay business-readable, reusable across projects, and free of implementation
leakage. The companion stack skill is
[`stack/qa/gherkin-authoring`](../skills/stack/qa/gherkin-authoring/SKILL.md);
test-layer responsibilities live in
[`testing-standards.md`](./testing-standards.md).

**Checked, not restated.** When `qa.gherkinLint` is configured,
`node .agents/scripts/check-gherkin-corpus.js` reports each rule below marked
_(checked: `<kind>`)_ as a warning, and as an error under `--strict`. An
exemption tag (default `@skip`) silences a scenario.

## Tag Taxonomy

Tags select, filter, and route scenarios. The framework reads these; any other
tag is the project's own and is never flagged.

- `@smoke` — minimal critical-path scenarios that MUST pass on every PR.
- `@risk-high` — flows flagged `risk::high` on their originating ticket.
- `@platform-web` / `@platform-mobile` — client-only scenarios; mutually
  exclusive, and a scenario for both platforms carries neither.
- `@domain-<slug>` — domain scope, slug project-defined. At most one per
  scenario, counting inherited Feature and Rule tags _(checked: `domain-tags`)_.
- `@flaky` — operational quarantine, run in a non-blocking job until
  stabilized; a debt marker, not a permanent label.
- `@skip` — scaffold gating for planned, not-yet-implemented behavior; the
  implementing Story removes it.

Tag at the `Feature:` level when every scenario shares the tag, and do not
duplicate it onto scenarios. The retired `@epic-<id>-ac-N` tag is inert:
delete it where you find it.

## Forbidden Patterns

`.feature` files describe business intent; step definitions and contract
tests own the implementation. Step text MUST NOT carry:

- DOM selectors or `data-testid` values _(checked: `step-selector`)_;
- SQL statements _(checked: `step-sql`)_ or ORM calls;
- route paths _(checked: `step-url-path`)_ or raw URLs — name the business
  resource ("the user's profile");
- HTTP status codes phrased as a status _(checked: `step-status-code`)_;
- JSON payloads, framework or tooling names, or explicit waits — use
  business-level readiness ("until the invoice is issued").

Each scenario has exactly one `When` _(checked: `when-steps`)_; two actions are
two scenarios.

## Scenario Outline Conventions

Use `Scenario Outline` only when the same behavior is exercised across a
bounded matrix (roles, permissions, plan tiers, locales). For divergent
behavior, write separate `Scenario` blocks.

- Placeholders use `<angle-bracket-names>` that match `Examples` column
  headers exactly.
- Each `Examples` block MUST include a header row whose names are kebab-case
  and self-describing (`<user-role>`, not `<x>`).
- For role/permission matrices, dedicate one column to the role and one
  column per observable outcome. Do not encode multiple outcomes in a single
  free-text column.
- Split `Examples` tables by tag when rows need different tags (e.g.
  `@risk-high` for admin rows). Each `Examples` block may carry its own
  tags.
- An `Examples` table holds at most 12 rows _(checked: `examples-rows`)_; a
  larger matrix is several scenarios.

Example skeleton:

```gherkin
@domain-billing
Scenario Outline: <user-role> access to invoice exports
  Given a signed-in <user-role>
  When they request an invoice export
  Then the export is <export-outcome>

  Examples:
    | user-role      | export-outcome   |
    | account-owner  | delivered        |
    | billing-admin  | delivered        |
    | viewer         | denied           |
```

## Selector & `data-testid` Discipline

Steps reference **business intent**; selectors are a step-definition
implementation detail.

- Scenario text names the user-visible concept: "the submit button", "the
  invoices table", "the error banner".
- Step definitions resolve concepts to selectors. Prefer `data-testid`
  attributes (e.g. `data-testid="submit-invoice"`); fall back to role-based
  queries (`getByRole`) only when `data-testid` is unavailable.
- To distinguish two similar elements, encode the distinction in business
  language ("the primary submit button") and let the step definition map it
  to the `data-testid` (see § Forbidden Patterns).
- When a new UI element needs a stable hook, add the `data-testid` in the
  component and reference the business concept in the scenario in the same
  PR.

## Step Reuse — Grep Before You Write

This is the **one prose home** for the step-reuse rule; the authoring skills
and the runtime wiring skill link here rather than restating it.

New steps fragment the vocabulary and multiply maintenance, so the search
comes before the writing. The mandatory sequence, before any scenario text is
authored:

1. **Search the step-definition library for the verb stem**
   (`rg -n "issues? an invoice" tests/steps`) and list every step signature you
   intend to reuse — one `Given/When/Then "…"` per line. Report that list in
   your output; an authoring pass that cannot produce it stops and reports
   rather than proceeding.
2. **Reuse an existing step verbatim** — adjust the scenario to fit the step,
   not the step to fit the scenario.
3. **Extend a near-match** when no verbatim match exists: add a parameter or
   widen the regex, updating every call site in the same PR.
4. **Add a new definition only when no reasonable match exists**, in the
   correct domain directory. Never copy-paste a step implementation to support
   a paraphrased scenario. A prose-only authoring pass (one whose scope
   excludes step-definition code) records the missing step as a named gap
   instead of writing it.

When a step is superseded, mark it deprecated and migrate every call site in
the same PR; do not leave two near-identical steps live.

The same check enforces the outcome as errors: every `.feature` must compile,
and every active step must bind within its own scope.
