import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import {
  applyVerdicts,
  loadState,
} from '../../../.agents/scripts/lib/comments/apply.js';
import { buildInventory } from '../../../.agents/scripts/lib/comments/inventory.js';
import { sameCode } from '../../../.agents/scripts/lib/comments/token-equality.js';
import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';

const dirs = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const NO_STATE = { overrides: new Set(), excuses: new Map(), adrs: new Map() };
const del = (category = 'tautology') => ({ category, action: 'delete' });
const trim = (text, category = 'valuable') => ({
  category,
  action: 'trim',
  text,
});

/** The inventory records of one in-memory file. */
function recordsOf(file, source) {
  return buildInventory({
    cwd: '/',
    git: (_cwd, command) =>
      command === 'ls-files' ? { status: 0, stdout: file } : { status: 1 },
    fs: { readFileSync: () => source },
  }).comments;
}

/**
 * Apply `verdictOf(record)` to `now` for the comments inventoried from
 * `inventoried` (the same text unless the file has moved on since).
 */
function apply(
  inventoried,
  verdictOf,
  { now = inventoried, file = 'a.js', state = NO_STATE } = {},
) {
  const records = recordsOf(file, inventoried);
  let written = now;
  const report = applyVerdicts({
    cwd: '/',
    records,
    verdicts: new Map(records.map((r) => [r.id, verdictOf(r)])),
    state: {
      overrides: new Set(
        state.overrides.has('*') ? records.map((r) => r.id) : [],
      ),
      excuses: new Map(records.map((r) => [r.id, state.excuses.get('*')])),
      adrs: new Map(records.map((r) => [r.id, state.adrs.get('*')])),
    },
    fs: {
      existsSync: () => true,
      readFileSync: () => now,
      writeFileSync: (_file, text) => {
        written = text;
      },
    },
  });
  return { source: written, report, records };
}

const outcome = (source, verdict, state) =>
  Object.keys(apply(source, () => verdict, { state }).report.counts);

describe('apply precedence', () => {
  it('keeps directives and licences whatever the verdict', () => {
    for (const source of [
      '// eslint-disable-next-line no-console\nlog();\n',
      '/*! licence */\nrun();\n',
    ]) {
      const result = apply(source, () => del());
      assert.equal(result.source, source);
      assert.deepEqual(result.report.counts, { 'auto-kept': 1 });
    }
  });

  it('deletes an empty comment with no verdict', () => {
    const { source } = apply('//\nrun();\n', () => undefined);
    assert.equal(source, 'run();\n');
  });

  it('keeps a comment with no verdict or a keep override', () => {
    assert.deepEqual(outcome('// x\n', undefined), ['no-verdict']);
    const overridden = { ...NO_STATE, overrides: new Set(['*']) };
    assert.deepEqual(outcome('// x\n', del(), overridden), ['override']);
  });

  it('holds an Excuse until its group is filed', () => {
    const excuse = del('excuse');
    assert.deepEqual(outcome('// hack\n', excuse), ['pending-decision']);
    const declined = { ...NO_STATE, excuses: new Map([['*', 'declined']]) };
    assert.deepEqual(outcome('// hack\n', excuse, declined), [
      'pending-decision',
    ]);
    const filed = { ...NO_STATE, excuses: new Map([['*', 'filed']]) };
    assert.deepEqual(outcome('// hack\n', excuse, filed), ['deleted']);
  });

  it('holds a significant Decision Record until its ADR is accepted', () => {
    const adr = del('decision-record');
    assert.deepEqual(outcome('// why\n', adr), ['pending-decision']);
    const accepted = { ...NO_STATE, adrs: new Map([['*', 'accepted']]) };
    assert.deepEqual(outcome('// why\n', adr, accepted), ['deleted']);
  });

  it('downgrades a trim that adds a word', () => {
    const source = 'a(); // retries the call\n';
    const result = apply(source, () => trim('// retries the request'));
    assert.equal(result.source, source);
    assert.deepEqual(result.report.downgraded, [result.records[0].id]);
  });

  it('downgrades a trim that would leave a directive or nothing', () => {
    for (const [source, text] of [
      ['a(); // do not eslint-disable this\n', '// eslint-disable'],
      ['a(); // gone entirely\n', '//'],
    ]) {
      const result = apply(source, () => trim(text));
      assert.equal(result.source, source);
      assert.deepEqual(result.report.counts, { downgraded: 1 });
    }
  });

  it('routes a JSDoc delete through the tag rule', () => {
    const { source, report } = apply(
      '/**\n * Noise.\n * @param {string} a\n * @param {Shape} b\n */\nfunction f(a, b) {}\n',
      () => del(),
    );
    assert.equal(
      source,
      '/**\n * @param {Shape} b\n */\nfunction f(a, b) {}\n',
    );
    assert.deepEqual(report.counts, { 'tags-kept': 1 });
    const typedef =
      '/**\n * @typedef {object} Row\n * @property {string} id\n */\nrun();\n';
    assert.deepEqual(outcome(typedef, del()), ['unchanged']);
  });
});

