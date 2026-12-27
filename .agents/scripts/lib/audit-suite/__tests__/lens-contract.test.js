/**
 * The suite-wide findings contract conformance gate.
 *
 * Every non-retired audit lens report must be machine-visible to the
 * `audit-to-stories` pipeline. The report format, severity scale and
 * self-cross-check are single-sourced in the auditor role, the rest of the
 * shared machinery in `helpers/audit-lens-core.md`, and each lens carries only
 * its own frontmatter, preamble, `{{changedFiles}}` fence, and lens-specific
 * dimensions. This gate therefore asserts a **composition** contract rather
 * than per-lens byte-identity:
 *
 *   - the auditor role's example is a valid report, and the core points there;
 *   - the three absorbed helpers (severity-scale / self-check / dual-path) are
 *     gone and no lens references them;
 *   - each lens references the core, keeps its own `{{changedFiles}}` fence,
 *     names its canonical `{{auditResultsDir}}/audit-<lens>-results.json` path
 *     and the check command, and states subagent dispatch as its execution
 *     path;
 *   - no lens, nor the core, nor the auditor role carries a markdown finding
 *     skeleton or a tally rule.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { AUDIT_LENSES } from '../../audit-to-stories/audit-lenses.js';
import { readReport } from '../../audit-to-stories/read-report.js';
import { makeTempDir } from '../../test-temp.js';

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
const AUDITOR_ROLE = path.join(WORKFLOWS_DIR, '..', 'agents', 'auditor.md');

/** Helpers absorbed into `audit-lens-core.md` and deleted. */
const ABSORBED_HELPERS = Object.freeze([
  'audit-severity-scale.md',
  'audit-self-check.md',
  'audit-dual-path.md',
]);

const NON_RETIRED_LENSES = AUDIT_LENSES.filter((lens) => !isRetiredLens(lens));

function readLens(lens) {
  return fs.readFileSync(path.join(WORKFLOWS_DIR, `audit-${lens}.md`), 'utf8');
}

const CHECK_COMMAND = 'node .agents/scripts/audit-report.js';

describe('audit-lens-core shared contract (Story #4665)', () => {
  const coreMd = fs.readFileSync(CORE_HELPER, 'utf8');
  const auditorMd = fs.readFileSync(AUDITOR_ROLE, 'utf8');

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

  it('shows a complete example that is a valid report', () => {
    const example = /^```json\n([\s\S]*?)^```$/m.exec(auditorMd)[1];
    const { lens } = JSON.parse(example);
    const file = path.join(
      makeTempDir('audit-core-example-'),
      `audit-${lens}-results.json`,
    );
    fs.writeFileSync(file, example);
    const { report, problems } = readReport(file);
    assert.deepEqual(problems, []);
    for (const part of ['findings', 'dropped', 'sections']) {
      assert.equal(report[part].length, 1, `the example shows no ${part}`);
    }
  });

  it('the auditor role documents the severity scale, the evidence bar and that the file must be valid JSON', () => {
    assert.match(auditorMd, /The file must be valid JSON/);
    assert.ok(auditorMd.includes(CHECK_COMMAND));
    assert.match(auditorMd, /^## Severity scale$/m);
    assert.match(auditorMd, /^## Self-cross-check bar$/m);
    assert.match(auditorMd, /^### Exclusion list/m);
  });

  it('the core keeps the three anchors lenses link, each pointing at the auditor role', () => {
    for (const [anchor, target] of [
      ['report-envelope', 'the-report-must-be-valid'],
      ['severity-scale', 'severity-scale'],
      ['self-cross-check', 'self-cross-check-bar'],
    ]) {
      const section = coreMd.split(`{#${anchor}}`)[1]?.split('\n## ')[0];
      assert.ok(section, `audit-lens-core.md lost its {#${anchor}} heading`);
      assert.ok(
        section.includes(`](../../agents/auditor.md#${target})`),
        `the core's {#${anchor}} section does not point at auditor.md#${target}`,
      );
    }
    assert.doesNotMatch(coreMd, /```json|\*\*Critical\*\*|Actionable/);
  });

  it('tells the paths that boot without the auditor context to read it', () => {
    const strategy = coreMd.split('{#execution-strategy}')[1];
    const generic = strategy.slice(strategy.indexOf('**Generic sub-agent.**'));
    assert.match(
      generic,
      /roleScopedAgents: false[\s\S]{0,250}read\s+`\.agents\/agents\/auditor\.md` first/,
    );
    const inline = strategy.slice(
      strategy.indexOf('**Sequential inline execution'),
    );
    assert.match(inline, /first read\s+\[`\.agents\/agents\/auditor\.md`\]/);
  });

  it('names the subagent dispatch', () => {
    assert.ok(
      /subagent_type: auditor/.test(coreMd),
      'audit-lens-core.md does not name the subagent_type: auditor dispatch',
    );
  });
});

describe('no instruction describes a markdown report', () => {
  const surfaces = [
    CORE_HELPER,
    AUDITOR_ROLE,
    ...AUDIT_LENSES.map((lens) => path.join(WORKFLOWS_DIR, `audit-${lens}.md`)),
  ];
  for (const surface of surfaces) {
    it(`${path.basename(surface)} names the check command, no skeleton and no tally`, () => {
      const md = fs.readFileSync(surface, 'utf8');
      assert.ok(md.includes(CHECK_COMMAND));
      assert.doesNotMatch(
        md,
        /Severity tally|## Detailed Findings|\*\*(?:Severity|Location|Current State|Acceptance signal):\*\*/,
      );
    });
  }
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
          md.includes(`{{auditResultsDir}}/audit-${lens}-results.json`),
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
