/**
 * Story #5300 — the `file-ci-gap.js` command surface.
 *
 * Two halves:
 *
 *   1. **The command contract**, exercised by spawning the real CLI: it
 *      answers `--help` on stdout, and it refuses to file when the CI digest
 *      the verdict's evidence comes from is absent.
 *   2. **The command's behaviour**, exercised in-process through
 *      `runFileCiGap` with an explicit ctx bag of stubs — the seam ADR
 *      20260502-960a mandates, so the whole path runs with no tracker and no
 *      network rather than being shaped around a test-only env branch.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  renderFrictionComment,
  runFileCiGap,
} from '../../.agents/scripts/file-ci-gap.js';
import { writeCiDigest } from '../../.agents/scripts/lib/orchestration/ci-rerun-guard.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
);
const CLI = path.join(REPO_ROOT, '.agents', 'scripts', 'file-ci-gap.js');

const DIGEST = Object.freeze({
  storyId: 5300,
  prNumber: 42,
  headSha: 'abc123def4567890abc123def4567890abc123de',
  failingCheck: 'Launch-journey e2e canary',
  runId: 34553187641,
  runUrl: 'https://github.com/acme/product/actions/runs/34553187641',
  classification: 'test',
  logTail: 'Error: page.goto: net::ERR_ABORTED; maybe frame was detached?\n',
});

const CONFIG = Object.freeze({
  github: {
    owner: 'acme',
    repo: 'product',
    followUpRepos: { framework: 'dsj1984/mandrel', platform: 'acme/platform' },
  },
});

/** Ports that report a clean `new` filing. */
function stubPorts(overrides = {}) {
  return {
    searchIssues: async () => [],
    createIssue: async () => ({
      url: 'https://github.com/acme/platform/issues/11',
      number: 11,
      error: null,
    }),
    updateIssue: async () => ({ url: null, error: null }),
    ...overrides,
  };
}

function stubProvider() {
  const posted = [];
  const labelWrites = [];
  return {
    posted,
    labelWrites,
    getTicketComments: async () => [],
    // The provider takes a `{ type, body }` payload; flatten it so the
    // assertions read the rendered comment rather than its envelope.
    postComment: async (ticketId, payload) => {
      posted.push({
        ticketId,
        type: payload?.type ?? null,
        body: typeof payload === 'string' ? payload : (payload?.body ?? ''),
      });
    },
    getTicket: async () => ({ number: 5300, labels: ['agent::closing'] }),
    updateTicket: async (ticketId, patch) => {
      labelWrites.push({ ticketId, patch });
    },
  };
}

const BASE = {
  storyId: 5300,
  config: CONFIG,
  digest: DIGEST,
  now: '2026-09-11T12:00:00.000Z',
  logger: { warn() {}, info() {}, error() {} },
};

describe('file-ci-gap CLI — command contract (AC-11)', () => {
  it('answers --help on stdout and exits 0', () => {
    const res = spawnSync(process.execPath, [CLI, '--help'], {
      encoding: 'utf8',
      cwd: REPO_ROOT,
    });
    assert.equal(res.status, 0);
    assert.ok(res.stdout.trim().length > 0, '--help must write to stdout');
    assert.match(res.stdout, /--verdict/);
    assert.match(res.stdout, /--owner/);
    assert.match(res.stdout, /mandrel-plan/, 'help names the graduation step');
  });

  it('refuses to file when no CI digest exists for the Story', () => {
    const res = spawnSync(
      process.execPath,
      [
        CLI,
        '--story',
        '999999',
        '--verdict',
        'capacity',
        '--owner',
        'platform',
      ],
      { encoding: 'utf8', cwd: REPO_ROOT },
    );
    assert.notEqual(res.status, 0);
    assert.match(
      `${res.stderr}${res.stdout}`,
      /digest/i,
      'the refusal must name the missing evidence, not fail obscurely',
    );
  });
});

