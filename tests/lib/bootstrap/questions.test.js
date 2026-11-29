/** questions: answer validators and the live-fetch picker fallback. */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildQuestionList } from '../../../.agents/scripts/lib/bootstrap/questions.js';

function questions({ lists = {}, flags = {} } = {}) {
  const fetched = [];
  const list = buildQuestionList({
    defaults: { owner: 'acme', repo: 'widget' },
    flags,
    env: {},
    lists,
    opts: { interactive: true },
    listers: {
      listRepos: ({ owner }) => {
        fetched.push(['repos', owner]);
        return [`${owner}/alpha`, 'beta'];
      },
      listProjects: ({ owner }) => {
        fetched.push(['projects', owner]);
        return [{ value: '1', label: 'Board (#1)' }];
      },
    },
  });
  return { byKey: Object.fromEntries(list.map((q) => [q.key, q])), fetched };
}

describe('buildQuestionList validators', () => {
  it('accepts well-formed answers and names the field it rejects', () => {
    const { byKey } = questions();
    assert.equal(byKey.owner.validate('acme-1'), null);
    assert.equal(byKey.owner.validate('-bad'), 'Invalid GitHub owner');
    assert.equal(byKey.operatorHandle.validate(''), null);
    assert.equal(byKey.operatorHandle.validate('me!'), 'Invalid GitHub handle');
    assert.equal(byKey.repo.validate('my.repo_1'), null);
    assert.equal(byKey.repo.validate('a/b'), 'Invalid GitHub repo name');
    assert.equal(byKey.baseBranch.validate(''), 'Base branch is required');
    assert.equal(byKey.projectNumber.validate('12'), null);
    assert.equal(byKey.projectNumber.validate('My Board'), null);
    assert.equal(byKey.projectNumber.validate('a/b'), 'Invalid project name');
  });

  it('makes owner and repo optional under --skip-github', () => {
    const { byKey } = questions({ flags: { 'skip-github': true } });
    assert.equal(byKey.owner.required, false);
    assert.equal(byKey.repo.required, false);
  });
});

describe('buildQuestionList pickers', () => {
  it('fetches live for the typed owner when nothing was pre-fetched', () => {
    const { byKey, fetched } = questions();
    assert.deepEqual(byKey.repo.picker.list({ owner: 'other' }), [
      'alpha',
      'beta',
    ]);
    assert.equal(byKey.projectNumber.picker.list({}).length, 1);
    assert.deepEqual(fetched, [
      ['repos', 'other'],
      ['projects', 'acme'],
    ]);
  });

  it('offers nothing while no owner is known', () => {
    const [, , repo] = buildQuestionList({
      defaults: {},
      flags: {},
      env: {},
      lists: {},
      opts: {},
      listers: { listRepos: () => ['x'], listProjects: () => ['y'] },
    });
    assert.deepEqual(repo.picker.list({}), []);
  });

  it('serves a pre-fetched list without fetching', () => {
    const { byKey, fetched } = questions({
      lists: { reposList: ['cached'], projectsList: [] },
    });
    assert.deepEqual(byKey.repo.picker.list({}), ['cached']);
    assert.equal(fetched.length, 0);
  });
});
