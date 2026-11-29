/**
 * The canonical lens list against the shipped lens workflows: every
 * `/audit-<lens>` workflow that writes a report must be canonical, or its
 * findings fall back to `audit::custom` and the label bootstrap never creates
 * the lens's own label.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import { __testing } from '../../.agents/scripts/audit-to-stories.js';
import { AUDIT_LABEL_TAXONOMY } from '../../.agents/scripts/lib/audit-to-stories/audit-label-taxonomy.js';
import {
  AUDIT_LENSES,
  auditLabelsForFindings,
} from '../../.agents/scripts/lib/audit-to-stories/audit-lenses.js';

const WORKFLOWS = path.join(
  import.meta.dirname,
  '..',
  '..',
  '.agents',
  'workflows',
);

/** `audit-to-stories` consumes reports; it is not a lens. */
const NOT_A_LENS = new Set(['to-stories']);

const ADRS_REPORT = `# ADR Audit Report

Severity tally: Critical 0 / High 0 / Medium 1 / Low 0

## Detailed Findings

#### \`docs/decisions.md\` — Accepted ADR the tree has outgrown

- **Dimension:** Claim drift
- **Severity:** Medium
- **Location:** \`docs/decisions.md:10\`
- **Current State:** The ADR names a module that no longer exists.
- **Recommendation & Rationale:** Supersede it with the current design.
- **Acceptance signal:** The ADR names only modules that exist.
`;

describe('AUDIT_LENSES', () => {
  it('names every shipped audit-<lens> workflow, in sorted order', () => {
    const lenses = fs
      .readdirSync(WORKFLOWS)
      .map((name) => name.match(/^audit-(.+)\.md$/)?.[1])
      .filter((lens) => lens && !NOT_A_LENS.has(lens))
      .sort();
    assert.deepEqual([...AUDIT_LENSES], lenses);
  });

  it('gives the adrs lens its own bootstrap label', () => {
    const names = AUDIT_LABEL_TAXONOMY.map((label) => label.name);
    assert.ok(names.includes('audit::adrs'));
  });
});

describe('an audit-adrs-results.md report', () => {
  it('is labelled audit::adrs with no custom-lens warning', async () => {
    const sourceReport = 'temp/audits/audit-results/audit-adrs-results.md';
    const warnings = [];
    const plan = await __testing.buildPlan(
      { glob: 'unused', useProvider: false },
      {
        collectReportPathsImpl: async () => [sourceReport],
        readReportsImpl: (paths) =>
          paths.map((p) => ({ sourceReport: p, markdown: ADRS_REPORT })),
        logger: { warn: (m) => warnings.push(m) },
      },
    );

    assert.equal(plan.findings.length, 1);
    assert.deepEqual(auditLabelsForFindings(plan.findings), ['audit::adrs']);
    assert.deepEqual(
      warnings.filter((w) => w.includes('names no canonical lens')),
      [],
    );
  });
});
