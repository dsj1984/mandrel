/**
 * The suite-wide findings contract conformance gate.
 *
 * Every non-retired audit lens report must be machine-visible to the
 * `audit-to-stories` pipeline. The shared finding-block
 * skeleton, severity scale, self-cross-check, and execution strategy are
 * single-sourced into `helpers/audit-lens-core.md`, and each lens carries only
 * its own frontmatter, preamble, `{{changedFiles}}` fence, and lens-specific
 * dimensions. This gate therefore asserts a **composition** contract rather
 * than per-lens template byte-identity:
 *
 *   - the shared core exposes a `## Detailed Findings` finding-block skeleton
 *     that renders — through the real `parseAuditReport` — to a finding with a
 *     recognized severity, a recognized dimension key, and a harvested
 *     `Location:` into `files[]`;
 *   - the three absorbed helpers (severity-scale / self-check / dual-path) are
 *     gone and no lens references them;
 *   - each lens references the core, keeps its own `{{changedFiles}}` fence,
 *     names its canonical `{{auditResultsDir}}/audit-<lens>-results.md` path,
 *     and states subagent dispatch as its execution path.
 *
 * The parsed report contract consumed by `audit-to-stories` is unchanged: the
 * `parseAuditReport` findings-contract units at the bottom still pin the exact
 * field normalisation the pipeline relies on.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { AUDIT_LENSES } from '../../audit-to-stories/audit-lenses.js';
import {
  __testing,
  parseAuditReport,
} from '../../audit-to-stories/parse-audit-md.js';

const RETIRED_LENSES = Object.freeze(['lighthouse']);
const isRetiredLens = (lens) => RETIRED_LENSES.includes(lens);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WORKFLOWS_DIR = path.resolve(
  __dirname,
  '..',
  '..',
  '..',
  '..',
  'workflows',
);
const HELPERS_DIR = path.join(WORKFLOWS_DIR, 'helpers');
const CORE_HELPER = path.join(HELPERS_DIR, 'audit-lens-core.md');

/** Helpers absorbed into `audit-lens-core.md` and deleted. */
const ABSORBED_HELPERS = Object.freeze([
  'audit-severity-scale.md',
  'audit-self-check.md',
  'audit-dual-path.md',
]);

const RECOGNIZED_SEVERITIES = new Set(['critical', 'high', 'medium', 'low']);
const DIMENSION_KEYS = ['dimension', 'category', 'area', 'type'];

const NON_RETIRED_LENSES = AUDIT_LENSES.filter((lens) => !isRetiredLens(lens));

function readLens(lens) {
  return fs.readFileSync(path.join(WORKFLOWS_DIR, `audit-${lens}.md`), 'utf8');
}

/**
 * Extract the fenced ```markdown report-template block that contains the
 * `## Detailed Findings` section — the exact finding-block skeleton the core
 * mandates and every lens composes onto.
 */
function extractReportTemplate(md) {
  const lines = md.split(/\r?\n/);
  let inFence = false;
  let buf = null;
  for (const line of lines) {
    if (!inFence && /^```markdown\s*$/.test(line)) {
      inFence = true;
      buf = [];
      continue;
    }
    if (inFence && /^```\s*$/.test(line)) {
      const body = buf.join('\n');
      if (body.includes('## Detailed Findings')) return body;
      inFence = false;
      buf = null;
      continue;
    }
    if (inFence) buf.push(line);
  }
  return null;
}

