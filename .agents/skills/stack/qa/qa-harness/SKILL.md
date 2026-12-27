---
name: qa-harness
description:
  Conventions for agent-driven QA in a real browser, shared by `/qa-run` (the
  known-scenario sweep) and `/qa-explore` (agent-led exploration). Use when
  instrumenting a live surface — covers the read-only capture invariant,
  sign-in through the environment's seam, the design-token check, and when
  static driving is allowed and how it is recorded.
---

# Skill: qa-harness

## Policy Capsule

- Hold [the read-only capture invariant](#the-read-only-capture-invariant): never edit source, and never change product data, except a `/qa-run` scenario's own `When` step where the environment sets `allowWrites: true` or the operator approved that scenario in-session. The only file you write is the `temp/qa/<sessionId>` ledger, through `qa-ledger.js add`.
- Sign in only through the resolved `signInSeam`. **Never** type real credentials and never fabricate a session.
- Drive by the rules in [`qa-run-scenario.md`](../../../../workflows/helpers/qa-run-scenario.md): navigation-first, semantic `Then`, sequential only, console and network captured per surface.
- Broken navigation (a missing affordance, a nav 404, a guard redirect loop) is a **finding, not a workaround**.
- Spot-check each surface against `designTokens` when `start` prints one, and record gross violations as findings.
- Choose **static driving** only at Plan time, only where no seam resolves, and record it as partial coverage; it is never a silent fallback.
- Start, record and triage per [`qa-core.md`](../../../../workflows/helpers/qa-core.md); never file a ticket or advance a phase without the operator's confirmation.

The run order is each workflow's own: [`qa-run.md`](../../../../workflows/qa-run.md)
and [`qa-explore.md`](../../../../workflows/qa-explore.md). This skill holds
only what those files and the two helpers above do not.

## The read-only capture invariant

Inviolable per [`security-baseline.md`](../../../../rules/security-baseline.md),
in every QA mode.

- **No source edits.** Do not change application code, config or tests while
  driving. Driving observes; it never repairs.
- **No product mutations of your own.** Do not create, update or delete product
  data, submit a destructive form, or take an irreversible action "to see what
  happens". When a surface's only path forward is a mutating action, record
  that boundary as the finding and stop.
- **One exception, in `/qa-run` only.** A resolved scenario's own mutating
  `When` step is what the sweep tests, so perform it where the environment sets
  `allowWrites: true`, or where the operator approved that scenario in-session
  ([the guardrail](../../../../workflows/qa-run.md#step-1--resolve-the-environment-then-the-scope)).
  `/qa-explore` and `/qa-assist` have no exception, whatever `allowWrites` says,
  and no approval gives them one.
- **The only file you write is the ledger.** `add` redacts before anything
  reaches disk; never write captured output to a file yourself.

## Sign-in seams

`signInSeam` is one of two shapes (`qa.environments.<name>.signInSeam`):

- **`{ urlTemplate }`, dev impersonation.** Substitute the persona **name** into
  the `{persona}` placeholder and navigate there. The name is the only input; no
  per-persona auth material is read.
- **`{ skill }`, a consumer sign-in skill.** A tier-relative id such as
  `stack/qa/acme-sso`, resolved to a `SKILL.md` under `.agents/skills/` or
  `.agents/local/skills/`. Read that skill and follow it. It reads the persona's
  **`credentialRef`**, an indirect handle to a stored credential, never an
  inline secret.

Typing a real username, password or token, or forging a session, is a hard
security boundary, not an inconvenience to work around. Confirm the
authenticated state with `take_snapshot` before driving. When the
chrome-devtools MCP surface is unavailable, report that and stop: there is no
headless fallback.

## Design-token check

When `designTokens` is `null`, skip this check; do not invent a token source.
Otherwise flag only **gross** violations, the kind a designer would call a
regression on sight:

- **Color:** text or a control in an off-palette color where a token is expected.
- **Spacing:** padding or margins that visibly break the scale (a one-off `13px`
  gutter on an 8px scale).
- **Typography:** a family, size or weight outside the type scale.

## Static driving

Static driving walks a surface from its source, route definitions and rendered
markup instead of a running browser. Driving is the default: when the
environment has a `signInSeam`, authenticated surfaces, deployed hosts
included, are driven through it.

- **Allowed only where no seam resolves** for the target environment, chosen at
  Plan time; the alternative is to drive the unauthenticated surface and record
  the gap. A browser that fails mid-session is not a reason to switch;
  changing method on a surface needs a new Plan note.
- **Recorded on every item:** `method: static`, the environment's name, and the
  reason in `notes` ("no seam resolves on preview").
- **Partial coverage.** It cannot exercise real authorization, route guards or
  runtime console and network signal. Say so in the ledger; a static pass never
  closes what a driven pass would.
- **Interim.** When a seam lands, run the surface again, driven.
