import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { resolveCrapPreviewIncremental } from '../../.agents/scripts/lib/baselines/crap-preview-incremental.js';
import { GATES_SCHEMA } from '../../.agents/scripts/lib/config/gates/index.js';
import { gateBase } from '../../.agents/scripts/lib/config/gates/shared.js';
import {
  MAINTAINABILITY_GATE_DEFAULTS,
  resolveQuality,
} from '../../.agents/scripts/lib/config/quality.js';
import { Logger } from '../../.agents/scripts/lib/Logger.js';

describe('DEFAULT_MI_FLOORS (Story #2193)', () => {
  it('exposes a `*` component key whose `min` floor is 70', () => {
    const floors = MAINTAINABILITY_GATE_DEFAULTS.floors;
    assert.ok(floors, 'maintainability gate defaults expose a floors object');
    assert.ok(
      Object.hasOwn(floors, '*'),
      'maintainability default floors key on the catch-all `*` component',
    );
    assert.equal(
      floors['*'].min,
      70,
      'default `*` floor pins the `min` axis at 70',
    );
  });

  it('does not key the default floor on the legacy `maintainability` axis', () => {
    const floor = MAINTAINABILITY_GATE_DEFAULTS.floors['*'];
    assert.equal(
      Object.hasOwn(floor, 'maintainability'),
      false,
      'the legacy `maintainability` axis (which never appears in the rollup) is gone',
    );
  });

  it('resolveQuality injects the corrected default when the consumer declares maintainability with empty floors', () => {
    const resolved = resolveQuality({
      gates: {
        maintainability: {
          enabled: true,
          baselinePath: 'baselines/maintainability.json',
          tolerance: { kind: 'absolute', value: 0.5 },
          floors: {},
        },
      },
    });
    assert.deepEqual(resolved.gates.maintainability.floors, {
      '*': { min: 70 },
    });
  });
});

