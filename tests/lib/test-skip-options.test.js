import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { countSkipOptions } from '../../.agents/scripts/lib/test-skip-options.js';

const count = (text, file = 'tests/a.test.js') => countSkipOptions(text, file);

describe('countSkipOptions', () => {
  it('counts a skip, todo or only option on any form of test call', () => {
    for (const call of [
      "test('b', { skip: true }, () => {});",
      "it(\n  'it\\'s (b)',\n  { timeout: 5, skip: 'later' },\n  () => {},\n);",
      'test(`it\'s "b"`, { todo: true });',
      'describe(name, { only: true }, () => {});',
      'test({ skip: true }, () => {});',
      "test('b ' + name(1), { skip: true }, () => {});",
      'test(names.map((n) => n).join(), { skip: true }, () => {});',
      "test.each(rows)('b', { skip: true }, () => {});",
      "test.each`a | b`('b', { 'skip': true }, () => {});",
      "it.concurrent('b', { skip: true }, () => {});",
      "suite('b', (t) => {\n  t.test('c', { skip: true }, () => {});\n});",
      "test('b', () => {}, { skip: true });",
    ]) {
      assert.equal(count(call), 1, call);
    }
  });

  it('counts no object that is not the options of a test call', () => {
    for (const text of [
      "const hit = () => ({ skip: true, reason: 'x' });",
      "run('a', { only: true });",
      "test('b', () => ({ skip: true }));",
      "const c = /x/.test('a') ? { skip: true } : null;",
      "test('b', () => {})\nconst d = { todo: 'later' }",
      "test('b', { skip: false, timeout: 5 }, () => {});",
      'const text = "test(\'b\', { skip: true })";',
    ]) {
      assert.equal(count(text), 0, text);
    }
  });

  it('reads TypeScript and JSX by the file name', () => {
    const call = "test('b', { skip: true }, () => {});";
    assert.equal(count(`const a = <string>b;\n${call}`, 'a.test.ts'), 1);
    assert.equal(count(`const a: X = <p />;\n${call}`, 'a.test.tsx'), 1);
    assert.equal(count(`const a = <p />;\n${call}`, 'a.test.jsx'), 1);
  });

  it('counts any object opening with a skip key when the file does not parse', () => {
    assert.equal(count("test('b', { skip: true }, () => {"), 1);
  });
});
