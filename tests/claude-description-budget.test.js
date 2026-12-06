/**
 * The payload's Claude Code listing budget: every shipped workflow carries a
 * `claude-description`, each inside the per-entry ceiling and all of them
 * inside the total.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { claudeDescription } from '../.agents/scripts/lib/claude/command-description.js';
import { expectedClaudeCommands } from '../.agents/scripts/lib/claude/commands-projection.js';
import { projectClaudeDescriptions } from '../.agents/scripts/lib/claude/description-budget.js';
import { extractDescription } from '../.agents/scripts/lib/mandrel-catalog.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const WORKFLOWS = path.join(ROOT, '.agents', 'workflows');

const payload = new Map(
  fs
    .readdirSync(WORKFLOWS)
    .filter((name) => name.endsWith('.md'))
    .sort()
    .map((name) => [name, fs.readFileSync(path.join(WORKFLOWS, name), 'utf8')]),
);

test('every payload workflow carries a claude-description inside both ceilings', () => {
  const findings = [];
  projectClaudeDescriptions(payload, {
    requireKey: true,
    warn: (line) => findings.push(line.trim()),
  });
  assert.deepEqual(findings, []);
});

test('each claude-description is a plain one-line YAML scalar', () => {
  for (const [name, content] of payload) {
    const short = claudeDescription(content);
    assert.match(short, /^[A-Za-z]/, `${name}: must start with a letter`);
    assert.doesNotMatch(short, /: | #/, `${name}: ": " or " #" needs quoting`);
    assert.ok(
      content.includes(`\nclaude-description: ${short}\n`),
      `${name}: must sit on one line`,
    );
  }
});

test('the long description stays the canonical one', () => {
  for (const [name, content] of payload) {
    const long = extractDescription(content);
    assert.ok(long, `${name}: description is missing`);
    assert.notEqual(long, claudeDescription(content), name);
  }
});

test('the projected command carries the short description, not the long one', () => {
  const commands = expectedClaudeCommands({
    projectRoot: ROOT,
    localSrc: path.join(ROOT, 'no-local-workflows'),
  });
  for (const [name, content] of payload) {
    const projected = commands.get(name);
    assert.equal(extractDescription(projected), claudeDescription(content));
    assert.doesNotMatch(projected, /^claude-description:/m, name);
  }
});
