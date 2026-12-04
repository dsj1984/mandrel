/**
 * plan-persist rewrites a `node --test` verify entry whose files use
 * `mock.module` to carry the module-mocks flag, and reports the rewrite.
 */

import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { validateTickets } from '../../../.agents/scripts/lib/orchestration/plan-persist/persist-helpers.js';
import {
  addModuleMockFlags,
  renderVerifyFlagRepair,
} from '../../../.agents/scripts/lib/orchestration/plan-persist/verify-flag-repair.js';
import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';

const FLAG = '--experimental-test-module-mocks';
// Interpolated so the mock.module ratchet does not count this fixture as a user.
const MOCK_CALL = 'mock.module';
const MOCKED = 'node --test mocks.test.js';
const FLAGGED = `node ${FLAG} --test mocks.test.js`;

function story(verify, body = '## Goal\nG.') {
  return {
    slug: 's',
    type: 'story',
    title: 'S',
    acceptance: ['It works'],
    verify,
    body,
  };
}

describe('addModuleMockFlags', () => {
  let dir;

  before(() => {
    dir = makeTempDir('mandrel-verify-flag-');
    fs.writeFileSync(
      path.join(dir, 'mocks.test.js'),
      `t.${MOCK_CALL}('x', {});\n`,
    );
    fs.writeFileSync(path.join(dir, 'plain.test.js'), '// none\n');
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('AC-1: rewrites the entry on every surface and reports it', () => {
    const ticket = story(
      [`\`${MOCKED}\` (unit)`, 'npm run lint'],
      `## Goal\nG.\n\n## Verify\n- \`${MOCKED}\` (unit)\n- npm run lint`,
    );
    const repairs = addModuleMockFlags([ticket], { cwd: dir });

    const to = `\`${FLAGGED}\` (unit)`;
    assert.deepEqual(ticket.verify, [to, 'npm run lint']);
    assert.ok(ticket.body.includes(`- ${to}\n- npm run lint`));
    assert.deepEqual(repairs, [
      { kind: 'verify-flag', slug: 's', from: `\`${MOCKED}\` (unit)`, to },
    ]);
    assert.match(renderVerifyFlagRepair(repairs[0]), /verify\[\] entry/);
  });

  it('AC-1: a structured body is rewritten and reported once', () => {
    const ticket = story([MOCKED], { goal: 'G.', verify: [MOCKED] });
    const repairs = addModuleMockFlags([ticket], { cwd: dir });
    assert.deepEqual(ticket.body.verify, [FLAGGED]);
    assert.equal(repairs.length, 1);
  });

  it('AC-1: validateTickets lists the rewrite in its repairs', () => {
    const ticket = story(
      [MOCKED],
      '## Goal\nG.\n\n## Changes\n- {"path": "mocks.test.js", "assumption": "refactors-existing"}',
    );
    const validated = validateTickets([ticket], {}, { cwd: dir });
    assert.deepEqual(
      validated.repairs.filter((r) => r.kind === 'verify-flag'),
      [{ kind: 'verify-flag', slug: 's', from: MOCKED, to: FLAGGED }],
    );
  });

  it('AC-3: leaves flagged, non-node and mock-free entries unchanged', () => {
    const verify = [
      FLAGGED,
      `node --test ${FLAG} mocks.test.js`,
      'npx vitest run mocks.test.js',
      'node --test plain.test.js',
      'node --test missing.test.js',
      "node --test 'mocks*.js'",
    ];
    const ticket = story([...verify]);
    assert.deepEqual(addModuleMockFlags([ticket], { cwd: dir }), []);
    assert.deepEqual(ticket.verify, verify);
    assert.deepEqual(
      addModuleMockFlags([null, { type: 'epic' }], { cwd: dir }),
      [],
    );
  });
});
