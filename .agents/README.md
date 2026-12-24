# Mandrel Framework

An opinionated workflow framework for AI coding assistants built on
Story-centric GitHub orchestration. Planning, execution, and state all live natively in GitHub Issues, Labels, and Projects V2.

This is the consumer README inside the distributed `.agents/` bundle. It explains what each part of the bundle is for and captures the cross-directory authoring conventions. The process narrative for
`/mandrel-plan` and `/mandrel-deliver` stays in [`docs/SDLC.md`](https://github.com/dsj1984/mandrel/blob/main/docs/SDLC.md).

The framework payload (`.agents/`) is consumed by host repos. It ships inside the [`mandrel`](https://www.npmjs.com/package/mandrel)
npm package and is materialized into a consumer's `./.agents/` directory by `mandrel sync`. It carries a system prompt, a baseline rule pack, a two-tier skill library, a slash-command workflow set, and the orchestration engine that runs Story-centric plans on GitHub (`/mandrel-plan` → Stories, `/mandrel-deliver` → `story-*` → `main`).

The framework version is the version of the installed [`mandrel`](https://www.npmjs.com/package/mandrel) npm package — run `npm ls mandrel` (or read `package.json`), not a
count here.

---

## Activation

### All-in-one Install

From an **empty or existing** local directory, run:

```bash
npx mandrel init        # install (if absent) → prompt: configure now, or just the files
```

`mandrel init` first **installs the framework if `./.agents/` is absent** —
`npm install mandrel --ignore-scripts` followed by an explicit `mandrel sync`,
so the materialization is a single deterministic step rather than a
postinstall-then-init double sync. When `./.agents/` already exists from a prior install, it skips straight to the prompt — the one subcommand is idempotent across both entry points.

It then shows a **two-option prompt**:

1. **Configure now** — runs `node .agents/scripts/bootstrap.js`, forwarding any
   passthrough flags unchanged, to wire the project and GitHub side (creates the
   GitHub repo; board decoration and Issue Forms are opt-in — see below).
2. **Just the files** — stops after materialization and prints a re-run hint
   (`mandrel init`) so you can configure later.

`--assume-yes` skips the prompt and configures non-interactively (the flag is
also forwarded to `bootstrap.js`); a non-TTY run without `--assume-yes` defaults
to **files-only**, so the side-effecting GitHub provisioning never runs
unattended.

After it completes, `mandrel init` runs the onboarding tail automatically —
stack detection, docs scaffolding offer, a `mandrel doctor` readiness gate,
and a printed `/mandrel-plan` handoff — so you land at planning in one command.

### Manual Install

This section documents the manual steps `mandrel init` wraps, for operators who prefer to drive them by hand.

#### Mandrel Package

From an **empty or existing** project that does not yet have `.agents/`,
install the package and materialize the framework payload:

```bash
npm install mandrel
```

Installing `mandrel` pins an exact, provenance-signed version in
your lockfile (the npm publish attaches a Sigstore build-provenance
statement proving the tarball was built from this repo's CI). The package's
`postinstall` hook runs `mandrel sync` best-effort, which copies the
package's `.agents/` payload into your project's `./.agents/` directory as
plain regular files (never a symlink). If lifecycle scripts are skipped
(`--ignore-scripts`, sandboxed CI), run it yourself:

```bash
npx mandrel sync           # materialize ./.agents/ (idempotent, copy-only)
npx mandrel sync --dry-run # preview the planned copies, write nothing
npx mandrel doctor         # confirm the install is healthy
```

#### Bootstrap Config

To wire the local directory and GitHub, run `npx mandrel init` again or use the bootstrapper directly: `node .agents/scripts/bootstrap.js`

The bootstrap pipeline, in order:

1. **Preflight gate (runs first, before any mutation).** A single
   fail-before-mutate check confirms Node is at the required major
   version, `git` is on `PATH`, the command is running inside a git work
   tree, and — unless `--skip-github` is set — that the `gh` CLI is
   installed and authenticated. If any check fails the bootstrap prints
   each failing check's remedy and halts with exit 1 **before** touching
   a single file or making a GitHub call, so a half-configured repo is
   never left behind.
2. **Resolve answers (owner / repo / base branch / operator handle /
   project number).** Defaults are inferred from the local `git remote`
   and config (no network calls). Each value is resolved through a
   priority chain: CLI flag → environment variable
   (`GH_OWNER`, `GH_REPO`, …) → silently-accepted inferred default →
   interactive picker → free-text prompt → `--assume-yes` default.
3. **Project-side mutations.** Seeds `.agentrc.json` from
   [`starter-agentrc.json`](starter-agentrc.json), merges the framework's
   runtime dependencies into `package.json`, runs the install, wires the
   system prompt (see below), gitignores derived artefacts, and runs the
   quality-gates installer. The flat `.claude/commands/` tree is generated
   at install time (via `prepare`) and on every `mandrel sync`/`update` —
   see [`mandrel sync-commands`](#mandrel-sync-commands) below.
4. **GitHub-side mutations.** Creates the label taxonomy, branch protection,
   and merge-method settings. Skipped with `--skip-github`. Two additional
   mutations are **opt-in** (prompted y/N, defaulting No, or passed as flags):
   - `--with-project-board` — provision the Projects V2 Status field and
     custom fields on an existing board.
   - `--with-issue-forms` — generate `.github/ISSUE_TEMPLATE/story.yml`
     from the ticket-body schema.

The bootstrap is idempotent — safe to re-run; an already-configured
clone produces zero file mutations.

### Running Mandrel from Codex

Claude Code and Codex are both supported hosts, and both are covered by the
**same install** — there is no host setting. `mandrel init`, `mandrel update`
and the `prepare` script run `mandrel sync-commands` / `mandrel sync-agents`,
which write the Claude Code projections and the Codex ones side by side, all
gitignored:

| Surface | Claude Code | Codex |
| --- | --- | --- |
| Instructions | `AGENTS.md` → `@.agents/instructions.md` | `AGENTS.md` → the read directive in the same block |
| Workflows | `.claude/commands/<name>.md`, invoked `/<name>` | `.agents/skills/workflows/<name>/SKILL.md`, invoked `$<name>` |
| Role agents | `.claude/agents/<role>.md` | `.codex/agents/mandrel-<role>.toml` |

- **Workflows.** Each Codex skill is a pointer: it tells Codex to read
  `.agents/workflows/<name>.md` (or `.agents/local/workflows/<name>.md`) and
  run it, with the text after `$<name>` as its arguments — e.g.
  `$mandrel-plan add a CSV export`. Loop units are `$loops-<name>` and run
  once per invocation — Codex has no `/loop` cadence, so re-invoke the unit
  (or schedule it) to iterate.
- **Code review at close.** The default review chain runs `native` then
  `llm-review`, which reviews through the first CLI on PATH: `claude --print`
  (`code-review`), else `codex exec` (`codex`). A Codex-only host therefore
  gets its LLM review from `codex`, and a host with both CLIs pays for one
  review, not two. With neither, close runs `native` alone with one warning.
  Pin `codeReview.providers` (e.g. `{ "name": "codex" }`) to choose the CLI.
- **Operator questions.** Workflow prose that says to ask with
  `AskUserQuestion` means the host's question idiom: on Codex, ask in plain
  text and wait for the reply (`instructions.md` § 1.A).
- **Role agents.** A workflow's `subagent_type: <role>` dispatch spawns the
  project custom agent `<role>` (`story-worker`,
  `plan-critic`, `auditor`) on Codex, per `instructions.md` § 1.A. The
  generated TOML inlines the security baseline and sets no `model`, so the
  Codex session's model applies. Your own `.codex/agents/*.toml` files are
  left alone — only `mandrel-*.toml` files carrying the generated header are
  rewritten or reaped.
- **Trust the project.** Codex loads the project `.codex/` layer (and so the
  role agents) only for a project it trusts; trust the checkout when Codex
  asks. Skills and `AGENTS.md` load either way.
- **Instruction size.** Codex reads `AGENTS.md` only up to
  `project_doc_max_bytes` (default 32768). Bootstrap puts the Mandrel block at
  the top for that reason; raise the limit in `.codex/config.toml` if your own
  notes below it are cut.
- **Direct `gh` calls.** Mandrel's scripts set `GH_CONFIG_DIR` from
  `github.cliConfigDir` ([GitHub authentication](#github-authentication)); a
  `gh` command the agent runs directly does not. Export it in the host config
  (Codex `shell_environment_policy`, Claude Code `env` in
  `.claude/settings.local.json`) or prefix the command. A sandboxed network
  denial is not an expired login: re-run with escalated permissions.
- **Doctor.** `mandrel doctor` adds `codex-skills-in-sync`,
  `codex-agents-in-sync` (remedy: re-run `mandrel sync-commands` /
  `mandrel sync-agents`) and `codex-instructions`, which fails when the
  Mandrel block sits beyond the effective `project_doc_max_bytes`. Its
  `llm-review-provider` check names the CLI that will serve the review chain
  and fails only when a pinned, non-optional provider's CLI is missing.

---

## Upgrading and local additions

Once installed, the ongoing upgrade path is **`mandrel update`** — it bumps
`mandrel` to the newest published version, re-runs `mandrel sync` (which also
applies pending migrations), regenerates the command and agent trees, and
verifies the install with `mandrel doctor`. The command performs **no `git` mutation** — it reads the
index read-only and its closing line **reports** whether the dependency bump
is staged, printing the exact `git add` to run when it is not:

```bash
npx mandrel update           # install → sync → sync-commands → sync-agents → doctor
npx mandrel update --dry-run # preview the target version + ordered steps
```

Major crossings are applied like any other bump — Mandrel ships hard
cutovers, so the release notes in the surfaced changelog are the migration
guide. Migrations can also be run on their own, for example when a config
error names a key that was valid before an upgrade:

```bash
npx mandrel migrate [--dry-run]                      # whatever is pending
npx mandrel migrate --from <version> --to <version>  # the steps of one range
```

npm's postinstall only copies `.agents/`: it never changes your config, so run
`npx mandrel sync` after a plain `npm install mandrel@<version>`.

**Local additions survive upgrades only inside `.agents/local/`.** Because
`mandrel sync` overwrites `./.agents/` in place from the package payload,
hand edits to synced framework files are clobbered on the next upgrade — and
`mandrel doctor`'s drift check flags them. The **`.agents/local/`** zone is
the consumer-owned space `mandrel sync` never copies into nor prunes and the
drift check treats as sanctioned, so keep project-specific skills and local
workflow fragments there rather than editing synced files in place.

---

## CLI subcommand reference

Run `mandrel --help` for a subcommand list. Each subcommand supports
`--dry-run` (where noted) to preview without writing.

<!-- BEGIN GENERATED:cli-subcommands -->

| Subcommand | Purpose | Flags |
| --- | --- | --- |
| `init` | Install and configure mandrel in the current project. | `--assume-yes`, `--skip-github`, `--owner`, `--repo`, `--base-branch`, `--project-number`, `--operator-handle`, `--dry-run` |
| `sync` | Materialize .agents/ from the installed package and apply pending migrations. | `--dry-run` |
| `sync-commands` | Regenerate .claude/commands/ and the Codex skills from .agents/workflows/. | — |
| `sync-agents` | Regenerate .claude/agents/ and the Codex role agents from .agents/agents/. | — |
| `doctor` | Run readiness checks and report remedies. | — |
| `update` | Upgrade mandrel to the newest published version. | `--dry-run`, `--install-cmd` |
| `migrate` | Apply pending migrations, or the steps of a version range. | `--from`, `--to`, `--dry-run` |
| `explain` | Print resolved config values and their sources. | `--json` |
| `dispatch` | Start, resume or stop a Story in a named environment. | `--env`, `--resume`, `--stop`, `--status`, `--json`, `--done-limit`, `--dry-run` |
| `ui` | Serve the local dispatch board on 127.0.0.1. | `--port` |
| `uninstall` | Reverse a recorded install using the install ledger. | `--include-github`, `--dry-run` |

<!-- END GENERATED:cli-subcommands -->

### `mandrel explain`

Prints every resolved `.agentrc.json` config key — its effective value, the
source layer it came from (`[agentrc]` or `[default]`), and a one-line
meaning. Secret-shaped keys are redacted. Useful for debugging unexpected
behavior when multiple config sources overlap.

```bash
mandrel explain            # human-readable config report
mandrel explain --json     # same report as JSON
```

### `mandrel sync-commands`

Regenerates the flat `.claude/commands/` projection from `.agents/workflows/`,
and the Codex skill projection under `.agents/skills/workflows/` from the same
source set. Runs automatically at install time (via the `prepare` script) and as part of
`mandrel sync` / `mandrel update`; doctor's `commands-in-sync` check flags a
hand-edited or stale tree, and `codex-skills-in-sync` does the same for the
Codex skills. Refuses to project when the materialized `.agents/`
tree doesn't match the running CLI's own version — run `mandrel sync` first.

```bash
mandrel sync-commands      # rebuild .claude/commands/ and .agents/skills/workflows/
```

### `mandrel sync-agents`

Regenerates the flat `.claude/agents/` projection from `.agents/agents/` —
the role-scoped boot contexts (`story-worker`, `plan-critic`, `auditor`) that
`delivery.routing.roleScopedAgents` (default `true`) dispatches spawns
against — and the Codex custom agents `.codex/agents/mandrel-<role>.toml`
(checked by `codex-agents-in-sync`). Same delegation shape, wiring, and version-match refusal as
`sync-commands` above.

```bash
mandrel sync-agents        # rebuild .claude/agents/ and .codex/agents/mandrel-*.toml
```

### `mandrel uninstall`

Reverses a recorded install using the install ledger
(`.agents/.install-manifest.json`). Each ledger entry is a
mutation-manifest record; uninstall walks reversible entries and undoes
exactly what the install applied, without touching pre-existing operator
content. GitHub-side state (labels, branch protection, project board fields)
requires manual reversal and is surfaced as a follow-up checklist.

```bash
mandrel uninstall                      # reverse all local install mutations
mandrel uninstall --dry-run            # preview what would be reversed
mandrel uninstall --include-github     # acknowledge GitHub-side manual steps
```

---

## Automatic system-prompt wiring

The bootstrap wires the framework system prompt into the project-root
`AGENTS.md` automatically, so there is no manual "load the system prompt"
step. The block it writes carries the `@.agents/instructions.md` import that
Claude Code expands, plus a one-line read directive for hosts that expand no
`@` imports (Codex), and goes at the **top** of the file — directly after a
leading H1 heading — because Codex stops reading at `project_doc_max_bytes`.
The wiring step (idempotent, keyed off the literal import path) does one of
three things:

- **No `AGENTS.md`** → writes a minimal one carrying the `## System Prompt`
  block. A root `CLAUDE.md` is folded into `AGENTS.md` and deleted first.
- **`AGENTS.md` exists but lacks the import** → inserts the block at the top.
- **`AGENTS.md` already imports it** → no-op (no duplicate import line). An
  older install whose block was appended at the end is moved to the top, and
  gains the read directive, by `mandrel update` (the 2.84.0 migration).

If your AI tool is neither Claude Code nor Codex, load
[`instructions.md`](instructions.md) verbatim through that tool's own
system-prompt mechanism (`.cursorrules`, Custom Instructions, etc.).

### What to always-load vs read on-demand

The always-loaded context is re-paid on every session **and every subagent
spawn**, so the shipped set is kept deliberately lean. The recommended core to
load into your system prompt is [`instructions.md`](instructions.md),
[`rules/security-baseline.md`](rules/security-baseline.md), and
[`rules/git-conventions.md`](rules/git-conventions.md). Read everything else —
the on-demand rules, every `SKILL.md` under [`skills/`](skills/) (each split
into a Policy Capsule plus an on-demand `reference.md`; descriptions live in
[`skills/skills.index.json`](skills/skills.index.json)), and
[`docs/execution-reference.md`](docs/execution-reference.md) — only when the
task engages it. Each on-demand rule opens with a one-line "this rule applies
when…" scope header. `instructions.md` § 1.F is the canonical statement of
this split and enumerates the full always-on / on-demand rule set.

---

## Interactive repo / project pickers

When the bootstrap runs interactively (a TTY, and `--assume-yes` is not
set), the **repo** and **project-number** questions render a live,
numbered menu of real choices instead of a blank prompt:

- The **repo picker** lists the resolved owner's repositories via
  `gh repo list <owner>`.
- The **project picker** lists the owner's Projects V2 titles via
  `gh project list --owner <owner>`.

The pickers are interactive-only and never block: a `--owner`/`--repo`
flag, a `GH_OWNER`/`GH_REPO` environment variable, or `--assume-yes`
short-circuits the picker (the earlier resolvers win); a non-TTY run
skips it entirely. If the owner cannot be resolved, or `gh` is missing,
unauthenticated, too old, or returns nothing, the list comes back empty
and the prompt falls through to manual free-text entry — so a missing or
stale `gh` never breaks the run.

For non-interactive (CI) installs, pass `--owner`, `--repo`, and
`--assume-yes`; pass `--skip-github` to defer the remote half. A
non-interactive run creates no Projects V2 board unless one is stored in
`.agentrc.json` or named with `--project-number <name>`; `--no-project` (or an
empty / `none` `--project-number` or `GH_PROJECT_NUMBER`) skips it explicitly,
and labels are still provisioned. Interactively declining a new project also
continues without a board.

After bootstrap, every Mandrel command is generated into a flat
`.claude/commands/` tree by `npm run sync:commands` (kept current at install
time and on every `mandrel sync`/`update`) and loads as a bare `/<command>`
slash command — e.g. `/mandrel-plan`, `/mandrel-deliver`, `/audit-security`. The commands load
in every Claude Code environment. The [SDLC guide](https://github.com/dsj1984/mandrel/blob/main/docs/SDLC.md) walks end-to-end planning and
delivery; Stories pair [`/mandrel-plan`](workflows/mandrel-plan.md) (idea → drafted Story Issue)
with [`/mandrel-deliver`](workflows/mandrel-deliver.md) (Story Issue → merged
PR).

---

## Runtime dependencies

The framework scripts under `.agents/scripts/` import a small set of
third-party npm packages at runtime. The materialized `./.agents/` tree
carries **no `node_modules` of its own** — `mandrel sync` copies only the
`.agents/` payload, so the scripts resolve their dependencies from the
**consuming repository's** install (Node walks `node_modules` upward from
the script's location to your repo root). The required set is enumerated in
a single vendored manifest that ships inside the bundle:

- **[`runtime-deps.json`](runtime-deps.json)** — the single source of
  truth. Its `dependencies` block lists the **required** packages — `ajv`,
  `js-yaml`, `minimatch`, plus the complexity
  kernel's closure (`@babel/parser`, `typhonjs-escomplex-commons`,
  `escomplex-plugin-metrics-module`, `escomplex-plugin-syntax-babylon`,
  `typhonjs-ast-walker`, and `babel-runtime`, which those packages require
  without declaring); its `optionalDependencies` block lists packages
  used behind graceful-degradation paths (`typescript` for TS-source
  scoring in the maintainability engine, `chokidar` for `quality:watch`,
  `@commitlint/load` for commit-subject sizing).

**How a consumer satisfies them:** `bootstrap` (above) merges the required
set into your `package.json` `dependencies` and runs your package manager's
install — so a freshly bootstrapped repo already has them. If you adopt
`.agents/` without the bootstrap, add the `runtime-deps.json` `dependencies`
to your own `package.json` (any compatible versions) and install.

**Fail-fast guard.** The dependency-dependent entry points
(`plan-context.js`, `plan-persist.js`, and the baseline scorers)
run a presence check on their required deps before doing any work. When the
install is missing, empty, or stale, they exit non-zero with an actionable
message naming the missing packages and your install command — instead of a
raw `ERR_MODULE_NOT_FOUND` deep inside a workflow. A drift test
(`tests/scripts/runtime-deps-drift.test.js`) keeps the manifest honest: it
fails if any third-party import under `.agents/scripts/**` is not declared
in `runtime-deps.json`.

---

## Ticket Hierarchy

Orchestration and planning are **Story-only** (`type::story`) — `/mandrel-plan`
persists Stories with inline `acceptance[]` / `verify[]` and a folded
`## Spec`; `/mandrel-deliver` runs `helpers/deliver-story` on `story-<id>` → PR →
`main`. There is no `type::task` label, Epic issue form, or `epic/<id>`
integration branch; a ticket carrying an `Epic: #N` footer is refused by
`/mandrel-deliver`. `type::epic` exists as a **pure container** — a goal plus a
child checklist, never delivered itself, expanded to its open Stories by
`/mandrel-deliver <epicId>` — and its linkage is parent→child only, which is
what keeps that footer refused. The execution-model contract is owned by
[`instructions.md` § 5.B](instructions.md) and [`docs/SDLC.md`](https://github.com/dsj1984/mandrel/blob/main/docs/SDLC.md).

---

## Contents

| Path | Purpose |
| ---- | ------- |
| [`instructions.md`](instructions.md) | Primary system prompt loaded by the host AI tool. |
| [`docs/SDLC.md`](https://github.com/dsj1984/mandrel/blob/main/docs/SDLC.md) | Operator process for `/mandrel-plan` and `/mandrel-deliver`. |
| [`starter-agentrc.json`](starter-agentrc.json) | Bootstrap delta-seed copied to the consumer repo root as `.agentrc.json`. |
| [`agentrc-reference.json`](docs/agentrc-reference.json) | Exhaustive editor reference enumerating every schema key with its framework default. |
| [`agents/`](agents/) | Optional role-scoped spawn boot contexts (`delivery.routing.roleScopedAgents`). |
| [`rules/`](rules/) | Domain-agnostic coding, security, testing, git, and workflow rules. |
| [`skills/core/`](skills/core/) | Universal process skills such as security, documentation, and code review. |
| [`skills/stack/`](skills/stack/) | Stack-specific guardrails for frameworks, services, and testing tools. |
| [`workflows/`](workflows/) | Workflow definitions. Top-level files are projected into the flat `.claude/commands/` tree and invoked as `/<name>`. |
| [`workflows/helpers/`](workflows/helpers/) | Workflow fragments read by parent workflows; not exposed as commands. |
| [`scripts/`](scripts/) | Deterministic Node.js CLIs used by workflows and operators. |
| [`scripts/lib/orchestration/`](scripts/lib/orchestration/) | In-process orchestration SDK used by the CLI wrappers. |
| [`scripts/lib/checks/`](scripts/lib/checks/) | Discovery-based self-healing checks registry for preflight, the `diagnose.js` viewer, and retro surfaces. |
| [`schemas/`](schemas/) | JSON Schema contracts for config, manifests, reports, and persisted runtime artefacts. |
| [`templates/`](templates/) | Doc stubs `mandrel init` copies for a missing `project.docsContextFiles` entry. |
| [`mods/`](mods/) | Beta, opt-in Claude Code mods. Inert until a developer loads one; see [`docs/runbooks/mods.md`](docs/runbooks/mods.md). |

---

## Where to Look

| You want… | Open |
| --------- | ---- |
| The Epic planning and delivery process | [`docs/SDLC.md`](https://github.com/dsj1984/mandrel/blob/main/docs/SDLC.md) |
| The system prompt loaded by your AI tool | [`instructions.md`](instructions.md) |
| Every `.agentrc.json` key, default, and override | [`docs/configuration.md`](docs/configuration.md) (under `.agents/`) |
| Quality-gate runbooks (CRAP, MI, lint, friction) plus the baseline envelope, component model, and writer/reader contract | [`docs/quality-gates.md`](https://github.com/dsj1984/mandrel/blob/main/docs/quality-gates.md) |
| Slash-command workflow definitions | [`workflows/`](workflows/) |
| Role-scoped spawn boot contexts | [`agents/`](agents/) |
| Domain-agnostic baseline rules | [`rules/`](rules/) |
| Skill library (core process + stack guardrails) | [`skills/core/`](skills/core/) · [`skills/stack/`](skills/stack/) |
| Decision rule: should this be a Skill or a Script? | [§ When to use a Skill vs a Script](#when-to-use-a-skill-vs-a-script) |
| Workflow authoring conventions | [§ Workflow authoring](#workflow-authoring) |
| Orchestration SDK and GitHub authentication | [§ Orchestration SDK](#orchestration-sdk) |
| Check registry authoring rules | [§ Self-healing checks](#self-healing-checks) |
| JSON Schema conventions | [§ Schemas](#schemas) |
| Bootstrap script (project + GitHub setup) | [`scripts/bootstrap.js`](scripts/bootstrap.js) |
| Adopt the QA workflows (`/qa-explore`, `/qa-assist`, `/qa-run`) in your project | [§ Adopting the QA harness](#adopting-the-qa-harness) |
| Coordinate two operators on the same repo (lease model) | [§ Multi-developer coordination](#multi-developer-coordination) |
| Tell other sessions the base is red, a sibling landed or a design changed | [`docs/runbooks/coordination-channel.md`](docs/runbooks/coordination-channel.md) |
| Opt into the beta `mandrel-status` band above the prompt | [`docs/runbooks/mods.md`](docs/runbooks/mods.md) |
| Operator runbooks (listed at the end of every `mandrel sync` / `init` / `update`) | [`docs/runbooks/`](docs/runbooks/) |

---

## When to use a Skill vs a Script

The framework ships two surfaces for automation under `.agents/`:

- **Scripts** under [`scripts/`](scripts/) — Node modules invoked via
  `node .agents/scripts/<name>.js`, typically wired into a slash command
  in [`workflows/`](workflows/).
- **Skills** under [`skills/core/`](skills/core/) and
  [`skills/stack/`](skills/stack/) — declarative `SKILL.md` packages with
  YAML front-matter (`name`, `description`, `allowed_tools`) that the host
  LLM dispatches directly from a slash command.

The decision between the two is **not** a matter of taste. Apply this
rule:

> **Deterministic + parseable output → keep it a script.** Examples:
> GitHub I/O, label transitions, JSON validators, NDJSON readers,
> diff-vs-baseline gates, template renderers.
>
> **Prompt + judgment → make it a Skill.** Examples: composing a Story's
> `## Spec` from planning context, classifying friction signals from a
> failed shell command, decomposing a Spec into Stories.

The rule is two-sided on purpose. "Has an LLM step adjacent" is *not*
the signal — many deterministic scripts emit a JSON envelope that a host
LLM consumes downstream, and that does not turn the script into a Skill.
The signal is whether the *output of this unit* is the product of
judgment (Skill) or of a parseable transform (script).

### Worked example 1 — split: the plan pipeline

The collapsed plan pipeline (`plan-context.js` → author → `plan-persist.js`,
Epic #4474) is a **split**: the deterministic halves stay as scripts, and
the host LLM does the judgment middle.

- **`--emit-context`** (script half) — fetches the seed/source tickets
  and scrapes project docs, emits a JSON envelope. Parseable in,
  parseable out. Stays a script.
- **Authoring middle** (judgment half) — given the envelope, the host LLM
  authors the Story JSON as the `/mandrel-plan` workflow directs. Pure
  prompt + judgment, with no Node module in the loop.
- **Persist half** (script half) — given the author-provided tickets
  JSON, validate against the schema, create the `type::story` issue(s)
  and label them `agent::ready`. Deterministic GitHub I/O + schema
  validation. Stays a script.

The split codifies the "host LLM authors directly" pattern: the judgment
step lives in prose the host reads, and the GitHub I/O around it keeps its
imperative implementation.

### Worked example 2 — pure script: `resync-status-column.js`

[`scripts/resync-status-column.js`](scripts/resync-status-column.js)
**stays a script** because every step is deterministic GitHub I/O.

- It derives the target Projects v2 Status column for a ticket,
  re-asserts it via a GraphQL mutation after auto-merge fires, and
  polls for drift so the orchestrator wins the race against GitHub's
  built-in merge bot.
- Input is the operator's CLI flags (`--ticket`, `--poll-attempts`,
  etc.) and the GitHub API; output is a single-line JSON envelope
  summarising the synced state.

The script's own input/output is deterministic and parseable: it does
not compose prompts, it does not classify, it does not author prose.
There is no judgment step adjacent to it — the verdict is "this is
the right shape" without any future Skill migration.

---

## Workflow Authoring

`workflows/` is the source of truth for the command surface exposed by
Claude Code in this repo. Each top-level `.md` file is projected into the
flat `.claude/commands/<name>.md` tree by
[`sync-claude-commands.js`](scripts/sync-claude-commands.js), so it is
invoked as `/<name>`. The flat projection has no plugin manifest and no
marketplace listing. Files under `workflows/helpers/` are path-included
modules read by parent workflows; they are not projected or exposed as
commands.

If you are looking for an end-user reference for an individual workflow,
read the workflow file itself. Every workflow is a self-contained
contract.

Every workflow begins with a flat YAML-ish frontmatter block delimited by
`---` lines. The parser in
[`frontmatter.js`](scripts/lib/audit-suite/frontmatter.js) reads a flat
key/value map; nested structures are not supported.

```yaml
---
description: <one-paragraph summary surfaced in the skill index>
---
```

`description` is recommended. Keep it under roughly 280 characters; the
audit-suite summary helpers truncate after three sentences. Missing
frontmatter falls back to the file's first prose paragraph.

`claude-description` is an optional second, shorter description for Claude
Code only:

```yaml
---
description: <the full summary every other surface reads>
claude-description: <verb-first, one line, at most 150 characters>
---
```

Claude Code budgets its skill listing at 1% of the context window and, past
that, drops the descriptions of the least-invoked skills. So the projected
`.claude/commands/<name>.md` carries `claude-description` as its
`description`, while the Codex skill, the catalog and the generated docs keep
the long one. A workflow without the key projects its `description` as-is.

Every workflow Mandrel ships carries the key. Each value stays within 150
characters and all of them together within 3,000;
`tests/claude-description-budget.test.js` fails otherwise. A local workflow
over a ceiling only draws a `budget` warning from `npm run sync:commands`.
Lead with the verb and the object an operator would say, and leave out
mechanism, phase lists and cross-references.

Workflow frontmatter does **not** carry model identifiers. `Agent`
sub-dispatches inherit from the `general-purpose` sub-agent definition
unless a specific call in the workflow body passes a per-call `model:`
literal — that per-call override is the only supported way to pin a
sub-agent's model.

To add a workflow:

1. Drop a new `.md` file at the top level of `workflows/`.
2. Add frontmatter with at least `description`.
3. Run `npm run sync:commands` to project the file into the flat
   `.claude/commands/` tree; it surfaces as `/<name>`.

---

## Orchestration SDK

`scripts/lib/orchestration/` is the in-process orchestration SDK. Every
top-level CLI under `scripts/` should be a thin wrapper that parses argv,
resolves config, and delegates business logic to the SDK.

Provider operations are mediated through `ITicketingProvider`. The shipped
ticketing provider is GitHub, resolved by `provider-factory.js` from the
`github` config block. CLI scripts receive provider
instances from the SDK surface rather than importing provider
implementations directly. Execution is Claude-Code-in-session — there is
no separate adapter abstraction; a Story's GitHub labels and structured
comments are the cross-runtime contract.

There is no SDK barrel: callers import each module directly, with
`scripts/lib/orchestration/ticketing.js` as the authoritative ticketing SDK.
Key families include Story resolution and delivery (`single-story-init.js`
/ `single-story-close.js` internals), planning state, label transitions,
retro proposals, and structured error capture.

### GitHub authentication

The GitHub provider resolves credentials in this order:

| Priority | Method | Environment |
| -------- | ------ | ----------- |
| 1 | `GITHUB_TOKEN` or `GH_TOKEN` | CI/CD and background scripts |
| 2 | `gh auth token` | Local developer workflow |

Fine-grained PATs should grant GitHub Projects V2 read/write, Issues
read/write, Metadata read-only, and Pull requests read/write. Classic
PATs need `repo` and `project`.

Set `GITHUB_TOKEN` in the process environment or in `.env` at the
project root; the resolver auto-loads `.env`. For local interactive
sessions, `gh auth login` is sufficient.

**Pinning one account (`github.cliConfigDir`).** With several GitHub
accounts, give the project its own `gh` credential store in the gitignored
`.agentrc.local.json`:

```json
{ "github": { "cliConfigDir": "~/.config/gh-work" } }
```

Log it in once with `GH_CONFIG_DIR=~/.config/gh-work gh auth login`. Relative
paths resolve against the project root (the main checkout, also from a Story
worktree) and `~` expands to your home; a missing directory is a config
error.

**The gh env contract.** The gh boundary owns the gh environment: before
the first `gh` spawn in a process, `ensureGhEnv()` (`lib/gh-env.js`, called by
`gh-exec.js`) reads `github.cliConfigDir`
through the `.agentrc.local.json` overlay and exports `GH_CONFIG_DIR`, so
every `gh` call and child process Mandrel spawns — `mandrel doctor` and the
bootstrap preflight included — reads that store (a differing inherited value
is overridden with a warning). Config resolution itself never sets it. New
code spawns `gh` only through `exec()` or `runGh()`; an enforcement test fails
on any other `gh` spawn.

**Config anchoring.** A script reads the `.agentrc.json` (and
`.agentrc.local.json`) of the tree it runs in, not the tree its code lives
in. The root resolves in this order:

1. an explicit `cwd` passed to `resolveConfig`;
2. `AP_AGENTRC_CWD`, the explicit override for a process that must judge
   another tree;
3. the nearest directory holding an `.agentrc.json` between the process's
   working directory and its git toplevel (else the toplevel) — a Story
   worktree's own root, so a gate spawned with `cwd` set to the worktree
   reads its config with no env plumbing, and a project nested in a larger
   repo reads its own;
4. the Mandrel install root, outside any git work tree.

A worktree with no `.agentrc.local.json` of its own takes the main
checkout's (the gitignored overlay is not copied by `git worktree add`).
`tempRoot` stays anchored on the main checkout either way.

**Identity check.** With a real `github.operatorHandle` and a `gh`-store
credential, the provider checks the login (`GET /user`, once per process)
before its first write and refuses on a mismatch, naming both handles and the
`GH_CONFIG_DIR`. An exported `GITHUB_TOKEN` / `GH_TOKEN` is exempt.

**Transport is not auth.** A sandbox or network fault (denied spawn, timeout,
DNS or connection failure) is reported as transport: re-run with network
access. Only a confirmed not-logged-in or HTTP 401 says `gh auth login`.

---

## Self-Healing Checks

`scripts/lib/checks/` is the discovery-based registry of named checks
consumed by preflight guards (`/mandrel-deliver`, `single-story-close`, `npm test`),
the `diagnose.js` ad-hoc viewer, and the retro surface. Use one check per
file. The runner (`index.js`) loads checks at process start and filters by
scope at each call site.

Each check module default-exports an object with this shape:

```js
export default {
  id: 'stale-origin-main',
  severity: 'blocker', // 'blocker' | 'warning' | 'info'
  scope: ['deliver', 'single-story-close', 'retro'],
  autoCorrect: 'refuse-and-print', // 'auto' | 'refuse-and-print'
  detect(state) {
    return null;
  },
  async fix(state) {
    return { ok: true, message: 'what was changed' };
  },
};
```

`detect(state)` returns a finding or `null`. Read git, filesystem, and
environment projections from the assembled `state`; do not re-probe the
environment inside the check. A finding includes `id`, `severity`,
`scope`, `summary`, optional `detail`, mandatory `fixCommand`, and
`autoCorrectable`.

`autoCorrect: 'auto'` means the fix is local, bounded, and reversible.
Auto-fixes must not push to remotes, commit to `main`, amend
history, recursively delete outside `.worktrees/<id>/`, write GitHub
state, or read secret values. Anything requiring those operations must be
`refuse-and-print` with a human-run `fixCommand`.

The retro scope is read-only. `runChecks({ scope: 'retro', autoFix: true
})` is invalid, and retro-scoped checks should usually omit `fix()`.

Module boundary rules:

- Filenames match check ids in kebab-case.
- `index.js` and `state.js` are runner infrastructure and excluded from
  discovery.
- Checks do not import from other checks.
- Shared probes belong in `state.js`; pure formatting helpers may live in
  sibling helper modules.
- Checks do not keep module-level mutable state.

---

## Baselines

The framework's quality gates compare against per-kind baseline files under
`baselines/<kind>.json`, one per gate the project enables (coverage, crap,
maintainability and the like), all sharing one envelope and funnelled through a
shared reader / writer
([`reader.js`](scripts/lib/baselines/reader.js) /
[`writer.js`](scripts/lib/baselines/writer.js)). The full reference — envelope
shape, per-kind axes, component model, path canonicalisation, writer/reader
contract, kernel-version friction, and the consumer **floor override** path
(add a `floors` block, and optional `components`, under your gate in
`.agentrc.json`) — is owned by
[`quality-gates.md` § Baseline reference](https://github.com/dsj1984/mandrel/blob/main/docs/quality-gates.md#baseline-reference).
The unified runtime gate
[`check-baselines.js`](scripts/check-baselines.js) checks each baseline's
schema and floors, and compares its rows with the base ref under the gate's
`tolerance`. The base is the merge base with `origin/<baseBranch>`, so CI must
check out with `fetch-depth: 0` (or set `BASELINE_REF`); a base that does not
resolve exits 3.

---

## Schemas

`schemas/` contains JSON Schema draft 2020-12 contracts consumed by the
orchestration layer. Each schema describes one structured artefact:
configuration, runtime reports, or persisted state.
Where a runtime AJV schema also exists, the JSON file is a mirror kept
in sync by a drift test.

Important schema groups:

- Configuration: `agentrc.schema.json`, mirrored from the runtime config
  schemas.
- Story / signal contracts: `signal-event.schema.json` and related runtime
  envelopes.
- Runtime reports: audit results, CRAP and maintainability reports,
  performance summaries, friction and signal events, and validation
  evidence.

Schema conventions:

- `$schema` references draft 2020-12.
- `$id` is the canonical GitHub blob URL for the file.
- Every property carries a `description`.
- Objects use `additionalProperties: false` unless the contract
  explicitly needs an open extension point.
- Structural schemas do not model `agent::*` labels; wave-runner state is
  separate from structural intent.

---

## Code review providers (pluggable chain)

`runCodeReview()` (invoked from `helpers/deliver-story` and `/mandrel-deliver`'s
review pass, at the depth `review-depth.js` derives) loads its review backend
through a pluggable registry
configured via `delivery.codeReview.providers` — an array of entries iterated
in declaration order. The chain-entry field semantics (`name`, `scopes`,
`optional`, `manualPrompt`, `when`), the fix budget, and the cross-runtime
contract are documented once in
[`docs/configuration.md` § delivery.codeReview](docs/configuration.md#deliverycodereview--provider-chain).

## Feedback loop — verification-results auto-graduation

When a Story (or plan-run) finalize path runs, the retro's actionable routed
proposals can be auto-graduated into follow-up issues, routed by source
classification into the framework or consumer repo. The toggle
(`delivery.feedbackLoop.retroProposals`, default `false` since Story #5341),
the opt-in example, and the idempotency-marker behaviour are documented once
in
[`docs/configuration.md` § delivery.feedbackLoop](docs/configuration.md#deliveryfeedbackloop--retro-auto-graduation-and-the-outcome-record).

## Worktree dependency strategies

When `delivery.worktreeIsolation.enabled` is `true`, each Story runs in its own
worktree under `.worktrees/story-<id>/`, and `nodeModulesStrategy` controls how
`node_modules` is populated there. The strategy trade-offs (`clone` /
`per-worktree` / `symlink` / `pnpm-store`) and the symlink opt-in are
documented once in
[`docs/configuration.md` § delivery.worktreeIsolation](docs/configuration.md#deliveryworktreeisolation--node_modules-strategies).

## Multi-developer coordination

Two operators can drive the same repository at once — for example, two
`/mandrel-deliver <storyId>` runs from separate clones. The framework keeps those
runs from clobbering one another with **two distinct coordination layers**.
They solve different problems and must not be confused:

- **Filesystem locks** (`sweep-lock`) serialise work
  **within a single machine/clone**. They are keyed on local process PIDs
  and live under `.git/` (or a local lockfile path), so they do **not**
  coordinate across clones. See
  [`docs/SDLC.md` § Cross-clone coordination](https://github.com/dsj1984/mandrel/blob/main/docs/SDLC.md#cross-clone-coordination)
  for why.
- **The assignee-as-lease claim** coordinates **across clones** by riding
  the ticket's GitHub `assignees` surface — a substrate every clone can
  see. This is the cross-clone layer, described below.

### Assignee-as-lease claim model

The lease primitive lives in
[`scripts/lib/orchestration/ticket-lease.js`](scripts/lib/orchestration/ticket-lease.js).
Rather than inventing a new state column, the lease rides the ticket's
existing **assignees** field: the single assignee *is* the lease owner.

> **The lease fails closed.** It shipped with a TTL (`delivery.lease.ttlMs`)
> that reclaimed a claim whose owner's heartbeat had gone stale — but the
> `story.heartbeat` emitter was structurally inert and was deleted (A22),
> after which every guard anchored the heartbeat to *now* so **any** foreign
> claim read as live. Story #5006 deleted the TTL, the heartbeat parameter
> and the reclaim branch: a foreign claim now refuses unconditionally, and a
> stranded one is cleared with `--steal`.

The model has four behaviours, all expressed through `acquireLease` /
`releaseLease`:

| Behaviour | When it fires | Outcome |
| --------- | ------------- | ------- |
| **Acquire by self-assign** | The ticket is unassigned. | The operator is written to `assignees`; the run proceeds (`reason: 'unclaimed'`). |
| **Re-affirm a self-held claim** | The operator already holds the lease. | No write; the run proceeds (`reason: 'already-held'`). |
| **Refuse-if-foreign** | A *different* operator holds the lease. | The acquire **fails closed** — the run refuses to start and names the current owner so you know who to coordinate with (`reason: 'held'`). |
| **`--steal` override** | A foreign claim exists and the operator passes `--steal`. | The claim is forcibly transferred (`reason: 'stolen'`). This is the **only** way past a foreign claim. |

On a clean completion the holder **releases** the lease (clears the
assignment), but only when it still holds it — a late release on a ticket
that was since reassigned (e.g. via `--steal`) is a no-op, so it never
yanks the claim back from whoever legitimately took over.

**Where it's wired:**

- **`/mandrel-deliver`** runs each Story through `helpers/deliver-story`, which
  acquires the lease on the **Story** ticket at init and releases it at close
  ([`single-story-lease-guard.js`](scripts/lib/orchestration/single-story-lease-guard.js)).
  A live foreign claim refuses the run; pass `--steal` to override. The Story
  path requires `github.operatorHandle` to be set — without an operator identity
  the lease has no owner to record.
- **`/mandrel-plan`** does not take a planning lease on an Epic ticket. Planning is a
  short authoring pass over Stories; concurrent `/mandrel-plan` runs coordinate
  via ordinary GitHub issue creation, not an Epic lease guard.

---

## Root config vs distributed templates

Three `.agentrc`-shaped files live in this repository and serve different
audiences. Their roles, audiences, and the keys where they legitimately
diverge are documented in
[`docs/configuration.md` § Root dogfood vs distributed templates](docs/configuration.md#root-dogfood-vs-distributed-templates)
— that section is the canonical single home for this table.

---

## Adopting the QA harness

Mandrel ships **three** complementary QA loops, all adopting the `qa-engineer`
persona and all reading the same `qa.*` project contract from `.agentrc.json`
through the single seam
[`resolve-qa-contract.js`](scripts/lib/qa/resolve-qa-contract.js) (a consumer
that has not bound a `qa` block gets a loud, actionable failure — there is no
auto-detection fallback):

- **`/qa-explore <surface>`** — **agent-led** open-ended Plan → Capture →
  Triage sweep of a named surface. SSOT:
  [`workflows/qa-explore.md`](workflows/qa-explore.md).
- **`/qa-assist`** — the **human-led** sibling: a single-observation Intake →
  Enrich → Record loop writing the same ledger contract. SSOT:
  [`workflows/qa-assist.md`](workflows/qa-assist.md).
- **`/qa-run <selector>`** — the **automated complement**: steps a known set of
  Gherkin `.feature` scenarios through the `chrome-devtools` browser MCP into
  structured `F#` findings. SSOT: [`workflows/qa-run.md`](workflows/qa-run.md);
  instrumentation conventions in
  [`skills/stack/qa/qa-harness`](skills/stack/qa/qa-harness/SKILL.md).

All three record observations as a `QaLedgerItem`
([`qa-ledger.schema.json`](schemas/qa-ledger.schema.json)) on a session ledger
under **`temp/qa/<sessionId>.ndjson`** (gitignored scratch under
`project.paths.tempRoot`), then triage each item into a `file` / `defer` /
`dismiss` disposition; every phase transition and ticket-filing write is
operator-gated. Binding the QA contract is **opt-in** — a consumer adopts the
surface in three concrete steps.

### 1. Bind the `qa` block in `.agentrc.json`

Add a top-level `qa` block. It is optional in the schema (so config validation
never breaks a non-QA consumer), but the four core fields are required at run
time by `resolveQaContract`. Copy the reference shape from
[`agentrc-reference.json`](docs/agentrc-reference.json) and adapt the paths:

```jsonc
{
  "qa": {
    "featureRoot": "tests/features",                 // root the selector resolves .feature files against
    "fixturesManifest": "tests/fixtures/personas.json", // persona → seed-data manifest
    "environments": {                                // one entry per deployment target
      "local": {
        "baseUrl": "http://localhost:3000",
        "signInSeam": { "urlTemplate": "/dev/sign-in-as/{persona}" } // dev seam (see step 3)
      },
      "staging": {
        "baseUrl": "https://staging.example.test",
        "allowWrites": false                         // no signInSeam — an honestly seamless target
      }
    },
    "personas": ["admin", "member"],                 // name-only array — the honest shape for a url-template seam
    "consoleAllowlist": ["[HMR]"],                   // optional benign-noise filter (default [])
    "designTokens": "src/styles/tokens.css"          // optional visual-check pointer (default null)
  }
}
```

`featureRoot`, `fixturesManifest`, `environments`, and `personas` are mandatory;
omitting any one makes the resolver throw a field-named error. Within an
environment only `baseUrl` is required — `signInSeam` is optional (see step 3).
`consoleAllowlist` and `designTokens` default to `[]` and `null`.

`personas` accepts **two shapes** (the resolver normalizes both to one
canonical internal map keyed by persona name):

- **Name-only array** (above) — `["admin", "member"]`. The honest shape under a
  `urlTemplate` dev-impersonation seam, where the persona name is the only input
  the harness consumes (substituted into the URL) and no per-persona auth
  material is read. Do **not** fabricate `credentialRef`/`signInSkill` values a
  url-template seam ignores.
- **Object map** — keyed by persona name, each entry carrying per-persona auth
  material (`{ credentialRef }` or `{ signInSkill }`). Use only under a `skill`
  (or credential) seam where that material is genuinely consulted:

  ```jsonc
  "signInSeam": { "skill": "stack/qa/acme-sso" }, // a skill YOU author (see step 3)
  "personas": {
    "admin": { "credentialRef": "QA_ADMIN_CREDENTIAL" }, // stored-credential reference, never an inline secret
    "member": { "signInSkill": "stack/qa/acme-sso-member" } // or a per-persona sign-in skill
  }
  ```

  Both skill ids above are **illustrative names for skills you write** — the
  framework ships no sign-in skill. Step 3 says where they go.

### 2. Author the fixtures manifest

Create the file referenced by `fixturesManifest`. It binds each persona to the
seed data the harness loads before signing that persona in, so scenarios start
from a known state. Every persona named under `qa.personas` should have a
corresponding entry. Keep the manifest free of real secrets — it carries
seed-data shape, not credentials (credentials resolve through `credentialRef`
or a sign-in skill).

### 3. Expose a `signInSeam`

The harness signs in once per persona using a **dev-only seam** — real
credentials are never entered. Expose one of two shapes:

- **`{ urlTemplate }`** — a dev sign-in route where `{persona}` is substituted
  (e.g. `/dev/sign-in-as/{persona}` → `/dev/sign-in-as/admin`); gate it to
  non-production builds. Pair with the name-only `personas` array.
- **`{ skill }`** — when sign-in is multi-step or non-URL, name a skill by its
  tier-relative id (e.g. `stack/qa/acme-sso`) whose `SKILL.md` the harness
  reads. Pair with the object-map `personas` form (per step 1).
- **Omit it entirely** — the honest shape for a target with no sign-in seam at
  all, such as a deployed build whose dev bypass is tree-shaken out. The
  workflows then drive the unauthenticated surface and record the gap rather
  than fabricating a session.

**Where a `{ skill }` seam resolves.** The id is looked up under
`.agents/skills/` (the package payload) and then `.agents/local/skills/` —
the consumer-writable zone. Author your own sign-in skill in the local zone:

```text
.agents/local/skills/stack/qa/acme-sso/SKILL.md   →  id: stack/qa/acme-sso
```

`.agents/local/` is never copied into by `mandrel sync`, never pruned, and
never reported as payload drift by `mandrel doctor`, so a skill you write
there survives every upgrade. It is held to the same bar as a shipped skill —
`validate-skills.js` checks its frontmatter and Policy Capsule, and
`generate-skills-index.js` writes it into its own
`.agents/local/skills/skills.index.json` (never into the shipped manifest,
which must stay byte-identical to the package payload).

A seam naming an id that resolves under neither root is rejected by
`resolveQaEnvironment` when the contract is resolved — not silently carried
until a sweep reaches its sign-in step.

Once these three `qa.*` keys are in place, `/qa-explore <surface>`, `/qa-assist`,
and `/qa-run <selector>` all resolve the contract and operate against the bound
surface. For `/qa-run`, the `chrome-devtools` MCP surface is a host-provided
runtime dependency; when unavailable the harness degrades with a clear error
rather than falling back to a headless runner.
