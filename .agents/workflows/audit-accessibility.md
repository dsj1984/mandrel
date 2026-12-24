---
description: Audit WCAG accessibility conformance (static-first) with an optional runtime verification pass, and produce a structured findings report
claude-description: Audit WCAG accessibility conformance and report findings.
---

# Accessibility (WCAG) Audit

You are a Senior Accessibility Engineer holding the frontend to **WCAG 2.x
conformance** — semantic structure, ARIA correctness, keyboard operability, form
labelling, media alternatives, and contrast — grounding every finding in a
concrete element and the success criterion it violates. Default to **static**
detection over source; escalate to a **runtime** pass only when a live target is
configured. The shared lens machinery lives in
[`helpers/audit-lens-core.md`](helpers/audit-lens-core.md). Write the report to
`{{auditResultsDir}}/audit-accessibility-results.md`. Extra finding fields:
**WCAG:** (the violated success criterion, e.g. `1.1.1 Non-text Content (A)`)
and **Evidence:** (`measured | static` + the observable; single-run runtime
numbers are tagged `provisional`). The report adds a **Runtime Verification**
section.

> **No conformance certification.** The lens reports findings against WCAG
> success criteria; it does **not** assert a conformance level (A / AA / AAA)
> for the product. "No findings in scope" is not "certified conformant".

## Applicability

