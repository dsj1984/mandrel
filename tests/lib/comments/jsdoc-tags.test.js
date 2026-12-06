import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { resolveJsdoc } from '../../../.agents/scripts/lib/comments/jsdoc-tags.js';

const block = (...lines) =>
  ['/**', ...lines.map((l) => (l ? ` * ${l}` : ' *')), ' */'].join('\n');

/** A tag is let go on delete exactly when its type is trivial. */
const isTrivialType = (type) =>
  resolveJsdoc(block('Prose.', `@param {${type}} value`), 'delete') ===
  undefined;

describe('trivial types', () => {
  it('treats primitives, void and built-ins as trivial', () => {
    for (const type of [
      'string',
      'void',
      'any',
      '*',
      'number[]',
      'Promise<void>',
      'string|null',
      '?boolean',
      '...string',
      'string=',
      '(string|number)',
    ]) {
      assert.equal(isTrivialType(type), true, type);
    }
  });

  it('treats shapes, generics, typedef references and functions as informative', () => {
    for (const type of [
      '{ id: number }',
      'Map<string, number>',
      'UserRecord',
      "'a' | 'b'",
      'string|UserRecord',
      'Promise<UserRecord>',
      '(err: Error) => void',
      "import('./x.js').Thing",
    ]) {
      assert.equal(isTrivialType(type), false, type);
    }
  });
});

