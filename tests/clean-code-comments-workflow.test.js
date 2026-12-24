/**
 * /clean-code-comments workflow contract.
 *
 * A structural assertion over the authored workflow, its role file and the
 * generated catalog. It does not run the workflow; it pins the decisions the
 * prompt settles up front so a later edit cannot quietly reopen them.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { normalizeProse } from './helpers/doc-assert.js';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const read = (...parts) => readFileSync(path.join(REPO_ROOT, ...parts), 'utf8');
const source = read('.agents', 'workflows', 'clean-code-comments.md');
const role = read('.agents', 'agents', 'comment-classifier.md');
const charter = source.match(/## Charter\n[\s\S]*?```text\n([\s\S]*?)\n```/)[1];

/** Every phrase occurs in `text`, whatever the line wrapping. */
function mentions(text, phrases, label) {
  const prose = normalizeProse(text);
  for (const phrase of phrases) {
    assert.ok(prose.includes(normalizeProse(phrase)), `${label}: ${phrase}`);
  }
}

describe('clean-code-comments workflow contract', () => {
  it('carries both frontmatter descriptions', () => {
    const frontmatter = source.match(/^---\n([\s\S]*?)\n---\n/)[1];
    assert.match(frontmatter, /^description: >-$/m);
    assert.match(frontmatter, /^claude-description: \S.{10,}$/m);
  });

  it('is listed in the generated workflows catalog', () => {
    assert.ok(
      read('.agents', 'docs', 'workflows.md').includes('clean-code-comments'),
    );
  });

  it('documents the scope arguments and the run directory', () => {
    mentions(
      source,
      [
        '<path-or-glob>',
        '--changed',
        '--base',
        '--exclude',
        '--resume',
        'temp/comment-audit/<run-id>/',
      ],
      'scope',
    );
  });

  it('names five phases and three gates', () => {
    for (const phase of [
      '## Phase 0 — Inventory and cost preview',
      '## Phase 1 — Classify',
      '## Phase 2 — Skeptic (maker-blind)',
      '## Phase 3 — Findings',
      '## Phase 4 — Deliver, one PR per area',
    ]) {
      assert.ok(source.includes(phase), phase);
    }
    mentions(
      source,
      ['**1 — Cost**', '**2 — Findings**', '**3 — Delivery**'],
      'gates',
    );
    assert.match(source, /There is no `--yes`/);
  });

  it('charter: six categories in a fixed order, each with a fixed action', () => {
    const order = [
      '1. Excuse',
      '2. Decision Record',
      '3. Stale',
      '4. Tautology',
      '5. Frivolous',
      '6. Valuable',
    ].map((heading) => charter.indexOf(heading));
    assert.ok(order.every((at) => at >= 0));
    assert.deepEqual(
      order,
      [...order].sort((a, b) => a - b),
    );
    mentions(
      charter,
      [
        '- Valuable: keep. Or trim',
        '- Tautology, Frivolous: delete.',
        '- Stale: delete, or trim',
        '- Excuse: delete, and name the root cause',
        'the comment is deleted once the ADR is accepted',
      ],
      'actions',
    );
  });

  it('charter: settles the questions the ad-hoc run had to ask', () => {
    mentions(
      charter,
      [
        'constrains more than one module',
        'is NOT architecture-significant',
        'grouped by root cause, one issue per defect',
        'tests included',
        'fixtures and snapshots',
        'generated code',
        'one pull request per area',
      ],
      'settled decisions',
    );
  });

  it('charter: trims remove words only, and JSDoc type tags are not judged', () => {
    mentions(
      charter,
      [
        'A trim may only remove words.',
        'Do not judge its type tags',
        '@typedef, @callback, @property, @template',
        'When unsure between deleting and keeping, keep.',
      ],
      'mechanical rules',
    );
  });

  it('agents never edit source', () => {
    assert.match(source, /\*\*Agents judge; scripts edit\.\*\*/);
    assert.match(source, /\*\*Agents never edit source\.\*\*/);
    assert.match(role, /\*\*You never edit a source file\.\*\*/);
    assert.match(role, /Your \*\*only\*\* write is the verdict file/);
  });

  it('dispatches the role-scoped classifier for both passes', () => {
    assert.match(source, /`subagent_type: comment-classifier` per batch/);
    assert.match(source, /`comment-classifier` per skeptic batch/);
    assert.match(role, /^name: comment-classifier$/m);
    assert.match(role, /^model: sonnet$/m);
  });

  it('the skeptic is maker-blind, scoped and final', () => {
    mentions(
      source,
      [
        '**only** the Excuse,\nDecision Record and Stale verdicts',
        "It never carries the\nclassifier's reason.",
        "**The skeptic's\nverdict is final, and the caller never overrides either pass.**",
        'Assume the claimed category is wrong.',
      ],
      'skeptic',
    );
    assert.match(role, /you are \*\*maker-blind\*\*/);
  });

  it('files Excuses through /audit-to-stories and lands ADRs first', () => {
    mentions(
      source,
      [
        '/audit-to-stories <run-dir>/audit-code-comments-results.json',
        'hand `excuseReport` to',
        '`audit::custom`',
        '**ADRs first.**',
        '**A\n   project with no decisions log gets no ADR**',
        'An Excuse comment is deleted only when its group is `filed`',
      ],
      'findings',
    );
  });

  it('delivers one verified, comment-only PR per area', () => {
    mentions(
      source,
      [
        'comment-audit.js apply --run-id <run-id> --area <area>',
        'comment-audit.js verify --base origin/<baseBranch>',
        'it must exit 0 **before**\n   the formatter runs',
        'none above 200 edited files',
        '**one dedicated worktree**',
        '/git-deliver --pr',
        'keep-overrides.json',
      ],
      'delivery',
    );
  });

  it('the role file states the verdict shape the schema enforces', () => {
    const schema = JSON.parse(
      read('.agents', 'schemas', 'comment-verdict.schema.json'),
    );
    const { properties } = schema.definitions.verdict;
    for (const category of properties.category.enum) {
      assert.ok(role.includes(`\`${category}\``), category);
    }
    for (const field of Object.keys(properties)) {
      assert.ok(role.includes(`\`${field}\``), field);
    }
  });
});
