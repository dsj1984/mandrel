import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import {
  __testing,
  runAuditToStories,
} from '../../.agents/scripts/audit-to-stories.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';

/**
 * The provider and the dedup step are injected through `buildPlan`'s
 * optional final `deps` parameter (`docs/patterns.md` seam rules 1
 * and 5) — plain functions, no module mocking — so no GitHub lookup happens.
 * The report glob and the report reads run against a real temp directory, so
 * `collectReportPaths` and `readReports` are exercised for real.
 */

const {
  DEFAULT_GLOB,
  collectReportPaths,
  buildPlan,
  buildAndGateStories,
  runAuto,
  meetsSeverity,
  narrowPlan,
} = __testing;

const FIXTURES = path.join(import.meta.dirname, 'fixtures');

let workspace;
let reportGlob;
let emptyGlob;

before(() => {
  workspace = makeTempDir('audit-build-plan-');
  const reports = path.join(workspace, 'audits');
  fs.mkdirSync(reports, { recursive: true });
  for (const name of fs.readdirSync(FIXTURES)) {
    fs.copyFileSync(path.join(FIXTURES, name), path.join(reports, name));
  }
  // The fan-out report is deliberately excluded by `collectReportPaths`.
  fs.writeFileSync(
    path.join(reports, 'audit-fan-out-results.md'),
    '# Fan-out\n',
  );
  reportGlob = path.join(reports, 'audit-*-results.md');
  emptyGlob = path.join(workspace, 'nowhere', 'audit-*-results.md');
});