// `gates.crap.incrementalCoverage` is two independent switches.
//
// They are defaulted differently on purpose: `skipWhenUnchanged` is a pure
// saving (the gates score exactly what they scored before, because nothing
// they score moved) while `baselineJoin` loosens what the CRAP gate demands.
// Bundling them under one `enabled` switch is what forced the earlier default
// flip to be reverted, so what these pin is the *independence*, not just the
// values.
describe('floors / components share the component axis (Story #5743)', () => {
  const { floors, components } = gateBase();

  it('documents both keys as component-keyed, never workspace-keyed', () => {
    for (const [key, schema] of Object.entries({ floors, components })) {
      assert.match(schema.description, /Component-keyed/, key);
      assert.doesNotMatch(schema.description, /workspace/i, key);
    }
  });

  it('names each key as one half of the same mapping', () => {
    assert.match(floors.description, /`\{ "<component>":/);
    assert.match(floors.description, /threshold half/);
    assert.match(components.description, /membership half/);
  });
});

describe('gates.crap.incrementalCoverage (Story #5173)', () => {
  const resolveCrap = (userCrap) =>
    resolveQuality({ gates: { crap: userCrap } }).crap.incrementalCoverage;

  it('AC-1: an absent key inherits the saving without the loosening', () => {
    const resolved = resolveQuality({}).crap.incrementalCoverage;
    assert.equal(resolved.skipWhenUnchanged, true);
    assert.equal(resolved.baselineJoin, false);
    assert.equal(resolved.baseRef, null);
  });

  it('AC-1: an empty incrementalCoverage block resolves to the same defaults', () => {
    assert.deepEqual(resolveCrap({ incrementalCoverage: {} }), {
      skipWhenUnchanged: true,
      baselineJoin: false,
      baseRef: null,
    });
  });

  it('AC-2: the removed `enabled: true` alias sets neither switch', () => {
    assert.deepEqual(resolveCrap({ incrementalCoverage: { enabled: true } }), {
      skipWhenUnchanged: true,
      baselineJoin: false,
      baseRef: null,
    });
  });

  it('AC-2: the removed `enabled: false` alias opts out of neither', () => {
    assert.deepEqual(resolveCrap({ incrementalCoverage: { enabled: false } }), {
      skipWhenUnchanged: true,
      baselineJoin: false,
      baseRef: null,
    });
  });

  it('AC-2: an explicit switch still overrides its own axis only', () => {
    assert.deepEqual(
      resolveCrap({ incrementalCoverage: { baselineJoin: true } }),
      { skipWhenUnchanged: true, baselineJoin: true, baseRef: null },
    );
  });

  it('AC-3: the two switches resolve independently', () => {
    assert.deepEqual(
      resolveCrap({
        incrementalCoverage: {
          skipWhenUnchanged: false,
          baselineJoin: true,
          baseRef: 'origin/main',
        },
      }),
      { skipWhenUnchanged: false, baselineJoin: true, baseRef: 'origin/main' },
    );
  });

  it('keeps baseRef null-means-caller-resolves for a blank string', () => {
    assert.equal(
      resolveCrap({ incrementalCoverage: { baseRef: '' } }).baseRef,
      null,
    );
  });

  // AC-3, join half: the CRAP join must read `baselineJoin` and nothing else.
  // A consumer that took the (safe) capture skip has not thereby asked for the
  // (unsafe) baseline-resolved join, so `skipWhenUnchanged` must not switch it
  // on — and must not switch it off either.
  describe('resolveCrapPreviewIncremental reads baselineJoin alone', () => {
    const invoke = (incrementalCoverage) =>
      resolveCrapPreviewIncremental({
        crap: { incrementalCoverage },
        diffRef: 'main',
        cwd: '/repo',
        baselineRows: [{ file: 'a.js', method: 'f', startLine: 1, crap: 3 }],
        getChangedFilesImpl: () => ['a.js'],
      });

    it('stays off under the inherited default (skip on, join off)', () => {
      assert.equal(
        invoke({ skipWhenUnchanged: true, baselineJoin: false, baseRef: null }),
        null,
      );
    });

    it('engages on baselineJoin even when the capture skip is off', () => {
      const ctx = invoke({
        skipWhenUnchanged: false,
        baselineJoin: true,
        baseRef: null,
      });
      assert.ok(ctx, 'expected an incremental join context');
      assert.deepEqual([...ctx.touchedFiles], ['a.js']);
      assert.equal(ctx.baselineRows.length, 1);
    });

    // The ref the caller named now wins, through the one
    // shared `resolveChangedFilesRef` rule; `baseRef` still answers a caller
    // that named none, which is the case the key was added for.
    it('prefers the caller diffRef over its own baseRef', () => {
      const seen = [];
      resolveCrapPreviewIncremental({
        crap: { incrementalCoverage: { baselineJoin: true, baseRef: 'v1' } },
        diffRef: 'main',
        cwd: '/repo',
        baselineRows: [],
        getChangedFilesImpl: (args) => {
          seen.push(args.ref);
          return [];
        },
      });
      assert.deepEqual(seen, ['main']);
    });

    it('falls back to its own baseRef when the caller named no ref', () => {
      const seen = [];
      resolveCrapPreviewIncremental({
        crap: { incrementalCoverage: { baselineJoin: true, baseRef: 'v1' } },
        diffRef: null,
        cwd: '/repo',
        baselineRows: [],
        getChangedFilesImpl: (args) => {
          seen.push(args.ref);
          return [];
        },
      });
      assert.deepEqual(seen, ['v1']);
    });

    it('joins against origin/<baseBranch> when neither names a ref (Story #5962)', () => {
      const seen = [];
      resolveCrapPreviewIncremental({
        crap: { incrementalCoverage: { baselineJoin: true } },
        diffRef: null,
        baseBranch: 'trunk',
        cwd: '/repo',
        baselineRows: [],
        getChangedFilesImpl: (args) => {
          seen.push(args.ref);
          return [];
        },
      });
      assert.deepEqual(seen, ['origin/trunk']);
    });

    it('falls back to full scope when the ref cannot be resolved', () => {
      assert.equal(
        resolveCrapPreviewIncremental({
          crap: { incrementalCoverage: { baselineJoin: true } },
          diffRef: 'main',
          cwd: '/repo',
          baselineRows: [],
          getChangedFilesImpl: () => {
            throw new Error('bad ref');
          },
        }),
        null,
      );
    });
  });
});

describe('gate components key (Story #5672)', () => {
  it('resolves a schema-accepted components map on every gate without an unknown-key warning', (t) => {
    const warn = t.mock.method(Logger, 'warn', () => {});
    const components = { api: ['src/api/**'] };
    const resolved = resolveQuality({
      gates: {
        coverage: { components },
        crap: { components },
        maintainability: { components },
      },
    });
    const unknown = warn.mock.calls.filter((c) =>
      String(c.arguments[0]).includes('Unknown key'),
    );
    assert.deepEqual(unknown, []);
    assert.deepEqual(resolved.gates.coverage.components, components);
    assert.deepEqual(resolved.gates.crap.components, components);
    assert.deepEqual(resolved.gates.maintainability.components, components);
  });
});

describe('the default tolerance', () => {
  const kinds = Object.keys(GATES_SCHEMA.properties);

  it('fills every declared gate with the default its schema publishes', () => {
    const { gates } = resolveQuality({
      gates: Object.fromEntries(kinds.map((kind) => [kind, {}])),
    });
    for (const kind of kinds) {
      const published = GATES_SCHEMA.properties[kind].properties.tolerance;
      assert.ok(published.default, `${kind} publishes a default`);
      assert.deepEqual(gates[kind].tolerance, published.default, kind);
    }
  });

  it('keeps a declared tolerance and never synthesises a gate', () => {
    const tolerance = { kind: 'percent', value: 3 };
    const { gates } = resolveQuality({ gates: { mutation: { tolerance } } });
    assert.deepEqual(gates.mutation.tolerance, tolerance);
    assert.deepEqual(Object.keys(gates), ['mutation']);
  });

  it('keeps the flat tolerance a bare number and carries its kind beside it', () => {
    const tolerance = { kind: 'percent', value: 3 };
    const quality = resolveQuality({
      gates: {
        coverage: { tolerance },
        crap: { tolerance },
        maintainability: { tolerance },
      },
    });
    assert.equal(quality.coverage.tolerance, 3);
    assert.equal(quality.crap.tolerance, 3);
    assert.equal(quality.crap.toleranceKind, 'percent');
    assert.equal(quality.maintainability.toleranceKind, 'percent');
    assert.equal(resolveQuality({}).crap.toleranceKind, 'absolute');
  });
});

describe('the known coverage keys', () => {
  it('reports no key the coverage schema accepts, and still reports a typo', (t) => {
    const warn = t.mock.method(Logger, 'warn', () => {});
    const unknown = () =>
      warn.mock.calls
        .map((c) => String(c.arguments[0]))
        .filter((line) => line.includes('Unknown key'));
    const accepted = Object.keys(GATES_SCHEMA.properties.coverage.properties);
    assert.ok(accepted.includes('newFileMinimum'));
    resolveQuality({
      gates: {
        coverage: Object.fromEntries(accepted.map((key) => [key, undefined])),
      },
    });
    assert.deepEqual(unknown(), []);
    resolveQuality({ gates: { coverage: { newFileMinimun: {} } } });
    assert.match(unknown().join(), /quality\.gates\.coverage\.newFileMinimun/);
  });
});
