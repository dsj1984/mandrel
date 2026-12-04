// The gates-and-baselines skill must teach the refresh-commit subject that
// check-baselines' refresh-ack phase actually matches.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
);
const read = (rel) => readFileSync(path.join(repoRoot, rel), 'utf8');

const SKILL_DIR = '.agents/skills/core/gates-and-baselines';

// Read from source rather than exported: an export only this test imports
// would land on the production dead-exports ratchet.
function refreshTag() {
  const source = read(
    '.agents/scripts/lib/orchestration/check-baselines/phases/refresh-ack.js',
  );
  const matches = [...source.matchAll(/const REFRESH_TAG = '([^']+)';/g)];
  assert.equal(matches.length, 1, 'refresh-ack.js declares REFRESH_TAG once');
  assert.match(source, /commit\.subject\.includes\(REFRESH_TAG\)/);
  return matches[0][1];
}

function subjectExamples(markdown) {
  return [...markdown.matchAll(/`(chore\(baselines\): [^`]+)`/g)].map(
    (m) => m[1],
  );
}

test('the skill capsule pins a refresh subject carrying the gate tag', () => {
  const tag = refreshTag();
  const examples = subjectExamples(read(`${SKILL_DIR}/SKILL.md`));
  assert.ok(examples.length > 0, 'SKILL.md shows a refresh subject example');
  for (const subject of examples) {
    assert.ok(
      subject.includes(tag),
      `subject example ${JSON.stringify(subject)} lacks ${JSON.stringify(tag)}`,
    );
  }
});

test('the reference procedure commits a subject carrying the gate tag', () => {
  const tag = refreshTag();
  const reference = read(`${SKILL_DIR}/reference.md`);
  const subject = reference
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.startsWith('chore(baselines):'));
  assert.ok(subject, 'reference.md procedure shows the commit subject');
  assert.ok(subject.includes(tag));
});

test('neither skill file prescribes a body trailer the gate never reads', () => {
  for (const file of ['SKILL.md', 'reference.md']) {
    assert.doesNotMatch(
      read(`${SKILL_DIR}/${file}`),
      /baseline-refresh: true/,
      `${file} still prescribes the unread body trailer`,
    );
  }
});
