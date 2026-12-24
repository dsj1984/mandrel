/**
 * The requests behind CI-gap filing: what each sends through the shared `gh`
 * module, and that a failure of any kind comes back as a message.
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';

import {
  createIssue,
  ensureIssueLabels,
  issueNumberFromUrl,
  requestGh,
  updateIssue,
} from '../../../.agents/scripts/lib/feedback-loop/intake-issues.js';
import {
  rateLimitKind,
  throwIfRateLimited,
} from '../../../.agents/scripts/lib/gh-rate-limit.js';
import { createRateLimiter } from '../../../.agents/scripts/lib/gh-rate-limiter.js';

const REPO = { owner: 'acme', repo: 'platform' };

/**
 * A `gh` that answers each argv with `{ code, stdout, stderr, signal }` and
 * records what it was handed.
 */
function fakeGh(answer = () => ({})) {
  const calls = [];
  const spawnImpl = (cmd, args, options) => {
    calls.push({ cmd, args, options });
    const { code = 0, stdout = '', stderr = '', signal } = answer(args);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    queueMicrotask(() => {
      child.stdout.emit('data', Buffer.from(stdout));
      child.stderr.emit('data', Buffer.from(stderr));
      child.emit('close', code, signal ?? null);
    });
    return child;
  };
  return {
    calls,
    argv: () => calls.map(({ args }) => args),
    seams: {
      spawnImpl,
      limiter: createRateLimiter({ filePath: () => null }),
    },
  };
}

describe('createIssue', () => {
  const ISSUE = {
    ...REPO,
    title: 'CI gap',
    body: 'the body',
    labels: ['meta::platform-gap', 'friction::capacity'],
  };

  it('files with every label and returns the new URL', async () => {
    const gh = fakeGh(() => ({
      stdout: 'https://github.com/acme/platform/issues/11\n',
    }));
    assert.deepEqual(await createIssue({ ...ISSUE, ...gh.seams }), {
      url: 'https://github.com/acme/platform/issues/11',
      error: null,
    });
    assert.deepEqual(gh.argv(), [
      [
        'issue',
        'create',
        '--repo',
        'acme/platform',
        '--title',
        'CI gap',
        '--body',
        'the body',
        '--label',
        'meta::platform-gap',
        '--label',
        'friction::capacity',
      ],
    ]);
  });

  it('bounds the request in time, and reports the overrun without the body', async () => {
    const gh = fakeGh(() => ({ code: null, signal: 'SIGTERM' }));
    const { url, error } = await createIssue({ ...ISSUE, ...gh.seams });
    assert.equal(url, null);
    assert.equal(error, 'gh issue create failed: no answer within 30000ms');
    assert.equal(gh.calls[0].cmd, 'gh');
    assert.equal(gh.calls[0].options.timeout, 30_000);
  });

  it('reports a refused write with what gh said', async () => {
    const gh = fakeGh(() => ({
      code: 1,
      stderr: 'GraphQL: Resource not accessible by integration',
    }));
    const { url, error } = await createIssue({ ...ISSUE, ...gh.seams });
    assert.equal(url, null);
    assert.match(error, /^gh issue create failed: .*Resource not accessible/);
  });

  it('reports a missing gh', async () => {
    const spawnImpl = () => {
      throw Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' });
    };
    const { error } = await createIssue({ ...ISSUE, spawnImpl });
    assert.match(error, /not installed/);
  });

  it('reports a used-up rate limit in words the command exits 79 on, and sends no second request', async () => {
    const gh = fakeGh((args) =>
      args.includes('rate_limit')
        ? { stdout: '{}' }
        : { code: 1, stderr: 'gh: API rate limit exceeded for user ID 1.' },
    );
    const first = await createIssue({ ...ISSUE, ...gh.seams });
    const sent = gh.calls.length;
    const second = await createIssue({ ...ISSUE, ...gh.seams });
    assert.equal(gh.calls.length, sent);
    for (const { error } of [first, second]) {
      assert.equal(rateLimitKind(error), 'primary');
      assert.throws(() => throwIfRateLimited([error]));
    }
  });
});

