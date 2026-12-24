/**
 * Tests for runtime-derived friction emission.
 *
 * The interesting behaviour splits in two:
 *   - **Terminal policy** — which terminals are worth a friction record and
 *     which are noise. Driven through `emitTerminalFriction` (the real
 *     contract) rather than an exported pure helper: the policy is an
 *     internal, and exporting it solely to test it would be
 *     production-dead code the `--production` ratchet rightly rejects.
 *   - **The write path** — exercised against a real temp tree, so the
 *     record's on-disk shape is proven both readable by the readers' own
 *     walk (`forEachLine(null, sid, ...)`) and valid against
 *     `signal-event.schema.json`. That second half matters: the writer
 *     DROPS a schema-invalid record, so a shape mistake here would
 *     silently reproduce the very zero-signal bug this Story fixes.
 *
 * Every test uses an absolute per-test tempRoot — writing to the shared
 * main-checkout `temp/` would poison real state for concurrent work.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  emitRuntimeFriction,
  emitTerminalFriction,
  RUNTIME_FRICTION_CATEGORIES,
} from '../../../.agents/scripts/lib/observability/runtime-friction.js';
import { forEachLine } from '../../../.agents/scripts/lib/observability/signals-writer.js';
import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';

/** An absolute, per-test tempRoot — never the shared main-checkout temp. */
let tempRoot;
let config;

beforeEach(async () => {
  tempRoot = await makeTempDir('runtime-friction-');
  config = { project: { paths: { tempRoot } } };
});

afterEach(async () => {
  await fs.rm(tempRoot, { recursive: true, force: true });
});

/**
 * Read back every signal a reader would see for a standalone Story.
 * Deliberately uses the SAME reader close telemetry uses (`epicId: null`) —
 * a record written where no reader looks is not a record.
 */
async function readStorySignals(storyId) {
  const rows = [];
  await forEachLine(null, storyId, (parsed) => rows.push(parsed), config);
  return rows;
}

