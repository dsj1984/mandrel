/**
 * The rules tier is held to the contract instructions.md § 1.F states:
 * § 1.F names exactly the files in `.agents/rules/`, and every on-demand
 * rule opens with its one-line "applies when" scope header, because an
 * agent decides whether to read an on-demand rule from that line alone.
 */

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
);
const RULES_DIR = path.join(REPO_ROOT, '.agents', 'rules');

function sectionF() {
  const body = readFileSync(
    path.join(REPO_ROOT, '.agents', 'instructions.md'),
    'utf8',
  );
  const start = body.search(/^### F\. /m);
  assert.ok(start >= 0, 'instructions.md has no "### F." section');
  const rest = body.slice(start);
  const bodyStart = rest.indexOf('\n') + 1;
  const end = rest.slice(bodyStart).search(/^#{2,3} /m);
  return end < 0 ? rest : rest.slice(0, bodyStart + end);
}

/** Rule filenames named in `text`, ignoring the paths links point at. */
function ruleNames(text) {
  const names = text.match(/[\w-]+\.md/g) ?? [];
  return new Set(names);
}

/** The first non-blank line after the H1, with emphasis markers removed. */
function openingLine(file) {
  const lines = readFileSync(path.join(RULES_DIR, file), 'utf8').split('\n');
  const h1 = lines.findIndex((l) => /^# /.test(l));
  const first = lines.slice(h1 + 1).find((l) => l.trim() !== '') ?? '';
  return first.replace(/[*_]/g, '');
}

describe('rules tier contract (instructions.md § 1.F)', () => {
  const section = sectionF();
  const split = section.indexOf('on-demand set');
  assert.ok(split >= 0, '§ 1.F must name its "on-demand set"');
  const alwaysOn = ruleNames(section.slice(0, split));
  const onDemand = ruleNames(section.slice(split));
  const onDisk = readdirSync(RULES_DIR)
    .filter((f) => f.endsWith('.md'))
    .sort();

  it('lists exactly the files in .agents/rules/', () => {
    assert.deepEqual([...new Set([...alwaysOn, ...onDemand])].sort(), onDisk);
  });

  it('places no rule in both tiers', () => {
    for (const name of onDemand) assert.ok(!alwaysOn.has(name), name);
  });

  it('opens every on-demand rule with an "applies when" line', () => {
    for (const name of onDemand) {
      assert.match(
        openingLine(name),
        /applies when/i,
        `${name} must open with its "applies when" scope line`,
      );
    }
  });
});