describe('updateIssue', () => {
  it('replaces the body and nothing else', async () => {
    const gh = fakeGh(() => ({
      stdout: 'https://github.com/acme/platform/issues/11\n',
    }));
    const res = await updateIssue({
      ...REPO,
      number: 11,
      body: 'new',
      ...gh.seams,
    });
    assert.deepEqual(res, {
      url: 'https://github.com/acme/platform/issues/11',
      error: null,
    });
    assert.deepEqual(gh.argv(), [
      ['issue', 'edit', '11', '--repo', 'acme/platform', '--body', 'new'],
    ]);
  });

  it('reports a failed edit', async () => {
    const gh = fakeGh(() => ({ code: 1, stderr: 'HTTP 502' }));
    const res = await updateIssue({
      ...REPO,
      number: 11,
      body: 'new',
      ...gh.seams,
    });
    assert.equal(res.url, null);
    assert.match(res.error, /^gh issue edit failed: .*HTTP 502/);
  });
});

describe('ensureIssueLabels', () => {
  const labels = ['meta::platform-gap', 'friction::capacity'];
  const minted = (gh) =>
    gh
      .argv()
      .filter(([, sub]) => sub === 'create')
      .map(([, , name]) => name);

  it('mints only the labels the repository does not have', async () => {
    const gh = fakeGh(([, sub]) =>
      sub === 'list' ? { stdout: '[{"name":"meta::platform-gap"}]' } : {},
    );
    assert.deepEqual(
      await ensureIssueLabels({ ...REPO, labels, ...gh.seams }),
      [],
    );
    assert.deepEqual(minted(gh), ['friction::capacity']);
    const create = gh.argv().at(-1);
    assert.match(create[create.indexOf('--color') + 1], /^[0-9A-F]{6}$/);
    assert.match(create[create.indexOf('--description') + 1], /"capacity"/);
  });

  it('takes a label another run minted in between as minted', async () => {
    const gh = fakeGh(([, sub]) =>
      sub === 'list'
        ? { stdout: '[]' }
        : {
            code: 1,
            stderr: 'label with name "x" already exists; use --force',
          },
    );
    assert.deepEqual(
      await ensureIssueLabels({ ...REPO, labels, ...gh.seams }),
      [],
    );
  });

  it('reports each refused mint and still tries the next', async () => {
    const gh = fakeGh(([, sub]) =>
      sub === 'list' ? { stdout: '[]' } : { code: 1, stderr: 'HTTP 403' },
    );
    const failures = await ensureIssueLabels({
      ...REPO,
      labels,
      ...gh.seams,
    });
    assert.deepEqual(minted(gh), labels);
    assert.equal(failures.length, 2);
    assert.match(
      failures[0],
      /^gh label create "meta::platform-gap" in acme\/platform failed: .*403/,
    );
  });

  it('mints nothing when the label list cannot be read', async () => {
    for (const answer of [
      { code: 1, stderr: 'HTTP 500' },
      { stdout: 'not json' },
      { stdout: '{"message":"x"}' },
    ]) {
      const gh = fakeGh(() => answer);
      const failures = await ensureIssueLabels({
        ...REPO,
        labels,
        ...gh.seams,
      });
      assert.deepEqual(minted(gh), []);
      assert.equal(failures.length, 1);
      assert.match(failures[0], /^gh label list acme\/platform failed: /);
    }
  });
});

describe('requestGh', () => {
  it('returns what gh printed', async () => {
    const gh = fakeGh(() => ({ stdout: '{}' }));
    const { output, error } = await requestGh(['api', 'user'], gh.seams);
    assert.equal(output.stdout, '{}');
    assert.equal(error, null);
  });
});

describe('issueNumberFromUrl', () => {
  it('reads the trailing number, else null', () => {
    assert.equal(
      issueNumberFromUrl('https://github.com/acme/platform/issues/11'),
      11,
    );
    assert.equal(issueNumberFromUrl('https://github.com/acme/platform'), null);
  });
});
