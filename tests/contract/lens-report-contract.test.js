// Every audit lens's report templates, run through the real audit-to-stories
// parser and cross-check, and held to what the lens preamble declares.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { AUDIT_LENSES } from '../../.agents/scripts/lib/audit-to-stories/audit-lenses.js';
import { parseAuditReport } from '../../.agents/scripts/lib/audit-to-stories/parse-audit-md.js';
import {
  auditReportFailures,
  tallyBySeverity,
} from '../../.agents/scripts/lib/audit-to-stories/report-cross-check.js';
import { escapeRegExp } from '../../.agents/scripts/lib/util/regex.js';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
);
const read = (rel) => readFileSync(path.join(REPO_ROOT, rel), 'utf8');
const readLens = (lens) => read(`.agents/workflows/audit-${lens}.md`);

/** Only what differs per lens; everything else is the core skeleton. */
const LENS_REPORTS = Object.freeze({
  accessibility: {
    title: 'Accessibility Audit Report',
    sections: ['Runtime Verification'],
    fields: ['WCAG', 'Evidence'],
  },
  adrs: {
    title: 'Decisions-Log (ADR) Audit Report',
    sections: ['Decision Coverage'],
    fields: [],
  },
  'agent-text': {
    title: 'Agent Text Audit Report',
    sections: ['Text Inventory'],
    fields: ['Verdict', 'Conversion', 'Bytes'],
  },
  architecture: {
    title: 'Architecture & Clean Code Review',
    sections: ['Triage Summary', 'Architecture Guardrail Coverage'],
    fields: ['Impact', 'Category'],
  },
  baselines: {
    title: 'Baseline & Ratchet Audit Report',
    sections: [],
    fields: [],
  },
  'clean-code': {
    title: 'Clean Code Audit Report',
    sections: ['Dead Code Inventory', 'Technical Debt Backlog'],
    fields: [],
  },
  'data-model': {
    title: 'Data Model & Persistence Audit Report',
    sections: ['Low-Hanging Fruit', 'Live Schema Verification'],
    fields: ['Evidence'],
  },
  dependencies: {
    title: 'Dependency Audit Report',
    sections: [
      'Health Summary',
      'Upgrade Batches',
      'Recommended Removals/Replacements',
    ],
    fields: [],
  },
  devops: {
    title: 'DevOps Audit Report',
    sections: ['Proposed Implementation Roadmap'],
    fields: [],
  },
  documentation: {
    title: 'Documentation Audit Report',
    sections: ['Target Set Coverage'],
    fields: ['Category'],
  },
  exceptions: {
    title: 'Exception & Override Audit Report',
    sections: [],
    fields: [],
  },
  lean: {
    title: 'Lean Audit Report',
    sections: [],
    fields: ['Replacement', 'Lean'],
  },
  mobile: {
    title: 'Mobile Audit Report',
    sections: ['Runtime Viewport Pass'],
    fields: ['Evidence'],
  },
  navigability: {
    title: 'Navigability Audit Report',
    sections: [],
    fields: ['Route / Door', 'Persona(s)'],
  },
  performance: {
    title: 'Performance Audit Report',
    sections: ['Low-Hanging Fruit'],
    fields: ['Evidence'],
  },
  policies: {
    title: 'Policy Consistency Audit Report',
    sections: ['Claims Coverage'],
    fields: ['Policy', 'Implementation', 'Backing', 'Direction'],
  },
  privacy: {
    title: 'Privacy Audit Report',
    sections: ['Privacy Scorecard'],
    fields: ['Impact'],
  },
  quality: {
    title: 'Testing & Quality Assurance Audit',
    sections: ['Test Strategy Assessment'],
    fields: ['Category'],
  },
  'red-team': {
    title: 'Red-Team Audit Report',
    sections: ['Adversary Model'],
    fields: ['Adversary', 'Path', 'Evidence', 'Reproduction'],
  },
  resilience: {
    title: 'Resilience Audit Report',
    sections: [
      'Dependency Inventory',
      'Signal Path',
      'Corrections',
      'Verified strengths',
    ],
    fields: ['Dependency'],
  },
  security: {
    title: 'Security Audit Report',
    sections: ['Defensive Recommendations'],
    fields: ['CWE ID', 'Baseline MUST', 'Boundary'],
  },
  seo: {
    title: 'SEO & GEO Audit Report',
    sections: ['Detailed Audit Table', 'GEO-Specific Recommendations'],
    fields: ['Category'],
  },
  sre: {
    title: 'Release Readiness Audit Report',
    sections: ['Release Readiness Checklist'],
    fields: ['Category'],
  },
  'state-machines': {
    title: 'State Machine Audit Report',
    sections: ['State Inventory', 'Refactor Sketch'],
    fields: ['Variables', 'Reachable Path', 'Explicit Form'],
  },
  'ux-ui': {
    title: 'UX/UI Audit Report',
    sections: ['Micro-animation Opportunities'],
    fields: [],
  },
});