describe('file-ci-gap — dry run (AC-1)', () => {
  it('prints a graduatable filing and writes nothing', async () => {
    const ports = stubPorts();
    const calls = [];
    ports.createIssue = async (args) => {
      calls.push(args);
      return { url: null, number: null, error: null };
    };

    const result = await runFileCiGap({
      ...BASE,
      verdict: 'capacity',
      owner: 'platform',
      evidence:
        'load average 51.58 on 18 cores — neighbouring repo saturating the host',
      prNumber: 42,
      dryRun: true,
      ports,
      provider: stubProvider(),
    });

    // `main()` exits non-zero only when errors[] is non-empty, so an empty
    // errors[] IS the exit-0 contract the acceptance criterion names.
    assert.deepEqual(result.errors, []);
    assert.equal(calls.length, 0, 'a dry run must not write');
    assert.deepEqual(result.labels, [
      'meta::platform-gap',
      'friction::capacity',
    ]);
    for (const section of [
      '<!-- ci-gap-intake: v1 -->',
      '## Signature',
      '## Verdict',
      '## Routing',
      '## Occurrences',
    ]) {
      assert.ok(result.body.includes(section), `body must carry ${section}`);
    }
    assert.match(result.body, /<!-- audit-fingerprints: [0-9a-f]{40} -->/);
    assert.equal(result.actions.commented, false);
    assert.equal(result.actions.blocked, false);
    // The printed envelope is what an operator reads back.
    assert.equal(JSON.parse(JSON.stringify(result)).storyId, 5300);
  });

  it('rejects a --story that is not a positive issue number', async () => {
    await assert.rejects(
      runFileCiGap({
        ...BASE,
        storyId: 'nope',
        verdict: 'capacity',
        owner: 'platform',
      }),
      /--story/,
    );
  });
});

describe('file-ci-gap — friction comment and block (AC-9)', () => {
  it('comments without --block, and leaves the Story where it is', async () => {
    const provider = stubProvider();
    const result = await runFileCiGap({
      ...BASE,
      verdict: 'unreproducible-tier',
      owner: 'framework',
      evidence:
        'attach seam worked; webServer exited early before any test ran',
      ports: stubPorts(),
      provider,
    });

    assert.equal(result.actions.commented, true);
    assert.equal(result.actions.blocked, false);
    assert.equal(provider.labelWrites.length, 0, 'no --block, no label write');
    assert.equal(provider.posted.length, 1);
    assert.equal(provider.posted[0].type, 'friction');
    assert.match(provider.posted[0].body, /unreproducible-tier/);
    assert.match(
      provider.posted[0].body,
      /issues\/11/,
      'names the intake issue',
    );
  });

  it('flips the Story to agent::blocked with --block', async () => {
    const provider = stubProvider();
    const result = await runFileCiGap({
      ...BASE,
      verdict: 'capacity',
      owner: 'platform',
      block: true,
      ports: stubPorts(),
      provider,
    });

    assert.equal(result.actions.commented, true);
    assert.equal(result.actions.blocked, true);
    const added = provider.labelWrites.flatMap(
      (w) => w.patch?.labels?.add ?? [],
    );
    assert.ok(
      added.includes('agent::blocked'),
      `expected agent::blocked among ${JSON.stringify(added)}`,
    );
  });

  it('records a comment failure without losing the filing', async () => {
    const provider = stubProvider();
    provider.postComment = async () => {
      throw new Error('comment API down');
    };
    const result = await runFileCiGap({
      ...BASE,
      verdict: 'pre-existing',
      owner: 'consumer',
      ports: stubPorts(),
      provider,
    });
    assert.equal(result.decision, 'new');
    assert.equal(result.actions.commented, false);
    assert.match(result.errors.join('\n'), /comment API down/);
  });
});

/**
 * With no ports injected the filing goes through the real `gh` module, so a
 * fake `gh` on PATH sees what GitHub would.
 */
