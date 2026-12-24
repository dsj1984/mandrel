import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  collectTaskBodyErrors,
  validateTaskBodies,
  validateTaskBodyShape,
} from '../.agents/scripts/lib/orchestration/task-body-validator.js';
import { serialize } from '../.agents/scripts/lib/story-body/story-body.js';

function story(slug, body) {
  return {
    slug,
    type: 'story',
    title: `Story ${slug}`,
    body,
  };
}

const validStoryBody = {
  goal: 'Wire X up to Y per story s1.',
  changes: [{ path: 'src/x.ts', assumption: 'refactors-existing' }],
  acceptance: ['npm run test exits 0'],
  verify: ['npm run test -- src/x.test.ts (unit)'],
};

describe('collectTaskBodyErrors — empty section detection', () => {
  it('passes a fully populated structured body', () => {
    assert.deepEqual(collectTaskBodyErrors([story('t1', validStoryBody)]), []);
  });

  it('rejects empty changes[]', () => {
    const errs = collectTaskBodyErrors([
      story('t1', { ...validStoryBody, changes: [] }),
    ]);
    assert.equal(errs.length, 1);
    assert.match(errs[0], /body\.changes must list at least one bullet/);
  });

  it('rejects empty acceptance[]', () => {
    const errs = collectTaskBodyErrors([
      story('t1', { ...validStoryBody, acceptance: [] }),
    ]);
    assert.equal(errs.length, 1);
    assert.match(errs[0], /acceptance must list at least one criterion/);
  });

  it('no longer scores verify[] at all (Story #5342)', () => {
    // The non-empty check moved to the ticket validator as a warning; this
    // validator is silent on verify either way.
    assert.deepEqual(
      collectTaskBodyErrors([story('t1', { ...validStoryBody, verify: [] })]),
      [],
    );
  });

  it('rejects empty goal string', () => {
    const errs = collectTaskBodyErrors([
      story('t1', { ...validStoryBody, goal: '   ' }),
    ]);
    assert.equal(errs.length, 1);
    assert.match(errs[0], /body\.goal must be a non-empty string/);
  });
});

describe('collectTaskBodyErrors — path-shape and string-bullet rejection', () => {
  it('accepts plain strings, plain objects, removals and old labels', () => {
    for (const entry of [
      'src/x.ts',
      '`src/x.ts`',
      '`src/x.ts` — deletes',
      { path: 'src/x.ts' },
      { path: 'src/x.ts', assumption: 'deletes' },
      { path: 'src/x.ts', assumption: 'creates' },
      { path: 'src/x.ts', assumption: 'exists' },
    ]) {
      const body = { ...validStoryBody, changes: [entry], references: [entry] };
      assert.deepEqual(collectTaskBodyErrors([story('t1', body)]), []);
    }
  });

  it('rejects an entry that names no path, one error per entry', () => {
    const entries = [{ path: '   ', assumption: 'creates' }, 42, null, '  '];
    const errs = collectTaskBodyErrors([
      story('t1', { ...validStoryBody, changes: entries }),
    ]);
    assert.equal(errs.length, entries.length);
    for (const err of errs) {
      assert.match(err, /body\.changes entry must be a path/);
    }
  });

  it('rejects a prose bullet', () => {
    const errs = collectTaskBodyErrors([
      story('t1', { ...validStoryBody, changes: ['clean up the form'] }),
    ]);
    assert.equal(errs.length, 1);
    assert.match(errs[0], /is prose, not a path/);
  });

  it('accepts vague verb when paired with a named target', () => {
    const errs = collectTaskBodyErrors([
      story('t1', {
        ...validStoryBody,
        changes: [
          { path: 'src/components/Form.tsx', assumption: 'refactors-existing' },
        ],
      }),
    ]);
    assert.deepEqual(errs, []);
  });

  it('accepts glob path shapes', () => {
    const errs = collectTaskBodyErrors([
      story('t1', {
        ...validStoryBody,
        changes: [
          { path: 'tests/e2e/*.spec.ts', assumption: 'refactors-existing' },
        ],
      }),
    ]);
    assert.deepEqual(errs, []);
  });
});

