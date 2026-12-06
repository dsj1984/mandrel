/**
 * The commit types commitlint accepts, the types release-please files into
 * changelog sections, and the list git-conventions.md states are one set;
 * the shipped close-phase copy accepts every one of them.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { isConventionalSubject } from '../../.agents/scripts/lib/orchestration/single-story-close/phases/conventional-subject.js';
import commitlintConfig from '../../commitlint.config.js';

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
);
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const sorted = (types) => [...types].sort();

const commitlintTypes = sorted(commitlintConfig.rules['type-enum'][2]);

test('commitlint type-enum equals release-please changelog-sections', () => {
  const { packages } = JSON.parse(read('release-please-config.json'));
  for (const [name, pkg] of Object.entries(packages)) {
    assert.deepEqual(
      sorted(pkg['changelog-sections'].map((s) => s.type)),
      commitlintTypes,
      `release-please package "${name}" changelog-sections`,
    );
  }
});

test('git-conventions.md lists the same types', () => {
  const line = read('.agents/rules/git-conventions.md').match(
    /^- Types:([\s\S]*?)\.$/m,
  );
  assert.ok(line, 'git-conventions.md has no "- Types:" list');
  const listed = [...line[1].matchAll(/`(\w+):`/g)].map((m) => m[1]);
  assert.deepEqual(sorted(listed), commitlintTypes);
});

test('the shipped close phase accepts every commitlint type', () => {
  for (const type of commitlintTypes) {
    assert.equal(
      isConventionalSubject(`${type}: subject`),
      true,
      `conventional-subject.js rejects "${type}:" — add it to its type list`,
    );
  }
  assert.equal(isConventionalSubject('wip: subject'), false);
});