describe('edits', () => {
  const deleted = (source, file) => apply(source, () => del(), { file }).source;

  it('removes an own-line comment with its line', () => {
    assert.equal(deleted('a();\n  // gone\n  // too\nb();\n'), 'a();\nb();\n');
  });

  it('removes a trailing comment and the space before it', () => {
    assert.equal(deleted('a(); // gone\nb();\n'), 'a();\nb();\n');
  });

  it('removes a comment that shares its line with code on both sides', () => {
    assert.equal(
      deleted('f(/* gone */ x);\n/* lead */ g();\n'),
      'f(x);\ng();\n',
    );
  });

  it('does not leave two blank lines where a comment stood', () => {
    assert.equal(deleted('a();\n\n// gone\n\nb();\n'), 'a();\n\nb();\n');
  });

  it('replaces a trimmed comment in place', () => {
    const { source, report } = apply(
      'x(); // Story 12 added this. Keeps order stable.\n',
      () => trim('// Keeps order stable.', 'stale'),
    );
    assert.equal(source, 'x(); // Keeps order stable.\n');
    assert.deepEqual(report.counts, { trimmed: 1 });
  });

  it('finds a moved comment by its one exact occurrence', () => {
    const { source } = apply('a();\n// unique text\nb();\n', () => del(), {
      now: 'import z from "z";\n\na();\n// unique text\nb();\n',
    });
    assert.equal(source, 'import z from "z";\n\na();\nb();\n');
  });

  it('reports drift instead of editing when the text is gone or ambiguous', () => {
    for (const now of [
      'a();\n// changed\nb();\n',
      '// dup\nq();\n\n\n// dup\n',
    ]) {
      const result = apply('a();\n// dup\nb();\n', () => del(), { now });
      assert.equal(result.source, now);
      assert.deepEqual(result.report.drifted, [result.records[0].id]);
    }
  });

  it('never edits inside a different comment that contains the text', () => {
    const now = 'a();\n// x and more text that was kept\n';
    const result = apply('a();\n// x\n', () => del(), { now });
    assert.equal(result.source, now);
    assert.deepEqual(result.report.drifted, [result.records[0].id]);
  });

  it('never takes a kept comment for a drifted one with the same text', () => {
    const inventoried = '// same\na();\n// same\nb();\n';
    const now = 'a();\n\n\n\n// same\nb();\n';
    let first = true;
    const result = apply(
      inventoried,
      () => {
        const verdict = first
          ? del()
          : { category: 'valuable', action: 'keep' };
        first = false;
        return verdict;
      },
      { now },
    );
    assert.equal(result.source, now);
    assert.deepEqual(result.report.counts, { drifted: 1, kept: 1 });
  });

  it('never relocates a comment whose text another comment shares', () => {
    const { source, report } = apply(
      '// dup\na();\n// dup\nb();\n',
      () => del(),
      {
        now: 'a();\n// dup\nb();\n',
      },
    );
    assert.equal(source, 'a();\n// dup\nb();\n', 'shared text never relocates');
    assert.deepEqual(report.counts, { drifted: 2 });
  });

  it('keeps a comment that is the only content between braces', () => {
    for (const [file, source] of [
      ['a.jsx', 'const el = <div>{/* gone */}</div>;\n'],
      ['a.js', 'try { run(); } catch { /* ignore */ }\n'],
      ['a.js', 'function noop() {\n  // nothing to do\n}\n'],
    ]) {
      const result = apply(source, () => del(), { file });
      assert.equal(result.source, source);
      assert.deepEqual(result.report.counts, { 'sole-content': 1 });
    }
  });

  it('refuses an edit that would join two lines of code', () => {
    const source = 'const a = b /* gone\n*/ (c);\n';
    const result = apply(source, () => del());
    assert.equal(result.source, source);
    assert.deepEqual(result.report.failedFiles, ['a.js']);
  });

  it('removes a YAML comment run', () => {
    assert.equal(
      deleted('a: 1\n# gone\n# too\nb: 2\n', 'ci.yml'),
      'a: 1\nb: 2\n',
    );
  });
});

