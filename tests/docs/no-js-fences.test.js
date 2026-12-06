import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

const TARGETS = ['.agents/workflows/helpers/deliver-story.md'];

const JS_FENCE_RE = /^\s*```(js|javascript)\b/;

/**
 * Fence openers tagged js/javascript, as `{ line, text }` with `line` the
 * 1-based line on disk. HTML comments are blanked, newlines kept.
 */
function findJsFences(markdown) {
  return markdown
    .replace(/<!--[\s\S]*?-->/g, (comment) => comment.replace(/[^\n]/g, ' '))
    .split('\n')
    .flatMap((text, i) =>
      JS_FENCE_RE.test(text) ? [{ line: i + 1, text: text.trim() }] : [],
    );
}

test('findJsFences: flags indented and unindented js / javascript openers', () => {
  const md = [
    '# Title',
    '```js',
    '```',
    '   ```javascript',
    '   ```',
    '```json',
    '```',
    '```jsx',
    '```',
    '```bash',
    '```',
  ].join('\n');
  assert.deepStrictEqual(findJsFences(md), [
    { line: 2, text: '```js' },
    { line: 4, text: '```javascript' },
  ]);
});

test('findJsFences: ignores a fence inside an HTML comment', () => {
  const md = ['<!--', '```js', 'x()', '```', '-->', 'prose'].join('\n');
  assert.deepStrictEqual(findJsFences(md), []);
});

test('findJsFences: reports the on-disk line after a multi-line HTML comment', () => {
  const md = ['<!-- one', 'two', 'three -->', '', '```js', '```'].join('\r\n');
  assert.deepStrictEqual(findJsFences(md), [{ line: 5, text: '```js' }]);
});

for (const relPath of TARGETS) {
  test(`no JS code fences in ${relPath}`, () => {
    const body = readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
    const offenders = findJsFences(body).map(
      (o) => `${relPath}:${o.line} starts a JS fence (\`${o.text}\`)`,
    );
    assert.deepStrictEqual(
      offenders,
      [],
      'These MDs must reference CLIs only.',
    );
  });
}
