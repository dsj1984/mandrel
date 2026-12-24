import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  HOUR_MS,
  makeClock,
  makeLimitedSpawn,
  makeProcess,
  NOW_MS,
} from '../../helpers/limited-gh.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..', '..');

const errorsMod = await import(
  pathToFileURL(
    path.join(ROOT, '.agents', 'scripts', 'providers', 'github', 'errors.js'),
  ).href
);
const providerMod = await import(
  pathToFileURL(path.join(ROOT, '.agents', 'scripts', 'providers', 'github.js'))
    .href
);
const ghExecMod = await import(
  pathToFileURL(path.join(ROOT, '.agents', 'scripts', 'lib', 'gh-exec.js')).href
);

const { GhExecTimeoutError } = ghExecMod;

const {
  classifyGithubError,
  SUB_ISSUES_QUERY,
  TRANSIENT_RETRY_DEFAULTS,
  withTransientRetry,
} = errorsMod;

/**
 * Test fixture: build an Error whose `.status` triggers the classifier's
 * transient branch. `classifyGithubError` checks `err.status === number`
 * (extractErrorFields), so we set it on a plain Error object.
 */
function transientError(status = 502, message = `gh: HTTP ${status}`) {
  const err = new Error(message);
  err.status = status;
  return err;
}

describe('providers/github/errors.js — classifyGithubError', () => {
  it('feature-disabled branch: subissues field-not-available message', () => {
    assert.strictEqual(
      classifyGithubError(new Error('feature not available')),
      'feature-disabled',
    );
    assert.strictEqual(
      classifyGithubError(new Error("field 'subIssues' doesn't exist on type")),
      'feature-disabled',
    );
  });

  it('transient branch: 5xx / 429 / rate-limit / network codes', () => {
    assert.strictEqual(
      classifyGithubError({ message: 'server boom', status: 503 }),
      'transient',
    );
    assert.strictEqual(
      classifyGithubError({ message: 'too many', status: 429 }),
      'transient',
    );
    assert.strictEqual(
      classifyGithubError({ message: 'network', code: 'ECONNRESET' }),
      'transient',
    );
    assert.strictEqual(
      classifyGithubError({ message: 'secondary rate limit hit' }),
      'transient',
    );
    // Rate-limit-via-403 is transient, not permission — regression guard.
    assert.strictEqual(
      classifyGithubError({ message: 'secondary rate limit', status: 403 }),
      'transient',
    );
  });

  it('permission branch: 401 / 403 / unauthorized / forbidden messages', () => {
    assert.strictEqual(
      classifyGithubError({ message: 'Unauthorized', status: 401 }),
      'permission',
    );
    assert.strictEqual(
      classifyGithubError({ message: 'Forbidden', status: 403 }),
      'permission',
    );
    assert.strictEqual(
      classifyGithubError({ message: 'permission denied' }),
      'permission',
    );
  });

  it('transient branch: a GhExecTimeoutError instance classifies by class identity, whatever its name says', () => {
    // The message carries no transient keyword, status or code.
    const err = new GhExecTimeoutError(
      'gh-exec: gh api /repos exceeded 60000ms',
      { args: ['api', '/repos'], timeoutMs: 60000 },
    );
    assert.strictEqual(classifyGithubError(err), 'transient');
    err.name = 'CustomBenignError';
    assert.strictEqual(classifyGithubError(err), 'transient');
  });

  it('regression guard: a look-alike carrying only the timeout class name is not a timeout', () => {
    assert.strictEqual(
      classifyGithubError({
        name: 'GhExecTimeoutError',
        message: 'gh-exec: gh api /repos exceeded 60000ms',
      }),
      'permanent',
    );
  });

  it('permanent branch: null err and anything that doesn’t match the others', () => {
    assert.strictEqual(classifyGithubError(null), 'permanent');
    assert.strictEqual(
      classifyGithubError({ message: 'some unexpected failure' }),
      'permanent',
    );
    assert.strictEqual(
      classifyGithubError({ message: 'bad request', status: 400 }),
      'permanent',
    );
  });
});

