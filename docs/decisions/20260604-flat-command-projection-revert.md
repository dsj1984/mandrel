# ADR 20260604-flat-command-projection-revert: Revert the plugin cutover — project workflows as flat `/<name>` commands

**Status:** Accepted
**Date:** 2026-06-04
**Surface:** `.agents/scripts/sync-claude-commands.js`
**Supersedes:**
[`20260603-plugin-namespace-cutover`](20260603-plugin-namespace-cutover.md)
— reverts the plugin projection back to a flat `.claude/commands/` surface.

### Context

ADR 20260603 projected the workflows into a Claude Code **plugin**
(`/mandrel:<name>`) to gain an invocation-level namespace. In practice that
bet failed a load-bearing assumption: **the plugin system is not available in
every Claude Code environment.** An operator on Claude Code 2.1.159 found
`/plugin` reported *"isn't available in this environment"* and **no**
`/mandrel:<name>` commands appeared — even though `.claude/settings.json`
carried valid `extraKnownMarketplaces` + `enabledPlugins` and `claude plugin
validate` passed. Because #3576 was a hard cutover that **deleted** the flat
`.claude/commands/` projection, the entire Mandrel command surface became
unreachable in any environment that cannot load plugins.

The flat `.claude/commands/*.md` projection, by contrast, is the surface that
loads across **every** Claude Code environment (CLI, IDE, GUI, web, SDK)
with no plugin/marketplace/enablement plumbing.

### Decision

Revert to a **flat projection**: `sync-claude-commands.js` writes each
top-level `.agents/workflows/*.md` into `.claude/commands/<name>.md`, invoked
as a bare `/<name>` command. No plugin manifest, no repo-local marketplace, no
`enabledPlugins` / `extraKnownMarketplaces`. On a machine that synced
under #3576, the next sync **reaps** the stale `.claude/plugins/mandrel/` +
`.claude/.claude-plugin/`. The cwd-rooted resolution (Story #3588) and the
frontmatter-preserving header injection (`lib/command-header.js#applyHeader`,
so each command's `description` parses) are kept.

What reverts from ADR 20260513 is the **descriptive base-name discipline**,
not the single-brand affordance: the `/mandrel` catalog entry is **not**
restored. No `mandrel.md` workflow exists and nothing projects a `/mandrel`
command, so the framework ships no discoverability entry point — the `/` menu
is the catalog. The collision-risk and provenance concerns #3576 raised are
accepted as the cost of universal reachability: a command that does not load
has no namespace to protect.

### Consequences

- **Breaking change** for consumers on a #3576 release: commands revert from
  `/mandrel:<command>` to `/<command>`; the next `mandrel sync` reaps the
  plugin tree and writes `.claude/commands/`. No plugin enablement is needed.
- The cross-runtime contract (`.agents/workflows/` + dispatch manifest) is
  untouched, as it was under #3576.