describe('terminal-envelope friction policy', () => {
  /** @returns {Promise<object|null>} the single emitted record, or null. */
  async function emitAndRead(envelope) {
    const ok = await emitTerminalFriction({ envelope, config });
    const rows = await readStorySignals(envelope.storyId);
    assert.equal(ok, rows.length === 1, 'return value must match what landed');
    return rows[0] ?? null;
  }

  it('flags a failed terminal, naming the phase and reason', async () => {
    const row = await emitAndRead({
      storyId: 7,
      status: 'failed',
      phase: 'close-validation',
      failure: { reason: 'lint gate exploded' },
    });
    assert.equal(row.category, RUNTIME_FRICTION_CATEGORIES.CLOSE_FAILED);
    assert.equal(row.details.phase, 'close-validation');
    assert.match(row.details.reason, /lint gate exploded/);
  });

  it('copies failure.baselinesKinds onto a close-failed signal, and omits it when absent (Story #5956)', async () => {
    const row = await emitAndRead({
      storyId: 5956,
      status: 'failed',
      phase: 'close-validation',
      failure: { reason: 'Gate failed', baselinesKinds: ['duplication'] },
    });
    assert.deepEqual(row.details.baselinesKinds, ['duplication']);
    const plain = await emitAndRead({
      storyId: 5957,
      status: 'failed',
      phase: 'close-validation',
      failure: { reason: 'Gate failed' },
    });
    assert.ok(!('baselinesKinds' in plain.details));
  });

  it('flags a pending terminal whose CUMULATIVE budget is exhausted (the parked worker)', async () => {
    // genuine exhaustion (cumulativeSeconds >= maxBudgetSeconds) still
    // routes, so the residual case the source-side guard cannot suppress (a
    // merge that spends its whole budget and lands on a later resume) stays
    // observable.
    const row = await emitAndRead({
      storyId: 8,
      status: 'pending',
      phase: 'confirm-merge',
      pr: { number: 21, checksStatus: 'PENDING' },
      waitBudget: {
        maxWaitSeconds: 600,
        waitedSeconds: 600,
        cumulativeSeconds: 3600,
        maxBudgetSeconds: 3600,
      },
    });
    assert.equal(
      row.category,
      RUNTIME_FRICTION_CATEGORIES.MERGE_WAIT_EXHAUSTED,
    );
    assert.equal(row.details.prNumber, 21);
    assert.equal(row.details.cumulativeSeconds, 3600);
  });

  it('records an exhausted wait whose envelope carries no PR facts, as nulls', async () => {
    await emitTerminalFriction({
      envelope: {
        storyId: 13,
        status: 'pending',
        waitBudget: { cumulativeSeconds: 3600, maxBudgetSeconds: 3600 },
      },
      config,
    });
    const [row] = await readStorySignals(13);
    assert.equal(row.category, 'merge-wait-exhausted');
    assert.deepEqual(row.details, {
      phase: null,
      prNumber: null,
      checksStatus: null,
      waitedSeconds: null,
      cumulativeSeconds: 3600,
      maxBudgetSeconds: 3600,
    });
  });

  it('does NOT flag a pending window rollover still under cumulative budget', async () => {
    // The `pending` return is reached at the per-invocation `maxWaitSeconds`
    // bound with `cumulativeSeconds` still under `maxBudgetSeconds`, so it is
    // NOT exhaustion and must emit nothing.
    assert.equal(
      await emitAndRead({
        storyId: 12,
        status: 'pending',
        phase: 'confirm-merge',
        pr: { number: 21, checksStatus: 'PENDING' },
        waitBudget: {
          maxWaitSeconds: 600,
          waitedSeconds: 600,
          cumulativeSeconds: 1800,
          maxBudgetSeconds: 3600,
        },
      }),
      null,
    );
  });

  it('does NOT flag a pending whose budget fields cannot prove exhaustion', async () => {
    // A missing/non-numeric cumulativeSeconds or maxBudgetSeconds means
    // exhaustion is unproven → emit nothing (never a speculative record).
    assert.equal(
      await emitAndRead({
        storyId: 13,
        status: 'pending',
        phase: 'confirm-merge',
        pr: { number: 21, checksStatus: 'PENDING' },
        waitBudget: { maxWaitSeconds: 600, waitedSeconds: 600 },
      }),
      null,
    );
    assert.equal(
      await emitAndRead({
        storyId: 14,
        status: 'pending',
        phase: 'confirm-merge',
        pr: { number: 21, checksStatus: 'PENDING' },
        waitBudget: {
          cumulativeSeconds: 'nonsense',
          maxBudgetSeconds: 3600,
        },
      }),
      null,
    );
  });

  it('does NOT flag a --no-wait-merge pending (operator owns the land; nothing is broken)', async () => {
    // The runner's `--no-wait-merge` terminal: status pending, no waitBudget.
    // Flagging this would train operators to ignore the channel.
    assert.equal(
      await emitAndRead({
        storyId: 9,
        status: 'pending',
        phase: 'auto-merge',
        pr: { number: 21, state: 'OPEN' },
        waitBudget: null,
      }),
      null,
    );
  });

  it('does NOT flag a blocked terminal — the agent::blocked transition owns that observable', async () => {
    // Every blocked terminal flips agent::blocked, which is instrumented at
    // the canonical mutator. Emitting here too would double-count one
    // incident into occurrences: 2 and fabricate a filed proposal.
    assert.equal(
      await emitAndRead({
        storyId: 10,
        status: 'blocked',
        phase: 'confirm-merge',
        blocked: { blockClass: 'checks-failed', reason: 'red CI' },
      }),
      null,
    );
  });

  it('does NOT flag a landed terminal', async () => {
    assert.equal(
      await emitAndRead({ storyId: 11, status: 'landed', phase: 'post-land' }),
      null,
    );
  });

  it('attributes the record to the CALLER that names itself, not to a fixed CLI', async () => {
    // `emitter.tool` NAMES the surface a record came from, and two CLIs emit
    // terminal envelopes. A hard-coded name sent every confirm-merge record
    // to a CLI that never ran.
    await emitTerminalFriction({
      envelope: {
        storyId: 15,
        status: 'failed',
        phase: 'confirm-merge',
        failure: { reason: 'gh view flaked' },
      },
      tool: 'single-story-confirm-merge',
      config,
    });
    const [row] = await readStorySignals(15);
    assert.equal(row.emitter.tool, 'single-story-confirm-merge');
  });

  it('defaults to the close CLI when no caller name is threaded', async () => {
    // The original callers (close + its runner) pass none and must keep
    // emitting exactly what they always did.
    const row = await emitAndRead({
      storyId: 16,
      status: 'failed',
      phase: 'push',
      failure: { reason: 'boom' },
    });
    assert.equal(row.emitter.tool, 'single-story-close');
  });

  it('tolerates a malformed envelope rather than throwing', async () => {
    assert.equal(await emitTerminalFriction({ envelope: null, config }), false);
    assert.equal(
      await emitTerminalFriction({ envelope: 'nonsense', config }),
      false,
    );
    assert.equal(await emitTerminalFriction({ envelope: {}, config }), false);
    assert.equal(await emitTerminalFriction(), false);
  });
});

