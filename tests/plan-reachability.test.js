import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { makeBaseTree } from '../.agents/scripts/lib/orchestration/plan-paths.js';
import { assemblePlanStories } from '../.agents/scripts/lib/orchestration/plan-persist/story-ops.js';
import {
  evaluateDraftReachability,
  renderReachabilityOrphans,
} from '../.agents/scripts/lib/orchestration/plan-reachability.js';

const NAV_CONFIG = {
  planning: {
    navigation: {
      routeGlobs: ['pages/**', 'app/**/route.ts'],
      navRegistry: ['nav-registry.ts'],
    },
  },
};

/** At base: one page and the registry. */
const BASE = makeBaseTree({
  ref: 'main',
  files: ['pages/home.tsx', 'src/nav-registry.ts'],
});

function story(slug, { paths = ['lib/util.js'], text = '', ...body } = {}) {
  return {
    slug,
    type: 'story',
    title: `Story ${slug}`,
    acceptance: ['it works'],
    verify: ['npm test'],
    body: { goal: `Deliver ${slug}. ${text}`, changes: paths, ...body },
  };
}

function evaluate(tickets, { config = NAV_CONFIG, base = BASE } = {}) {
  const { stories } = assemblePlanStories(tickets);
  return evaluateDraftReachability({ stories, config, base });
}

describe('evaluateDraftReachability — when it runs', () => {
  it('is a silent no-op when planning.navigation is unconfigured', () => {
    const result = evaluate([story('a', { paths: ['pages/new.tsx'] })], {
      config: {},
    });
    assert.equal(result.status, 'skipped');
    assert.match(result.reasons[0], /No planning\.navigation\.routeGlobs/);
    assert.deepEqual(result.orphans, []);
    assert.equal(result.scanned, 0);
  });

  it('is skipped when the base branch cannot be read', () => {
    const result = evaluate([story('a', { paths: ['pages/new.tsx'] })], {
      base: null,
    });
    assert.equal(result.status, 'skipped');
    assert.match(result.reasons[0], /base branch cannot be read/);
  });

  it('handles an empty set as ok', () => {
    const result = evaluateDraftReachability({
      stories: [],
      config: NAV_CONFIG,
      base: BASE,
    });
    assert.equal(result.status, 'ok');
    assert.equal(result.scanned, 0);
  });
});

describe('evaluateDraftReachability — what adds a page', () => {
  it('flags every Story that adds one with no navigation owner', () => {
    const result = evaluate([
      story('orphan-a', { paths: ['pages/reports.tsx', 'lib/util.js'] }),
      story('orphan-b', { paths: ['./app/billing/route.ts'] }),
      story('clean', { paths: ['lib/other.js'] }),
    ]);
    assert.equal(result.status, 'orphans');
    assert.deepEqual(result.orphans, [
      { story: 'orphan-a', paths: ['pages/reports.tsx'] },
      { story: 'orphan-b', paths: ['app/billing/route.ts'] },
    ]);
  });

  it('passes an edit or a removal of a page, a glob, and a page only read or named', () => {
    const result = evaluate([
      story('edits', { paths: ['pages/home.tsx'] }),
      story('removes', {
        paths: [
          { path: 'pages/home.tsx', assumption: 'deletes' },
          { path: 'pages/gone.tsx', assumption: 'deletes' },
        ],
      }),
      story('globs', { paths: ['pages/**'] }),
      story('reads', {
        references: ['pages/new.tsx'],
        text: 'See `pages/new.tsx`.',
      }),
    ]);
    assert.equal(result.status, 'ok');
    assert.equal(result.scanned, 4);
  });
});

