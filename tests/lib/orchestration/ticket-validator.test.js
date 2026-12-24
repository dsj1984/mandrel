import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { validateTickets } from '../../../.agents/scripts/lib/orchestration/plan-persist/persist-helpers.js';
import {
  _internal,
  validateAndNormalizeTickets,
} from '../../../.agents/scripts/lib/orchestration/ticket-validator.js';
import { serialize } from '../../../.agents/scripts/lib/story-body/story-body.js';

function story(slug, title = `Story ${slug}`) {
  return {
    slug,
    type: 'story',
    title,
    acceptance: [`${title} is implemented`],
    verify: ['npm test (unit)'],
    body: {
      goal: `Goal for ${slug}.`,
      changes: [`src/${slug}.js: edit`],
      acceptance: [`${title} is implemented`],
      verify: ['npm test (unit)'],
    },
  };
}

describe('ticket-validator: Stories-only backlog (Story #4041)', () => {
  it('PASSES a backlog containing only Stories', () => {
    const backlog = [story('s1'), story('s2')];
    assert.doesNotThrow(() => validateAndNormalizeTickets(backlog));
  });

  it('REJECTS a backlog carrying a retired Feature ticket', () => {
    const backlog = [
      { slug: 'f1', type: 'feature', title: 'Retired Feature' },
      story('s1'),
      story('s2'),
    ];
    assert.throws(
      () => validateAndNormalizeTickets(backlog),
      /are not Stories/,
    );
  });

  it('REJECTS a backlog carrying a retired Task ticket', () => {
    const backlog = [
      story('s1'),
      { slug: 't1', type: 'task', title: 'Retired Task' },
    ];
    assert.throws(
      () => validateAndNormalizeTickets(backlog),
      /are not Stories/,
    );
  });

  it('names every offending non-Story ticket with slug and type', () => {
    const backlog = [
      { slug: 'f-a', type: 'feature', title: 'Feature A' },
      { slug: 't-b', type: 'task', title: 'Task B' },
      story('s1'),
    ];
    let caught;
    try {
      validateAndNormalizeTickets(backlog);
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, 'expected a throw');
    assert.match(caught.message, /2 ticket\(s\) are not Stories/);
    assert.match(caught.message, /"Feature A" \(f-a, type: feature\)/);
    assert.match(caught.message, /"Task B" \(t-b, type: task\)/);
    assert.match(caught.message, /admits type "story" only/);
  });

  it('REJECTS an empty backlog (at least one Story required)', () => {
    assert.throws(() => validateAndNormalizeTickets([]), /at least one Story/);
  });
});

describe('assertAllTicketsAreStories unit (Story #4041)', () => {
  const { assertAllTicketsAreStories } = _internal;

  it('throws when a non-Story ticket is present', () => {
    const tickets = [{ slug: 'f1', type: 'feature', title: 'F' }, story('s1')];
    assert.throws(
      () =>
        assertAllTicketsAreStories({
          tickets,
          stories: tickets.filter((t) => t.type === 'story'),
        }),
      /are not Stories/,
    );
  });

  it('throws when the backlog has zero Stories', () => {
    assert.throws(
      () => assertAllTicketsAreStories({ tickets: [], stories: [] }),
      /at least one Story/,
    );
  });

  it('does not throw on a Stories-only backlog', () => {
    const tickets = [story('s1'), story('s2')];
    assert.doesNotThrow(() =>
      assertAllTicketsAreStories({ tickets, stories: tickets }),
    );
  });
});

/**
 * Optional per-Story `provenance` shape gate.
 *
 * The field decides which audit identities persist stamps into a Story body.
 * A malformed entry must fail here rather than at the stamper: past assembly,
 * a dropped identity is indistinguishable from a Story that legitimately owns
 * nothing, and the cost lands a whole sweep later when the next audit re-files
 * work this plan already tracked.
 */