describe('emitRuntimeFriction (write path)', () => {
  it('appends one schema-valid friction record its readers can see', async () => {
    const ok = await emitRuntimeFriction({
      storyId: 4578,
      category: RUNTIME_FRICTION_CATEGORIES.STORY_BLOCKED,
      tool: 'transitionTicketState',
      details: { reason: 'operator resume required' },
      config,
    });
    assert.equal(ok, true);

    const rows = await readStorySignals(4578);
    assert.equal(rows.length, 1);
    const [row] = rows;
    assert.equal(row.kind, 'friction');
    assert.equal(row.category, RUNTIME_FRICTION_CATEGORIES.STORY_BLOCKED);
    assert.equal(row.storyId, 4578);
    // Standalone Story: epicId is present-but-null, which is what the
    // envelope guard and the JSON schema both require.
    assert.equal(row.epicId, null);
    assert.equal(Object.hasOwn(row, 'taskId'), false);
    assert.equal(row.emitter.tool, 'transitionTicketState');
    assert.equal(Object.hasOwn(row, 'source'), false);
    assert.ok(typeof row.ts === 'string' && row.ts.length > 0);
  });

  it('Story #5959: appends a host-resources record carrying its details', async () => {
    const ok = await emitRuntimeFriction({
      storyId: 5959,
      category: RUNTIME_FRICTION_CATEGORIES.HOST_RESOURCES,
      tool: 'story-handoff',
      details: { exitCode: 77, depositor: 'test', head: 'abc123' },
      config,
    });
    assert.equal(ok, true);
    const [row] = await readStorySignals(5959);
    assert.equal(row.category, 'host-resources');
    assert.deepEqual(row.details, {
      exitCode: 77,
      depositor: 'test',
      head: 'abc123',
    });
  });

  it('writes to the standalone stream the readers walk', async () => {
    await emitRuntimeFriction({
      storyId: 99,
      category: RUNTIME_FRICTION_CATEGORIES.CLOSE_FAILED,
      tool: 'single-story-close',
      config,
    });
    const target = path.join(
      tempRoot,
      'standalone',
      'stories',
      'story-99',
      'signals.ndjson',
    );
    const raw = await fs.readFile(target, 'utf8');
    assert.match(raw, /"kind":"friction"/);
  });

  it('gives two Stories that hit the same wall the same category', async () => {
    // Readers count by exact category string.
    await emitRuntimeFriction({
      storyId: 1,
      category: RUNTIME_FRICTION_CATEGORIES.STORY_BLOCKED,
      tool: 't',
      config,
    });
    await emitRuntimeFriction({
      storyId: 2,
      category: RUNTIME_FRICTION_CATEGORIES.STORY_BLOCKED,
      tool: 't',
      config,
    });
    const a = await readStorySignals(1);
    const b = await readStorySignals(2);
    assert.equal(a[0].category, b[0].category);
  });

  it('names itself and writes empty details when the caller passes neither', async () => {
    await emitRuntimeFriction({
      storyId: 6,
      category: 'x',
      details: null,
      config,
    });
    const [row] = await readStorySignals(6);
    assert.equal(row.emitter.tool, 'runtime-friction');
    assert.deepEqual(row.details, {});
  });

  it('returns false without a Story context rather than throwing', async () => {
    assert.equal(
      await emitRuntimeFriction({
        storyId: null,
        category: 'x',
        tool: 't',
        config,
      }),
      false,
    );
    assert.equal(await emitRuntimeFriction(), false);
  });

  it('refuses a category-less signal rather than writing an invalid record', async () => {
    assert.equal(
      await emitRuntimeFriction({ storyId: 5, tool: 't', config }),
      false,
    );
    assert.equal((await readStorySignals(5)).length, 0);
  });

  it('never throws when the write path is broken — observability must not halt the runner', async () => {
    // A tempRoot pointing at a FILE makes mkdir/append fail for real.
    const filePath = path.join(tempRoot, 'not-a-dir');
    await fs.writeFile(filePath, 'x', 'utf8');
    const ok = await emitRuntimeFriction({
      storyId: 5,
      category: RUNTIME_FRICTION_CATEGORIES.CLOSE_FAILED,
      tool: 't',
      config: { project: { paths: { tempRoot: filePath } } },
    });
    assert.equal(ok, false);
  });
});
