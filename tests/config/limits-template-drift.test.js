import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { LIMITS_DEFAULTS } from '../../.agents/scripts/lib/config/limits.js';

const TEMPLATE_PATH = fileURLToPath(
  new URL('../../.agents/docs/agentrc-reference.json', import.meta.url),
);

describe('full-agentrc.json ↔ LIMITS_DEFAULTS drift guard', () => {
  const parsed = JSON.parse(readFileSync(TEMPLATE_PATH, 'utf8'));

  it('does not declare the removed planning.maxTickets knob (Story #4163)', () => {
    assert.equal(
      'maxTickets' in (parsed?.planning ?? {}),
      false,
      'agentrc-reference.json must not document the removed planning.maxTickets knob',
    );
  });

  it('does not declare the removed planning.context knob (Story #4541)', () => {
    assert.equal(
      'context' in (parsed?.planning ?? {}),
      false,
      'agentrc-reference.json must not document the removed planning.context knob',
    );
    assert.equal('planningContext' in LIMITS_DEFAULTS, false);
  });

  it('does not declare the removed delivery.maxTokenBudget knob', () => {
    assert.equal(
      'maxTokenBudget' in (parsed?.delivery ?? {}),
      false,
      'agentrc-reference.json must not document the removed delivery.maxTokenBudget knob',
    );
    assert.equal('maxTokenBudget' in LIMITS_DEFAULTS, false);
  });

  it('does not declare delivery.execution.timeoutMs — folded into LIMITS_DEFAULTS (Story #5382)', () => {
    assert.equal('timeoutMs' in (parsed?.delivery?.execution ?? {}), false);
    assert.equal(LIMITS_DEFAULTS.executionTimeoutMs, 600000);
  });

  it('does not declare the retired delivery.signals block (Story #5313)', () => {
    assert.equal('signals' in (parsed?.delivery ?? {}), false);
    assert.equal('signals' in LIMITS_DEFAULTS, false);
  });
});