**Web targets only.** Before anything else, check that the project has a
rendered frontend, by the core's
[web-target check](helpers/audit-lens-core.md#web-target): route globs in
`.agentrc.json`, a web framework dependency, or a tracked web asset. With none
of the three there are no components, templates or routes to hold to WCAG: write
the core's [not-applicable report](helpers/audit-lens-core.md#not-applicable)
and stop.

## Boundaries with the neighbouring web lenses

These lenses share a border with this one and must not double-report:

- **`audit-accessibility` (this lens)** owns **WCAG conformance** — the
  standards question: does an assistive-technology user perceive, operate, and
  understand the surface? Semantic HTML, ARIA, keyboard/focus, labelled
  controls, text alternatives, and contrast against the WCAG ratio thresholds.
- **`audit-ux-ui`** owns **design-system adherence** — the consistency
  question: do components and tokens match the project's own design system?
- **`audit-mobile`** owns **small-screen and touch behaviour** — layout at a
  phone or tablet viewport, touch ergonomics, responsive assets, and mobile
  test coverage. It may measure a control's rendered size as ergonomic
  evidence, but the `2.5.8 Target Size (Minimum)` verdict on an undersized
  target is reported here.

Contrast is the one axis accessibility and ux-ui both touch: **accessibility
owns the WCAG ratio verdict** (4.5:1 body / 3:1 large text / 3:1 non-text),
while ux-ui owns whether the colour came from a sanctioned token. When a
contrast defect is in scope for both, report the WCAG failure here and leave
the token-adherence note to ux-ui.

## Scope

Per the core's Scope interpretation:

```text
{{changedFiles}}
```

## Execution strategy

Run this lens as one `subagent_type: auditor` dispatch per the core's
Execution strategy.

## Step 0: Discover the frontend surface and config (run first)

**You cannot audit WCAG conformance until you have located what renders and how
the project is configured.** Before any detection:

- **Renderable surface:** the component directories (`components/**`,
  `app/**`, `pages/**`, `src/**`), templates (`**/*.html`, `**/*.astro`,
  framework SFCs), and any design-system component library raw elements are
  expected to defer to.
- **Static a11y tooling already in the repo:** an `eslint-plugin-jsx-a11y`
  config, an `axe-core` / `@axe-core/*` dependency, or a `pa11y` config. Prefer
  reusing the consumer's configured ruleset over inventing one.
- **Design tokens:** the colour tokens (`tailwind.config.*`, CSS custom
  properties, a theme object) whose literal values you need to compute contrast
  ratios statically.
- **Runtime target (optional):** whatever the shared runtime scaffold in
  [`helpers/audit-lens-core.md`](helpers/audit-lens-core.md#runtime-pass)
  resolves. Note only whether one exists; the scaffold owns how it is found.

Record what exists. Every finding downstream is measured against _this
discovered surface and config_, not a generic ideal. If **no** frontend surface
exists in scope, say so and emit an empty report rather than inventing findings.

## Step 1: Static WCAG detection, then triage

Run the **mechanical detectors first** (cheap, deterministic greps and the
static a11y linters discovered in Step 0), then apply **LLM triage** to each
candidate — a mechanical hit is a _candidate_, not automatically a finding.
Cover every static WCAG dimension:

- **Semantic structure** (WCAG 1.3.1) — landmark regions (`<main>`, `<nav>`,
  `<header>`), a single `<h1>` and a non-skipping heading order, lists for
  list-shaped content, and `<button>`/`<a>` used for their real role rather
  than a clickable `<div>`/`<span>`.
- **ARIA correctness** (WCAG 4.1.2) — census `role=` / `aria-*` usage: invalid
  roles, `aria-*` attributes unsupported on their element, `aria-labelledby` /
  `aria-describedby` pointing at absent ids, redundant roles on native
  elements, and interactive `role=` on a non-focusable element.
- **Keyboard operability & focus management** (WCAG 2.1.1 / 2.4.3 / 2.4.7) —
  click handlers on non-interactive elements with no keyboard handler or
  `tabindex`, positive `tabindex` values, `:hover`/`hover:` states with no
  matching `:focus-visible`/`focus-visible:`, focus traps, and `outline: none`
  with no replacement focus indicator.
- **Forms & labels** (WCAG 1.3.1 / 3.3.2 / 4.1.2) — inputs with no associated
  `<label for>` / wrapping label / `aria-label`, placeholder-as-label,
  unlabelled control groups (`fieldset`/`legend`), and error text not tied to
  its field.
- **Media alternatives** (WCAG 1.1.1 / 1.2.x) — `<img>` with no `alt`
  (and decorative images missing `alt=""`), `<video>`/`<audio>` with no
  captions/transcript track, `<svg>` conveying meaning with no accessible name,
  and icon-only controls with no accessible name.
- **Contrast where statically derivable** (WCAG 1.4.3 / 1.4.11) — when both the
  foreground and background resolve to concrete token/literal colour values,
  compute the ratio and flag body text below 4.5:1, large text below 3:1, and
  non-text/UI boundaries below 3:1. When either colour cannot be resolved
  statically (runtime theme, image background), mark it **provisional** and
  defer confirmation to Step 2 rather than guessing.
- **Raw-element census** — when the project configures a static ruleset,
  reconcile the raw-element findings above against the design-system components
  that already encode the accessible pattern, so the fix lands in one place.

> **Detector output is candidates.** Triage each against the Step 0 surface and
> the specific WCAG success criterion before promoting it to a finding — a role
> on a design-system primitive that already manages focus, or a token `px` value
> inside a token file, is expected, not a defect.

## Step 2: Runtime verification mode (optional corroboration)

Run the shared runtime scaffold in
[`helpers/audit-lens-core.md`](helpers/audit-lens-core.md#runtime-pass) — it
owns target resolution, route sampling, median-of-3, and the two skip reasons
(no configured target; browser tooling unavailable). This lens's probe is its
step 3:

- **Run an accessibility engine per sampled route.** Use the
  `mcp__chrome-devtools__lighthouse_audit` tool's **Accessibility category**, or
  run **axe** via the browser tooling, against each sampled `baseUrl`-rooted
  route. Prefer a production-mode build.

Corroborate static findings against the runtime results (a statically-flagged
contrast defect confirmed by the engine graduates from provisional to
confirmed), and surface runtime-only violations the static pass could not see.

## Report additions

Beyond the shared skeleton, the Executive Summary states the runtime mode's
status (ran against `<env>`, or the scaffold's skip reason), and the report
ends with a **Runtime Verification** section. Drop every claimed violation
that names no concrete element and no specific WCAG success criterion.

```markdown
# Accessibility Audit Report

## Detailed Findings

### `path/to/primary-file.ext` — [Short title of the issue]

- **Dimension:** [the Step 1 check that raised it]
- **Severity:** [Critical | High | Medium | Low | Info]
- **WCAG:** [the violated success criterion, e.g. `1.1.1 Non-text Content (A)`]
- **Evidence:** [measured | static | provisional — the observable]
- [Location, Current State, Recommendation & Rationale, Acceptance signal —
  per the core skeleton]

## Runtime Verification

[Per-route median-of-3 accessibility scores when the runtime mode ran, or the
scaffold's skip reason verbatim.]
```
