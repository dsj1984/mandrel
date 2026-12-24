import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { describe, it } from 'node:test';

import exec, {
  classify,
  describeGhFailure,
  GhAuthError,
  GhExecError,
  GhGraphqlError,
  GhNotFoundError,
  GhNotInstalledError,
  GhRateLimitError,
  GhScopeError,
  runGh,
} from '../../.agents/scripts/lib/gh-exec.js';
import {
  GRAPHQL_REFUSAL,
  HOUR_MS,
  makeClock,
  makeLimitedSpawn,
  makeProcess,
  NOW_MS,
  REST_REFUSAL,
} from '../helpers/limited-gh.js';

/**
 * Drive a fake child that exits with the given (code, stderr) so we can
 * assert end-to-end that exec() routes non-zero exits through classify().
 */
function makeFakeSpawn({
  stdout = '',
  stderr = '',
  code = 1,
  signal = null,
} = {}) {
  const fake = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { end: () => {} };
    queueMicrotask(() => {
      if (stdout) child.stdout.emit('data', Buffer.from(stdout, 'utf8'));
      if (stderr) child.stderr.emit('data', Buffer.from(stderr, 'utf8'));
      child.emit('close', code, signal);
    });
    return child;
  };
  return fake;
}

describe('gh-exec classify() — direct pattern matching', () => {
  it('ENOENT spawn errors map to GhNotInstalledError', () => {
    const err = classify({
      spawnError: Object.assign(new Error('spawn gh ENOENT'), {
        code: 'ENOENT',
      }),
      args: ['issue', 'view', '1'],
    });
    assert.ok(err instanceof GhNotInstalledError);
    assert.ok(err instanceof GhExecError);
  });

  it('"command requires authentication" maps to GhAuthError', () => {
    const err = classify({
      stderr:
        'gh: To get started with GitHub CLI, please run: gh auth login.\nThe command requires authentication.\n',
      code: 4,
      args: ['issue', 'list'],
    });
    assert.ok(err instanceof GhAuthError);
    assert.equal(err.stderr.includes('authentication'), true);
  });

  it('"missing required scope" maps to GhScopeError', () => {
    const err = classify({
      stderr:
        'gh: Your token has not been granted the required scopes to execute this query.',
      code: 1,
      args: ['api', 'graphql', '-f', 'query=...'],
    });
    assert.ok(err instanceof GhScopeError);
  });

  it('HTTP 404 maps to GhNotFoundError', () => {
    const err = classify({
      stderr: 'gh: HTTP 404: Not Found (https://api.github.com/repos/foo/bar)',
      code: 1,
      args: ['issue', 'view', '9999'],
    });
    assert.ok(err instanceof GhNotFoundError);
  });

  it('secondary rate limit maps to GhRateLimitError', () => {
    const err = classify({
      stderr:
        'gh: You have exceeded a secondary rate limit. Please wait a few minutes before you try again.',
      code: 1,
      args: ['api', '/rate_limit'],
    });
    assert.ok(err instanceof GhRateLimitError);
    assert.equal(err.kind, 'secondary');
  });

  it('both GitHub wordings of a used-up limit map to a primary GhRateLimitError', () => {
    const rest = classify({ stderr: REST_REFUSAL, args: ['api', 'repos/o/r'] });
    assert.ok(rest instanceof GhRateLimitError);
    assert.deepEqual([rest.kind, rest.resource], ['primary', 'core']);

    const graphql = classify({
      stderr: GRAPHQL_REFUSAL,
      args: ['pr', 'view', '1'],
    });
    assert.ok(graphql instanceof GhRateLimitError);
    assert.deepEqual([graphql.kind, graphql.resource], ['primary', 'graphql']);
  });

  it('a refusal naming its URL is charged to that URL, not to the command', () => {
    const err = classify({
      stderr:
        'HTTP 403: API rate limit exceeded for user ID 1. (https://api.github.com/repos/o/r/actions/runs)',
      args: ['pr', 'checks', '1'],
    });
    assert.equal(err.resource, 'core');
  });

  it('GraphQL errors map to GhGraphqlError', () => {
    const err = classify({
      stderr: 'GraphQL: Field "foo" doesn\'t exist on type "Issue" (data)',
      code: 1,
      args: ['api', 'graphql', '-f', 'query=...'],
    });
    assert.ok(err instanceof GhGraphqlError);
  });

  it('Generic non-zero exits fall through to GhExecError', () => {
    const err = classify({
      stderr: 'something unexpected went sideways',
      code: 7,
      args: ['repo', 'view'],
    });
    assert.equal(err.constructor.name, 'GhExecError');
    assert.ok(err instanceof GhExecError);
    assert.equal(err.code, 7);
    assert.equal(err.stderr, 'something unexpected went sideways');
  });

  it('Every thrown error carries {args, code, stderr}', () => {
    const err = classify({
      stderr: 'HTTP 404: Not Found',
      code: 1,
      args: ['issue', 'view', '99'],
    });
    assert.deepEqual(err.args, ['issue', 'view', '99']);
    assert.equal(err.code, 1);
    assert.equal(err.stderr, 'HTTP 404: Not Found');
  });
});

