// Unit tier: prompt-conformance for the story-author system prompt.

import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import {
  renderStoriesTemplate,
  STORIES_TEMPLATE_FILENAME,
} from '../../../.agents/scripts/lib/orchestration/plan-context.js';
import { BODY_FORMAT_LINTS } from '../../../.agents/scripts/lib/story-body/body-format-lints.js';
import { parse as parseStoryBody } from '../../../.agents/scripts/lib/story-body/story-body.js';
import {
  renderStoryAuthorCore,
  renderStoryAuthorPrompt,
  renderStorySplitRules,
  ticketsModePromptField,
} from '../../../.agents/scripts/lib/templates/decomposer-prompts.js';

const RETIRED_CORE_STRINGS = [
  'parallelism yield',
  'Hot-file rule',
  'justification letter',
  'bdd-scaffold',
  'Scope verification note',
  'REVIEWABILITY BUDGET',
  'Current state (verified',
  'Intent-then-proxy',
  '(<tier>)',
];

describe('story-author prompt — the N=1 core (Story #5312 AC-2)', () => {
  const prompt = renderStoryAuthorPrompt({ storyCount: 1 });

  test('is the core alone — byte-identical to renderStoryAuthorCore()', () => {
    assert.equal(prompt, renderStoryAuthorCore());
    assert.equal(renderStoryAuthorPrompt(), prompt, 'storyCount defaults to 1');
  });

  test('carries none of the retired directive strings', () => {
    for (const retired of RETIRED_CORE_STRINGS) {
      assert.ok(
        !prompt.includes(retired),
        `core prompt must not contain ${JSON.stringify(retired)}`,
      );
    }
    assert.doesNotMatch(prompt, /reason_to_exist/);
    assert.doesNotMatch(prompt, /`wide`/);
    assert.doesNotMatch(prompt, /manual:<reason>/);
    assert.doesNotMatch(prompt, /maxTickets/);
    assert.doesNotMatch(prompt, /DEFAULT_MODEL_CAPACITY/);
  });

  test('states the outcome, the checks and the constraints, and leaves the method open', () => {
    assert.match(prompt, /the outcome .*the checks .*the constraints/);
    assert.match(prompt, /The deliverer chooses the method/);
    assert.match(prompt, /what is true once the Story lands/);
    assert.match(
      prompt,
      /exact commands or test paths, which the handoff runs/,
    );
    assert.match(prompt, /Mechanical checks .* go here, not in `acceptance/);
  });

  test('fixes a mechanism only for the four named cases', () => {
    assert.match(
      prompt,
      /Fix a mechanism only when\*\* it is a contract other code consumes, a security rule, a data shape or migration, or something an ADR settles\. Otherwise state the constraint and leave the method open/,
    );
  });

  test('defaults to one Story and sizes it on cohesion', () => {
    assert.match(prompt, /Emit exactly one Story by default/);
    assert.match(prompt, /one coherent change with one reason to exist/);
    assert.match(prompt, /never decide a split/);
  });

  test('states the same-file collision rule and its two remedies', () => {
    assert.match(
      prompt,
      /name the same file in `changes\[\]` cannot run at the same time: merge them, or order them with `depends_on`/,
    );
  });

  test('offers no Slicing or Context section, dry run, critic or ceremony profile', () => {
    for (const rendered of [
      prompt,
      renderStorySplitRules(),
      renderStoriesTemplate(),
    ]) {
      assert.doesNotMatch(
        rendered,
        /slicing|## Context|"context"|dry.run|critic|ceremony/i,
      );
    }
  });

  test('says where a reference image goes', () => {
    const spec = prompt.slice(
      prompt.indexOf('### SPEC'),
      prompt.indexOf('### FOOTPRINT'),
    );
    assert.match(spec, /reference image by repo path or issue attachment URL/);
  });

  test('stays at or under 7,000 characters', () => {
    assert.ok(prompt.length <= 7000, `core is ${prompt.length} characters`);
  });

  test('carries no schedule or partition rules', () => {
    assert.doesNotMatch(prompt, /SPLIT RULES/);
    assert.doesNotMatch(prompt, /same-wave/);
    assert.doesNotMatch(prompt, /wave schedule/);
  });

  test('keeps open questions out of a body', () => {
    assert.match(prompt, /Record decisions, never questions/);
    assert.match(prompt, /Research whatever the docs or the code can answer/);
    assert.match(prompt, /Key Assumption.*decision-made-by-default/);
  });
});

describe('story-author prompt — raw-API-era scaffolding retired (Story #5427)', () => {
  const core = renderStoryAuthorCore();

  test('AC-1: the persona, JSON-only output, inline schema and emphasis labels are gone', () => {
    for (const retired of [
      'Senior Project Manager',
      'respond ONLY with a valid JSON array',
      'No prose, no markdown blocks',
      '### OUTPUT FORMAT',
      '### JSON SCHEMA',
      'NO Epic parent ticket',
      'CRITICAL:',
      'IMPORTANT DEPENDENCY RULE',
      'Never stop mid-array',
    ]) {
      assert.ok(
        !core.includes(retired),
        `core must not contain ${JSON.stringify(retired)}`,
      );
    }
  });

  test('names the slug format and every rejecting lint', () => {
    for (const lint of BODY_FORMAT_LINTS) {
      assert.ok(core.includes(`**${lint.id}**`), `core must list ${lint.id}`);
    }
    assert.match(core, /\^\[a-z0-9\]\[a-z0-9-\]\*\$/);
  });
});

describe('story-author prompt — the footprint rules', () => {
  const core = renderStoryAuthorCore();

  test('prefers concrete paths over a glob, which reserves every match', () => {
    assert.match(core, /Prefer concrete paths/);
    assert.match(core, /a glob reserves every path it can match/);
  });

  test('keeps generated files out and removals explicit', () => {
    assert.match(core, /Omit generated files such as baselines/);
    assert.match(
      core,
      /removal is always explicit: `\{"path": "[^"]+", "assumption": "deletes"\}`/,
    );
  });
});

