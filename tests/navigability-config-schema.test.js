// Contract test for the navigability config keys against the
// RUNTIME AJV validator (the gate `config-resolver` applies on load), not just
// the published JSON-Schema mirror.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { getAgentrcValidator } from '../.agents/scripts/lib/config-settings-schema.js';

/** Minimal valid `project` block so the only thing under test is the nav keys. */
const PROJECT = {
  paths: { agentRoot: '.agents', docsRoot: 'docs', tempRoot: 'temp' },
};

describe('navigability config — runtime AJV validator accepts the configured path', () => {
  it('accepts a populated planning.navigation block (F7 reachability check)', () => {
    const validate = getAgentrcValidator();
    const ok = validate({
      project: PROJECT,
      planning: {
        navigation: {
          routeGlobs: ['pages/**', 'app/**/route.ts'],
          navRegistry: ['src/nav.ts'],
        },
      },
    });
    assert.equal(
      ok,
      true,
      `planning.navigation must validate; errors: ${JSON.stringify(validate.errors)}`,
    );
  });

  it('still rejects an unknown subkey under planning.navigation (additionalProperties)', () => {
    const validate = getAgentrcValidator();
    const ok = validate({
      project: PROJECT,
      planning: { navigation: { bogusKey: true } },
    });
    assert.equal(ok, false, 'unknown navigation subkey must be rejected');
  });

  it('rejects the retired delivery.quality.navigability block (Story #5850)', () => {
    const validate = getAgentrcValidator();
    const ok = validate({
      project: PROJECT,
      delivery: { quality: { navigability: { routeGlobs: ['pages/**'] } } },
    });
    assert.equal(ok, false, 'planning.navigation is the only nav config home');
  });
});
