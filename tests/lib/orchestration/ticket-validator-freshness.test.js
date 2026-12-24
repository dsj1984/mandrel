/**
 * Paths a Story names in its prose. One matcher reads them, whatever their
 * folder or extension, and one absent at base is a warning unless the plan
 * declares it or it is short for a path that exists.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  checkPlanPaths,
  makeBaseTree,
} from '../../../.agents/scripts/lib/orchestration/plan-paths.js';
import { assemblePlanStories } from '../../../.agents/scripts/lib/orchestration/plan-persist/story-ops.js';
import { extractProsePaths } from '../../../.agents/scripts/lib/orchestration/prose-paths.js';
import { serialize } from '../../../.agents/scripts/lib/story-body/story-body.js';

const FILES = [
  'src/present.js',
  '.agents/scripts/lib/gh-exec.js',
  'pkg/.config/tool.json',
];

function story(slug, body, { shape = 'object', ...ticket } = {}) {
  const fields = {
    goal: `Goal of ${slug}.`,
    changes: ['src/present.js'],
    ...body,
  };
  return {
    slug,
    type: 'story',
    title: `Story ${slug}`,
    acceptance: ['it works'],
    verify: ['npm test'],
    ...ticket,
    body: shape === 'string' ? serialize(fields) : fields,
  };
}

function check(tickets, files = FILES) {
  return checkPlanPaths({
    stories: assemblePlanStories(tickets).stories,
    base: makeBaseTree({ ref: 'main', files }),
  });
}

for (const shape of ['object', 'string']) {
  describe(`a path in the prose of a ${shape} body`, () => {
    const missing = 'src/nope/thing.ts';
    const FIELDS = {
      goal: { goal: `Edit ${missing} first.` },
      spec: { spec: `Entry point: \`${missing}\`.` },
      context: { context: `- Mirror \`${missing}\`` },
    };

    for (const [field, body] of Object.entries(FIELDS)) {
      it(`warns when the ${field} names one that is absent`, () => {
        const { warnings, errors } = check([story('s', body, { shape })]);
        assert.deepEqual(errors, []);
        assert.equal(warnings.length, 1);
        assert.match(
          warnings[0],
          /^Story "s" names src\/nope\/thing\.ts, which is absent at main /,
        );
      });
    }

    for (const field of ['acceptance', 'verify']) {
      it(`warns when ${field}[] names one that is absent, and only once`, () => {
        const tickets = [
          story(
            's',
            { spec: `See ${missing}.` },
            { shape, [field]: [`run ${missing}`, `again ${missing}`] },
          ),
        ];
        assert.equal(check(tickets).warnings.length, 1);
      });
    }

    it('says nothing about a present, declared or shortened path', () => {
      const { warnings } = check([
        story(
          'a',
          {
            goal: 'Edit src/present.js and lib/gh-exec.js.',
            spec: 'New: src/new/a.ts (short: new/a.ts), docs/new/deep/x.md, gen/out/y.json. Read notes/plan.md.',
            context: '`pkg/.config` holds the tool settings.',
          },
          { shape },
        ),
        story(
          'b',
          {
            changes: ['src/new/a.ts', 'docs/new', 'gen/**/*.json'],
            references: ['notes/plan.md'],
          },
          { shape },
        ),
      ]);
      assert.deepEqual(
        warnings.filter((w) => w.includes(' names ') && !w.includes('[]')),
        [],
      );
    });
  });
}

it('names the Story that carries the path', () => {
  const { warnings } = check([
    story('one', { goal: 'Touch lib/dropped.js.' }),
    story('two', { goal: 'Touch lib/dropped.js.' }),
  ]);
  assert.deepEqual(
    warnings.map((w) => w.match(/^Story "(\w+)"/)[1]),
    ['one', 'two'],
  );
});

it('does not take a longer name for its ending', () => {
  const { warnings } = check([story('s', { goal: 'Touch lib/exec.js.' })]);
  assert.equal(warnings.length, 1, 'gh-exec.js is not exec.js');
});

describe('extractProsePaths', () => {
  const PATHS = {
    'run `node --test tests/a.test.js`, then a/b.py.': [
      'tests/a.test.js',
      'a/b.py',
    ],
    'app/[slug]/page.tsx app/(auth)/in.tsx app/[[...all]]/x.ts': [
      'app/[slug]/page.tsx',
      'app/(auth)/in.tsx',
      'app/[[...all]]/x.ts',
    ],
    'src/routes/+page.svelte src/routes/$id.tsx': [
      'src/routes/+page.svelte',
      'src/routes/$id.tsx',
    ],
    '[the doc](docs/x.md#part) <a/b.html> --out=c/d.json e/f.go:12': [
      'docs/x.md',
      'a/b.html',
      'c/d.json',
      'e/f.go',
    ],
    './src/a.js ../lib/b.js': ['src/a.js', 'lib/b.js'],
    'conf/app.properties x/y.code-workspace größe/maß.txt': [
      'conf/app.properties',
      'x/y.code-workspace',
      'größe/maß.txt',
    ],
    'a/b.js and a/b.js': ['a/b.js'],
  };
  for (const [text, expected] of Object.entries(PATHS)) {
    it(`finds ${expected.join(' ')}`, () => {
      assert.deepEqual(extractProsePaths(text), expected);
    });
  }

  it('leaves everything that is not a repo path alone', () => {
    for (const text of [
      'https://example.com/library/foo.js',
      '/etc/app/conf.json',
      'git diff origin/main...HEAD',
      'a ratio of 0.5/1.5',
      'tests/**/*.test.js tests/a.test*.js src/{a,b}.js docs/<id>.md',
      'lib/v1.2/nothing and/or feature/branch',
      '$HOME/x.js',
      'npm run lint',
      '',
      undefined,
    ]) {
      assert.deepEqual(extractProsePaths(text), [], String(text));
    }
  });

  it('has no cap', () => {
    const paths = Array.from({ length: 120 }, (_, i) => `src/f${i}.js`);
    assert.deepEqual(extractProsePaths(paths.join(' ')), paths);
  });
});
