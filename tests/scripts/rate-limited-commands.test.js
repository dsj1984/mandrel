/**
 * One-shot commands that catch their own GitHub failures must still end a
 * used-up rate limit as the shared handler does: one line naming the reset,
 * exit code 79. Each case drives the catch that would otherwise hide it.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { bootstrapAuditLabels } from '../../.agents/scripts/audit-labels-bootstrap.js';
import { main as bootstrapMain } from '../../.agents/scripts/bootstrap.js';
import { throwIfRateLimited } from '../../.agents/scripts/lib/gh-rate-limit.js';
import { probePr } from '../../.agents/scripts/lib/orchestration/deliver-recover.js';
import { main as epilogueMain } from '../../.agents/scripts/plan-run-epilogue.js';

const MESSAGE =
  'GitHub API rate limit exceeded (core): it resets at 24 Dec 2026, 14:32:10 UTC';
const limit = Object.assign(new Error(MESSAGE), { kind: 'primary' });
const refuse = async () => {
  throw limit;
};

describe("a used-up rate limit is not a command's own failure", () => {
  it('audit-labels-bootstrap stops at the first refused label', async () => {
    let creates = 0;
    const gh = {
      label: {
        list: refuse,
        create: () => {
          creates += 1;
          return refuse();
        },
      },
    };
    await assert.rejects(
      bootstrapAuditLabels({ owner: 'o', repo: 'r', gh }),
      limit,
    );
    assert.equal(creates, 1);
  });

  it('deliver-recover does not read a refused PR lookup as "no PR"', async () => {
    await assert.rejects(
      probePr({ storyBranch: 'story-1', gh: { pr: { list: refuse } } }),
      limit,
    );
  });

  it('plan-run-epilogue fails as the limit when a step met it', async () => {
    await assert.rejects(
      epilogueMain(['--stories', '1'], {
        resolveConfigImpl: () => ({}),
        createProviderImpl: () => ({}),
        logger: { info() {}, warn() {} },
        runPlanRunEpilogueImpl: async () => ({
          results: [],
          errors: [{ kind: 'rollup', message: MESSAGE }],
        }),
      }),
      { message: MESSAGE },
    );
  });

  it('bootstrap exits 79 with one line once its ledger is written', async (t) => {
    const lines = [];
    t.mock.method(console, 'error', (line) => lines.push(line));
    const report = { github: { error: MESSAGE } };
    const code = await bootstrapMain([], {
      phases: [async () => ({ ok: true, payload: { report } })],
    });
    assert.equal(code, 79);
    assert.deepEqual(lines, [`[Bootstrap] ${MESSAGE}`]);
  });

  it('a command that collects failures ends on the one that names the reset', () => {
    assert.throws(
      () =>
        throwIfRateLimited([
          'gh: API rate limit exceeded for user ID 1.',
          `friction comment failed: ${MESSAGE}`,
          'HTTP 502',
        ]),
      { message: `friction comment failed: ${MESSAGE}` },
    );
    throwIfRateLimited([
      'HTTP 502',
      'You have exceeded a secondary rate limit',
    ]);
  });
});
