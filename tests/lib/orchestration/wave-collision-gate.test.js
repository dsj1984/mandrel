/**
 * A draft of more than one Story with
 * any same-wave colliding pair is refused **before the first `createIssue`**,
 * naming each pair, its colliding paths and the remedy.
 *
 * Two tiers here, both load-bearing:
 *   - the pure refusal (`assertNoWaveCollisions`) — message shape, and the
 *     N=1 exemption that can never trip;
 *   - the wiring (`runPlanPersist --dry-run`) — that the refusal lands ahead
 *     of creation, so a refused draft leaves nothing live. A dry run creates
 *     nothing either way, so the assertion that matters is that the run
 *     *throws* and that a fake provider counting `createIssue` calls stays at
 *     zero on the ordered and single-Story drafts' write paths too.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { runPlanPersist } from '../../../.agents/scripts/lib/orchestration/plan-persist/run-plan-persist.js';
import { assertNoWaveCollisions } from '../../../.agents/scripts/lib/orchestration/plan-persist/wave-collision-gate.js';
import {
  buildWaveTable,
  predictWaveSerialisation,
} from '../../../.agents/scripts/lib/orchestration/plan-persist/wave-serialisation.js';
import { serialize } from '../../../.agents/scripts/lib/story-body/story-body.js';
import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';

/** The path every fixture Story declares — it exists at `main`. */
const SHARED_PATH = 'tests/scripts/plan-persist.flat-stories.test.js';
const OTHER_PATH = 'tests/scripts/plan-persist.reachability.test.js';

/**
 * A Story declaring exactly one `refactors-existing` path.
 *
 * @param {{ path?: string, depends_on?: string[] }} [args]
 */
function ticket(slug, { path = SHARED_PATH, depends_on = [] } = {}) {
  const acceptance = [`${slug} is delivered`];
  const verify = ['npm test'];
  return {
    slug,
    type: 'story',
    title: `Story ${slug}`,
    acceptance,
    verify,
    depends_on,
    body: serialize({
      goal: `Goal of ${slug}.`,
      changes: [{ path, assumption: 'refactors-existing' }],
      acceptance,
      verify,
    }),
  };
}

function countingProvider() {
  const created = [];
  let nextId = 7100;
  return {
    created,
    async createIssue({ title, body, labels }) {
      const id = nextId++;
      created.push({ id, title, body, labels: [...(labels ?? [])] });
      return { id, url: `https://example.test/${id}` };
    },
    async getTicket(id) {
      return { id, state: 'open', labels: [] };
    },
    async listIssuesByLabel() {
      return [];
    },
    async updateTicket() {},
    async getTicketComments() {
      return [];
    },
    async postComment() {
      return { id: 1 };
    },
  };
}

/** Per-test isolated tempRoot so a run's temp sweep stays off the real tree. */
function isolatedConfig() {
  return { project: { paths: { tempRoot: makeTempDir('wave-gate-') } } };
}

/**
 * Run persist over a draft, returning the thrown error (or `null`) plus the
 * provider so the caller can assert on what reached creation.
 */
async function persist(stories) {
  const provider = countingProvider();
  let error = null;
  try {
    await runPlanPersist({
      provider,
      artifacts: { stories },
      config: isolatedConfig(),
      opts: { dryRun: true, skipCleanup: true },
    });
  } catch (err) {
    error = err;
  }
  return { error, provider };
}

/** A footprint-bearing record in the shape `assemblePlanStories` returns. */
function assembled(slug, path = SHARED_PATH) {
  return {
    slug,
    title: slug,
    body: `## Changes\n- \`${path}\` — refactors-existing`,
    bodyObject: { changes: [{ path, assumption: 'refactors-existing' }] },
  };
}

const oneWave = (...slugs) => [
  { wave: 0, stories: slugs.map((slug) => ({ slug, title: slug })) },
];