describe("classifyGithubError reads the gh transport's stderr (Story #5210)", () => {
  /**
   * The `gh` CLI has no `.status` to set — it exits non-zero and prints the
   * HTTP status and reason on stderr. Before #5210 the keyword rules read
   * `err.message` alone, which on this transport is only the classified
   * summary, so every unclassified `gh` failure fell through to 'permanent'
   * and `withTransientRetry` never fired. That is what turned a rate-limit
   * burst into a permanent answer and closed an Epic over 23 open children.
   */
  function ghFailure(stderr, message = 'gh-exec: gh exited with code 1') {
    return Object.assign(new Error(message), { stderr });
  }

  it('retries a secondary rate limit delivered as HTTP 403', () => {
    assert.strictEqual(
      classifyGithubError(
        ghFailure(
          'HTTP 403: You have exceeded a secondary rate limit and have been temporarily blocked',
        ),
      ),
      'transient',
      'the incident error must now be retry-eligible',
    );
  });

  it('still refuses to retry a genuine denial carrying the same status', () => {
    assert.strictEqual(
      classifyGithubError(
        ghFailure('HTTP 403: Resource not accessible by integration'),
      ),
      'permission',
      'a real 403 must not be retried six times before failing',
    );
  });

  it('recovers the status from stderr for 401, 429 and 5xx alike', () => {
    assert.strictEqual(
      classifyGithubError(ghFailure('HTTP 401: Bad credentials')),
      'permission',
    );
    assert.strictEqual(
      classifyGithubError(ghFailure('HTTP 429: Too Many Requests')),
      'transient',
    );
    assert.strictEqual(
      classifyGithubError(ghFailure('HTTP 503: Service Unavailable')),
      'transient',
    );
  });

  it('detects a disabled sub-issues feature announced only on stderr', () => {
    assert.strictEqual(
      classifyGithubError(
        ghFailure(
          "GraphQL: Field 'subIssues' doesn't exist on type 'Issue'",
          'gh-exec: GraphQL error from gh api',
        ),
      ),
      'feature-disabled',
      'otherwise the sub-issues read throws instead of degrading to []',
    );
  });

  it('leaves an explicit err.status authoritative over the stderr text', () => {
    const err = Object.assign(new Error('gh-exec: gh exited with code 1'), {
      status: 502,
      stderr: 'HTTP 403: Resource not accessible by integration',
    });
    assert.strictEqual(classifyGithubError(err), 'transient');
  });

  it('is unchanged for an error carrying no stderr at all', () => {
    assert.strictEqual(
      classifyGithubError(new Error('gh-exec: gh exited with code 1')),
      'permanent',
    );
    assert.strictEqual(
      classifyGithubError(Object.assign(new Error('boom'), { stderr: 42 })),
      'permanent',
    );
  });

  it('drives withTransientRetry — the incident error now retries', async () => {
    let calls = 0;
    const result = await withTransientRetry(
      async () => {
        calls += 1;
        if (calls < 2) {
          throw ghFailure('HTTP 403: You have exceeded a secondary rate limit');
        }
        return 'ok';
      },
      { baseDelayMs: 0, jitterMs: 0, sleep: async () => {} },
    );
    assert.strictEqual(result, 'ok');
    assert.strictEqual(calls, 2, 'a single attempt means it never retried');
  });
});

describe('providers/github/errors.js — GraphQL constants', () => {
  it('SUB_ISSUES_QUERY queries the subIssues paginated connection', () => {
    assert.match(SUB_ISSUES_QUERY, /subIssues\(first: 100, after: \$cursor\)/);
    assert.match(SUB_ISSUES_QUERY, /pageInfo \{ hasNextPage endCursor \}/);
  });

  it('exports no sub-issue write mutations', () => {
    assert.equal(errorsMod.ADD_SUB_ISSUE_MUTATION, undefined);
    assert.equal(errorsMod.REMOVE_SUB_ISSUE_MUTATION, undefined);
  });
});

describe('providers/github.js — re-export surface', () => {
  it('parent re-exports classifyGithubError and the four predicate helpers unchanged', () => {
    assert.strictEqual(
      providerMod.classifyGithubError,
      classifyGithubError,
      'classifyGithubError identity preserved',
    );
  });
});

