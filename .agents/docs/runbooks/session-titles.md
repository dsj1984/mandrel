# Session titles and workflow endings

Plan, deliver, orchestrate, audit and QA runs title the host session, so the
sidebar shows what each session works on and its stage. The glyph is the
stage:

| Glyph | Stage |
| --- | --- |
| `○` | planning |
| `◔` | planned, ready to deliver |
| `◑` | delivering (also any in-progress audit, QA or orchestrate run) |
| `◕` | landing: close's branch check, review, PR, CI and merge wait |
| `●` | delivered (also a finished audit or QA run) |
| `⊗` | blocked: an operator must act. A block the session fixes itself stays at its stage |

Ids follow the glyph, then the first ticket's title. A session on one Epic
reads `<glyph> Epic #<id>: <Epic title>` from plan to delivered.

## Applying a title

**A script's `sessionTitle` is `{ "title": "...", "apply": true }` or `null`.
Apply one that is not null and is not the title the session already has.**
Never compose or edit a title. Audit and QA runs have no entry script: their
workflows name the `session-title.js` command that prints the same object
(`node .agents/scripts/session-title.js --help`), where `"apply": false` means
skip.

- **A cleared block retitles.** `update-ticket-state.js` prints the title for
  the state it set. Move a Story out of `agent::blocked` as soon as the blocker
  is answered and apply that title, before going on.
- **Top-level session only.** A subagent never renames. The session driving a
  `deliver-run.js` run takes its titles from the beat, not from each Story's
  close.
- **Ask once per session, then rename silently.** Ask before the first rename
  with the host's question idiom
  ([`instructions.md` § 1.A](../../instructions.md)):
  `Rename this session to "<title>"?` — **Rename (Recommended)** /
  **Keep my title**. The answer holds for the rest of the conversation. A
  current title that already opens with one of the six glyphs implies a yes.
  When the first title falls at the end of a run, fold the ask into the
  closing question card (§ Ending a workflow).
- **Load the rename tool before calling it** (§ Which hosts title). Hosts list
  it by name only, and calling it unloaded fails. Skip silently only when the
  load finds no such tool.
- **Never let a rename block the work.** A declined or failed rename or load is
  ignored and never retried.

To opt out, set `delivery.routing.sessionTitles: false`, in
`.agentrc.local.json` for one operator.

## Ending a workflow

A workflow's final turn ends with **one question card**, never with a prose
"you can now run …" sentence. In order, it carries:

1. **The pending rename ask**, when this session has not been asked yet.
2. **The next actions.** Each `nextActions[]` entry (`{ label, command }`)
   becomes an option, the first marked **(Recommended)**, plus a **Stop here**
   option. An audit offers `/audit-to-stories <report>`.

With neither, there is no card. On Claude ask with `AskUserQuestion`, one
question per item. On Codex ask in plain text: a numbered list, alone at the
end of the message. A chosen command runs in this session. Under runner-set
`--yes` nothing asks; the run ends on its envelope.

## Which hosts title

Look at the tools this session lists, loaded or deferred:

| Host | Tool, and how to call it |
| --- | --- |
| Claude desktop app | `mcp__ccd_session_mgmt__set_session_title` with `session_id: "self"` and `title`; load with `ToolSearch` query `select:mcp__ccd_session_mgmt__set_session_title` |
| Claude Code cloud session that lists `mcp__claude-code-remote__set_session_title` | Load it and `mcp__claude-code-remote__get_session` with `ToolSearch`. Call `get_session` without arguments for this session's id, then `set_session_title` with that `session_id` and `title` |
| Codex desktop app | `mcp__codex_app__set_thread_title` with `{ title }` (the current thread when `threadId` is omitted), called through the host's tool runner |
| Any session that lists none of these, such as a CLI | Skip the rename |
| Runner-set `--yes` run | Skip the rename: nobody is there to ask |

## Allowing the rename without a prompt

Unless the tool is allowlisted, the Claude desktop app stops each rename on a
permission prompt. Add this entry to `permissions.allow` in
`.claude/settings.json` (or the per-operator `.claude/settings.local.json`):

```json
"mcp__ccd_session_mgmt__set_session_title"
```

It is safe to allow: it only renames the current session. The app still asks
before it replaces a title the operator set by hand; declining is a declined
rename. `/mandrel-update` proposes the entry, and `mandrel doctor`'s
`session-title-allowlist` advisory reports when titles are on and no settings
file allows it.
