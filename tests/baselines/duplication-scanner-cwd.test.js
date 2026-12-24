/**
 * The duplication scanner: real jscpd over two divergent trees pins that a
 * scan reads the `cwd` tree only, and a stand-in binary pins what is asked of
 * jscpd and how its report becomes rows.
 */

import assert from 'node:assert/strict';
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  buildDuplicationRows,
  readLineCount,
  scanDuplication,
} from '../../.agents/scripts/lib/baselines/duplication-scanner.js';
import { jscpdFormatsFor } from '../../.agents/scripts/lib/source-extensions.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';

function clonedSource(count, salt = '') {
  return Array.from(
    { length: count },
    (_, i) =>
      `export function compute${salt}${i}(alpha, beta) {\n` +
      `  const total = alpha * beta + ${i};\n` +
      '  if (total > 100) { return total - alpha; }\n' +
      `  return total + beta * ${i};\n` +
      '}\n',
  ).join('\n');
}

function writeTree(root, files) {
  for (const [rel, text] of Object.entries(files)) {
    const abs = path.join(root, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, text);
  }
}

const toPosix = (p) => p.split(path.sep).join('/');

describe('scanDuplication — cwd differs from process.cwd() (Story #5636)', () => {
  const originalCwd = process.cwd();
  let scanTree;
  let procTree;

  beforeEach(() => {
    scanTree = realpathSync(makeTempDir('mandrel-dup-scan-'));
    procTree = realpathSync(makeTempDir('mandrel-dup-proc-'));
    writeTree(scanTree, {
      'src/a.js': clonedSource(6),
      'src/b.js': `${clonedSource(6)}\nexport const tail = 1;\n`,
      'src/__tests__/t.js': clonedSource(6),
    });
    writeTree(procTree, {
      'src/a.js': `${clonedSource(3, 'P')}\n${'// pad\n'.repeat(40)}`,
      'src/b.js': 'export const lonely = 1;\n',
      'src/x.js': clonedSource(6, 'X'),
      'src/y.js': clonedSource(6, 'X'),
      'src/__tests__/t.js': clonedSource(6),
    });
    process.chdir(procTree);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    rmSync(scanTree, { recursive: true, force: true });
    rmSync(procTree, { recursive: true, force: true });
  });

  function scan(ignoreGlobs) {
    return scanDuplication({
      targetDirs: ['src'],
      cwd: scanTree,
      ignoreGlobs,
    });
  }

  it('AC-1: clones and line counts come from the cwd tree only', () => {
    const rows = scan(['src/**/__tests__/**']);
    const byPath = Object.fromEntries(rows.map((r) => [r.path, r]));
    assert.deepEqual(Object.keys(byPath), ['src/a.js', 'src/b.js']);
    assert.equal(
      byPath['src/a.js'].totalLines,
      readLineCount(path.join(scanTree, 'src/a.js')),
    );
    assert.equal(
      byPath['src/b.js'].totalLines,
      readLineCount(path.join(scanTree, 'src/b.js')),
    );
    assert.ok(byPath['src/a.js'].duplicatedLines > 0);
  });

  it('AC-2: a repo-relative ignore glob still excludes its files', () => {
    const paths = (globs) => scan(globs).map((r) => r.path);
    assert.ok(paths([]).includes('src/__tests__/t.js'));
    for (const glob of [
      'src/**/__tests__/**',
      'src/{__tests__,gen}/**',
      '**/__tests__/**',
      `${toPosix(scanTree)}/src/__tests__/**`,
    ]) {
      assert.deepEqual(paths([glob]), ['src/a.js', 'src/b.js'], glob);
    }
  });

  it('an absolute glob still matches when cwd goes through a symlink', () => {
    const link = path.join(makeTempDir('mandrel-dup-link-'), 'tree');
    symlinkSync(scanTree, link, 'junction');
    for (const [cwd, named] of [
      [link, link],
      [link, scanTree],
      [scanTree, scanTree],
    ]) {
      const rows = scanDuplication({
        targetDirs: ['src'],
        cwd,
        ignoreGlobs: [`${toPosix(named)}/src/__tests__/**`],
      });
      assert.deepEqual(
        rows.map((r) => r.path),
        ['src/a.js', 'src/b.js'],
        `${named} in ${cwd}`,
      );
    }
  });

  it('an absolute glob matches through any other name of the folder', () => {
    // The third spelling a Windows runner has: neither cwd nor its real path.
    const links = makeTempDir('mandrel-dup-names-');
    const [cwd, named] = ['one', 'two'].map((name) => path.join(links, name));
    symlinkSync(scanTree, cwd, 'junction');
    symlinkSync(scanTree, named, 'junction');
    for (const glob of [
      'src/__tests__/**',
      'src/**/t.js',
      'src/__tests__/t.js',
    ]) {
      const rows = scanDuplication({
        targetDirs: ['src'],
        cwd,
        ignoreGlobs: [`${toPosix(named)}/${glob}`],
      });
      assert.deepEqual(
        rows.map((r) => r.path),
        ['src/a.js', 'src/b.js'],
        glob,
      );
    }
  });

  it('scans nothing without a folder, rather than the working directory', () => {
    assert.deepEqual(scanDuplication({ targetDirs: [], cwd: scanTree }), []);
  });

  it('refuses every unknown extra format by name (Story #5849)', () => {
    assert.throws(
      () =>
        scanDuplication({
          targetDirs: ['src'],
          cwd: scanTree,
          additionalFormats: ['python', 'klingon', 'vulcan'],
        }),
      /unknown jscpd format\(s\) in duplication\.additionalFormats: klingon, vulcan$/,
    );
  });
});

