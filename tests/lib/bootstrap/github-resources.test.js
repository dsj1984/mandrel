/** github-resources: repo probe, board link, board adoption and creation. */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createGithubProject,
  ensureProjectLinked,
  repoExists,
} from '../../../.agents/scripts/lib/bootstrap/github-resources.js';
import { GhNotFoundError } from '../../../.agents/scripts/lib/gh-exec.js';
import { Logger } from '../../../.agents/scripts/lib/Logger.js';

const quiet = (t) => {
  t.mock.method(Logger, 'info', () => {});
  t.mock.method(Logger, 'warn', () => {});
};

/** An exec that answers `project list` with `listed` and `project create` with `created`. */
function projectExec({ listed, created, listThrows = false }) {
  const calls = [];
  const execImpl = async ({ args }) => {
    calls.push(args.slice(0, 2).join(' '));
    if (args[1] === 'list') {
      if (listThrows) throw new Error('list failed');
      return { stdout: listed };
    }
    return { stdout: created };
  };
  return { execImpl, calls };
}

const boardState = (title = 'Board') => ({
  answers: { owner: 'acme', projectNumber: title },
});

describe('repoExists', () => {
  it('is false only on a not-found error', async () => {
    const notFound = async () => {
      throw new GhNotFoundError('missing');
    };
    const transient = async () => {
      throw new Error('timeout');
    };
    assert.equal(await repoExists('a', 'b', notFound), false);
    assert.equal(await repoExists('a', 'b', transient), true);
    assert.equal(await repoExists('a', 'b', async () => ({})), true);
  });
});

describe('ensureProjectLinked', () => {
  it('skips a non-numeric board and warns on a failed link', async (t) => {
    quiet(t);
    const calls = [];
    const failing = async ({ args }) => {
      calls.push(args);
      throw new Error('denied');
    };
    await ensureProjectLinked(
      { answers: { owner: 'acme', repo: 'w', projectNumber: 'Board' } },
      failing,
    );
    assert.equal(calls.length, 0);
    await ensureProjectLinked(
      { answers: { owner: 'acme', repo: 'w', projectNumber: 4 } },
      failing,
    );
    assert.equal(calls.length, 1);
    assert.match(Logger.warn.mock.calls[0].arguments[0], /Could not link/);
  });
});

describe('createGithubProject', () => {
  it('adopts a same-titled board from either list shape', async (t) => {
    quiet(t);
    for (const listed of [
      JSON.stringify([null, { number: 'x' }, { number: 3, title: ' board ' }]),
      JSON.stringify({ projects: [{ number: 5, title: 'Board' }] }),
    ]) {
      const state = boardState();
      const { execImpl, calls } = projectExec({ listed });
      const number = await createGithubProject(state, execImpl);
      assert.equal(state.answers.projectNumber, String(number));
      assert.deepEqual(calls, ['project list']);
    }
  });

  it('creates a board when the list fails, is unparseable or has no match', async (t) => {
    quiet(t);
    for (const scenario of [
      { listThrows: true },
      { listed: 'not json' },
      { listed: JSON.stringify({ other: [] }) },
      { listed: JSON.stringify([{ number: 2 }]) },
    ]) {
      const state = boardState();
      const { execImpl, calls } = projectExec({
        ...scenario,
        created: '{"number":11}',
      });
      assert.equal(await createGithubProject(state, execImpl), 11);
      assert.equal(state.answers.projectNumber, '11');
      assert.deepEqual(calls, ['project list', 'project create']);
    }
  });

  it('never lists for a blank title and throws when create returns no number', async (t) => {
    quiet(t);
    const { execImpl, calls } = projectExec({ created: 'garbage' });
    await assert.rejects(
      () => createGithubProject(boardState('  '), execImpl),
      /returned no numeric project number \(stdout: garbage\)/,
    );
    assert.deepEqual(calls, ['project create']);
  });
});