describe('audit-lens-core shared contract (Story #4665)', () => {
  const coreMd = fs.readFileSync(CORE_HELPER, 'utf8');
  const coreTemplate = extractReportTemplate(coreMd);

  it('single-sources the core helper and deletes the three absorbed helpers', () => {
    assert.ok(
      fs.existsSync(CORE_HELPER),
      'helpers/audit-lens-core.md does not exist',
    );
    for (const gone of ABSORBED_HELPERS) {
      assert.ok(
        !fs.existsSync(path.join(HELPERS_DIR, gone)),
        `helpers/${gone} should be absorbed into audit-lens-core.md and deleted`,
      );
    }
  });

  it('exposes a Detailed Findings finding-block skeleton', () => {
    assert.ok(
      coreTemplate,
      'audit-lens-core.md has no ```markdown skeleton containing "## Detailed Findings"',
    );
  });

  it('the skeleton parses to a finding with a recognized severity and dimension', () => {
    const findings = parseAuditReport({
      markdown: coreTemplate,
      sourceReport: 'temp/audits/audit-security-results.md',
    });
    assert.ok(findings.length >= 1, 'core skeleton parsed to zero findings');
    const [first] = findings;
    assert.ok(
      RECOGNIZED_SEVERITIES.has(first.severity),
      `core skeleton severity "${first.severity}" is not on the Critical|High|Medium|Low scale`,
    );
    const hasDimensionKey = DIMENSION_KEYS.some((k) =>
      Object.hasOwn(first.rawFields, k),
    );
    assert.ok(
      hasDimensionKey,
      'core skeleton finding carries no dimension/category/area/type field',
    );
  });

  it('harvests the mandated Location bullet into files[]', () => {
    const [first] = parseAuditReport({
      markdown: coreTemplate,
      sourceReport: 'temp/audits/audit-security-results.md',
    });
    assert.ok(
      first.files.length >= 1,
      'core skeleton Location bullet was not harvested into files[]',
    );
  });

  it('documents the severity scale, self-cross-check, severity order and the Acceptance signal field', () => {
    // All five canonical levels: without `info`, a lens had no sanctioned way to grade a
    // below-Low finding and improvised words the parser resolves to no
    // severity — dropping the finding from every severity-filtered run.
    assert.match(
      coreTemplate,
      /\*\*Severity:\*\*\s*\[Critical \| High \| Medium \| Low \| Info\]/,
      'core skeleton does not offer the full canonical Critical|High|Medium|Low|Info scale',
    );
    assert.ok(
      coreTemplate.includes('**Acceptance signal:**'),
      'core skeleton has no Acceptance signal field',
    );
    // The per-finding Agent Prompt was retired — nothing read it
    // that the Recommendation did not already carry.
    assert.ok(
      !coreTemplate.includes('Agent Prompt'),
      'core skeleton still carries the retired Agent Prompt field',
    );
    assert.match(
      coreMd,
      /descending severity order/,
      'audit-lens-core.md does not require Detailed Findings in severity order',
    );
    assert.ok(
      /##\s+Severity scale/.test(coreMd),
      'audit-lens-core.md has no Severity scale section',
    );
    assert.ok(
      /self-cross-check/i.test(coreMd),
      'audit-lens-core.md has no self-cross-check section',
    );
    assert.ok(
      /subagent_type: auditor/.test(coreMd),
      'audit-lens-core.md does not name the subagent_type: auditor dispatch',
    );
  });
});

describe('lens composition contract (Story #4665)', () => {
  for (const lens of NON_RETIRED_LENSES) {
    describe(`audit-${lens}`, () => {
      const md = readLens(lens);

      it('references the shared audit-lens-core helper', () => {
        assert.ok(
          md.includes('](helpers/audit-lens-core.md)'),
          `audit-${lens} does not reference helpers/audit-lens-core.md — the shared contract is not composed`,
        );
      });

      it('keeps its own {{changedFiles}} substitution fence', () => {
        assert.ok(
          md.includes('{{changedFiles}}'),
          `audit-${lens} dropped its {{changedFiles}} fence — the anchor a caller fills with its change set must stay per-file`,
        );
      });

      it('names its canonical audit output path', () => {
        assert.ok(
          md.includes(`{{auditResultsDir}}/audit-${lens}-results.md`),
          `audit-${lens} does not name its canonical output path`,
        );
      });

      it('does not re-reference the three absorbed helpers', () => {
        for (const gone of ABSORBED_HELPERS) {
          assert.ok(
            !md.includes(`](helpers/${gone})`),
            `audit-${lens} still links the absorbed helper helpers/${gone}`,
          );
        }
      });

      it('states subagent dispatch as its execution path', () => {
        assert.ok(
          /subagent_type: auditor/.test(md),
          `audit-${lens} does not state the subagent_type: auditor execution path`,
        );
      });
    });
  }
});

