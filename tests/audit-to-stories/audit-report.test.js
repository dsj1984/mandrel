/**
 * The audit report as data: the check command, the rendered view, and what
 * `audit-to-stories` reads from a folder of reports.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import {
  auditFinding,
  auditReport,
  plantReport,
} from '../../.agents/scripts/lib/audit-to-stories/__tests__/fixtures/audit-report.js';
import { auditLabelsForFindings } from '../../.agents/scripts/lib/audit-to-stories/audit-lenses.js';
import {
  toCanonicalFinding,
  withFingerprints,
} from '../../.agents/scripts/lib/audit-to-stories/finding-adapter.js';
import {
  findingsOfReport,
  readReport,
} from '../../.agents/scripts/lib/audit-to-stories/read-report.js';
import { renderReport } from '../../.agents/scripts/lib/audit-to-stories/render-report.js';
import { buildExcuseReport } from '../../.agents/scripts/lib/comments/report.js';
import { semanticKeyFor } from '../../.agents/scripts/lib/findings/route-finding.js';
import { SEVERITIES } from '../../.agents/scripts/lib/findings/severity.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';

const REPO_ROOT = path.join(import.meta.dirname, '..', '..');
const SCRIPTS = path.join(REPO_ROOT, '.agents', 'scripts');

let root;
let cases = 0;
before(() => {
  root = makeTempDir('audit-report-');
});
after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function freshDir() {
  cases += 1;
  const dir = path.join(root, `case-${cases}`);
  fs.mkdirSync(dir);
  return dir;
}

function run(script, args, cwd = root) {
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [path.join(SCRIPTS, script), ...args],
    { cwd, encoding: 'utf8', env: { ...process.env, CI: '' } },
  );
  return { status, stdout, stderr };
}

function problemsWith(overrides) {
  return readReport(plantReport(freshDir(), overrides)).problems;
}

describe('the report schema', () => {
  it('offers exactly the severity levels the code owns', () => {
    const schema = JSON.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, '.agents/schemas/audit-report.schema.json'),
        'utf8',
      ),
    );
    assert.deepEqual(
      schema.definitions.finding.properties.severity.enum,
      SEVERITIES,
    );
  });

  it('accepts a report with no findings', () => {
    assert.deepEqual(
      problemsWith({ findings: [], summary: '**Not applicable** — no UI.' }),
      [],
    );
  });

  it('accepts a finding that names no file', () => {
    assert.deepEqual(
      problemsWith({ findings: [auditFinding({ files: [] })] }),
      [],
    );
  });

  it('refuses a path that would change a fingerprint', () => {
    for (const file of [
      '/abs/src/a.js',
      'C:/src/a.js',
      './src/a.js',
      '../a.js',
      '..',
      'src\\a.js',
      '`src/a.js`',
      'src/a.js:12',
      'src/a.js:12-20',
      'src/a.js#L4',
      ' src/a.js',
      '',
    ]) {
      const problems = problemsWith({
        findings: [auditFinding({ files: ['ok.js', file] })],
      });
      assert.equal(problems.length, 1, file);
      assert.match(
        problems[0],
        /^findings\[0\]\.files\[1\] must be a plain path/,
      );
    }
  });

  it('accepts the paths real projects have', () => {
    const files = [
      '.agents/x.md',
      'Makefile',
      'app/(shop)/[id]/page.tsx',
      'docs/my notes.md',
      '..rc/a.js',
    ];
    assert.deepEqual(problemsWith({ findings: [auditFinding({ files })] }), []);
  });
});

describe('audit-report.js', () => {
  it('exits non-zero and names every problem by its place', () => {
    const dir = freshDir();
    const { acceptance, ...unfinished } = auditFinding();
    const planted = plantReport(dir, {
      findings: [
        auditFinding({
          severity: 'High',
          title: 'Two\nlines',
          cwe: 'CWE-89',
          files: ['src/a.js', 'src/a.js'],
        }),
        { ...unfinished, extra: { 'Route / Door': 7 } },
      ],
      dropped: [{ title: 'Guess' }],
      sections: [{ heading: 'Inventory', body: ' ' }],
    });
    const file = path.join(dir, 'audit-seo-results.json');
    fs.renameSync(planted, file);
    const { status, stdout, stderr } = run('audit-report.js', [file]);
    assert.equal(status, 1);
    assert.equal(stdout, '');
    const listed = stderr
      .split('\n')
      .filter((line) => line.startsWith('  - '))
      .map((line) => line.slice(4))
      .sort();
    assert.deepEqual(listed, [
      'dropped[0].reason is required',
      "findings[0].cwe is not a report field; a field the lens adds goes in the finding's extra",
      'findings[0].files must NOT have duplicate items (items ## 0 and 1 are identical)',
      'findings[0].severity must be one of critical, high, medium, low, info',
      'findings[0].title must be one line of text with no space at either end',
      'findings[1].acceptance is required',
      'findings[1].extra.Route / Door must be string',
      'lens must be "seo", the name in the file name',
      'sections[0].body must be text that is not blank',
    ]);
    assert.equal(fs.existsSync(file.replace('.json', '.md')), false);
  });

  it('names a file that is no JSON, no object, missing, or misnamed', () => {
    const dir = freshDir();
    const plant = (name, text) => {
      const file = path.join(dir, name);
      fs.writeFileSync(file, text);
      return file;
    };
    const valid = JSON.stringify(auditReport());
    for (const [file, problem] of [
      [plant('audit-seo-results.json', '{ "lens": '), /is not valid JSON: /],
      [plant('audit-sre-results.json', '[]'), /the report must be object/],
      [path.join(dir, 'audit-lean-results.json'), /cannot be read: ENOENT/],
      [plant('audit-adrs-results.json', valid), /lens must be "adrs"/],
      [plant('report.json', valid), /must be named audit-<lens>-results\.json/],
    ]) {
      const { status, stderr } = run('audit-report.js', [file]);
      assert.equal(status, 1);
      assert.match(stderr, problem);
    }
  });

  it('refuses a call without exactly one file', () => {
    for (const args of [[], ['a.json', 'b.json']]) {
      const { status, stderr } = run('audit-report.js', args);
      assert.equal(status, 1);
      assert.match(
        stderr,
        /Usage: node \.agents\/scripts\/audit-report\.js <file>/,
      );
    }
  });

  it('writes a view with every finding, field, section and dropped item', () => {
    const report = auditReport({
      lens: 'state-machines',
      summary: 'One machine is reachable in a bad state.',
      findings: [
        auditFinding({ title: 'Minor', severity: 'info', files: [] }),
        auditFinding({
          title: 'Stale lock',
          severity: 'critical',
          files: ['src/lock.js', 'src/db.js'],
          extra: { Variables: 'locked, owner', 'Reachable Path': 'a → b' },
        }),
      ],
      dropped: [{ title: 'A guess', reason: 'no evidence' }],
      sections: [
        {
          heading: 'State Inventory',
          body: '| Candidate | Reachable |\n| --- | --- |\n| lock | yes |',
        },
        { heading: 'Refactor Sketch', body: 'One guard.' },
      ],
    });
    const file = plantReport(freshDir(), report);
    const { status, stdout } = run('audit-report.js', [file]);
    assert.equal(status, 0);
    assert.match(stdout, /is valid \(2 findings\)/);
    assert.equal(
      fs.readFileSync(file.replace('.json', '.md'), 'utf8'),
      `# Audit report: state-machines

## Executive Summary

One machine is reachable in a bad state.

Self-cross-check: kept 2 / dropped 1.

- **A guess:** no evidence

Severity tally: Critical 1 / High 0 / Medium 0 / Low 0

## Detailed Findings

### \`src/lock.js\` — Stale lock

- **Dimension:** security
- **Severity:** critical
- **Location:** src/auth/login.js:42
- **Files:** \`src/lock.js\`, \`src/db.js\`
- **Variables:** locked, owner
- **Reachable Path:** a → b
- **Current State:** The login query concatenates user input.
- **Recommendation & Rationale:** Parameterise the query.
- **Acceptance signal:** A test asserts the query is parameterised.

### Minor

- **Dimension:** security
- **Severity:** info
- **Location:** src/auth/login.js:42
- **Files:** none
- **Current State:** The login query concatenates user input.
- **Recommendation & Rationale:** Parameterise the query.
- **Acceptance signal:** A test asserts the query is parameterised.

## State Inventory

| Candidate | Reachable |
| --- | --- |
| lock | yes |

## Refactor Sketch

One guard.
`,
    );
  });
});

describe('quoted code inside a report', () => {
  const HOSTILE = [
    'The template holds:',
    '',
    '```markdown',
    '## Detailed Findings',
    '',
    '### `src/z.js` — quoted | finding',
    '- **Severity:** Low',
  ].join('\n');
  const findings = [
    auditFinding({ title: 'First `a|b`', currentState: HOSTILE }),
    auditFinding({
      title: 'Second',
      files: ['src/b.js'],
      recommendation: HOSTILE,
      extra: { Evidence: HOSTILE },
    }),
    auditFinding({ title: 'Third', files: ['src/c.js'], acceptance: HOSTILE }),
  ];

  it('loses no finding in the view', () => {
    const view = renderReport(auditReport({ findings }));
    const own = view.split('\n').filter((line) => line.startsWith('### '));
    assert.deepEqual(own, [
      '### `src/auth/login.js` — First `a|b`',
      '### `src/b.js` — Second',
      '### `src/c.js` — Third',
    ]);
    // Indented under its bullet, so an open fence ends with the list item.
    const quoted = view.split('\n').filter((line) => line.includes('```'));
    assert.deepEqual(quoted, Array(4).fill('  ```markdown'));
    assert.equal(view.match(/^## Detailed Findings$/gm).length, 1);
    assert.match(view, /^ {2}### `src\/z\.js` — quoted \| finding$/m);
  });

  it('closes a code fence left open in the summary or a section', () => {
    const view = renderReport(
      auditReport({
        summary: 'Read:\n```js\nconst a = 1;',
        sections: [
          { heading: 'Balanced', body: '```\nx\n```' },
          { heading: 'Open', body: '~~~\ny' },
        ],
      }),
    );
    assert.ok(view.includes('```js\nconst a = 1;\n```\n\nSelf-cross-check:'));
    assert.ok(view.includes('```\nx\n```\n\n## Open\n\n~~~\ny\n~~~\n'));
  });

  it('loses no finding in the plan, and breaks no Story body', () => {
    const dir = freshDir();
    plantReport(dir, { findings });
    const out = path.join(dir, 'plan.json');
    const scan = run('audit-to-stories.js', [
      '--scan',
      '--no-provider',
      '--glob',
      path.join(dir, 'audit-*-results.json'),
      '--out',
      out,
    ]);
    assert.equal(scan.status, 0, scan.stderr);
    const plan = JSON.parse(fs.readFileSync(out, 'utf8'));
    assert.deepEqual(
      plan.findings.map((f) => f.files),
      findings.map((f) => f.files),
    );
    const stories = run('audit-to-stories.js', [
      '--emit-stories',
      '--plan',
      out,
      '--json',
    ]);
    assert.equal(stories.status, 0, stories.stderr);
    for (const { body } of JSON.parse(stories.stdout)) {
      assert.doesNotMatch(body, /^\s*#+ (?:Detailed|`src\/z)/m);
      assert.match(body, /quoted \| finding/);
    }
  });
});

/** What the markdown parser this replaced returned for the same reports. */
describe('findings keep the identity the markdown parser gave them', () => {
  const identityOf = (finding) => ({
    title: finding.title,
    files: finding.files,
    severity: finding.severity,
    dimension: finding.dimension,
    fingerprint: finding.fingerprint.full,
    locationKey: semanticKeyFor(toCanonicalFinding(finding)),
    label: auditLabelsForFindings([finding]),
  });
  const identities = (report, sourceReport) =>
    withFingerprints(findingsOfReport(report, sourceReport)).map(identityOf);

  it('for the policies fixture', () => {
    const file = path.join(
      REPO_ROOT,
      'tests/fixtures/audit-policies/audit-policies-results.json',
    );
    assert.deepEqual(identities(readReport(file).report, file), [
      {
        title:
          '`site/legal/privacy-policy.md` — Erasure promised within 35 days while the purge job runs in dry-run',
        files: ['site/legal/privacy-policy.md', 'src/jobs/purge.js'],
        severity: 'high',
        dimension: 'unbacked promise',
        fingerprint: '9b2d5a7865ad3855f2e7941aaf1a7952efa39b85',
        locationKey: 'unbacked promise␟site/legal/privacy-policy.md',
        label: ['audit::policies'],
      },
      {
        title:
          '`site/legal/privacy-policy.md` — Shipping provider receives family data no policy discloses',
        files: ['site/legal/privacy-policy.md', 'src/shipping/client.js'],
        severity: 'medium',
        dimension: 'undisclosed practice',
        fingerprint: '982469dbec3bd6b6b5b1e85487f054bf16c2c9ac',
        locationKey: 'undisclosed practice␟site/legal/privacy-policy.md',
        label: ['audit::policies'],
      },
      {
        title:
          '`site/legal/refund-policy.md` — Fee described as one-time here and annual in the terms',
        files: ['site/legal/refund-policy.md'],
        severity: 'low',
        dimension: 'internal inconsistency',
        fingerprint: 'ac1d04568883cd5380a916eceeb35fa3c2b6ca97',
        locationKey: 'internal inconsistency␟site/legal/refund-policy.md',
        label: ['audit::policies'],
      },
    ]);
  });

  it('for a code-comments report', () => {
    const excuse = (id, location, text) => ({ id, location, text });
    const { report } = buildExcuseReport(
      [
        {
          group: 'paging',
          title: 'List read stops at 50 rows',
          severity: 'Low',
          rootCause: 'One page is read.',
          recommendation: 'Follow the next link.',
          acceptance: 'A test lists 51 rows.',
          ids: ['c4'],
        },
        {
          group: 'swallowed',
          title: 'Errors are swallowed by `run()`,\nsilently',
          severity: 'High',
          rootCause: 'A bare catch discards the failure.',
          recommendation: 'Log and rethrow.',
          acceptance: 'A test asserts propagation.',
          ids: ['c1', 'c2', 'c3'],
        },
      ],
      [
        excuse('c1', 'src/a.js:8', '// HACK: swallow the `error`'),
        excuse('c2', 'src/lib/b.js:3', '/* TODO retry\n * see a|b */'),
        excuse('c3', 'src/a.js:40', '// swallow'),
        excuse('c4', 'scripts/c.mjs:1', '// 50 rows is enough'),
      ],
    );
    const file = plantReport(freshDir(), report);
    assert.deepEqual(readReport(file).problems, []);
    assert.deepEqual(identities(readReport(file).report, file), [
      {
        title: "`src/a.js` — Errors are swallowed by 'run()', silently",
        files: ['src/a.js', 'src/lib/b.js'],
        severity: 'high',
        dimension: 'excuse',
        fingerprint: 'ad66ace9a19d12c0d9c0035c042a249c5c612b84',
        locationKey: 'excuse␟src/a.js',
        label: ['audit::custom'],
      },
      {
        title: '`scripts/c.mjs` — List read stops at 50 rows',
        files: ['scripts/c.mjs'],
        severity: 'low',
        dimension: 'excuse',
        fingerprint: '762e7ba640d52126a5200dd97cdebf81080c588b',
        locationKey: 'excuse␟scripts/c.mjs',
        label: ['audit::custom'],
      },
    ]);
  });
});

