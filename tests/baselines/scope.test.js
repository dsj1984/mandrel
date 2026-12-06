// Lock the precedence ladder for the unified
// `resolveScope({kind, envScope, envRef})` helper. The check-baselines
// dispatcher calls it exactly once per gate per run; the wrong precedence
// here silently changes which ref every gate compares against.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { resolveScope } from '../../.agents/scripts/lib/baselines/scope.js';

describe('resolveScope — full mode (acceptance)', () => {
  it("env BASELINE_SCOPE='full' returns mode='full', ref=null", () => {
    const r = resolveScope({ kind: 'coverage', envScope: 'full' });
    assert.equal(r.kind, 'coverage');
    assert.equal(r.mode, 'full');
    assert.equal(r.ref, null);
    assert.equal(r.source, 'env:BASELINE_SCOPE=full');
  });

  it('returns a frozen result so callers cannot mutate the resolution', () => {
    const r = resolveScope({ kind: 'crap', envScope: 'full' });
    assert.ok(Object.isFrozen(r));
  });
});

describe('resolveScope — precedence layers', () => {
  it('env BASELINE_REF beats the default', () => {
    const r = resolveScope({ kind: 'bundle-size', envRef: 'origin/main' });
    assert.equal(r.mode, 'diff');
    assert.equal(r.ref, 'origin/main');
    assert.equal(r.source, 'env:BASELINE_REF');
  });

  it('falls back to diff against main when the environment names nothing', () => {
    const r = resolveScope({ kind: 'crap' });
    assert.equal(r.mode, 'diff');
    assert.equal(r.ref, 'main');
    assert.equal(r.source, 'default');
  });
});

describe('resolveScope — the config layer is gone (#5382)', () => {
  it("ignores a configScope='full' — the gateScoping key no longer exists", () => {
    const r = resolveScope({ kind: 'coverage', configScope: 'full' });
    assert.equal(r.mode, 'diff');
    assert.equal(r.ref, 'main');
    assert.equal(r.source, 'default');
  });

  it('ignores a configRef — only the environment can move the ref', () => {
    const r = resolveScope({
      kind: 'maintainability',
      configScope: 'diff',
      configRef: 'epic/1943',
    });
    assert.equal(r.ref, 'main');
    assert.equal(r.source, 'default');
  });
});

describe('resolveScope — missing-ref fallback', () => {
  it("env scope='diff' with no envRef falls back to ref=main", () => {
    const r = resolveScope({ kind: 'coverage', envScope: 'diff' });
    assert.equal(r.mode, 'diff');
    assert.equal(r.ref, 'main');
    assert.equal(r.source, 'env:BASELINE_SCOPE=diff');
  });

  it('treats empty-string ref as missing (not a valid override)', () => {
    const r = resolveScope({ kind: 'crap', envRef: '' });
    assert.equal(r.mode, 'diff');
    assert.equal(r.ref, 'main');
    assert.equal(r.source, 'default');
  });
});

describe('resolveScope — the operator-override layer is gone (#4922)', () => {
  it('does not ship a files Set — no consumer ever read one', () => {
    const r = resolveScope({ kind: 'crap' });
    assert.equal(
      Object.hasOwn(r, 'files'),
      false,
      'resolveScope must not advertise a `files` set: the only reader of a ' +
        'scope-scoped file list is mergeRowsByScope, fed by the refresh ' +
        "service's own resolver",
    );
  });

  it('ignores a cliFlags.fullScope override entirely', () => {
    const r = resolveScope({ kind: 'crap', cliFlags: { fullScope: true } });
    assert.equal(r.mode, 'diff');
    assert.equal(r.ref, 'main');
    assert.equal(r.source, 'default');
  });

  it('ignores a cliFlags.changedSinceRef override entirely', () => {
    const r = resolveScope({
      kind: 'mutation',
      cliFlags: { changedSinceRef: 'epic/1943' },
    });
    assert.equal(r.ref, 'main');
    assert.equal(r.source, 'default');
  });

  it('does not read env values nested under cliFlags', () => {
    // The dispatcher passes envScope/envRef at the top level. A caller
    // still nesting them under cliFlags gets the default, loudly, rather
    // than a silently half-resolved scope.
    const r = resolveScope({
      kind: 'crap',
      cliFlags: { envScope: 'full', envRef: 'origin/main' },
    });
    assert.equal(r.mode, 'diff');
    assert.equal(r.ref, 'main');
    assert.equal(r.source, 'default');
  });
});

describe('resolveScope — input hardening', () => {
  it('coerces missing/blank kind to "unknown"', () => {
    const r = resolveScope({});
    assert.equal(r.kind, 'unknown');
  });

  it('ignores unknown envScope values', () => {
    const r = resolveScope({ kind: 'crap', envScope: 'partial' });
    assert.equal(r.mode, 'diff');
    assert.equal(r.ref, 'main');
    assert.equal(r.source, 'default');
  });
});
