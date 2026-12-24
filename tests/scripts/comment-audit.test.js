/**
 * comment-audit.js — the `/clean-code-comments` toolchain end to end, over a
 * real temp git repository: inventory → verdicts → review → skeptic → report
 * → apply → verify.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { planAreas } from '../../.agents/scripts/lib/comments/report.js';
import {
  runApply,
  runInventory,
  runReport,
  runReview,
  runVerify,
} from '../../.agents/scripts/lib/comments/run.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
);
const CLI = path.join(REPO_ROOT, '.agents', 'scripts', 'comment-audit.js');
const MAX_AREA_FILES = 200;
const SCRIPTS = path.dirname(CLI);
const EXCUSE_REPORT = 'audit-code-comments-results.json';
const dirs = [];

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const SOURCES = {
  'src/a.js': [
    '// increment i',
    'i += 1;',
    '',
    '// Story 12 added this. Sorted so output is stable.',
    'list.sort();',
    '',
    '// HACK: swallow the error, the caller cannot handle it',
    'try { run(); } catch {}',
    '',
    '// We poll instead of subscribing: every consumer must work offline.',
    'poll();',
    '',
    '// eslint-disable-next-line no-console',
    'console.log(i); // why: operators grep for this line',
    '',
  ].join('\n'),
  'src/b.js': [
    '/**',
    ' * Loads.',
    ' * @param {string} id',
    ' * @param {{ retries: number }} opts',
    ' */',
    'export function load(id, opts) {}',
    '',
  ].join('\n'),
  'ignored/skip.js': '// never seen\n',
  '.gitignore': 'ignored/\n',
};

function git(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

/** A committed repo of `SOURCES` plus a run directory outside it. */
function makeRepo() {
  const cwd = makeTempDir('comment-audit-repo-');
  const runDir = makeTempDir('comment-audit-run-');
  dirs.push(cwd, runDir);
  for (const [rel, content] of Object.entries(SOURCES)) {
    mkdirSync(path.dirname(path.join(cwd, rel)), { recursive: true });
    writeFileSync(path.join(cwd, rel), content);
  }
  git(cwd, 'init', '-q', '-b', 'main');
  git(cwd, 'add', '-A');
  git(
    cwd,
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@example.invalid',
    'commit',
    '-q',
    '-m',
    'init',
  );
  return { cwd, runDir };
}

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const writeJson = (file, value) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value));
};

/** The verdict a classifier would give each comment in `SOURCES`. */
function classify(comment) {
  const v = (category, action, extra = {}) => ({
    id: comment.id,
    category,
    action,
    reason: 'r',
    ...extra,
  });
  if (comment.text.includes('increment')) return v('tautology', 'delete');
  if (comment.text.includes('Story 12')) {
    return v('stale', 'trim', { text: '// Sorted so output is stable.' });
  }
  if (comment.text.includes('HACK')) {
    return v('excuse', 'delete', {
      excuse: { rootCause: 'error swallowed', location: 'src/a.js:8' },
    });
  }
  if (comment.text.includes('poll')) {
    return v('decision-record', 'delete', {
      decision: { title: 'Poll, never subscribe', significant: true },
    });
  }
  if (comment.text.includes('Loads')) return v('tautology', 'delete');
  return v('valuable', 'keep');
}

function writeVerdicts(runDir, batchDir, verdictDir, pass, verdictFor) {
  for (const name of readdirSync(path.join(runDir, batchDir))) {
    const batch = readJson(path.join(runDir, batchDir, name));
    writeJson(path.join(runDir, verdictDir, name), {
      batch: batch.batch,
      pass,
      verdicts: batch.comments.map(verdictFor),
    });
  }
}

