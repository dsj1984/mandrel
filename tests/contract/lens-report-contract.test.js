// What every audit lens adds to its report, held to one row per lens: a report
// carrying the lens's example fields and sections must be valid.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import {
  auditFinding,
  plantReport,
} from '../../.agents/scripts/lib/audit-to-stories/__tests__/fixtures/audit-report.js';
import { AUDIT_LENSES } from '../../.agents/scripts/lib/audit-to-stories/audit-lenses.js';
import {
  findingsOfReport,
  readReport,
} from '../../.agents/scripts/lib/audit-to-stories/read-report.js';
import { renderReport } from '../../.agents/scripts/lib/audit-to-stories/render-report.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
);
const read = (rel) => readFileSync(path.join(REPO_ROOT, rel), 'utf8');
const readLens = (lens) => read(`.agents/workflows/audit-${lens}.md`);

/** What each lens adds to the shared report. */
const LENS_REPORTS = Object.freeze({
  accessibility: {
    sections: ['Runtime Verification'],
    fields: ['WCAG', 'Evidence'],
  },
  adrs: {
    sections: ['Decision Coverage'],
    fields: [],
  },
  'agent-text': {
    sections: ['Text Inventory'],
    fields: ['Verdict', 'Conversion', 'Bytes'],
  },
  architecture: {
    sections: ['Triage Summary', 'Architecture Guardrail Coverage'],
    fields: ['Category'],
  },
  baselines: {
    sections: ['Gate Surface Health', 'Tightening Ledger', 'Dropped Hotspots'],
    fields: [],
  },
  'clean-code': {
    sections: ['Dead Code Inventory', 'Technical Debt Backlog'],
    fields: [],
  },
  'data-model': {
    sections: ['Low-Hanging Fruit', 'Live Schema Verification'],
    fields: ['Evidence'],
  },
  dependencies: {
    sections: [
      'Health Summary',
      'Upgrade Batches',
      'Recommended Removals/Replacements',
    ],
    fields: [],
  },
  devops: {
    sections: ['Proposed Implementation Roadmap'],
    fields: [],
  },
  documentation: {
    sections: ['Target Set Coverage'],
    fields: [],
  },
  exceptions: {
    sections: ['Exception Inventory', 'Undecided', 'Dropped Clusters'],
    fields: [],
  },
  lean: {
    sections: [],
    fields: ['Replacement', 'Lean'],
  },
  mobile: {
    sections: ['Runtime Viewport Pass'],
    fields: ['Evidence'],
  },
  navigability: {
    sections: [],
    fields: ['Route / Door', 'Persona(s)'],
  },
  performance: {
    sections: ['Low-Hanging Fruit'],
    fields: ['Evidence'],
  },
  policies: {
    sections: ['Claims Coverage'],
    fields: ['Policy', 'Implementation', 'Backing', 'Direction'],
  },
  privacy: {
    sections: ['Privacy Scorecard'],
    fields: [],
  },
  quality: {
    sections: ['Test Strategy Assessment'],
    fields: [],
  },
  'red-team': {
    sections: ['Adversary Model'],
    fields: ['Adversary', 'Path', 'Evidence', 'Reproduction'],
  },
  resilience: {
    sections: [
      'Dependency Inventory',
      'Signal Path',
      'Corrections',
      'Verified strengths',
    ],
    fields: ['Dependency'],
  },
  security: {
    sections: ['Defensive Recommendations'],
    fields: ['CWE ID', 'Baseline MUST', 'Boundary'],
  },
  seo: {
    sections: ['Detailed Audit Table', 'GEO-Specific Recommendations'],
    fields: [],
  },
  sre: {
    sections: ['Release Readiness Checklist'],
    fields: [],
  },
  'state-machines': {
    sections: ['State Inventory', 'Refactor Sketch'],
    fields: ['Variables', 'Reachable Path', 'Explicit Form'],
  },
  'ux-ui': {
    sections: ['Micro-animation Opportunities'],
    fields: [],
  },
});

/**
 * A lens's `## Report additions`: its `extra` fields are the bullets before
 * the first `###`, and each `###` is a section with its example body.
 *
 * @returns {{ dimension: string, extra: Record<string, string>,
 *   sections: Array<{ heading: string, body: string }> }}
 */
