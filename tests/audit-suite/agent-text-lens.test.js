/**
 * Contract tests for the `audit-agent-text` lens: registration and routing,
 * the Text Inventory, the claim classes, the keep bar and its guards, the
 * open-count rung, the boundaries, and a report in the lens template.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveLensTier } from '../../.agents/scripts/lib/audit-suite/index.js';
import { selectAudits } from '../../.agents/scripts/lib/audit-suite/selector.js';
import {
  isCanonicalLens,
  lensFromSourceReport,
} from '../../.agents/scripts/lib/audit-to-stories/audit-lenses.js';
import { parseAuditReport } from '../../.agents/scripts/lib/audit-to-stories/parse-audit-md.js';
import { assertDocMentions } from '../helpers/doc-assert.js';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
);
const read = (rel) => readFileSync(path.join(REPO_ROOT, rel), 'utf8');

const LENS = 'audit-agent-text';
const lens = read(`.agents/workflows/${LENS}.md`);
const rules = JSON.parse(read('.agents/schemas/audit-rules.json'));

const DIMENSIONS = [
  'Restates Code',
  'Already Enforced',
  'Enforceable',
  'Duplicate',
  'Unreachable',
  'Obsolete Scaffold',
  'Verbose',
];
const CLASSES = [...DIMENSIONS.slice(0, 6), 'Judgment'];

test('audit-rules.json registers the lens as a cumulative gate1/gate3 lens with no target', () => {
  const entry = rules.audits[LENS];
  assert.ok(entry, `${LENS} is not registered`);
  assert.equal(entry.scope, 'cumulative');
  assert.equal(entry.target, undefined);
  assert.deepEqual(entry.triggers.gates, ['gate1', 'gate3']);
  assert.ok(!entry.triggers.filePatterns.includes('**/*'));
  assert.equal(resolveLensTier(LENS), 'cumulative');
});

test('every keyword is specific: multi-word or a named entry doc', () => {
  for (const keyword of rules.audits[LENS].triggers.keywords) {
    assert.ok(
      /\s/.test(keyword) || /\.md$/.test(keyword),
      `keyword "${keyword}" would match ordinary ticket prose`,
    );
  }
});

test('the report basename labels findings audit::agent-text', () => {
  assert.ok(isCanonicalLens('agent-text'));
  assert.equal(
    lensFromSourceReport('temp/audits/audit-agent-text-results.md'),
    'agent-text',
  );
});

test('the selector routes the lens for agent-text files and not for a source-only change', async () => {
  const provider = {
    getTicket: async () => ({
      title: 'Speed up the checkout rule engine',
      body: 'Refactor the skill matcher and update the docs.',
    }),
  };
  const route = async (changedFiles) =>
    (await selectAudits({ ticketId: 1, gate: 'gate1', provider, changedFiles }))
      .selectedAudits;

  for (const file of [
    'AGENTS.md',
    'packages/tools/skills/deploy/SKILL.md',
    '.agents/rules/git-conventions.md',
    '.cursor/rules/style.mdc',
  ]) {
    assert.ok((await route([file])).includes(LENS), `${file} did not route`);
  }
  assert.ok(!(await route(['src/orders/checkout.js'])).includes(LENS));
});

test('lens: declares itself static and read-only, delegates to the core and names its report', () => {
  assertDocMentions(lens, /\*\*static and read-only\*\*/);
  assertDocMentions(lens, /runs no agent, builds no clone/);
  assertDocMentions(lens, /edits or deletes nothing/);
  assert.ok(lens.includes('(helpers/audit-lens-core.md)'));
  assert.ok(lens.includes(`{{auditResultsDir}}/${LENS}-results.md`));
});

test('lens: the Text Inventory comes before any finding and names its columns and tiers', () => {
  assert.ok(
    lens.includes(
      '\n## Step 0: Text Inventory (mandatory, before any finding)\n',
    ),
  );
  assertDocMentions(
    lens,
    /path, bytes, load tier, inbound-link count \(`git grep` on the path\), open count, and claim counts per class/,
  );
  for (const tier of ['always', 'on-demand', 'invoked', 'orphan']) {
    assert.ok(lens.includes(`\n- \`${tier}\` — `), `no load tier ${tier}`);
  }
  const template = lens.slice(lens.indexOf('# Agent Text Audit Report'));
  const inventory = template.indexOf('\n## Text Inventory\n');
  assert.ok(inventory > 0);
  assert.ok(template.indexOf('\n## Detailed Findings\n') > inventory);
});

test('lens: names seven classes with their evidence and seven Dimension values', () => {
  assert.equal(DIMENSIONS.length, 7);
  assert.ok(lens.includes(`\`${DIMENSIONS.join(' | ')}\``));
  assert.ok(lens.includes(`- **Dimension:** [${DIMENSIONS.join(' | ')}]`));
  const step = lens.slice(
    lens.indexOf('## Step 1: Classify every claim'),
    lens.indexOf('## Step 2'),
  );
  for (const name of CLASSES) {
    assert.ok(step.includes(`\n- **${name}:** `), `no class ${name}`);
  }
  const evidenced = step.match(/Evidence:\s/g) ?? [];
  assert.equal(evidenced.length, 5);
  assertDocMentions(
    step,
    /zero opens over a stated window of at least 200 sessions/,
  );
  assertDocMentions(step, /produces \*\*no finding\*\* unless it is `Verbose`/);
  assertDocMentions(
    lens,
    /cannot be produced is classed `Judgment`, never guessed/,
  );
});