describe('sameCode', () => {
  it('holds when only comments differ', () => {
    assert.ok(sameCode('js', 'a(); // x\n', 'a();\n', 'a.js'));
    assert.ok(sameCode('yaml', '# x\na: 1\n', 'a: 1\n', 'a.yml'));
  });

  it('fails when a token, a value or a line changes, or the file breaks', () => {
    assert.ok(!sameCode('js', 'a(1);\n', 'a(2);\n', 'a.js'));
    assert.ok(!sameCode('js', 'return\nx;\n', 'return x;\n', 'a.js'));
    assert.ok(sameCode('js', 'a();\n\n\n// c\nb();\n', 'a();\nb();\n', 'a.js'));
    assert.ok(!sameCode('js', 'a();\n', 'a(;\n', 'a.js'));
    assert.ok(!sameCode('yaml', 'a: 1\n', 'a: 2\n', 'a.yml'));
  });
});

describe('applyVerdicts on disk', () => {
  function setup(files) {
    const cwd = makeTempDir('comment-apply-');
    dirs.push(cwd);
    const records = [];
    for (const [rel, source] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(cwd, rel)), { recursive: true });
      writeFileSync(path.join(cwd, rel), source);
      records.push(...recordsOf(rel, source));
    }
    return { cwd, records };
  }
  const read = (cwd, rel) => readFileSync(path.join(cwd, rel), 'utf8');

  it('edits by area, writes nothing on a dry run, and counts outcomes', () => {
    const { cwd, records } = setup({
      'src/a.js': 'a(); // gone\n// stays\n',
      'lib/b.js': 'b(); // gone\n',
    });
    const verdicts = new Map(
      records.map((r) => [r.id, r.text.includes('gone') ? del() : undefined]),
    );
    const opts = { cwd, records, verdicts, state: NO_STATE };
    const dry = applyVerdicts({ ...opts, dryRun: true });
    assert.deepEqual(dry.touched, ['src/a.js', 'lib/b.js']);
    assert.equal(read(cwd, 'src/a.js'), 'a(); // gone\n// stays\n');

    const report = applyVerdicts({ ...opts, area: 'src' });
    assert.deepEqual(report.touched, ['src/a.js']);
    assert.deepEqual(report.counts, { deleted: 1, 'no-verdict': 1 });
    assert.equal(read(cwd, 'src/a.js'), 'a();\n// stays\n');
    assert.equal(read(cwd, 'lib/b.js'), 'b(); // gone\n');

    const again = applyVerdicts({ ...opts, area: 'src' });
    assert.deepEqual(again.touched, [], 'a second run edits nothing');
    assert.deepEqual(again.drifted, [records[0].id]);
  });

  it('leaves a file untouched when its code tokens would change', () => {
    const { cwd, records } = setup({ 'a.js': 'a();\n// call b\n' });
    const verdicts = new Map([[records[0].id, trim('call b')]]);
    const report = applyVerdicts({ cwd, records, verdicts, state: NO_STATE });
    assert.deepEqual(report.failedFiles, ['a.js']);
    assert.deepEqual(report.counts, { failed: 1 });
    assert.equal(read(cwd, 'a.js'), 'a();\n// call b\n');
  });

  it('reports a deleted file as drift', () => {
    const { cwd, records } = setup({ 'a.js': '// x\n' });
    rmSync(path.join(cwd, 'a.js'));
    const verdicts = new Map([[records[0].id, del()]]);
    const report = applyVerdicts({ cwd, records, verdicts, state: NO_STATE });
    assert.deepEqual(report.drifted, [records[0].id]);
  });
});

describe('loadState', () => {
  it('maps each comment to its group outcome', () => {
    const runDir = makeTempDir('comment-state-');
    const emptyDir = makeTempDir('comment-state-empty-');
    dirs.push(runDir, emptyDir);
    const write = (name, value) =>
      writeFileSync(path.join(runDir, name), JSON.stringify(value));
    write('keep-overrides.json', ['k']);
    write('excuse-groups.json', {
      groups: [
        { group: 'g1', ids: ['a', 'b'] },
        { group: 'g2', ids: ['c'] },
      ],
    });
    write('adr-groups.json', { adrs: [{ slug: 's1', ids: ['d'] }] });
    write('decisions.json', {
      excuseGroups: { g1: 'filed', g2: 'declined' },
      adrs: { s1: 'accepted' },
    });
    const state = loadState(runDir);
    assert.deepEqual([...state.overrides], ['k']);
    assert.deepEqual(
      [...state.excuses],
      [
        ['a', 'filed'],
        ['b', 'filed'],
        ['c', 'declined'],
      ],
    );
    assert.deepEqual([...state.adrs], [['d', 'accepted']]);
    const empty = loadState(emptyDir);
    assert.equal(
      empty.overrides.size + empty.excuses.size + empty.adrs.size,
      0,
    );
  });
});
