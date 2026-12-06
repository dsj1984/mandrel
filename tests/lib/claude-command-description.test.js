import assert from 'node:assert/strict';
import test from 'node:test';

import { load } from 'js-yaml';

import {
  applyClaudeDescription,
  CLAUDE_DESCRIPTION_MAX,
  CLAUDE_DESCRIPTION_TOTAL_MAX,
  claudeDescription,
} from '../../.agents/scripts/lib/claude/command-description.js';
import { projectClaudeDescriptions } from '../../.agents/scripts/lib/claude/description-budget.js';

/** The findings one projection reports, without the warn-line prefix. */
function findingsOf(sources, opts) {
  const lines = [];
  projectClaudeDescriptions(new Map(sources), {
    ...opts,
    warn: (line) => lines.push(line.replace(/^ {2}budget {3}/, '')),
  });
  return lines;
}

const BOTH = [
  '---',
  'description: >-',
  '  The long description, folded over',
  '  two lines.',
  'claude-description: Plan work into Stories.',
  'dispatchModel: haiku',
  '---',
  '',
  '# Body',
  '',
].join('\n');

test('claudeDescription: reads an inline value', () => {
  assert.equal(claudeDescription(BOTH), 'Plan work into Stories.');
});

test('claudeDescription: collapses a folded value to one line', () => {
  const source =
    '---\ndescription: long\nclaude-description: >-\n  Audit the thing\n  and report.\n---\n';
  assert.equal(claudeDescription(source), 'Audit the thing and report.');
});

test('claudeDescription: null without the key, without a value, without frontmatter', () => {
  assert.equal(claudeDescription('---\ndescription: x\n---\n'), null);
  assert.equal(
    claudeDescription('---\ndescription: x\nclaude-description:\n---\n'),
    null,
  );
  assert.equal(claudeDescription('# Body\nclaude-description: no\n'), null);
});

test('applyClaudeDescription: the short value replaces description and its key is dropped', () => {
  assert.equal(
    applyClaudeDescription(BOTH),
    [
      '---',
      'description: Plan work into Stories.',
      'dispatchModel: haiku',
      '---',
      '',
      '# Body',
      '',
    ].join('\n'),
  );
});

test('applyClaudeDescription: a workflow without the key is returned unchanged', () => {
  const source = '---\ndescription: >-\n  Only the long one.\n---\n\n# Body\n';
  assert.equal(applyClaudeDescription(source), source);
  assert.equal(
    applyClaudeDescription('# No frontmatter\n'),
    '# No frontmatter\n',
  );
});

test('applyClaudeDescription: becomes the description when none was authored', () => {
  const source = '---\ncommand: true\nclaude-description: Short.\n---\nBody\n';
  assert.equal(
    applyClaudeDescription(source),
    '---\ncommand: true\ndescription: Short.\n---\nBody\n',
  );
});

test('applyClaudeDescription: keeps CRLF line endings', () => {
  const source =
    '---\r\nclaude-description: Short.\r\ndescription: Long.\r\n---\r\nBody\r\n';
  assert.equal(
    applyClaudeDescription(source),
    '---\r\ndescription: Short.\r\n---\r\nBody\r\n',
  );
});

const withShort = (text) =>
  `---\ndescription: long\nclaude-description: ${text}\n---\n`;

test('projectClaudeDescriptions: nothing to report inside both ceilings', () => {
  const sources = [
    ['a.md', withShort('Plan work.')],
    ['local.md', '---\ndescription: no short key\n---\n'],
  ];
  assert.deepEqual(findingsOf(sources), []);
});

test('projectClaudeDescriptions: names the file and the overage past the per-entry ceiling', () => {
  const sources = [
    ['long.md', withShort('x'.repeat(CLAUDE_DESCRIPTION_MAX + 7))],
  ];
  assert.deepEqual(findingsOf(sources), [
    `long.md: claude-description is ${CLAUDE_DESCRIPTION_MAX + 7} characters, 7 over the ${CLAUDE_DESCRIPTION_MAX} ceiling`,
  ]);
});

test('projectClaudeDescriptions: reports the overage past the total ceiling', () => {
  const each = 100;
  const count = CLAUDE_DESCRIPTION_TOTAL_MAX / each + 1;
  const sources = Array.from({ length: count }, (_, i) => [
    `w${i}.md`,
    withShort('x'.repeat(each)),
  ]);
  assert.deepEqual(findingsOf(sources), [
    `claude-description total is ${count * each} characters, ${each} over the ${CLAUDE_DESCRIPTION_TOTAL_MAX} ceiling`,
  ]);
});

test('projectClaudeDescriptions: requireKey reports a workflow without the key', () => {
  const sources = [['bare.md', '---\ndescription: long only\n---\n']];
  assert.deepEqual(findingsOf(sources, { requireKey: true }), [
    'bare.md: no claude-description',
  ]);
});

test('projectClaudeDescriptions: applies each short description and leaves the rest alone', () => {
  const bare = '---\ndescription: no short key\n---\n';
  const projected = projectClaudeDescriptions(
    new Map([
      ['a.md', withShort('Plan work.')],
      ['bare.md', bare],
    ]),
  );
  assert.deepEqual(
    [...projected],
    [
      ['a.md', '---\ndescription: Plan work.\n---\n'],
      ['bare.md', bare],
    ],
  );
});

const folded = (text) =>
  `---\ndescription: long\nclaude-description: >-\n  ${text}\n---\nBody\n`;
const projectedDescription = (source) =>
  load(/^---\n([\s\S]*?)\n---\n/.exec(applyClaudeDescription(source))[1])
    .description;

test('applyClaudeDescription: quotes folded text a plain scalar would misread', () => {
  for (const text of [
    'Audit: the thing',
    'Fix issue #2 and report',
    '`npm` wrapper for upgrades',
    'Ends with a colon:',
    'Says "quoted" things: twice',
  ]) {
    assert.equal(projectedDescription(folded(text)), text);
  }
});

test('applyClaudeDescription: leaves safe folded text and inline values as authored', () => {
  assert.equal(
    applyClaudeDescription(folded('Plan work into Stories.')),
    '---\ndescription: Plan work into Stories.\n---\nBody\n',
  );
  const inline =
    '---\ndescription: long\nclaude-description: "Audit: the thing"\n---\nBody\n';
  assert.equal(
    applyClaudeDescription(inline),
    '---\ndescription: "Audit: the thing"\n---\nBody\n',
  );
  assert.equal(projectedDescription(inline), 'Audit: the thing');
});
