// The handoff's baseline commit bodies stay within commitlint's 100 chars.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import { gitSpawn } from '../../../../.agents/scripts/lib/git-utils.js';
import {
  boundBody,
  describeCommitRefusal,
} from '../../../../.agents/scripts/lib/orchestration/story-close/commit-body.js';
import {
  installStrictCommitMsgHook,
  makeGitRepo,
  seedGitIdentity,
} from '../../../fixtures/git-fixture.js';

const CONSUMER_PATH =
  'apps/staff/src/pages/api/v1/finance/training-refund-reviews/[registrationId]/refund.ts';

function strictRepo() {
  const dir = makeGitRepo({ prefix: 'commit-body-' });
  seedGitIdentity(dir);
  installStrictCommitMsgHook(dir);
  return dir;
}

const commit = (dir, body) =>
  gitSpawn(dir, 'commit', '--allow-empty', '-m', 'chore: s', '-m', body);

function committedBody(dir, body) {
  const { status, stderr } = commit(dir, boundBody(body));
  assert.equal(status, 0, stderr);
  const lines = gitSpawn(dir, 'log', '-1', '--format=%b').stdout.split('\n');
  for (const line of lines) {
    assert.ok(line.length <= 100, `${line.length}: ${line}`);
  }
  return lines;
}

describe('boundBody (AC-1, AC-3, AC-5)', () => {
  test('a short row is committed on one line, unchanged', () => {
    const dir = strictRepo();
    assert.deepEqual(committedBody(dir, 'Intro.\n\n- src/a.js: 20% -> none'), [
      'Intro.',
      '',
      '- src/a.js: 20% -> none',
    ]);
  });

  test('the consumer row re-flows: path line, then an indented delta', () => {
    const row = `- ${CONSUMER_PATH}: 11.25% -> 10.11%`;
    assert.equal(row.length, 106, 'the hook refused this before the fix');
    assert.deepEqual(committedBody(strictRepo(), row), [
      `- ${CONSUMER_PATH}`,
      '  11.25% -> 10.11%',
    ]);
  });

  test('a path over 98 chars is cut from the left at a segment boundary', () => {
    const deep = `packages/${'deeply-nested-module/'.repeat(5)}index.js`;
    assert.ok(deep.length > 100);
    const [pathLine, delta] = committedBody(
      strictRepo(),
      `- ${deep}: 70.00 -> 78.00`,
    );
    assert.match(pathLine, /^- …\/deeply-nested-module\/.*\/index\.js$/);
    assert.ok(deep.endsWith(pathLine.slice('- …/'.length)));
    assert.equal(delta, '  70.00 -> 78.00');
  });

  test('a single over-long segment, a long detail and long prose still fit', () => {
    const lines = committedBody(
      strictRepo(),
      [
        `- ${'x'.repeat(150)}: removed`,
        `- src/a.js: symbol${'Name'.repeat(40)}`,
        'p'.repeat(140),
      ].join('\n'),
    );
    assert.ok(lines[0].startsWith('- …/x'));
    assert.equal(lines[1], '  removed');
    assert.equal(lines[2], '- src/a.js');
    assert.ok(lines[3].startsWith('  symbolName') && lines[3].endsWith('…'));
    assert.ok(lines[4].endsWith('…'));
  });

  test('every row is kept, in order', () => {
    const rows = [
      `- ${CONSUMER_PATH}: 11.25% -> 10.11%`,
      '- src/b.js: 3% -> 4%',
      `- ${CONSUMER_PATH}x: 5% -> none`,
    ];
    const lines = committedBody(strictRepo(), rows.join('\n'));
    assert.deepEqual(
      lines.filter((l) => l.startsWith('- ')),
      [`- ${CONSUMER_PATH}`, '- src/b.js: 3% -> 4%', `- ${CONSUMER_PATH}x`],
    );
  });
});

describe('describeCommitRefusal (AC-4)', () => {
  const refusalOf = (script, body = 'b') => {
    const dir = strictRepo();
    fs.writeFileSync(path.join(dir, '.githooks', 'commit-msg'), script, {
      mode: 0o755,
    });
    const { status, stdout, stderr } = commit(dir, body);
    assert.notEqual(status, 0);
    return describeCommitRefusal(`${stdout}\n${stderr}`);
  };
  const FAILED = 'husky - commit-msg script failed (code 1)';

  test('names the commitlint rule the hook printed', () => {
    assert.equal(
      refusalOf(
        `#!/bin/sh\necho "✖   body's lines must not be longer than 100 characters [body-max-line-length]" >&2\necho '${FAILED}' >&2\nexit 1\n`,
      ),
      'commit-msg hook refused it [body-max-line-length]',
    );
  });

  test('a bracketed path segment in the body is not read as a rule', () => {
    assert.equal(
      refusalOf(
        `#!/bin/sh\necho '${FAILED}' >&2\nexit 1\n`,
        '- pages/[slug]/index.ts: 1% -> 2%',
      ),
      FAILED,
    );
  });

  test('without a rule, names the last line the hook printed', () => {
    assert.equal(
      refusalOf(`#!/bin/sh\necho first >&2\necho '${FAILED}' >&2\nexit 1\n`),
      FAILED,
    );
    assert.equal(describeCommitRefusal(undefined), 'unknown');
  });
});
