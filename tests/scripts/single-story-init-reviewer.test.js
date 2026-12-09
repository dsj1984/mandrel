/**
 * Init resolves the delivery host, selects the `llm-review` delegate once and
 * records it. Probes are stubbed with both CLIs present and `env` is passed
 * explicitly, so the suite's own `CLAUDECODE=1` never leaks in.
 */

import assert from 'node:assert/strict';
import fs, { rmSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { storyReviewSelectionPath } from '../../.agents/scripts/lib/config/temp-paths.js';
import { setLevel } from '../../.agents/scripts/lib/Logger.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';
import { runSingleStoryInit } from '../../.agents/scripts/single-story-init.js';

const STORY = 6332;

let tempRoot;
let errors;
beforeEach(() => {
  tempRoot = makeTempDir('mandrel-init-reviewer-');
  setLevel('info');
  errors = mock.method(console, 'error', () => {});
});
afterEach(() => {
  errors.mock.restore();
  setLevel(null);
  rmSync(tempRoot, { recursive: true, force: true });
});

const reviewerLines = () =>
  errors.mock.calls
    .map((c) => String(c.arguments[0]))
    .filter((l) => l.includes('[REVIEWER]'));

const configFor = (codeReview) => ({
  project: { baseBranch: 'main', paths: { tempRoot } },
  github: { operatorHandle: '@op' },
  delivery: codeReview ? { codeReview } : {},
});

const BOTH_CLIS = { probeClaudeFn: () => true, probeCodexFn: () => true };

const readRecord = (config) => {
  try {
    return JSON.parse(
      fs.readFileSync(storyReviewSelectionPath(STORY, config), 'utf8'),
    );
  } catch {
    return null;
  }
};

function initArgs(config, { reviewerInput = {}, ...overrides } = {}) {
  return {
    storyId: STORY,
    reviewerInput: { probes: BOTH_CLIS, ...reviewerInput },
    injectedConfig: config,
    injectedProvider: {
      async getTicket() {
        return {
          labels: ['type::story'],
          title: 'S',
          body: '## Goal\nx',
          assignees: ['op'],
          state: 'open',
        };
      },
      async updateTicket() {},
    },
    injectedVerifyRemote: () => ({ remoteVerified: true, detail: 'ok' }),
    injectedAcquireLease: async () => ({
      acquired: true,
      owner: 'op',
      reason: 'unclaimed',
    }),
    injectedMaterialize: async () => {},
    injectedSeedBranch: () => {},
    injectedProvisionWorktree: async () => ({
      workCwd: tempRoot,
      worktreeCreated: false,
      installStatus: { status: 'skipped', reason: 'test' },
    }),
    injectedBuildChecklist: () => ({ checklistPath: null }),
    ...overrides,
  };
}

describe('single-story-init — the Story’s llm-review reviewer', () => {
  for (const [label, extra, delegate, line] of [
    [
      'MANDREL_HOST=codex',
      { reviewerInput: { env: { CLAUDECODE: '1', MANDREL_HOST: 'codex' } } },
      'codex',
      'llm-review (codex) — host codex via MANDREL_HOST',
    ],
    [
      '--host codex',
      {
        reviewerInput: {
          env: { CLAUDECODE: '1', MANDREL_HOST: 'claude' },
          host: 'codex',
        },
      },
      'codex',
      'llm-review (codex) — host codex via --host',
    ],
    [
      'CLAUDECODE=1 alone',
      { reviewerInput: { env: { CLAUDECODE: '1' } } },
      'code-review',
      'llm-review (code-review) — host claude via CLAUDECODE',
    ],
  ]) {
    it(`records and reports the ${delegate} delegate under ${label}`, async () => {
      const config = configFor();
      const { result } = await runSingleStoryInit(initArgs(config, extra));
      assert.equal(result.reviewer.delegate, delegate);
      assert.equal(readRecord(config).delegate, delegate);
      assert.deepEqual(reviewerLines().length, 1);
      assert.ok(reviewerLines()[0].endsWith(line), reviewerLines()[0]);
    });
  }

  it('records the selection under onNoVerdict: report as well as block', async () => {
    for (const onNoVerdict of ['report', 'block']) {
      const config = configFor({ onNoVerdict });
      await runSingleStoryInit(
        initArgs(config, {
          reviewerInput: { env: { MANDREL_HOST: 'codex' } },
          injectedReviewProbe: async () => ({ outcome: 'off' }),
        }),
      );
      assert.equal(readRecord(config).delegate, 'codex', onNoVerdict);
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('hands the readiness probe the selection it will review through', async () => {
    const seen = [];
    await runSingleStoryInit(
      initArgs(configFor({ onNoVerdict: 'block' }), {
        reviewerInput: { env: { MANDREL_HOST: 'codex' } },
        injectedReviewProbe: async (_cfg, opts) => {
          seen.push(opts.llmReview.selection);
          return { outcome: 'ready', message: 'ok' };
        },
      }),
    );
    assert.deepEqual(seen, [
      { host: 'codex', hostSource: 'MANDREL_HOST', delegate: 'codex' },
    ]);
  });

  it('keeps an existing record on re-init, whatever the environment says', async () => {
    const config = configFor();
    const record = storyReviewSelectionPath(STORY, config);
    fs.mkdirSync(path.dirname(record), { recursive: true });
    fs.writeFileSync(
      record,
      JSON.stringify({
        host: 'codex',
        hostSource: 'MANDREL_HOST',
        delegate: 'codex',
      }),
    );
    const { result } = await runSingleStoryInit(
      initArgs(config, { reviewerInput: { env: { CLAUDECODE: '1' } } }),
    );
    assert.equal(result.reviewer.delegate, 'codex');
    assert.match(reviewerLines()[0], /\(codex\).*\(recorded\)$/);
  });

  it('writes nothing under --dry-run', async () => {
    const config = configFor();
    await runSingleStoryInit(
      initArgs(config, {
        dryRun: true,
        reviewerInput: { env: { MANDREL_HOST: 'codex' } },
      }),
    );
    assert.equal(readRecord(config), null);
  });

  it('rejects an unrecognised host before the lease, naming the accepted values', async () => {
    let leased = false;
    const args = initArgs(configFor(), {
      reviewerInput: { env: { MANDREL_HOST: 'cursor' } },
      injectedAcquireLease: async () => {
        leased = true;
      },
    });
    await assert.rejects(
      runSingleStoryInit(args),
      /MANDREL_HOST must be one of claude, codex/,
    );
    assert.equal(leased, false);
  });
});