describe('assertNoWaveCollisions — the refusal (Story #5332 AC-4)', () => {
  it('refuses an N>1 draft, naming the pair, its paths and both remedies', () => {
    assert.throws(
      () =>
        assertNoWaveCollisions(oneWave('alpha', 'beta'), [
          assembled('alpha'),
          assembled('beta'),
        ]),
      (err) => {
        assert.match(err.message, /1 same-wave collision/);
        assert.match(err.message, /"alpha" \+ "beta"/);
        assert.match(
          err.message,
          new RegExp(SHARED_PATH.replace(/\./g, '\\.')),
        );
        assert.match(err.message, /merge each pair/i);
        assert.match(err.message, /depends_on/);
        return true;
      },
    );
  });

  it('reads the footprint an assembled Story carries in bodyObject', () => {
    // The production shape: `storyFootprint` looks for a top-level
    // `changes[]`, so without the reconciliation this gate would see an empty
    // footprint for every real Story and could never fire.
    assert.throws(() =>
      assertNoWaveCollisions(oneWave('alpha', 'beta'), [
        assembled('alpha'),
        assembled('beta'),
      ]),
    );
  });

  it('N=1 can never trip it, whatever the draft declares', () => {
    assert.doesNotThrow(() =>
      assertNoWaveCollisions(oneWave('solo'), [assembled('solo')]),
    );
  });

  it('passes a same-wave pair that declares different paths', () => {
    assert.doesNotThrow(() =>
      assertNoWaveCollisions(oneWave('alpha', 'beta'), [
        assembled('alpha'),
        assembled('beta', OTHER_PATH),
      ]),
    );
  });

  it('reads a runtime record top-level footprint untouched', () => {
    // `resolve-stories.js` records already carry `changes` at the top level —
    // and `files` / `changeset` are the other two shapes `storyFootprint`
    // accepts. None may be shadowed by the `bodyObject` fallback.
    const shapes = [
      { changes: [{ path: SHARED_PATH }] },
      { files: [SHARED_PATH] },
      { changeset: [{ path: SHARED_PATH }] },
    ];
    for (const shape of shapes) {
      assert.throws(
        () =>
          assertNoWaveCollisions(oneWave('alpha', 'beta'), [
            { slug: 'alpha', ...shape },
            { slug: 'beta', ...shape },
          ]),
        /same-wave collision/,
        `the ${Object.keys(shape)[0]} shape must be read as declared`,
      );
    }
  });

  it('tolerates a footprint-free draft and a malformed record', () => {
    // An empty footprint means "no known overlap" by `detectCollision`'s
    // contract, so a Story declaring nothing — or a record that is not an
    // object at all — is never withheld and never crashes the gate.
    assert.doesNotThrow(() =>
      assertNoWaveCollisions(oneWave('alpha', 'beta'), [
        { slug: 'alpha', title: 'alpha' },
        { slug: 'beta', title: 'beta', bodyObject: {} },
      ]),
    );
    assert.doesNotThrow(() => assertNoWaveCollisions([], 'not-an-array'));
  });

  it('names every colliding pair, not just the first', () => {
    const collisions = (() => {
      try {
        assertNoWaveCollisions(oneWave('a', 'b', 'c'), [
          assembled('a'),
          assembled('b'),
          assembled('c'),
        ]);
      } catch (err) {
        return err.message;
      }
      return null;
    })();
    assert.match(collisions, /3 same-wave collision/);
    for (const pair of ['"a" + "b"', '"a" + "c"', '"b" + "c"']) {
      assert.ok(collisions.includes(pair), `must name ${pair}`);
    }
  });

  it('never pairs Stories the wave table puts in different waves', () => {
    const table = [
      { wave: 0, stories: [{ slug: 'early', title: 'early' }] },
      { wave: 1, stories: [{ slug: 'late', title: 'late' }] },
    ];
    assert.doesNotThrow(() =>
      assertNoWaveCollisions(table, [assembled('early'), assembled('late')]),
    );
  });
});

describe('assertNoWaveCollisions — globs and declarers (Story #5596)', () => {
  const declares = (slug, ...files) => ({ slug, changes: files });
  const refusal = (a, b) => {
    try {
      assertNoWaveCollisions(oneWave(a.slug, b.slug), [a, b]);
    } catch (err) {
      return err.message;
    }
    return null;
  };

  it('AC-1: a glob that covers nothing the sibling declares is no collision', () => {
    assert.doesNotThrow(() =>
      assertNoWaveCollisions(oneWave('alpha', 'beta'), [
        declares('alpha', 'supabase/migrations/*_page.sql'),
        declares('beta', 'GATEKEEPER/app.ts'),
      ]),
    );
  });

  it('AC-2: a covering glob is refused and names its sole declarer', () => {
    const message = refusal(
      declares('alpha', 'lib/**'),
      declares('beta', 'lib/x.js'),
    );
    assert.ok(message, 'a covering glob must still be refused');
    assert.match(
      message,
      /"alpha" declares glob `lib\/\*\*`, which covers a path "beta" declares/,
    );
    assert.doesNotMatch(message, /both declare/);
  });

  it('names the sibling when the glob sits on the second Story', () => {
    const message = refusal(
      declares('alpha', 'lib/x.js'),
      declares('beta', 'lib/**'),
    );
    assert.match(
      message,
      /"beta" declares glob `lib\/\*\*`, which covers a path "alpha" declares/,
    );
  });

  it('AC-3: overlapping glob bases are refused once, disjoint ones persist', () => {
    const message = refusal(
      declares('alpha', 'lib/**'),
      declares('beta', 'lib/sub/*.js'),
    );
    assert.match(
      message,
      /"alpha" declares glob `lib\/\*\*`, which may overlap "beta"'s glob `lib\/sub\/\*\.js`/,
    );
    assert.equal(message.match(/may overlap/g).length, 1);
    assert.doesNotThrow(() =>
      assertNoWaveCollisions(oneWave('alpha', 'beta'), [
        declares('alpha', 'lib/**'),
        declares('beta', 'docs/*.md'),
      ]),
    );
  });

  it('a shared concrete path still reads as both declaring it', () => {
    const message = refusal(
      declares('alpha', SHARED_PATH),
      declares('beta', SHARED_PATH),
    );
    assert.match(message, /"alpha" \+ "beta" both declare/);
  });
});

