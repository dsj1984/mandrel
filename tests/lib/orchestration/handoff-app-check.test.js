import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';

import { matchWebSurface } from '../../../.agents/scripts/lib/audit-suite/selector.js';
import {
  appCheckStop,
  resolveAppCheck,
} from '../../../.agents/scripts/lib/orchestration/story-handoff/app-check.js';

describe('resolveAppCheck', () => {
  const SKILL = path.join('/work', '.claude/skills/verify/SKILL.md');
  const webMatch = (overrides = {}) => ({
    detected: true,
    webSurface: true,
    matchedPaths: ['src/components/Nav.tsx'],
    indeterminate: false,
    ...overrides,
  });
  const resolve = ({ skill = true, match = webMatch() } = {}) => {
    const probed = [];
    const out = resolveAppCheck(
      { readFiles: () => ['src/components/Nav.tsx'], cwd: '/work', config: {} },
      {
        exists: (file) => skill && file === SKILL,
        matchWebSurfaceFn: (args) => {
          probed.push(args);
          return match;
        },
      },
    );
    return { out, probed };
  };

  it('required only with a verify skill, a web surface and a matching change', () => {
    const { out, probed } = resolve();
    assert.equal(out.required, true);
    assert.match(out.reason, /touches 1 UI path/);
    assert.equal(probed[0].projectRoot, '/work');
  });

  it('not required, with the reason, when any arm is missing', () => {
    const noSkill = resolve({ skill: false });
    assert.equal(noSkill.out.required, false);
    assert.match(noSkill.out.reason, /no \.claude\/skills\/verify\/SKILL\.md/);
    assert.equal(noSkill.probed.length, 0, 'nothing is probed without a skill');

    const noWeb = resolve({
      match: webMatch({ webSurface: false, detected: false, matchedPaths: [] }),
    });
    assert.equal(noWeb.out.required, false);
    assert.match(noWeb.out.reason, /no rendered web surface/);

    const noMatch = resolve({
      match: webMatch({ detected: false, matchedPaths: [] }),
    });
    assert.equal(noMatch.out.required, false);
    assert.match(noMatch.out.reason, /no changed path matches/);
  });

  it('the shared screen test matches a web-surface glob only on a web-capable project', () => {
    const files = ['src/components/Nav.tsx', 'lib/util.js'];
    const web = matchWebSurface({
      files,
      config: {},
      hasWebSurfaceFn: () => true,
    });
    assert.deepEqual(web.matchedPaths, ['src/components/Nav.tsx']);
    assert.equal(web.detected, true);
    const flat = matchWebSurface({
      files,
      config: {},
      hasWebSurfaceFn: () => false,
    });
    assert.equal(flat.detected, false);
  });
});

describe('appCheckStop', () => {
  const settle = (given, required = true) => {
    const calls = [];
    const ctx = {
      cwd: '/work',
      config: {},
      baseBranch: 'main',
      head: 'abc',
      appCheck: null,
      git: (_cwd, ...args) => {
        calls.push(args);
        return { status: 0, stdout: 'src/Nav.tsx\n' };
      },
    };
    const stop = appCheckStop(ctx, given, ({ readFiles }) => {
      assert.deepEqual(readFiles(), ['src/Nav.tsx']);
      return { required, reason: 'the change touches 1 UI path(s)' };
    });
    assert.deepEqual(calls[0], ['diff', '--name-only', 'origin/main...abc']);
    return { stop, ctx };
  };

  it('refuses a required check that was not reported', () => {
    const { stop, ctx } = settle({});
    assert.equal(stop.name, 'precheck');
    assert.equal(stop.cause, 'app-check');
    assert.equal(stop.stop, 'fix-required');
    assert.match(stop.detail, /required \(the change touches 1 UI path/);
    assert.match(stop.detail, /--app-check checked\|not-possible/);
    assert.equal(ctx.appCheck, null);
  });

  it('refuses an unknown status and a status with no evidence', () => {
    assert.match(
      settle({ status: 'failed', evidence: 'x' }).stop.detail,
      /must be checked or not-possible, not "failed"/,
    );
    assert.match(
      settle({ status: 'checked', evidence: ' ' }).stop.detail,
      /what was opened and seen/,
    );
    assert.match(
      settle({ status: 'not-possible' }, false).stop.detail,
      /giving the reason/,
    );
  });

  it('accepts not-possible with a reason and puts it on the envelope context', () => {
    const { stop, ctx } = settle({
      status: 'not-possible',
      evidence: 'no seed data',
    });
    assert.equal(stop, null);
    assert.deepEqual(ctx.appCheck, {
      required: true,
      reason: 'the change touches 1 UI path(s)',
      status: 'not-possible',
      evidence: 'no seed data',
    });
  });

  it('asks nothing when the check is not required', () => {
    const { stop, ctx } = settle({}, false);
    assert.equal(stop, null);
    assert.equal(ctx.appCheck, null);
  });
});
