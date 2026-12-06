import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import {
  buildBatches,
  estimateCost,
  packBatches,
} from '../../../.agents/scripts/lib/comments/batching.js';
import {
  buildInventory,
  languageOf,
} from '../../../.agents/scripts/lib/comments/inventory.js';
import { preclassify } from '../../../.agents/scripts/lib/comments/preclass.js';
import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';

const dirs = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** A project of `files`, and a git double that lists them as tracked. */
function project(files, { changed, generated = [] } = {}) {
  const root = makeTempDir('comment-inv-');
  dirs.push(root);
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), content);
  }
  const git = (_cwd, command) => {
    if (command === 'ls-files') {
      return { status: 0, stdout: Object.keys(files).join('\0') };
    }
    if (command === 'diff') return { status: 0, stdout: changed.join('\0') };
    return {
      status: 0,
      stdout: generated
        .flatMap((f) => [f, 'linguist-generated', 'true'])
        .join('\0'),
    };
  };
  return { cwd: root, git };
}

const MAX_BATCH_COMMENTS = 45;
const MAX_BATCH_BYTES = 14 * 1024;

/** The comments of one in-memory file, through the public inventory. */
function extractComments(file, source) {
  return buildInventory({
    cwd: '/',
    git: (_cwd, command) =>
      command === 'ls-files' ? { status: 0, stdout: file } : { status: 1 },
    fs: { readFileSync: () => source },
  }).comments;
}

const texts = (file, source) =>
  extractComments(file, source).map((c) => c.text);

describe('comment extraction — JS/TS', () => {
  it('reads comments from the parser, never from comment-shaped code', () => {
    const source = [
      'const url = "http://example.com // not a comment";',
      'const re = /\\/\\* nor this \\*\\//;',
      'const t = `// nor this`;',
      'run(); // the only one',
      '',
    ].join('\n');
    assert.deepEqual(texts('a.js', source), ['// the only one']);
  });

  it('merges consecutive own-line // comments into one block', () => {
    const source = '// one\n// two\nconst a = 1;\n\n// three\n\n// four\n';
    const [first, second, third] = extractComments('a.js', source);
    assert.equal(first.text, '// one\n// two');
    assert.equal(first.line, 1);
    assert.equal(second.text, '// three');
    assert.equal(third.text, '// four');
  });

  it('never merges a trailing comment with the line comment below it', () => {
    const source = 'a(); // tail\n// own\n';
    const comments = extractComments('a.js', source);
    assert.deepEqual(
      comments.map((c) => [c.position, c.text]),
      [
        ['trailing', '// tail'],
        ['own-line', '// own'],
      ],
    );
  });

  it('records kind, offsets and a stable id', () => {
    const source = '/** doc */\nfunction f() {}\n/* block */\n';
    const [doc, block] = extractComments('a.js', source);
    assert.equal(doc.kind, 'jsdoc');
    assert.equal(block.kind, 'block');
    assert.equal(source.slice(block.start, block.end), '/* block */');
    assert.equal(doc.id, extractComments('a.js', source)[0].id);
    assert.match(doc.id, /^c[0-9a-f]{12}$/);
  });

  it('parses TypeScript and TSX by extension, and leaves a shebang alone', () => {
    assert.deepEqual(texts('a.ts', 'const x = <T,>(v: T): T => v; // ts\n'), [
      '// ts',
    ]);
    assert.deepEqual(texts('a.tsx', 'const el = <div>{/* jsx */}</div>;\n'), [
      '/* jsx */',
    ]);
    assert.deepEqual(texts('a.js', '#!/usr/bin/env node\n// real\n'), [
      '// real',
    ]);
  });
});

