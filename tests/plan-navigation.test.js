import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { resolveNavConfig } from '../.agents/scripts/lib/orchestration/plan-navigation.js';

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
