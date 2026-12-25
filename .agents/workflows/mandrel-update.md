---
description: >-
  Upgrade Mandrel in a consumer project. Runs `npx mandrel update` (install →
  sync → doctor → changelog), then the three steps that need judgment: update
  the project's own guidance from the printed changelog, relay new opt-ins,
  and commit with the `git add` line the updater prints.
claude-description: Upgrade Mandrel in this project and bring its own docs along.
---

# /mandrel-update

[`mandrel update`](https://github.com/dsj1984/mandrel/blob/main/lib/cli/update.js)
does the mechanical work. This workflow runs it and adds what a command cannot
judge. The version moves only when someone runs the update, majors included:
the changelog is the migration guide.

> **Skills**: `core/gates-and-baselines`, `core/documentation-and-adrs`

## Step 1 — Run the updater

From the folder whose `package.json` lists `mandrel`:

```bash
npx mandrel update --dry-run   # the target version and the steps
npx mandrel update
```

Use the `npx mandrel` form: a project's own install is not on `PATH`. The
updater installs the newest version, runs `mandrel sync` and `mandrel doctor`
from it, and prints the changelog of every version you crossed. `mandrel sync`
copies `.agents/`, applies pending migrations and regenerates the slash
commands, role agents and Codex files. Its output has one line per config key
it moved or removed. Keep the whole output: the next steps read it.

When a command fails, fix what it names and run it again, and **never commit
after a failed run**: the dependency has already moved, so the project is half
upgraded. Once the install itself is through, finish with these two, because a
second update may answer `Already up to date` without repeating them:

```bash
npx mandrel sync
npx mandrel doctor
```

One failure is different: when the output says to install an older version
first, follow the steps it prints instead.

`node .agents/scripts/sync-agentrc.js` is an optional report of config keys
that only repeat a default.

## Step 2 — Update the project's own guidance

Read the printed changelog. For each entry that changes something this project
describes, edit the project's `AGENTS.md` and its own runbooks: renamed flags,
changed exit codes, removed scripts, rules that became stricter. A fresh agent
that reads only those files must produce work the new version accepts.

Do not invent updates. "Nothing to change" is a valid result.

## Step 3 — Relay new opt-ins

The sync output ends with one `📖  Runbook:` line per file in
`.agents/docs/runbooks/`. Read each one the changelog touches and tell the
operator about any opt-in or action it describes. Never enable an opt-in for
them.

### Permission allowlist {#permission-allowlist}

An upgrade can bring scripts that `.claude/settings.json` has never allowed, and
each one prompts during the next delivery. In the same session, run:

```text
/fewer-permission-prompts
```

Review what it proposes before you apply it. Accept narrow, read-only entries.
Reject anything that grants write permissions, network access or destructive
shell commands.

One entry is proposed on every run, whatever the skill returns: when
`delivery.routing.sessionTitles` is on (the default), add
`mcp__ccd_session_mgmt__set_session_title` to `permissions.allow` unless it is
already covered. It only renames the current session
([runbook](../docs/runbooks/session-titles.md#allowing-the-rename-without-a-prompt)).
Then run `npx mandrel doctor` again: its `claude-settings` line names allow
rules that are too broad.

## Step 4 — Commit

Commit only when the last `npx mandrel doctor` reported ready. Run the
`git add` line the updater printed: it names every tracked file the upgrade
changed. Add the files you edited in steps 2 and 3, then commit:

```bash
git commit -m "chore: update mandrel to v<NEW_VERSION>"
```

Put the version range and the changelog entries that matter here in the body.
If the updater warned that the index already had staged changes, check
`git diff --cached --name-only` first, so nothing unrelated rides along.

When the closing line has no `git add`, it says why: everything is already
staged, or git was not available, in which case read `git status` yourself.

## Constraints

- **The updater never stages or commits.** It only reads git.
- **Another package manager.** pnpm and yarn are detected from the lockfile.
  To choose the command yourself, pass
  `--install-cmd "pnpm add -D mandrel@{target}"`.
- **Consumer side only.** Releasing a framework version is the maintainer's
  job.