test('lens: the Obsolete Scaffold class names five shapes with verdicts and its exemptions', () => {
  const step = lens.slice(
    lens.indexOf('\n- **Obsolete Scaffold:** '),
    lens.indexOf('\n- **Judgment:** '),
  );
  assert.equal((step.match(/Evidence:\s/g) ?? []).length, 1);
  for (const [shape, verdict] of [
    ['Verification ritual', /`Delete`\.$/],
    ['Emphasis booster', /`Trim`: the token goes, the rule stays\.$/],
    ['Scripted reasoning', /`Delete`, or `Trim` to the outcome\.$/],
    ['Needless order', /`Trim` to the goal and completion criterion\.$/],
    ['Unexplained delegation', /`Trim` to when it is worthwhile\.$/],
  ]) {
    const start = step.indexOf(`\n  - *${shape}* — `);
    assert.ok(start >= 0, `no shape ${shape}`);
    const end = step.indexOf('\n  - *', start + 1);
    const body = step
      .slice(start, end > 0 ? end : step.indexOf('\n\n', start))
      .replace(/\s+/g, ' ')
      .trim();
    assert.match(body, verdict, `${shape} has no verdict`);
  }
  const exempt = step.slice(step.indexOf('\n  Exempt: '));
  for (const exemption of [
    /an approval or HITL stop/,
    /a security MUST or a rules-file normative keyword/,
    /a required report field/,
    /order a script consumes or whose skipping is destructive/,
    /a stated context-cost, isolation or parallelism reason, or a guard hook on its role file/,
  ]) {
    assertDocMentions(exempt, exemption);
  }
  assertDocMentions(lens, /A `Trim` only removes words/);
  assertDocMentions(
    lens,
    /`always` or `invoked` `Obsolete Scaffold` text, never `High` alone/,
  );
});

test('lens: states the keep bar and both guards', () => {
  assertDocMentions(
    lens,
    /kept without a finding only when all four hold: it is a judgment no check can decide; it is reachable; it has one home; and it is stated once, concisely/,
  );
  assertDocMentions(
    lens,
    /A security MUST never gets a `Delete` or `Trim` verdict on usage or duplication evidence — only `Convert`/,
  );
  assertDocMentions(lens, /A recommendation never proposes new prose/);
});

test('lens: the open-count rung is optional and never faked', () => {
  assert.ok(
    lens.includes('\n### Open count (optional rung — skip, never fake)\n'),
  );
  assertDocMentions(
    lens,
    /the column is `n\/a` and no finding may rest on usage/,
  );
  assertDocMentions(lens, /An always-loaded file is never judged by opens/);
  assertDocMentions(lens, /Read tool-call paths only/);
});

test('lens: dependency-materialized text is inventoried as vendored and never reported', () => {
  assertDocMentions(
    lens,
    /inventoried for byte cost with owner `vendored` and never produces a finding/,
  );
});

test('lens: grades severity with code-span anchors and files one finding per file and class', () => {
  for (const level of ['High', 'Medium', 'Low']) {
    assert.ok(lens.includes(`\n- \`${level}\` — `), `no ${level} anchor`);
  }
  assertDocMentions(lens, /one finding per \(file, class\) pair/);
});

test('lens: defers to its five sibling lenses in code spans, with no relative link', () => {
  const boundaries = lens.slice(
    lens.indexOf('## Boundaries'),
    lens.indexOf('## Subject'),
  );
  for (const sibling of [
    'audit-documentation',
    'audit-baselines',
    'audit-adrs',
    'audit-exceptions',
    'audit-lean',
  ]) {
    assert.ok(
      boundaries.includes(`- \`${sibling}\` keeps`),
      `no boundary for ${sibling}`,
    );
  }
  assert.ok(!boundaries.includes(']('));
});

test('lens: the body stays within its own 10,000-byte bar', () => {
  assert.ok(Buffer.byteLength(lens) <= 10000);
});

test('a report in the lens template parses with its findings attributed to the lens', () => {
  const markdown = [
    '# Agent Text Audit Report',
    '',
    '## Executive Summary',
    '',
    'Self-cross-check: kept 1 / dropped 0.',
    'Severity tally: Critical 0 / High 0 / Medium 1 / Low 0',
    'Bytes: -412 B always-loaded, -0 B on-demand possible.',
    '',
    '## Text Inventory',
    '',
    'Open-count window: n/a.',
    '',
    '| File | Bytes | Tier | Owner | Inbound links | Opens | Claims per class |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    '| `AGENTS.md` | 2210 | always | project | 3 | n/a | Already Enforced 2 |',
    '',
    '## Detailed Findings',
    '',
    '### `AGENTS.md` — Commit-subject rules restate the commitlint config',
    '',
    '- **Dimension:** Already Enforced',
    '- **Severity:** Medium',
    '- **Verdict:** Delete',
    '- **Conversion:** none',
    '- **Bytes:** -412 B always-loaded',
    '- **Location:** `AGENTS.md:14`, `AGENTS.md:19`',
    '- **Current State:** `commitlint.config.js` already rejects both shapes.',
    '- **Recommendation & Rationale:** Delete both claims; the hook says it.',
    '- **Acceptance signal:** The file is 412 bytes smaller and commits still lint.',
  ].join('\n');
  const findings = parseAuditReport({
    markdown,
    sourceReport: `temp/audits/${LENS}-results.md`,
    repoRoot: REPO_ROOT,
  });
  assert.equal(findings.length, 1);
  assert.equal(findings[0].severity, 'medium');
  assert.equal(findings[0].dimension, 'already enforced');
});