describe('story-author prompt — the N>1 rules (Story #5312 AC-2)', () => {
  const prompt = renderStoryAuthorPrompt({ storyCount: 2 });

  test('a two-Story draft carries the schedule rules and the collision refusal', () => {
    assert.ok(prompt.startsWith(renderStoryAuthorCore()));
    assert.ok(prompt.endsWith(renderStorySplitRules()));
    assert.match(prompt, /SPLIT RULES/);
    assert.match(prompt, /Build the wave schedule/);
    assert.match(prompt, /Every Story must earn its slot/);
    assert.match(prompt, /merges into that sibling/);
    assert.match(prompt, /Persist refuses the whole plan/);
  });

  test('the split rules describe a collision exactly as the predicate does (Story #5596 AC-5)', () => {
    const rules = renderStorySplitRules();
    assert.match(rules, /glob that covers a concrete path the other declares/);
    assert.match(rules, /both declare globs whose static bases overlap/);
  });

  test('the acceptance partition and the risk-isolation criterion are gone (AC-2, AC-5)', () => {
    assert.doesNotMatch(prompt, /ACCEPTANCE PARTITION/);
    assert.doesNotMatch(prompt, /belongs to \*\*exactly one\*\* Story/);
    assert.doesNotMatch(prompt, /risk isolation/i);
  });

  test('the split rules still carry none of the retired strings', () => {
    for (const retired of RETIRED_CORE_STRINGS) {
      assert.ok(
        !prompt.includes(retired),
        `two-Story prompt must not contain ${JSON.stringify(retired)}`,
      );
    }
  });
});

describe('story-author prompt — one-shot authoring surface (AC-5)', () => {
  const prompt = renderStoryAuthorCore();

  test('body accepts either shape and the criteria are authored once', () => {
    assert.match(prompt, /`body` is that structured object, or a markdown/);
    assert.match(
      prompt,
      /`acceptance\[\]` and `verify\[\]` once, at the top level/,
    );
  });

  test('the prompt names the emitted ready-to-fill template file', () => {
    assert.ok(prompt.includes(STORIES_TEMPLATE_FILENAME));
  });
});