describe('file-ci-gap — the live GitHub requests', () => {
  const posix = { skip: process.platform === 'win32' && 'POSIX shim only' };

  /** Run one filing against a `gh` whose behaviour `answers` scripts. */
  async function fileThrough(answers, { found = [], ...ctx } = {}) {
    const dir = makeTempDir('mandrel-ci-gap-gh-');
    const log = path.join(dir, 'argv.ndjson');
    writeFileSync(
      path.join(dir, 'gh'),
      `#!${process.execPath}
const args = process.argv.slice(2);
require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
const { code = 0, stdout = '', stderr = '' } = ${JSON.stringify(answers)}[args.slice(0, 2).join(' ')] ?? {};
process.stdout.write(stdout);
process.stderr.write(stderr);
process.exitCode = code;
`,
      { mode: 0o755 },
    );
    const originalPath = process.env.PATH;
    process.env.PATH = `${dir}${path.delimiter}${originalPath}`;
    try {
      const result = await runFileCiGap({
        ...BASE,
        verdict: 'capacity',
        owner: 'platform',
        provider: { ...stubProvider(), searchIssues: async () => found },
        ...ctx,
      });
      const argv = readFileSync(log, 'utf8').trim().split('\n');
      return { result, argv: argv.map((line) => JSON.parse(line)) };
    } finally {
      process.env.PATH = originalPath;
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const LABELS = { stdout: '[{"name":"meta::platform-gap"}]' };
  const URL = 'https://github.com/acme/platform/issues/11';

  it(
    'mints the missing label, then files in the owning repository',
    posix,
    async () => {
      const { result, argv } = await fileThrough({
        'label list': LABELS,
        'issue create': { stdout: `${URL}\n` },
      });
      assert.deepEqual(result.errors, []);
      assert.deepEqual(result.issue, { number: 11, url: URL });
      assert.deepEqual(
        argv.map((args) => args.slice(0, 2).join(' ')),
        ['label list', 'label create', 'issue create'],
      );
      assert.equal(argv[1][2], 'friction::capacity');
      for (const args of argv) {
        assert.equal(args[args.indexOf('--repo') + 1], 'acme/platform');
      }
    },
  );

  it(
    'updates the open issue of a known signature instead of filing',
    posix,
    async () => {
      const first = await fileThrough({
        'label list': LABELS,
        'issue create': { stdout: `${URL}\n` },
      });
      const { result, argv } = await fileThrough(
        { 'issue edit': { stdout: `${URL}\n` } },
        {
          found: [
            { number: 11, state: 'open', url: URL, body: first.result.body },
          ],
        },
      );
      assert.equal(result.decision, 'update-existing');
      assert.deepEqual(result.errors, []);
      assert.deepEqual(
        argv.map((args) => args.slice(0, 3)),
        [['issue', 'edit', '11']],
      );
    },
  );

  it('reports a refused write without throwing', posix, async () => {
    const { result } = await fileThrough({
      'label list': LABELS,
      'issue create': { code: 1, stderr: 'HTTP 403: Resource not accessible' },
    });
    assert.equal(result.issue?.url ?? null, null);
    assert.match(result.errors.join('\n'), /issue create failed: .*HTTP 403/);
  });
});

describe('file-ci-gap — friction comment body', () => {
  it('states the verdict does not license a re-run', () => {
    const body = renderFrictionComment({
      verdict: 'capacity',
      digest: DIGEST,
      result: {
        decision: 'new',
        issue: { url: 'https://github.com/acme/platform/issues/11' },
        routing: {
          bucket: 'platform',
          routable: true,
          routedRepo: { owner: 'acme', repo: 'platform' },
          missingKey: null,
          deferredFrom: null,
        },
      },
    });
    assert.match(body, /does \*\*not\*\* license a re-run/);
  });

  it('surfaces an unroutable filing in the comment, not only in the issue', () => {
    const body = renderFrictionComment({
      verdict: 'capacity',
      digest: DIGEST,
      result: {
        decision: 'new',
        issue: { url: 'https://github.com/acme/product/issues/12' },
        routing: {
          bucket: 'platform',
          routable: false,
          routedRepo: { owner: 'acme', repo: 'product' },
          missingKey: 'github.followUpRepos.platform',
          deferredFrom: null,
        },
      },
    });
    assert.match(body, /unroutable/);
    assert.match(body, /github\.followUpRepos\.platform/);
  });
});

/**
 * the filing is what records the one-rerun allowance, so the
 * claim is auditable on the digest rather than asserted in prose.
 */
describe('file-ci-gap — the one-rerun allowance (Story #5343)', () => {
  it('stamps the digest for capacity and unreproducible-tier', async () => {
    for (const verdict of ['capacity', 'unreproducible-tier']) {
      const tempRoot = makeTempDir('mandrel-ci-gap-');
      writeFileSync(
        path.join(tempRoot, 'story-5300-ci-digest.json'),
        JSON.stringify({ ...DIGEST, headSha: 'head-1' }),
      );
      const provider = stubProvider();
      const result = await runFileCiGap({
        ...BASE,
        digest: undefined,
        tempRoot,
        cwd: process.cwd(),
        verdict,
        owner: 'framework',
        evidence: 'proof',
        ports: stubPorts(),
        provider,
      });
      assert.equal(result.rerunAllowance.verdict, verdict);
      assert.equal(result.rerunAllowance.headSha, 'head-1');
      const onDisk = JSON.parse(
        readFileSync(path.join(tempRoot, 'story-5300-ci-digest.json'), 'utf8'),
      );
      assert.deepEqual(onDisk.rerunAllowance, result.rerunAllowance);
      // The friction comment says the rerun is now admitted, and says once.
      assert.match(provider.posted[0].body, /\*\*one\*\* rerun/);
      assert.match(provider.posted[0].body, /second\s+red after it is real/);
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('records nothing for pre-existing and keeps the no-rerun wording', async () => {
    const tempRoot = makeTempDir('mandrel-ci-gap-');
    writeFileSync(
      path.join(tempRoot, 'story-5300-ci-digest.json'),
      JSON.stringify({ ...DIGEST, headSha: 'head-1' }),
    );
    const provider = stubProvider();
    const result = await runFileCiGap({
      ...BASE,
      digest: undefined,
      tempRoot,
      cwd: process.cwd(),
      verdict: 'pre-existing',
      owner: 'consumer',
      ports: stubPorts(),
      provider,
    });
    assert.equal(result.rerunAllowance, null);
    const onDisk = JSON.parse(
      readFileSync(path.join(tempRoot, 'story-5300-ci-digest.json'), 'utf8'),
    );
    assert.equal(onDisk.rerunAllowance, undefined);
    assert.match(provider.posted[0].body, /does \*\*not\*\* license a re-run/);
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it('writes no allowance on a dry run', async () => {
    const tempRoot = makeTempDir('mandrel-ci-gap-');
    writeFileSync(
      path.join(tempRoot, 'story-5300-ci-digest.json'),
      JSON.stringify({ ...DIGEST, headSha: 'head-1' }),
    );
    const result = await runFileCiGap({
      ...BASE,
      digest: undefined,
      tempRoot,
      cwd: process.cwd(),
      verdict: 'capacity',
      owner: 'framework',
      dryRun: true,
      ports: stubPorts(),
    });
    assert.equal(result.rerunAllowance, null);
    const onDisk = JSON.parse(
      readFileSync(path.join(tempRoot, 'story-5300-ci-digest.json'), 'utf8'),
    );
    assert.equal(onDisk.rerunAllowance, undefined);
    rmSync(tempRoot, { recursive: true, force: true });
  });
});

/**
 * `governance-label`: an operator-approved label started a
 * fresh green run on the red head. Proven transition → allowance + audit
 * comment, no intake filing; unproven → refusal, nothing written.
 */
describe('file-ci-gap — governance-label recovery', () => {
  const LABEL = 'migration:destructive-ok';
  const RED_AT = '2026-11-01T10:00:00.000Z';
  const history = (overrides = {}) => ({
    labels: [LABEL],
    events: [
      {
        event: 'labeled',
        label: { name: LABEL },
        actor: { login: 'repo-admin' },
        created_at: '2026-11-01T10:05:00Z',
      },
    ],
    ...overrides,
  });

  function setup() {
    const tempRoot = makeTempDir('mandrel-ci-gap-gov-');
    const digestPath = path.join(tempRoot, 'story-5300-ci-digest.json');
    writeFileSync(
      digestPath,
      JSON.stringify({ ...DIGEST, headSha: 'head-1', generatedAt: RED_AT }),
    );
    return { tempRoot, digestPath };
  }

  function recover(tempRoot, overrides = {}) {
    const filed = [];
    const provider = stubProvider();
    const run = runFileCiGap({
      ...BASE,
      digest: undefined,
      tempRoot,
      cwd: process.cwd(),
      verdict: 'governance-label',
      label: LABEL,
      ports: stubPorts({
        createIssue: async (args) => {
          filed.push(args);
          return { url: null, number: null, error: null };
        },
      }),
      provider,
      labelHistoryFn: () => history(),
      greenRunFn: () => ({
        runId: '200',
        url: 'https://github.com/acme/product/actions/runs/200',
      }),
      ...overrides,
    });
    return { run, filed, provider };
  }

  it('records the allowance and an audit comment, and files no intake issue', async () => {
    const { tempRoot, digestPath } = setup();
    const { run, filed, provider } = recover(tempRoot);
    const result = await run;
    assert.equal(result.issue, null);
    assert.equal(filed.length, 0, 'a recovery is not a CI gap');
    assert.equal(result.rerunAllowance.verdict, 'governance-label');
    assert.equal(result.rerunAllowance.headSha, 'head-1');
    assert.equal(result.rerunAllowance.evidence.actor, 'repo-admin');
    const onDisk = JSON.parse(readFileSync(digestPath, 'utf8'));
    assert.deepEqual(onDisk.rerunAllowance, result.rerunAllowance);
    const body = provider.posted[0].body;
    assert.equal(provider.posted[0].type, 'friction');
    assert.match(body, /migration:destructive-ok/);
    assert.match(body, /@repo-admin/);
    assert.match(body, /actions\/runs\/34553187641/, 'names the red run');
    assert.match(body, /actions\/runs\/200/, 'names the green run');
    assert.doesNotMatch(
      JSON.stringify(provider.labelWrites),
      /friction::/,
      'no friction:: label is applied',
    );
    rmSync(tempRoot, { recursive: true, force: true });
  });

  for (const [why, overrides] of [
    ['--label is missing', { label: null }],
    [
      'the label is no longer on the PR',
      { labelHistoryFn: () => history({ labels: [] }) },
    ],
    [
      'the only labeled event predates the red',
      {
        labelHistoryFn: () =>
          history({
            events: [
              {
                event: 'labeled',
                label: { name: LABEL },
                actor: { login: 'x' },
                created_at: '2026-11-01T09:00:00Z',
              },
            ],
          }),
      },
    ],
    ['the label history is unreadable', { labelHistoryFn: () => null }],
  ]) {
    it(`refuses and writes nothing when ${why}`, async () => {
      const { tempRoot, digestPath } = setup();
      const { run, provider } = recover(tempRoot, overrides);
      await assert.rejects(run);
      const onDisk = JSON.parse(readFileSync(digestPath, 'utf8'));
      assert.equal(onDisk.rerunAllowance, undefined);
      assert.equal(provider.posted.length, 0);
      rmSync(tempRoot, { recursive: true, force: true });
    });
  }

  it('writes nothing on a dry run but still proves the transition', async () => {
    const { tempRoot, digestPath } = setup();
    const { run, provider } = recover(tempRoot, { dryRun: true });
    const result = await run;
    assert.equal(result.decision, 'dry-run');
    assert.equal(result.evidence.label, LABEL);
    assert.equal(
      JSON.parse(readFileSync(digestPath, 'utf8')).rerunAllowance,
      undefined,
    );
    assert.equal(provider.posted.length, 0);
    rmSync(tempRoot, { recursive: true, force: true });
  });
});

describe('file-ci-gap — digest root derived from config', () => {
  it('reads the digest the writer placed under a configured tempRoot', async () => {
    const cwd = makeTempDir('mandrel-ci-gap-cwd-');
    const tempRoot = 'scratch/ci';
    mkdirSync(path.join(cwd, tempRoot), { recursive: true });
    const written = writeCiDigest({
      storyId: 5300,
      prNumber: 42,
      headSha: 'head-cfg',
      failures: [{ name: 'Launch-journey e2e canary', outcome: 'failure' }],
      tempRoot,
      cwd,
      checkRunFn: () => ({ runId: 77, url: 'https://example.test/runs/77' }),
      logTailFn: () => 'boom\n',
    });
    assert.equal(
      written.jsonPath,
      path.join(cwd, tempRoot, 'story-5300-ci-digest.json'),
    );

    const result = await runFileCiGap({
      ...BASE,
      digest: undefined,
      config: { ...CONFIG, project: { paths: { tempRoot } } },
      cwd,
      verdict: 'capacity',
      owner: 'platform',
      evidence: 'proof',
      ports: stubPorts(),
      provider: stubProvider(),
    });

    assert.deepEqual(result.errors, []);
    assert.equal(result.rerunAllowance.headSha, 'head-cfg');
    const onDisk = JSON.parse(readFileSync(written.jsonPath, 'utf8'));
    assert.deepEqual(onDisk.rerunAllowance, result.rerunAllowance);
  });
});