describe('each project-specific lens decides its own applicability', () => {
  /** Lens → how the auditor decides the project is out of scope. */
  const APPLICABILITY = Object.freeze({
    accessibility:
      /\[web-target check\]\(helpers\/audit-lens-core\.md#web-target\)/,
    mobile: /\[web-target check\]\(helpers\/audit-lens-core\.md#web-target\)/,
    seo: /\[web-target check\]\(helpers\/audit-lens-core\.md#web-target\)/,
    'ux-ui': /\[web-target check\]\(helpers\/audit-lens-core\.md#web-target\)/,
    navigability: /neither `routeGlobs` nor `navRegistry` set/,
    'data-model': /no ORM dependency, no migrations directory/,
    policies: /When it is empty the lens does not apply/,
    resilience: /declares an integration SDK or HTTP-client dependency/,
    adrs: /Neither `<docsRoot>\/decisions\.md` nor `<docsRoot>\/decisions\/` exists/,
  });

  for (const [lens, check] of Object.entries(APPLICABILITY)) {
    it(`audit-${lens} names its check and ends in a not-applicable report`, () => {
      const md = readLens(lens).replace(/\s+/g, ' ');
      assert.match(md, check);
      assert.match(md, /not-applicable report/);
    });
  }

  it('the core states the web-target check and the report shape once', () => {
    const coreMd = fs.readFileSync(CORE_HELPER, 'utf8');
    assert.match(coreMd, /### Web-target check \{#web-target\}/);
    assert.match(coreMd, /### Not-applicable report \{#not-applicable\}/);
  });

  it('no lens leaves the decision to a selector', () => {
    for (const lens of NON_RETIRED_LENSES) {
      assert.doesNotMatch(
        readLens(lens),
        /audit-rules\.json|audit-suite\/selector|the selector/,
        `audit-${lens} still points at the selector`,
      );
    }
  });
});

describe('ecosystem-detected Step 0 rungs (Story #5583)', () => {
  const coreMd = fs.readFileSync(CORE_HELPER, 'utf8');

  it('AC-1: a manual run resolves a literal {{auditResultsDir}} to <tempRoot>/audits/audit-results', () => {
    assert.match(
      coreMd,
      /manual\s+`\/audit-<lens>`\s+invocation[\s\S]{0,200}literal string `\{\{auditResultsDir\}\}`/,
      'audit-lens-core.md does not say what a literal {{auditResultsDir}} means on a manual run',
    );
    assert.ok(
      coreMd.includes('<project.paths.tempRoot>/audits/audit-results') &&
        coreMd.includes('`temp/audits/audit-results` by default'),
      'audit-lens-core.md does not name <tempRoot>/audits/audit-results (temp/audits/audit-results by default) as the manual report path',
    );
    assert.match(
      coreMd,
      /other artifact a lens writes[\s\S]{0,200}`\{\{auditOutputDir\}\}`/,
      'audit-lens-core.md does not keep non-report lens artifacts under {{auditOutputDir}}',
    );
  });

  it('AC-2: the core defines manifest-based detection and the absent-vs-inapplicable rule', () => {
    for (const manifest of [
      'package.json',
      'pyproject.toml',
      'setup.cfg',
      'requirements*.txt',
      'go.mod',
      'Cargo.toml',
      '.github/workflows/',
      'cloudbuild*.yaml',
      '.gitlab-ci.yml',
      'azure-pipelines.yml',
    ]) {
      assert.ok(
        coreMd.includes(`\`${manifest}`),
        `audit-lens-core.md ecosystem detection omits the ${manifest} manifest`,
      );
    }
    assert.match(
      coreMd,
      /\*\*Absent is a gap\.\*\*[\s\S]{0,80}\*\*detected\*\*[\s\S]{0,120}Low-severity `Standardization` finding/,
      'audit-lens-core.md does not keep a missing scanner for a detected ecosystem as a gap',
    );
    assert.match(
      coreMd,
      /\*\*Inapplicable is never a finding\.\*\*[\s\S]{0,200}\*\*not detected\*\*[\s\S]{0,120}never a finding,\s+not even a Low one/,
      'audit-lens-core.md does not make an undetected-ecosystem scanner inapplicable and never a finding',
    );
  });

  /** Lens → Python instruments that must appear in its battery (AC-3). */
  const PYTHON_RUNGS = Object.freeze({
    'clean-code': ['radon', 'vulture', 'duplicate-code'],
    architecture: ['pydeps', 'lint-imports', 'vulture'],
    quality: ['coverage report', '.pytest_cache', 'hypothesis'],
    security: ['pip-audit', 'bandit'],
    devops: ['pyproject.toml', 'pre-commit'],
    performance: ['py-spy', 'cProfile', 'tracemalloc'],
  });

  for (const [lens, instruments] of Object.entries(PYTHON_RUNGS)) {
    it(`AC-3: audit-${lens} carries a Python rung and links the core's detection`, () => {
      const md = readLens(lens);
      assert.ok(
        md.includes('](helpers/audit-lens-core.md#ecosystem-detection)'),
        `audit-${lens} does not route its rungs through the core's ecosystem detection`,
      );
      for (const instrument of instruments) {
        assert.ok(
          md.includes(instrument),
          `audit-${lens} names no Python instrument "${instrument}"`,
        );
      }
    });
  }

  it('AC-4: devops covers Cloud Build and GitLab CI definitions and run history', () => {
    const md = readLens('devops');
    for (const needle of [
      'cloudbuild*.yaml',
      'gcloud builds list',
      '.gitlab-ci.yml',
      'glab ci list',
    ]) {
      assert.ok(md.includes(needle), `audit-devops omits ${needle}`);
    }
    assert.match(
      md,
      /\*\*undetected\*\* surface is inapplicable and never a finding/,
      'audit-devops still reports a GitHub-only scanner as missing on a non-GitHub repo',
    );
  });
});

describe('audit-performance lens rework (Story #4631)', () => {
  const md = readLens('performance');

  it('AC-1: measures before judging — mandates cpu-prof and an Evidence field', () => {
    assert.ok(
      md.includes('cpu-prof'),
      'performance lens names no `node --cpu-prof` measurement command',
    );
    assert.ok(
      /##\s+Step 0/.test(md) && /measure/i.test(md),
      'performance lens has no mandatory measurement Step 0',
    );
    assert.ok(
      md.includes('**Evidence:**'),
      'performance lens template has no per-finding Evidence field',
    );
    assert.ok(
      /measured/.test(md) && /estimated/.test(md),
      'performance lens does not require a measured-or-estimated tag',
    );
  });

  it('AC-2: interleaving is a first-class dimension covering the concurrency defect classes', () => {
    assert.ok(
      /TOCTOU/i.test(md),
      'performance lens does not cover TOCTOU / check-then-act',
    );
    for (const concern of [
      /unawaited|floating/i,
      /read-modify-write/i,
      /temp-file/i,
      /idempoten/i,
      /shared-cache poisoning/i,
    ]) {
      assert.ok(
        concern.test(md),
        `performance lens omits a required concurrency concern: ${concern}`,
      );
    }
  });

  it('AC-3: dimensions adapt to the detected repo profile', () => {
    assert.ok(
      /profile/i.test(md) && /inapplicable/i.test(md),
      'performance lens does not branch on repo profile / declare inapplicable dimensions',
    );
    assert.ok(
      /web only/i.test(md),
      'performance lens does not gate the payload/bundle dimension to web repos',
    );
  });

  it('AC-4: runs trend instead of amnesia — per-run baseline + delta reporting', () => {
    assert.ok(
      /perf-baseline\.json/.test(md),
      'performance lens does not mandate a per-run perf baseline artifact',
    );
    assert.ok(
      /(delta|diff)/i.test(md) && /baseline/i.test(md),
      'performance lens does not report deltas vs the previous baseline',
    );
    assert.ok(
      /suppress/i.test(md) && /unchanged/i.test(md),
      'performance lens does not suppress unchanged known findings',
    );
    assert.ok(
      /regress/i.test(md) && /High/.test(md),
      'performance lens does not make a regression vs baseline an automatic High',
    );
  });

  it("re-homes lighthouse's measured CWV material into the web branch", () => {
    assert.ok(
      /median-of-3/i.test(md) && /per-route/i.test(md),
      'performance lens web branch does not carry the per-route / median-of-3 CWV protocol',
    );
  });
});

describe('parseAuditReport findings-contract units (Story #4625)', () => {
  const wrap = (block) => `# Report\n\n## Detailed Findings\n\n${block}\n`;

  it('recognizes the Critical severity level', () => {
    const [f] = parseAuditReport({
      markdown: wrap(
        '### `src/a.js` — leak\n\n- **Dimension:** Injection\n- **Severity:** Critical\n- **Location:** `src/a.js:5`\n',
      ),
      sourceReport: 'audit-security-results.md',
    });
    assert.equal(f.severity, 'critical');
  });

  it('derives a per-finding dimension from a Dimension: label (no report-name fallback)', () => {
    const [f] = parseAuditReport({
      markdown: wrap(
        '### `src/log.js` — leaky log\n\n- **Dimension:** Leaky Log\n- **Impact:** High\n- **Location:** `src/log.js:9`\n',
      ),
      sourceReport: 'temp/audits/audit-privacy-results.md',
    });
    assert.equal(f.dimension, 'leaky log');
    assert.notEqual(f.dimension, 'privacy');
  });

  it('accepts the legacy Type: label via the dimension alias list', () => {
    const [f] = parseAuditReport({
      markdown: wrap(
        '### `src/log.js` — over-collection\n\n- **Type:** Data Over-collection\n- **Impact:** Medium\n- **Location:** `src/log.js:3`\n',
      ),
      sourceReport: 'temp/audits/audit-privacy-results.md',
    });
    assert.equal(f.dimension, 'data over-collection');
  });

  it('harvests Location into files[] ahead of prose scraping', () => {
    const files = __testing.deriveLocationFiles({
      location: '`src/deep/x.js:42`',
    });
    assert.deepEqual(files, ['src/deep/x.js']);
  });
});