describe('evaluateDraftReachability — what clears it', () => {
  const page = 'pages/reports.tsx';
  const adds = (extra = {}) => story('adds', { paths: [page], ...extra });

  for (const [where, tickets] of Object.entries({
    goal: [adds({ text: 'Link it in src/nav-registry.ts.' })],
    spec: [adds({ spec: 'No menu entry needed (`nav-registry.ts`).' })],
    'changes[]': [adds({ paths: [page, 'src/nav-registry.ts'] })],
    'references[]': [adds({ references: ['src/nav-registry.ts'] })],
    non_goals: [adds({ non_goals: ['An entry in nav-registry.ts'] })],
    'top-level acceptance[]': [
      { ...adds(), acceptance: ['nav-registry.ts lists the page'] },
    ],
    title: [{ ...adds(), title: 'Reports page and nav-registry.ts' }],
  })) {
    it(`naming the registry in ${where}`, () => {
      assert.equal(evaluate(tickets).status, 'ok');
    });
  }

  it('another Story that names both the registry and the page', () => {
    const owner = (extra) =>
      story('nav-owner', { text: 'Edit nav-registry.ts.', ...extra });
    assert.equal(evaluate([adds(), owner()]).status, 'orphans');
    for (const extra of [
      { text: `Edit nav-registry.ts to list ${page}.` },
      { references: [page] },
      { references: ['pages/**'] },
    ]) {
      assert.equal(evaluate([adds(), owner(extra)]).status, 'ok');
    }
    assert.equal(
      evaluate([adds(), story('other', { text: `Mentions ${page}.` })]).status,
      'orphans',
      'a Story that does not name the registry owns nothing',
    );
  });

  it('any one of several registry files', () => {
    const config = {
      planning: {
        navigation: {
          routeGlobs: ['pages/**'],
          navRegistry: ['src/menu.ts', 'src/footer.ts'],
        },
      },
    };
    assert.equal(evaluate([adds()], { config }).status, 'orphans');
    const named = adds({ text: 'Add it to src/footer.ts.' });
    assert.equal(evaluate([named], { config }).status, 'ok');
  });

  it('not a longer file name that merely contains the registry', () => {
    for (const text of ['src/nav-registry.tsx', 'my-nav-registry.ts']) {
      assert.equal(evaluate([adds({ text })]).status, 'orphans', text);
    }
    const text = 'nav-registry.tsx, then nav-registry.ts';
    assert.equal(evaluate([adds({ text })]).status, 'ok');
  });

  it('a generic mention when navRegistry is not configured', () => {
    const config = {
      planning: { navigation: { routeGlobs: ['pages/**'] } },
    };
    assert.equal(evaluate([adds()], { config }).status, 'orphans');
    const named = adds({ text: 'Add the page to the Nav Registry.' });
    assert.equal(evaluate([named], { config }).status, 'ok');
  });
});

describe('renderReachabilityOrphans', () => {
  const render = (config) =>
    renderReachabilityOrphans(
      evaluate([story('orphan-a', { paths: ['pages/reports.tsx'] })], {
        config,
      }),
    );

  it('names the page, the registry, stories.json and every way to pass', () => {
    const message = render(NAV_CONFIG);
    assert.match(message, /SOFT FAILURE — reachability orphans/);
    assert.match(message, /orphan-a: pages\/reports\.tsx/);
    assert.match(message, /Nothing was written to GitHub/);
    assert.match(message, /nav-registry\.ts/);
    assert.match(message, /stories\.json/);
    assert.doesNotMatch(message, /tickets\.json/);
    assert.match(message, /one other Story in the plan/);
    assert.match(message, /needs no menu entry passes too/);
  });

  it('names a registry the check accepts when none is configured', () => {
    const config = { planning: { navigation: { routeGlobs: ['pages/**'] } } };
    assert.match(render(config), /the navigation registry/);
  });
});

describe('evaluateDraftReachability — route glob semantics', () => {
  const isRoute = (glob, path) =>
    evaluate([story('a', { paths: [path] })], {
      config: {
        planning: {
          navigation: { routeGlobs: [glob], navRegistry: ['nav-registry.ts'] },
        },
      },
      base: makeBaseTree({ ref: 'main', files: [] }),
    }).status === 'orphans';

  it('matches a single segment with `*` but not across separators', () => {
    assert.ok(isRoute('pages/*.tsx', 'pages/dashboard.tsx'));
    assert.ok(!isRoute('pages/*.tsx', 'pages/admin/users.tsx'));
  });

  it('matches literal parentheses in a route-group segment', () => {
    assert.ok(isRoute('pages/(group)/*.tsx', 'pages/(group)/a.tsx'));
    assert.ok(!isRoute('pages/(group)/*.tsx', 'pages/group/a.tsx'));
  });

  it('matches bracket and dot-prefixed segments under `**`', () => {
    assert.ok(isRoute('app/**/page.tsx', 'app/blog/[slug]/page.tsx'));
    assert.ok(isRoute('app/**/page.tsx', 'app/.well-known/page.tsx'));
    assert.ok(!isRoute('app/**/page.tsx', 'app/blog/page.ts'));
  });

  it('expands a brace pattern', () => {
    assert.ok(isRoute('pages/*.{ts,tsx}', 'pages/a.ts'));
    assert.ok(isRoute('pages/*.{ts,tsx}', 'pages/a.tsx'));
    assert.ok(!isRoute('pages/*.{ts,tsx}', 'pages/a.js'));
  });

  it('lets `dir/**` match the directory itself', () => {
    assert.ok(isRoute('pages/**', 'pages'));
  });
});
