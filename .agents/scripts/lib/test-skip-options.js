/**
 * test-skip-options.js — counts the test calls whose options object skips
 * them (`test('a', { skip: true }, fn)`), read from the syntax tree so a stub
 * value such as `{ skip: true }` is never mistaken for one.
 */

import { parse } from '@babel/parser';

const TEST_NAMES = new Set([
  'it',
  'test',
  'describe',
  'context',
  'suite',
  'specify',
]);
const SKIP_KEYS = new Set(['skip', 'todo', 'only']);

/** Used when the file does not parse: any object opening with a skip key. */
const UNPARSED = /\{\s*(?:skip|todo|only)\s*:\s*(?:true|['"`])/g;

const nameOf = (node) => node?.name ?? node?.value;

/** `test`, `t.test`, `test.concurrent` and `test.each(rows)` all name a test. */
function namesTest(callee) {
  switch (callee?.type) {
    case 'Identifier':
      return TEST_NAMES.has(callee.name);
    case 'MemberExpression':
      return (
        TEST_NAMES.has(nameOf(callee.property)) || namesTest(callee.object)
      );
    case 'CallExpression':
      return namesTest(callee.callee);
    case 'TaggedTemplateExpression':
      return namesTest(callee.tag);
    default:
      return false;
  }
}

const skips = (value) =>
  value?.type === 'BooleanLiteral'
    ? value.value
    : value?.type === 'StringLiteral' || value?.type === 'TemplateLiteral';

const isSkipOptions = (node) =>
  node?.type === 'ObjectExpression' &&
  node.properties.some((p) => SKIP_KEYS.has(nameOf(p.key)) && skips(p.value));

const isSkippedCall = (node) =>
  node.type === 'CallExpression' &&
  namesTest(node.callee) &&
  node.arguments.some(isSkipOptions);

function countIn(node) {
  if (Array.isArray(node)) return node.reduce((n, c) => n + countIn(c), 0);
  if (typeof node?.type !== 'string') return 0;
  const own = isSkippedCall(node) ? 1 : 0;
  return own + countIn(Object.values(node));
}

const pluginsFor = (file) =>
  /\.[cm]?ts$/.test(file)
    ? ['typescript', 'decorators-legacy']
    : /\.tsx$/.test(file)
      ? ['typescript', 'jsx', 'decorators-legacy']
      : ['jsx'];

/**
 * @param {string} text
 * @param {string} file its path, which picks the syntax.
 * @returns {number}
 */
export function countSkipOptions(text, file) {
  if (!/\b(?:skip|todo|only)\b/.test(text)) return 0;
  try {
    const ast = parse(text, {
      sourceType: 'unambiguous',
      allowReturnOutsideFunction: true,
      plugins: pluginsFor(file),
    });
    return countIn(ast.program.body);
  } catch {
    return (text.match(UNPARSED) ?? []).length;
  }
}
