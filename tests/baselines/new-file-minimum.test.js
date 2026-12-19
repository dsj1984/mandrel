import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { EXIT_CONFIG } from '../../.agents/scripts/lib/baselines/exit-codes.js';
import { compare } from '../../.agents/scripts/lib/baselines/kinds/coverage.js';
import {
  resolveNewFileMinimum,
  unknownNewFileMinimumIds,
} from '../../.agents/scripts/lib/baselines/new-file-minimum.js';
import { getAgentrcValidator } from '../../.agents/scripts/lib/config-settings-schema.js';
import { evaluateCompare } from '../../.agents/scripts/lib/orchestration/check-baselines/phases/compare.js';

const FLOOR = { lines: 97, branches: 92, functions: 97 };
const STAR = { lines: 85, branches: 75, functions: 85 };
const CRITICAL = { lines: 98, branches: 95, functions: 98 };
const AUTH = { lines: 99, branches: 99, functions: 99 };

const gate = (extra = {}) => ({ floors: { '*': FLOOR }, ...extra });
const row = (path, pct) => ({
  path,
  lines: pct,
  branches: pct,
  functions: pct,
});

describe('resolveNewFileMinimum', () => {
  it('falls back to floors["*"] when newFileMinimum is absent', () => {
    assert.deepEqual(resolveNewFileMinimum(gate())('src/a.js'), FLOOR);
  });

  it('returns null with neither newFileMinimum nor a * floor', () => {
    assert.equal(resolveNewFileMinimum({})('src/a.js'), null);
  });

  it('prefers newFileMinimum["*"] over floors["*"]', () => {
    const resolve = resolveNewFileMinimum(
      gate({ newFileMinimum: { '*': STAR } }),
    );
    assert.deepEqual(resolve('src/a.js'), STAR);
  });

  it('uses a matching component entry, first declared wins', () => {
    const resolve = resolveNewFileMinimum(
      gate({
        components: {
          '*': ['**'],
          critical: ['src/core/**'],
          auth: ['src/core/auth/**'],
          docs: ['docs/**'],
        },
        newFileMinimum: { '*': STAR, critical: CRITICAL, auth: AUTH },
      }),
    );
    assert.deepEqual(resolve('src/core/auth/login.js'), CRITICAL);
    assert.deepEqual(resolve('src/core/x.js'), CRITICAL);
    assert.deepEqual(resolve('docs/a.js'), STAR, 'no entry → *');
    assert.deepEqual(resolve('src\\core\\x.js'), CRITICAL, 'separator');
  });

  it('skips a matching component that has no entry', () => {
    const resolve = resolveNewFileMinimum(
      gate({
        components: { first: ['src/**'], second: ['src/core/**'] },
        newFileMinimum: { second: CRITICAL },
      }),
    );
    assert.deepEqual(resolve('src/core/x.js'), CRITICAL);
    assert.deepEqual(resolve('src/x.js'), FLOOR);
  });
});

describe('unknownNewFileMinimumIds', () => {
  it('names ids that are neither * nor a declared component', () => {
    const ids = unknownNewFileMinimumIds(
      gate({
        components: { critical: ['src/**'] },
        newFileMinimum: { '*': STAR, critical: CRITICAL, crtical: CRITICAL },
      }),
    );
    assert.deepEqual(ids, ['crtical']);
  });

  it('is empty without newFileMinimum', () => {
    assert.deepEqual(unknownNewFileMinimumIds(gate()), []);
    assert.deepEqual(unknownNewFileMinimumIds(undefined), []);
  });
});

describe('coverage compare with a resolved new-file minimum', () => {
  const judge = (gateBlock, path, pct) =>
    compare(
      { rows: [row(path, pct)] },
      { rows: [] },
      { newFileMinimum: resolveNewFileMinimum(gateBlock) },
    );

  it('without newFileMinimum, a new file is judged against floors["*"]', () => {
    assert.equal(judge(gate(), 'src/a.js', 90).regressions.length, 1);
    assert.equal(judge(gate(), 'src/a.js', 99).additions.length, 1);
  });

  it('a file between newFileMinimum["*"] and floors["*"] passes', () => {
    const out = judge(gate({ newFileMinimum: { '*': STAR } }), 'src/a.js', 90);
    assert.equal(out.regressions.length, 0);
    assert.equal(out.additions.length, 1);
  });

  it('a component file is judged against its own entry', () => {
    const block = gate({
      components: { critical: ['src/core/**'] },
      newFileMinimum: { '*': STAR, critical: CRITICAL },
    });
    const out = judge(block, 'src/core/x.js', 90);
    assert.equal(out.regressions.length, 1);
    assert.deepEqual(out.regressions[0].base, {
      path: 'src/core/x.js',
      ...CRITICAL,
    });
  });

  it('a resolver returning null makes the row a plain addition', () => {
    const out = judge({}, 'src/a.js', 0);
    assert.equal(out.additions.length, 1);
  });
});

describe('check-baselines coverage gate: unknown newFileMinimum id', () => {
  it('fails closed with EXIT_CONFIG naming the id', async () => {
    await assert.rejects(
      evaluateCompare({
        kind: 'coverage',
        gateBlock: gate({ newFileMinimum: { nope: STAR } }),
        scope: { mode: 'full', ref: null },
        cwd: process.cwd(),
      }),
      (err) => err.exitCode === EXIT_CONFIG && /'nope'/.test(err.message),
    );
  });

  it('ignores newFileMinimum on other kinds', async () => {
    const out = await evaluateCompare({
      kind: 'maintainability',
      gateBlock: { newFileMinimum: { nope: STAR } },
      scope: { mode: 'full', ref: null },
      cwd: process.cwd(),
    });
    assert.equal(out.baseRead, false);
  });
});

describe('config validation of newFileMinimum', () => {
  const validate = getAgentrcValidator();
  const doc = (newFileMinimum) => ({
    project: {
      paths: { agentRoot: '.agents', docsRoot: 'docs', tempRoot: 'temp' },
    },
    delivery: {
      quality: {
        gates: {
          coverage: { components: { critical: ['src/**'] }, newFileMinimum },
        },
      },
    },
  });

  it('accepts a populated block', () => {
    assert.equal(validate(doc({ '*': STAR, critical: { lines: 98 } })), true);
  });

  it('rejects a non-numeric value', () => {
    assert.equal(validate(doc({ '*': { lines: 'high' } })), false);
  });

  it('rejects an unknown axis', () => {
    assert.equal(validate(doc({ '*': { statements: 90 } })), false);
  });
});
