import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  extractStoryPaths,
  resolveNavConfig,
} from '../.agents/scripts/lib/orchestration/plan-navigation.js';

describe('extractStoryPaths', () => {
  it('pulls paths from `## Changes` JSON path descriptors', () => {
    const body =
      '## Changes\n- {"path":"pages/reports.tsx","assumption":"creates"}';
    assert.deepStrictEqual(extractStoryPaths(body), ['pages/reports.tsx']);
  });

  it('returns an empty array for a body with no paths', () => {
    assert.deepStrictEqual(extractStoryPaths('## Goal\nNo files here.'), []);
  });
});

describe('resolveNavConfig', () => {
  it('normalizes string and array forms', () => {
    assert.deepStrictEqual(
      resolveNavConfig({
        planning: {
          navigation: {
            routeGlobs: 'pages/**',
            navRegistry: ['nav-registry.ts', ''],
          },
        },
      }),
      {
        routeGlobs: ['pages/**'],
        navRegistry: ['nav-registry.ts'],
      },
    );
  });

  it('returns empty lists when navigation is absent', () => {
    assert.deepStrictEqual(resolveNavConfig({}), {
      routeGlobs: [],
      navRegistry: [],
    });
  });
});