describe('ticket-validator: per-Story provenance shape (Story #5045)', () => {
  const SHA = 'a'.repeat(40);

  function withProvenance(provenance) {
    return { ...story('owns-a-finding'), provenance };
  }

  it('accepts a well-formed provenance field', () => {
    const validated = validateAndNormalizeTickets([
      withProvenance({
        fingerprints: [SHA],
        semanticKeys: ['architecture␟lib/owned.js'],
      }),
    ]);
    assert.equal(validated.length, 1);
  });

  it('accepts an absent field — the union fallback is the recall-safe default', () => {
    assert.equal(
      validateAndNormalizeTickets([story('no-provenance')]).length,
      1,
    );
  });

  it('rejects a malformed field and names the offending Story', () => {
    assert.throws(
      () =>
        validateAndNormalizeTickets([
          withProvenance({ fingerprints: ['nope'] }),
        ]),
      /Cross-Validation Failed:.*provenance on "owns-a-finding"/s,
    );
  });

  it('batches every offender in one pass', () => {
    assert.throws(
      () =>
        validateAndNormalizeTickets([
          { ...story('bad-one'), provenance: { fingerprints: 'not-an-array' } },
          {
            ...story('bad-two'),
            provenance: { semanticKeys: ['has,a,comma'] },
          },
        ]),
      /2 Story provenance field\(s\) are malformed/,
    );
  });

  it('the assertion is reachable through _internal for a targeted check', () => {
    assert.throws(
      () =>
        _internal.assertStoryProvenanceShape({
          stories: [{ slug: 'direct', provenance: { unknownKey: [] } }],
        }),
      /unknown field: unknownKey/,
    );
  });
});

describe('ticket-validator: external `#<id>` depends_on refs (Story #5155)', () => {
  it('ACCEPTS a `#<id>` ref that matches no sibling slug', () => {
    // The unknown-slug guard is what would otherwise reject every cross-plan
    // edge: `#4712` names a live issue, and by construction no slug in this
    // backlog will ever equal it.
    const backlog = [{ ...story('s1'), depends_on: ['#4712'] }, story('s2')];
    assert.doesNotThrow(() => validateAndNormalizeTickets(backlog));
  });

  it('still REJECTS a genuine unknown sibling slug alongside an external ref', () => {
    const backlog = [
      { ...story('s1'), depends_on: ['#4712', 'typo-slug'] },
      story('s2'),
    ];
    assert.throws(
      () => validateAndNormalizeTickets(backlog),
      /unknown slugs: .*typo-slug/,
    );
  });

  it('excludes external refs from cycle detection', () => {
    // Two Stories each waiting on the same live blocker is not a cycle; only
    // an edge between nodes IN this run can close one.
    const backlog = [
      { ...story('s1'), depends_on: ['#4712'] },
      { ...story('s2'), depends_on: ['#4712', 's1'] },
    ];
    assert.doesNotThrow(() => validateAndNormalizeTickets(backlog));
  });

  it('still detects a real cycle between siblings', () => {
    const backlog = [
      { ...story('s1'), depends_on: ['s2'] },
      { ...story('s2'), depends_on: ['#4712', 's1'] },
    ];
    assert.throws(
      () => validateAndNormalizeTickets(backlog),
      /Circular dependency/,
    );
  });
});

/**
 * An empty `acceptance[]` leaves a Story with no observable criterion and
 * nothing downstream can recover it, so it stays a refusal. An empty
 * `verify[]` only means the deliverer picks the commands — worth saying on
 * the dry-run, never worth a re-authoring round.
 */