describe('collectTaskBodyErrors — body routing (Story #3906)', () => {
  it('skips Story tickets with undefined body', () => {
    assert.deepEqual(collectTaskBodyErrors([story('t1', undefined)]), []);
  });

  it('skips Story tickets with null body', () => {
    assert.deepEqual(collectTaskBodyErrors([story('t1', null)]), []);
  });

  it('skips Story tickets with an empty / whitespace-only string body', () => {
    assert.deepEqual(collectTaskBodyErrors([story('t1', '   ')]), []);
  });

  it('skips Feature tickets regardless of body shape', () => {
    const tickets = [
      { slug: 'f1', type: 'feature', title: 'F', body: 'string is fine' },
      { slug: 'f2', type: 'feature', title: 'F2', body: { weird: true } },
    ];
    assert.deepEqual(collectTaskBodyErrors(tickets), []);
  });

  it('validates Story tickets with structured (object) bodies (2-tier)', () => {
    const tickets = [
      { slug: 's1', type: 'story', title: 'S', body: { weird: true } },
    ];
    const errs = collectTaskBodyErrors(tickets);
    assert.ok(
      errs.length > 0,
      'expected validation errors for a malformed story body',
    );
  });

  it('validates a serialized (string) Story body — the canonical decompose shape', () => {
    const serialized = serialize(validStoryBody);
    assert.deepEqual(collectTaskBodyErrors([story('s1', serialized)]), []);
  });

  it('rejects a legacy unstructured string body (no sections → empty arrays)', () => {
    // A free-text string body with no `## Goal/Changes/Acceptance/Verify`
    // sections parses to empty arrays and now fails the section checks —
    // the skill mandates a serialized structured body end-to-end.
    const errs = collectTaskBodyErrors([
      { slug: 's1', type: 'story', title: 'S', body: 'a plain string body' },
    ]);
    assert.ok(
      errs.some((e) => e.includes('body.changes')),
      `expected a missing-changes error, got: ${JSON.stringify(errs)}`,
    );
  });
});

describe('validateTaskBodies', () => {
  it('throws batched error containing every offending slug', () => {
    const tickets = [
      story('t1', { ...validStoryBody, changes: [] }),
      story('t2', { ...validStoryBody, acceptance: [] }),
    ];
    assert.throws(
      () => validateTaskBodies(tickets),
      /2 story body schema violation\(s\)[\s\S]*t1[\s\S]*t2/,
    );
  });

  it('returns tickets unchanged when clean', () => {
    const tickets = [story('t1', validStoryBody)];
    assert.equal(validateTaskBodies(tickets), tickets);
  });
});

describe('validateTaskBodyShape (predicate)', () => {
  /**
   * Table-driven coverage of every branch in the per-task predicate. The
   * iterating wrapper (`collectTaskBodyErrors`) is already covered above;
   * these rows exercise the predicate directly so each defensive guard
   * has a named row.
   */
  const cases = [
    {
      name: 'happy path: every section populated',
      body: validStoryBody,
      expectErrors: 0,
    },
    {
      name: 'non-object body (number)',
      body: 42,
      expectIncludes: 'body must be an object, got number',
    },
    {
      name: 'goal missing',
      body: { ...validStoryBody, goal: undefined },
      expectIncludes: 'body.goal must be a non-empty string',
    },
    {
      name: 'goal blank',
      body: { ...validStoryBody, goal: '   ' },
      expectIncludes: 'body.goal must be a non-empty string',
    },
    {
      name: 'goal non-string',
      body: { ...validStoryBody, goal: 123 },
      expectIncludes: 'body.goal must be a non-empty string',
    },
    {
      name: 'changes empty array',
      body: { ...validStoryBody, changes: [] },
      expectIncludes: 'body.changes must list at least one bullet',
    },
    {
      name: 'changes not an array',
      body: { ...validStoryBody, changes: 'one bullet' },
      expectIncludes: 'body.changes must list at least one bullet',
    },
    {
      name: 'changes entry with no path',
      body: { ...validStoryBody, changes: [{ assumption: 'creates' }] },
      expectIncludes: 'not a valid PathEntry',
    },
    {
      name: 'changes prose bullet rejected',
      body: {
        ...validStoryBody,
        changes: [
          'clean up things',
          { path: 'src/x.ts', assumption: 'refactors-existing' },
        ],
      },
      expectIncludes: 'is prose, not a path',
    },
    {
      name: 'acceptance empty array',
      body: { ...validStoryBody, acceptance: [] },
      expectIncludes: 'acceptance must list at least one criterion',
    },
    {
      name: 'acceptance not an array',
      body: { ...validStoryBody, acceptance: 'one' },
      expectIncludes: 'acceptance must list at least one criterion',
    },
    {
      // The ticket validator warns on an empty verify[]; this
      // validator no longer scores the field at all.
      name: 'verify empty array is clean here',
      body: { ...validStoryBody, verify: [] },
      expectErrors: 0,
    },
    {
      name: 'a tier-less verify command is clean (Story #5312)',
      body: { ...validStoryBody, verify: ['npm test'] },
      expectErrors: 0,
    },
    {
      name: 'verify entries containing non-strings are tolerated',
      body: { ...validStoryBody, verify: [42, 'npm test (unit)'] },
      expectErrors: 0,
    },
  ];

  for (const tc of cases) {
    it(tc.name, () => {
      const errors = validateTaskBodyShape(story('tX', tc.body));
      if (tc.expectErrors === 0) {
        assert.deepEqual(errors, []);
      } else {
        assert.ok(
          errors.some((e) => e.includes(tc.expectIncludes)),
          `expected errors to include ${JSON.stringify(tc.expectIncludes)}; got: ${JSON.stringify(errors)}`,
        );
      }
    });
  }
});

