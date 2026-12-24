/**
 * The `[REDUNDANT]` advisories `/mandrel-update` shows from `sync-agentrc`:
 * following every one of them leaves the config valid against the schema.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  collectRedundantAdvisories,
  syncAgentrc,
} from '../../.agents/scripts/lib/config/sync-agentrc.js';
import { getAgentrcValidator } from '../../.agents/scripts/lib/config-schema.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';

let tmpRoot;

function writeJson(p, obj) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
}

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

/**
 * Delete a dotted path from a plain object. Used to materialise the
 * "follow the advice" hypothetical so we can re-validate.
 */
function deletePath(obj, dotted) {
  const parts = dotted.split('.');
  let cursor = obj;
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (cursor == null || typeof cursor !== 'object') return;
    cursor = cursor[parts[i]];
  }
  if (cursor && typeof cursor === 'object') {
    delete cursor[parts[parts.length - 1]];
  }
}

function makeFixtureProject() {
  const root = path.join(tmpRoot, 'project');
  fs.mkdirSync(root, { recursive: true });
  writeJson(path.join(root, 'package.json'), {
    name: 'contract-fixture',
    version: '0.0.0',
    type: 'module',
    scripts: { test: 'echo ok' },
  });
  // Minimum config that validates — schema-required keys at their
  // canonical defaults, plus the identity placeholders the schema
  // requires.
  writeJson(path.join(root, '.agentrc.json'), {
    $schema: './.agents/schemas/agentrc.schema.json',
    project: {
      paths: { agentRoot: '.agents', docsRoot: 'docs', tempRoot: 'temp' },
    },
    github: { owner: 'acme', repo: 'demo', operatorHandle: '@octocat' },
  });
  return root;
}

beforeEach(() => {
  tmpRoot = makeTempDir('mandrel-update-contract-');
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('mandrel-update contract — advisories are schema-safe', () => {
  it('following every [REDUNDANT] advisory leaves the config schema-valid', () => {
    const projectRoot = makeFixtureProject();
    const result = syncAgentrc({ projectRoot });
    assert.equal(result.status, 'noop');

    const cfg = readJson(path.join(projectRoot, '.agentrc.json'));
    for (const change of result.changes) {
      if (change.op !== 'REDUNDANT') continue;
      deletePath(cfg, change.path);
    }

    const validate = getAgentrcValidator();
    const valid = validate(cfg);
    assert.ok(
      valid,
      `following [REDUNDANT] advice produced an invalid config: ${
        validate.errors
          ?.map((e) => `${e.instancePath || '(root)'} ${e.message}`)
          .join(' | ') ?? '(no error details)'
      }`,
    );
  });

  it('never flags schema-required canonical paths as [REDUNDANT]', () => {
    // Regression guard for the original athportal report: a consumer
    // carrying the canonical `project.paths.{agentRoot,docsRoot,tempRoot}`
    // values must never see those keys in the advisory list.
    const projectRoot = makeFixtureProject();
    const result = syncAgentrc({ projectRoot });
    const flagged = result.changes
      .filter((c) => c.op === 'REDUNDANT')
      .map((c) => c.path);
    for (const required of [
      'project.paths.agentRoot',
      'project.paths.docsRoot',
      'project.paths.tempRoot',
    ]) {
      assert.ok(
        !flagged.includes(required),
        `schema-required key ${required} must never be advised for deletion`,
      );
    }
  });
});

describe('mandrel-update contract — collectRedundantAdvisories respects the schema', () => {
  it('honours a synthetic schema’s required arrays when injected', () => {
    // Synthetic schema that mirrors the project-paths constraint:
    // `required` lists the leaf at its immediate parent.
    const schema = {
      type: 'object',
      properties: {
        a: {
          type: 'object',
          required: ['locked'],
          properties: {
            locked: { type: 'string' },
            optional: { type: 'string' },
          },
        },
      },
    };
    const defaults = { a: { locked: 'x', optional: 'y' } };
    const project = { a: { locked: 'x', optional: 'y' } };
    const out = collectRedundantAdvisories(project, defaults, schema);
    const paths = out.map((c) => c.path).sort();
    // `a.locked` is schema-required → suppressed.
    // `a.optional` is removable → flagged.
    assert.deepEqual(paths, ['a.optional']);
  });
});