describe('comment-audit toolchain', () => {
  it('runs a whole audit and changes nothing but comments', () => {
    const { cwd, runDir } = makeRepo();

    const preview = runInventory({ cwd, runDir });
    assert.equal(preview.files, 2, 'the gitignored file is never inventoried');
    assert.equal(preview.comments, 7);
    assert.deepEqual(preview.preclassified, { directive: 1 });
    assert.equal(preview.toClassify, 6);
    assert.equal(preview.batches, 1);
    assert.equal(preview.agents, 2);
    assert.ok(preview.estimatedTokens > 0);
    assert.throws(() => runInventory({ cwd, runDir }), /exists/);

    const before = runReview({ runDir });
    assert.deepEqual(before.classify.missing, ['batch-0001']);

    writeVerdicts(runDir, 'batches', 'verdicts', 'classify', classify);
    const review = runReview({ runDir });
    assert.deepEqual(review.classify, {
      verdicts: 6,
      missing: [],
      invalid: [],
    });
    assert.deepEqual(review.skepticBatches, ['batch-0001']);
    const skeptic = readJson(path.join(runDir, 'skeptic', 'batch-0001.json'));
    assert.deepEqual(skeptic.comments.map((c) => c.claimed).sort(), [
      'decision-record',
      'excuse',
      'stale',
    ]);
    assert.ok(skeptic.comments.every((c) => !('reason' in c)));

    writeVerdicts(runDir, 'skeptic', 'skeptic-verdicts', 'skeptic', classify);

    const first = runReport({ runDir });
    assert.equal(first.excuses, 1);
    assert.equal(
      first.excuseReport,
      null,
      'no report until Excuses are grouped',
    );
    assert.equal(first.ungroupedExcuses.length, 1);
    assert.equal(first.adrCandidates, 1);
    assert.deepEqual(first.areas, [{ area: '.', files: 2 }]);

    const [excuse] = readJson(path.join(runDir, 'excuses.json'));
    const [adr] = readJson(path.join(runDir, 'adr-candidates.json'));
    writeJson(path.join(runDir, 'excuse-groups.json'), {
      groups: [
        {
          group: 'swallowed-errors',
          title: 'Errors are swallowed without a trace',
          severity: 'Medium',
          rootCause: 'A bare catch discards the failure.',
          recommendation: 'Log by opaque id and rethrow.',
          acceptance: 'A test asserts the error propagates.',
          ids: [excuse.id],
        },
      ],
    });
    writeJson(path.join(runDir, 'adr-groups.json'), {
      adrs: [{ slug: 'poll-not-subscribe', ids: [adr.id] }],
    });
    const second = runReport({ runDir });
    assert.equal(second.excuseReport, path.join(runDir, EXCUSE_REPORT));

    const pending = runApply({ cwd, runDir, dryRun: true });
    assert.equal(pending.counts['pending-decision'], 2);
    assert.ok(!existsSync(path.join(runDir, 'apply-report.json')));

    writeJson(path.join(runDir, 'decisions.json'), {
      excuseGroups: { 'swallowed-errors': 'filed' },
      adrs: { 'poll-not-subscribe': 'declined' },
    });
    const applied = runApply({ cwd, runDir, area: '.' });
    assert.deepEqual(applied.counts, {
      deleted: 2,
      trimmed: 1,
      'tags-kept': 1,
      'pending-decision': 1,
      'auto-kept': 1,
      kept: 1,
    });
    assert.deepEqual(applied.failedFiles, []);
    assert.equal(
      readFileSync(path.join(runDir, 'touched.txt'), 'utf8'),
      'src/a.js\nsrc/b.js\n',
    );
    assert.equal(
      readFileSync(path.join(cwd, 'src/a.js'), 'utf8'),
      [
        'i += 1;',
        '',
        '// Sorted so output is stable.',
        'list.sort();',
        '',
        'try { run(); } catch {}',
        '',
        '// We poll instead of subscribing: every consumer must work offline.',
        'poll();',
        '',
        '// eslint-disable-next-line no-console',
        'console.log(i); // why: operators grep for this line',
        '',
      ].join('\n'),
    );
    assert.equal(
      readFileSync(path.join(cwd, 'src/b.js'), 'utf8'),
      [
        '/**',
        ' * @param {{ retries: number }} opts',
        ' */',
        'export function load(id, opts) {}',
        '',
      ].join('\n'),
    );

    assert.deepEqual(runVerify({ cwd, base: 'HEAD' }), {
      base: 'HEAD',
      checked: 2,
      failures: [],
      ok: true,
    });
    const cli = (...args) =>
      spawnSync(process.execPath, [CLI, ...args, '--cwd', cwd], {
        encoding: 'utf8',
      });
    assert.equal(cli('verify', '--base', 'HEAD').status, 0);
    writeFileSync(path.join(cwd, 'src/b.js'), 'export function load() {}\n');
    writeFileSync(path.join(cwd, 'new.js'), '// new\n');
    git(cwd, 'add', '-N', 'new.js');
    const bad = runVerify({ cwd, base: 'HEAD' });
    assert.equal(bad.ok, false);
    assert.deepEqual(bad.failures, [
      { file: 'new.js', reason: 'added-or-removed' },
      { file: 'src/b.js', reason: 'code-changed' },
    ]);
    const refused = cli('verify', '--base', 'HEAD');
    assert.equal(refused.status, 1);
    assert.equal(JSON.parse(refused.stdout).ok, false);
  });

  it('limits the inventory to the requested paths', () => {
    const { cwd, runDir } = makeRepo();
    const preview = runInventory({ cwd, runDir, paths: ['src/b.js'] });
    assert.equal(preview.files, 1);
    assert.equal(preview.comments, 1);
    const { scope } = readJson(path.join(runDir, 'inventory.json'));
    assert.deepEqual(scope.paths, ['src/b.js']);
  });

  it('writes an Excuse report the check command and audit-to-stories accept', () => {
    const { cwd, runDir } = makeRepo();
    runInventory({ cwd, runDir });
    writeVerdicts(runDir, 'batches', 'verdicts', 'classify', classify);
    runReview({ runDir });
    writeVerdicts(runDir, 'skeptic', 'skeptic-verdicts', 'skeptic', classify);
    runReport({ runDir });
    const [excuse] = readJson(path.join(runDir, 'excuses.json'));
    writeJson(path.join(runDir, 'excuse-groups.json'), {
      groups: [
        {
          group: 'g',
          title: 'Errors are swallowed',
          severity: 'High',
          rootCause: 'A bare catch discards the failure.',
          recommendation: 'Rethrow.',
          acceptance: 'A test asserts propagation.',
          ids: [excuse.id],
        },
      ],
    });
    const { excuseReport } = runReport({ runDir });
    const view = excuseReport.replace(/\.json$/, '.md');
    const written = readFileSync(view, 'utf8');
    assert.match(written, /^Self-cross-check: kept 1 \/ dropped 0\.$/m);
    assert.match(
      written,
      /^Severity tally: Critical 0 \/ High 1 \/ Medium 0 \/ Low 0$/m,
    );

    const script = (name, ...args) =>
      spawnSync(process.execPath, [path.join(SCRIPTS, name), ...args], {
        cwd,
        encoding: 'utf8',
      });
    const check = script('audit-report.js', excuseReport);
    assert.equal(check.status, 0, check.stderr);
    assert.equal(readFileSync(view, 'utf8'), written, 'one renderer');

    const scan = script(
      'audit-to-stories.js',
      '--scan',
      '--no-provider',
      '--glob',
      excuseReport,
    );
    assert.equal(scan.status, 0, scan.stderr);
    const plan = JSON.parse(scan.stdout);
    assert.deepEqual(plan.summary.reportFailures, []);
    assert.equal(plan.findings.length, 1);
    assert.equal(plan.findings[0].severity, 'high');
    // Recorded from the markdown report this JSON replaced.
    assert.equal(
      plan.findings[0].fingerprint.full,
      'be75a957bbec3105de3e10683860489587f49474',
    );
    const planFile = path.join(runDir, 'plan.json');
    writeFileSync(planFile, scan.stdout);
    const stories = script(
      'audit-to-stories.js',
      '--emit-stories',
      '--json',
      '--plan',
      planFile,
    );
    const [story, ...others] = JSON.parse(stories.stdout);
    assert.deepEqual(others, []);
    assert.ok(story.labels.includes('audit::custom'));
  });

  it('refuses a group with a bad severity or a non-Excuse id', () => {
    const { cwd, runDir } = makeRepo();
    runInventory({ cwd, runDir });
    writeVerdicts(runDir, 'batches', 'verdicts', 'classify', classify);
    writeJson(path.join(runDir, 'excuse-groups.json'), {
      groups: [
        {
          group: 'g',
          title: 't',
          rootCause: 'r',
          recommendation: 'r',
          acceptance: 'a',
          severity: 'Urgent',
          ids: ['nope'],
        },
        { group: 'no-ids', severity: 'Low' },
        null,
      ],
    });
    const report = runReport({ runDir });
    assert.equal(report.excuseReport, null);
    assert.deepEqual(report.groupProblems, [
      'g: severity must be one of Critical,High,Medium,Low',
      'g: nope is no Excuse',
      'no-ids: title is required',
      'no-ids: rootCause is required',
      'no-ids: recommendation is required',
      'no-ids: acceptance is required',
      'no-ids: ids must list at least one Excuse',
      '(unnamed group): group is required',
      '(unnamed group): title is required',
      '(unnamed group): rootCause is required',
      '(unnamed group): recommendation is required',
      '(unnamed group): acceptance is required',
      '(unnamed group): severity must be one of Critical,High,Medium,Low',
      '(unnamed group): ids must list at least one Excuse',
    ]);
    assert.ok(existsSync(path.join(runDir, 'summary.json')));
  });

  it('applies no consequential verdict the skeptic has not confirmed', () => {
    const { cwd, runDir } = makeRepo();
    runInventory({ cwd, runDir });
    writeVerdicts(runDir, 'batches', 'verdicts', 'classify', classify);
    runReview({ runDir });
    const report = runReport({ runDir });
    assert.equal(report.unreviewed, 3);
    assert.equal(report.excuses, 0);
    assert.equal(report.adrCandidates, 0);
    const applied = runApply({ cwd, runDir });
    assert.equal(applied.unreviewed, 3);
    assert.equal(applied.counts['no-verdict'], 3);
    const source = readFileSync(path.join(cwd, 'src/a.js'), 'utf8');
    assert.ok(source.includes('// Story 12 added this.'), 'stale trim held');
    assert.ok(source.includes('// HACK'), 'excuse held');
    assert.ok(!source.includes('// increment i'), 'tautology still deleted');
  });

  it('plans areas of at most 200 edited files, each listing its files', () => {
    const files = [
      ...Array.from({ length: 150 }, (_, i) => `lib/a/f${i}.js`),
      ...Array.from({ length: 120 }, (_, i) => `lib/b/f${i}.js`),
      ...Array.from({ length: 450 }, (_, i) => `lib/c/f${i}.js`),
      'lib/top.js',
      'root.js',
      'docs/x.js',
    ];
    const areas = planAreas(files);
    assert.ok(areas.every((a) => a.files.length <= MAX_AREA_FILES));
    assert.equal(areas.flatMap((a) => a.files).length, files.length);
    assert.deepEqual(
      areas.map((a) => a.area),
      [
        './*',
        'docs',
        'lib/*',
        'lib/a',
        'lib/b',
        'lib/c/*',
        'lib/c/*#2',
        'lib/c/*#3',
      ],
    );
    assert.deepEqual(planAreas(['a.js', 'a.js']), [
      { area: '.', files: ['a.js'] },
    ]);
    assert.deepEqual(planAreas([]), []);
  });

  it('answers --help on stdout with every subcommand', () => {
    const result = spawnSync(process.execPath, [CLI, '--help'], {
      encoding: 'utf8',
      env: { ...process.env, AGENT_LOG_LEVEL: 'silent' },
    });
    assert.equal(result.status, 0);
    for (const sub of ['inventory', 'review', 'apply', 'verify', 'report']) {
      assert.ok(result.stdout.includes(sub), sub);
    }
  });
});