describe('gh-exec exec() — non-zero exit routing', () => {
  it('routes non-zero exits through classify()', async () => {
    const fake = makeFakeSpawn({
      stderr: 'gh: HTTP 404: Not Found',
      code: 1,
    });
    await assert.rejects(
      exec({ args: ['issue', 'view', '99'], spawnImpl: fake }),
      (err) => err instanceof GhNotFoundError,
    );
  });

  it('does not parse JSON when exit code is non-zero (error path wins)', async () => {
    const fake = makeFakeSpawn({
      stdout: 'not really json',
      stderr: 'gh: command requires authentication',
      code: 4,
    });
    await assert.rejects(
      exec({
        args: ['issue', 'view', '1', '--json', 'number'],
        spawnImpl: fake,
      }),
      (err) => err instanceof GhAuthError,
    );
  });

  it('spawn-time ENOENT surfaces as GhNotInstalledError', async () => {
    const fakeThrows = () => {
      const e = new Error('spawn gh ENOENT');
      e.code = 'ENOENT';
      throw e;
    };
    await assert.rejects(
      exec({ args: ['--version'], spawnImpl: fakeThrows }),
      (err) => err instanceof GhNotInstalledError,
    );
  });
});

describe('describeGhFailure', () => {
  it("appends gh's own last stderr line to the classified message", () => {
    // the classified message keeps only the exit status, so the
    // 422 reason GitHub returned was lost at every degrade site. `gh` puts the
    // actionable sentence last, under the HTTP banner and the API URL.
    const err = new GhExecError('gh-exec: gh exited with code 1', {
      args: ['label', 'create'],
      stderr:
        'HTTP 422: Validation Failed (https://api.github.com/repos/o/r/labels)\n' +
        'description is too long (maximum is 100 characters)\n',
    });
    assert.equal(
      describeGhFailure(err),
      'gh-exec: gh exited with code 1: description is too long (maximum is 100 characters)',
    );
  });

  it('degrades to the bare message when nothing was captured', () => {
    assert.equal(describeGhFailure(new Error('boom')), 'boom');
    assert.equal(
      describeGhFailure(new GhExecError('exit 1', { stderr: '  \n \n' })),
      'exit 1',
      'whitespace-only stderr adds nothing',
    );
  });

  it('is safe on non-Error inputs', () => {
    // Every call site is a catch block, which can receive anything.
    assert.equal(describeGhFailure('a thrown string'), 'a thrown string');
    assert.equal(describeGhFailure(null), 'unknown error');
    assert.equal(describeGhFailure(undefined), 'unknown error');
  });
});