const REPO_ROOT = realpathSync(path.resolve(import.meta.dirname, '..', '..'));

const side = (name, start, end) => ({
  name,
  startLoc: { line: start },
  endLoc: { line: end },
});

describe('scanDuplication — what jscpd 5 is asked, and its report', () => {
  /** Scan with a `runJscpd` that reports `duplicates`; its calls come back. */
  function scanWith({ duplicates, result, ...params }) {
    const calls = [];
    const runJscpd = (args, options) => {
      if (args[0] === '--list') return { stdout: 'python\ngo\njavascript\n' };
      const flagValue = (flag) => args[args.indexOf(flag) + 1];
      calls.push({
        args,
        options,
        formats: flagValue('--format').split(','),
        ignore: JSON.parse(readFileSync(flagValue('--config'), 'utf8')).ignore,
        outDir: flagValue('--output'),
      });
      writeFileSync(
        path.join(flagValue('--output'), 'jscpd-report.json'),
        JSON.stringify({ duplicates }),
      );
      return result ?? { status: 0 };
    };
    const rows = scanDuplication({
      targetDirs: ['src'],
      cwd: REPO_ROOT,
      requireFn: () => ({ runJscpd }),
      ...params,
    });
    return { rows, ...calls[0] };
  }

  it('runs in cwd with relative folders and its own config', () => {
    const { rows, args, options, ignore } = scanWith({
      ignoreGlobs: ['src/**/__tests__/**', '**/{a,b}/**'],
      duplicates: undefined,
    });
    assert.deepEqual(rows, []);
    assert.equal(options.cwd, REPO_ROOT);
    assert.deepEqual(args.slice(2, 4), ['--min-tokens', '50']);
    assert.equal(args.at(-1), 'src');
    assert.deepEqual(ignore, ['src/**/__tests__/**', '**/{a,b}/**']);
  });

  it('makes an absolute Windows glob relative, whatever its case, and leaves others', () => {
    const { ignore } = scanWith({
      cwd: 'C:\\Users\\RUNNER~1\\Temp\\repo',
      canon: (p) => p.replace(/RUNNER~1/i, 'runneradmin'),
      duplicates: [],
      ignoreGlobs: [
        'C:/Users/RUNNER~1/Temp/repo/src/**/__tests__/**',
        'c:/users/RUNNERADMIN/temp/repo/src/gen/**',
        '//?/C:/Users/runneradmin/Temp/repo/dist/**',
        'C:/Users/runneradmin/Temp/other/**',
        'D:/repo/**',
        '**/x/**',
        'src/y.js',
      ],
    });
    assert.deepEqual(ignore, [
      'src/**/__tests__/**',
      'src/gen/**',
      'dist/**',
      'C:/Users/runneradmin/Temp/other/**',
      'D:/repo/**',
      '**/x/**',
      'src/y.js',
    ]);
  });

  it('extends, never narrows, the scorable formats (Stories #5738, #5849)', () => {
    const formatsFor = (additionalFormats) =>
      scanWith({ duplicates: [], additionalFormats }).formats;
    assert.deepEqual(formatsFor(['python', 'javascript', 'go']), [
      ...jscpdFormatsFor(),
      'python',
      'go',
    ]);
    assert.deepEqual(formatsFor(undefined), jscpdFormatsFor());
  });

  it('names a Windows extended-length report path from cwd, on any host', () => {
    const { rows } = scanWith({
      cwd: 'C:\\Users\\ci\\Temp\\repo',
      // The folder exists on no host, so its name is taken as it is.
      canon: (p) => p,
      countLines: () => 100,
      duplicates: [
        {
          firstFile: side('//?/C:/Users/ci/Temp/repo/src/a.ts', 1, 9),
          secondFile: side('\\\\?\\C:\\Users\\ci\\Temp\\repo\\src\\b.ts', 2, 8),
        },
      ],
    });
    assert.deepEqual(
      rows.map((r) => [r.path, r.duplicatedLines]),
      [
        ['src/a.ts', 9],
        ['src/b.ts', 7],
      ],
    );
  });

  it('names report paths across an 8.3 short-name cwd', () => {
    const { rows, options } = scanWith({
      cwd: 'C:\\Users\\RUNNER~1\\Temp\\repo',
      canon: (p) => p.replace(/RUNNER~1/i, 'runneradmin'),
      countLines: () => 100,
      duplicates: [
        {
          firstFile: side('//?/C:/Users/runneradmin/Temp/repo/src/a.js', 1, 9),
          secondFile: side('//?/c:/USERS/RUNNERADMIN/Temp/repo/src/b.js', 2, 8),
        },
      ],
    });
    assert.deepEqual(
      rows.map((r) => r.path),
      ['src/a.js', 'src/b.js'],
    );
    assert.equal(options.cwd, 'C:\\Users\\runneradmin\\Temp\\repo');
  });

  it('surfaces a non-zero exit with its stderr, and a spawn error as it is', () => {
    assert.throws(
      () =>
        scanWith({
          duplicates: [],
          result: { status: 2, stderr: 'bad flag\n' },
        }),
      /jscpd exited with 2: bad flag$/,
    );
    const spawnError = new Error('spawn ENOENT');
    assert.throws(
      () => scanWith({ duplicates: [], result: { error: spawnError } }),
      (err) => err === spawnError,
    );
  });
});