describe('resolveJsdoc', () => {
  it('ignores non-JSDoc comments and blocks with nothing to preserve', () => {
    assert.equal(resolveJsdoc('// plain', 'delete'), undefined);
    assert.equal(resolveJsdoc('/* block */', 'delete'), undefined);
    assert.equal(
      resolveJsdoc(
        block('Adds.', '@param {string} name', '@returns {void}'),
        'delete',
      ),
      undefined,
    );
  });

  it('on delete keeps only the tags whose type carries information', () => {
    const original = block(
      'Restates the function name.',
      '',
      '@param {string} name',
      '@param {{ id: number, tags: string[] }} opts',
      '@param {UserRecord} user the user',
      '@template T',
      '@returns {Promise<Map<string, T>>}',
      '@throws {Error} when missing',
    );
    assert.equal(
      resolveJsdoc(original, 'delete'),
      block(
        '@param {{ id: number, tags: string[] }} opts',
        '@param {UserRecord} user the user',
        '@template T',
        '@returns {Promise<Map<string, T>>}',
      ),
    );
  });

  it('always keeps typedef, property and every @type', () => {
    const typedef = block(
      '@typedef {object} Row',
      '@property {string} id',
      '@property {number} n',
    );
    assert.equal(resolveJsdoc(typedef, 'delete'), typedef);
    assert.equal(
      resolveJsdoc(block('Obvious.', '@type {string}'), 'delete'),
      block('@type {string}'),
    );
  });

  it('keeps a multi-line object-shape tag whole', () => {
    const original = block(
      'Noise.',
      '@param {{',
      '  a: number,',
      '  b: string,',
      '}} shape',
    );
    assert.equal(
      resolveJsdoc(original, 'delete'),
      block('@param {{', '  a: number,', '  b: string,', '}} shape'),
    );
  });

  it('keeps an inline @type cast, and lets a trivial inline tag go', () => {
    const cast = '/** @type {HTMLElement} */';
    assert.equal(resolveJsdoc(cast, 'delete'), cast);
    assert.equal(resolveJsdoc('/** @returns {void} */', 'delete'), undefined);
  });

  it('reads a type that contains @, such as a scoped-package import', () => {
    const scoped = "@param {import('@scope/pkg').Thing} thing";
    assert.equal(
      resolveJsdoc(block('Noise.', scoped, '@returns {void}'), 'delete'),
      block(scoped),
    );
    const inline = "/** @param {import('@scope/pkg').Thing} thing */";
    assert.equal(resolveJsdoc(inline, 'delete'), inline);
    const multi = block(
      'Noise.',
      '@param {{',
      "  a: import('@scope/pkg').Thing,",
      '}} shape',
    );
    assert.equal(
      resolveJsdoc(multi, 'delete'),
      block('@param {{', "  a: import('@scope/pkg').Thing,", '}} shape'),
    );
  });

  it('finds tags whatever braces the prose around them holds', () => {
    assert.equal(
      resolveJsdoc(
        block('Closes the "{" opened earlier.', '@typedef {object} Foo'),
        'delete',
      ),
      block('@typedef {object} Foo'),
    );
    assert.equal(
      resolveJsdoc(
        block(
          'Finds the matching } for the { at open.',
          '@returns {[number, number] | null}',
        ),
        'delete',
      ),
      block('@returns {[number, number] | null}'),
    );
    assert.equal(
      resolveJsdoc(
        block(
          'Opens a { in prose.',
          '@typedef {object} Row',
          '@property {Shape} s',
        ),
        'delete',
      ),
      block('@typedef {object} Row', '@property {Shape} s'),
    );
    assert.equal(
      resolveJsdoc(
        block('Noise.', '@param {string} a see the { note', '@param {Shape} b'),
        'delete',
      ),
      block('@param {Shape} b'),
    );
    assert.equal(resolveJsdoc(block('A { with no tags.'), 'delete'), undefined);
  });

  it('keeps a block whole when a tag cannot be read with certainty', () => {
    for (const original of [
      block('Noise.', '@param {Shape a', '@returns {void}'),
      block('Noise.', '@returns the { thing'),
    ]) {
      assert.equal(resolveJsdoc(original, 'delete'), original, original);
    }
  });

  it('keeps a block whole when its layout cannot be split safely', () => {
    for (const original of [
      '/** Noise.\n * @typedef {object} Row */',
      '/** Noise. @param {Shape} a */',
      '/** @param {string} a @returns {Shape} */',
      '/**\n * Prose mentioning an inline @type {Config} tag.\n */',
    ]) {
      assert.equal(resolveJsdoc(original, 'delete'), original, original);
      assert.equal(
        resolveJsdoc(original, 'trim', '/** Noise. */'),
        original,
        original,
      );
    }
  });

  it('on trim restores forced tags the trimmed text dropped', () => {
    const original = block(
      'History nobody needs. The live reason.',
      '',
      '@param {string} name',
      '@param {UserRecord} user',
      '@returns {void}',
    );
    const trimmed = block('The live reason.', '', '@param {string} name');
    assert.equal(
      resolveJsdoc(original, 'trim', trimmed),
      block(
        'The live reason.',
        '',
        '@param {string} name',
        '@param {UserRecord} user',
      ),
    );
  });

  it('on trim puts the informative type back on a tag stripped of it', () => {
    const original = block('Why.', '@param {UserRecord} user the owner');
    const trimmed = block('Why.', '@param user the owner');
    assert.equal(resolveJsdoc(original, 'trim', trimmed), original);
  });

  it('never duplicates a forced tag a short trimmed block already carries', () => {
    const original = block('Old story. Live reason.', '@type {Config}');
    for (const trimmed of [
      '/** @type {Config} */',
      '/** Live reason.\n * @type {Config} */',
    ]) {
      assert.equal(resolveJsdoc(original, 'trim', trimmed), original, trimmed);
    }
  });

  it('on trim never lets the trimmed text narrow or reshape a forced tag', () => {
    const original = block(
      'Old story. Live reason.',
      '',
      '@param {Shape | Other} a the input',
      '@param {string} b',
      '@returns {Map<string, Shape>} by id',
    );
    const trimmed = block(
      'Live reason.',
      '',
      '@param {Shape} a',
      '@returns {Map} by id',
      '@param {Other} c',
    );
    assert.equal(
      resolveJsdoc(original, 'trim', trimmed),
      block(
        'Live reason.',
        '',
        '@param {Shape | Other} a the input',
        '@returns {Map<string, Shape>} by id',
      ),
    );
  });

  it('on trim to a single line rebuilds the block around the forced tags', () => {
    const original = block('Old story. Live reason.', '@type {Config}');
    assert.equal(
      resolveJsdoc(original, 'trim', '/** Live reason. */'),
      block('Live reason.', '', '@type {Config}'),
    );
  });
});