describe('which reports a scan reads', () => {
  const scan = (cwd, ...args) =>
    run('audit-to-stories.js', ['--scan', '--no-provider', ...args], cwd);
  const planOf = ({ stdout }) => JSON.parse(stdout);

  it('reads the JSON behind a pattern for the views, once each', () => {
    const cwd = freshDir();
    plantReport(cwd);
    fs.writeFileSync(path.join(cwd, 'audit-security-results.md'), '# View\n');
    plantReport(cwd, {
      lens: 'lean',
      findings: [auditFinding({ title: 'Reinvented helper' })],
    });
    fs.writeFileSync(path.join(cwd, 'audit-fan-out-results.md'), '# Merge\n');
    for (const glob of [
      'audit-*-results.md',
      'audit-*-results.json',
      'audit-*-results.{json,md}',
    ]) {
      const plan = planOf(scan(cwd, '--glob', glob));
      assert.deepEqual(
        plan.sourceReports,
        ['audit-lean-results.json', 'audit-security-results.json'],
        glob,
      );
      assert.equal(plan.summary.totalFindings, 2, glob);
      assert.deepEqual(plan.summary.reportFailures, []);
    }
    const one = planOf(scan(cwd, '--glob', 'audit-lean-results.md'));
    assert.deepEqual(one.sourceReports, ['audit-lean-results.json']);
  });

  it('refuses a markdown report with no JSON beside it, in one line', () => {
    const cwd = freshDir();
    const results = path.join(cwd, 'temp', 'audits', 'audit-results');
    plantReport(results);
    fs.writeFileSync(path.join(results, 'audit-seo-results.md'), '# Old\n');
    const byView = ['--glob', path.join(results, 'audit-*-results.md')];
    for (const mode of ['--scan', '--auto']) {
      for (const args of [[], byView]) {
        const { status, stdout, stderr } = run(
          'audit-to-stories.js',
          [mode, '--no-provider', ...args],
          cwd,
        );
        assert.notEqual(status, 0);
        assert.equal(stdout, '');
        const lines = stderr.trim().split('\n');
        assert.equal(lines.length, 1, stderr);
        assert.match(lines[0], /audit-seo-results\.md: .*re-run the lens/);
        assert.doesNotMatch(lines[0], /audit-security-results/);
      }
    }
  });
});