/**
 * Fenced blocks inside every `## <heading>` section, fences skipped when
 * finding section boundaries.
 */
function sectionFences(md, heading) {
  const blocks = [];
  let inSection = false;
  let fence = null;
  for (const line of md.split(/\r?\n/)) {
    if (fence) {
      if (/^```\s*$/.test(line)) {
        if (inSection) blocks.push(fence.join('\n'));
        fence = null;
      } else fence.push(line);
      continue;
    }
    if (/^```/.test(line)) fence = [];
    else if (/^## /.test(line)) inSection = line.slice(3).trim() === heading;
  }
  return blocks;
}

const CORE_SKELETON = sectionFences(
  read('.agents/workflows/helpers/audit-lens-core.md'),
  'Report envelope & finding-block skeleton {#report-envelope}',
)[0];
const [CORE_SUMMARY, CORE_FINDINGS_BODY] = CORE_SKELETON.split(
  /^## Detailed Findings\s*$/m,
);
const CORE_FINDINGS = `## Detailed Findings${CORE_FINDINGS_BODY}`;

/**
 * The template as an auditor fills it: the core's Executive Summary and
 * Detailed Findings where the lens adds none, tally placeholders counted.
 *
 * @returns {{ markdown: string, findings: object[] }}
 */
function fillReport(template, sourceReport) {
  let markdown = template;
  if (!/^## Executive Summary\s*$/m.test(markdown)) {
    const lines = markdown.split('\n');
    lines.splice(
      lines.findIndex((l) => /^# /.test(l)) + 1,
      0,
      '',
      CORE_SUMMARY,
    );
    markdown = lines.join('\n');
  }
  if (!/^## Detailed Findings\s*$/m.test(markdown)) {
    markdown = `${markdown}\n\n${CORE_FINDINGS}`;
  }
  const findings = parseAuditReport({ markdown, sourceReport });
  const tally = tallyBySeverity(findings);
  markdown = markdown.replace(/^.*Severity tally:.*$/gm, (line) =>
    line.replace(
      /\b(Critical|High|Medium|Low) <n>/g,
      (_, level) => `${level} ${tally[level.toLowerCase()]}`,
    ),
  );
  return { markdown, findings };
}

/** Bold tokens in the preamble paragraph that names the report path. */
function preambleDeclarations(md) {
  const anchor = 'Write the report to';
  const paragraph =
    md
      .split(/\r?\n\s*\r?\n/)
      .map((p) => p.replace(/\s+/g, ' '))
      .find((p) => p.includes(anchor)) ?? '';
  const declarations = paragraph.slice(paragraph.indexOf(anchor));
  const bold = [...declarations.matchAll(/\*\*([^*]+?)\*\*/g)].map((m) =>
    m[1].replace(/\s+/g, ' ').trim(),
  );
  return {
    fields: bold.filter((b) => b.endsWith(':')).map((b) => b.slice(0, -1)),
    sections: bold.filter((b) => !b.endsWith(':')),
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

/**
 * @param {{ title: string, sections: string[], fields: string[] }} row
 * @returns {string[]} one message per contract breach.
 */
function lensContractFailures(lens, md, row) {
  const out = [];
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(md)?.[1] ?? '';
  if (frontmatter.includes('High/Medium/Low')) {
    out.push('description says "High/Medium/Low", not the canonical scale');
  }

  const declared = preambleDeclarations(md);
  const sorted = (xs) => [...xs].sort();
  if (
    JSON.stringify(sorted(declared.fields)) !==
      JSON.stringify(sorted(row.fields)) ||
    JSON.stringify(sorted(declared.sections)) !==
      JSON.stringify(sorted(row.sections))
  ) {
    out.push(
      `preamble declares ${JSON.stringify(declared)}, contract row is ${JSON.stringify({ fields: row.fields, sections: row.sections })}`,
    );
  }

  const additions = sectionFences(md, 'Report additions');
  if (additions.length !== 1) {
    return [
      ...out,
      `Report additions holds ${additions.length} templates, not 1`,
    ];
  }
  const [template] = additions;
  for (const section of row.sections) {
    if (!new RegExp(`^## ${escapeRegExp(section)}\\s*$`, 'm').test(template)) {
      out.push(`template lacks declared section "## ${section}"`);
    }
  }
  for (const field of row.fields) {
    if (!template.includes(`**${field}:**`)) {
      out.push(`template lacks declared field "**${field}:**"`);
    }
  }

  const sourceReport = `audit-${lens}-results.md`;
  const notApplicable = sectionFences(md, 'Not-applicable report');
  for (const [i, report] of [template, ...notApplicable].entries()) {
    const label = i === 0 ? 'template' : 'not-applicable report';
    if (report.trimStart().split('\n')[0] !== `# ${row.title}`) {
      out.push(`${label} does not open with "# ${row.title}"`);
    }
    const { markdown, findings } = fillReport(report, sourceReport);
    if (!/^Self-cross-check: kept \S+ \/ dropped \S+\.?\s*$/m.test(markdown)) {
      out.push(`${label} carries no Self-cross-check line`);
    }
    if (i > 0 && findings.length > 0) {
      out.push(`${label} parses to ${findings.length} findings`);
    }
    const failures = auditReportFailures({
      reports: [{ sourceReport, markdown }],
      findings,
      allowMissingTally: false,
      failOnReportFailures: false,
      logger: { warn() {} },
    });
    for (const f of failures) out.push(`${label} fails cross-check: ${f.kind}`);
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
  it('a trust-boundary security finding parses with its extra fields intact', () => {
    const { title } = LENS_REPORTS.security;
    const markdown = [
      `# ${title}`,
      '',
      '## Detailed Findings',
      '',
      '### `src/webhooks/deliver.js` — Webhook URL fetched without host validation',
      '',
      '- **Dimension:** Resource & file handling',
      '- **Severity:** High',
      '- **CWE ID:** CWE-918',
      '- **Baseline MUST:** none — trust-boundary class',
      '- **Boundary:** tenant admin → webhook URL → host allowlist (absent) → server-side fetch → internal metadata service → response body returned to caller',
      '- **Location:** `src/webhooks/deliver.js:42`',
      '- **Current State:** `fetch(config.url)` runs with no host check.',
      '- **Recommendation & Rationale:** Resolve and allowlist the host before fetching.',
      '- **Acceptance signal:** a regression test asserting a loopback URL is refused.',
      '',
    ].join('\n');

    const findings = parseAuditReport({
      markdown,
      sourceReport: 'audit-security-results.md',
      repoRoot: REPO_ROOT,
    });
    assert.equal(findings.length, 1);
    const [finding] = findings;
    assert.equal(finding.severity, 'high');
    assert.equal(finding.dimension, 'resource & file handling');
    assert.equal(finding.location, 'src/webhooks/deliver.js:42');
    assert.equal(finding.rawFields['cwe id'], 'CWE-918');
    assert.equal(
      finding.rawFields['baseline must'],
      'none — trust-boundary class',
    );
    assert.match(
      finding.rawFields.boundary,
      /^tenant admin → .* → response body/,
    );
  });

  it('the quality lens keeps its Property-Based Testing row with N/A', () => {
    const [template] = sectionFences(readLens('quality'), 'Report additions');
    assert.match(template, /^\|\s*Property-Based Testing\s*\|.*\bN\/A\b/m);
  });

  it('the clean-code lens keeps its dead-code table columns', () => {
    const [template] = sectionFences(
      readLens('clean-code'),
      'Report additions',
    );
    assert.match(
      template,
      /^## Dead Code Inventory\s+\|\s*File\s*\|\s*Symbol \/ Block\s*\|\s*Type\s*\|\s*Estimated LOC\s*\|$/m,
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

  it('a preamble field the template lacks', () => {
    const failures = lensContractFailures(
      lens,
      md.replace('- **Reproduction:**', '- **Repro:**'),
      row,
    );
    assert.ok(failures.some((f) => f.includes('"**Reproduction:**"')));
  });

  it('a preamble section the template lacks', () => {
    const failures = failuresAfter('## Adversary Model\n', '## Adversaries\n');
    assert.ok(failures.some((f) => f.includes('"## Adversary Model"')));
  });

  it('a preamble declaration the contract row does not know', () => {
    const failures = failuresAfter(
      '**Reproduction:** (see Report additions)',
      '**Reproduction:** and **Blast Radius:** (see Report additions)',
    );
    assert.ok(failures.some((f) => f.startsWith('preamble declares')));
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

  it('a template whose tally line is missing', () => {
    const failures = failuresAfter(
      'Severity tally: Critical <n> / High <n> / Medium <n> / Low <n>\nEvidence split',
      'Evidence split',
    );
    assert.ok(failures.includes('template fails cross-check: missing-tally'));
  });
});

describe('audit-to-stories documents what the code emits', () => {
  const workflow = read('.agents/workflows/audit-to-stories.md');

  it('names every report failure kind', () => {
    const kinds = new Set(
      [
        ...read(
          '.agents/scripts/lib/audit-to-stories/report-cross-check.js',
        ).matchAll(/kind: '([a-z-]+)'/g),
      ].map((m) => m[1]),
    );
    assert.ok(kinds.has('duplicate-tally'));
    for (const kind of kinds) {
      assert.ok(workflow.includes(`\`${kind}\``), `workflow omits ${kind}`);
    }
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
