import assert from 'node:assert/strict';
import test from 'node:test';
import { validateAndNormalizeTickets } from '../.agents/scripts/lib/orchestration/ticket-validator.js';
import { serialize } from '../.agents/scripts/lib/story-body/story-body.js';

/**
 * 2-tier ticket hierarchy: the backlog is a flat Story
 * array attached directly to the Epic, with every Story carrying its own
 * inline `acceptance[]` + `verify[]` contract. There is no Feature or
 * Task tier.
 */
function makeStory(slug, extras = {}) {
  return {
    slug,
    type: 'story',
    title: `Story ${slug}`,
    acceptance: ['Observable criterion is met.'],
    verify: ['node --test'],
    ...extras,
  };
}

test('ticket-validator: basic valid backlog', () => {
  const tickets = [
    makeStory('S1', { labels: ['complexity::fast'] }),
    makeStory('S2', { labels: ['complexity::fast'] }),
  ];

  const result = validateAndNormalizeTickets(tickets);
  assert.equal(result.length, 2);
});

test('ticket-validator: fails on a retired Feature ticket', () => {
  assert.throws(
    () =>
      validateAndNormalizeTickets([
        { slug: 'F1', type: 'feature', title: 'Feature 1' },
        makeStory('S1'),
        makeStory('S2'),
      ]),
    /are not Stories/,
  );
});

test('ticket-validator: fails on duplicate slug', () => {
  const tickets = [
    makeStory('S1', { labels: ['complexity::fast'] }),
    makeStory('S1', { title: 'Story 1 duplicate' }),
  ];
  assert.throws(
    () => validateAndNormalizeTickets(tickets),
    /Duplicate slug "S1"/,
  );
});

test('ticket-validator: fails when a Story lacks an inline acceptance contract', () => {
  // A Story with no top-level acceptance[] carries no observable criterion.
  const tickets = [
    {
      slug: 'S1',
      type: 'story',
      title: 'Story with no inline contract',
      labels: ['complexity::fast'],
    },
    makeStory('S2', { title: 'Well-formed story' }),
  ];
  assert.throws(
    () => validateAndNormalizeTickets(tickets),
    /lack an inline acceptance contract/,
  );
});

test('ticket-validator: accepts a 2-tier Story (inline acceptance + verify)', () => {
  const tickets = [
    makeStory('S1', {
      title: '2-tier story',
      labels: ['complexity::fast'],
      acceptance: ['Observable criterion is met.'],
      verify: ['node --test tests/foo.test.js'],
    }),
    makeStory('S2', {
      title: '2-tier story sibling',
      labels: ['complexity::fast'],
      acceptance: ['Another observable criterion is met.'],
      verify: ['node --test tests/bar.test.js'],
    }),
  ];
  const result = validateAndNormalizeTickets(tickets);
  assert.equal(result.length, 2);
});

test('ticket-validator: an empty acceptance[] does not satisfy the contract', () => {
  // An empty `acceptance[]` is still a
  // refusal, and an empty `verify[]` is a warning the dry-run lists.
  const tickets = [
    {
      slug: 'S1',
      type: 'story',
      title: 'Empty arrays',
      acceptance: [],
      verify: [],
    },
    // Valid sibling Story; the inline-contract gate is what fires.
    makeStory('S2', { title: 'Well-formed sibling' }),
  ];
  assert.throws(
    () => validateAndNormalizeTickets(tickets),
    /lack an inline acceptance contract/,
  );
  // A Story with only `acceptance` (no `verify`) is warned about, not
  // refused — the deliverer picks the commands.
  const onlyAcceptance = [
    {
      slug: 'S1',
      type: 'story',
      title: 'Incomplete',
      acceptance: ['Done.'],
    },
    makeStory('S2', { title: 'Well-formed sibling' }),
  ];
  const validated = validateAndNormalizeTickets(onlyAcceptance);
  assert.equal(
    validated.warnings.filter((w) => /lists no verify\[\] entry/.test(w))
      .length,
    1,
  );
});