describe('gh-exec — a used-up limit holds its resource until the reset', () => {
  const RESET_MS = NOW_MS + HOUR_MS;
  const core = (gh) => gh.api({ endpoint: 'repos/o/r/issues/1' });
  const search = (gh) => gh.api({ endpoint: '/search/issues?q=x' });
  const graphql = (gh) =>
    gh.api({ method: 'POST', endpoint: 'graphql', body: { query: 'q' } });
  const HELD = { name: 'GhRateLimitError', kind: 'primary' };

  function setUp(github = {}) {
    const clock = makeClock();
    const fake = makeLimitedSpawn({ now: clock.now, ...github });
    return { clock, github: fake };
  }

  it('holds only the resource that is used up, whichever one it is', async () => {
    const calls = { core, search, graphql };
    for (const [usedUp, call] of Object.entries(calls)) {
      const { clock, github } = setUp({ usedUp: { [usedUp]: RESET_MS } });
      const { gh } = makeProcess({ github, clock });
      await assert.rejects(call(gh), { ...HELD, resource: usedUp });
      await assert.rejects(call(gh), { ...HELD, resource: usedUp });
      assert.equal(github.charged.length, 1);
      for (const [other, otherCall] of Object.entries(calls)) {
        if (other !== usedUp) await otherCall(gh);
      }
      assert.equal(github.charged.length, 3, `others run beside ${usedUp}`);
      assert.deepEqual(clock.sleeps, [], 'the wrapper never sleeps');
    }
  });

  it('names the reset in local time', async () => {
    const { clock, github } = setUp({ usedUp: { core: RESET_MS } });
    const { gh } = makeProcess({ github, clock });
    const year = new Date(RESET_MS).getFullYear();
    const minutes = String(new Date(RESET_MS).getMinutes()).padStart(2, '0');
    await assert.rejects(core(gh), {
      message: new RegExp(
        `rate limit exceeded \\(core\\): it resets at .*${year}.*:${minutes}:`,
      ),
    });
  });

  it('a refused burst reads the limits once', async () => {
    const { clock, github } = setUp({ usedUp: { core: RESET_MS } });
    const { gh } = makeProcess({ github, clock });
    const settled = await Promise.allSettled([core(gh), core(gh), core(gh)]);
    assert.ok(settled.every((s) => s.reason?.kind === 'primary'));
    assert.equal(github.limitReads(), 1);
  });

  it('an unreadable reset holds for a minute, then asks again', async () => {
    const { clock, github } = setUp({
      usedUp: { core: RESET_MS },
      limitsReadable: false,
    });
    const { gh, sharedFile } = makeProcess({ github, clock });
    await assert.rejects(core(gh), { ...HELD, resetAtMs: null });
    clock.nowMs += 59_999;
    await assert.rejects(core(gh), HELD);
    assert.equal(github.charged.length, 1);
    clock.nowMs += 1;
    await assert.rejects(core(gh), HELD);
    assert.equal(github.charged.length, 2);
    assert.equal(fs.existsSync(sharedFile), false, 'a guess is not shared');
  });

  it('a second process learns the reset from the file and is charged nothing', async () => {
    const { clock, github } = setUp({ usedUp: { core: RESET_MS } });
    const first = makeProcess({ github, clock });
    await assert.rejects(core(first.gh), HELD);

    const second = makeProcess({
      github,
      clock,
      sharedFile: first.sharedFile,
    });
    await assert.rejects(core(second.gh), { ...HELD, resetAtMs: RESET_MS });
    const synced = makeProcess({ github, clock, sharedFile: first.sharedFile });
    const held = runGh(
      ['api', 'repos/o/r'],
      { limiter: synced.limiter },
      github.runner,
    );
    assert.equal(held.status, 1);
    assert.match(held.stderr, /rate limit exceeded \(core\)/);
    assert.equal(github.charged.length, 1);

    clock.nowMs = RESET_MS;
    await core(second.gh);
    assert.equal(github.charged.length, 2, 'the entry is stale at the reset');
  });

  it("another token's entry does not hold back a token with room, nor cost it a read each time", async () => {
    const exhausted = setUp({ usedUp: { core: RESET_MS } });
    const first = makeProcess(exhausted);
    await assert.rejects(core(first.gh), HELD);

    const roomy = setUp();
    const second = makeProcess({ ...roomy, sharedFile: first.sharedFile });
    await core(second.gh);
    await core(second.gh);
    assert.equal(roomy.github.charged.length, 2);
    assert.equal(roomy.github.limitReads(), 1);
  });

  it('ignores a stale, implausible or malformed shared file', async () => {
    for (const contents of [
      JSON.stringify({ core: NOW_MS - 1 }),
      JSON.stringify({ core: NOW_MS + 24 * HOUR_MS }),
      JSON.stringify({ core: 'soon' }),
      'null',
      '{"core":',
    ]) {
      const { clock, github } = setUp();
      const { gh, sharedFile } = makeProcess({ github, clock });
      fs.writeFileSync(sharedFile, contents);
      await core(gh);
      assert.equal(github.charged.length, 1, contents);
      assert.equal(github.limitReads(), 0, contents);
    }
  });

  it('the shared file holds resource names and reset times only', async () => {
    const { clock, github } = setUp({
      usedUp: { core: RESET_MS, graphql: RESET_MS },
    });
    const { gh, sharedFile } = makeProcess({ github, clock });
    await assert.rejects(core(gh), HELD);
    await assert.rejects(graphql(gh), HELD);
    assert.deepEqual(JSON.parse(fs.readFileSync(sharedFile, 'utf8')), {
      core: RESET_MS,
      graphql: RESET_MS,
    });
  });

  it('runGh records a refusal, names its reset, and sends nothing more', () => {
    const { clock, github } = setUp({ usedUp: { core: RESET_MS } });
    const { limiter } = makeProcess({ github, clock });
    const run = () => runGh(['api', 'repos/o/r'], { limiter }, github.runner);
    const refused = run();
    assert.match(refused.stderr, /for user ID 1/);
    assert.match(refused.stderr, /it resets at/);
    assert.equal(run().error.kind, 'primary');
    assert.equal(github.charged.length, 1);
  });

  it('runGh records a refusal its throwing runner raised', () => {
    const { clock, github } = setUp({ usedUp: { core: RESET_MS } });
    const { limiter } = makeProcess({ github, clock });
    const throwing = (cmd, args) => {
      const result = github.runner(cmd, args);
      if (result.status === 0) return result.stdout;
      throw Object.assign(new Error('Command failed'), result);
    };
    const run = () => runGh(['api', 'repos/o/r'], { limiter }, throwing);
    assert.throws(run, /Command failed/);
    assert.equal(run().error.resetAtMs, RESET_MS);
    assert.equal(github.charged.length, 1);
  });

  it('a command that draws on no limit is never held', async () => {
    const { clock, github } = setUp({
      usedUp: { core: RESET_MS, graphql: RESET_MS },
    });
    const { gh, limiter } = makeProcess({ github, clock });
    await assert.rejects(core(gh), HELD);
    await exec({
      args: ['api', 'rate_limit'],
      spawnImpl: github.spawnImpl,
      limiter,
    });
    assert.equal(
      github.charged.length,
      1,
      'the free read still goes out while core is held',
    );
  });
});
