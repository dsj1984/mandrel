/**
 * Close's terminal envelope carries the finished session title of its own
 * ending, so an inline run titles from the envelope it already reads.
 */

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { after, describe, it } from 'node:test';
import {
  alreadyClosedResult,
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
const STORY_TITLE = 'feat: Carry the finished title (refs #6290)';
const SUBJECT = 'Carry the finished title';
const applied = (title) => ({ title, apply: true });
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
  for (const [status, glyph] of [
    ['landed', '●'],
    ['pending', '◕'],
    ['failed', '◕'],
    ['blocked', '⊗'],
  ]) {
    it(`titles ${status} as ${glyph}, with the id alone when no title is known`, () => {
      const terminal = { status, storyId: STORY };
      assert.deepEqual(
        closeTitle(configWith(true), terminal, STORY_TITLE),
        applied(`${glyph} #${STORY}: ${SUBJECT}`),
      );
      assert.deepEqual(
        closeTitle(configWith(true), terminal),
        applied(`${glyph} #${STORY}`),
      );
    });
  }

  it('titles a block by who clears it: landing for the agent, blocked for an operator', () => {
    const titleOf = (recovery) =>
      closeTitle(configWith(true), {
        status: 'blocked',
        storyId: STORY,
        blocked: { recovery },
      }).title;
    assert.equal(titleOf('agent'), `◕ #${STORY}`);
    assert.equal(titleOf('operator'), `⊗ #${STORY}`);
  });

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
      alreadyClosedResult({
        storyId: STORY,
        stateReason: null,
        storyTitle: STORY_TITLE,
        config: configWith(true),
      }),
    );
    const expected = applied(`● #${STORY}: ${SUBJECT}`);
    assert.equal(envelope.status, 'landed');
    assert.deepEqual(envelope.sessionTitle, expected);
    assert.deepEqual(outcome.terminal.sessionTitle, expected);
    assert.deepEqual(validateTerminalEnvelope(envelope).errors, []);
  });

  it('a blocked close emits blocked', async (t) => {
    const { envelope } = await emitted(t, () =>
      preflightBlockedResult({
        storyId: STORY,
        preflight: { verdict: 'auth-failed', reason: 'auth' },
        config: configWith(true),
        startedAtMs: Date.now(),
        storyTitle: STORY_TITLE,
      }),
    );
    assert.deepEqual(envelope.sessionTitle, applied(`⊗ #${STORY}: ${SUBJECT}`));
    assert.deepEqual(validateTerminalEnvelope(envelope).errors, []);
  });

  it('emits null when delivery.routing.sessionTitles is false', async (t) => {
    const { outcome, envelope } = await emitted(t, () =>
      alreadyClosedResult({
        storyId: STORY,
        stateReason: null,
        storyTitle: STORY_TITLE,
        config: configWith(false),
      }),
    );
    assert.equal(envelope.sessionTitle, null);
    assert.equal(outcome.terminal.sessionTitle, null);
    assert.deepEqual(validateTerminalEnvelope(envelope).errors, []);
  });
});

describe('close terminal envelope — nextActions', () => {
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

  it('landed and failed closes emit no next action', async (t) => {
    const landed = await emitted(t, () =>
      alreadyClosedResult({
        storyId: STORY,
        stateReason: null,
        storyTitle: STORY_TITLE,
        config: configWith(true),
      }),
    );
    assert.deepEqual(landed.envelope.nextActions, []);
    const failed = await emitted(t, () =>
      alreadyClosedResult({
        storyId: STORY,
        stateReason: 'not_planned',
        storyTitle: STORY_TITLE,
        config: configWith(true),
      }),
    );
    assert.equal(failed.envelope.status, 'failed');
    assert.deepEqual(failed.envelope.nextActions, []);
  });
});