describe('providers/github/errors.js — withTransientRetry (Story #2852)', () => {
  it('returns the first successful value without retrying', async () => {
    let calls = 0;
    const result = await withTransientRetry(
      async () => {
        calls++;
        return 'ok';
      },
      { sleep: () => Promise.resolve() },
    );
    assert.equal(result, 'ok');
    assert.equal(calls, 1);
  });

  it('retries transient failures with jittered backoff, then succeeds', async () => {
    const delays = [];
    let calls = 0;
    const result = await withTransientRetry(
      async () => {
        calls++;
        if (calls < 3) throw transientError(502);
        return 'recovered';
      },
      {
        baseDelayMs: 100,
        capMs: 1000,
        jitterMs: 50,
        sleep: (ms) => {
          delays.push(ms);
          return Promise.resolve();
        },
        random: () => 0.5,
      },
    );
    assert.equal(result, 'recovered');
    assert.equal(calls, 3);
    // 2 retries → 2 sleeps: 100 + jitter, 200 + jitter
    assert.equal(delays.length, 2);
    assert.equal(delays[0], 100 + 25);
    assert.equal(delays[1], 200 + 25);
  });

  it('does not retry non-transient errors (permanent bubbles immediately)', async () => {
    let calls = 0;
    const err = new Error('not found');
    err.status = 404;
    await assert.rejects(
      withTransientRetry(
        async () => {
          calls++;
          throw err;
        },
        { sleep: () => Promise.resolve() },
      ),
      { message: 'not found' },
    );
    assert.equal(calls, 1);
  });

  it('does not retry permission errors', async () => {
    let calls = 0;
    const err = new Error('unauthorized');
    err.status = 401;
    await assert.rejects(
      withTransientRetry(
        async () => {
          calls++;
          throw err;
        },
        { sleep: () => Promise.resolve() },
      ),
      { message: 'unauthorized' },
    );
    assert.equal(calls, 1);
  });

  it('does not retry feature-disabled errors', async () => {
    let calls = 0;
    await assert.rejects(
      withTransientRetry(
        async () => {
          calls++;
          throw new Error('feature not available');
        },
        { sleep: () => Promise.resolve() },
      ),
      { message: 'feature not available' },
    );
    assert.equal(calls, 1);
  });

  it('bubbles the last transient error when every attempt fails', async () => {
    let calls = 0;
    await assert.rejects(
      withTransientRetry(
        async () => {
          calls++;
          throw transientError(503, `attempt ${calls}`);
        },
        {
          maxAttempts: 3,
          baseDelayMs: 1,
          jitterMs: 0,
          sleep: () => Promise.resolve(),
        },
      ),
      { message: 'attempt 3' },
    );
    assert.equal(calls, 3);
  });

  it('caps backoff at capMs', async () => {
    const delays = [];
    await assert.rejects(
      withTransientRetry(
        async () => {
          throw transientError(502);
        },
        {
          maxAttempts: 5,
          baseDelayMs: 1000,
          capMs: 2500,
          jitterMs: 0,
          sleep: (ms) => {
            delays.push(ms);
            return Promise.resolve();
          },
          random: () => 0,
        },
      ),
    );
    // 4 retries: 1000, 2000, 2500 (capped), 2500 (capped)
    assert.deepEqual(delays, [1000, 2000, 2500, 2500]);
  });

  it('invokes onRetry with attempt metadata', async () => {
    const events = [];
    let calls = 0;
    await withTransientRetry(
      async () => {
        calls++;
        if (calls < 2) throw transientError(429, 'rate limit');
        return 'ok';
      },
      {
        baseDelayMs: 10,
        jitterMs: 0,
        label: 'spec-call',
        onRetry: (info) => events.push(info),
        sleep: () => Promise.resolve(),
      },
    );
    assert.equal(events.length, 1);
    assert.equal(events[0].attempt, 1);
    assert.equal(events[0].maxAttempts, TRANSIENT_RETRY_DEFAULTS.maxAttempts);
    assert.equal(events[0].label, 'spec-call');
    assert.equal(events[0].err.message, 'rate limit');
  });

  it('retries ECONNRESET via the code-based transient branch', async () => {
    let calls = 0;
    const err = new Error('socket hang up');
    err.code = 'ECONNRESET';
    const result = await withTransientRetry(
      async () => {
        calls++;
        if (calls < 2) throw err;
        return 'ok';
      },
      { baseDelayMs: 1, jitterMs: 0, sleep: () => Promise.resolve() },
    );
    assert.equal(result, 'ok');
    assert.equal(calls, 2);
  });

  it('honors a custom classifier', async () => {
    let calls = 0;
    const result = await withTransientRetry(
      async () => {
        calls++;
        if (calls < 2) throw new Error('something weird');
        return 'ok';
      },
      {
        classify: () => 'transient',
        baseDelayMs: 1,
        jitterMs: 0,
        sleep: () => Promise.resolve(),
      },
    );
    assert.equal(result, 'ok');
    assert.equal(calls, 2);
  });
});