describe('buildDuplicationRows() (pure)', () => {
  const clone = (fileA, startA, endA, fileB, startB, endB) => [
    { path: fileA, start: startA, end: endA },
    { path: fileB, start: startB, end: endB },
  ];

  it('unions overlapping clones and credits both sides', () => {
    const rows = buildDuplicationRows(
      [
        clone('src/a.js', 1, 5, 'src/b.js', 10, 14),
        // Overlaps lines 4-8 of src/a.js: lines 4 and 5 count once.
        clone('src/a.js', 4, 8, 'src/c.js', 1, 5),
      ],
      () => 100,
    );
    assert.deepEqual(rows, [
      {
        path: 'src/a.js',
        duplicatedLines: 8,
        totalLines: 100,
        percentage: 8,
        partners: ['src/b.js', 'src/c.js'],
      },
      {
        path: 'src/b.js',
        duplicatedLines: 5,
        totalLines: 100,
        percentage: 5,
        partners: ['src/a.js'],
      },
      {
        path: 'src/c.js',
        duplicatedLines: 5,
        totalLines: 100,
        percentage: 5,
        partners: ['src/a.js'],
      },
    ]);
  });

  it('names no partner for a clone inside one file', () => {
    const rows = buildDuplicationRows(
      [clone('src/d.js', 1, 10, 'src/d.js', 21, 30)],
      () => 50,
    );
    assert.deepEqual(rows[0].partners, []);
    assert.equal(rows[0].duplicatedLines, 20);
    assert.equal(rows[0].percentage, 40);
  });

  it('counts a side ending on the last line, and none of one ending past it', () => {
    const rowsOf = (end) =>
      buildDuplicationRows(
        [clone('src/a.js', 41, end, 'src/b.js', 1, 10)],
        () => 50,
      ).map((r) => r.duplicatedLines);
    assert.deepEqual(rowsOf(50), [10, 10]);
    assert.deepEqual(rowsOf(51), [0, 10]);
  });

  it('gives an empty file a ratio of 0', () => {
    const rows = buildDuplicationRows(
      [clone('src/a.js', 1, 3, 'src/b.js', 1, 3)],
      () => 0,
    );
    assert.equal(rows[0].percentage, 0);
  });
});

describe('readLineCount()', () => {
  it('counts lines whatever ends them, with or without a last newline', () => {
    const root = makeTempDir('mandrel-lines-');
    const count = (text) => {
      const file = path.join(root, 'f.js');
      writeFileSync(file, text);
      return readLineCount(file);
    };
    assert.deepEqual(
      ['', 'a', 'a\n', 'a\r\nb\r\n', 'a\rb', '\n\n'].map(count),
      [0, 1, 1, 2, 2, 2],
    );
  });
});