function reportAdditions(md) {
  const text = `${md.split(/^## Report additions$/m)[1] ?? ''}\n`;
  const [intro, ...parts] = text.split(/^### /m);
  const extra = [
    ...intro.matchAll(/^- \*\*([^*]+):\*\* ([\s\S]*?)(?=\n- |\n\n)/gm),
  ].map(([, label, body]) => [label, body]);
  return {
    dimension: /^`dimension`: ([\s\S]*?)\n\n/m.exec(text)?.[1] ?? '',
    extra: Object.fromEntries(extra),
    sections: parts.map((part) => {
      const end = part.indexOf('\n');
      return { heading: part.slice(0, end), body: part.slice(end).trim() };
    }),
  };
}

/** Dimensions a lens names for an absent scanner; only the core's one is allowed. */
function absentScannerDimensions(md) {
  const named = [];
  for (const paragraph of md.split(/\r?\n\s*\r?\n/)) {
    const flat = paragraph.replace(/\s+/g, ' ');
    for (const sentence of flat.split(/(?<=[.;])\s+(?=[A-Z`*(])/)) {
      if (!/\b(?:absent|not installed)\b/i.test(sentence)) continue;
      if (
        !/\b(?:scanner|checker|profiler|binary|not installed)\b/i.test(sentence)
      )
        continue;
      for (const m of sentence.matchAll(
        /(?:`([^`]+)`|\*\*([^*]+)\*\*)\s+(?:finding|gap)\b|\(([A-Z][A-Za-z &]+?) gap\)/g,
      )) {
        named.push(m[1] ?? m[2] ?? m[3]);
      }
    }
  }
  return named.filter((d) => d !== 'Standardization');
}

/** A report carrying the lens's example fields and sections. */
function exampleReport(lens, { extra, sections }) {
  const file = plantReport(makeTempDir('lens-example-'), {
    lens,
    findings: [auditFinding({ extra })],
    sections,
  });
  return readReport(file);
}

/**
 * @param {{ sections: string[], fields: string[] }} row
 * @returns {string[]} one message per contract breach.
 */
function lensContractFailures(lens, md, row) {
  const out = [];
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(md)?.[1] ?? '';
  if (frontmatter.includes('High/Medium/Low')) {
    out.push('description says "High/Medium/Low", not the canonical scale');
  }

  const additions = reportAdditions(md);
  if (!additions.dimension) out.push('names no dimension values');
  const declared = {
    fields: Object.keys(additions.extra),
    sections: additions.sections.map((s) => s.heading),
  };
  if (!isDeepStrictEqual(declared, row)) {
    out.push(
      `lens adds ${JSON.stringify(declared)}, contract row is ${JSON.stringify(row)}`,
    );
  }

  const { report, problems } = exampleReport(lens, additions);
  out.push(...problems);
  if (report) {
    const view = renderReport(report);
    for (const { heading, body } of additions.sections) {
      if (!view.includes(`## ${heading}\n\n${body}\n`)) {
        out.push(`the view lost the ${heading} section`);
      }
    }
  }

  for (const dimension of absentScannerDimensions(md)) {
    out.push(
      `absent scanner filed under "${dimension}", not the core's Low Standardization`,
    );
  }
  return out;
}

describe('every audit lens meets the report contract', () => {
  it('has one contract row per canonical lens', () => {
    assert.deepEqual(
      Object.keys(LENS_REPORTS).sort(),
      [...AUDIT_LENSES].sort(),
    );
  });

  for (const lens of AUDIT_LENSES) {
    it(`audit-${lens}`, () => {
      assert.deepEqual(
        lensContractFailures(lens, readLens(lens), LENS_REPORTS[lens]),
        [],
      );
    });
  }
});

describe('lens-specific report content the contract rows cannot express', () => {
  const sectionBody = (lens, heading) =>
    reportAdditions(readLens(lens)).sections.find((s) => s.heading === heading)
      .body;

  it('a trust-boundary security finding keeps its extra fields', () => {
    const extra = {
      'CWE ID': 'CWE-918',
      'Baseline MUST': 'none — trust-boundary class',
      Boundary:
        'tenant admin → webhook URL → host allowlist (absent) → server-side fetch → internal metadata service → response body returned to caller',
    };
    assert.deepEqual(
      Object.keys(extra),
      Object.keys(reportAdditions(readLens('security')).extra),
    );
    const { report } = exampleReport('security', { extra, sections: [] });
    const [finding] = findingsOfReport(report, 'audit-security-results.json');
    assert.deepEqual(finding.extra, extra);
    const view = renderReport(report);
    for (const [label, value] of Object.entries(extra)) {
      assert.ok(view.includes(`- **${label}:** ${value}\n`), label);
    }
  });

  it('the quality lens keeps its Property-Based Testing row with N/A', () => {
    assert.match(
      sectionBody('quality', 'Test Strategy Assessment'),
      /^\|\s*Property-Based Testing\s*\|.*\bN\/A\b/m,
    );
  });

  it('the clean-code lens keeps its dead-code table columns', () => {
    assert.match(
      sectionBody('clean-code', 'Dead Code Inventory'),
      /^\|\s*File\s*\|\s*Symbol \/ Block\s*\|\s*Type\s*\|\s*Estimated LOC\s*\|$/m,
    );
  });
});

describe('the contract check catches each drift shape', () => {
  const lens = 'red-team';
  const md = readLens(lens);
  const row = LENS_REPORTS[lens];
  const failuresAfter = (from, to) => {
    assert.ok(md.includes(from), `fixture anchor missing: ${from}`);
    return lensContractFailures(lens, md.replace(from, to), row);
  };

  it('a field the contract row does not know', () => {
    const failures = failuresAfter('- **Reproduction:**', '- **Repro:**');
    assert.ok(failures.some((f) => f.startsWith('lens adds')));
  });

  it('a section the contract row does not know', () => {
    const failures = failuresAfter(
      '### Adversary Model\n',
      '### Adversaries\n',
    );
    assert.ok(failures.some((f) => f.startsWith('lens adds')));
  });

  it('a section with no example body', () => {
    const [head] = md.split('### Adversary Model\n');
    const failures = lensContractFailures(
      lens,
      `${head}### Adversary Model\n`,
      row,
    );
    assert.ok(failures.some((f) => f.startsWith('sections[0].body')));
  });

  it('no dimension values', () => {
    const failures = failuresAfter('`dimension`: `Attack', '`Attack');
    assert.ok(failures.includes('names no dimension values'));
  });

  it('a High/Medium/Low description', () => {
    const failures = failuresAfter(
      'lens that runs on any project.',
      'lens that runs on any project; emit a High/Medium/Low report.',
    );
    assert.ok(failures.some((f) => f.includes('High/Medium/Low')));
  });

  it('an absent scanner filed under another dimension', () => {
    const failures = failuresAfter(
      '## Step 1: Evaluation dimensions\n',
      '## Step 1: Evaluation dimensions\n\nA scanner absent for a detected ecosystem is an `Attack Path` finding.\n',
    );
    assert.ok(failures.some((f) => f.includes('"Attack Path"')));
  });
});

describe('audit-to-stories documents what the code emits', () => {
  const workflow = read('.agents/workflows/audit-to-stories.md');

  it('names the report failure kind', () => {
    const scan = read('.agents/scripts/lib/audit-to-stories/scan.js');
    const kinds = new Set(
      [...scan.matchAll(/kind: '([a-z-]+)'/g)].map((m) => m[1]),
    );
    assert.deepEqual([...kinds], ['invalid-report']);
    assert.ok(workflow.includes('`invalid-report`'));
  });

  it('offers the --severity values the CLI help lists', () => {
    const help = /Lowest severity to include \(([^)]+)\)/.exec(
      read('.agents/scripts/audit-to-stories.js'),
    )?.[1];
    const offered = [...workflow.matchAll(/--severity <([a-z|]+\|[a-z|]+)>/g)];
    assert.ok(help && offered.length > 0);
    for (const [, values] of offered) assert.equal(values, help);
  });
});
