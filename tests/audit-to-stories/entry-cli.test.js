/** audit-to-stories entry: plan loading, persistence and sparse-plan fallbacks. */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  __testing,
  runAuditToStories,
} from '../../.agents/scripts/audit-to-stories.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';

function writePlan(plan) {
  const dir = makeTempDir('audit-entry-cli-');
  const planPath = path.join(dir, 'plan.json');
  fs.writeFileSync(planPath, JSON.stringify(plan));
  return { dir, planPath };
}

describe('runAuditToStories — plan loading and persistence', () => {
  it('refuses a plan sub-command without --plan', async () => {
    await assert.rejects(
      () => runAuditToStories(['--emit-plan-seed']),
      /--plan <path> is required/,
    );
  });

  it('reads a sparse plan from disk and writes the seed under a new directory', async () => {
    const { dir, planPath } = writePlan({});
    const outPath = path.join(dir, 'nested', 'seed.md');
    let seen;
    await runAuditToStories(
      ['--emit-plan-seed', '--plan', planPath, '--out', outPath],
      {
        buildPlanSeedMarkdownImpl: (args) => {
          seen = args;
          return '# seed\n';
        },
      },
    );
    assert.deepEqual(seen, { groups: [], findings: [], sourceReports: [] });
    assert.equal(fs.readFileSync(outPath, 'utf8'), '# seed\n');
  });

  it('renders a draft with no dependsOn from a plan with no classifications', async () => {
    const { planPath } = writePlan({});
    let gated;
    let text;
    await runAuditToStories(['--emit-stories', '--plan', planPath], {
      buildAndGateStoriesImpl: (eligible, edges) => {
        gated = { eligible, edges };
        return [{ title: 'T', labels: ['a'], body: 'BODY', groupKey: 'g' }];
      },
      persistImpl: (value) => {
        text = value;
      },
      stdout: { write: () => {} },
    });
    assert.deepEqual(gated, { eligible: [], edges: [] });
    assert.match(text, /Group key: g\n\nBODY/);
    assert.doesNotMatch(text, /Depends on group/);
  });
});

describe('runAuto — classification tally', () => {
  it('tallies every action and builds no Story when nothing is create-eligible', async () => {
    const { summary, stories } = await __testing.runAuto(
      { dryRun: false },
      {
        buildPlanImpl: async () => ({
          classifications: [
            { action: 'skip-open', matchedIssues: [{ number: 9 }] },
            { action: 'skip-reoccurring' },
            { action: 'unknown' },
          ],
        }),
      },
    );
    assert.deepEqual(stories, []);
    assert.deepEqual(summary.totals, {
      findings: 0,
      filtered: 0,
      groups: 0,
      create: 0,
      skipOpen: 1,
      skipReoccurring: 1,
    });
    assert.deepEqual(summary.sourceReports, []);
    assert.deepEqual(summary.reDetected, [9]);
  });

  it('treats a plan with no classifications as an empty sweep', async () => {
    const { summary } = await __testing.runAuto(
      { dryRun: true },
      { buildPlanImpl: async () => ({}) },
    );
    assert.equal(summary.totals.create, 0);
    assert.deepEqual(summary.createGroupKeys, []);
  });
});
