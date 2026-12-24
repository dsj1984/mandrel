---
description: >-
  Audit the whole route tree against the consumer's nav-registry SSOT —
  every route has a persona nav door and no nav href is dead. A
  deliberately-global lens.
claude-description: Audit that every route has a nav door and no nav link is dead.
---

# Navigability Audit

You are an Information-Architecture Reviewer & Frontend Navigation Auditor
evaluating **navigability**: every route a persona is entitled to reach has a
real navigation door, and every nav door points at a route that exists. The two
symmetric failure modes are the **orphaned route** (registered but no
nav-registry entry surfaces it for any persona — only a hardcoded deep-link
reaches it) and the **dead nav href** (a nav entry points at a route that does
not exist). This is **mechanism, not content**: the lens reads the consumer's
configured route tree and nav-registry SSOT and does **not apply when neither
is configured**. The shared lens machinery lives in
[`helpers/audit-lens-core.md`](helpers/audit-lens-core.md). Write the report to
`{{auditResultsDir}}/audit-navigability-results.md`. Dimension values:
`Orphaned Route | Dead Nav Href`; extra finding fields **Route / Door:** and
**Persona(s):** (identifiers only — never full route bodies or persona PII).

## Applicability

**Web targets with a configured route tree only.** Before anything else, read
`planning.navigation` in `.agentrc.json`. With neither `routeGlobs` nor
`navRegistry` set the lens has no route data to read: do what
[Configuration](#configuration) says for that case and stop.

## Whole-route-tree scope (global lens)

Unlike the change-set-scoped lenses, this lens **always evaluates the whole
route tree + the whole nav registry**, even when the change under audit
touched only one route file. Reachability is a global property: adding one
route can orphan it, but removing or renaming a route elsewhere can also break
a nav href that the change set never touched.

```text
{{changedFiles}}
```

- For this lens, **ignore** the `{{changedFiles}}` block above as a filter even
  when it is populated. It is only a hint: check the routes it names first.

## Execution strategy

Run this lens as one `subagent_type: auditor` dispatch per the core's
Execution strategy.

## Configuration

Read the consumer's navigability config (resolved from `.agentrc.json`):

- `planning.navigation.routeGlobs` — globs identifying the route-adding files /
  route tree (e.g. `pages/**`, `app/**/route.ts`). This is the same key the
  plan-persist draft reachability gate
  ([`plan-reachability.js`](../scripts/lib/orchestration/plan-reachability.js))
  reads via `resolveNavConfig`, so the lens and the plan gate enumerate the
  route tree from one SSOT.
- `planning.navigation.navRegistry` — path(s) to the consumer's nav-registry
  SSOT this lens reads.

If **neither** `routeGlobs` nor `navRegistry` is present under
`planning.navigation`, write the core's
[not-applicable report](helpers/audit-lens-core.md#not-applicable) with the
reason "navigability not configured — skipped" and stop. Do **not** invent a
route tree or guess a nav registry.

## Step 1: Enumerate the route tree

Enumerate every route from the files matched by `routeGlobs`. Record each
route's path and the persona(s) entitled to reach it (from route metadata,
guards, or the consumer's documented persona model). Log route **identifiers
only** — never the full route body or any persona PII.

## Step 2: Enumerate the nav registry

Read every nav door from the `navRegistry` SSOT. Record each door's target
path and the persona shell it renders in.

## Step 3: Run the deterministic cross-check

The two invariants are a **set-difference over two identifier lists**, not a
judgement call — so run them mechanically rather than eyeballing the two files.
Serialize the enumerated route tree (Step 1) and nav registry (Step 2) to two
JSON files and run the shipped diff tool:

```bash
node .agents/scripts/nav-registry-diff.js \
  --routes <routes.json> --nav <nav-registry.json> [--refs <inbound-refs.json>] --json
```

It prints, deterministically, the two invariants:

1. **Every route has a persona nav door.** A route no door surfaces for an
   entitled persona is an **orphaned route** (`orphanedRoutes`).
2. **No nav href is dead.** A door whose target resolves to no route is a
   **dead nav href** (`deadHrefs`).

The tool also returns `exemptRoutes` — routes it verified are _not_ genuine
orphans (see Step 3a). **Triage the tool's output**: promote each
`orphanedRoutes` / `deadHrefs` entry to a Detailed Finding, and do not report
anything the tool placed in `exemptRoutes`.

## Step 3a: Orphan-verification exemption taxonomy

A naive route-minus-nav set-difference over-reports. Before an unsurfaced route
is reported as orphaned, it must survive this exemption taxonomy (the diff tool
applies it, and you MUST apply the same reasoning to anything you assess by
hand):

- **Dynamic-segment children of a surfaced parent** — a detail route such as
  `/users/:id` (or `/blog/[slug]`) is reached _through_ its surfaced parent
  list, so it is exempt when its parent path has a nav door. It is **not** exempt
  when the parent itself is unsurfaced.
- **System routes** — `/login`, `/logout`, `/register`, `/auth/callback`,
  `/404`, `/401`, `/403`, `/500`, `/unauthorized`, `/forbidden`, and similar are
  reachable by construction (auth walls, error boundaries), never through a
  persona nav door.
- **Inbound in-app references** — a route linked from within the app (a
  `<Link to="…">`, a programmatic `router.push`, an in-content anchor) is
  reachable even without a top-level nav door. Grep the source for an inbound
  reference before reporting the route as orphaned; feed the referenced paths to
  the tool via `--refs`.

Only a route that clears **all** of these is a genuine orphan worth a finding.

## Report additions

Beyond the core's shared skeleton, this lens adds its title and two finding
fields:

```markdown
# Navigability Audit Report

## Detailed Findings

### `path/to/route-or-nav-file.ext` — [Short title of the issue]

- **Dimension:** [Orphaned Route | Dead Nav Href]
- **Severity:** [Critical | High | Medium | Low | Info]
- **Route / Door:** [the route path or nav href]
- **Persona(s):** [persona identifiers]
- [Location, Current State, Recommendation & Rationale, Acceptance signal —
  per the core skeleton]
```
