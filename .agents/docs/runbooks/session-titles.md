# Session titles and workflow endings

Plan, deliver, orchestrate, audit and QA runs retitle the host session as they
progress, so an operator with several sessions open can read from the sidebar
alone what each one is working on and what state it is in. Each run asks once
before its first rename and ends on one question card that offers the next
step (§ Ending a workflow).

The glyph is the stage. A ticket's title carries no status word: the circle
fills as the ticket moves through its lifecycle.

| Glyph | Stage |
| --- | --- |
| `○` | planning |
| `◔` | planned, ready to deliver |
| `◑` | delivering (also any in-progress audit, QA or orchestrate run) |
| `◕` | landing: close's gates, review, PR, CI and merge wait |
| `●` | delivered (also a finished audit or QA run) |
| `⊗` | blocked |

No other glyph is ever emitted.

## Building a title

A workflow step names an event; the title itself is built only by
`session-title.js`, never composed inline:

```bash
node .agents/scripts/session-title.js --event deliver --ids 6211
# {"title":"◑ #6211: Session titles name the work: <glyph> <status>…","apply":true}
```

Every title reads `<glyph> <ids>: <summary>`, ids first so a sidebar that
cuts the title on the right keeps them. Audit, QA and orchestrate runs
add one noun after the glyph, because a lens or surface name alone does not say
which workflow is running:

| Event | Input | Title |
| --- | --- | --- |
| `plan-seed` | `--summary` | `○ <summary>` |
| `plan-ticket` | `--ids` | `○ <ids>: <ticket title>` |
| `planned` | `--ids` | `◔ <ids>: <ticket title>` |
| `deliver` | `--ids` | `◑ <ids>: <ticket title>` |
| `deliver-prompt` | `--summary` | `◑ <summary>` |
| `landing` | `--ids` | `◕ <ids>: <ticket title>` |
| `delivered` | `--ids` | `● <ids>: <ticket title>` |
| `blocked` | `--ids` | `⊗ <ids>: <ticket title>` |
| `orchestrate` | none | `◑ Orchestrating` |
| `audit` | `--lens` | `◑ Audit <lens>` |
| `audited` | `--lens` | `● Audit <lens>` |
| `qa` | `--summary` | `◑ QA <summary>` |
| `qa-done` | `--summary` | `● QA <summary>` |

- **Ticket title.** An `--ids` event looks up the first id's ticket title (an
  Epic's own title when the id is an Epic), drops a Conventional-Commit
  `type(scope):` prefix and a trailing `(refs #…)`, and uses the rest as the
  summary. A failed or slow lookup (about 3 seconds) leaves the ids alone —
  `◑ #6211`, with no colon — and never fails the step. With titles disabled no
  lookup runs.
- **Ids.** One to three render `#a #b #c`; more render
  `#<min>–#<max> (<count>)`. The colon follows only when a summary does.
- **Length.** At most 60 characters. Only the summary is cut, at a word
  boundary with `…`; the glyph, any noun and the ids are always whole.

`node .agents/scripts/session-title.js --help` prints the same table.

## Entry envelopes carry the command

**Run any envelope's non-null `sessionTitle`, then apply what it prints
(§ Applying a title).** Each entry script knows its stage and builds the
command itself, through `lib/orchestration/run-session-title.js`, so no
workflow names an event:

| Envelope | Event |
| --- | --- |
| `plan-context.js` digest | `plan-seed` (seed, seed-file), `plan-ticket` (tickets, amends) |
| `plan-persist.js` result | `planned` over the Epic, else the created Stories; null on a dry run |
| `deliver-light.js` gate (`proceed-light`) | `deliver-prompt` |
| `single-story-init.js` | `deliver` over the Story; null on a dry run |
| `single-story-close.js` and `single-story-confirm-merge.js` terminals | `delivered` (landed), `landing` (pending, failed), `blocked` (blocked) over the Story; null when escalated |
| `orchestrate-inventory.js` | `orchestrate` on a run's first sweep only |
| `deliver-run.js` beat | a stage change (below) |

`resolve-stories.js` carries the built title object rather than a command.
With `delivery.routing.sessionTitles: false` every one of these fields is
null. Audit and QA runs have no entry script: their workflows still name the
event.

Close and confirm-merge terminals title only an inline run. In a
`deliver-run.js` run the beat owns the title, so the session running each
close ignores the terminal's `sessionTitle`; otherwise one Story's close would
rename a run of several.

## When the stage changes

The envelopes above carry every stage change; no workflow retitles by hand.

- **Inline run.** Init's envelope titles `deliver`. Each close terminal titles
  its own ending: `landing` while the land is still in flight (`pending`, or
  `failed` and re-run), `delivered` once it lands, `blocked` on a block. A
  `pending` close's `nextCommand` (`single-story-confirm-merge.js`) titles
  the same way, and so does a re-run close after a cleared block.
- **`deliver-run.js` run.** A beat's `sessionTitle` is null unless the stage
  changes, so a run is not renamed every beat: `delivered` and `blocked`
  while they hold, `landing` on the beat that hands back a one-Story close,
  `deliver` once after a block clears. A run of more than one Story stays `◑`
  throughout, because its Stories implement and land at the same time. The
  last emitted event lives in the run directory's `session-title.json`, read
  only to spot the block clearing; a missing or unreadable file reads as no
  prior title.
- **Re-invoking `/mandrel-deliver`** titles `deliver` at the start: the
  `resolve-stories.js` envelope carries that title as `sessionTitle`, or
  `null` when it could not build one.

## Applying a title

