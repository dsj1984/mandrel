/**
 * The CI recovery watch in a session whose GitHub proxy refuses GraphQL. A
 * fake `gh` on PATH answers every `gh pr` subcommand and the GraphQL endpoint
 * with the proxy's 403, and repo-scoped REST from a JSON file, so the default
 * ports, transport probe, digest and disarm are all the real ones.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { setGraphqlAvailability } from '../../../../.agents/scripts/lib/gh-exec.js';
import { readFaultOf } from '../../../../.agents/scripts/lib/orchestration/check-read-fault.js';
import { createRestWatchPorts } from '../../../../.agents/scripts/lib/orchestration/pr-watch-rest.js';
import { makeTempDir } from '../../../../.agents/scripts/lib/test-temp.js';
import { runPrWatch } from '../../../../.agents/scripts/pr-watch-with-update.js';

const CLI = fileURLToPath(
  new URL(
    '../../../../.agents/scripts/pr-watch-with-update.js',
    import.meta.url,
  ),
);
const STORY = 6433;
const PR = 7;
const PROXY_403 =
  'HTTP 403: GitHub GraphQL is not available from Claude Code sessions; use the REST API';
const skip = process.platform === 'win32' ? 'POSIX fake gh only' : false;

/** Routes are `METHOD endpoint-suffix`; an array answers one entry per call. */
const FAKE_GH = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const dir = __dirname;
const args = process.argv.slice(2);
fs.appendFileSync(path.join(dir, 'argv.log'),
  JSON.stringify({ args, repo: process.env.GH_REPO ?? null }) + '\\n');
const fail = (text) => { process.stderr.write(text + '\\n'); process.exit(1); };
if (args[0] === 'pr' || args.includes('graphql')) fail(${JSON.stringify(PROXY_403)});
if (args[0] === 'run') { process.stdout.write('job\\tstep\\tAssertionError: boom\\n'); process.exit(0); }
const method = args.includes('-X') ? args[args.indexOf('-X') + 1] : 'GET';
const endpoint = args.find((a) => a.startsWith('repos/')) ?? '';
const routes = JSON.parse(fs.readFileSync(path.join(dir, 'routes.json'), 'utf8'));
const key = Object.keys(routes).find((k) => {
  const [m, suffix] = k.split(' ');
  return m === method && endpoint.endsWith(suffix);
});
if (!key) fail('gh: Not Found (HTTP 404)');
let answer = routes[key];
if (Array.isArray(answer.each)) {
  const file = path.join(dir, encodeURIComponent(key) + '.n');
  const n = fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : 0;
  fs.writeFileSync(file, String(n + 1));
  answer = answer.each[Math.min(n, answer.each.length - 1)];
}
if (answer.error) fail(answer.error);
process.stdout.write(JSON.stringify(answer.body ?? answer));
`;

const pull = (over = {}) => ({
  number: PR,
  state: 'open',
  mergeable_state: 'clean',
  head: { sha: 'head-1', ref: `story-${STORY}` },
  base: { ref: 'main' },
  ...over,
});

const run = (name, conclusion, over = {}) => ({
  name,
  status: conclusion ? 'completed' : 'in_progress',
  conclusion,
  started_at: '2026-12-24T11:00:00Z',
  details_url: `https://github.com/o/r/actions/runs/500/job/${name.length}`,
  ...over,
});

const runsOf = (...runs) => ({ body: { check_runs: runs } });

const RULES = {
  body: [
    {
      type: 'required_status_checks',
      parameters: {
        required_status_checks: [{ context: 'unit' }, { context: 'lint' }],
      },
    },
  ],
};

/** @param {object} over routes that differ from an all-green, clean PR. */
function routesOf(over = {}) {
  return {
    [`GET /pulls/${PR}`]: pull(),
    'GET /commits/head-1/check-runs?per_page=100': runsOf(
      run('unit', 'success'),
      run('lint', 'success'),
      run('advisory', 'failure'),
    ),
    'GET /commits/head-1/status': { statuses: [] },
    'GET /rules/branches/main': RULES,
    [`DELETE /pulls/${PR}/ccr/auto_merge`]: {},
    [`PUT /pulls/${PR}/ccr/auto_merge`]: {},
    ...over,
  };
}

