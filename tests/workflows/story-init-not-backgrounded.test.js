/**
 * No shipped file may start `single-story-init.js` in the background: a
 * sub-agent that exits while waiting on it kills init mid-run and leaves a
 * half-initialized worktree. The fix is a synchronous call with a 10-minute
 * timeout.
 */

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const SHIPPED_ROOTS = ['.agents', 'bin', 'lib'];
const WINDOW_LINES = 20;

/** Invocation syntax only, never prose such as "do not use Monitor". */
const BACKGROUND_TOKENS = [
  /run_in_background\s*:\s*true/,
  /detached\s*:\s*true/,
  /story-init\.js[^\n`]*[ \t]&[ \t]*(?:#|$)/m,
];

/** Its unrelated prose bullets put a token and the script in one window. */
const EXEMPT = new Set(['.agents/workflows/helpers/parallel-tooling.md']);

/** 1-based lines naming the script with a token within ±WINDOW_LINES. */
function backgroundedInitLines(src) {
  const lines = src.split(/\r?\n/);
  return lines.flatMap((line, i) => {
    if (!/story-init\.js/.test(line)) return [];
    const window = lines
      .slice(Math.max(0, i - WINDOW_LINES), i + WINDOW_LINES + 1)
      .join('\n');
    return BACKGROUND_TOKENS.some((token) => token.test(window)) ? [i + 1] : [];
  });
}

function shippedFilesNamingInit() {
  return SHIPPED_ROOTS.flatMap((root) =>
    readdirSync(path.join(REPO_ROOT, root), { recursive: true })
      .filter((rel) => /\.(js|mjs|cjs|md)$/.test(rel))
      .map((rel) => `${root}/${rel.replaceAll(path.sep, '/')}`),
  )
    .map((file) => ({
      file,
      src: readFileSync(path.join(REPO_ROOT, file), 'utf8'),
    }))
    .filter(({ src }) => /story-init\.js/.test(src));
}

describe('single-story-init.js is never started in the background', () => {
  it('no shipped file does', () => {
    const files = shippedFilesNamingInit();
    assert.ok(files.length > 0, 'the scan found no file to judge');
    assert.deepEqual(
      files
        .filter(({ file }) => !EXEMPT.has(file))
        .flatMap(({ file, src }) =>
          backgroundedInitLines(src).map((line) => `${file}:${line}`),
        ),
      [],
      'call single-story-init.js synchronously with timeout: 600000',
    );
  });
});

describe('the scan', () => {
  const init = 'node .agents/scripts/single-story-init.js --story 1';
  const filler = (n) => Array.from({ length: n }, (_, i) => `filler ${i}`);

  for (const [name, lines, expected] of [
    ['run_in_background: true', [init, 'run_in_background: true'], [1]],
    ['a token above the call', ['run_in_background: true', init], [2]],
    ['detached: true', [init, 'spawn(cmd, { detached: true })'], [1]],
    ['a trailing &', [`${init} &`], [1]],
    ['two tokens on one call', [`${init} &`, 'detached: true'], [1]],
    ['each call in the window', [init, 'detached: true', init], [1, 3]],
    [
      'a token at the window edge',
      [init, ...filler(19), 'detached: true'],
      [1],
    ],
  ]) {
    it(`flags ${name}`, () => {
      assert.deepEqual(backgroundedInitLines(lines.join('\n')), expected);
    });
  }

  for (const [name, lines] of [
    ['a synchronous call', [init, 'then wait.']],
    ['a call chained with &&', [`${init} && echo done`]],
    ['a token past the window', [init, ...filler(20), 'detached: true']],
    ['a token with no init call', ['run_in_background: true']],
  ]) {
    it(`does not flag ${name}`, () => {
      assert.deepEqual(backgroundedInitLines(lines.join('\n')), []);
    });
  }
});
