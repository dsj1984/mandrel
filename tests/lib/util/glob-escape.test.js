import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  escapeGlob,
  globMatcher,
} from '../../../.agents/scripts/lib/util/glob-match.js';

describe('escapeGlob', () => {
  const NAMES = [
    'src/a.js',
    'schema[1].graphql',
    'docs/what?.md',
    'pkg/{a,b}/x*.js',
    '!negated.js',
    'lib/+(plus)/@(at).js',
  ];

  it('gives a pattern that matches exactly the file it was made from', () => {
    for (const name of NAMES) {
      const match = globMatcher([escapeGlob(name)], { dot: true });
      assert.ok(match(name), name);
      for (const other of NAMES.filter((one) => one !== name)) {
        assert.ok(!match(other), `${name} must not cover ${other}`);
      }
    }
  });

  it('does not let a glob-shaped name widen the match', () => {
    const match = globMatcher([escapeGlob('pkg/{a,b}/x*.js')], { dot: true });
    assert.ok(!match('pkg/a/xyz.js'));
    assert.ok(
      !globMatcher([escapeGlob('schema[1].graphql')])('schema1.graphql'),
    );
  });
});