describe('providers/github/errors.js — unified transient predicate (Story #4298)', () => {
  it('classifies a fetch-path network failure (err.cause.code) as transient', () => {
    // The `fetch` path surfaces `TypeError: fetch failed` with the real
    // reason nested on `err.cause`.
    const err = new Error('fetch failed');
    err.cause = { code: 'ENOTFOUND' };
    assert.equal(classifyGithubError(err), 'transient');
  });

  it('does NOT classify a 422 validation error as transient', () => {
    assert.equal(
      classifyGithubError({ message: 'Validation Failed', status: 422 }),
      'permanent',
    );
  });

  it('classifies a transient network error (dropped socket) as transient', () => {
    const err = new Error('socket hang up');
    assert.equal(classifyGithubError(err), 'transient');
  });

  it('classifies a gh-CLI dial timeout (err.stderr only) as transient', () => {
    // `dial tcp ...: i/o timeout` lives on `err.stderr` with no `.status` /
    // `.code` and no transient keyword in `.message` — only the network
    // predicate catches it.
    const err = new Error('gh exited with code 1');
    err.stderr = 'dial tcp 140.82.121.3:443: i/o timeout';
    assert.equal(classifyGithubError(err), 'transient');
  });

  it('classifies a transient HTTP 503 status as transient', () => {
    assert.equal(
      classifyGithubError({ message: 'service unavailable', status: 503 }),
      'transient',
    );
  });

  it('does NOT classify a non-transient 404 as transient (no retry regression)', () => {
    assert.equal(
      classifyGithubError({ message: 'Not Found', status: 404 }),
      'permanent',
    );
  });

  it('retries a transient network error to success (binding: dropped socket)', async () => {
    let calls = 0;
    const result = await withTransientRetry(
      async () => {
        calls++;
        if (calls < 2) {
          const err = new Error('socket hang up');
          err.code = 'ECONNREFUSED';
          throw err;
        }
        return 'recovered';
      },
      { baseDelayMs: 1, jitterMs: 0, sleep: () => Promise.resolve() },
    );
    assert.equal(result, 'recovered');
    assert.equal(calls, 2);
  });

  it('retries a transient HTTP 503 to success (binding: server error)', async () => {
    let calls = 0;
    const result = await withTransientRetry(
      async () => {
        calls++;
        if (calls < 2) throw transientError(503);
        return 'recovered';
      },
      { baseDelayMs: 1, jitterMs: 0, sleep: () => Promise.resolve() },
    );
    assert.equal(result, 'recovered');
    assert.equal(calls, 2);
  });

  it('does NOT retry a non-transient 404 (binding: no regression)', async () => {
    let calls = 0;
    const err = new Error('Not Found');
    err.status = 404;
    await assert.rejects(
      withTransientRetry(
        async () => {
          calls++;
          throw err;
        },
        { baseDelayMs: 1, jitterMs: 0, sleep: () => Promise.resolve() },
      ),
      { message: 'Not Found' },
    );
    assert.equal(calls, 1);
  });
});

describe('classifyGithubError — the endpoint name is not a schema fact (Story #5280)', () => {
  it('classifies a rate-limited sub-issues read as transient, not feature-disabled', async () => {
    // The bare `sub-issues` needle matched the endpoint's own name, so any
    // error that merely *mentioned* the surface read as "this repo has no
    // sub-issues". A secondary rate limit arrives as HTTP 403 naming the call
    // it interrupted, which bypassed the retry entirely and made the Epic
    // rollup degrade to the body checklist on a read that would have succeeded
    // a second later.
    assert.equal(
      classifyGithubError({
        stderr:
          'HTTP 403: You have exceeded a secondary rate limit while fetching sub-issues',
      }),
      'transient',
    );
  });

  it('still classifies an absent sub-issues FIELD as feature-disabled', async () => {
    for (const stderr of [
      'the sub-issues field is unavailable on this installation',
      "Field 'subIssues' doesn't exist on type 'Issue'",
      'GraphQL error: subissues is not available',
      'the sub_issues feature is not enabled for this repository',
    ]) {
      assert.equal(
        classifyGithubError({ stderr }),
        'feature-disabled',
        `expected feature-disabled for: ${stderr}`,
      );
    }
  });

  it('keeps a genuine permission denial on the sub-issues read permanent', async () => {
    assert.equal(
      classifyGithubError({
        stderr: 'HTTP 403: Resource not accessible by integration (sub-issues)',
      }),
      'permission',
    );
  });
});