test('ticket-validator: reports all contract-less stories in one error', () => {
  const tickets = [
    {
      slug: 'S1',
      type: 'story',
      title: 'Empty A',
      labels: ['complexity::fast'],
    },
    {
      slug: 'S2',
      type: 'story',
      title: 'Empty B',
      labels: ['complexity::fast'],
    },
    makeStory('S3', { title: 'Well-formed' }),
  ];
  assert.throws(
    () => validateAndNormalizeTickets(tickets),
    /2 Story\/Stories.*Empty A.*Empty B/s,
  );
});

test('ticket-validator: honors explicit cross-story dependencies', () => {
  const tickets = [
    makeStory('S1', { labels: ['complexity::fast'] }),
    makeStory('S2', {
      labels: ['complexity::fast'],
      depends_on: ['S1'],
    }),
  ];

  const result = validateAndNormalizeTickets(tickets);
  const s2 = result.find((t) => t.slug === 'S2');

  assert.ok(s2.depends_on.includes('S1'), 'Story 2 should depend on Story 1');
});

test('ticket-validator: detects cycles', () => {
  const tickets = [
    makeStory('S1', {
      labels: ['complexity::fast'],
      depends_on: ['S2'],
    }),
    makeStory('S2', {
      labels: ['complexity::fast'],
      depends_on: ['S1'],
    }),
  ];

  assert.throws(
    () => validateAndNormalizeTickets(tickets),
    /Circular dependency detected/,
  );
});

test('ticket-validator: fails fast on unknown depends_on slug', () => {
  const tickets = [
    makeStory('S1', {
      labels: ['complexity::fast'],
      depends_on: ['MISSING'],
    }),
    // Valid sibling Story; the unknown-deps gate is what fires.
    makeStory('S2', { labels: ['complexity::fast'] }),
  ];
  assert.throws(() => validateAndNormalizeTickets(tickets), /unknown slugs/);
});

/**
 * The canonical authoring shape is a **serialized string
 * body** with `acceptance[]` at the ticket's **top level**.
 */

function canonicalStory(slug, { acceptance, body }) {
  return {
    slug,
    type: 'story',
    title: `Story ${slug}`,
    acceptance,
    verify: ['npm test (validate)'],
    body:
      body ??
      serialize({
        goal: `Deliver ${slug}.`,
        changes: [
          {
            path: '.agents/scripts/plan-persist.js',
            assumption: 'refactors-existing',
          },
        ],
      }),
  };
}

test('acceptance items no longer carry a subject-prefix gate (Story #5342)', () => {
  assert.doesNotThrow(() =>
    validateAndNormalizeTickets([
      canonicalStory('S1', {
        acceptance: ["Commit subject begins with 'baseline-refresh:'"],
      }),
    ]),
  );
});

test('an unparseable body fails as a named body error, not a stale path', () => {
  const declaredPath = '.agents/scripts/lib/duplicate-search.js';
  const malformed = [
    '## Goal',
    '',
    'Fix the duplicate search.',
    '',
    '## Changes',
    '',
    `- just a prose bullet about ${declaredPath}`,
    '',
  ].join('\n');

  let caught;
  try {
    validateAndNormalizeTickets([
      canonicalStory('S1', { acceptance: ['It works.'], body: malformed }),
    ]);
  } catch (err) {
    caught = err;
  }

  assert.ok(caught);
  assert.equal(caught.code, 'story-body-unparseable');
  // Names the offending section and entry...
  assert.match(caught.message, /## changes/);
  assert.match(caught.message, /just a prose bullet/);
  // ...and is NOT the misleading stale-path diagnosis.
  assert.doesNotMatch(caught.message, /do not exist at main/);
  assert.equal(caught.violations[0].slug, 'S1');
  assert.equal(caught.violations[0].section, 'changes');
});
