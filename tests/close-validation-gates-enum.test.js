/**
 * Per-gate validation evidence is keyed by `gateName`, validated against
 * `.agents/schemas/validation-evidence.schema.json`. That schema's `gateName`
 * enum MUST be a superset of every gate name the handoff can run, or recording
 * evidence for a gate outside the enum fails schema validation.
 *
 * These tests derive the gate names from the SAME source the handoff uses
 * (`buildDefaultGates` in lib/close-validation/gates.js — invoked by
 * lib/orchestration/handoff-gates.js), never a hardcoded copy, so a future gate addition or rename fails a test instead of
 * silently reopening the gap.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  BASELINES_GATE_NAMES,
  buildDefaultGates,
} from '../.agents/scripts/lib/close-validation/gates.js';
import { createAjv2020 } from '../.agents/scripts/lib/util/ajv.js';

const SCHEMA_PATH = fileURLToPath(
  new URL(
    '../.agents/schemas/validation-evidence.schema.json',
    import.meta.url,
  ),
);

const HANDOFF_GATES_PATH = fileURLToPath(
  new URL(
    '../.agents/scripts/lib/orchestration/handoff-gates.js',
    import.meta.url,
  ),
);

const schema = JSON.parse(readFileSync(SCHEMA_PATH, 'utf8'));

function gateNameEnum() {
  return schema.properties.records.items.properties.gateName.enum;
}

/**
 * Derive the complete set of close-validation gate names from
 * `buildDefaultGates` — the gate SSOT the handoff imports and
 * invokes. Some gates are emitted conditionally: `coverage-capture` replaces
 * the plain `test` gate only when the CRAP gate is enabled AND a
 * `test:coverage` script exists, while `check-baselines`
 * registers by default. Union the names across both coverage configurations so
 * every branch of the gate list is surfaced (injecting `packageScripts` keeps
 * the derivation independent of this checkout's own package.json).
 *
 * With a resolvable enabled-kind set the
 * baselines gate registers as the split pair rather than the single name, so
 * a config enabling both a coverage-independent and a coverage-consuming kind
 * is unioned in too. Without it the two split names would never reach the
 * schema check and their evidence would be silently dropped.
 */
function deriveCloseValidationGateNames() {
  const names = new Set();
  const configs = [
    { packageScripts: { 'test:coverage': 'c8 node --test' } },
    { packageScripts: {} },
    {
      packageScripts: { 'test:coverage': 'c8 node --test' },
      presentBaselines: ['crap', 'duplication'],
      config: {
        delivery: {
          quality: {
            gates: {
              crap: { enabled: true },
              duplication: { enabled: true },
            },
          },
        },
      },
    },
  ];
  for (const opts of configs) {
    for (const gate of buildDefaultGates(opts)) names.add(gate.name);
  }
  return [...names];
}

function makeValidator() {
  const ajv = createAjv2020({ allErrors: true, strict: false });
  return ajv.compile(schema);
}

function evidenceRecord(gateName) {
  return {
    gateName,
    contentDigest: `sha256:${'b'.repeat(64)}`,
    commandConfigHash: `sha256:${'a'.repeat(64)}`,
    exitCode: 0,
    timestamp: '2026-07-23T00:00:00.000Z',
  };
}

function evidenceDoc(records) {
  return { storyId: 4697, schemaVersion: 2, records };
}

test('AC-1: evidence for coverage-capture and check-baselines validates against the schema', () => {
  const validate = makeValidator();
  const doc = evidenceDoc([
    evidenceRecord('coverage-capture'),
    evidenceRecord('check-baselines'),
  ]);
  const ok = validate(doc);
  assert.equal(
    ok,
    true,
    `expected coverage-capture + check-baselines evidence to validate; AJV errors: ${JSON.stringify(
      validate.errors,
    )}`,
  );
});

test('Story #5378: evidence for the quality-preview gate validates against the schema', () => {
  const validate = makeValidator();
  const ok = validate(evidenceDoc([evidenceRecord('quality-preview')]));
  assert.equal(ok, true, JSON.stringify(validate.errors));
});

test('evidence recorded under a retired preview gate name still validates', () => {
  const names = ['quality-preview', 'quality-preview-mi'];
  const gateNames = deriveCloseValidationGateNames();
  for (const name of names) {
    assert.ok(!gateNames.includes(name), `${name} is historical only`);
  }
  const validate = makeValidator();
  const ok = validate(evidenceDoc(names.map(evidenceRecord)));
  assert.equal(ok, true, JSON.stringify(validate.errors));
});

test('AC-2: every close-validation gate name is a member of the schema gateName enum', () => {
  const enumValues = new Set(gateNameEnum());
  const gateNames = deriveCloseValidationGateNames();

  // Guard against a refactor that silently empties the gate list and lets the
  // ⊆ check pass vacuously: the two gates this Story exists to cover MUST be
  // derivable from the live gate builder.
  assert.ok(
    gateNames.includes('coverage-capture'),
    'coverage-capture must be derivable from buildDefaultGates()',
  );
  for (const name of [
    ...Object.values(BASELINES_GATE_NAMES),
    'quality-preview-crap',
  ]) {
    assert.ok(
      gateNames.includes(name),
      `${name} must be derivable from buildDefaultGates()`,
    );
  }

  for (const name of gateNames) {
    assert.ok(
      enumValues.has(name),
      `close-validation gate "${name}" is not in the validation-evidence gateName enum — ` +
        'evidence for it will fail schema validation. Add it to the enum in ' +
        '.agents/schemas/validation-evidence.schema.json (a schema bump per its own ' +
        '"additions require a schema bump" contract).',
    );
  }
});

test('a file from the commit-keyed version is invalid, so nothing in it counts', () => {
  const validate = makeValidator();
  const { contentDigest: _drop, ...rest } = evidenceRecord('lint');
  const record = { ...rest, commitSha: '0123456789abcdef' };
  assert.equal(validate({ ...evidenceDoc([record]), schemaVersion: 1 }), false);
  assert.equal(validate(evidenceDoc([record])), false);
});

test('AC-2 anchor: the handoff sources its gates from buildDefaultGates', () => {
  // If the handoff stops building its list there, the derivation above must be
  // re-anchored on the new source rather than silently drifting.
  assert.match(readFileSync(HANDOFF_GATES_PATH, 'utf8'), /buildDefaultGates/);
});
