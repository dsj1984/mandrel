import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { spawnStreamAsync } from '../../../.agents/scripts/lib/child-exec.js';
import { LIGHT_RECEIPT_MARKER } from '../../../.agents/scripts/lib/orchestration/light-suitability.js';
import {
  judgingAcceptance,
  readStoryContract,
  readVerifyWaivers,
} from '../../../.agents/scripts/lib/orchestration/story-contract.js';
import { stepVerify } from '../../../.agents/scripts/lib/orchestration/story-handoff/verify.js';
import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';
import { makeGitRepo, runGit } from '../../fixtures/git-fixture.js';

const HEAD = 'a'.repeat(40);
const DIGESTS = { tree: 'tree-1', code: 'code-1' };
const PASS = 'node -e "process.exit(0)"';
const FAIL = 'node -e "console.log(1); process.exit(3)"';
const OTHER = 'node missing-script.js';

let dir;
beforeEach(() => {
  dir = makeTempDir('handoff-verify-');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Real shell children over a git double whose log is `log`. */
function context({ verify, log = '', results = {} }) {
  const spawned = [];
  return {
    spawned,
    contract: { acceptance: [], verify },
    cwd: dir,
    baseBranch: 'main',
    head: HEAD,
    env: { ...process.env, MY_API_KEY: 'planted' },
    state: { results },
    digests: DIGESTS,
    stream: {},
    verifyWaivers: [],
    stepName: 'verify',
    storyProgress: { evidence: () => {} },
    progress: () => {},
    evidencePathFor: (name) => path.join(dir, `${name}.log`),
    git: () => ({ status: 0, stdout: log }),
    runCommand: (cmd, args, opts) => {
      spawned.push({ line: args.at(-1), opts });
      return spawnStreamAsync(cmd, args, opts);
    },
  };
}

describe('stepVerify', () => {
  it('runs scoped entries only, in the worktree, and keeps the pass for the content', async () => {
    const ctx = context({
      verify: [`${PASS} (unit)`, 'npm test', 'manual: look at it'],
    });
    const first = await stepVerify(ctx);
    assert.equal(first.outcome, 'ran');
    assert.equal(ctx.spawned.length, 1);
    const [{ opts }] = ctx.spawned;
    assert.equal(opts.cwd, dir);
    assert.equal(opts.env.MANDREL_HANDOFF_STEP, 'verify');
    assert.equal(opts.env.MY_API_KEY, undefined);
    const second = await stepVerify(ctx);
    assert.equal(second.skippedByCredit, true);
    assert.equal(ctx.spawned.length, 1);
  });

  it('names every failing command in one stop and credits nothing', async () => {
    const ctx = context({
      verify: [FAIL, PASS, OTHER, 'node --test gone.test.js'],
    });
    const stop = await stepVerify(ctx);
    assert.equal(stop.stop, 'fix-required');
    assert.equal(stop.cause, 'verify');
    assert.deepEqual(
      stop.findings.map((f) => f.check),
      ['verify', 'verify', 'verify'],
    );
    assert.ok(stop.detail.includes(`\`${FAIL}\` exited 3`));
    assert.ok(stop.detail.includes(`\`${OTHER}\` exited 1`));
    assert.match(stop.detail, /selects no test file at gone\.test\.js/);
    assert.match(stop.detail, /Verify-waiver:/);
    assert.equal(stop.evidencePath, path.join(dir, 'verify-1.log'));
    assert.equal(ctx.state.results.verify, undefined);
  });

  it('a waiver lets the entry it names through and is listed', async () => {
    const ctx = context({
      verify: [FAIL, PASS],
      log: `feat: x\n\nVerify-waiver: ${FAIL} — the registry is down\n`,
    });
    const result = await stepVerify(ctx);
    assert.equal(result.outcome, 'ran');
    assert.equal(ctx.spawned.length, 1);
    assert.deepEqual(ctx.verifyWaivers, [
      { command: FAIL, reason: 'the registry is down' },
    ]);
  });

  it('a pass does not cover an entry added since, or changed content', async () => {
    const passed = async () => {
      const ctx = context({ verify: [PASS] });
      await stepVerify(ctx);
      return ctx;
    };
    const added = await passed();
    added.contract.verify = [PASS, 'node -p 1'];
    assert.equal((await stepVerify(added)).outcome, 'ran');
    const changed = await passed();
    changed.digests = { tree: 'tree-2', code: 'code-1' };
    assert.equal((await stepVerify(changed)).outcome, 'ran');
  });

  it('a Story with no scoped entry has no verify step', async () => {
    assert.deepEqual(await stepVerify(context({ verify: ['npm test'] })), []);
  });
});

describe('readVerifyWaivers', () => {
  const read = (log, entries) =>
    readVerifyWaivers({
      cwd: dir,
      base: 'origin/main',
      head: 'HEAD',
      entries,
      git: () => ({ status: 0, stdout: log }),
    });

  it('reads a real commit whose waiver sits above a Co-Authored-By paragraph', () => {
    const root = makeGitRepo();
    const base = runGit(root, 'rev-parse', 'HEAD').trim();
    const identity = ['-c', 'user.name=T', '-c', 'user.email=t@example.com'];
    const paragraphs = [
      'feat: x',
      'Verify-waiver: npm run e2e — no browser here',
      'Co-Authored-By: Someone <s@example.com>',
    ].flatMap((text) => ['-m', text]);
    runGit(root, ...identity, 'commit', '--allow-empty', ...paragraphs);
    assert.deepEqual(
      readVerifyWaivers({
        cwd: root,
        base,
        head: 'HEAD',
        entries: ['npm run e2e (e2e)'],
      }),
      [{ command: 'npm run e2e', reason: 'no browser here' }],
    );
    rmSync(root, { recursive: true, force: true });
  });

  it('joins indented continuations and matches a command holding a separator', () => {
    const command = 'npm run e2e -- --grep a - b';
    assert.deepEqual(
      read(`Verify-waiver: \`npm run e2e -- --grep\n  a - b\`\n  — down\n`, [
        'npm run e2e',
        command,
      ]),
      [{ command, reason: 'down' }],
    );
  });

  it('a reasonless line for a longer entry never waives the shorter one', () => {
    const entries = ['npm run e2e', 'npm run e2e -- smoke'];
    assert.deepEqual(read('Verify-waiver: npm run e2e -- smoke', entries), []);
    assert.deepEqual(
      read('Verify-waiver: npm run e2e -- smoke — down', entries),
      [{ command: 'npm run e2e -- smoke', reason: 'down' }],
    );
  });

  it('ignores a missing reason, an unknown command, a mid-line mention and a failed log', () => {
    const entries = ['npm run e2e'];
    for (const log of [
      'Verify-waiver: npm run e2e',
      'Verify-waiver: npm run other — why',
      'Verify-waiver: npm run e2e -- --grep x — why',
      'Verify-waiver: npm run e2e -- smoke',
      'Verify-waiver: npm run e2e -- smoke — why',
      'see Verify-waiver: npm run e2e — why',
    ]) {
      assert.deepEqual(read(log, entries), [], log);
    }
    const failing = (git) =>
      readVerifyWaivers({ cwd: dir, base: 'b', head: 'h', entries, git });
    assert.deepEqual(
      failing(() => ({ status: 128 })),
      [],
    );
    assert.deepEqual(
      failing(() => {
        throw new Error('no git');
      }),
      [],
    );
  });
});

describe('readStoryContract', () => {
  const provider = (body) => ({
    getTicket: async () => ({ title: 'A Story', body }),
  });

  it('returns both lists, empty when a section is absent', async () => {
    assert.deepEqual(
      await readStoryContract({
        storyId: 7,
        provider: () =>
          provider('## Goal\ng\n\n## Acceptance\n- [ ] AC-1: it holds\n'),
      }),
      {
        acceptance: ['it holds'],
        verify: [],
        light: false,
        title: 'A Story',
      },
    );
  });

  it('reads the light marker from the same request', async () => {
    let reads = 0;
    const body = `## Goal\ng\n\n## Acceptance\n- [ ] AC-1: it holds\n\n${LIGHT_RECEIPT_MARKER}\n`;
    const contract = await readStoryContract({
      storyId: 7,
      provider: {
        getTicket: async () => {
          reads += 1;
          return { title: 'A Story', body };
        },
      },
    });
    assert.deepEqual(contract, {
      acceptance: ['it holds'],
      verify: [],
      light: true,
      title: 'A Story',
    });
    assert.equal(reads, 1);
  });

  it('reads any failure as null', async () => {
    for (const given of [
      null,
      provider(undefined),
      () => {
        throw new Error('no token');
      },
    ]) {
      assert.equal(
        await readStoryContract({ storyId: 7, provider: given }),
        null,
      );
    }
  });

  it('rejects on a used-up GitHub limit, which names the reset', async () => {
    const limit = Object.assign(new Error('it resets at X'), {
      kind: 'primary',
    });
    const refused = {
      getTicket: async () => {
        throw limit;
      },
    };
    await assert.rejects(
      readStoryContract({ storyId: 7, provider: refused }),
      limit,
    );
  });
});

describe('judgingAcceptance', () => {
  const judge = async ({ contract, provider = null }) => {
    const warnings = [];
    const review = judgingAcceptance(async (opts) => opts, {
      contract,
      deferPost: true,
      progress: (_tag, message) => warnings.push(message),
    });
    const opts = await review({
      ticketId: 7,
      cwd: dir,
      baseRef: 'origin/main',
      headRef: HEAD,
      provider,
      gitSpawnFn: () => ({
        status: 0,
        stdout: 'Verify-waiver: npm run e2e — no browser\n',
      }),
    });
    assert.equal(opts.deferPost, true);
    return { acceptance: opts.acceptance, warnings };
  };

  it('hands the review the criteria and the waivers that name an entry', async () => {
    const { acceptance, warnings } = await judge({
      contract: { acceptance: ['it holds'], verify: ['npm run e2e'] },
    });
    assert.deepEqual(acceptance, {
      criteria: ['it holds'],
      waivers: [{ command: 'npm run e2e', reason: 'no browser' }],
    });
    assert.deepEqual(warnings, []);
  });

  it('close reads the body itself, and an unreadable one is a warning', async () => {
    const body = '## Goal\ng\n\n## Acceptance\n- [ ] AC-1: it holds\n';
    const read = await judge({
      provider: { getTicket: async () => ({ body }) },
    });
    assert.deepEqual(read.acceptance.criteria, ['it holds']);
    const unread = await judge({ contract: null });
    assert.deepEqual(unread.acceptance, { criteria: null, waivers: [] });
    assert.match(unread.warnings[0], /#7's body could not be read/);
  });
});
