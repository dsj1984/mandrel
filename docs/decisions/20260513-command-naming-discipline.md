# ADR 20260513-command-naming-discipline: Domain-vocabulary command names; single Mandrel-prefixed discoverability entry

**Status:** Accepted in part — the **base-name discipline below still holds**
(descriptive names, no `mandrel-` prefix, projected as flat `/<name>`
commands), **narrowed by the host-built-in collision carve-out
amended below (Story #5126, 2026-09-04)**. The **single-brand `/mandrel` catalog entry is retired**:
`20260603-plugin-namespace-cutover` replaced it with a `/mandrel:<name>`
namespace, then
[`20260604-flat-command-projection-revert`](20260604-flat-command-projection-revert.md)
reverted that cutover without restoring the catalog command; no `mandrel.md`
workflow exists. Defer to `20260604` on the projection axis.
**What survives (scoped by Story #5077, 2026-08-28 — "the rest holds" was too
broad):** the abstract rule in Decision item 1 (domain-vocabulary names, no
brand prefix), which governs every flat command outside the `mandrel-`
prefixed set (amended 2026-12-10, below); and two matrix rows
whose subject is still live — `agents-update → mandrel-update`
(`.agents/workflows/mandrel-update.md`) and `worktree-lifecycle → helper`
(`.agents/workflows/helpers/worktree-lifecycle.md`). **Four rows are overturned
or historical** and are struck in place in the matrix below; the noun taxonomy
in Decision item 1 is likewise annotated. Do not settle a naming question from
a struck row.
**Date:** 2026-05-13
**Surface:** `.agents/scripts/sync-claude-commands.js`
**Epic:** #1184 (v6.0.0 Epic F — Cut-over + Mandrel rebrand)
**Story:** #1601 (Scripts + commands surface audit; `/mandrel` discoverability)
**Supporting evidence:** A full reference-count audit of the script + command surface as of 2026-05-12 (audit report archived post-release with `docs/audits/` in commit `8855ab6c`).

### Context

The Mandrel rebrand from `agent-protocols` surfaces a one-way decision about command naming: do every Mandrel-owned slash command name a brand prefix (`/mandrel-epic-deliver`, `/mandrel-audit-clean-code`, etc.), or does the brand stay out of the per-command surface and live in a single discoverability entry?

Brand-prefixing every command is reverse-coupling: it makes the consumer's `/` menu cluttered with `mandrel-` repetition, hides the descriptive verb (`epic-deliver` says what it does; `mandrel-epic-deliver` says what it does *and* who owns it, which the operator already knows because they installed the framework), and reverses the same logic that keeps `.agents/` and `.agentrc.json` filenames unchanged through the rebrand (those names describe the artifact, not the brand).

### Decision

Adopt a two-part naming-discipline rule for the slash-command surface:

1. **Per-command names describe what the command does** in the harness's domain vocabulary. The framework's domain has a small, stable noun-verb taxonomy: ~~`epic-*`, `story-*`,~~ `audit-*`, ~~`worktree-*`,~~ `git-*`, ~~`agents-*`~~ (the last reserved for operations scoped to the `.agents/` directory itself). A new command picks the noun that describes its surface and a verb that describes its action. No brand prefix. *(Amended, Story #5077: of the six prefixes only `audit-*` and `git-*` still have commands — see the commands inventory in `.agents/docs/workflows.md`. The rule itself is unaffected; the taxonomy it drew from was a snapshot, not a closed set.)*
2. **One Mandrel-prefixed discoverability entry, `/mandrel`,** prints the auto-generated catalog of Mandrel-owned commands. The brand prefix exists exactly once in the runnable surface — at the entry point a consumer types to learn the surface. Day-to-day commands stay descriptive.

The seven-row recategorization matrix from the Epic body (#1184) codifies the specific decisions that flow from the rule. Each row is reproduced below with its rationale so future contributors can resolve the same ambiguities without reopening them:

| Item | Decision | Rationale |
| --- | --- | --- |
| `agents-bootstrap-*` → `mandrel-bootstrap-*` | ~~**Keep `agents-bootstrap-*`**~~ → **Historical: the commands were folded into one bootstrap script** (Story #5077) | Retired by commit `85436774`; no `agents-bootstrap-*.md` remains. Original rationale, still the precedent for naming any future `.agents/`-scoped command: the name describes what it bootstraps — the `.agents/` directory, which the rebrand explicitly preserves as a stable filename. Brand-prefixing where the artifact name is already more self-describing is reverse-coupling. |
| `agents-update` → `mandrel-update` | **Rename to `mandrel-update`** | The command now runs `npx mandrel update` — it upgrades the `mandrel` **npm package**, then re-materializes `.agents/`. `mandrel-update` names exactly that, and reads as unambiguously "update the framework" from a consumer's seat (the consumer never thinks of `.agents/` by that name). *(Supersedes the original rebrand-era call to keep `agents-update`, whose rationale — "updates the `.agents/` submodule pointer" — was made obsolete by the move from the Git-submodule distribution model to the npm package.)* The sibling `agents-bootstrap-*` row still stands — those commands genuinely scaffold the `.agents/` directory. |
| `delete-epic-*` workflows → scripts-only | ~~**Keep as workflows**~~ → **Overturned: the commands no longer exist** (Story #5077) | Retired with the v1 surface by [`20260726-v2-story-collapse`](20260726-v2-story-collapse.md); no `delete-epic*.md` remains under `.agents/workflows/`. Original rationale, kept as precedent for *other* destructive commands: destructive operations benefit from slash-command discoverability and the workflow-level confirmation step. The scripts are thin, but the operator's entry point and confirmation home is the workflow file. |
| `epic-plan` / `epic-deliver` → `mandrel-plan` / `mandrel-deliver` | ~~**Keep as `epic-*`**~~ → **Overturned: collapsed to `/plan` + `/deliver`** (Story #5077) | [`20260726-v2-story-collapse`](20260726-v2-story-collapse.md) retired the Epic tier and made `/plan` and `/deliver` the whole SDLC surface; no `epic-plan.md` or `epic-deliver.md` exists. The row's reasoning — name the workflow after the noun it acts on — is what *produced* `/plan` and `/deliver`, so the rule survives its own example. |
| `story-deliver` → helper | ~~**Keep as command**~~ → **Overturned: moved to `helpers/`** (Story #5077) | The same collapse made delivery one engine: `deliver-story.md` is now `.agents/workflows/helpers/deliver-story.md`, invoked by `/deliver` rather than typed. Original rationale (operator-facing single-Story re-runs) is served by `/deliver <id>`. |
| `worktree-lifecycle` → helper | **Move to `.agents/workflows/helpers/`** | The file self-describes as "operator and reviewer reference" — it is documentation, not an executable workflow. It is already path-included from `story-deliver.md`. It should not appear in the `/` menu as runnable. After the move, `sync-claude-commands.js` automatically drops `.claude/commands/worktree-lifecycle.md` because the sync filter excludes the `helpers/` subdirectory. |
| `drain-pending-cleanup` → helper | ~~**Keep as command**~~ → **Overturned: moved to `helpers/`** (Story #3706) | Original rationale assumed the manual path was load-bearing as a slash command. A later wiring audit (Story #3706) found it is **not** — see [`20260607-3706`](20260607-3706.md). |

### Amendment 2026-09-04 (Story #5126): the host-built-in collision carve-out

**A descriptive base name that collides with a host built-in takes the
`mandrel-` prefix.** `/plan` and `/deliver` become `/mandrel-plan` and
`/mandrel-deliver`; every other flat command is untouched.

The rule above was authored in May 2026, when no Claude Code built-in shared a
name with a Mandrel command. Once `/plan` existed on both sides, the operator
could not tell which surface a typed `/plan` reached, and the rule's own
justification inverted: a descriptive name is chosen because it *identifies*
the command, and a colliding one identifies nothing. The prefix is not brand
decoration here — it is the disambiguator.

**Scope of the carve-out.** It fires on a demonstrated collision with a host
built-in, not on a hypothetical one and not on a generic-sounding name. Every
other command keeps its descriptive unprefixed form; the maximalist position
this ADR rejected — prefix everything — stays rejected. `/deliver` is renamed
alongside `/plan` despite having no collision of its own, because the two are
one SDLC pair and splitting their naming would cost more legibility than the
prefix does.

**Shape: hyphen, not namespace.** `/mandrel-plan`, never `/mandrel:plan`.
[`20260603-plugin-namespace-cutover`](20260603-plugin-namespace-cutover.md)
tried the plugin namespace and
[`20260604-flat-command-projection-revert`](20260604-flat-command-projection-revert.md)
reverted it one day later: the plugin system is unavailable in some Claude Code
environments, which left those commands unreachable. A prefixed flat name buys
the disambiguation without reopening that failure.

**Hard cutover, no shim.** No compatibility `plan.md` or `deliver.md` remains
under `.agents/workflows/`. A shim would re-project `.claude/commands/plan.md`
and recreate the exact collision the rename removes, so the old names are gone
rather than deprecated. Consumers need no migration step *beyond the one they
already run*: the `sync-claude-commands.js` orphan reap deletes their stale
command files, and it runs under `mandrel update` (as its `sync-commands`
phase) or under `mandrel sync-commands` invoked directly. **`mandrel sync`
does not reap** — it materializes `.agents/` and never touches
`.claude/commands/` — so a consumer who only runs `sync` keeps a stale
`/plan.md` pointing at a workflow that no longer exists. The rename is
consumer-breaking and ships with a `BREAKING CHANGE:` footer.

> **Note (Story #6478, 2026-12-24).** `mandrel sync` now generates the command
> files and reaps orphans, so the sentence above no longer holds.

### Amendment 2026-12-10 (Story #6342): the prefixed set is a rule, not a count

**The `mandrel-` prefix marks Mandrel's own lifecycle entry points:**
`mandrel-plan`, `mandrel-deliver`, `mandrel-update`, `mandrel-leverage` and
`mandrel-orchestrate`. Every other command keeps its descriptive flat name,
and prefix-everything stays rejected. `mandrel-leverage` and
`mandrel-orchestrate` shipped with the prefix without a recorded host
collision, so the collision carve-out above does not explain them; this
amendment records the rule the tree already follows rather than deciding a
new one. The fixed command counts this entry carried are removed: the
inventory in `.agents/docs/workflows.md` is the count.

### Consequences

- **`/mandrel` becomes the canonical discoverability entry.** A new workflow at `.agents/workflows/mandrel.md` (landed by the companion Task #1619) prints the catalog auto-generated from the on-disk workflow set. The catalog is never stored on disk — generation happens at invocation time, so adding or renaming a workflow is reflected without a sync step.
- **`worktree-lifecycle` is removed from the runnable `/` menu.** The file moves to `.agents/workflows/helpers/worktree-lifecycle.md`; `story-deliver.md`'s path-include is updated to the new location; the next `npm run sync:commands` drops the orphan slash-command file.
- **Future commands inherit the rule.** When introducing a new workflow, the contributor picks the descriptive noun-verb pair and skips the brand prefix unless ambiguity is real. The one place ambiguity is real is the entry point itself, and that slot is now claimed by `/mandrel`.
- **Adopters reading `docs/decisions.md`** can resolve "why isn't this `mandrel-*`?" without reopening the matrix. ~~The seven rows are the load-bearing precedents.~~ *(Amended, Story #5077: the load-bearing precedent is the **rule** — descriptive noun-verb, no brand prefix, one discoverability entry. Five of the seven rows decide the fate of commands that no longer exist and are struck above; read a struck row for its reasoning, never for its verdict.)*

### Alternatives considered

- **Brand-prefix every command** (the maximalist position). Rejected — clutters the `/` menu, makes every consumer-facing example longer, reverses the same naming logic that keeps `.agents/` and `.agentrc.json` stable through the rebrand, and offers no information value because the consumer already knows which framework they installed.
- **No brand prefix anywhere, including a discoverability entry.** Rejected — adopters need *some* affordance to tell Mandrel-owned commands apart from Claude Code built-ins. Without a single entry point, the only path is reading the docs site, which is a worse first-run experience than typing `/mandrel`.
- **Per-command opt-in: prefix only the "Mandrel-distinctive" commands.** Rejected — every framework command is "Mandrel-distinctive" by virtue of being owned by the framework. Drawing the line by judgment regenerates the same ambiguity the rule is designed to eliminate.