1. **Rename only when `apply` is `true`.** With
   `delivery.routing.sessionTitles: false` (set it in `.agentrc.local.json` to
   opt out as one operator) the script prints
   `{"title":null,"apply":false,"reason":"disabled"}` and exits 0: skip the
   rename.
2. **Rename only the top-level session.** A subagent (`story-worker`,
   `acceptance-critic`, an auditor, a critic) never titles: a subagent cannot
   rename the session it runs in. A dispatched session titles itself only
   through the workflow it runs.
3. **Ask once per session, then rename silently.** The first title a
   workflow would apply in a session is asked with the host's question idiom
   ([`instructions.md` § 1.A](../../instructions.md)):
   `Rename this session to "<title>"?` — **Rename (Recommended)** /
   **Keep my title**. The answer holds for the rest of the conversation:
   after a yes every later stage title applies without asking; after a no, no
   workflow in this session renames again. A current title that already opens
   with one of the six glyphs implies a yes. Consent lives in the
   conversation, never on disk. When the first title falls at the end of a
   run (`planned`), fold the ask into the closing question card
   (§ Ending a workflow) instead of a stop of its own.
4. **Load the host's session-title tool, then rename** (§ Which hosts
   title). Both hosts ship it **deferred**: only its name is listed until it
   is loaded, and calling it unloaded fails. A listed-but-unloaded tool is not
   an absent one — load it once per session, then rename. Skip silently only
   when that load finds no such tool.
5. **Never let a rename block the workflow.** A declined or failed rename,
   or a failed load, is ignored: never retried, and it never fails or pauses
   the step that set it.

When the Claude desktop app asks before renaming:

- A title the app generated is replaced without asking.
- A title the operator set by hand needs their approval for the new one;
  declining is a declined rename, so the run carries on under their title.
- Bypass-permissions mode never asks.
- An unattended session, where nobody can approve, declines.

## Ending a workflow

A workflow's final turn ends with **one question card**, never with a
prose "you can now run …" sentence when a next step exists. In order, it
carries:

1. **The pending rename consent**, when this session has not been asked yet
   (§ Applying a title, step 3).
2. **The next actions.** The terminal envelope's `nextActions[]` (each
   `{ label, command }`) become options, the first marked **(Recommended)**,
   plus a **Stop here** option. `plan-persist.js` offers `/mandrel-deliver`
   over the Epic, else the created Stories; a blocked close offers
   `Resume delivery`; an audit offers `/audit-to-stories <report>`. An empty
   `nextActions[]` and no pending consent means no card.

On Claude ask with `AskUserQuestion` (one question per item above). On Codex
ask in plain text: a numbered list, one option per line, alone at the end of
the message. Act on the answer in the same session: a chosen command runs
here. Under runner-set `--yes` nothing asks; the run ends on its envelope.

## When a rename doesn't land

| Symptom | Cause | What happens |
| --- | --- | --- |
| The run finished but the title still says `◑` or `◕` | The envelope's `sessionTitle` was not run | Run it: a close terminal carries the end state of an inline run, a `deliver-run.js` beat that of a run it drives |
| The block was cleared but the title still says `⊗` | No envelope has been read since the block cleared | The next close terminal, or the next `deliver-run.js` beat, carries the new stage |
| The app asked to approve the title | The current title was set by hand | Approve it, or keep your title — a declined rename is ignored |
| An unattended session keeps its old title | Nobody can approve replacing a hand-set title | The app declines; the run carries on |
| The call failed with an unknown tool | The rename tool was called before it was loaded | Load it first (§ Which hosts title) |
| The session was never asked and never renamed | The run ended without the closing question card | End every workflow on the card (§ Ending a workflow) |
| A glyph or shape outside the table above | The title was composed inline | Never compose a title; run the script and apply what it prints |

## Which hosts title

| Host | Titles? | Tool, and how to load it |
| --- | --- | --- |
| Claude desktop app | Yes | `mcp__ccd_session_mgmt__set_session_title` with `session_id: "self"` and `title`; load with `ToolSearch` query `select:mcp__ccd_session_mgmt__set_session_title` |
| Codex desktop app | Yes | `mcp__codex_app__set_thread_title` with `{ title }` (the current thread when `threadId` is omitted), called through the host's tool runner |
| Claude Code CLI | No | No session-title tool; the step skips |
| Codex CLI | No | No thread-title tool; the step skips |
| Claude Code cloud / web sessions | No | No `ccd_session_mgmt` tool is exposed, and a gitignored `.claude/settings.local.json` never reaches the cloud clone, so the session keeps the title it started with |
| Runner-set `--yes` run | No | Nobody is at the keyboard; the step skips |

A cloud session's only title is the one it is given at launch. A desktop
session that starts one names it with the `session-title.js` title for the
work. `mandrel dispatch` to a `claude-cloud` environment cannot: the routine
fire request has no title field, so the session carries the routine's
name.

## Allowing the rename without a prompt

Unless the tool is allowlisted, the desktop app stops each rename on a
permission prompt, so an unattended run waits or the rename is declined. Add
this entry to `permissions.allow` in `.claude/settings.json` (or the
per-operator `.claude/settings.local.json`):

```json
"mcp__ccd_session_mgmt__set_session_title"
```

It is safe to allow: it only renames the current session. The entry removes
only the tool-permission prompt; the approval for replacing a hand-set title
(above) still applies.
`mcp__ccd_session_mgmt__*` or `mcp__ccd_session_mgmt` also covers it, but
allows the server's other tools too. `/mandrel-update` Step 3.6 proposes the
entry, and `mandrel doctor`'s `session-title-allowlist` advisory reports when
titles are on and no settings file allows it.