describe('ticket-validator: the inline contract (Story #5342)', () => {
  it('REFUSES a Story with an empty acceptance[]', () => {
    const backlog = [{ ...story('s1'), acceptance: [] }];
    assert.throws(
      () => validateAndNormalizeTickets(backlog),
      /lack an inline acceptance contract/,
    );
  });

  it('ACCEPTS a Story with an empty verify[], warning instead', () => {
    const backlog = [{ ...story('s1'), verify: [] }];
    let validated;
    assert.doesNotThrow(() => {
      validated = validateAndNormalizeTickets(backlog);
    });
    assert.equal(
      validated.warnings.filter((w) => /lists no verify\[\] entry/.test(w))
        .length,
      1,
    );
  });

  it('leaves a Story carrying both halves unwarned', () => {
    const validated = validateAndNormalizeTickets([story('s1')]);
    assert.deepEqual(
      validated.warnings.filter((w) => /verify\[\]/.test(w)),
      [],
    );
  });

  it('no longer scores commit-subject prefixes in acceptance items', () => {
    // The subject-prefix validator and its allowed-types set are gone: the
    // commit-msg hook and normalize-pr-title.js are the enforcement points.
    const backlog = [
      {
        ...story('s1'),
        acceptance: ["Commit subject begins with 'baseline-refresh:'"],
      },
    ];
    assert.doesNotThrow(() => validateAndNormalizeTickets(backlog));
  });
});

describe('ticket-validator: References entries', () => {
  function referencing(references, shape) {
    const fields = {
      goal: 'Name the read-first files.',
      changes: ['src/refs.js'],
      references,
    };
    return {
      slug: 'refs',
      type: 'story',
      title: 'Story refs',
      acceptance: ['refs land'],
      verify: ['npm test'],
      body: shape === 'string' ? serialize(fields) : fields,
    };
  }

  for (const shape of ['object', 'string']) {
    it(`takes a plain path in a ${shape} body without a repair or a warning`, () => {
      const validated = validateTickets([
        referencing(['docs/read-me.md'], shape),
      ]);
      assert.deepEqual(validated.repairs, []);
      assert.deepEqual(validated.warnings, []);
    });
  }

  it('still refuses an entry carrying an unknown label', () => {
    const story = referencing(
      [{ path: 'docs/read-me.md', assumption: 'reads' }],
      'object',
    );
    assert.throws(
      () => validateTickets([story]),
      /body\.references entry must be a path/,
    );
  });
});

describe('ticket-validator: verify[] entries keep their exit status (Story #6071)', () => {
  const { discardsExitStatus } = _internal;
  const withVerify = (...verify) => [{ ...story('s1'), verify }];

  it('REFUSES a loop that breaks on failure, naming the Story, entry and fix (AC-1)', () => {
    const entry =
      'for i in $(seq 10); do pnpm vitest run a.test.ts || break; done';
    assert.throws(
      () => validateTickets(withVerify(entry)),
      (err) =>
        /Cross-Validation Failed/.test(err.message) &&
        err.message.includes(`s1: ${entry}`) &&
        err.message.includes('|| exit 1'),
    );
  });

  for (const entry of [
    'npm test || true',
    'npm test || :',
    'npm test || true; echo ok',
  ]) {
    it(`REFUSES \`${entry}\` (AC-2)`, () => {
      assert.throws(
        () => validateAndNormalizeTickets(withVerify(entry)),
        /s1: .*\|\| (true|:)/,
      );
    });
  }

  it('lists every offending entry across Stories', () => {
    const backlog = [
      { ...story('a'), verify: ['x || continue'] },
      { ...story('b'), verify: ['while true; do y; done', 'z'] },
    ];
    assert.throws(
      () => validateAndNormalizeTickets(backlog),
      (err) =>
        err.message.includes('a: x || continue') &&
        err.message.includes('b: while true; do y; done') &&
        !err.message.includes('b: z'),
    );
  });

  it('PASSES failing exits and the counting idiom (AC-3)', () => {
    const entries = [
      'for i in $(seq 10); do pnpm vitest run a.test.ts || exit 1; done',
      'npm test || exit $?',
      'grep -c x f || echo 0',
    ];
    assert.doesNotThrow(() =>
      validateAndNormalizeTickets(withVerify(...entries)),
    );
  });

  it('ignores matches inside quoted strings', () => {
    assert.equal(discardsExitStatus(`node -e "a || true"`), false);
    assert.equal(discardsExitStatus("echo 'for x in y; do z; done'"), false);
    assert.equal(discardsExitStatus('npm test || trueish'), false);
    assert.equal(discardsExitStatus('(npm test || true)'), true);
  });
});
