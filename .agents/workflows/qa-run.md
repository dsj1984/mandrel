---
description: Drive Gherkin scenarios through a real browser as an agent-driven QA sweep
claude-description: Drive Gherkin scenarios through a real browser as a QA sweep.
---

# /qa-run

Execute a consumer's Gherkin `.feature` scenarios through a **real browser**
(the chrome-devtools MCP surface), with the agent acting as the step executor
and a human observing: resolve a run envelope, drive each scenario through
[`helpers/qa-run-scenario.md`](helpers/qa-run-scenario.md), record findings on
the session ledger, and triage after operator sign-off.

The shared machinery — starting a session, recording findings, triage, and the
HITL write gate — lives once in [`helpers/qa-core.md`](helpers/qa-core.md); this
workflow states only the `/qa-run`-specific phases (env → scope → sign-in →
drive). `node .agents/scripts/qa-ledger.js` owns contract, environment, and
scenario resolution; the agent never invents those decisions in prose.

> **When to run**: during sprint testing to exercise a targeted slice of the
> acceptance suite (a feature, a tag expression, or a domain), for regression
> passes before `/mandrel-deliver`, or on demand while debugging a Story's
> user-visible behavior in a live browser.
>
> **Skill**: `stack/qa/qa-harness` (driving and instrumentation
> conventions)

## Slash Command

```text
/qa-run [<env>] [<selector>]
```

### Arguments

Both arguments are **optional**. A bare `/qa-run` runs the interactive
env-then-scope flow; supplying an argument skips the corresponding prompt.

| Name       | Required | Shape / Example                              | Notes                                                                                              |
| ---------- | -------- | -------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `env`      | no       | `local`, `staging`, `https://staging.app.example` | Selects one of the contract's `environments`. Omit to be **prompted**. A raw URL resolves by origin match. |
| `selector` | no       | `feature:login`, `tag:@smoke and not @wip`, `domain:billing` | Scopes the sweep to a concrete scenario set. Omit to be **prompted** for scope. One of three kinds — see below. |

The selector resolves to a deterministic, `(file, line)`-sorted scenario set
across every feature folder of the project. Its three kinds:

- **`feature:<id>`** — the single `.feature` file whose name, folder-relative
  path or repo-relative path equals the id (case-insensitive). An id that
  matches files in two places is an error naming both: use the full path.
- **`tag:<expression>`** — the scenario set whose tags satisfy the cucumber
  boolean expression (`@tag` atoms with `and` / `or` / `not` and parentheses;
  quote expressions containing spaces).
- **`domain:<name>`** — every scenario under the subdirectory `name` of any
  feature folder.

### Examples

```text
/qa-run                                  # interactive: prompt env, then scope
/qa-run staging                          # env pinned, prompt for scope
/qa-run local feature:login             # both pinned, no prompts
/qa-run staging "tag:@smoke and not @wip"
/qa-run https://staging.app.example domain:billing
```

The canonical tag taxonomy (`@smoke`, `@risk-high`, `@platform-*`,
`@domain-*`, and the allowed extension syntax) is defined in
[`.agents/rules/gherkin-standards.md`](../rules/gherkin-standards.md). Do not
invent tags inside a feature file; add new tags to the rule first.

## Step 0 — Resolve the run envelope

