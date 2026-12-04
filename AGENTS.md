# AGENTS.md

Mandrel is a workflow framework for Claude Code and Codex: instructions,
skills, rules, and SDLC workflows that govern AI coding assistants. It ships
as the [`mandrel`](https://www.npmjs.com/package/mandrel) npm package, which
`mandrel sync` materializes into a consumer project's `.agents/` directory.

## Always-loaded context

@.agents/instructions.md
@.agents/rules/security-baseline.md
@.agents/rules/git-conventions.md

Hosts that do not expand `@` imports (Codex): before any task, read `.agents/instructions.md`, `.agents/rules/security-baseline.md` and `.agents/rules/git-conventions.md` in full and follow them.

## What ships vs. what is internal

The published package is the `files` array in [`package.json`](package.json):
`.agents/`, `bin/`, `lib/`, and `docs/CHANGELOG.md`. Everything else in this
repository (`tests/`, `scripts/`, `baselines/`, the rest of `docs/`) is
development tooling for Mandrel itself. A change under `.agents/`, `bin/`, or
`lib/` reaches consumers; weigh it accordingly.

## Where things live

- **Configuration:** [`.agentrc.json`](.agentrc.json); every accepted key is
  documented in [`.agents/docs/configuration.md`](.agents/docs/configuration.md).
- **Everything else:** [`docs/onboarding.md`](docs/onboarding.md) covers the
  repository layout, getting started, key commands, slow-test profiling, the
  contribution workflow, and release operations. Read it when you need one of
  those.