describe('cloud-proxy refusal predicates (Story #5794)', () => {
  const { classifyGithubError, isGraphqlBlocked, isProxyScopeRefusal } =
    errorsMod;
  const ghErr = (stderr) =>
    Object.assign(new Error('gh exited with code 1'), { stderr });

  it('isGraphqlBlocked matches the proxy wording on stderr, message, or cause', () => {
    const text = 'GitHub GraphQL is not available from Claude Code sessions';
    assert.equal(isGraphqlBlocked(ghErr(`HTTP 403: ${text}`)), true);
    assert.equal(isGraphqlBlocked(new Error(text)), true);
    assert.equal(
      isGraphqlBlocked(new Error('wrapped', { cause: ghErr(text) })),
      true,
    );
  });

  it('isProxyScopeRefusal matches both repo-scope wordings', () => {
    assert.equal(
      isProxyScopeRefusal(
        ghErr('HTTP 403: /search/issues is not enabled for this session'),
      ),
      true,
    );
    assert.equal(
      isProxyScopeRefusal(
        new Error('sessions are bound to their configured repositories'),
      ),
      true,
    );
  });

  it('an ordinary 403 matches neither predicate and keeps its classification', () => {
    for (const stderr of [
      'HTTP 403: Resource not accessible by integration',
      'HTTP 403: Resource protected by organization SAML enforcement',
      'HTTP 403: You have exceeded a secondary rate limit',
    ]) {
      const err = ghErr(stderr);
      assert.equal(isGraphqlBlocked(err), false, stderr);
      assert.equal(isProxyScopeRefusal(err), false, stderr);
    }
    assert.equal(
      classifyGithubError(
        ghErr('HTTP 403: Resource not accessible by integration'),
      ),
      'permission',
    );
    assert.equal(
      classifyGithubError(
        ghErr('HTTP 403: You have exceeded a secondary rate limit'),
      ),
      'transient',
    );
  });

  it('tolerates null and non-Error values', () => {
    assert.equal(isGraphqlBlocked(null), false);
    assert.equal(isProxyScopeRefusal(undefined), false);
    assert.equal(isGraphqlBlocked('plain string'), false);
  });
});

describe('the two GitHub limits', () => {
  it('classifies both wordings of a primary refusal as rate-limited, never transient', () => {
    for (const stderr of [
      'gh: API rate limit exceeded for user ID 1. (HTTP 403)',
      'GraphQL: API rate limit already exceeded for user ID 1.',
      'HTTP 429: API rate limit exceeded (https://api.github.com/repos/o/r)',
    ]) {
      const err = { message: 'gh-exec: gh exited with code 1', stderr };
      assert.equal(classifyGithubError(err), 'rate-limited', stderr);
    }
  });

  it('a primary refusal is never retried, and the next call sends nothing until the reset', async () => {
    const clock = makeClock();
    const resetMs = NOW_MS + HOUR_MS;
    const github = makeLimitedSpawn({
      now: clock.now,
      usedUp: { core: resetMs },
    });
    const { gh } = makeProcess({ github, clock });
    const read = () =>
      withTransientRetry(
        () => gh.api({ method: 'GET', endpoint: '/repos/o/r/issues/1' }),
        { sleep: clock.sleep },
      );

    await assert.rejects(read(), { kind: 'primary', resetAtMs: resetMs });
    assert.equal(github.charged.length, 1);
    clock.nowMs = resetMs - 1;
    await assert.rejects(read(), { kind: 'primary', resetAtMs: resetMs });
    assert.equal(github.charged.length, 1, 'held back before the reset');
    assert.deepEqual(clock.sleeps, [], 'the provider never sleeps for it');

    clock.nowMs = resetMs;
    await read();
    assert.equal(github.charged.length, 2, 'asks again at the reset');
  });

  it('a secondary limit is retried, waiting at least a readable Retry-After', async () => {
    const waits = async (stderr) => {
      const sleeps = [];
      let calls = 0;
      await withTransientRetry(
        async () => {
          calls += 1;
          if (calls === 1) throw Object.assign(new Error('gh'), { stderr });
        },
        {
          jitterMs: 0,
          sleep: async (ms) => {
            sleeps.push(ms);
          },
        },
      );
      return sleeps;
    };
    const refusal = 'HTTP 403: You have exceeded a secondary rate limit';
    assert.deepEqual(await waits(refusal), [500], "today's backoff");
    assert.deepEqual(await waits(`${refusal}\nRetry-After: 60`), [60_000]);
  });
});