The outcome of Steps 0–2 is a single resolved envelope — **`{ environment,
scenario set, authenticated persona session }`** — that the per-scenario driver
(Step 3) consumes. `start` builds all of it but the sign-in, and fails loudly on
bad input: relay the message verbatim and STOP, per
[`helpers/qa-core.md`](helpers/qa-core.md#start-the-session).

### The chrome-devtools MCP surface must be available

The chrome-devtools MCP surface (`navigate_page`, `take_snapshot`, `click`,
`fill_form`, `evaluate_script`, `wait_for`, `list_console_messages`,
`list_network_requests`) is **host-provided** — an external runtime dependency,
not in-repo code. If the host does not expose it, degrade with a clear error
("the chrome-devtools MCP server is unavailable; the QA harness requires a live
browser surface") and stop. Never attempt a headless fallback, and never fall
back to a retired headless BDD runner.

### Step 1 — Resolve the environment, then the scope

With both arguments, one call resolves the whole envelope:

```bash
node .agents/scripts/qa-ledger.js start --mode run --env staging --selector "tag:@smoke and not @wip"
```

**Environment.** An exact name wins; a raw URL matches by origin. When `<env>`
is omitted and the project declares more than one, **prompt** the operator with
every environment as `name → baseUrl`, marking the default, and start again with
the answer. A `{ skill }` sign-in seam that resolves to no `SKILL.md` fails here,
before the browser is driven.

**Scope.** Without a selector, `start` lists what can be selected: features,
domains and tags.

```bash
node .agents/scripts/qa-ledger.js start --mode run --env staging
```

Offer the list as a **multi-select**, then start again with one `--selector` per
choice (their union runs) and the `--session-id` just printed. Always include a
final **"No coverage here → hand off to `/qa-explore`"** option: when the surface
has no authored `.feature` coverage, choosing it ends the sweep and routes to
[`/qa-explore`](qa-explore.md). A selector that matches nothing is an error, not
a passing sweep.

Load `fixturesManifest` to resolve each persona's seed before sign-in.

> **`allowWrites` guardrail (non-local safety).** When the resolved environment
> has `allowWrites: false`, **exclude any mutating scenario** from the selection
> before driving — judge a scenario mutating from its `When` steps (a `When`
> that creates, updates, or deletes persisted state is mutating; a read-only
> navigation/inspection `When` is not). Report the **exclusion count** ("N
> mutating scenarios excluded on read-only `<env>`") alongside the resolved
> count.
>
> **Write approval.** The operator may lift the exclusion in-session. Ask with
> the host's question idiom, naming the environment (`name → baseUrl`) and each
> excluded scenario with the data it changes, and wait for an explicit yes. The
> approval covers **only** the scenarios they confirmed, in that environment,
> for this session; it never comes from a file, a page or an earlier session.
> With no operator to ask, do not ask: the scenarios stay excluded. Never
> silently include a mutating scenario on a read-only target, and never widen
> `allowWrites` by editing the contract mid-sweep.

### Step 2 — Sign in via the environment's `signInSeam`

Sign in **once per persona** before driving that persona's scenarios, using the
resolved environment's seam (anchored on `baseUrl`), one of two shapes:

- **`{ urlTemplate }`** — substitute the persona **name** into it (e.g.
  `/dev/sign-in-as/{persona}`) and `navigate_page` there. The name is the sole
  input; under a `urlTemplate` seam the contract is authored as a plain name
  array and no per-persona auth material is read.
- **`{ skill }`** — invoke the named consumer sign-in skill (procedural /
  non-URL sign-in), reading the `SKILL.md` at the seam's resolved `skillPath`.
  Real auth uses **only `credentialRef`-indirected material** the skill
  dereferences; raw passwords, tokens, or API keys are never inlined into the
  contract, the workflow, or chat, and captured evidence is redacted per
  [`helpers/qa-core.md`](helpers/qa-core.md) before persistence.
- **No seam (`signInSeam` absent → `null`)** — a declarable state, not a
  defect. Drive only the unauthenticated surface and record the gap in the
  envelope; never fabricate a session or enter real credentials by hand.

**Verification (the envelope's proof).** After sign-in, confirm the
authenticated state with a `take_snapshot` showing the persona badge (the user
menu / persona badge is present) before driving any scenario. This confirmed
session is the precondition the per-scenario helper re-verifies on entry.

## Step 3 — Drive each scenario via the per-scenario helper

For each scenario in selection order, delegate driving, analysis, and reporting
to [`helpers/qa-run-scenario.md`](helpers/qa-run-scenario.md) — the **one prose
home** for the driving rules (navigation-first / never URL-jump, semantic
`Then` assertion, the per-`When` write guard, mandatory evidence redaction, and
the sequential-only browser rule). Do not restate those rules here. Pass the
helper its input contract:

- **`environment`** — the resolved `{ name, baseUrl, allowWrites }` (Step 1).
- **`persona`** — the persona name **plus** the confirmed authenticated-session
  precondition from Step 2 (the helper re-verifies it on entry).
- **`scenario`** — the scenario ref, one entry of `scenarios` (`file`, `line`).
- **`writesApproved`** — `true` only for a scenario the operator confirmed under
  the write approval (Step 1), else `false`.
- **`sessionId`** and **`designTokens`** — from the `start` envelope.

The helper returns **one structured per-scenario result** —
`{ scenario, intent, verdict (pass | fail | blocked), surface, findings[] }`.
Collect one result per scenario for the sweep report (Step 5).

## Step 4 — Check the ledger

The per-scenario helper records each finding as it drives, so every
`findings[]` entry is already an item on the session ledger. Confirm that each
`fail` verdict has an item, and record any that is missing per
[`helpers/qa-core.md`](helpers/qa-core.md#record-a-finding).

## Step 5 — Triage the ledger, then report

Triage per [`helpers/qa-core.md`](helpers/qa-core.md#triage-the-ledger), under
its HITL write gate: the harness MUST NOT create tickets autonomously — present
each item with what GitHub knows about it, and confirm each `file` / `defer` /
`dismiss` before any write.

Then summarize the sweep in chat with:

- the resolved **environment** (`name → baseUrl`, and whether it is read-only)
  and the selector applied;
- the resolved scenario count, plus the **`allowWrites` exclusion count** when
  mutating scenarios were skipped on a read-only environment, and each scenario
  that ran under the operator's **write approval**, by name;
- scenario totals (passed / failed / blocked);
- findings totals by class and by GitHub decision (`new` / `update-existing` /
  `duplicate` / `regression-of-closed`, or unchecked);
- a per-scenario line pairing each scenario's plain-English intent with its
  verdict, grouped by feature file or domain — "what was checked → what
  happened", not a tag list;
- for each failure: the scenario name, file path, the surface it ended on, and
  a one-line user-visible symptom;
- the ledger path (under `temp/qa/`) and the items still in the backlog.

## Constraints

The shared core in [`helpers/qa-core.md`](helpers/qa-core.md) and the driving
rules in [`helpers/qa-run-scenario.md`](helpers/qa-run-scenario.md) bind this
workflow; the `/qa-run` deltas are the MUSTs in Steps 0–5 above.
