import {
  AUTHORING_ALTITUDE_GUIDANCE,
  DELIVERABLE_GRANULARITY_GUIDANCE,
} from '../orchestration/ticket-validator-sizing.js';
import { BODY_FORMAT_LINTS } from '../story-body/body-format-lints.js';

/**
 * The sole source of the story-author system prompt, shipped in the
 * `/mandrel-plan` envelope as `systemPrompts.story` (the N=1 core),
 * `storySplitRules` (read only at N>1) and `storyTicketsRules` (tickets mode
 * only).
 */

export function renderStoryAuthorCore() {
  const { altitude, newFileContract } = AUTHORING_ALTITUDE_GUIDANCE;
  const bodyFormatLintChecklist = BODY_FORMAT_LINTS.map(
    (lint) =>
      `- **${lint.id}** — ${lint.summary} Example: \`${lint.goodExample}\``,
  ).join('\n');
  return `Turn a plan seed into Story tickets for an AI agent to deliver. A Story states three things: the outcome (\`goal\`, \`acceptance[]\`), the checks (\`verify[]\`) and the constraints (\`## Spec\`). The deliverer chooses the method. It cannot ask questions, and the ticket is its whole handoff.

Fill in \`stories.template.json\`, written next to the plan-context envelope. \`body\` is that structured object, or a markdown string with the sections \`## Goal\`, \`## Spec\`, \`## Changes\`, \`## References\` and \`## Non-Goals\`.

### HOW MANY STORIES

**Emit exactly one Story by default.** ${DELIVERABLE_GRANULARITY_GUIDANCE.definition}

Split only when the pieces have near-zero overlap or sit across an architectural seam. Two Stories that name the same file in \`changes[]\` cannot run at the same time: merge them, or order them with \`depends_on\` (the slugs that must land first).

### OUTCOME AND CHECKS

- Author \`acceptance[]\` and \`verify[]\` once, at the top level of the ticket. Persist writes them into the body.
- **acceptance**: what is true once the Story lands. The reviewer judges each item from the diff and the repository. Write as many as the capability has.
- **verify**: exact commands or test paths, which the handoff runs. Mechanical checks such as lint, a grep or a file-exists test go here, not in \`acceptance[]\`.
- ${altitude}

### SPEC

- **Fix a mechanism only when** it is a contract other code consumes, a security rule, a data shape or migration, or something an ADR settles. Otherwise state the constraint and leave the method open.
- Add, briefly, the verified facts the deliverer would otherwise rediscover: entry points, traps, the test to extend. No per-file walkthroughs.
- When how something looks matters, name a reference image by repo path or issue attachment URL. The deliverer compares the running app with it.
- **Record decisions, never questions.** Research whatever the docs or the code can answer. A call only the operator can make becomes a Key Assumption that states the default chosen, marked decision-made-by-default.

### FOOTPRINT

- **changes**: the files the deliverer authors, each a plain path with nothing written beside it. Persist lists the paths that are new at base, where a typo shows. A removal is always explicit: \`{"path": "src/old.js", "assumption": "deletes"}\`.
- Omit generated files such as baselines, indexes and lockfiles. The work regenerates them, and listing one blocks sibling Stories.
- Prefer concrete paths: a glob reserves every path it can match.
- ${newFileContract}
- **references** (optional): files to read before editing that the Story does not change.
- **non_goals** (optional): what the Story does not deliver, when that is not obvious.

### UI AND COPY WORK

- A Story touching UI states the \`data-testid\` contract in \`acceptance[]\`, per \`.agents/skills/stack/qa/playwright/SKILL.md\`.
- A Story touching user-visible copy, brand assets or visual style cites the relevant section of \`docs/style-guide.md\` in \`acceptance[]\` when that file exists.

### PERSIST REFUSES A DRAFT THAT BREAKS THESE

- **slug** — must match \`^[a-z0-9][a-z0-9-]*$\`.
${bodyFormatLintChecklist}`;
}

export function renderStorySplitRules() {
  return `### SPLIT RULES — more than one Story

1. **Build the wave schedule.** A Story runs once everything in its \`depends_on\` has landed. An entry is a sibling slug, or \`#<id>\` for an open Story from an earlier plan.
2. **Every Story must earn its slot.** Either it runs at the same time as a sibling in that schedule, or merging it would join two changes with separate reasons to exist.
3. ${DELIVERABLE_GRANULARITY_GUIDANCE.singleConsumerRule}
4. When most of your Stories name the same file, merge them or re-slice so each Story owns its files.
5. **Persist refuses the whole plan when two same-wave Stories collide**: both name a path, one declares a glob that covers a concrete path the other declares, or both declare globs whose static bases overlap (\`lib/**\` and \`lib/sub/*.js\`).
6. A Story whose \`verify[]\` runs a file a sibling creates must \`depends_on\` that sibling.
7. Each Story carries its own \`## Spec\`. A \`techspec.md\` works only for a single Story.`;
}

/**
 * A `--tickets` seed already arrives in Story shape, and an author reading it
 * as a template carries stale handles and retired suffixes forward; the
 * source is evidence, not a draft.
 */
function renderStoryTicketsRules() {
  return `### TICKETS MODE — the source ticket is evidence, not a template

Take the problem, the constraints and the verifying commands from the source ticket, and re-derive the rest:

- **Re-derive \`acceptance[]\` from the goal.** Do not copy the source's list or its \`AC-<n>:\` handles, and move its mechanical checks to \`verify[]\`.
- Write its verify entries as bare commands: drop any tier suffix such as \`(unit)\` and any \`manual:<reason>\` escape.
- Check its \`## Changes\` paths against the tree as it is now.
- Put the constraints and facts you re-verified in \`## Spec\`, not the source's prose. That includes anything still true in its \`## Slicing\` or \`## Context\`.`;
}

/**
 * @param {{ storyCount?: number }} [args]
 */
export function renderStoryAuthorPrompt({ storyCount = 1 } = {}) {
  const core = renderStoryAuthorCore();
  return storyCount > 1 ? `${core}\n\n${renderStorySplitRules()}` : core;
}

/**
 * Spreadable into `systemPrompts`: present only in tickets mode, since
 * elsewhere it would send the author looking for a source ticket.
 *
 * @returns {{ storyTicketsRules?: string }}
 */
export function ticketsModePromptField(mode) {
  return mode === 'tickets'
    ? { storyTicketsRules: renderStoryTicketsRules() }
    : {};
}
