import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAjv2020 } from '../../../.agents/scripts/lib/util/ajv.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA_PATH = path.resolve(
  __dirname,
  '..',
  '..',
  'fixtures',
  'epic-specs',
  'schema.json',
);

function compileSchema() {
  const schema = JSON.parse(readFileSync(SCHEMA_PATH, 'utf8'));
  const ajv = createAjv2020({ allErrors: true, strict: false });
  return ajv.compile(schema);
}

function formatErrors(errors) {
  return JSON.stringify(errors ?? [], null, 2);
}

describe('epic-spec.schema.json — 2-tier Story shape (Story #3136)', () => {
  it('accepts a Story with inline acceptance[] + verify[] and no tasks[]', () => {
    const validate = compileSchema();
    const spec = {
      version: '4.0.0',
      epic: { id: 3078, title: 'E', labels: ['type::story'] },
      stories: [
        {
          slug: 's1',
          title: 'Inline-only Story',
          wave: 0,
          acceptance: [
            'A Story with inline acceptance validates',
            'A second criterion proves arrays are accepted',
          ],
          verify: [
            'node --test tests/contract/planning/two-tier-schema.test.js',
          ],
        },
      ],
    };

    const ok = validate(spec);

    assert.equal(ok, true, formatErrors(validate.errors));
  });

  it('rejects a Story carrying tasks[] (4-tier shape removed under Epic #3078)', () => {
    // Arrange — hard cutover: the schema no longer admits tasks[] under a
    // Story. Stories that still carry the legacy decomposition must be
    // surfaced loudly so consumers regenerate their specs.
    const validate = compileSchema();
    const spec = {
      version: '4.0.0',
      epic: { id: 3078, title: 'E', labels: ['type::story'] },
      stories: [
        {
          slug: 's-with-tasks',
          title: 'Story illegally carrying tasks[]',
          wave: 0,
          acceptance: ['something'],
          verify: ['node --test'],
          tasks: [
            {
              slug: 't1',
              title: 'Decomposed task',
              labels: ['type::task'],
            },
          ],
        },
      ],
    };

    const ok = validate(spec);

    assert.equal(ok, false);
    const errors = validate.errors ?? [];
    const additional = errors.find(
      (e) =>
        e.keyword === 'additionalProperties' &&
        e.params?.additionalProperty === 'tasks',
    );
    assert.ok(
      additional,
      `Expected an additionalProperties violation for "tasks", got: ${formatErrors(errors)}`,
    );
  });

  it('rejects a Story whose inline acceptance[] entry is the empty string', () => {
    // Arrange — minLength: 1 is the only constraint on individual
    // acceptance[]/verify[] items; assert it holds so empty checklist
    // lines cannot sneak through.
    const validate = compileSchema();
    const spec = {
      version: '4.0.0',
      epic: { id: 3078, title: 'E', labels: ['type::story'] },
      stories: [
        {
          slug: 's-bad',
          title: 'Story with empty acceptance entry',
          wave: 0,
          acceptance: [''],
          verify: ['node --test'],
        },
      ],
    };

    const ok = validate(spec);

    assert.equal(ok, false);
    const errors = validate.errors ?? [];
    const minLen = errors.find(
      (e) =>
        e.keyword === 'minLength' &&
        String(e.instancePath ?? '').includes('/acceptance/0'),
    );
    assert.ok(
      minLen,
      `Expected a minLength violation under /stories/0/acceptance/0, got: ${formatErrors(errors)}`,
    );
  });
});