describe('the CI recovery watch without GraphQL', { skip }, () => {
  let dir;
  let tempRoot;
  let originalPath;

  beforeEach(() => {
    dir = makeTempDir('pr-watch-rest-');
    tempRoot = path.join(dir, 'temp');
    mkdirSync(tempRoot);
    writeFileSync(path.join(dir, 'gh'), FAKE_GH);
    chmodSync(path.join(dir, 'gh'), 0o755);
    originalPath = process.env.PATH;
    process.env.PATH = `${dir}${path.delimiter}${originalPath}`;
    setGraphqlAvailability(null);
  });

  afterEach(() => {
    process.env.PATH = originalPath;
    setGraphqlAvailability(null);
    rmSync(dir, { recursive: true, force: true });
  });

  function serve(over) {
    writeFileSync(
      path.join(dir, 'routes.json'),
      JSON.stringify(routesOf(over)),
    );
  }

  function calls() {
    return readFileSync(path.join(dir, 'argv.log'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  }

  const digestPath = () => path.join(tempRoot, `story-${STORY}-ci-digest.json`);

  async function watch(over = {}) {
    const lines = [];
    const log = [];
    const sleeps = [];
    const blocks = [];
    const note = (m) => log.push(String(m));
    const code = await runPrWatch({
      prNumber: PR,
      storyId: STORY,
      config: null,
      tempRoot,
      pollIntervalMs: 0,
      maxPolls: 2,
      maxResumes: 0,
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
      blockDeliveryFn: async (block) => {
        blocks.push(block);
        return { blocked: true, commented: true };
      },
      logger: { info: note, warn: note, error: note, debug: () => {} },
      print: (line) => lines.push(line),
      ...over,
    });
    const out = JSON.parse(lines[0]);
    return { code, out, log: log.join('\n'), sleeps, blocks };
  }

  it('reports green, reading required checks only', async () => {
    serve();
    const { code, out, log } = await watch();
    assert.equal(code, 0, log);
    assert.equal(out.green, true);
    assert.deepEqual(out.checkOutcomes, { unit: 'success', lint: 'success' });
    assert.equal(out.reconciliation.mergeStateStatus, 'CLEAN');
    assert.ok(
      !calls().some((c) => c.args[0] === 'pr'),
      'no GraphQL-backed `gh pr` call was made',
    );
  });

  it('reports a fix pushed after a red as green: digest retired, auto-merge re-armed', async () => {
    serve();
    writeFileSync(
      digestPath(),
      JSON.stringify({ headSha: 'red-head', failingCheck: 'unit' }),
    );
    const { code, out } = await watch();
    assert.equal(code, 0);
    assert.equal(out.rerunGuard.verdict, 'fix-at-source');
    assert.equal(out.rerunGuard.headSha, 'head-1');
    assert.equal(out.rerunGuard.reArmed, true);
    assert.equal(existsSync(digestPath()), false);
  });

  it('blocks a green on the head the red was recorded against', async () => {
    serve();
    writeFileSync(
      digestPath(),
      JSON.stringify({ headSha: 'head-1', failingCheck: 'unit' }),
    );
    const { code, out, blocks } = await watch();
    assert.equal(code, 1);
    assert.equal(out.rerunGuard.verdict, 'rerun');
    assert.equal(blocks.length, 1);
  });

  it('reports red: auto-merge disarmed, digest keyed to the head SHA', async () => {
    serve({
      'GET /commits/head-1/check-runs?per_page=100': runsOf(
        run('unit', 'failure'),
        run('lint', 'success'),
      ),
    });
    const { code, out, blocks } = await watch();
    assert.equal(code, 1);
    assert.equal(out.checkOutcomes.unit, 'failure');
    assert.equal(out.rerunGuard.autoMergeDisarmed, true);
    assert.deepEqual(blocks, []);
    const digest = JSON.parse(readFileSync(digestPath(), 'utf8'));
    assert.equal(digest.headSha, 'head-1');
    assert.equal(digest.failingCheck, 'unit');
    assert.equal(digest.runId, '500');
    assert.match(digest.logTail, /AssertionError: boom/);
  });

  it('reports still running, and names a command that works without GraphQL', async () => {
    serve({
      'GET /commits/head-1/check-runs?per_page=100': runsOf(
        run('unit', 'success'),
        run('lint', null),
      ),
    });
    const { code, out, log } = await watch();
    assert.equal(code, 2);
    assert.equal(out.stillRunning, true);
    assert.equal(out.checkOutcomes.lint, 'still-running');
    assert.match(log, /pr-watch-with-update\.js --pr 7 --story 6433/);
    assert.doesNotMatch(log, /gh pr checks <pr>/);
  });

  it('names the same pull request to poll with --repo and without --story', async () => {
    serve({
      'GET /commits/head-1/check-runs?per_page=100': runsOf(run('unit', null)),
    });
    const { log } = await watch({ storyId: null, repo: 'other/repo' });
    assert.match(
      log,
      /node \.agents\/scripts\/pr-watch-with-update\.js --pr 7 --repo other\/repo$/m,
    );
  });

  it('waits for a required check that has not attached beside ones that have', async () => {
    serve({
      'GET /commits/head-1/check-runs?per_page=100': {
        each: [
          runsOf(run('unit', 'success')),
          runsOf(run('unit', 'success'), run('lint', 'success')),
        ],
      },
    });
    const { code, out } = await watch();
    assert.equal(code, 0);
    assert.equal(out.polls, 1);
  });

  it('says CI has not started only when the read answered and was empty', async () => {
    serve({ 'GET /commits/head-1/check-runs?per_page=100': runsOf() });
    const { code, out, log } = await watch({ attachWindowMs: 0 });
    assert.equal(code, 2);
    assert.equal(out.notYetStarted, true);
    assert.match(log, /CI that has not started/);
  });

  it('ends at once on a refused check read, naming the refusal', async () => {
    serve({
      'GET /commits/head-1/check-runs?per_page=100': {
        error: 'gh: Resource not accessible by integration (HTTP 403)',
      },
    });
    const { code, out, log, sleeps } = await watch();
    assert.equal(code, 1);
    assert.equal(out.notYetStarted, false);
    assert.equal(out.readFault.kind, 'refused');
    assert.match(log, /Resource not accessible by integration/);
    assert.doesNotMatch(log, /CI that has not started/);
    assert.deepEqual(sleeps, [], 'the attach window is not spent on it');
  });

  it('retries a failed check read as unread, not as CI that has not started', async () => {
    serve({
      'GET /commits/head-1/check-runs?per_page=100': {
        each: [
          { error: 'gh: Bad Gateway (HTTP 502)' },
          runsOf(run('unit', 'success'), run('lint', 'success')),
        ],
      },
    });
    const { code, out, log } = await watch();
    assert.equal(code, 0, log);
    assert.equal(out.attachRetries, 1);
    assert.match(log, /could not be read .*HTTP 502/);
    assert.doesNotMatch(log, /CI that has not started/);
  });

  const behindThenClean = {
    each: [
      // The checks read, then the merge-state read.
      pull({ mergeable_state: 'behind' }),
      pull({ mergeable_state: 'behind' }),
      pull(),
    ],
  };

  it('updates a green PR that is behind its base', async () => {
    serve({
      [`GET /pulls/${PR}`]: behindThenClean,
      [`PUT /pulls/${PR}/update-branch`]: { message: 'Updating' },
    });
    const { code, out, log } = await watch();
    assert.equal(code, 0, log);
    assert.equal(out.updatesApplied, 1);
  });

  it('says so when the update is refused', async () => {
    serve({
      [`GET /pulls/${PR}`]: pull({ mergeable_state: 'behind' }),
      [`PUT /pulls/${PR}/update-branch`]: {
        error: 'gh: merge conflict between base and head (HTTP 422)',
      },
    });
    const { out, log } = await watch();
    assert.equal(out.updatesApplied, 0);
    assert.match(log, /update-branch failed .*merge conflict/);
  });

  it('asks again while GitHub is still computing the merge state', async () => {
    serve({
      [`GET /pulls/${PR}`]: {
        each: [
          pull({ mergeable_state: 'unknown' }),
          pull({ mergeable_state: 'unknown' }),
          pull(),
        ],
      },
    });
    const { code, out, sleeps } = await watch();
    assert.equal(code, 0);
    assert.equal(out.reconciliation.mergeStateStatus, 'CLEAN');
    assert.equal(sleeps.length, 1);
  });

  const MERGED_PULL = pull({
    state: 'closed',
    merged_at: '2026-12-24T12:02:21Z',
    mergeable_state: 'unknown',
  });

  it('reports green on a PR that merged before the merge state was read', async () => {
    serve({ [`GET /pulls/${PR}`]: MERGED_PULL });
    const { code, out, log, sleeps } = await watch();
    assert.equal(code, 0, log);
    assert.equal(out.reconciliation.merged, true);
    assert.equal(out.reconciliation.mergeStateStatus, 'UNKNOWN');
    assert.match(out.reconciliation.reason, /has already merged/);
    assert.deepEqual(sleeps, [], 'a merged PR never computes a merge state');
  });

  it('retires the digest of a merged fix without re-arming auto-merge', async () => {
    serve({ [`GET /pulls/${PR}`]: MERGED_PULL });
    writeFileSync(
      digestPath(),
      JSON.stringify({ headSha: 'red-head', failingCheck: 'unit' }),
    );
    const { code, out } = await watch();
    assert.equal(code, 0);
    assert.equal(out.rerunGuard.verdict, 'fix-at-source');
    assert.equal(out.rerunGuard.reArmed, false);
    assert.equal(existsSync(digestPath()), false);
    assert.ok(!calls().some((c) => c.args.includes('PUT')));
  });

  for (const mergeable_state of ['unknown', 'blocked']) {
    it(`withholds green on an open PR that reads ${mergeable_state}`, async () => {
      serve({ [`GET /pulls/${PR}`]: pull({ mergeable_state }) });
      const { code, out } = await watch();
      assert.equal(code, 2);
      assert.equal(out.reconciliation.reconciled, false);
      assert.equal(out.reconciliation.merged, false);
      assert.equal(
        out.reconciliation.mergeStateStatus,
        mergeable_state.toUpperCase(),
      );
    });
  }

  it('acts on --repo, never on the same-numbered PR of the checkout', () => {
    serve({
      'GET /commits/head-1/check-runs?per_page=100': runsOf(
        run('unit', 'failure'),
        run('lint', 'success'),
      ),
    });
    const result = spawnSync(
      process.execPath,
      [CLI, '--pr', String(PR), '--repo', 'other/repo', '--max-polls', '1'],
      { cwd: dir, encoding: 'utf8', timeout: 60_000 },
    );
    assert.equal(result.status, 1, result.stderr);
    const rest = calls().filter((c) =>
      c.args.some((a) => a.startsWith('repos/')),
    );
    assert.ok(rest.some((c) => c.args.includes('DELETE')));
    for (const { args, repo } of rest) {
      const explicit = args.some((a) => a.startsWith('repos/other/repo/'));
      assert.ok(explicit || repo === 'other/repo', args.join(' '));
    }
  });
});

describe('createRestWatchPorts', () => {
  function portsOver(checkRuns, statuses = []) {
    const endpoints = [];
    const api = async ({ endpoint }) => {
      endpoints.push(endpoint);
      if (endpoint.includes('/check-runs')) return { check_runs: checkRuns };
      if (endpoint.endsWith('/status')) return { statuses };
      if (endpoint.includes('/rules/')) return RULES.body;
      if (endpoint.includes('/protection/')) return { contexts: [] };
      return pull();
    };
    return {
      endpoints,
      ports: createRestWatchPorts({ api, sleepFn: async () => {} }),
    };
  }
  const read = async (ports) =>
    JSON.parse((await ports.checks({ prUrl: '7' })).stdout);

  it('answers a view with the PR state beside the merge state', async () => {
    const { ports } = portsOver([]);
    assert.deepEqual(JSON.parse((await ports.view({ prUrl: '7' })).stdout), {
      state: 'OPEN',
      mergeStateStatus: 'CLEAN',
    });
  });

  it('takes the newest run of a name, and a run not yet started over any other', async () => {
    const { ports } = portsOver([
      run('unit', 'success', { started_at: '2026-12-24T12:00:00Z' }),
      run('unit', 'failure', { started_at: '2026-12-24T11:00:00Z' }),
      run('lint', 'success'),
      run('lint', null, { status: 'queued', started_at: null }),
    ]);
    const states = (await read(ports)).map((row) => [row.name, row.state]);
    assert.deepEqual(states, [
      ['unit', 'success'],
      ['lint', 'pending'],
    ]);
  });

  it('reads a commit status as a check', async () => {
    const { ports } = portsOver(
      [run('unit', 'success')],
      [{ context: 'lint', state: 'error', target_url: 'https://ci.test/1' }],
    );
    assert.deepEqual((await read(ports))[1], {
      name: 'lint',
      state: 'failure',
      link: 'https://ci.test/1',
    });
  });

  it('reads the base rules once per watch', async () => {
    const { ports, endpoints } = portsOver([run('unit', 'success')]);
    await read(ports);
    await read(ports);
    const rules = endpoints.filter((e) => e.includes('/rules/'));
    assert.equal(rules.length, 1);
  });
});

describe('readFaultOf', () => {
  const kindOf = (probe) => readFaultOf(probe)?.kind ?? null;

  it('tells a refused read from a failed one, and both from an empty one', () => {
    assert.equal(kindOf({ stderr: PROXY_403 }), 'refused');
    assert.equal(kindOf({ stderr: 'gh: Not Found (HTTP 404)' }), 'refused');
    assert.equal(kindOf({ stderr: 'HTTP 502: Bad Gateway' }), 'failed');
    assert.equal(kindOf({ stderr: 'dial tcp: i/o timeout' }), 'failed');
    assert.equal(kindOf({ stderr: '', readFailed: true }), 'failed');
    assert.equal(
      kindOf({ stderr: 'gh: API rate limit exceeded (HTTP 403)' }),
      'failed',
      'a rate limit clears by itself',
    );
    assert.equal(
      kindOf({ stderr: "no required checks reported on the 'x' branch" }),
      null,
    );
  });
});
