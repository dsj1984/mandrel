# ADR 20260603-plugin-namespace-cutover: Project workflows as a Claude Code plugin (`/mandrel:<name>`) (superseded)

**Status:** Superseded by [`20260604-flat-command-projection-revert`](20260604-flat-command-projection-revert.md)
**Date:** 2026-06-03
**Full text:** `git show mandrel-v2.16.0:docs/decisions.md`

Projected `.agents/workflows/*.md` into a Claude Code plugin namespace (`/mandrel:<name>`) as a hard cutover from flat `.claude/commands/`. Reverted one day later — the plugin system is unavailable in some Claude Code environments.