after(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

const silent = { logger: { warn: () => {} } };

describe('default report glob (Story #5679)', () => {
  it('reads lens reports from the dedicated audit-results folder', () => {
    assert.equal(DEFAULT_GLOB, 'temp/audits/audit-results/audit-*-results.md');
  });

  it('buildPlan falls back to the default glob when none is given', async () => {
    let seen;
    await buildPlan(
      { useProvider: false },
      {
        ...silent,
        collectReportPathsImpl: async (pattern) => {
          seen = pattern;
          return [];
        },
      },
    );
    assert.equal(seen, DEFAULT_GLOB);
  });

  it('ignores a report left at the old temp/audits/ location', async () => {
    const root = path.join(workspace, 'layout');
    const audits = path.join(root, 'temp', 'audits');
    fs.mkdirSync(path.join(audits, 'audit-results'), { recursive: true });
    fs.writeFileSync(path.join(audits, 'audit-legacy-results.md'), '# old\n');
    fs.writeFileSync(path.join(audits, 'audit-to-stories-plan.json'), '{}');
    fs.writeFileSync(
      path.join(audits, 'audit-results', 'audit-security-results.md'),
      '# new\n',
    );
    const found = await collectReportPaths(path.join(root, DEFAULT_GLOB));
    assert.deepEqual(
      found.map((p) => path.relative(root, p)),
      [
        path.join(
          'temp',
          'audits',
          'audit-results',
          'audit-security-results.md',
        ),
      ],
    );
  });
});

describe('buildPlan', () => {
  it('returns a zero envelope when the glob matches no report', async () => {
    const plan = await buildPlan(
      { glob: emptyGlob, useProvider: false },
      silent,
    );
    assert.deepEqual(plan.sourceReports, []);
    assert.deepEqual(plan.findings, []);
    assert.deepEqual(plan.groups, []);
    assert.deepEqual(plan.classifications, []);
    assert.equal(plan.severityThreshold, 'all');
    assert.deepEqual(plan.summary, {
      totalFindings: 0,
      filtered: 0,
      create: 0,
      createWithPriorIssues: 0,
      skipOpen: 0,
      skipReoccurring: 0,
      reportFailures: [],
    });
  });

  it('parses every report under the glob, excluding the fan-out report', async () => {
    const plan = await buildPlan(
      { glob: reportGlob, useProvider: false },
      silent,
    );
    assert.ok(plan.sourceReports.length >= 3);
    assert.equal(
      plan.sourceReports.some((p) => p.endsWith('audit-fan-out-results.md')),
      false,
    );
    assert.ok(plan.summary.totalFindings > 0);
    assert.ok(plan.groups.length > 0);
  });

  it('stamps every finding with a fingerprint and tallies by severity', async () => {
    const plan = await buildPlan(
      { glob: reportGlob, useProvider: false },
      silent,
    );
    for (const finding of plan.findings) {
      assert.equal(typeof finding.fingerprint?.full, 'string');
    }
    const tally = plan.summary.tally;
    assert.equal(
      tally.critical + tally.high + tally.medium + tally.low + tally.unknown,
      plan.summary.filtered,
    );
  });

  it('filters findings below the severity threshold', async () => {
    const all = await buildPlan(
      { glob: reportGlob, useProvider: false },
      silent,
    );
    const high = await buildPlan(
      { glob: reportGlob, severity: 'high', useProvider: false },
      silent,
    );
    assert.equal(high.severityThreshold, 'high');
    assert.ok(high.summary.filtered <= all.summary.filtered);
    assert.equal(high.summary.totalFindings, all.summary.totalFindings);
    for (const finding of high.findings) {
      assert.ok(meetsSeverity(finding, 'high'));
    }
  });

  it('classifies every group as create and warns loudly under --no-provider', async () => {
    const warns = [];
    const plan = await buildPlan(
      { glob: reportGlob, useProvider: false },
      { logger: { warn: (m) => warns.push(m) } },
    );
    assert.equal(plan.summary.dedupApplied, false);
    assert.ok(plan.classifications.every((c) => c.action === 'create'));
    assert.match(warns[0], /dedup skipped \(--no-provider\)/);
    assert.match(warns[0], /may open\s+duplicates/);
  });

  it('warns loudly when the provider exposes no label listing', async () => {
    const warns = [];
    const plan = await buildPlan(
      { glob: reportGlob, useProvider: true },
      {
        loadProviderImpl: async () => null,
        logger: { warn: (m) => warns.push(m) },
      },
    );
    assert.equal(plan.summary.dedupApplied, false);
    assert.match(warns[0], /dedup skipped \(no provider port\)/);
    assert.match(warns[0], /WILL open duplicates/);
  });

  it('adopts the dedup answers when a provider resolves', async () => {
    const plan = await buildPlan(
      { glob: reportGlob, useProvider: true },
      {
        ...silent,
        loadProviderImpl: async () => ({ listAuditIssues: async () => [] }),
        answerFindingsImpl: async ({ findings }) => ({
          findings: findings.map((f) => ({
            ...f,
            dedup: {
              decision: 'update-existing',
              matchedIssue: { number: 42, state: 'open' },
              byLens: false,
              priorIssues: [],
            },
          })),
        }),
      },
    );
    assert.equal(plan.summary.dedupApplied, true);
    assert.equal(plan.summary.skipOpen, plan.groups.length);
    assert.ok(plan.classifications.every((c) => c.action === 'skip-open'));
  });

  it('treats a provider without a label listing as no provider', async () => {
    const warns = [];
    const plan = await buildPlan(
      { glob: reportGlob, useProvider: true },
      {
        loadProviderImpl: async () => ({ searchIssues: async () => [] }),
        logger: { warn: (m) => warns.push(m) },
      },
    );
    assert.equal(plan.summary.dedupApplied, false);
    assert.match(warns[0], /^dedup skipped \(no provider port\)/);
  });

  it('carries no edges field, in a full plan or an empty one', async () => {
    for (const glob of [reportGlob, emptyGlob]) {
      const plan = await buildPlan({ glob, useProvider: false }, silent);
      assert.equal('edges' in plan, false);
      assert.doesNotMatch(JSON.stringify(plan), /"(edges|dependsOn)":/);
    }
  });

  it('writes no cross-run record: the summary carries no ledger, no action is suppressed', async () => {
    // Issue provenance footers are the only cross-run memory,
    // so a scan neither reports a ledger nor relabels a group it would file.
    const plan = await buildPlan(
      { glob: reportGlob, useProvider: false },
      silent,
    );
    assert.equal('ledger' in plan.summary, false);
    assert.ok(plan.classifications.every((c) => c.action === 'create'));
  });
});

describe('buildAndGateStories', () => {
  it('builds one gated Story per eligible group', async () => {
    const plan = await buildPlan(
      { glob: reportGlob, useProvider: false },
      silent,
    );
    const stories = buildAndGateStories(
      plan.classifications.map((c) => c.group),
    );
    assert.equal(stories.length, plan.classifications.length);
    for (const story of stories) {
      assert.equal(typeof story.title, 'string');
      assert.ok(Array.isArray(story.labels));
      assert.match(story.body, /## Acceptance/);
    }
  });

  it('accepts an empty batch', () => {
    assert.deepEqual(buildAndGateStories([]), []);
  });
});

describe('a non-canonical report (Story #6081)', () => {
  let customGlob;
  let customDir;

  before(() => {
    customDir = path.join(workspace, 'custom');
    fs.mkdirSync(customDir, { recursive: true });
    fs.copyFileSync(
      path.join(FIXTURES, 'audit-security-results.md'),
      path.join(customDir, 'audit-guard-census-results.md'),
    );
    customGlob = path.join(customDir, 'audit-*-results.md');
  });

  it('warns once per non-canonical report, naming the fallback label', async () => {
    const warns = [];
    await buildPlan(
      { glob: customGlob, useProvider: false },
      { logger: { warn: (m) => warns.push(m) } },
    );
    const lensWarnings = warns.filter((m) => m.startsWith('audit lens:'));
    assert.equal(lensWarnings.length, 1);
    assert.match(lensWarnings[0], /audit-guard-census-results\.md/);
    assert.match(lensWarnings[0], /audit::custom/);
  });

  it('warns only for the non-canonical report in a mixed set', async () => {
    const warns = [];
    await buildPlan(
      { glob: reportGlob, useProvider: false },
      { logger: { warn: (m) => warns.push(m) } },
    );
    const lensWarnings = warns.filter((m) => m.startsWith('audit lens:'));
    assert.equal(lensWarnings.length, 1);
    assert.match(lensWarnings[0], /audit-accessibility-nested-results\.md/);
  });

  it('files Stories labelled audit::custom that an audit::*-listed corpus dedups as skip-open', async () => {
    const first = await buildPlan(
      { glob: customGlob, useProvider: false },
      silent,
    );
    const stories = buildAndGateStories(
      first.classifications.map((c) => c.group),
    );
    assert.ok(stories.length > 0);
    for (const story of stories) {
      assert.ok(story.labels.includes('audit::custom'));
    }

    // The corpus an operator lists by `audit::*` label: every filed Story
    // survives the label filter only because it now carries one.
    const corpus = stories
      .map((story, i) => ({
        number: 100 + i,
        state: 'open',
        body: story.body,
        labels: story.labels.map((name) => ({ name })),
      }))
      .filter((issue) =>
        issue.labels.some(({ name }) => name.startsWith('audit::')),
      );
    assert.equal(corpus.length, stories.length);
    const issuesFile = path.join(customDir, 'issues.json');
    fs.writeFileSync(issuesFile, JSON.stringify(corpus));

    const second = await buildPlan(
      { glob: customGlob, useProvider: false, issuesFile },
      silent,
    );
    assert.ok(second.classifications.length > 0);
    assert.ok(
      second.classifications.every((c) => c.action === 'skip-open'),
      JSON.stringify(second.classifications.map((c) => c.action)),
    );
  });
});

describe('runAuto', () => {
  it('resolves the floor, reports totals, and files nothing under --dry-run', async () => {
    const { summary, stories } = await runAuto({
      glob: reportGlob,
      severity: 'high',
      dryRun: true,
      useProvider: false,
    });
    assert.equal(summary.mode, 'auto');
    assert.equal(summary.dryRun, true);
    assert.equal(summary.severityFloor, 'high');
    assert.deepEqual(stories, []);
    assert.equal(summary.totals.create, summary.totals.groups);
    assert.equal(summary.totals.skipOpen, 0);
    assert.deepEqual(summary.reDetected, []);
    assert.equal('ledger' in summary, false, 'no ledger field (Story #5502)');
  });

  it('names the prior issue of each create group a completed Story covered', async () => {
    const plan = {
      classifications: [
        {
          group: { groupKey: 'g-1' },
          action: 'create',
          priorIssues: [
            { number: 4784, state: 'closed', stateReason: 'completed' },
          ],
        },
        { group: { groupKey: 'g-2' }, action: 'create', priorIssues: [] },
      ],
    };
    const { summary } = await runAuto(
      { dryRun: true },
      { buildPlanImpl: async () => plan },
    );
    assert.deepEqual(summary.priorIssues, [
      { groupKey: 'g-1', issues: [4784] },
    ]);
  });

  it('returns the create-eligible Story payloads outside --dry-run', async () => {
    const { summary, stories } = await runAuto({
      glob: reportGlob,
      severity: 'low',
      dryRun: false,
      useProvider: false,
    });
    assert.equal(summary.dryRun, false);
    assert.equal(stories.length, summary.totals.create);
    assert.deepEqual(
      summary.createGroupKeys,
      stories.map((s) => s.groupKey),
      'the create keys name the Stories to file',
    );
    assert.equal(
      fs.existsSync('baselines/audit-ledger.json'),
      false,
      'a live --auto writes no ledger (Story #5502)',
    );
  });

  it('reports an empty run without throwing', async () => {
    const { summary, stories } = await runAuto({
      glob: emptyGlob,
      severity: 'high',
      dryRun: true,
      useProvider: false,
    });
    assert.deepEqual(summary.totals, {
      findings: 0,
      filtered: 0,
      groups: 0,
      create: 0,
      skipOpen: 0,
      skipReoccurring: 0,
    });
    assert.deepEqual(stories, []);
  });
});

describe('runAuditToStories (sub-command dispatch)', () => {
  function harness() {
    const persisted = [];
    const written = [];
    const seen = {};
    return {
      persisted,
      written,
      seen,
      deps: {
        buildPlanImpl: async (params) => {
          seen.buildPlan = params;
          return {
            groups: ['g'],
            findings: ['f'],
            sourceReports: ['r'],
          };
        },
        runAutoImpl: async (params) => {
          seen.runAuto = params;
          return { summary: { mode: 'auto' }, stories: [] };
        },
        loadPlanImpl: (planPath) => {
          seen.loadPlan = planPath;
          return {
            groups: ['g'],
            findings: ['f'],
            sourceReports: ['r'],
            classifications: [
              { action: 'create', group: 'g1' },
              { action: 'skip-open', group: 'g2' },
            ],
          };
        },
        buildAndGateStoriesImpl: (...args) => {
          seen.gate = args;
          return [
            {
              title: 'T',
              labels: ['a', 'b'],
              body: 'BODY',
              groupKey: 'g1',
            },
          ];
        },
        buildPlanSeedMarkdownImpl: (args) => {
          seen.seed = args;
          return '# seed\n';
        },
        persistImpl: (text, outPath) => persisted.push({ text, outPath }),
        stdout: { write: (s) => written.push(s) },
      },
    };
  }

  it('throws the usage error when no sub-command is given', async () => {
    await assert.rejects(
      () => runAuditToStories([], harness().deps),
      /Usage: node audit-to-stories\.js \(--scan \| --auto \| --emit-plan-seed \| --emit-stories\)/,
    );
  });

  it('--auto persists the summary and adds a trailing newline on stdout', async () => {
    const h = harness();
    await runAuditToStories(
      ['--auto', '--dry-run', '--glob', 'g/*.md', '--severity', 'high'],
      h.deps,
    );
    assert.deepEqual(h.seen.runAuto, {
      glob: 'g/*.md',
      severity: 'high',
      dryRun: true,
      useProvider: true,
      issuesFile: undefined,
    });
    assert.deepEqual(JSON.parse(h.persisted[0].text), { mode: 'auto' });
    assert.equal(h.persisted[0].outPath, undefined);
    assert.deepEqual(h.written, ['\n']);
  });

  for (const removed of [
    ['--ledger', 'l.json'],
    ['--ledger-commit'],
    ['--wire-edges'],
    ['--ids', '{"a": 1}'],
  ]) {
    it(`rejects the retired ${removed[0]} flag as unknown (Story #5502)`, async () => {
      const h = harness();
      await assert.rejects(
        () => runAuditToStories(['--auto', '--dry-run', ...removed], h.deps),
        { code: 'ERR_PARSE_ARGS_UNKNOWN_OPTION' },
      );
      assert.equal(h.seen.runAuto, undefined, 'nothing ran');
    });
  }

  it('--severity all passes through as the explicit floor', async () => {
    const h = harness();
    await runAuditToStories(['--auto', '--severity', 'ALL'], h.deps);
    assert.equal(h.seen.runAuto.severity, 'all');
  });

  it('--severity rejects a typo rather than widening the run', async () => {
    const h = harness();
    await assert.rejects(
      () => runAuditToStories(['--auto', '--severity', 'Hgh'], h.deps),
      /--severity "Hgh" is not a severity/,
    );
    assert.equal(h.seen.runAuto, undefined, 'nothing ran');
  });

  it('--auto with --out writes to the file and skips the stdout newline', async () => {
    const h = harness();
    await runAuditToStories(['--auto', '--out', 'summary.json'], h.deps);
    assert.equal(h.persisted[0].outPath, 'summary.json');
    assert.deepEqual(h.written, []);
  });

  it('--scan persists the plan envelope and honours --no-provider', async () => {
    const h = harness();
    await runAuditToStories(['--scan', '--no-provider'], h.deps);
    assert.equal(h.seen.buildPlan.useProvider, false);
    assert.equal(JSON.parse(h.persisted[0].text).groups.length, 1);
    assert.deepEqual(h.written, ['\n']);
  });

  it('--emit-plan-seed renders the seed document from a loaded plan', async () => {
    const h = harness();
    await runAuditToStories(
      ['--emit-plan-seed', '--plan', 'plan.json', '--out', 'seed.md'],
      h.deps,
    );
    assert.equal(h.seen.loadPlan, 'plan.json');
    assert.deepEqual(h.seen.seed, {
      groups: ['g'],
      findings: ['f'],
      sourceReports: ['r'],
    });
    assert.deepEqual(h.persisted[0], { text: '# seed\n', outPath: 'seed.md' });
    assert.deepEqual(h.written, []);
  });

  it('--emit-stories gates only the create-eligible groups and renders prose by default', async () => {
    const h = harness();
    await runAuditToStories(['--emit-stories', '--plan', 'plan.json'], h.deps);
    assert.deepEqual(h.seen.gate, [['g1']]);
    assert.match(
      h.persisted[0].text,
      /--- story 1 ---\nTitle: T\nLabels: a, b\nGroup key: g1\n\nBODY/,
    );
  });

  it('--emit-stories --json emits the raw Story objects', async () => {
    const h = harness();
    await runAuditToStories(
      ['--emit-stories', '--plan', 'plan.json', '--json'],
      h.deps,
    );
    assert.deepEqual(JSON.parse(h.persisted[0].text), [
      {
        title: 'T',
        labels: ['a', 'b'],
        body: 'BODY',
        groupKey: 'g1',
      },
    ]);
  });

  it('--auto takes precedence over --scan when both are present', async () => {
    const h = harness();
    await runAuditToStories(['--auto', '--scan'], h.deps);
    assert.ok(h.seen.runAuto);
    assert.equal(h.seen.buildPlan, undefined);
  });

  /**
   * The container Epic is the DEFAULT grouping for an audit
   * sweep, so both output paths must say so. The `--json` form deliberately
   * stays a bare array (a documented shape the test above asserts); the Epic
   * is an operator decision the workflow's Phase 4 stop owns.
   */
  it('--emit-stories carries the grouping block in the prose transcript', async () => {
    const h = harness();
    await runAuditToStories(['--emit-stories', '--plan', 'plan.json'], h.deps);
    assert.match(h.persisted[0].text, /--- grouping ---/);
  });

  it('says no Epic is needed when the sweep is below the threshold', async () => {
    const h = harness();
    // One create-eligible group — under the 3-Story container threshold.
    await runAuditToStories(['--emit-stories', '--plan', 'plan.json'], h.deps);
    assert.match(h.persisted[0].text, /below the 3-Story threshold/);
  });

  it('--emit-stories --json stays a bare array (shape unchanged)', async () => {
    const h = harness();
    await runAuditToStories(
      ['--emit-stories', '--plan', 'plan.json', '--json'],
      h.deps,
    );
    assert.ok(Array.isArray(JSON.parse(h.persisted[0].text)));
  });
});

/**
 * Two reports whose findings regroup when the Low ones are dropped, against a
 * corpus that answers one of them each way.
 */
describe('narrowing a saved plan (--scan --plan --severity)', () => {
  let dir;
  let narrowGlob;

  const block = (title, severity, file, dimension, state) => [
    `### ${title}`,
    '',
    `- **Severity**: ${severity}`,
    `- **Dimension**: ${dimension}`,
    ...(file ? [`- **Location**: ${file}:1`] : []),
    `- **Current State**: ${state}`,
    '- **Recommendation**: Fix it.',
    '',
  ];
  const report = (tally, ...blocks) =>
    [
      '## Executive Summary',
      '',
      `Severity tally: ${tally}`,
      '',
      '## Detailed Findings',
      '',
      ...blocks.flat(),
    ].join('\n');

  before(() => {
    dir = makeTempDir('audit-narrow-');
    const shared = 'duplicated parser branches handle quoting differently';
    fs.writeFileSync(
      path.join(dir, 'audit-clean-code-results.md'),
      report(
        'Critical 0 / High 3 / Medium 1 / Low 2',
        block('Copied parser', 'High', 'src/lib/a.js', 'DRY', shared),
        block('Second copy', 'Low', 'src/lib/b.js', 'DRY', shared),
        block('Dead helper', 'High', 'src/dead.js', 'Dead code', 'Unused.'),
        block('Vague name', 'Low', 'src/dead.js', 'Naming', 'Unclear.'),
        block('Cross filed', 'High', 'src/cross.js', 'Smell', 'Odd.'),
        block('No vocabulary', 'Medium', null, 'Naming', 'Mixed words.'),
      ),
    );
    fs.writeFileSync(
      path.join(dir, 'audit-security-results.md'),
      report(
        'Critical 0 / High 0 / Medium 0 / Low 1',
        block('Loose check', 'Low', 'src/auth.js', 'authz', 'Loose.'),
      ),
    );
    narrowGlob = path.join(dir, 'audit-*-results.md');
  });
  after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const keys = (...list) => `<!-- audit-semantic-keys: ${list.join(',')} -->`;
  // Keyed by label. `Vague name` alone is tracked in src/dead.js, so that
  // group is skipped until the Low finding goes. The security-labelled one
  // matches a clean-code finding.
  const ISSUES = {
    'audit::clean-code': [
      { number: 81, state: 'open', body: keys('naming␟src/dead.js') },
      {
        number: 82,
        state: 'closed',
        state_reason: 'completed',
        body: keys('dry␟src/lib/a.js'),
      },
    ],
    'audit::security': [
      { number: 83, state: 'open', body: keys('smell␟src/cross.js') },
    ],
  };

  async function scan(severity) {
    const listed = [];
    const plan = await buildPlan(
      { glob: narrowGlob, severity, useProvider: true },
      {
        ...silent,
        loadProviderImpl: () =>
          __testing.loadProviderOrNull({
            resolveConfigImpl: () => ({ github: { owner: 'o', repo: 'r' } }),
            createProviderImpl: () => ({
              listIssuesByLabel: async ({ labels }) => {
                listed.push(labels);
                return ISSUES[labels];
              },
            }),
          }),
      },
    );
    return { plan: JSON.parse(JSON.stringify(plan)), listed };
  }
  const comparable = ({ generatedAt, ...plan }) => plan;

  for (const severity of ['info', 'low', 'medium', 'high', 'critical']) {
    it(`gives at ${severity} what a fresh scan gives`, async () => {
      const all = await scan('all');
      const fresh = await scan(severity);
      const narrowed = JSON.parse(
        JSON.stringify(narrowPlan(all.plan, severity)),
      );
      const { dedupIndex: a, ...narrowedSummary } = narrowed.summary;
      const { dedupIndex: b, ...freshSummary } = fresh.plan.summary;
      assert.deepEqual(narrowedSummary, freshSummary);
      assert.deepEqual(
        { ...comparable(narrowed), summary: null },
        { ...comparable(fresh.plan), summary: null },
      );
      if (severity !== 'critical') assert.deepEqual(a, b);
    });
  }

  it('skips a lens match alone, never the new findings grouped with it', async () => {
    const mixed = path.join(dir, 'mixed');
    fs.mkdirSync(mixed, { recursive: true });
    const words = 'duplicated parser branches handle quoting differently';
    const write = (lens, tally, ...blocks) =>
      fs.writeFileSync(
        path.join(mixed, `audit-${lens}-results.md`),
        report(tally, ...blocks),
      );
    write(
      'clean-code',
      'Critical 0 / High 2 / Medium 0 / Low 0',
      block('Copied parser', 'High', 'src/p.js', 'DRY (reworded)', words),
      // No file, and enough shared words to join the group above.
      block('Parser vocabulary', 'High', null, 'Naming', words),
    );
    write(
      'quality',
      'Critical 0 / High 1 / Medium 0 / Low 0',
      block('Untested parser', 'High', 'src/p.js', 'Gaps', 'No test.'),
    );
    const corpus = [
      {
        number: 91,
        state: 'open',
        body: keys('dry␟src/p.js', 'lens␟clean-code␟src/p.js'),
      },
      {
        number: 92,
        state: 'closed',
        state_reason: 'not_planned',
        body: keys('coverage␟src/p.js', 'lens␟quality␟src/p.js'),
      },
    ];
    const plan = await buildPlan(
      {
        glob: path.join(mixed, 'audit-*-results.md'),
        useProvider: false,
        issuesFile: 'issues.json',
      },
      { ...silent, loadIssuesFileImpl: () => corpus },
    );
    const titles = (action) =>
      plan.classifications
        .filter((c) => c.action === action)
        .flatMap((c) => c.group.findings.map((f) => f.title))
        .sort();
    assert.deepEqual(titles('create'), [
      'Parser vocabulary',
      'Untested parser',
    ]);
    assert.deepEqual(titles('skip-open'), ['Copied parser']);
    assert.deepEqual(
      plan.classifications.flatMap((c) => c.lensMatches),
      [{ finding: 'Copied parser', issue: 91 }],
    );
    const groupKeys = plan.groups.map((g) => g.groupKey);
    assert.equal(new Set(groupKeys).size, groupKeys.length);
  });

  it('re-derives a group whose tracked finding was dropped', async () => {
    const { plan, listed } = await scan('all');
    assert.deepEqual(listed, ['audit::clean-code', 'audit::security']);
    const actionOf = (p, file) =>
      p.classifications.find((c) => c.group.files.includes(file)).action;
    assert.equal(actionOf(plan, 'src/dead.js'), 'skip-open');
    const high = narrowPlan(plan, 'high');
    assert.equal(actionOf(high, 'src/dead.js'), 'create');
    assert.equal(actionOf(high, 'src/cross.js'), 'skip-open');
    assert.equal(high.summary.createWithPriorIssues, 1);
    assert.equal(high.summary.filtered, 3);
    assert.equal(high.summary.totalFindings, 7);
  });

  it('keeps the saved floor and counts when no severity is given', async () => {
    const { plan } = await scan('medium');
    assert.deepEqual(narrowPlan(plan), plan);
    const { severityThreshold, ...unlabelled } = plan;
    assert.equal(narrowPlan(unlabelled).severityThreshold, 'all');
  });

  it('refuses a level below the one the plan was scanned at', async () => {
    const { plan } = await scan('high');
    for (const lower of ['medium', 'all']) {
      assert.throws(
        () => narrowPlan(plan, lower),
        new RegExp(`--severity ${lower} is below the "high" floor`),
      );
    }
  });

  it('refuses a plan written before findings carried their answer', () => {
    assert.throws(
      () => narrowPlan({ findings: [{ severity: 'high' }] }, 'high'),
      /holds no dedup answer.*Scan again/s,
    );
    assert.deepEqual(narrowPlan({}, 'high').groups, []);
  });

  it('through the command, reads neither a report nor GitHub', async () => {
    const { plan } = await scan('all');
    const written = [];
    await runAuditToStories(
      ['--scan', '--plan', 'plan.json', '--severity', 'high', '--out', 'o'],
      {
        loadPlanImpl: () => plan,
        buildPlanImpl: () => {
          throw new Error('a narrowed plan must not scan');
        },
        persistImpl: (text) => written.push(JSON.parse(text)),
      },
    );
    assert.equal(written[0].severityThreshold, 'high');
    assert.equal(written[0].summary.filtered, 3);
  });
});

// The two report shapes an unattended sweep meets, driven
// through `buildPlan` so the cross-check itself (not just the parser) is what
// is being asserted.
describe('buildPlan cross-check — unattended report shapes', () => {
  let dir;
  const write = (name, body) => {
    fs.writeFileSync(path.join(dir, name), body);
    return path.join(dir, 'audit-*-results.md');
  };

  before(() => {
    dir = makeTempDir('audit-cross-check-');
  });
  after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('passes a report whose only extra headings are empty grouping headers', async () => {
    const glob = write(
      'audit-accessibility-results.md',
      [
        '## Executive Summary',
        '',
        'Severity tally: Critical 0 / High 1 / Medium 0 / Low 0',
        '',
        '## Detailed Findings',
        '',
        '### Perceivable',
        '',
        '#### `src/a.jsx` — Icon button has no accessible name',
        '',
        '- **Severity**: High',
        '- **Location**: src/a.jsx:12',
        '- **Recommendation**: Add an aria-label.',
        '',
        '### Robust',
        '',
        '_No findings._',
        '',
      ].join('\n'),
    );

    const plan = await buildPlan({ glob, useProvider: false }, silent);
    assert.deepEqual(plan.summary.reportFailures, []);
    assert.equal(plan.summary.totalFindings, 1);
  });

  it('fails a report declaring the tally twice, naming both lines', async () => {
    const glob = write(
      'audit-accessibility-results.md',
      [
        '## Executive Summary',
        '',
        'Severity tally: Critical 0 / High 1 / Medium 0 / Low 0',
        '',
        '## Detailed Findings',
        '',
        '### `src/a.jsx` — Icon button has no accessible name',
        '',
        '- **Severity**: High',
        '- **Location**: src/a.jsx:12',
        '',
        '## Remediation notes',
        '',
        'Last cycle it said Severity tally: Critical 1 / High 9 / Medium 9 / Low 9.',
        '',
      ].join('\n'),
    );

    const warnings = [];
    const plan = await buildPlan(
      { glob, useProvider: false },
      { logger: { warn: (m) => warnings.push(String(m)) } },
    );
    const failure = plan.summary.reportFailures.find(
      (f) => f.kind === 'duplicate-tally',
    );
    assert.ok(
      failure,
      `expected a duplicate-tally failure: ${JSON.stringify(plan.summary.reportFailures)}`,
    );
    assert.equal(failure.tallyLines.length, 2);
    // The operator-facing block names both declarations rather than comparing
    // the parse against an arbitrary one of them.
    const block = warnings.join('\n');
    assert.match(block, /duplicate-tally/);
    assert.match(block, /High 1 \/ Medium 0 \/ Low 0/);
    assert.match(block, /High 9 \/ Medium 9 \/ Low 9/);
  });

  it('--allow-missing-tally does not downgrade a duplicate', async () => {
    const glob = write(
      'audit-accessibility-results.md',
      [
        '## Executive Summary',
        '',
        'Severity tally: Critical 0 / High 0 / Medium 0 / Low 0',
        '',
        '## Notes',
        '',
        'Severity tally: Critical 0 / High 0 / Medium 0 / Low 0',
        '',
      ].join('\n'),
    );
    const plan = await buildPlan(
      { glob, useProvider: false, allowMissingTally: true },
      silent,
    );
    assert.deepEqual(
      plan.summary.reportFailures.map((f) => f.kind),
      ['duplicate-tally'],
    );
  });
});