describe('buildWaveTable', () => {
  it('groups Stories by dependency depth, titles falling back to the slug', () => {
    assert.deepEqual(
      buildWaveTable([
        { slug: 'leaf', title: 'Leaf', depends_on: ['base'] },
        { slug: 'base', title: 'Base' },
        { slug: 'other' },
      ]),
      [
        {
          wave: 0,
          stories: [
            { slug: 'base', title: 'Base' },
            { slug: 'other', title: 'other' },
          ],
        },
        { wave: 1, stories: [{ slug: 'leaf', title: 'Leaf' }] },
      ],
    );
  });

  it('is empty for no Stories or a non-array', () => {
    assert.deepEqual(buildWaveTable([]), []);
    assert.deepEqual(buildWaveTable(null), []);
  });
});

describe('predictWaveSerialisation (Story #5265, narrowed by #5313)', () => {
  const declaring = (slug, shared) => ({
    slug,
    changes: [{ path: `lib/${slug}.js` }, { path: shared }],
  });
  const withVerify = (slug, gate) => ({
    slug,
    changes: [{ path: `lib/${slug}.js` }],
    body: `## Verify\n- node ${gate} (validate)`,
  });
  const gate = '.agents/scripts/check-baselines.js';

  it('names every same-wave pair the dispatcher would withhold, and no other', () => {
    const collisions = predictWaveSerialisation(
      oneWave('alpha', 'beta', 'gamma'),
      [
        declaring('alpha', 'baselines/crap.json'),
        declaring('beta', 'baselines/crap.json'),
        withVerify('gamma', gate),
      ],
    );
    assert.equal(collisions.length, 1);
    assert.deepEqual(collisions[0].slugs, ['alpha', 'beta']);
    assert.deepEqual(collisions[0].paths, ['baselines/crap.json']);
    assert.equal(collisions[0].source, 'declared-overlap');
    assert.equal('attribution' in collisions[0], false);
  });

  it('a shared ## Verify gate predicts no serialisation', () => {
    assert.deepEqual(
      predictWaveSerialisation(oneWave('alpha', 'beta'), [
        withVerify('alpha', gate),
        withVerify('beta', gate),
      ]),
      [],
    );
  });

  it('never pairs Stories from different waves', () => {
    assert.deepEqual(
      predictWaveSerialisation(
        [
          { wave: 0, stories: [{ slug: 'early' }] },
          { wave: 1, stories: [{ slug: 'late' }] },
        ],
        [declaring('early', 'lib/s.js'), declaring('late', 'lib/s.js')],
      ),
      [],
    );
  });

  it('tolerates a wave naming a slug the story set does not carry, and no table', () => {
    assert.deepEqual(
      predictWaveSerialisation(oneWave('alpha', 'ghost'), [
        declaring('alpha', 'lib/s.js'),
      ]),
      [],
    );
    assert.deepEqual(predictWaveSerialisation(null, null), []);
  });
});

describe('runPlanPersist — the gate runs before the first create (AC-4)', () => {
  it('refuses two same-wave siblings that both declare one path', async () => {
    const { error, provider } = await persist([
      ticket('alpha'),
      ticket('beta'),
    ]);
    assert.ok(error, 'a colliding two-Story draft must be refused');
    assert.match(error.message, /same-wave collision/);
    assert.match(error.message, /"alpha" \+ "beta"/);
    assert.equal(
      provider.created.length,
      0,
      'nothing may reach createIssue on a refused draft',
    );
  });

  it('persists the same pair cleanly once depends_on orders it', async () => {
    const { error } = await persist([
      ticket('alpha'),
      ticket('beta', { depends_on: ['alpha'] }),
    ]);
    assert.equal(
      error,
      null,
      `an ordered pair must persist: ${error?.message ?? ''}`,
    );
  });

  it('persists two siblings that declare different paths', async () => {
    const { error } = await persist([
      ticket('alpha'),
      ticket('beta', { path: OTHER_PATH }),
    ]);
    assert.equal(
      error,
      null,
      `a non-colliding pair must persist: ${error?.message ?? ''}`,
    );
  });

  it('persists a single-Story draft', async () => {
    const { error } = await persist([ticket('solo')]);
    assert.equal(
      error,
      null,
      `the default-single path must persist: ${error?.message ?? ''}`,
    );
  });
});