describe('comment extraction — hash-comment files', () => {
  it('excludes a # line inside a YAML block scalar', () => {
    const source = [
      '# a real comment',
      'run: |',
      '  # shell text, part of the value',
      '  echo hi',
      'name: x',
      '',
    ].join('\n');
    assert.deepEqual(texts('ci.yml', source), ['# a real comment']);
  });

  it('takes whole-line # comments only, merged per run', () => {
    const source = 'a: 1 # trailing stays\n# one\n# two\nb: 2\n';
    assert.deepEqual(texts('ci.yaml', source), ['# one\n# two']);
  });

  it('skips the shebang and heredoc bodies in shell', () => {
    const source = [
      '#!/bin/sh',
      '# comment',
      'cat <<EOF',
      '# heredoc text',
      'EOF',
      '# after',
      '',
    ].join('\n');
    assert.equal(languageOf('.husky/pre-commit', source), 'shell');
    assert.deepEqual(texts('hook.sh', source), ['# comment', '# after']);
  });

  it('treats # lines inside a quoted shell string as code', () => {
    const source = [
      "msg='first",
      '# inside a single-quoted string',
      "last'",
      'usage="',
      '# inside a double-quoted string',
      '"',
      "echo hi # don't open a quote here",
      '# real',
      "cat <<'END_TEXT'",
      '# heredoc with a quoted delimiter',
      'END_TEXT',
      '',
    ].join('\n');
    assert.deepEqual(texts('a.sh', source), ['# real']);
  });

  it('skips a shell file whose quoting it cannot follow', () => {
    const scope = project({ 'a.sh': "echo 'never closed\n# x\n" });
    const inv = buildInventory(scope);
    assert.deepEqual(inv.comments, []);
    assert.deepEqual(inv.skipped.unparseable, ['a.sh']);
  });

  it('detects an extensionless shell script by its shebang', () => {
    assert.equal(languageOf('bin/run', '#!/usr/bin/env bash\n'), 'shell');
    assert.equal(languageOf('LICENSE', 'MIT\n'), null);
  });
});

describe('pre-classification', () => {
  it('keeps directives, licences and marks empties', () => {
    const cases = {
      '// eslint-disable-next-line no-console': 'directive',
      '// biome-ignore lint/x: reason': 'directive',
      '/* c8 ignore next */': 'directive',
      '/* node:coverage ignore file -- shell */': 'directive',
      '// @ts-expect-error wrong on purpose': 'directive',
      '//# sourceMappingURL=a.js.map': 'directive',
      '/// <reference types="node" />': 'directive',
      '/* @__PURE__ */': 'directive',
      '/* #__PURE__ */': 'directive',
      '/*#__NO_SIDE_EFFECTS__*/': 'directive',
      '// why this is off\n// eslint-disable-next-line no-console': 'directive',
      '# reason\n# shellcheck disable=SC2086': 'directive',
      '# shellcheck disable=SC2086': 'directive',
      '/*! keep me */': 'license',
      '// Copyright (c) 2026 Someone': 'license',
      '/** @license MIT */': 'license',
      '//': 'empty',
      '/* */': 'empty',
      '/**\n *\n */': 'empty',
      '// explains why': null,
      '/** @param {string} a */': null,
    };
    for (const [text, expected] of Object.entries(cases)) {
      assert.equal(preclassify(text), expected, text);
    }
  });
});

