/**
 * The self-heal steps close runs before its gates: which ones, in which
 * order, what each reports, and that none can fail the close.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { runPreGateSteps } from '../../../../.agents/scripts/lib/orchestration/single-story-close/phases/pre-gate-steps.js';

/** Run the steps over stubs; the progress lines, `[tag, message]`. */
async function progressOf(steps, ctx = {}) {
  const lines = [];
  await runPreGateSteps({
    cwd: '/repo',
    worktreePath: '/repo/wt',
    storyId: 1,
    baseBranch: 'main',
    storyBranch: 'story-1',
    config: {},
    progress: (tag, message) => lines.push([tag, message]),
    ...steps,
    ...ctx,
  });
  return lines;
}

const idle = {
  runScopedFormatAutofix: () => ({ committed: false }),
  runContextBudgetWriteback: () => ({ committed: false }),
  runRatchetShrinkWriteback: () => ({ committed: false }),
};

describe('runPreGateSteps', () => {
  it('runs format, budget and ratchet in order, and nothing for duplication', async () => {
    const ran = [];
    const record = (name) => (args) => {
      ran.push([name, args.worktreePath, args.storyBranch]);
      return { committed: false };
    };
    const lines = await progressOf({
      runScopedFormatAutofix: record('format'),
      runContextBudgetWriteback: record('budget'),
      runRatchetShrinkWriteback: record('ratchet'),
    });
    assert.deepEqual(
      ran,
      ['format', 'budget', 'ratchet'].map((n) => [n, '/repo/wt', 'story-1']),
    );
    assert.deepEqual(
      [...new Set(lines.map(([tag]) => tag))],
      ['FORMAT', 'BUDGET', 'RATCHET'],
    );
    assert.ok(lines.some(([, m]) => m.includes('(nothing to write)')));
  });

  it('names what each step committed', async () => {
    const lines = await progressOf({
      runScopedFormatAutofix: () => ({ committed: true, sha: 'aaa' }),
      runContextBudgetWriteback: () => ({
        committed: true,
        sha: 'bbb',
        tiers: ['workflow', 'mandatoryRead'],
      }),
      runRatchetShrinkWriteback: () => ({
        committed: true,
        sha: 'ccc',
        baselines: ['cyclomatic.json'],
      }),
    });
    const text = lines.map(([, m]) => m).join('\n');
    assert.match(text, /format fix committed as aaa on story-1/);
    assert.match(text, /totals \(workflow, mandatoryRead\) as bbb on story-1/);
    assert.match(text, /rows from cyclomatic\.json as ccc on story-1/);
  });

  it('goes on past a step that throws', async () => {
    const lines = await progressOf({
      ...idle,
      runScopedFormatAutofix: () => {
        throw new Error('no formatter');
      },
      runContextBudgetWriteback: () => Promise.reject('no budget'),
    });
    const text = lines.map(([, m]) => m).join('\n');
    assert.match(text, /scoped format-autofix failed .*: no formatter/);
    assert.match(text, /context-budget write-back failed .*: no budget/);
    assert.match(text, /No ratchet shrink write-back/);
  });

  it('skips each step by name without a branch to commit on', async () => {
    const lines = await progressOf(idle, { storyBranch: undefined });
    assert.deepEqual(
      lines.map(([tag]) => tag),
      ['FORMAT', 'BUDGET', 'RATCHET'],
    );
    assert.ok(lines.every(([, m]) => /no story branch/.test(m)));
  });
});
