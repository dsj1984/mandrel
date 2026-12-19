/**
 * Close's terminal envelope carries the session-title.js command for its own
 * ending, so an inline run titles from the envelope it already reads.
 */

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { after, describe, it } from 'node:test';
import {
  alreadyClosedResult,
  closeNextActions,
  closeTitle,
  preflightBlockedResult,
} from '../../../../.agents/scripts/lib/orchestration/single-story-close/result.js';
import {
  TERMINAL_BEGIN_MARKER,
  TERMINAL_END_MARKER,
  validateTerminalEnvelope,
} from '../../../../.agents/scripts/lib/orchestration/story-deliver-terminal.js';
import { makeTempDir } from '../../../../.agents/scripts/lib/test-temp.js';

const STORY = 6290;
const TITLE = 'node .agents/scripts/session-title.js --event';
const tempRoot = makeTempDir('close-session-title-');
const configWith = (sessionTitles) => ({
  project: { baseBranch: 'main', paths: { tempRoot } },
  delivery: { routing: { sessionTitles } },
});
after(() => rmSync(tempRoot, { recursive: true, force: true }));

/** Run `fn` with stdout captured; returns the envelope between the markers. */
async function emitted(t, fn) {
  const chunks = [];
  t.mock.method(process.stdout, 'write', (s) => {
    chunks.push(String(s));
    return true;
  });
  try {
    const outcome = await fn();
    const text = chunks.join('');
    const body = text
      .slice(text.indexOf(TERMINAL_BEGIN_MARKER) + TERMINAL_BEGIN_MARKER.length)
      .slice(0, text.indexOf(TERMINAL_END_MARKER))
      .split('\n')
      .find((line) => line.startsWith('{'));
    return { outcome, envelope: JSON.parse(body) };
  } finally {
    t.mock.restoreAll();
  }
}

describe('closeTitle', () => {
  for (const [status, event] of [
    ['landed', 'delivered'],
    ['pending', 'landing'],
    ['failed', 'landing'],
    ['blocked', 'blocked'],
  ]) {
    it(`titles ${status} as ${event}`, () => {
      assert.equal(
        closeTitle(configWith(true), { status, storyId: STORY }),
        `${TITLE} ${event} --ids ${STORY}`,
      );
    });
  }

  it('titles nothing for escalated, which has no Story', () => {
    assert.equal(
      closeTitle(configWith(true), { status: 'escalated', storyId: null }),
      null,
    );
  });

  it('is null when delivery.routing.sessionTitles is false', () => {
    for (const status of ['landed', 'pending', 'failed', 'blocked']) {
      assert.equal(
        closeTitle(configWith(false), { status, storyId: STORY }),
        null,
      );
    }
  });
});

describe('close terminal envelope — sessionTitle', () => {
  it('a landed close emits and returns delivered, and the envelope validates', async (t) => {
    const { outcome, envelope } = await emitted(t, () =>
      alreadyClosedResult(STORY, null, configWith(true)),
    );
    const expected = `${TITLE} delivered --ids ${STORY}`;
    assert.equal(envelope.status, 'landed');
    assert.equal(envelope.sessionTitle, expected);
    assert.equal(outcome.terminal.sessionTitle, expected);
    assert.deepEqual(validateTerminalEnvelope(envelope).errors, []);
  });

  it('a blocked close emits blocked', async (t) => {
    const { envelope } = await emitted(t, () =>
      preflightBlockedResult({
        storyId: STORY,
        preflight: { verdict: 'auth-failed', reason: 'auth' },
        config: configWith(true),
        startedAtMs: Date.now(),
      }),
    );
    assert.equal(envelope.sessionTitle, `${TITLE} blocked --ids ${STORY}`);
    assert.deepEqual(validateTerminalEnvelope(envelope).errors, []);
  });

  it('emits null when delivery.routing.sessionTitles is false', async (t) => {
    const { outcome, envelope } = await emitted(t, () =>
      alreadyClosedResult(STORY, null, configWith(false)),
    );
    assert.equal(envelope.sessionTitle, null);
    assert.equal(outcome.terminal.sessionTitle, null);
    assert.deepEqual(validateTerminalEnvelope(envelope).errors, []);
  });
});

describe('close terminal envelope — nextActions', () => {
  it('offers resuming delivery only on a blocked close', () => {
    assert.deepEqual(closeNextActions({ status: 'blocked', storyId: STORY }), [
      { label: 'Resume delivery', command: `/mandrel-deliver ${STORY}` },
    ]);
    for (const status of ['landed', 'pending', 'failed']) {
      assert.deepEqual(closeNextActions({ status, storyId: STORY }), []);
    }
    assert.deepEqual(
      closeNextActions({ status: 'escalated', storyId: null }),
      [],
    );
  });

  it('a blocked close emits the resume action with titles off, and validates', async (t) => {
    const { outcome, envelope } = await emitted(t, () =>
      preflightBlockedResult({
        storyId: STORY,
        preflight: { verdict: 'auth-failed', reason: 'auth' },
        config: configWith(false),
        startedAtMs: Date.now(),
      }),
    );
    const expected = [
      { label: 'Resume delivery', command: `/mandrel-deliver ${STORY}` },
    ];
    assert.deepEqual(envelope.nextActions, expected);
    assert.deepEqual(outcome.terminal.nextActions, expected);
    assert.deepEqual(validateTerminalEnvelope(envelope).errors, []);
  });

  it('a landed close emits no next action', async (t) => {
    const { envelope } = await emitted(t, () =>
      alreadyClosedResult(STORY, null, configWith(true)),
    );
    assert.deepEqual(envelope.nextActions, []);
  });
});