describe('story-author prompt — orders only output the parser accepts (#5005)', () => {
  const prompt = renderStoryAuthorCore();

  test('the UI and copy rules point at their contracts instead of restating them (Story #5342)', () => {
    const start = prompt.indexOf('### UI AND COPY WORK');
    assert.ok(start >= 0, 'the pointer section must exist');
    const section = prompt.slice(
      start,
      prompt.indexOf('### PERSIST REFUSES', start),
    );
    assert.match(section, /states the `data-testid` contract in `acceptance/);
    assert.match(section, /\.agents\/skills\/stack\/qa\/playwright\/SKILL\.md/);
    assert.match(section, /docs\/style-guide\.md/);
    // The rule itself is stated once, in the skill — not restated here.
    assert.doesNotMatch(section, /data-testid invariance:/);
  });

  test('no Epic Acceptance Table reference survives anywhere in the prompt', () => {
    assert.doesNotMatch(prompt, /Acceptance Table/i);
    assert.doesNotMatch(prompt, /Epic body/i);
  });
});

describe('renderStoriesTemplate — ready-to-fill authoring skeleton (AC-5)', () => {
  test('renders valid JSON: one Story with the machine-contract fields', () => {
    const parsed = JSON.parse(renderStoriesTemplate());
    assert.ok(Array.isArray(parsed) && parsed.length === 1);
    const [story] = parsed;
    assert.equal(story.type, 'story');
    for (const field of ['slug', 'title', 'body', 'acceptance', 'verify']) {
      assert.ok(field in story, `template must carry ${field}`);
    }
    assert.ok(Array.isArray(story.acceptance) && story.acceptance.length > 0);
    assert.ok(Array.isArray(story.verify) && story.verify.length > 0);
    assert.ok(Array.isArray(story.depends_on));
  });

  test('the structured-object body parses through the canonical story-body parser', () => {
    const [story] = JSON.parse(renderStoriesTemplate());
    assert.equal(typeof story.body, 'object');
    const { body } = parseStoryBody(story.body);
    assert.ok(body.goal.length > 0);
    assert.ok(Array.isArray(body.changes) && body.changes.length === 1);
    // The skeleton's bullet is a bare path — persist derives the
    // assumption, so the parser records none.
    assert.equal(body.changes[0].path, 'path/to/file.ext');
    assert.equal(body.changes[0].assumption, null);
    assert.equal('reason_to_exist' in story.body, false);
  });

  test('the Spec placeholder leaves the method open outside the four cases', () => {
    const [story] = JSON.parse(renderStoriesTemplate());
    assert.match(story.body.spec, /otherwise leave the method open/);
  });

  test('the verify placeholder carries no tier tag', () => {
    const [story] = JSON.parse(renderStoriesTemplate());
    assert.doesNotMatch(
      story.verify[0],
      /\((?:unit|contract|e2e|validate)\)\s*$/,
    );
  });

  test('carries a fillable references slot and no slicing or context field', () => {
    const [story] = JSON.parse(renderStoriesTemplate());
    assert.deepEqual(story.body.references, ['path/to/read-first.ext']);
    assert.equal('slicing' in story.body, false);
    assert.equal('context' in story.body, false);
  });

  test('deterministic — two renders are byte-identical', () => {
    assert.equal(renderStoriesTemplate(), renderStoriesTemplate());
  });
});

describe('tickets-mode addendum (Story #5323)', () => {
  test('binds the author to re-derive acceptance rather than carry it', () => {
    const rules = ticketsModePromptField('tickets').storyTicketsRules;
    assert.match(rules, /TICKETS MODE/);
    assert.match(rules, /evidence, not a template/i);
    assert.match(rules, /Re-derive .*acceptance/i);
    assert.match(rules, /AC-<n>/);
    assert.match(rules, /mechanical checks to `verify\[\]`/);
    assert.match(rules, /drop any tier suffix/i);
  });

  test('is a separate layer — the N=1 core carries none of it', () => {
    const core = renderStoryAuthorCore();
    assert.doesNotMatch(core, /TICKETS MODE/);
    // And composing by story count never pulls it in: the addendum is
    // selected by mode, not by N.
    assert.doesNotMatch(
      renderStoryAuthorPrompt({ storyCount: 1 }),
      /TICKETS MODE/,
    );
    assert.doesNotMatch(
      renderStoryAuthorPrompt({ storyCount: 3 }),
      /TICKETS MODE/,
    );
  });
});
