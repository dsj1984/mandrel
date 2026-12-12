import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { partitionFiles } from '../../../.agents/scripts/lib/outside-review/partition.js';

/** A file whose token count is its text length. */
const file = (path, size, imports = []) => {
  const head = imports.map((spec) => `import x from '${spec}';\n`).join('');
  return { path, text: head + 'x'.repeat(size - head.length) };
};
const tokensOf = (entry) => entry.text.length;
const split = (files, limitTokens) =>
  partitionFiles({ files, limitTokens, tokensOf });
const partitionOf = ({ partitions }, path) =>
  partitions.find((partition) => partition.files.includes(path))?.id;

const TREE = [
  file('package.json', 20),
  file('src/a.js', 60),
  file('src/a.test.js', 40, ['./a.js']),
  file('src/b.js', 60, ['./a.js']),
  file('src/c.js', 60),
  file('src/__tests__/covers-c.js', 40, ['../c.js']),
  file('lib/d.js', 60),
  file('tests/lib/d.test.js', 40, ['../../lib/d.js']),
  file('lib/e.js', 60, ['./d.js']),
  file('docs/guide.md', 30),
];

describe('partitionFiles', () => {
  it('is deterministic for a tree and a limit, whatever order the files arrive in', () => {
    const first = split(TREE, 150);
    assert.deepEqual(split(TREE, 150), first);
    assert.deepEqual(split([...TREE].reverse(), 150), first);
    assert.deepEqual(
      first.partitions.map((partition) => partition.id),
      first.partitions.map((_, index) => `P${index + 1}`),
    );
  });

  it('puts every file in exactly one partition or under not reviewed', () => {
    for (const limit of [0, 50, 100, 150, 1000]) {
      const result = split(TREE, limit);
      const placed = [
        ...result.partitions.flatMap((partition) => partition.files),
        ...result.notReviewed,
      ];
      assert.deepEqual(
        [...placed].sort(),
        TREE.map((entry) => entry.path).sort(),
        `limit ${limit}`,
      );
    }
  });

  it('never fills a partition past the limit and reports its true size', () => {
    const sizes = new Map(TREE.map((entry) => [entry.path, tokensOf(entry)]));
    for (const limit of [100, 150, 250]) {
      for (const partition of split(TREE, limit).partitions) {
        const total = partition.files.reduce((n, p) => n + sizes.get(p), 0);
        assert.equal(partition.tokens, total);
        assert.ok(total <= limit, `${partition.id} holds ${total} > ${limit}`);
        assert.ok(partition.files.length > 0);
      }
    }
  });

  it('keeps each paired test in the partition of the file it tests', () => {
    for (const limit of [100, 150, 250, 1000]) {
      const result = split(TREE, limit);
      for (const [test, source] of [
        ['src/a.test.js', 'src/a.js'],
        ['src/__tests__/covers-c.js', 'src/c.js'],
        ['tests/lib/d.test.js', 'lib/d.js'],
      ]) {
        assert.equal(
          partitionOf(result, test),
          partitionOf(result, source),
          `${test} at limit ${limit}`,
        );
      }
    }
  });

  it('pairs a test with the same-stem file it imports when several share the stem', () => {
    const result = split(
      [
        file('a/index.js', 60),
        file('b/index.js', 60),
        file('b/index.test.js', 30, ['./index.js']),
        file('c/orphan.test.js', 30),
      ],
      100,
    );
    assert.equal(
      partitionOf(result, 'b/index.test.js'),
      partitionOf(result, 'b/index.js'),
    );
    assert.notEqual(
      partitionOf(result, 'b/index.test.js'),
      partitionOf(result, 'a/index.js'),
    );
    assert.ok(partitionOf(result, 'c/orphan.test.js'));
  });

  it('keeps a directory together when it fits, then an import component', () => {
    const whole = split(TREE, 1000);
    assert.equal(whole.partitions.length, 1);

    const byDir = split(TREE, 250);
    assert.deepEqual(
      byDir.partitions.map((partition) => partition.files),
      [
        [
          'docs/guide.md',
          'lib/d.js',
          'lib/e.js',
          'package.json',
          'tests/lib/d.test.js',
        ],
        ['src/a.js', 'src/a.test.js', 'src/b.js'],
        ['src/__tests__/covers-c.js', 'src/c.js'],
      ],
    );
  });

  it('lists a file no partition can hold as not reviewed, and sheds a test before its source', () => {
    const result = split(
      [
        file('src/huge.js', 500),
        file('src/a.js', 60),
        file('src/a.test.js', 50, ['./a.js']),
        file('src/a.spec.js', 30, ['./a.js']),
      ],
      100,
    );
    assert.deepEqual(result.notReviewed, ['src/a.test.js', 'src/huge.js']);
    assert.deepEqual(
      result.partitions.map((partition) => partition.files),
      [['src/a.js', 'src/a.spec.js']],
    );
  });

  it('still sends the tests of a source too large to send', () => {
    const result = split(
      [file('src/big.js', 500), file('src/big.test.js', 40, ['./big.js'])],
      100,
    );
    assert.deepEqual(result.notReviewed, ['src/big.js']);
    assert.deepEqual(result.partitions[0].files, ['src/big.test.js']);
  });

  it('returns no partition for no files', () => {
    assert.deepEqual(split([], 100), { partitions: [], notReviewed: [] });
  });
});