describe('buildInventory', () => {
  it('excludes generated, fixture, vendored, minified, lock and globbed files', () => {
    const scope = project(
      {
        'src/a.js': '// kept\n',
        'src/gen.js': '// AUTO-GENERATED — do not edit\n// x\n',
        'src/attr.js': '// x\n',
        'tests/fixtures/f.js': '// x\n',
        'tests/__snapshots__/s.js': '// x\n',
        'vendor/v.js': '// x\n',
        'dist/app.min.js': '// x\n',
        'pnpm-lock.yaml': '# x\n',
        'docs/skip.js': '// x\n',
        'README.md': '# title\n',
        'src/broken.js': 'const = ;\n',
      },
      { generated: ['src/attr.js'] },
    );
    const inv = buildInventory({ ...scope, exclude: ['docs/**'] });
    assert.deepEqual(
      inv.comments.map((c) => c.file),
      ['src/a.js'],
    );
    assert.equal(inv.files, 1);
    assert.deepEqual(inv.skipped, {
      fixture: ['tests/fixtures/f.js', 'tests/__snapshots__/s.js'],
      vendored: ['vendor/v.js'],
      minified: ['dist/app.min.js'],
      lockfile: ['pnpm-lock.yaml'],
      excluded: ['docs/skip.js'],
      generated: ['src/gen.js', 'src/attr.js'],
      unparseable: ['src/broken.js'],
    });
    assert.deepEqual(inv.unsupported, { '.md': 1 });
  });

  it('limits a --changed run to files changed against the base', () => {
    const scope = project(
      { 'a.js': '// a\n', 'b.js': '// b\n' },
      { changed: ['b.js', 'gone.js'] },
    );
    const inv = buildInventory({ ...scope, changedSince: 'origin/main' });
    assert.deepEqual(
      inv.comments.map((c) => c.file),
      ['b.js'],
    );
  });

  it('skips a tracked path it cannot read as a file', () => {
    const scope = project({ 'a.js': '// a\n' });
    const git = (_cwd, command) =>
      command === 'ls-files'
        ? { status: 0, stdout: 'a.js\0submodule\0gone.js' }
        : { status: 1 };
    const inv = buildInventory({ ...scope, git });
    assert.deepEqual(
      inv.comments.map((c) => c.file),
      ['a.js'],
    );
    assert.deepEqual(inv.skipped.unreadable, ['submodule', 'gone.js']);
  });

  it('keeps test files in scope', () => {
    const scope = project({ 'tests/a.test.js': '// why this case exists\n' });
    assert.equal(buildInventory(scope).comments.length, 1);
  });
});

describe('batching', () => {
  const entry = (file, line, size = 20) => ({
    id: `${file}:${line}`,
    file,
    line,
    text: 'x'.repeat(size),
  });
  const bytes = (batch) =>
    batch.comments.reduce(
      (sum, c) => sum + Buffer.byteLength(JSON.stringify(c)),
      0,
    );

  it('holds every batch under both caps', () => {
    const entries = [
      ...Array.from({ length: 100 }, (_, i) => entry('big.js', i)),
      ...Array.from({ length: 30 }, (_, i) => entry('fat.js', i, 1500)),
    ];
    const batches = packBatches(entries);
    assert.equal(
      batches.flatMap((b) => b.comments).length,
      entries.length,
      'no comment is dropped',
    );
    for (const batch of batches) {
      assert.ok(batch.comments.length <= MAX_BATCH_COMMENTS, batch.batch);
      assert.ok(bytes(batch) <= MAX_BATCH_BYTES, batch.batch);
    }
    assert.deepEqual(batches.map((b) => b.batch).slice(0, 2), [
      'batch-0001',
      'batch-0002',
    ]);
  });

  it('keeps a file whole when it fits an empty batch, ordered by path', () => {
    const entries = [
      ...Array.from({ length: 30 }, (_, i) => entry('b.js', i)),
      ...Array.from({ length: 30 }, (_, i) => entry('a.js', i)),
    ];
    const batches = packBatches(entries);
    assert.deepEqual(
      batches.map((b) => [...new Set(b.comments.map((c) => c.file))]),
      [['a.js'], ['b.js']],
    );
  });

  it('attaches the surrounding code as context', () => {
    const source = 'l1\nl2\nl3\nl4\n// c\nl6\nl7\n';
    const [comment] = extractComments('a.js', source);
    const [batch] = buildBatches([comment], () => source);
    assert.deepEqual(batch.comments[0].context, {
      before: 'l2\nl3\nl4',
      after: 'l6\nl7\n',
    });
    assert.equal(batch.comments[0].fileSha, undefined);
  });

  it('estimates agents and tokens from the batch count', () => {
    const cost = estimateCost(462, 16400);
    assert.equal(cost.skepticBatches, 15);
    assert.equal(cost.agents, 477);
    assert.equal(cost.estimatedTokens, 462 * 138_000);
  });
});
