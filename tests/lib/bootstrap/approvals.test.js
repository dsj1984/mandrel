/** approvals: the interactive yes/no prompt. */

import assert from 'node:assert/strict';
import readline from 'node:readline/promises';
import { describe, it } from 'node:test';
import { confirmYesNo } from '../../../.agents/scripts/lib/bootstrap/approvals.js';

function answering(t, reply) {
  const asked = [];
  let closed = 0;
  t.mock.method(readline, 'createInterface', () => ({
    question: async (prompt) => {
      asked.push(prompt);
      return reply;
    },
    close: () => {
      closed += 1;
    },
  }));
  return { asked, closed: () => closed };
}

describe('confirmYesNo', () => {
  it('takes the default on an empty reply and closes the prompt', async (t) => {
    const io = answering(t, '  ');
    assert.equal(await confirmYesNo('Go?', true, false), false);
    assert.deepEqual(io.asked, ['Go? [y/N]: ']);
    assert.equal(io.closed(), 1);
  });

  it('reads y / yes as consent and anything else as refusal', async (t) => {
    answering(t, ' YES ');
    assert.equal(await confirmYesNo('Go?', true), true);
    t.mock.restoreAll();
    const io = answering(t, 'nope');
    assert.equal(await confirmYesNo('Go?', true), false);
    assert.deepEqual(io.asked, ['Go? [Y/n]: ']);
  });
});
