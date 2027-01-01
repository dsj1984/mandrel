---
description:
  The unplanned prompt path /mandrel-deliver takes for a free-text prompt. Judges a
  prompt's predicted footprint for risk, authors a receipt Story, then lands it
  the way every Story lands.
---

# Unplanned delivery (the prompt path)

> **A path, not a command.** There is no `/deliver-light` to type. This file is
> reached one way: `/mandrel-deliver "<prompt>"`.

For a genuinely trivial change (a one-file fix, a small addition, a small
amendment) this path skips planning and keeps the rest: one session from the
prompt to the merged PR, with every gate, the review and the PR to `main`
unchanged. It never lands over-scope work silently.

## The one gate, and what it refuses {#one-gate}

There is one gate before the work starts, and it asks one question: do the
paths you expect to touch carry **risk**? Two rules refuse, attended or not,
and nothing waives them:

- **A sensitive path**: any path in the classes `security`, `billing` and `data-migration`
  (`LIGHT_REFUSING_SENSITIVE_CLASSES`), however small or mechanical the change.
- **A migration paired with its consumers.**

Every other sensitive class (`public-api`, `destructive-mutation`,
`deploy-runtime`) proceeds light and still buys the deep review.

**A size you declare about your own request is not a measurement**, so the gate
does not ask for one. Size is enforced where ground truth is available: on the
committed diff, at the handoff
([the limits](deliver-reference.md#light-scope)).

## Procedure

1. **Predict + gate.** Write the title, name the files you expect to create and
   to edit, then run the gate (`--help` documents its flags):

   ```bash
   node .agents/scripts/deliver-light.js --title "<title>" --prompt "<prompt>" \
     --creates <csv> --refactors <csv> [--amends '#<id>']
   ```

   **The title is yours to write**, and it lands for good: as the Story, the
   pull request, the squash commit and the changelog line. State the outcome of
   the change in one line a reader understands without the prompt, opening with
   its conventional type: `fix: give the shared button a visible outline`. Do
   not paste or shorten the prompt; it is kept whole in the Story's goal. The
   limit is 72 characters. A missing or longer title is refused (exit 1) before
   anything is created: write a shorter one and run the gate again.

   `--amends '#<id>'` marks a small change to a delivered Story; it is judged
   like any other prompt. The script adds `amend #<id>:` after the title's type,
   and those words count towards the limit.

   - **`action: "proceed-light"`** → the receipt Story exists: a minimal
     `type::story` that carries the history, the labels and the line
     `<!-- light-receipt -->`. Read `storyId`, apply a non-null `sessionTitle`,
     and go to step 2.
   - **An `escalated` envelope** (exit 2) → § Escalation ends this path.

2. **Deliver the receipt.** Follow [`deliver-story.md`](deliver-story.md) for
   `<storyId>` from Step 0 to the merged PR, with nothing skipped.

3. **When the handoff ends `blocked` with `cause: "light-scope"`**, the diff
   outgrew a limit, touches a refusing class, or could not be read. The branch
   is pushed, the Story is `agent::blocked`, and a `friction` comment gives the
   reasons. Do not run the handoff again and do not land. **Recycle the
   receipt**: run the envelope's `nextCommand` (`/mandrel-plan <storyId>`).
   Tickets mode files properly planned work and closes the receipt as
   superseded. Never leave the receipt open with no successor: its branch,
   worktree and implementation are evidence the plan should read.

## Escalation ends this path {#escalation-is-terminal}

A refused prompt gets a schema-validated `story-deliver-terminal` envelope with
`status: "escalated"`, `storyId: null`, and a `nextCommand` naming the
`/mandrel-plan` invocation that owns the work.

**That envelope IS this session's terminal output for the light path.** There
is no remaining light step, no degraded fallback, and no smaller version of the
work to attempt. An escalated run creates **no receipt Story, no `story-<id>`
branch, and no worktree**, so there is nothing to clean up. Relay the envelope
and end on the closing card with its `nextCommand` as the recommended option.

### Continuing into `/mandrel-plan` {#continuing-into-plan}

You may run the `nextCommand` **in this same session**. When you do, seed it:

- hand `/mandrel-plan` the **original prompt** and the envelope's
  `escalation.reasons` verbatim — they name the risk rule that fired, which is
  planning input;
- say plainly that the light path refused it, so planning starts from "this is
  not small" and does not split the work too little.

**A fresh session is still the safer default** when the work is clearly larger
than the prompt admitted, or when the reasons name a sensitive class you had
not considered.

Why this is allowed, and the measurement that decides whether it stays, is
[ADR `20260917-5344`](https://github.com/dsj1984/mandrel/blob/main/docs/decisions/20260917-5344.md).