describe('contract fields resolve from the ticket top level (Story #4541)', () => {
  // The decomposer prompt tells authors to write acceptance[] / verify[]
  // once at top level and OMIT the matching body sections; persist syncs
  // them in at assemble time, which is *after* this validator runs.
  const acceptance = ['persist creates the Story'];
  const verify = ['npm test (unit)'];

  /** The canonical shape: serialized body with no ## Acceptance / ## Verify. */
  function canonicalTicket(overrides = {}) {
    return {
      slug: 'canonical',
      type: 'story',
      title: 'Story canonical',
      acceptance,
      verify,
      body: serialize({
        goal: 'Author the lists once, at top level.',
        changes: [
          {
            path: '.agents/scripts/plan-persist.js',
            assumption: 'refactors-existing',
          },
        ],
      }),
      ...overrides,
    };
  }

  it('validates a body authored without ## Acceptance / ## Verify sections', () => {
    const ticket = canonicalTicket();
    // Guard the fixture: if serialize() starts emitting these sections from
    // an absent field, this test would pass for the wrong reason.
    assert.ok(
      !ticket.body.includes('## Acceptance'),
      'fixture must omit the ## Acceptance section',
    );
    assert.ok(
      !ticket.body.includes('## Verify'),
      'fixture must omit the ## Verify section',
    );
    assert.deepEqual(collectTaskBodyErrors([ticket]), []);
  });

  it('still rejects a Story that carries no acceptance list anywhere', () => {
    const errs = collectTaskBodyErrors([
      canonicalTicket({ acceptance: undefined, verify: undefined }),
    ]);
    // acceptance is the one half this validator still refuses on.
    assert.equal(errs.length, 1);
    assert.ok(errs.some((e) => /acceptance must list at least one/.test(e)));
  });

  it('keeps validating body sections when the author mirrored them', () => {
    // Mirroring stays legal — the body value wins the resolve
    const errs = collectTaskBodyErrors([
      canonicalTicket({
        verify: ['npm test (unit)'],
        body: serialize({
          goal: '',
          changes: [{ path: 'lib/x.js', assumption: 'creates' }],
          acceptance,
          verify: ['npm test'],
        }),
      }),
    ]);
    assert.equal(errs.length, 1);
    assert.match(errs[0], /body\.goal must be a non-empty string/);
  });
});

describe('v2 — optional `## Slicing` slice plan', () => {
  it('validates clean when a Story carries a folded slice plan', () => {
    const withSlicing = {
      ...validStoryBody,
      slicing: '- slice 1: schema\n- slice 2: handler on the schema',
    };
    assert.deepEqual(
      collectTaskBodyErrors([story('s-slice', withSlicing)]),
      [],
    );
  });

  it('validates clean through the serialized (string) body path', () => {
    const md = serialize({
      goal: 'Deliver the widget.',
      slicing: '- slice 1: do it',
      changes: [{ path: 'src/w.ts', assumption: 'creates' }],
      acceptance: ['widget renders'],
      verify: ['npm test (unit)'],
    });
    assert.deepEqual(validateTaskBodyShape(story('s-slice-md', md)), []);
  });
});
