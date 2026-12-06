import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import {
  applyVerdicts,
  decide,
  editSource,
  loadState,
} from '../../../.agents/scripts/lib/comments/apply.js';
import { extractComments } from '../../../.agents/scripts/lib/comments/inventory.js';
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
const record = (text, extra = {}) => ({
  id: 'a',
  text,
  preclass: null,
  ...extra,
});

/** Apply `verdictOf(comment)` to every comment of `source`. */
function edit(source, verdictOf, file = 'a.js') {
  const lang = file.endsWith('.yml') ? 'yaml' : 'js';
  const items = extractComments(file, source, lang).map((r) => ({
    record: r,
    decision: decide(r, verdictOf(r), NO_STATE),
  }));
  return editSource(source, items);
}

describe('decide — precedence', () => {
  it('keeps directives and licences whatever the verdict', () => {
    for (const preclass of ['directive', 'license']) {
      assert.deepEqual(decide(record('// x', { preclass }), del(), NO_STATE), {
        action: 'keep',
        note: 'auto-kept',
      });
    }
  });

  it('deletes an empty comment with no verdict', () => {
    assert.equal(
      decide(record('//', { preclass: 'empty' }), undefined, NO_STATE).action,
      'delete',
    );
  });

  it('keeps a comment with no verdict or a keep override', () => {
    assert.equal(
      decide(record('// x'), undefined, NO_STATE).note,
      'no-verdict',
    );
    const state = { ...NO_STATE, overrides: new Set(['a']) };
    assert.equal(decide(record('// x'), del(), state).note, 'override');
  });

  it('holds an Excuse until its group is filed', () => {
    const excuse = del('excuse');
    assert.equal(
      decide(record('// hack'), excuse, NO_STATE).note,
      'pending-decision',
    );
    const declined = { ...NO_STATE, excuses: new Map([['a', 'declined']]) };
    assert.equal(decide(record('// hack'), excuse, declined).action, 'keep');
    const filed = { ...NO_STATE, excuses: new Map([['a', 'filed']]) };
    assert.equal(decide(record('// hack'), excuse, filed).action, 'delete');
  });

  it('holds a significant Decision Record until its ADR is accepted', () => {
    const adr = del('decision-record');
    assert.equal(
      decide(record('// why'), adr, NO_STATE).note,
      'pending-decision',
    );
    const accepted = { ...NO_STATE, adrs: new Map([['a', 'accepted']]) };
    assert.equal(decide(record('// why'), adr, accepted).action, 'delete');
  });

  it('downgrades a trim that adds a word', () => {
    const d = decide(
      record('// retries the call'),
      trim('// retries the request'),
      NO_STATE,
    );
    assert.deepEqual(d, { action: 'keep', note: 'downgraded' });
  });

  it('routes a JSDoc delete through the tag rule', () => {
    const text =
      '/**\n * Noise.\n * @param {string} a\n * @param {Shape} b\n */';
    const d = decide(record(text), del(), NO_STATE);
    assert.equal(d.action, 'replace');
    assert.equal(d.note, 'tags-kept');
    assert.equal(d.text, '/**\n * @param {Shape} b\n */');
    const typedef =
      '/**\n * @typedef {object} Row\n * @property {string} id\n */';
    assert.equal(decide(record(typedef), del(), NO_STATE).note, 'unchanged');
  });
});

describe('editSource', () => {
  it('removes an own-line comment with its line', () => {
    const { source } = edit('a();\n  // gone\n  // too\nb();\n', () => del());
    assert.equal(source, 'a();\nb();\n');
  });

  it('removes a trailing comment and the space before it', () => {
    const { source } = edit('a(); // gone\nb();\n', () => del());
    assert.equal(source, 'a();\nb();\n');
  });

  it('removes a comment that shares its line with code on both sides', () => {
    const { source } = edit('f(/* gone */ x);\n/* lead */ g();\n', () => del());
    assert.equal(source, 'f(x);\ng();\n');
  });

  it('does not leave two blank lines where a comment stood', () => {
    const { source } = edit('a();\n\n// gone\n\nb();\n', () => del());
    assert.equal(source, 'a();\n\nb();\n');
  });

  it('replaces a trimmed comment in place', () => {
    const { source, notes } = edit(
      'x(); // Story 12 added this. Keeps order stable.\n',
      () => trim('// Keeps order stable.', 'stale'),
    );
    assert.equal(source, 'x(); // Keeps order stable.\n');
    assert.deepEqual(
      notes.map((n) => n.note),
      ['trimmed'],
    );
  });

  it('finds a moved comment by its one exact occurrence', () => {
    const [moved] = extractComments(
      'a.js',
      'a();\n// unique text\nb();\n',
      'js',
    );
    const shifted = 'import z from "z";\n\na();\n// unique text\nb();\n';
    const { source } = editSource(shifted, [
      { record: moved, decision: { action: 'delete', note: 'deleted' } },
    ]);
    assert.equal(source, 'import z from "z";\n\na();\nb();\n');
  });

  it('reports drift instead of editing when the text is gone or ambiguous', () => {
    const [stale] = extractComments('a.js', 'a();\n// dup\nb();\n', 'js');
    for (const now of [
      'a();\n// changed\nb();\n',
      '// dup\nq();\n\n\n// dup\n',
    ]) {
      const { source, notes } = editSource(now, [
        { record: stale, decision: { action: 'delete', note: 'deleted' } },
      ]);
      assert.equal(source, now);
      assert.deepEqual(notes, [{ id: stale.id, note: 'drifted' }]);
    }
  });

  it('removes a YAML comment run', () => {
    const { source } = edit(
      'a: 1\n# gone\n# too\nb: 2\n',
      () => del(),
      'ci.yml',
    );
    assert.equal(source, 'a: 1\nb: 2\n');
  });
});

describe('sameCode', () => {
  it('holds when only comments differ', () => {
    assert.ok(sameCode('js', 'a(); // x\n', 'a();\n', 'a.js'));
    assert.ok(sameCode('yaml', '# x\na: 1\n', 'a: 1\n', 'a.yml'));
    assert.ok(
      sameCode(
        'shell',
        '#!/bin/sh\n# x\necho hi\n',
        '#!/bin/sh\necho hi\n',
        'a.sh',
      ),
    );
  });

  it('fails when a token, a value or a line changes, or the file breaks', () => {
    assert.ok(!sameCode('js', 'a(1);\n', 'a(2);\n', 'a.js'));
    assert.ok(!sameCode('js', 'a();\n', 'a(;\n', 'a.js'));
    assert.ok(!sameCode('yaml', 'a: 1\n', 'a: 2\n', 'a.yml'));
    assert.ok(!sameCode('shell', 'echo hi\n', 'echo ho\n', 'a.sh'));
  });
});

describe('applyVerdicts', () => {
  function setup(files) {
    const cwd = makeTempDir('comment-apply-');
    dirs.push(cwd);
    const records = [];
    for (const [rel, source] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(cwd, rel)), { recursive: true });
      writeFileSync(path.join(cwd, rel), source);
      records.push(...extractComments(rel, source, 'js'));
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
    dirs.push(runDir);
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
    const empty = loadState(makeTempDir('comment-state-empty-'));
    assert.equal(
      empty.overrides.size + empty.excuses.size + empty.adrs.size,
      0,
    );
  });
});
