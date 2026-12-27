---
name: playwright
description:
  Browser tests with Playwright. Use when writing or reviewing browser-driven
  tests, or when a change touches rendered UI — locate by `data-testid`, with a
  role, label or text locator only when the accessible name or visible text is
  what the test checks, or when no test id exists and the change does not own
  the component; never CSS or XPath. Also carries the `data-testid` contract a
  UI change states in its acceptance criteria, and how to attach a suite to a
  running dev server.
vendor: playwright
---

# Skill: Playwright

## Policy Capsule

- Locate by `data-testid`; the exceptions are in [Choosing a locator](#choosing-a-locator). Never use CSS or XPath.
- A change that touches UI states its side of [the testid contract](#the-testid-contract) in its acceptance criteria.
- Never rename a testid without editing the spec that queries it.
- Never let Playwright own the lifetime of a dev server it did not start: boot the server out-of-band, point the suite at the running origin, and set `reuseExistingServer` so `webServer` only probes readiness.
- Never use `waitForTimeout` or a fixed sleep to paper over a flake; fix its cause.
- Review a `toHaveScreenshot()` diff as a change; never refresh snapshots to reach green.

## Choosing a locator

A project's own documented convention wins. Otherwise:

- **Locate by `data-testid`** (`getByTestId`).
- **Use a role, label or text locator** (`getByRole`, `getByLabel`,
  `getByText`) when the accessible name or visible text is itself what the test
  checks, or when no test id exists and the change does not own the component.
- **Never CSS or XPath.**

## The testid contract

A `data-testid` is a selector two artifacts share: the component that renders
it and the spec that queries it. Renaming one without the other still compiles
and fails later, in CI, as a missing element.

So a change touching UI (`*.tsx`, `*.astro`, `*.svelte`, `*.vue`, a components
folder) states which side of that contract it is on, in its own acceptance
criteria, as one of:

- **`data-testid invariance: <the testids that MUST be preserved>`** — the
  change reshapes markup and renames nothing, and the list says what the
  reshape may not touch.
- **`data-testid changes: <old> -> <new>, with the matching
  tests/e2e/*.spec.ts selector updated`** — the rename is deliberate, and the
  spec file that queries it is edited in the same change (or in one ordered
  ahead of it, when the work is split).

When a change deliberately renames nothing, say so in its negative-scope prose
too, so the next author does not read the preserved set as an omission.

## Running a `webServer`-backed suite outside CI

Playwright's `webServer` block **watches the process it spawned**. A manager
that daemonizes the dev server, as agent sandboxes and IDE harnesses commonly do
(`Dev server already running at … (pid N)`), exits that process with `0` while
the server keeps serving. Playwright reads the exit as a crash and aborts before
any test runs:

```text
Process from config.webServer exited early
```

That line is a **lifetime-ownership mismatch, not a flake**: retrying, cleaning
the tree or raising a timeout never changes it.

### Attach, don't boot

The manager owns the process; Playwright owns only the probe:

1. **Boot the server out-of-band** through whatever manages it, and confirm it
   is serving.
2. **Point the suite at the already-running origin**: set the config's
   `baseURL` (or the `webServer.url` the block probes) to it, through the
   project's own environment seam rather than an edit to committed config.
3. **Set `reuseExistingServer: true`** so Playwright probes the URL, finds it
   live, and never spawns or supervises a process of its own.

### When no attachable origin exists

The server may be unreachable from the sandbox, or the suite may need a build
step the sandbox cannot run. Do not spend a timebox rediscovering that. Record
the observed signature and which of the three steps failed, then escalate on the
first encounter: that evidence is what the `unreproducible-tier` verdict in
[`ci-remediation.md`](../../../../rules/ci-remediation.md) requires.
