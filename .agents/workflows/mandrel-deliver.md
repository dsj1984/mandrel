---
description:
  Unified delivery entry point. Takes Story ids or a plain-language prompt,
  derives which path the work belongs on, and lands it via the single
  deliver-story engine — story-<id> → PR → main.
claude-description: Deliver Story ids or a plain prompt, landing each through a PR to main.
mandatoryReads: [helpers/deliver-story.md]
---

# /mandrel-deliver

Classify the input, then route. Read
[`helpers/deliver-story.md`](helpers/deliver-story.md) for every run: it is how
one Story lands. A run of one Story needs no other file unless a step fails.

## Inputs

Classify what the operator typed **before** anything else:

| Invocation | Shape | Behavior |
| --- | --- | --- |
| `/mandrel-deliver` | bare | List the open `agent::ready` Stories and ask which to deliver. Deliver nothing until answered. |
| `/mandrel-deliver 4712` | ids | One Story, a resume of a blocked one included. |
| `/mandrel-deliver 4712 4713 …` | ids | Several Stories, in the order of their dependency graph. |
| `/mandrel-deliver 4712 - 4716` | ids | A **range**: every id in the inclusive span. |
| `/mandrel-deliver 4700` (a `type::epic`) | ids | The Epic's **open** child Stories. Mixes with Story ids. |
| `/mandrel-deliver add a --json flag to doctor` | prompt | Unplanned work: [`helpers/deliver-light.md`](helpers/deliver-light.md). |

An argument matching `^#?\d+$` is an id, and `^#?\d+\s*[-–—]\s*#?\d+$` an
inclusive range: pass it on as one unspaced token (`4712-4716`), never expanded
by hand ([refusals](helpers/deliver-reference.md#ranges)). Anything else is a
prompt. A **mixed** invocation (ids *and* prose) is **ambiguous, not fatal**:
ask which was meant, or, when the reading is obvious, name the one you inferred
before acting on it. A ticket that is neither `type::story` nor `type::epic` is
a **hard error**.

## Saying what you want

There are no flags to remember. Read the intent, say which flag it fills in,
then act:

| The operator says | You pass |
| --- | --- |
| "I'll merge it myself", "just open the PR" | `--no-wait-merge` to close; the Story rests at `agent::closing` |
| "deliver it anyway", "ignore the blocker" | `--ignore-blockers` to `resolve-stories.js` |
| "take the lease", "steal it" | `--steal` to `single-story-init.js` |

Said nothing? Pass nothing: silence means config, not a literal.

`--yes` is **runner-set, never operator-typed**: cron, `/loop` and headless
dispatch set it to mean *nobody is at the keyboard*. Never add it to an
attended run.

## Procedure

0. **Classify and announce.** State the shape you read. A prompt leaves for
   [`helpers/deliver-light.md`](helpers/deliver-light.md); bare asks; ids go on.
   **Once per run, for ids and a prompt alike** (a bare run: once answered),
   first start the backlog sweep,
   `node .agents/scripts/boot-sweep.js --no-fast-forward`, in the background
   where the host can, otherwise after the run's last close. Never wait for
   it, never let its failure affect the run, and keep the flag. When its
   summary names something (a stalled Story, a branch left for `/clean-git`),
   pass that on to the operator.

1. **Resolve the set.** The dependency graph is discovered, not declared, so
   Stories from different plans can run together:

   ```bash
   node .agents/scripts/resolve-stories.js --ids <id,id,...>
   ```

   An Epic id expands to its open children: **announce it**. **Exit 1** is an
   id that is neither a Story nor an Epic, an Epic with no open children, or an
   edge it cannot read: stop and relay it. **Exit 3** means the only Story in
   the set waits on a blocker that is not done: relay the blockers stderr names
   and ask which of its two commands to run. An unattended run stops there and
   reports. Then apply the envelope's `sessionTitle` (§ Titles).

2. **Route on `stories[]`.**
   - **One Story** (`dispatchMode: "inline"`): you are both worker and
     orchestrator. Walk every step of
     [`helpers/deliver-story.md`](helpers/deliver-story.md) in this session,
     with no `story-worker` spawn.
   - **Several**: read [`helpers/deliver-run.md`](helpers/deliver-run.md) and
     follow it until its run is done. In a Claude Code cloud session, whether
     the ids came from an Epic or a list, each Story can go to a new cloud
     session of its own ([how](helpers/deliver-run.md#cloud)).

3. **Correct what the change invalidated.** If a memory you recalled this
   session is now wrong, fix that entry now and say so in your report. No
   memory substrate: skip. Sweeping the whole pool is
   [`/memory-consolidate`](memory-consolidate.md).

4. **Report.** Give each Story's outcome and the work noticed but left alone;
   file nothing for it.

## Titles and the closing card {#titles}

A script's non-null `sessionTitle` renames this session. Load the host's rename
tool first (`mcp__ccd_session_mgmt__set_session_title` with
`session_id: "self"`; in a cloud session
`mcp__claude-code-remote__set_session_title` with the id `get_session` gives;
on Codex `mcp__codex_app__set_thread_title`); no such tool: skip. Ask once per
session before the first rename, `Rename this session to "<title>"?`, unless
the title already opens with one of `○ ◔ ◑ ◕ ● ⊗`. Never ask under `--yes`, and
never let a rename block the work.

A turn that ends with a non-empty `nextActions[]` ends on one question card:
each action as an option, the first **(Recommended)**, plus **Stop here**.

## Constraints

- **`/mandrel-deliver` never plans.** Planned tickets come from
  [`/mandrel-plan`](mandrel-plan.md). A refused prompt **escalates**: the
  envelope's `nextCommand` owns the work, seeded with `escalation.reasons`.
- **A run ends when every Story landed or an operator owns the block**, never
  at a red check or a conflict this session can fix.
