/**
 * The path-list repair pass persist runs before judging: a note written beside
 * a path is dropped and reported, on both authoring surfaces and in both
 * lists. A plain path is not a repair, and what names no path, or carries an
 * unknown label, is left for the body-shape validator to refuse.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  renderChangeRepair,
  repairChangeEntries,
} from '../../../.agents/scripts/lib/orchestration/plan-persist/changes-repair.js';
import {
  parse as parseStoryBody,
  StoryBodyParseError,
} from '../../../.agents/scripts/lib/story-body/story-body.js';

const plain = (path) => ({ path, assumption: null });
const removal = (path) => ({ path, assumption: 'deletes' });

function objectStory(changes, references = []) {
  return {
    slug: 'obj',
    type: 'story',
    title: 'Object body',
    body: { goal: 'Goal.', changes, references },
  };
}

function stringStory(changes, references = ['- docs/read.md']) {
  return {
    slug: 'str',
    type: 'story',
    title: 'String body',
    body: [
      '## Goal',
      'Goal.',
      '',
      '## Changes',
      ...changes,
      '',
      '## Acceptance',
      '- src/other.js passes (soon)',
      '',
      '## References',
      ...references,
      '',
      '---',
      'blocked by #12',
      '- src/after-the-footer.js (new)',
    ].join('\n'),
  };
}

/** Each noted entry, and what it reads as. */
const NOTED = [
  ['src/a.js (new)', plain('src/a.js')],
  ['`src/a.js (new file)`', plain('src/a.js')],
  ['`src/a.js` (new)', plain('src/a.js')],
  ['src/a.js — adds the route', plain('src/a.js')],
  ['`src/a.js` — adds the route', plain('src/a.js')],
  ['src/a.js — creates', plain('src/a.js')],
  ['src/a.js — deletes', removal('src/a.js')],
  ['`src/a.js (old)` — deletes', removal('src/a.js')],
  ['src/a.js — deletes, replaced by b.js', removal('src/a.js')],
  ["'src/a.js'", plain('src/a.js')],
  ['app/(group) (new)', plain('app/(group)')],
];

describe('repairChangeEntries — a note beside a path', () => {
  for (const [entry, expected] of NOTED) {
    it(`reads ${entry} as ${expected.path}, in both lists and both shapes`, () => {
      const object = objectStory([entry], [entry]);
      const string = stringStory([`- ${entry}`], [`- ${entry}`]);
      const objectRepairs = repairChangeEntries([object]);
      const stringRepairs = repairChangeEntries([string]);

      assert.deepEqual(object.body.changes, [expected]);
      assert.deepEqual(object.body.references, [expected]);
      const { body } = parseStoryBody(string.body);
      assert.deepEqual(
        [body.changes, body.references],
        [[expected], [expected]],
      );

      const reported = ['changes', 'references'].map((field) => ({
        field,
        from: entry,
        ...expected,
      }));
      assert.deepEqual(
        objectRepairs,
        reported.map((r) => ({ slug: 'obj', ...r })),
      );
      assert.deepEqual(
        stringRepairs,
        reported.map((r) => ({ slug: 'str', ...r })),
      );
    });
  }

  it('strips the note from an object entry and an inline-JSON bullet, keeping a removal', () => {
    const entry = { path: 'src/a.js (gone)', assumption: 'deletes' };
    const object = objectStory([entry, { path: 'src/b.js (new)' }]);
    assert.equal(repairChangeEntries([object]).length, 2);
    assert.deepEqual(object.body.changes, [
      removal('src/a.js'),
      plain('src/b.js'),
    ]);

    const string = stringStory([`- ${JSON.stringify(entry)}`]);
    repairChangeEntries([string]);
    assert.match(string.body, /^- `src\/a\.js` — deletes$/m);
  });

  it('touches only the two path sections', () => {
    const story = stringStory(['- src/a.js (new)', '- src/b.js']);
    const before = story.body;
    repairChangeEntries([story]);
    assert.equal(
      story.body,
      before.replace('- src/a.js (new)', '- `src/a.js`'),
    );
  });

  it('reads top-level lists when the ticket carries no body', () => {
    const ticket = { slug: 'flat', type: 'story', changes: ['src/a.js (new)'] };
    repairChangeEntries([ticket]);
    assert.deepEqual(ticket.changes, [plain('src/a.js')]);
  });
});

describe('repairChangeEntries — what is not a repair', () => {
  const CLEAN = [
    'src/a.js',
    '`src/a.js`',
    'app/(marketing)',
    'app/(marketing)/page.tsx',
    'app/[slug]/page.tsx',
    'src/routes/$id.svelte',
    'Makefile',
    'src/**/*.js',
    '`src/a.js` — deletes',
    '`src/a.js` — creates',
    '`src/a.js` — refactors-existing',
    '`src/a.js` — exists',
    '{"path":"src/a.js","assumption":"exists"}',
  ];
  const REFUSED = [
    '`src/a.js` — delete',
    'src/a.js — removed',
    'tidy up the persist tests',
    '{"path":"src/a.js (x)","assumption":"nope"}',
    '{not json',
  ];

  it('leaves a clean entry as authored', () => {
    for (const entry of CLEAN) {
      const object = objectStory([entry], [entry]);
      const string = stringStory([`- ${entry}`], [`- ${entry}`]);
      const before = string.body;
      assert.deepEqual(repairChangeEntries([object, string]), [], entry);
      assert.deepEqual(object.body.changes, [entry]);
      assert.equal(string.body, before);
      assert.doesNotThrow(() => parseStoryBody(before));
    }
  });

  it('leaves an unknown label and prose for the parser to refuse', () => {
    for (const entry of REFUSED) {
      const story = stringStory([`- ${entry}`]);
      const before = story.body;
      assert.deepEqual(repairChangeEntries([story]), [], entry);
      assert.equal(story.body, before);
      assert.throws(() => parseStoryBody(before), StoryBodyParseError, entry);
    }
    const items = [42, null, { assumption: 'deletes' }, { path: ' (x)' }];
    const story = objectStory([...items]);
    assert.deepEqual(repairChangeEntries([story]), []);
    assert.deepEqual(story.body.changes, items);
  });

  it('ignores non-Story tickets, null entries and a non-array argument', () => {
    const epic = { slug: 'e', type: 'epic', body: { changes: ['x.js (new)'] } };
    assert.deepEqual(repairChangeEntries([epic, null, undefined]), []);
    assert.deepEqual(epic.body.changes, ['x.js (new)']);
    assert.deepEqual(repairChangeEntries(undefined), []);
  });
});

describe('renderChangeRepair', () => {
  it('names the Story, the list, the entry and what it became', () => {
    const [change, reference] = repairChangeEntries([
      objectStory(['src/x.js (old) — deletes'], ['docs/y.md (read first)']),
    ]).map(renderChangeRepair);
    assert.match(
      change,
      /^Story "obj": changes\[\] entry "src\/x\.js \(old\) — deletes" repaired to `src\/x\.js` — deletes /,
    );
    assert.match(
      reference,
      /^Story "obj": references\[\] entry "docs\/y\.md \(read first\)" repaired to `docs\/y\.md` /,
    );
  });
});
