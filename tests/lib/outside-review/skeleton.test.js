import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { buildSkeleton } from '../../../.agents/scripts/lib/outside-review/skeleton.js';

const A_JS = [
  "import { helper } from './lib/helper.js';",
  '',
  'export function add(a, b = 2) {',
  '  const BODY_MARKER = a + b;',
  '  return helper(BODY_MARKER);',
  '}',
  '',
  'export const LIMIT = 10;',
  'export const twice = (x) => x * 2;',
  'export class Queue extends Base {',
  '  push(item) {',
  '    this.items.push(item);',
  '  }',
  '}',
  'export default async function main(argv) {',
  '  return argv.length;',
  '}',
  "export { helper } from './lib/helper.js';",
  "export * from './lib/helper.js';",
  '',
].join('\n');

const FILES = [
  { path: '.github/workflows/ci.yml', text: 'name: ci\n' },
  { path: 'AGENTS.md', text: '# Agents\n' },
  { path: 'db/migrations/001/init.sql', text: 'CREATE TABLE t (id int);\n' },
  { path: 'docs/architecture.md', text: 'x'.repeat(13_000) },
  { path: 'package.json', text: '{"name":"fixture"}\n' },
  { path: 'src/a.js', text: A_JS },
  { path: 'src/bad.js', text: 'export function broken( {\n' },
  {
    path: 'src/deep/er/still/deeper/bad.ts',
    text: 'export const = ;\n',
  },
  { path: 'src/deep/er/still/deeper/one.js', text: 'export const one = 1;\n' },
  { path: 'src/deep/er/still/two.js', text: 'const two = 2;\n' },
  {
    path: 'src/lib/helper.js',
    text: 'export function helper(v) {\n  return v;\n}\n',
  },
  {
    path: 'src/types.ts',
    text: 'export interface Point { x: number }\nexport function norm(p: Point): number {\n  return p.x;\n}\n',
  },
];

describe('buildSkeleton', () => {
  it('is byte-identical across builds of the same tree', () => {
    assert.equal(buildSkeleton(FILES).markdown, buildSkeleton(FILES).markdown);
  });

  it('carries exported signatures with line numbers and no bodies', () => {
    const { markdown } = buildSkeleton(FILES);
    for (const line of [
      '- L3: export function add(a, b = 2)',
      '- L8: export const LIMIT',
      '- L9: export const twice = (x) =>',
      '- L10: export class Queue extends Base',
      '- L11:   push(item)',
      '- L15: export default async function main(argv)',
      "- L18: export { helper } from './lib/helper.js';",
      "- L19: export * from './lib/helper.js';",
      '- L1: export interface Point',
      '- L2: export function norm(p: Point): number',
    ]) {
      assert.ok(markdown.includes(`${line}\n`), `missing: ${line}`);
    }
    for (const body of ['BODY_MARKER', 'this.items', 'argv.length', 'x * 2']) {
      assert.ok(!markdown.includes(body), `body leaked: ${body}`);
    }
  });

  it('lists a file that fails to parse with a note, even past the depth limit', () => {
    const { markdown } = buildSkeleton(FILES);
    assert.ok(markdown.includes('- src/bad.js (parse failed)\n'));
    assert.ok(
      markdown.includes('- src/deep/er/still/deeper/bad.ts (parse failed)\n'),
    );
  });

  it('folds files past the depth limit into their ancestor', () => {
    const { markdown } = buildSkeleton(FILES);
    assert.ok(markdown.includes('- src/deep/er/still/… (2 files)\n'));
    assert.ok(!markdown.includes('- src/deep/er/still/two.js'));
    assert.ok(markdown.includes('- src/lib/helper.js\n'));
  });

  it('renders the relative-import graph', () => {
    const { markdown } = buildSkeleton(FILES);
    assert.ok(markdown.includes('- src/a.js -> src/lib/helper.js\n'));
  });

  it('carries the named files verbatim, capped, and reports the uncut ones', () => {
    const { markdown, whole } = buildSkeleton(FILES);
    assert.ok(markdown.includes('### AGENTS.md\n\n~~~\n# Agents\n'));
    assert.ok(markdown.includes('CREATE TABLE t'));
    assert.ok(markdown.includes('name: ci'));
    assert.ok(markdown.includes('… truncated, 1000 characters omitted'));
    assert.deepEqual(whole, [
      '.github/workflows/ci.yml',
      'AGENTS.md',
      'db/migrations/001/init.sql',
      'package.json',
    ]);
  });

  it('returns the file-derived text as scan segments with source lines', () => {
    const { segments } = buildSkeleton(FILES);
    assert.deepEqual(
      segments.find((s) => s.text.startsWith('export function add')),
      { path: 'src/a.js', line: 3, text: 'export function add(a, b = 2)' },
    );
    const doc = segments.find((s) => s.path === 'docs/architecture.md');
    assert.equal(doc.line, 1);
    assert.equal(doc.text.length, 12_000);
  });

  it('renders empty sections for an empty tree', () => {
    const { markdown, segments } = buildSkeleton([]);
    assert.match(markdown, /## File tree\n\n_None\._/);
    assert.deepEqual(segments, []);
  });
});
