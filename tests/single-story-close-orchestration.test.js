/**
 * tests/single-story-close-orchestration.test.js — coverage for the
 * orchestration body of `single-story-close.js` (Story #1827).
 *
 * The companion file `single-story-close-auto-merge.test.js` covers the
 * `parsePrNumber` + `enableAutoMergeWith` helpers in isolation. This file
 * exercises the two larger surfaces the standalone-close path depends on:
 *
 *   - `ensurePullRequestWith` — the gh-probe / gh-create branch pair, plus
 *     the fall-through path when `gh pr list` errors and the recovery
 *     path through a successful `gh pr create`.
 *   - `runSingleStoryClose` — the orchestration sequence from
 *     `agent::executing` → push → PR open/reuse → auto-merge toggle →
 *     `agent::done`. Validation, push, gh, and worktree-reap collaborators
 *     are stubbed via per-test `t.mock.module` so each scenario owns its
 *     own collaborator behaviour.
 *
 * Notes on mocking strategy:
 *   - We mock `node:child_process` (for `execFileSync` calls inside
 *     `ensurePullRequestWith`) and the SUT's internal dependencies
 *     (`./lib/git-utils.js`, `./lib/close-validation/` modules,
 *     `./lib/worktree-manager.js`). Each test re-imports the SUT with a
 *     cache-busting query string so it picks up its own mocks. The
 *     `childProcessMock` helper spreads the real builtin's exports so
 *     sibling modules that import `spawn`/`spawnSync` keep working.
 *   - The story-state collaborator is the canonical `injectedProvider`
 *     seam already exposed by the SUT.
 */

import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BASELINES_GATE_NAMES as REAL_BASELINES_GATE_NAMES } from '../.agents/scripts/lib/close-validation/gates.js';
import {
  buildEvent,
  encodeEventComment,
} from '../.agents/scripts/lib/coordination/event.js';
import { readDeferralMarker } from '../.agents/scripts/lib/coverage-deferral.js';
import {
  createGh,
  GhExecError,
  setGraphqlAvailability,
} from '../.agents/scripts/lib/gh-exec.js';
import { forEachLine } from '../.agents/scripts/lib/observability/signals-writer.js';
import { ensurePullRequestWith } from '../.agents/scripts/lib/orchestration/single-story-close/phases/pull-request.js';
import { makeTempDir } from '../.agents/scripts/lib/test-temp.js';
import { makeChannelProvider } from './helpers/coordination-channel.js';

const REPO_ROOT = path
  .resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  .replace(/\\/g, '/');

const SUT_URL = pathToFileURL(
  path.resolve(REPO_ROOT, '.agents/scripts/single-story-close.js'),
).href;
const GIT_UTILS_URL = pathToFileURL(
  path.resolve(REPO_ROOT, '.agents/scripts/lib/git-utils.js'),
).href;
const CLOSE_VALIDATION_GATES_URL = pathToFileURL(
  path.resolve(REPO_ROOT, '.agents/scripts/lib/close-validation/gates.js'),
).href;
const CLOSE_VALIDATION_RUNNER_URL = pathToFileURL(
  path.resolve(REPO_ROOT, '.agents/scripts/lib/close-validation/runner.js'),
).href;

/**
 * Apply a close-validation mock across the split modules (Story #3994):
 * `buildDefaultGates` now lives in `close-validation/gates.js` and
 * `runCloseValidation` in `close-validation/runner.js`, so a single
 * legacy-shaped `{ namedExports }` bag is fanned out to both URLs.
 */
function mockCloseValidation(t, { namedExports }) {
  const { buildDefaultGates, runCloseValidation } = namedExports;
  t.mock.module(CLOSE_VALIDATION_GATES_URL, {
    namedExports: {
      // Story #5172 — `single-story-close/runner.js` statically imports the
      // split baselines gate names alongside the builder, so a mock that
      // omits them fails to link the module under test.
      BASELINES_GATE_NAMES: REAL_BASELINES_GATE_NAMES,
      buildDefaultGates,
    },
  });
  t.mock.module(CLOSE_VALIDATION_RUNNER_URL, {
    namedExports: { runCloseValidation },
  });
}
const WORKTREE_MANAGER_URL = pathToFileURL(
  path.resolve(REPO_ROOT, '.agents/scripts/lib/worktree-manager.js'),
).href;
// Story #4860 — the merge wait is not an injection seam on the runner, so the
// lease-retention tests below stub the phase at its module URL to drive a
// chosen terminal (landed / blocked) without a live PR.
const CONFIRM_MERGE_PHASE_URL = pathToFileURL(
  path.resolve(
    REPO_ROOT,
    '.agents/scripts/lib/orchestration/single-story-close/phases/confirm-merge.js',
  ),
).href;
const POST_LAND_URL = pathToFileURL(
  path.resolve(
    REPO_ROOT,
    '.agents/scripts/lib/orchestration/single-story-close/phases/post-land.js',
  ),
).href;
// Story #2990: the close-tail phases reach `gh` through the
// `lib/gh-exec.js` facade rather than direct `execFileSync('gh', …)`
// calls. Tests inject a fake `gh` facade via `injectedGh` (or pass it
// directly to `ensurePullRequestWith`) instead of mocking the module URL.
/**
 * Build a fake `lib/gh-exec.js` `gh` facade for direct injection into
 * `runSingleStoryClose({ injectedGh })`, `ensurePullRequestWith({ gh })`,
 * and `enableAutoMergeWith({ gh })`. The `handler(args)` callback receives
 * the argv that would have been passed to `gh` (e.g. `['pr', 'list',
 * '--head', 'story-1234', '--state', 'open', '--json', 'url']`) and may
 * either return a value or throw. For `pr list` calls (which carry
 * `--json`) the handler returns the array shape `gh --json` would emit
 * (e.g. `[{ url: 'https://…' }]`, or `[]` for "no PR"). For
 * `pr create` / `pr merge` calls (no `--json`) the handler returns the
 * URL string the legacy `execFileSync` shim used to return; the wrapper
 * normalizes it into the `{ stdout, stderr, code }` envelope the
 * `lib/gh-exec.js` facade actually produces.
 *
 * Story #2990 replaced the previous `node:child_process` /
 * `execFileSync` mock once the phase code stopped spawning `gh`
 * directly and started routing through the facade.
 */
function makeFakeGh(handler) {
  const dispatch = async (args) => {
    const wantsJson = Array.isArray(args) && args.includes('--json');
    const raw = handler(args);
    if (wantsJson) return raw ?? [];
    const text = typeof raw === 'string' ? raw : (raw?.stdout ?? '');
    return { stdout: text, stderr: '', code: 0 };
  };
  return {
    pr: {
      list: (flags = [], fields) =>
        dispatch([
          'pr',
          'list',
          ...flags,
          ...(Array.isArray(fields) && fields.length
            ? ['--json', fields.join(',')]
            : []),
        ]),
      create: (flags = []) => dispatch(['pr', 'create', ...flags]),
      merge: (id, flags = []) =>
        dispatch(['pr', 'merge', String(id), ...flags]),
      view: (id, fields) =>
        dispatch([
          'pr',
          'view',
          String(id),
          ...(Array.isArray(fields) && fields.length
            ? ['--json', fields.join(',')]
            : []),
        ]),
    },
  };
}

function makeFakeProvider({
  initialStory = {
    id: 1234,
    state: 'open',
    title: 'Test story',
    labels: ['agent::executing'],
  },
  updateThrows = false,
} = {}) {
  let story = { ...initialStory };
  const updates = [];
  return {
    getTicket: async () => ({ ...story }),
    updateTicket: async (id, patch) => {
      updates.push({ id, patch });
      if (updateThrows) throw new Error('provider failure');
      story = { ...story, ...patch };
    },
    _story: () => story,
    _updates: () => updates,
  };
}

// Isolate the on-disk project-meta cache (issue #4555). The close flip routes
// through `transitionTicketState` → ColumnSync, which reads and WRITES
// `<tempRoot>/cache/project-meta.json`; a relative tempRoot anchors to the MAIN
// checkout, so with no config the board-sync case below wrote its `owner/1`
// fixture ids (`PROJ`/`FIELD`) into the cache real `/mandrel-deliver` runs consume. An
// ABSOLUTE tempRoot is used verbatim (`temp-paths.js#anchorTempRoot`), so this
// can never reach the shared file.
let tempRoot;
beforeEach(() => {
  tempRoot = makeTempDir('mandrel-colsync-');
});
afterEach(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

/**
 * Isolation is OFF by default: with it on, close recreates a missing Story
 * worktree before any git operation (Story #5533), which these scenarios —
 * all about later phases — never provision. Tests of that recreation opt in.
 */
function fakeConfig({
  baseBranch = 'main',
  reapOnSuccess = false,
  worktreeRoot = '.no-such-worktree-root',
  worktreeEnabled = false,
  autoMerge,
} = {}) {
  return {
    project: { baseBranch, commands: {}, paths: { tempRoot } },
    delivery: {
      worktreeIsolation: {
        enabled: worktreeEnabled,
        root: worktreeRoot,
        reapOnSuccess,
      },
      ...(autoMerge ? { ci: { autoMerge } } : {}),
    },
  };
}

function defaultGitUtilsMock({ pushImpl } = {}) {
  return {
    namedExports: {
      getStoryBranch: (storyId) => `story-${Number(storyId)}`,
      gitSync:
        pushImpl ?? ((..._args) => ({ status: 0, stdout: '', stderr: '' })),
      // Story #2580 sync-from-base imports these at module load. Even
      // with `skipSync: true` the static import resolves, so the mock
      // must surface no-op variants or the loader throws.
      gitFetchWithRetry: async (..._args) => ({
        status: 0,
        stdout: '',
        stderr: '',
      }),
      gitPullWithRetry: async (..._args) => ({
        status: 0,
        stdout: '',
        stderr: '',
      }),
      // Story #4543 — the shared land tail (`phases/post-land.js`) reaps the
      // local story ref and fast-forwards the base in-process, so `gitSpawn`
      // is now in the close import graph via `post-land.js` and the
      // `git-cleanup/phases/git-probes-ff.js` fast-forward probes. Same rule
      // as the sync imports above: the static import resolves regardless of
      // whether the tail runs, so the mock must surface a no-op variant or
      // the loader throws "does not provide an export named 'gitSpawn'".
      // status:1 = "ref absent", which is the tail's idempotent no-op path.
      //
      // Story #5325 — the review phase resolves `origin/<base>` through this
      // same export and scores nothing until it succeeds, so that one
      // `rev-parse` answers; every other probe keeps the "ref absent" reply.
      gitSpawn: (_cwd, ...args) =>
        args[0] === 'rev-parse' && `${args.at(-1)}`.startsWith('origin/')
          ? { status: 0, stdout: 'deadbeefdeadbeef\n', stderr: '' }
          : { status: 1, stdout: '', stderr: '' },
      // refs #3685 — single-story-close now reaches its phase chain (via the
      // lazily-imported runner) only after this mock is installed, so the
      // `changed-files.js` → `createGitInterface` import resolves against the
      // mock. Surface the same drop-in interface shape the real module
      // returns, or the loader throws "does not provide an export".
      createGitInterface: (..._args) => ({
        gitSync: (..._a) => '',
        gitSpawn: (..._a) => ({ status: 0, stdout: '', stderr: '' }),
        gitFetchWithRetry: async (..._a) => ({
          status: 0,
          stdout: '',
          stderr: '',
        }),
        gitPullWithRetry: async (..._a) => ({
          status: 0,
          stdout: '',
          stderr: '',
        }),
      }),
      // Close reads the coordination inbox, loaded on first use, and the
      // inbox imports this. A load that fails to link is cached for the
      // process, so every mock surfaces it, not only the tests that read.
      parseStoryBranch: (..._args) => null,
    },
  };
}

function defaultCloseValidationMock({
  validation = { ok: true, failed: [] },
} = {}) {
  return {
    namedExports: {
      buildDefaultGates: () => [],
      runCloseValidation: async () => validation,
    },
  };
}

function defaultWorktreeManagerMock() {
  return {
    namedExports: {
      WorktreeManager: class {
        async reap() {
          /* no-op stub */
        }
      },
      // Story #4543 — the land tail's fast-forward probes
      // (`git-cleanup/phases/git-probes.js`) statically import this, so it is
      // now in the close import graph and the mock must surface it or the
      // loader throws. Returns no worktrees: the tail's probes then take
      // their no-op paths.
      parseWorktreePorcelain: (..._args) => [],
    },
  };
}

/**
 * Story #2839 — stub the Story-scope review runner so the orchestration
 * tests never reach the real `runCodeReview` (which would shell out to
 * the native review adapter and try to `git diff main...story-<id>` in
 * the test cwd). The default returns a clean envelope with no findings;
 * tests that care about review semantics pass their own stub.
 */
function noopReview() {
  return async () => ({
    status: 'ok',
    severity: { critical: 0, high: 0, medium: 0, suggestion: 0 },
    posted: false,
    postedCommentId: null,
    commentTargetId: 0,
    halted: false,
    blockerReason: null,
  });
}

describe('ensurePullRequestWith', () => {
  it('reuses an existing open PR when gh pr list returns a URL', async () => {
    const calls = [];
    const gh = makeFakeGh((args) => {
      calls.push(args.slice());
      if (args[1] === 'list') {
        return [{ url: 'https://github.com/owner/repo/pull/42' }];
      }
      throw new Error(`unexpected gh call: ${args.join(' ')}`);
    });
    const url = await ensurePullRequestWith({
      cwd: '/repo',
      storyId: 1234,
      storyTitle: 'Test story',
      storyBranch: 'story-1234',
      baseBranch: 'main',
      gh,
    });
    assert.deepEqual(url, {
      url: 'https://github.com/owner/repo/pull/42',
      alreadyMerged: false,
      created: false,
    });
    assert.equal(calls.length, 1, 'gh pr create must not run when list hits');
    assert.equal(calls[0][1], 'list');
  });

  it('creates a fresh PR when gh pr list returns empty', async () => {
    const calls = [];
    const gh = makeFakeGh((args) => {
      calls.push(args.slice());
      if (args[1] === 'list') return [];
      if (args[1] === 'create') {
        return 'https://github.com/owner/repo/pull/100\n';
      }
      throw new Error(`unexpected gh call: ${args.join(' ')}`);
    });
    const url = await ensurePullRequestWith({
      cwd: '/repo',
      storyId: 1234,
      storyTitle: 'Test story',
      storyBranch: 'story-1234',
      baseBranch: 'main',
      gh,
    });
    assert.equal(url.url, 'https://github.com/owner/repo/pull/100');
    assert.equal(url.created, true);
    assert.equal(url.alreadyMerged, false);
    assert.equal(calls.length, 2);
    const createArgs = calls[1];
    assert.equal(createArgs[1], 'create');
    assert.ok(createArgs.includes('--base'));
    assert.ok(createArgs.includes('main'));
    assert.ok(createArgs.includes('--head'));
    assert.ok(createArgs.includes('story-1234'));
    const titleIdx = createArgs.indexOf('--title');
    // Story #3969: a non-conventional storyTitle is normalized to
    // Conventional-Commit form so the squash subject parses for
    // release-please. `Test story` is not conventional and `/repo` has no
    // real branch to derive a type from, so it defaults to `chore` with a
    // lowercased description, keeping the `(#id)` reference.
    assert.equal(createArgs[titleIdx + 1], 'chore: test story (#1234)');
    const bodyIdx = createArgs.indexOf('--body');
    assert.match(createArgs[bodyIdx + 1], /Closes #1234/);
  });

  it('falls back to gh pr create when gh pr list throws', async () => {
    const calls = [];
    const gh = makeFakeGh((args) => {
      calls.push(args.slice());
      if (args[1] === 'list') throw new Error('auth required');
      return 'https://github.com/owner/repo/pull/200\n';
    });
    const url = await ensurePullRequestWith({
      cwd: '/repo',
      storyId: 9,
      storyTitle: '',
      storyBranch: 'story-9',
      baseBranch: 'main',
      gh,
    });
    assert.equal(url.url, 'https://github.com/owner/repo/pull/200');
    const createCall = calls[1];
    const titleIdx = createCall.indexOf('--title');
    assert.equal(
      createCall[titleIdx + 1],
      'chore: story #9 (#9)',
      'empty storyTitle falls back to the conventional `chore: story #<id> (#<id>)` form (Story #3969)',
    );
  });

  it('throws when gh pr create fails', async () => {
    const gh = makeFakeGh((args) => {
      if (args[1] === 'list') return [];
      if (args[1] === 'create') throw new Error('rate limit');
      throw new Error('unreachable');
    });
    await assert.rejects(
      ensurePullRequestWith({
        cwd: '/repo',
        storyId: 5,
        storyTitle: 'X',
        storyBranch: 'story-5',
        baseBranch: 'main',
        gh,
      }),
      /gh pr create.*failed/i,
    );
  });
});

/**
 * Story #4873 — an already-merged PR is not an absent PR, and an empty diff
 * is not a pull request.
 *
 * Both halves guard the same measured incident: a resumed close pushed the
 * branch, the push turned the checks green, armed auto-merge landed the
 * ORIGINAL PR server-side, and the resumed close — probing `--state open`
 * only — saw no PR, opened a second one against a branch now identical to
 * base, and squash-merged a zero-file commit onto `main`.
 */
describe('ensurePullRequestWith — a reused PR carries the deferral marker', () => {
  const URL = 'https://github.com/owner/repo/pull/7';
  const BODY = 'Closes #1234\n\n_Auto-opened by `/mandrel-deliver`._';

  async function reuse({ body, coverageDeferred, editThrows = false }) {
    const edits = [];
    const gh = {
      pr: {
        list: async () => [{ url: URL, state: 'OPEN', body }],
        edit: async (id, flags) => {
          if (editThrows) throw new Error('HTTP 502');
          edits.push({ id, body: flags[flags.indexOf('--body') + 1] });
        },
      },
    };
    const out = await ensurePullRequestWith({
      cwd: '/repo',
      storyId: 1234,
      storyTitle: 'Test story',
      storyBranch: 'story-1234',
      baseBranch: 'main',
      gh,
      coverageDeferred,
    });
    return { out, edits };
  }

  it('writes the marker onto a body that has none', async () => {
    const { out, edits } = await reuse({
      body: BODY,
      coverageDeferred: 'over-budget',
    });
    assert.equal(out.created, false);
    assert.equal(edits.length, 1);
    assert.equal(edits[0].id, URL);
    assert.equal(readDeferralMarker(edits[0].body), 'over-budget');
    assert.match(edits[0].body, /^Closes #1234\n\nCoverage deferred to CI/);
    assert.match(edits[0].body, /over-budget\n\n_Auto-opened/);
  });

  it('replaces a different marker with exactly one key line', async () => {
    const stale = [
      'Closes #1234',
      '',
      'Coverage deferred to CI: CI is the coverage and CRAP ratchet of record (suiteOfRecord: ci).',
      'Coverage-deferred: suite-of-record-ci',
      '',
      '_Auto-opened by `/mandrel-deliver`._',
    ].join('\n');
    const { edits } = await reuse({
      body: stale,
      coverageDeferred: 'over-budget',
    });
    assert.equal(edits[0].body.match(/^Coverage-deferred:/gm).length, 1);
    assert.equal(readDeferralMarker(edits[0].body), 'over-budget');
    assert.doesNotMatch(edits[0].body, /suiteOfRecord/);
    assert.match(edits[0].body, /over-budget\n\n_Auto-opened/);
  });

  it('leaves a matching marker, or a null reason, untouched', async () => {
    const marked = `Closes #1234\nCoverage-deferred: over-budget`;
    const matching = await reuse({
      body: marked,
      coverageDeferred: 'over-budget',
    });
    assert.equal(matching.edits.length, 0);
    const unmeasured = await reuse({ body: marked, coverageDeferred: null });
    assert.equal(unmeasured.edits.length, 0);
  });

  it('fails closed when the marker cannot be written', async () => {
    await assert.rejects(
      reuse({ body: BODY, coverageDeferred: 'over-budget', editThrows: true }),
      /could not write `Coverage-deferred: over-budget` onto .*pull\/7/,
    );
  });
});

describe('ensurePullRequestWith — duplicate empty PR guards (Story #4873)', () => {
  it('AC-1: reports an already-merged PR on the head instead of opening a second one', async () => {
    const calls = [];
    const gh = makeFakeGh((args) => {
      calls.push(args.slice());
      if (args[1] === 'list') {
        return [
          {
            url: 'https://github.com/owner/repo/pull/77',
            state: 'MERGED',
            mergedAt: '2026-07-31T10:00:00Z',
          },
        ];
      }
      throw new Error(`unexpected gh call: ${args.join(' ')}`);
    });
    const outcome = await ensurePullRequestWith({
      cwd: '/repo',
      storyId: 4873,
      storyTitle: 'Test story',
      storyBranch: 'story-4873',
      baseBranch: 'main',
      gh,
    });
    assert.deepEqual(outcome, {
      url: 'https://github.com/owner/repo/pull/77',
      alreadyMerged: true,
      created: false,
    });
    assert.equal(
      calls.length,
      1,
      'gh pr create must NOT run when the head already has a merged PR',
    );
    assert.ok(
      calls[0].includes('all'),
      'the probe must ask for --state all, not just open',
    );
  });

  it('AC-1: a live PR still wins over a merged one on the same head', async () => {
    const gh = makeFakeGh((args) => {
      if (args[1] === 'list') {
        return [
          {
            url: 'https://github.com/owner/repo/pull/70',
            state: 'MERGED',
            mergedAt: '2026-07-30T10:00:00Z',
          },
          { url: 'https://github.com/owner/repo/pull/78', state: 'OPEN' },
        ];
      }
      throw new Error(`unexpected gh call: ${args.join(' ')}`);
    });
    const outcome = await ensurePullRequestWith({
      cwd: '/repo',
      storyId: 4873,
      storyTitle: 'Test story',
      storyBranch: 'story-4873',
      baseBranch: 'main',
      gh,
    });
    assert.equal(outcome.url, 'https://github.com/owner/repo/pull/78');
    assert.equal(outcome.alreadyMerged, false);
  });

  it('AC-1: a head whose only PR was CLOSED without merging still opens a new one', async () => {
    const gh = makeFakeGh((args) => {
      if (args[1] === 'list') {
        return [
          { url: 'https://github.com/owner/repo/pull/60', state: 'CLOSED' },
        ];
      }
      if (args[1] === 'create') return 'https://github.com/o/r/pull/61\n';
      throw new Error(`unexpected gh call: ${args.join(' ')}`);
    });
    const outcome = await ensurePullRequestWith({
      cwd: '/repo',
      storyId: 4873,
      storyTitle: 'Test story',
      storyBranch: 'story-4873',
      baseBranch: 'main',
      gh,
      computeChangeSetFn: () => ({ files: ['a.js'], enumerated: true }),
    });
    assert.equal(outcome.created, true);
  });

  it('AC-2: refuses to open a PR when the head-versus-base diff is empty, naming the empty diff', async () => {
    const calls = [];
    const gh = makeFakeGh((args) => {
      calls.push(args.slice());
      if (args[1] === 'list') return [];
      if (args[1] === 'create') return 'https://github.com/o/r/pull/1\n';
      throw new Error(`unexpected gh call: ${args.join(' ')}`);
    });
    await assert.rejects(
      ensurePullRequestWith({
        cwd: '/repo',
        storyId: 4873,
        storyTitle: 'Test story',
        storyBranch: 'story-4873',
        baseBranch: 'main',
        gh,
        computeChangeSetFn: () => ({ files: [], enumerated: true }),
      }),
      /diff .* contains no files/,
    );
    assert.ok(
      !calls.some((c) => c[1] === 'create'),
      'gh pr create must not run on an empty diff',
    );
  });

  it('AC-2: an UNENUMERABLE diff is not an empty diff — the PR still opens', async () => {
    const gh = makeFakeGh((args) => {
      if (args[1] === 'list') return [];
      if (args[1] === 'create') return 'https://github.com/o/r/pull/2\n';
      throw new Error(`unexpected gh call: ${args.join(' ')}`);
    });
    const outcome = await ensurePullRequestWith({
      cwd: '/repo',
      storyId: 4873,
      storyTitle: 'Test story',
      storyBranch: 'story-4873',
      baseBranch: 'main',
      gh,
      computeChangeSetFn: () => ({ files: null, enumerated: false }),
    });
    assert.equal(outcome.created, true);
  });
});

describe('runSingleStoryClose orchestration', () => {
  it('happy path: skipValidation=true, opens PR, enables auto-merge, rests at agent::closing (issue stays OPEN)', async (t) => {
    const ghCalls = [];
    const gh = makeFakeGh((args) => {
      ghCalls.push(args.slice());
      if (args[1] === 'list') return [];
      if (args[1] === 'create') {
        return 'https://github.com/owner/repo/pull/123\n';
      }
      if (args[1] === 'merge') return 'ok';
      throw new Error(`unexpected gh: ${args.join(' ')}`);
    });
    const gitCalls = [];
    t.mock.module(GIT_UTILS_URL, {
      namedExports: {
        ...defaultGitUtilsMock().namedExports,
        gitSync: (...args) => {
          gitCalls.push(args);
          return { status: 0, stdout: '', stderr: '' };
        },
      },
    });
    mockCloseValidation(t, defaultCloseValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, defaultWorktreeManagerMock());

    const { runSingleStoryClose } = await import(`${SUT_URL}?t=happy`);
    const provider = makeFakeProvider();
    const config = fakeConfig();

    const { success, result } = await runSingleStoryClose({
      storyId: 1234,
      cwd: '/repo',
      skipValidation: true,
      skipSync: true,
      noWaitForMerge: true,
      injectedProvider: provider,
      injectedConfig: config,
      injectedRunCodeReview: noopReview(),
      injectedGh: gh,
    });

    assert.equal(success, true);
    assert.equal(result.standalone, true);
    assert.equal(result.storyId, 1234);
    assert.equal(result.storyBranch, 'story-1234');
    assert.equal(result.baseBranch, 'main');
    assert.equal(result.prUrl, 'https://github.com/owner/repo/pull/123');
    assert.equal(result.prNumber, 123);
    assert.equal(result.pushed, true);
    assert.equal(result.pushOutcome, 'pushed');
    assert.equal(result.autoMergeEnabled, true);
    assert.equal(result.autoMergeReason, null);
    assert.equal(result.worktreeReaped, false);
    // Story #5266 — the note reports the arm, and never a merge that the
    // same object's `merged: false` denies.
    assert.match(result.note, /auto-merge is armed/i);
    assert.match(result.note, /NOT merged/);

    const pushCall = gitCalls.find((c) => c[1] === 'push');
    assert.ok(pushCall, 'gitSync push must be called');
    // No `--no-verify`: this is the `skipValidation=true` path, so close's own
    // gate chain did not run and `pre-push` is the only backstop left.
    assert.deepEqual(pushCall.slice(1), ['push', '-u', 'origin', 'story-1234']);

    // Story #5096 — the arm now READS the PR's check conclusions before
    // arming (a `pr view` for `mergeStateStatus` + `statusCheckRollup`), so a
    // red ADVISORY gate is refused instead of merged straight past. That
    // probe is the 3rd gh call. Story #5395 adds the merge-queue probe (a
    // `pr view --json id` ahead of its GraphQL read); this fake refuses both
    // reads, so they fail open and the arm keeps the non-queue spelling, last.
    // Story #5877 — the landed-PR probe is the 1st gh call.
    assert.equal(ghCalls.length, 6);
    assert.deepEqual(ghCalls[0].slice(1, 6), [
      'list',
      '--head',
      'story-1234',
      '--state',
      'all',
    ]);
    assert.equal(ghCalls[3][1], 'view');
    assert.deepEqual(ghCalls[4].slice(1), ['view', '123', '--json', 'id']);
    assert.equal(ghCalls[5][1], 'merge');
    assert.ok(ghCalls[5].includes('--auto'));
    assert.ok(ghCalls[5].includes('--squash'));
    assert.ok(ghCalls[5].includes('--delete-branch'));

    // Story #3385 — the close path now rests the Story at `agent::closing`,
    // NOT `agent::done`. The flip still routes through
    // `transitionTicketState` (Story #2717) so the patch carries the
    // add/remove form, but the issue stays OPEN (`state: 'open'`,
    // `state_reason: null`) because the canonical mutator only closes the
    // issue on a transition to `agent::done`. The `agent::done` flip +
    // issue-close is deferred to `single-story-confirm-merge.js`.
    const [{ patch }] = provider._updates();
    assert.deepEqual(patch.labels.add, ['agent::closing']);
    assert.ok(
      Array.isArray(patch.labels.remove) &&
        patch.labels.remove.includes('agent::executing'),
      'transitionTicketState must remove sibling agent:: states',
    );
    assert.equal(patch.state, 'open');
    assert.equal(patch.state_reason, null);
  });

  it('Story #5553 AC-1/AC-3 — rewrites story-progress at each close phase, adding the PR number once parsed', async (t) => {
    const progressFile = path.join(
      tempRoot,
      'orchestration',
      'story-progress-1234.json',
    );
    // Each gh call is a poll from a live reader mid-close.
    const seen = [];
    const gh = makeFakeGh((args) => {
      seen.push({
        call: args[1],
        record: existsSync(progressFile)
          ? JSON.parse(readFileSync(progressFile, 'utf8'))
          : null,
      });
      if (args[1] === 'list') return [];
      if (args[1] === 'create')
        return 'https://github.com/owner/repo/pull/123\n';
      if (args[1] === 'merge') return 'ok';
      throw new Error(`unexpected gh: ${args.join(' ')}`);
    });
    t.mock.module(GIT_UTILS_URL, defaultGitUtilsMock());
    mockCloseValidation(t, defaultCloseValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, defaultWorktreeManagerMock());
    const { runSingleStoryClose } = await import(`${SUT_URL}?t=progress`);

    const { success } = await runSingleStoryClose({
      storyId: 1234,
      cwd: '/repo',
      skipValidation: true,
      skipSync: true,
      noWaitForMerge: true,
      injectedProvider: makeFakeProvider(),
      injectedConfig: fakeConfig(),
      injectedRunCodeReview: noopReview(),
      injectedGh: gh,
    });
    assert.equal(success, true);

    const atCreate = seen.find((s) => s.call === 'create').record;
    assert.equal(atCreate.stage, 'close');
    assert.equal(atCreate.phase, 'pull-request');
    assert.equal(atCreate.prNumber, null, 'no PR number before it is parsed');
    const atMerge = seen.find((s) => s.call === 'merge').record;
    assert.equal(atMerge.phase, 'auto-merge');
    assert.equal(atMerge.prNumber, 123);
    assert.equal(atMerge.stageStartedAt, atCreate.stageStartedAt);
    assert.ok(atMerge.phaseStartedAt >= atCreate.phaseStartedAt);
    assert.equal(existsSync(`${progressFile}.${process.pid}.tmp`), false);
  });

  it('Story #5553 AC-4 — an unwritable progress target leaves the close outcome unchanged', async (t) => {
    const progressFile = path.join(
      tempRoot,
      'orchestration',
      'story-progress-1234.json',
    );
    // A directory squatting on the target fails every rename, portably.
    mkdirSync(progressFile, { recursive: true });
    const gh = makeFakeGh((args) => {
      if (args[1] === 'list') return [];
      if (args[1] === 'create')
        return 'https://github.com/owner/repo/pull/123\n';
      if (args[1] === 'merge') return 'ok';
      throw new Error(`unexpected gh: ${args.join(' ')}`);
    });
    t.mock.module(GIT_UTILS_URL, defaultGitUtilsMock());
    mockCloseValidation(t, defaultCloseValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, defaultWorktreeManagerMock());
    const { runSingleStoryClose } = await import(
      `${SUT_URL}?t=progress-unwritable`
    );

    const { success, result } = await runSingleStoryClose({
      storyId: 1234,
      cwd: '/repo',
      skipValidation: true,
      skipSync: true,
      noWaitForMerge: true,
      injectedProvider: makeFakeProvider(),
      injectedConfig: fakeConfig(),
      injectedRunCodeReview: noopReview(),
      injectedGh: gh,
    });
    assert.equal(success, true);
    assert.equal(result.prNumber, 123);
    assert.equal(result.autoMergeEnabled, true);
  });

  it('returns noop early when the Story is already closed', async (t) => {
    const gh = makeFakeGh(() => {
      throw new Error('gh must not be invoked when noop');
    });
    t.mock.module(GIT_UTILS_URL, defaultGitUtilsMock());
    mockCloseValidation(t, defaultCloseValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, defaultWorktreeManagerMock());

    const { runSingleStoryClose } = await import(`${SUT_URL}?t=noop`);
    const provider = makeFakeProvider({
      initialStory: {
        id: 1234,
        state: 'closed',
        title: 'Done',
        labels: ['agent::done'],
      },
    });

    const { success, result } = await runSingleStoryClose({
      storyId: 1234,
      cwd: '/repo',
      skipValidation: true,
      skipSync: true,
      noWaitForMerge: true,
      injectedProvider: provider,
      injectedConfig: fakeConfig(),
      injectedRunCodeReview: noopReview(),
      injectedGh: gh,
    });

    assert.equal(success, true);
    assert.equal(result.action, 'noop');
    assert.equal(result.reason, 'already-closed');
    assert.equal(provider._updates().length, 0, 'no label flip on noop');
  });

  it('reports landed for a Story closed as completed', async (t) => {
    const gh = makeFakeGh(() => {
      throw new Error('gh must not be invoked when noop');
    });
    t.mock.module(GIT_UTILS_URL, defaultGitUtilsMock());
    mockCloseValidation(t, defaultCloseValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, defaultWorktreeManagerMock());

    const { runSingleStoryClose } = await import(`${SUT_URL}?t=noop-completed`);
    const provider = makeFakeProvider({
      initialStory: {
        id: 1234,
        state: 'closed',
        stateReason: 'completed',
        title: 'Done',
        labels: ['agent::done'],
      },
    });

    const { success, terminal } = await runSingleStoryClose({
      storyId: 1234,
      cwd: '/repo',
      skipValidation: true,
      skipSync: true,
      noWaitForMerge: true,
      injectedProvider: provider,
      injectedConfig: fakeConfig(),
      injectedRunCodeReview: noopReview(),
      injectedGh: gh,
    });

    assert.equal(success, true);
    assert.equal(terminal.status, 'landed');
  });

  // A first close blocked (`agent::blocked`), then auto-merge landed the PR
  // and the footer closed the issue: the re-run must finish the lifecycle.
  async function runClosedCompleted(t, { label, prRows, updateThrows, tag }) {
    const ghCalls = [];
    const tailRuns = [];
    const gh = makeFakeGh((args) => {
      ghCalls.push(args.slice());
      if (args[1] === 'list') return prRows;
      throw new Error(`unexpected gh call: ${args.join(' ')}`);
    });
    t.mock.module(GIT_UTILS_URL, defaultGitUtilsMock());
    mockCloseValidation(t, defaultCloseValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, defaultWorktreeManagerMock());

    const { runSingleStoryClose } = await import(`${SUT_URL}?t=${tag}`);
    const provider = makeFakeProvider({
      initialStory: {
        id: 1234,
        state: 'closed',
        stateReason: 'completed',
        title: 'Landed after a block',
        labels: ['type::story', label],
      },
      updateThrows,
    });
    const outcome = await runSingleStoryClose({
      storyId: 1234,
      cwd: '/repo',
      skipValidation: true,
      skipSync: true,
      noWaitForMerge: true,
      injectedProvider: provider,
      injectedConfig: fakeConfig(),
      injectedRunCodeReview: noopReview(),
      injectedGh: gh,
      injectedNotify: async () => {},
      injectedSleep: async () => {},
      injectedRunPostLandTail: async (args) => {
        tailRuns.push(args);
        return { leaseRelease: true };
      },
    });
    return { ...outcome, provider, ghCalls, tailRuns };
  }

  const MERGED_ROWS = [
    {
      url: 'https://github.com/owner/repo/pull/77',
      state: 'MERGED',
      mergedAt: '2026-10-12T00:00:00Z',
    },
  ];

  it("reconciles a stale agent::blocked to agent::done when the closed Story's PR merged", async (t) => {
    const { success, terminal, provider, ghCalls } = await runClosedCompleted(
      t,
      { label: 'agent::blocked', prRows: MERGED_ROWS, tag: 'noop-reconcile' },
    );

    assert.equal(success, true);
    assert.equal(terminal.status, 'landed');
    assert.deepEqual(ghCalls[0].slice(0, 4), [
      'pr',
      'list',
      '--head',
      'story-1234',
    ]);
    const labelWrites = provider._updates().filter((u) => u.patch.labels);
    assert.equal(labelWrites.length, 1);
    assert.ok(labelWrites[0].patch.labels.add.includes('agent::done'));
    assert.ok(labelWrites[0].patch.labels.remove.includes('agent::blocked'));
  });

  it('runs the land tail when the already-closed early return reconciles a merged Story', async (t) => {
    const { terminal, tailRuns } = await runClosedCompleted(t, {
      label: 'agent::closing',
      prRows: MERGED_ROWS,
      tag: 'noop-reconcile-tail',
    });
    assert.equal(terminal.status, 'landed');
    assert.deepEqual(
      tailRuns.map((a) => [a.storyId, a.storyBranch, a.cwd]),
      [[1234, 'story-1234', path.resolve('/repo')]],
    );
  });

  it('runs no land tail when the closed Story has no merged PR', async (t) => {
    const { tailRuns } = await runClosedCompleted(t, {
      label: 'agent::blocked',
      prRows: [],
      tag: 'noop-no-merged-pr-tail',
    });
    assert.deepEqual(tailRuns, []);
  });

  it('leaves labels alone for a Story closed as completed with no merged PR', async (t) => {
    const { success, terminal, provider } = await runClosedCompleted(t, {
      label: 'agent::blocked',
      prRows: [],
      tag: 'noop-no-merged-pr',
    });

    assert.equal(success, true);
    assert.equal(terminal.status, 'landed');
    assert.equal(
      provider._updates().length,
      0,
      'no label flip without a merge',
    );
  });

  it('still reports landed when the agent::done reconcile write fails', async (t) => {
    const { success, terminal, provider } = await runClosedCompleted(t, {
      label: 'agent::closing',
      prRows: MERGED_ROWS,
      updateThrows: true,
      tag: 'noop-reconcile-throws',
    });

    assert.equal(success, true);
    assert.equal(terminal.status, 'landed');
    assert.ok(provider._updates().length > 0, 'the write was attempted');
  });

  // `duplicate` is what /mandrel-plan's supersede writes (Story #5565); a
  // superseded Story can itself be a source ticket.
  for (const stateReason of ['not_planned', 'duplicate']) {
    it(`fails loudly for a Story closed as ${stateReason} rather than claiming it landed`, async (t) => {
      // `state: 'closed'` covers both "merged, footer closed it" and
      // "superseded, nothing ever merged". Reporting the latter as `landed`
      // told /mandrel-deliver the work was on main — and would satisfy any dependent
      // Story waiting on it.
      const gh = makeFakeGh(() => {
        throw new Error('gh must not be invoked when noop');
      });
      t.mock.module(GIT_UTILS_URL, defaultGitUtilsMock());
      mockCloseValidation(t, defaultCloseValidationMock());
      t.mock.module(WORKTREE_MANAGER_URL, defaultWorktreeManagerMock());

      const { runSingleStoryClose } = await import(
        `${SUT_URL}?t=noop-${stateReason}`
      );
      const provider = makeFakeProvider({
        initialStory: {
          id: 1234,
          state: 'closed',
          stateReason,
          title: 'Superseded',
          labels: [],
        },
      });

      const { success, result, terminal } = await runSingleStoryClose({
        storyId: 1234,
        cwd: '/repo',
        skipValidation: true,
        skipSync: true,
        noWaitForMerge: true,
        injectedProvider: provider,
        injectedConfig: fakeConfig(),
        injectedRunCodeReview: noopReview(),
        injectedGh: gh,
      });

      assert.equal(success, false);
      assert.equal(terminal.status, 'failed');
      assert.notEqual(terminal.status, 'landed');
      assert.equal(result.reason, 'closed-not-planned');
      assert.match(terminal.failure.reason, /not planned/i);
      assert.equal(provider._updates().length, 0, 'no label flip on noop');
    });
  }

  it('honours --no-auto-merge by skipping the auto-merge gh call', async (t) => {
    const ghCalls = [];
    const gh = makeFakeGh((args) => {
      ghCalls.push(args.slice());
      if (args[1] === 'list') return [];
      if (args[1] === 'create') {
        return 'https://github.com/owner/repo/pull/77\n';
      }
      throw new Error(`gh merge must not run with --no-auto-merge`);
    });
    t.mock.module(GIT_UTILS_URL, defaultGitUtilsMock());
    mockCloseValidation(t, defaultCloseValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, defaultWorktreeManagerMock());

    const { runSingleStoryClose } = await import(`${SUT_URL}?t=no-auto-merge`);
    const { result } = await runSingleStoryClose({
      storyId: 77,
      cwd: '/repo',
      skipValidation: true,
      skipSync: true,
      noWaitForMerge: true,
      noAutoMerge: true,
      injectedProvider: makeFakeProvider({
        initialStory: {
          id: 77,
          state: 'open',
          title: 'Manual review',
          labels: [],
        },
      }),
      injectedConfig: fakeConfig(),
      injectedRunCodeReview: noopReview(),
      injectedGh: gh,
    });

    assert.equal(result.autoMergeEnabled, false);
    assert.equal(result.autoMergeReason, 'disabled-by-flag');
    assert.match(
      result.note,
      /operator owns the land: merge via the GitHub UI/,
    );
    assert.equal(ghCalls.length, 3);
  });

  it('skips auto-merge under delivery.ci.autoMerge="strict" (operator merges)', async (t) => {
    const ghCalls = [];
    const gh = makeFakeGh((args) => {
      ghCalls.push(args.slice());
      if (args[1] === 'list') return [];
      if (args[1] === 'create') {
        return 'https://github.com/owner/repo/pull/77\n';
      }
      throw new Error('gh merge must not run under autoMerge=strict');
    });
    t.mock.module(GIT_UTILS_URL, defaultGitUtilsMock());
    mockCloseValidation(t, defaultCloseValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, defaultWorktreeManagerMock());

    const { runSingleStoryClose } = await import(`${SUT_URL}?t=strict-policy`);
    const { result } = await runSingleStoryClose({
      storyId: 77,
      cwd: '/repo',
      skipValidation: true,
      skipSync: true,
      noWaitForMerge: true,
      // noAutoMerge NOT set — the skip is driven purely by the config policy.
      injectedProvider: makeFakeProvider({
        initialStory: {
          id: 77,
          state: 'open',
          title: 'Strict policy',
          labels: [],
        },
      }),
      injectedConfig: fakeConfig({ autoMerge: 'strict' }),
      injectedRunCodeReview: noopReview(),
      injectedGh: gh,
    });

    assert.equal(result.autoMergeEnabled, false);
    assert.equal(result.autoMergeReason, 'disabled-by-policy-strict');
    // The gh merge call is never made — only probe, list + create ran.
    assert.equal(ghCalls.length, 3);
  });

  it('reports pr-number-unparseable when the PR URL has no /pull/<n>', async (t) => {
    const gh = makeFakeGh((args) => {
      if (args[1] === 'list') return [];
      if (args[1] === 'create') {
        return 'https://example.com/totally-not-a-pr\n';
      }
      throw new Error('merge must not run when PR number is unparseable');
    });
    t.mock.module(GIT_UTILS_URL, defaultGitUtilsMock());
    mockCloseValidation(t, defaultCloseValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, defaultWorktreeManagerMock());

    const { runSingleStoryClose } = await import(`${SUT_URL}?t=unparseable`);
    const { result } = await runSingleStoryClose({
      storyId: 1,
      cwd: '/repo',
      skipValidation: true,
      skipSync: true,
      noWaitForMerge: true,
      injectedProvider: makeFakeProvider({
        initialStory: { id: 1, state: 'open', title: '', labels: [] },
      }),
      injectedConfig: fakeConfig(),
      injectedRunCodeReview: noopReview(),
      injectedGh: gh,
    });

    assert.equal(result.prNumber, null);
    assert.equal(result.autoMergeEnabled, false);
    assert.equal(result.autoMergeReason, 'pr-number-unparseable');
  });

  it('records gh-exit-<status> when auto-merge gh call fails non-zero', async (t) => {
    const gh = makeFakeGh((args) => {
      if (args[1] === 'list') return [];
      if (args[1] === 'create') {
        return 'https://github.com/owner/repo/pull/55\n';
      }
      if (args[1] === 'merge') {
        const err = new Error('Pull request not mergeable');
        err.status = 22;
        err.stderr = Buffer.from('Pull request not mergeable');
        throw err;
      }
      throw new Error('unreachable');
    });
    t.mock.module(GIT_UTILS_URL, defaultGitUtilsMock());
    mockCloseValidation(t, defaultCloseValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, defaultWorktreeManagerMock());

    const { runSingleStoryClose } = await import(`${SUT_URL}?t=auto-fail`);
    const { result } = await runSingleStoryClose({
      storyId: 55,
      cwd: '/repo',
      skipValidation: true,
      skipSync: true,
      noWaitForMerge: true,
      injectedProvider: makeFakeProvider({
        initialStory: { id: 55, state: 'open', title: 'AM fails', labels: [] },
      }),
      injectedConfig: fakeConfig(),
      injectedRunCodeReview: noopReview(),
      injectedGh: gh,
    });

    assert.equal(result.prNumber, 55);
    assert.equal(result.autoMergeEnabled, false);
    assert.match(result.autoMergeReason ?? '', /gh-exit-22/);
  });

  it('Story #5533 — arms auto-merge with the Story worktree still live, and never reaps it in close', async (t) => {
    // Worktree lifetime is Story lifetime: the post-land tail is the one
    // reaper. Arming with a live worktree is safe because gh's LOCAL branch
    // delete failure is classified `localCleanupDeferred` (Story #4681).
    const order = [];
    const worktreeRoot = '.worktrees';
    const wtPath = path.join(tempRoot, worktreeRoot, 'story-4681');
    mkdirSync(wtPath, { recursive: true });
    const gh = makeFakeGh((args) => {
      if (args[1] === 'list') return [];
      if (args[1] === 'create') {
        return 'https://github.com/owner/repo/pull/77\n';
      }
      if (args[1] === 'merge') {
        order.push('arm');
        return 'ok';
      }
      throw new Error(`unexpected gh: ${args.join(' ')}`);
    });
    t.mock.module(GIT_UTILS_URL, defaultGitUtilsMock());
    mockCloseValidation(t, defaultCloseValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, {
      namedExports: {
        WorktreeManager: class {
          async reap() {
            order.push('reap');
            return { removed: true };
          }
          async ensure() {
            order.push('ensure');
            return { path: wtPath, created: false };
          }
        },
        parseWorktreePorcelain: (..._args) => [],
      },
    });

    const { runSingleStoryClose } = await import(
      `${SUT_URL}?t=arm-with-live-worktree`
    );
    const { result } = await runSingleStoryClose({
      storyId: 4681,
      cwd: tempRoot,
      skipValidation: true,
      skipSync: true,
      noWaitForMerge: true,
      injectedProvider: makeFakeProvider({
        initialStory: {
          id: 4681,
          state: 'open',
          title: 'Arm with a live worktree',
          labels: ['agent::executing'],
        },
      }),
      injectedConfig: fakeConfig({
        reapOnSuccess: true,
        worktreeRoot,
        worktreeEnabled: true,
      }),
      injectedRunCodeReview: noopReview(),
      injectedGh: gh,
    });

    assert.deepEqual(
      order,
      ['arm'],
      'close neither reaps nor recreates a live worktree',
    );
    assert.equal(
      existsSync(wtPath),
      true,
      'the pending close keeps its working copy',
    );
    assert.equal(result.worktreeReaped, false);
    assert.equal(result.autoMergeEnabled, true);
  });

  it('Story #5533 AC-3 — recreates a missing Story worktree before any git operation, and pushes from it', async (t) => {
    const order = [];
    const wtPath = path.join(tempRoot, '.worktrees', 'story-5534');
    t.mock.module(GIT_UTILS_URL, {
      namedExports: {
        ...defaultGitUtilsMock().namedExports,
        gitSpawn: (_cwd, ...args) => {
          if (args[0] === 'show-ref') {
            order.push(`show-ref ${args.at(-1)}`);
            return { status: 0, stdout: '', stderr: '' };
          }
          return defaultGitUtilsMock().namedExports.gitSpawn(_cwd, ...args);
        },
        gitSync: (cwd, ...args) => {
          order.push(`${args[0]} @ ${cwd}`);
          return { status: 0, stdout: '', stderr: '' };
        },
      },
    });
    mockCloseValidation(t, defaultCloseValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, {
      namedExports: {
        WorktreeManager: class {
          async prune() {
            return { pruned: true };
          }
          async ensure(id, branch) {
            order.push(`ensure ${id} ${branch}`);
            mkdirSync(wtPath, { recursive: true });
            return { path: wtPath, created: true };
          }
        },
        parseWorktreePorcelain: (..._args) => [],
      },
    });
    const gh = makeFakeGh((args) => {
      if (args[1] === 'list') return [];
      if (args[1] === 'create')
        return 'https://github.com/owner/repo/pull/78\n';
      if (args[1] === 'merge') return 'ok';
      throw new Error(`unexpected gh: ${args.join(' ')}`);
    });

    const { runSingleStoryClose } = await import(
      `${SUT_URL}?t=recreate-missing-worktree`
    );
    await runSingleStoryClose({
      storyId: 5534,
      cwd: tempRoot,
      skipValidation: true,
      skipSync: true,
      noWaitForMerge: true,
      injectedProvider: makeFakeProvider({
        initialStory: {
          id: 5534,
          state: 'open',
          title: 'Recreate the worktree',
          labels: ['agent::executing'],
        },
      }),
      injectedConfig: fakeConfig({
        worktreeRoot: '.worktrees',
        worktreeEnabled: true,
      }),
      injectedRunCodeReview: noopReview(),
      injectedGh: gh,
    });

    const ensureAt = order.indexOf('ensure 5534 story-5534');
    const pushAt = order.findIndex((c) => c.startsWith('push @'));
    assert.ok(ensureAt >= 0, `the worktree was recreated; got ${order}`);
    assert.ok(ensureAt < pushAt, 'recreated before any git operation');
    assert.equal(
      order[pushAt],
      `push @ ${wtPath}`,
      'the push runs from the recreated worktree, never the main checkout',
    );
  });

  it('runs the validation gate when skipValidation is false (happy path)', async (t) => {
    const validationCalls = [];
    // single-story-close.js builds gates directly via `buildDefaultGates`
    // from the canonical resolved config, so mocking the close-validation modules
    // intercepts the gate factory on that path.
    mockCloseValidation(t, {
      namedExports: {
        buildDefaultGates: ({ config, baseBranch }) => {
          validationCalls.push({ config, baseBranch, phase: 'build' });
          return [{ name: 'fake-gate' }];
        },
        runCloseValidation: async (opts) => {
          validationCalls.push({ phase: 'run', opts });
          return { ok: true, failed: [] };
        },
      },
    });
    t.mock.module(GIT_UTILS_URL, defaultGitUtilsMock());
    const gh = makeFakeGh((args) => {
      if (args[1] === 'list') return [];
      if (args[1] === 'create') {
        return 'https://github.com/owner/repo/pull/8\n';
      }
      if (args[1] === 'merge') return 'ok';
      throw new Error('unreachable');
    });
    t.mock.module(WORKTREE_MANAGER_URL, defaultWorktreeManagerMock());

    const { runSingleStoryClose } = await import(`${SUT_URL}?t=validate-ok`);
    const { result } = await runSingleStoryClose({
      storyId: 8,
      cwd: '/repo',
      skipValidation: false,
      skipSync: true,
      noWaitForMerge: true,
      injectedProvider: makeFakeProvider({
        initialStory: {
          id: 8,
          state: 'open',
          title: 'Validated',
          labels: [],
        },
      }),
      injectedConfig: fakeConfig(),
      injectedRunCodeReview: noopReview(),
      injectedGh: gh,
    });

    assert.equal(result.pushed, true);
    const buildCall = validationCalls.find((c) => c.phase === 'build');
    assert.ok(buildCall, 'buildDefaultGates must be invoked');
    assert.equal(buildCall.baseBranch, 'main');
    const runCall = validationCalls.find((c) => c.phase === 'run');
    assert.ok(runCall, 'runCloseValidation must be invoked');
    // Story #4250 — the standalone phase routes evidence through the
    // storyId-anchored keyspace via `standalone: true` instead of feeding a
    // null `epicId` into the Epic-keyed path.
    assert.equal(runCall.opts.standalone, true);
    assert.ok(
      runCall.opts.epicId == null,
      'standalone phase must not feed a positive epicId into runCloseValidation',
    );
    assert.equal(runCall.opts.storyId, 8);
  });

  it('Story #5967 — skips the push when origin already holds the tip, then opens the PR', async (t) => {
    mockCloseValidation(t, defaultCloseValidationMock());
    const tip = 'c'.repeat(40);
    const gitCalls = [];
    t.mock.module(GIT_UTILS_URL, {
      namedExports: {
        ...defaultGitUtilsMock().namedExports,
        gitSpawn: (_cwd, ...args) => {
          if (args[0] === 'rev-parse' && args[1] === 'refs/heads/story-9') {
            return { status: 0, stdout: `${tip}\n`, stderr: '' };
          }
          if (args[0] === 'ls-remote') {
            return {
              status: 0,
              stdout: `${tip}\trefs/heads/story-9\n`,
              stderr: '',
            };
          }
          return defaultGitUtilsMock().namedExports.gitSpawn(_cwd, ...args);
        },
        gitSync: (...args) => {
          gitCalls.push(args);
          return { status: 0, stdout: '', stderr: '' };
        },
      },
    });
    t.mock.module(WORKTREE_MANAGER_URL, defaultWorktreeManagerMock());
    const gh = makeFakeGh((args) => {
      if (args[1] === 'list') return [];
      if (args[1] === 'create') return 'https://github.com/owner/repo/pull/9\n';
      if (args[1] === 'merge') return 'ok';
      throw new Error(`unexpected gh: ${args.join(' ')}`);
    });

    const { runSingleStoryClose } = await import(`${SUT_URL}?t=push-skip`);
    const { result, terminal } = await runSingleStoryClose({
      storyId: 9,
      cwd: '/repo',
      skipValidation: false,
      skipSync: true,
      noWaitForMerge: true,
      injectedProvider: makeFakeProvider({
        initialStory: { id: 9, state: 'open', title: 'At tip', labels: [] },
      }),
      injectedConfig: fakeConfig(),
      injectedRunCodeReview: noopReview(),
      injectedGh: gh,
    });

    assert.equal(
      gitCalls.find((c) => c[1] === 'push'),
      undefined,
      'no git push when origin already holds the tip',
    );
    assert.equal(result.prNumber, 9, 'the PR is still opened');
    assert.equal(result.pushed, true);
    assert.equal(result.pushOutcome, 'skipped-already-at-head');
    assert.equal(terminal.pushOutcome, 'skipped-already-at-head');
  });

  it('throws when a validation gate fails', async (t) => {
    mockCloseValidation(t, {
      namedExports: {
        buildDefaultGates: () => [],
        runCloseValidation: async () => ({
          ok: false,
          failed: [
            {
              gate: { name: 'lint', hint: 'Run `npm run lint`.' },
              status: 1,
              cwd: '/repo',
            },
          ],
        }),
      },
    });
    t.mock.module(GIT_UTILS_URL, defaultGitUtilsMock());
    const gh = makeFakeGh(() => {
      throw new Error('gh must not run when validation fails');
    });
    t.mock.module(WORKTREE_MANAGER_URL, defaultWorktreeManagerMock());

    const { runSingleStoryClose } = await import(`${SUT_URL}?t=validate-fail`);
    await assert.rejects(
      runSingleStoryClose({
        storyId: 11,
        cwd: '/repo',
        skipValidation: false,
        skipSync: true,
        noWaitForMerge: true,
        injectedProvider: makeFakeProvider({
          initialStory: {
            id: 11,
            state: 'open',
            title: 'lint fail',
            labels: [],
          },
        }),
        injectedConfig: fakeConfig(),
        injectedRunCodeReview: noopReview(),
        injectedGh: gh,
      }),
      /Gate failed: lint/,
    );
  });

  it('tags a crashing phase on the error so the CLI can name it in a failed terminal', async (t) => {
    // Story #4543 — the runner keeps THROWING (a red gate must not look like a
    // return value), so the only way the `failed` envelope can name the phase
    // that died is for the error to carry it. Without this tag, a failing
    // close-validation gate — the most common non-happy ending — emits no
    // envelope at all while the workflow docs promise the agent one.
    mockCloseValidation(t, {
      namedExports: {
        buildDefaultGates: () => [],
        runCloseValidation: async () => ({
          ok: false,
          failed: [
            {
              gate: { name: 'lint', hint: 'Run `npm run lint`.' },
              status: 1,
              cwd: '/repo',
            },
          ],
        }),
      },
    });
    t.mock.module(GIT_UTILS_URL, defaultGitUtilsMock());
    t.mock.module(WORKTREE_MANAGER_URL, defaultWorktreeManagerMock());

    const { runSingleStoryClose } = await import(`${SUT_URL}?t=phase-tag`);
    const err = await runSingleStoryClose({
      storyId: 12,
      cwd: '/repo',
      skipValidation: false,
      skipSync: true,
      noWaitForMerge: true,
      injectedProvider: makeFakeProvider({
        initialStory: { id: 12, state: 'open', title: 'x', labels: [] },
      }),
      injectedConfig: fakeConfig(),
      injectedRunCodeReview: noopReview(),
      injectedGh: makeFakeGh(() => {
        throw new Error('gh must not run when validation fails');
      }),
    }).catch((e) => e);

    assert.ok(err instanceof Error, 'the library contract still throws');
    assert.equal(err.closePhase, 'close-validation');
  });

  /**
   * Story #5377 — a close that queues behind another full suite on this host.
   * The mocked chain emits the same lock lines a real gate (or a capture
   * child) would through the `log` sink, and the same structured events on
   * the `lockEvents` channel: the console shows the lines, the terminal
   * carries only the events (Story #5642).
   */
  function lockWaitingValidation({ expired }) {
    return async (opts) => {
      opts.log(
        '[coverage-capture] [full-suite-lock] ⏳ another full suite is already running on this host (holding pid 4711) — waiting up to 300s for it to finish before spawning.',
      );
      opts.log(
        '[coverage-capture] [full-suite-lock] ⏳ still waiting for the full-suite lock (holding pid 4711, waited 25s).',
      );
      if (!expired) {
        opts.log(
          '[coverage-capture] [full-suite-lock] ✅ acquired the full-suite lock (waited 42s).',
        );
        opts.lockEvents.emit({
          kind: 'lock-wait',
          waitedSeconds: 42,
          expired: false,
        });
        opts.lockEvents.emit({
          kind: 'suite-timings',
          lockWaitMs: 42000,
          hostWaitMs: 9000,
          testRunMs: 51000,
        });
        return { ok: true, failed: [], skipped: [] };
      }
      opts.log(
        '[coverage-capture] [full-suite-lock] ⌛ gave up waiting for the full-suite lock (waited 300s, holder pid-4711-1700000000000, pid 4711, lock age 312s) — not spawning, so two full suites never overlap. Re-run once it finishes: node .agents/scripts/coverage-capture.js --cwd /repo',
      );
      opts.lockEvents.emit({
        kind: 'lock-wait',
        waitedSeconds: 300,
        expired: true,
        holder: {
          ownerId: 'pid-4711-1700000000000',
          pid: 4711,
          ageSeconds: 312,
        },
      });
      return {
        ok: false,
        failed: [
          {
            gate: { name: 'coverage-capture' },
            status: 75,
            cwd: '/repo',
          },
        ],
        skipped: [],
      };
    };
  }

  function captureStderr(t) {
    const lines = [];
    const original = process.stderr.write.bind(process.stderr);
    t.mock.method(process.stderr, 'write', (chunk, ...rest) => {
      lines.push(String(chunk));
      return original(chunk, ...rest);
    });
    return lines;
  }

  it('AC-7: an expired lock wait ends pending at close-validation, spawning and mutating nothing', async (t) => {
    const runs = [];
    mockCloseValidation(t, {
      namedExports: {
        buildDefaultGates: () => [{ name: 'coverage-capture' }],
        runCloseValidation: async (opts) => {
          runs.push(opts);
          return lockWaitingValidation({ expired: true })(opts);
        },
      },
    });
    t.mock.module(GIT_UTILS_URL, defaultGitUtilsMock());
    t.mock.module(WORKTREE_MANAGER_URL, defaultWorktreeManagerMock());
    const provider = makeFakeProvider({
      initialStory: { id: 5377, state: 'open', title: 'x', labels: [] },
    });
    let leaseReleases = 0;
    const stderr = captureStderr(t);

    const { runSingleStoryClose } = await import(`${SUT_URL}?t=lock-expired`);
    const { terminal, success } = await runSingleStoryClose({
      storyId: 5377,
      cwd: '/repo',
      skipValidation: false,
      skipSync: true,
      injectedProvider: provider,
      injectedConfig: fakeConfig(),
      injectedRunCodeReview: noopReview(),
      injectedReleaseLease: async () => {
        leaseReleases += 1;
        return { released: true };
      },
      injectedGh: makeFakeGh(() => {
        throw new Error('gh must not run when the lock wait expired');
      }),
    });

    assert.equal(success, false);
    assert.equal(terminal.status, 'pending');
    assert.equal(terminal.phase, 'close-validation');
    assert.equal(
      terminal.nextCommand,
      'node .agents/scripts/single-story-close.js --story 5377',
    );
    assert.deepEqual(terminal.lockWait, {
      waitedSeconds: 300,
      expired: true,
      holder: { ownerId: 'pid-4711-1700000000000', pid: 4711, ageSeconds: 312 },
    });
    assert.equal(terminal.suiteTimings, null, 'no suite ran');
    const { exitCodeForTerminal } = await import(
      pathToFileURL(
        path.resolve(
          REPO_ROOT,
          '.agents/scripts/lib/orchestration/story-deliver-terminal.js',
        ),
      ).href
    );
    assert.equal(exitCodeForTerminal(terminal), 3);
    assert.equal(runs.length, 1);
    assert.deepEqual(provider._updates(), [], 'no label was mutated');
    assert.equal(leaseReleases, 0, 'the claim is kept for the resume');
    assert.ok(
      stderr.some((l) => l.includes('holding pid 4711')),
      'AC-9: the wait reaches the operator console, not only the gate log',
    );
  });

  it('AC-9/AC-10: a wait that was acquired is on the console and in the landed envelope', async (t) => {
    mockCloseValidation(t, {
      namedExports: {
        buildDefaultGates: () => [{ name: 'coverage-capture' }],
        runCloseValidation: lockWaitingValidation({ expired: false }),
      },
    });
    t.mock.module(GIT_UTILS_URL, defaultGitUtilsMock());
    t.mock.module(WORKTREE_MANAGER_URL, defaultWorktreeManagerMock());
    const stderr = captureStderr(t);

    const { runSingleStoryClose } = await import(`${SUT_URL}?t=lock-acquired`);
    const { terminal } = await runSingleStoryClose({
      storyId: 5378,
      cwd: '/repo',
      skipValidation: false,
      skipSync: true,
      noWaitForMerge: true,
      injectedProvider: makeFakeProvider({
        initialStory: { id: 5378, state: 'open', title: 'x', labels: [] },
      }),
      injectedConfig: fakeConfig(),
      injectedRunCodeReview: noopReview(),
      injectedGh: makeFakeGh((args) => {
        if (args[1] === 'list') return [];
        if (args[1] === 'create') return 'https://github.com/o/r/pull/9\n';
        return 'ok';
      }),
    });

    assert.deepEqual(terminal.lockWait, { waitedSeconds: 42, expired: false });
    const spawn = { lockWaitMs: 42000, hostWaitMs: 9000, testRunMs: 51000 };
    assert.deepEqual(
      terminal.suiteTimings,
      { ...spawn, source: 'close', spawns: [spawn] },
      'AC-7: the three figures ride the envelope as separate fields',
    );
    assert.ok(
      stderr.some((l) => l.includes('⏱  close-validation:')),
      'each phase ending logs its elapsed time (Story #5417)',
    );
    for (const needle of ['holding pid 4711', 'still waiting', 'waited 42s']) {
      assert.ok(
        stderr.some((l) => l.includes(needle)),
        `expected "${needle}" on the operator console`,
      );
    }
  });

  it("Story #5879 AC-3: a close that honours the credit reports the credited run's figures", async (t) => {
    mockCloseValidation(t, {
      namedExports: {
        buildDefaultGates: () => [{ name: 'test' }],
        runCloseValidation: async () => ({
          ok: true,
          failed: [],
          skipped: [{ gate: { name: 'test' } }],
        }),
      },
    });
    t.mock.module(GIT_UTILS_URL, defaultGitUtilsMock());
    t.mock.module(WORKTREE_MANAGER_URL, defaultWorktreeManagerMock());
    captureStderr(t);
    const spawn = { lockWaitMs: 1619401, hostWaitMs: null, testRunMs: 562035 };
    const lockWait = { waitedSeconds: 1619, expired: false };
    mkdirSync(path.join(tempRoot, 'orchestration'), { recursive: true });
    writeFileSync(
      path.join(tempRoot, 'orchestration', 'story-handoff-5879.json'),
      JSON.stringify({
        state: {
          creditHead: 'abc123',
          creditTimings: {
            head: 'abc123',
            lockWait,
            suiteTimings: spawn,
            spawns: [spawn],
          },
        },
      }),
    );

    const { runSingleStoryClose } = await import(
      `${SUT_URL}?t=credited-timings`
    );
    const { terminal } = await runSingleStoryClose({
      storyId: 5879,
      cwd: '/repo',
      skipValidation: false,
      skipSync: true,
      noWaitForMerge: true,
      injectedProvider: makeFakeProvider({
        initialStory: { id: 5879, state: 'open', title: 'x', labels: [] },
      }),
      injectedConfig: fakeConfig(),
      injectedRunCodeReview: noopReview(),
      injectedGh: makeFakeGh((args) => {
        if (args[1] === 'list') return [];
        if (args[1] === 'create') return 'https://github.com/o/r/pull/9\n';
        return 'ok';
      }),
    });

    assert.deepEqual(terminal.suiteTimings, {
      ...spawn,
      source: 'credited-run',
      spawns: [spawn],
    });
    assert.equal(terminal.lockWait, null, "lockWait stays the close's own");
  });

  it('throws when git push fails', async (t) => {
    t.mock.module(GIT_UTILS_URL, {
      namedExports: {
        ...defaultGitUtilsMock().namedExports,
        gitSync: () => {
          throw new Error('remote rejected');
        },
      },
    });
    mockCloseValidation(t, defaultCloseValidationMock());
    const gh = makeFakeGh(() => {
      throw new Error('gh must not run when push fails');
    });
    t.mock.module(WORKTREE_MANAGER_URL, defaultWorktreeManagerMock());

    const { runSingleStoryClose } = await import(`${SUT_URL}?t=push-fail`);
    await assert.rejects(
      runSingleStoryClose({
        storyId: 22,
        cwd: '/repo',
        skipValidation: true,
        skipSync: true,
        noWaitForMerge: true,
        injectedProvider: makeFakeProvider({
          initialStory: {
            id: 22,
            state: 'open',
            title: 'push fail',
            labels: [],
          },
        }),
        injectedConfig: fakeConfig(),
        injectedRunCodeReview: noopReview(),
        injectedGh: gh,
      }),
      /git push failed.*remote rejected/,
    );
  });

  it('routes the label flip through transitionTicketState so ColumnSync attempts a Projects v2 mutation', async (t) => {
    // Story #2717 — regression guard. The pre-fix path called
    // `provider.updateTicket({ labels })` directly, which skipped
    // `syncProjectStatusColumn` and left the GitHub Projects board on
    // the Story's prior status column for the entire run. This test
    // pins the new contract by asserting that ColumnSync's GraphQL
    // surface is touched on the close flip. Story #3385 — the close flip
    // now targets `agent::closing` (→ `In Progress` column), not
    // `agent::done`; the `Done` column flip happens at confirm-merge.
    const gh = makeFakeGh((args) => {
      if (args[1] === 'list') return [];
      if (args[1] === 'create') {
        return 'https://github.com/owner/repo/pull/2717\n';
      }
      if (args[1] === 'merge') return 'ok';
      throw new Error(`unexpected gh: ${args.join(' ')}`);
    });
    t.mock.module(GIT_UTILS_URL, defaultGitUtilsMock());
    mockCloseValidation(t, defaultCloseValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, defaultWorktreeManagerMock());

    const graphqlCalls = [];
    const base = makeFakeProvider({
      initialStory: {
        id: 2717,
        state: 'open',
        title: 'Column sync regression',
        labels: ['agent::executing'],
      },
    });
    const provider = {
      ...base,
      projectNumber: 1,
      owner: 'owner',
      repo: 'repo',
      async graphql(query, vars) {
        graphqlCalls.push({ query, vars });
        if (query.includes('viewer {')) {
          return {
            viewer: {
              projectV2: {
                id: 'PROJ',
                field: {
                  id: 'FIELD',
                  options: [
                    { id: 'opt-done', name: 'Done' },
                    { id: 'opt-inprog', name: 'In Progress' },
                  ],
                },
              },
            },
          };
        }
        if (query.includes('projectItems(first')) {
          return {
            repository: {
              issue: {
                projectItems: {
                  nodes: [{ id: 'ITEM-1', project: { id: 'PROJ' } }],
                },
              },
            },
          };
        }
        if (query.includes('updateProjectV2ItemFieldValue')) {
          return {
            updateProjectV2ItemFieldValue: {
              projectV2Item: { id: vars.itemId },
            },
          };
        }
        return {};
      },
    };

    const { runSingleStoryClose } = await import(`${SUT_URL}?t=column-sync`);
    const { success } = await runSingleStoryClose({
      storyId: 2717,
      cwd: '/repo',
      skipValidation: true,
      skipSync: true,
      noWaitForMerge: true,
      injectedProvider: provider,
      injectedConfig: fakeConfig(),
      injectedRunCodeReview: noopReview(),
      injectedGh: gh,
    });

    assert.equal(success, true);
    const mutation = graphqlCalls.find((c) =>
      c.query.includes('updateProjectV2ItemFieldValue'),
    );
    assert.ok(
      mutation,
      'ColumnSync must issue the updateProjectV2ItemFieldValue mutation when the Story flips to agent::closing',
    );
    assert.equal(mutation.vars.optionId, 'opt-inprog');
    assert.equal(mutation.vars.itemId, 'ITEM-1');
    assert.equal(mutation.vars.projectId, 'PROJ');
  });

  it('swallows updateTicket failures so the run still returns success', async (t) => {
    const gh = makeFakeGh((args) => {
      if (args[1] === 'list') return [];
      if (args[1] === 'create') {
        return 'https://github.com/owner/repo/pull/33\n';
      }
      if (args[1] === 'merge') return 'ok';
      throw new Error('unreachable');
    });
    t.mock.module(GIT_UTILS_URL, defaultGitUtilsMock());
    mockCloseValidation(t, defaultCloseValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, defaultWorktreeManagerMock());

    const { runSingleStoryClose } = await import(`${SUT_URL}?t=label-fail`);
    const { success, result } = await runSingleStoryClose({
      storyId: 33,
      cwd: '/repo',
      skipValidation: true,
      skipSync: true,
      noWaitForMerge: true,
      injectedProvider: makeFakeProvider({
        initialStory: {
          id: 33,
          state: 'open',
          title: 'label fail',
          labels: [],
        },
        updateThrows: true,
      }),
      injectedConfig: fakeConfig(),
      injectedRunCodeReview: noopReview(),
      injectedGh: gh,
    });

    assert.equal(success, true);
    assert.equal(result.autoMergeEnabled, true);
  });
});

describe('runSingleStoryClose story-closing notify dispatch', () => {
  function happyGh() {
    return makeFakeGh((args) => {
      if (args[1] === 'list') return [];
      if (args[1] === 'create')
        return 'https://github.com/owner/repo/pull/999\n';
      if (args[1] === 'merge') return 'ok';
      throw new Error(`unexpected gh: ${args.join(' ')}`);
    });
  }

  function noAutoMergeGh() {
    return makeFakeGh((args) => {
      if (args[1] === 'list') return [];
      if (args[1] === 'create')
        return 'https://github.com/owner/repo/pull/999\n';
      if (args[1] === 'merge') throw new Error('auto-merge is not allowed');
      throw new Error(`unexpected gh: ${args.join(' ')}`);
    });
  }

  function happyMocks(t) {
    t.mock.module(GIT_UTILS_URL, defaultGitUtilsMock());
    mockCloseValidation(t, defaultCloseValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, defaultWorktreeManagerMock());
  }

  async function runWithNotify({ tag, story, fakeNotify, updateThrows, gh }) {
    const { runSingleStoryClose } = await import(`${SUT_URL}?t=${tag}`);
    return runSingleStoryClose({
      storyId: story.id,
      cwd: '/repo',
      skipValidation: true,
      skipSync: true,
      // Opt out of close-and-land so these tests keep asserting the
      // exit-at-agent::closing / story-closing notify shape.
      noWaitForMerge: true,
      injectedProvider: makeFakeProvider({
        initialStory: story,
        updateThrows,
      }),
      injectedConfig: fakeConfig(),
      injectedNotify: fakeNotify,
      injectedRunCodeReview: noopReview(),
      injectedGh: gh ?? happyGh(),
    });
  }

  it('sends no story-closing dispatch when auto-merge is armed', async (t) => {
    happyMocks(t);
    const calls = [];
    const { result } = await runWithNotify({
      tag: 'notify-armed',
      story: { id: 998, state: 'open', title: 'Notify armed', labels: [] },
      fakeNotify: async (ticketId, payload) =>
        calls.push({ ticketId, payload }),
    });

    assert.equal(result.autoMergeEnabled, true);
    assert.equal(calls.length, 0);
  });

  it('fires one high story-closing dispatch when the operator must merge', async (t) => {
    happyMocks(t);
    const calls = [];
    const { result } = await runWithNotify({
      tag: 'notify-happy',
      story: { id: 999, state: 'open', title: 'Notify happy', labels: [] },
      fakeNotify: async (ticketId, payload) =>
        calls.push({ ticketId, payload }),
      gh: noAutoMergeGh(),
    });

    assert.equal(result.autoMergeEnabled, false);
    assert.equal(calls.length, 1);
    const [{ ticketId, payload }] = calls;
    assert.equal(ticketId, 999);
    // Story #3385 — close-entry fires `story-closing` (the issue stays
    // OPEN at `agent::closing`); the `story-merged` event moves to
    // confirm-merge once the PR merge is confirmed.
    assert.equal(payload.event, 'story-closing');
    assert.equal(payload.level, 'story');
    assert.equal(payload.severity, 'high');
    assert.match(payload.message, /Story #999/);
    assert.match(payload.message, /agent::closing/);
  });

  it('does not fire when the Story is already closed (noop path)', async (t) => {
    const gh = makeFakeGh(() => {
      throw new Error('gh must not run on noop');
    });
    t.mock.module(GIT_UTILS_URL, defaultGitUtilsMock());
    mockCloseValidation(t, defaultCloseValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, defaultWorktreeManagerMock());

    const calls = [];
    await runWithNotify({
      tag: 'notify-noop',
      story: {
        id: 999,
        state: 'closed',
        title: 'Closed',
        labels: ['agent::done'],
      },
      fakeNotify: async (...args) => calls.push(args),
      gh,
    });

    assert.equal(calls.length, 0);
  });

  it('does not fire when the label flip fails', async (t) => {
    happyMocks(t);
    const calls = [];
    const { success } = await runWithNotify({
      tag: 'notify-label-fail',
      story: { id: 1001, state: 'open', title: 'Label fail', labels: [] },
      updateThrows: true,
      fakeNotify: async (...args) => calls.push(args),
      gh: noAutoMergeGh(),
    });

    assert.equal(success, true);
    assert.equal(calls.length, 0);
  });

  it('swallows notify failures and still returns success', async (t) => {
    happyMocks(t);
    const { success, result } = await runWithNotify({
      tag: 'notify-throws',
      story: { id: 1002, state: 'open', title: 'Notify throws', labels: [] },
      fakeNotify: async () => {
        throw new Error('webhook offline');
      },
      gh: noAutoMergeGh(),
    });

    assert.equal(success, true);
    assert.equal(result.autoMergeEnabled, false);
  });
});

describe('runSingleStoryClose — a failed close keeps the lease (Story #5784, was #4257)', () => {
  /**
   * Story #5784 reverses #4257: a close that throws keeps the operator
   * assigned, because the label still says the Story is owned and the
   * assignee is the record of who owns it. The same operator re-acquires
   * (`already-held`) on the next close; a different one is refused by init's
   * foreign-executing guard either way. Each test records every release and
   * asserts none happened, while the original throw still surfaces (per
   * `docs/contributing/orchestration-error-handling.md`).
   */
  it('keeps the lease and re-throws on a review-critical halt', async (t) => {
    const gh = makeFakeGh((args) => {
      if (args[1] === 'list') return [];
      if (args[1] === 'create') {
        return 'https://github.com/owner/repo/pull/4257\n';
      }
      throw new Error('gh merge must not run when review halts');
    });
    t.mock.module(GIT_UTILS_URL, defaultGitUtilsMock());
    mockCloseValidation(t, defaultCloseValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, defaultWorktreeManagerMock());

    const releaseCalls = [];
    const { runSingleStoryClose } = await import(`${SUT_URL}?t=lease-review`);
    await assert.rejects(
      () =>
        runSingleStoryClose({
          storyId: 4257,
          cwd: '/repo',
          skipValidation: true,
          skipSync: true,
          noWaitForMerge: true,
          injectedProvider: makeFakeProvider({
            initialStory: {
              id: 4257,
              state: 'open',
              title: 'review halt',
              labels: ['agent::executing'],
            },
          }),
          injectedConfig: fakeConfig(),
          injectedGh: gh,
          injectedRunCodeReview: async () => ({
            status: 'critical',
            severity: { critical: 2, high: 0, medium: 0, suggestion: 0 },
            posted: true,
            postedCommentId: 'c-1',
            commentTargetId: 4257,
            halted: true,
            blockerReason: 'critical blockers',
          }),
          injectedReleaseLease: async ({ storyId }) => {
            releaseCalls.push(storyId);
            return { released: true, owner: 'alice', reason: 'released' };
          },
        }),
      /Story-scope review reported 2 critical blocker/,
    );

    assert.deepEqual(
      releaseCalls,
      [],
      'a review-critical halt must leave the Story assigned to its operator',
    );
  });

  /**
   * Story #5435 AC-2 — the halt is attributed to the review provider(s) that
   * raised the critical findings, on the Story's own signal stream.
   */
  it('emits review-blocked friction naming each contributing provider on a halt', async (t) => {
    const gh = makeFakeGh((args) => {
      if (args[1] === 'list') return [];
      if (args[1] === 'create') {
        return 'https://github.com/owner/repo/pull/5435\n';
      }
      throw new Error('gh merge must not run when review halts');
    });
    t.mock.module(GIT_UTILS_URL, defaultGitUtilsMock());
    mockCloseValidation(t, defaultCloseValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, defaultWorktreeManagerMock());

    const config = fakeConfig();
    const { runSingleStoryClose } = await import(`${SUT_URL}?t=review-attr`);
    await assert.rejects(
      () =>
        runSingleStoryClose({
          storyId: 5435,
          cwd: '/repo',
          skipValidation: true,
          skipSync: true,
          noWaitForMerge: true,
          injectedProvider: makeFakeProvider({
            initialStory: {
              id: 5435,
              state: 'open',
              title: 'review halt attribution',
              labels: ['agent::executing'],
            },
          }),
          injectedConfig: config,
          injectedGh: gh,
          injectedRunCodeReview: async () => ({
            status: 'ok',
            severity: { critical: 3, high: 0, medium: 0, suggestion: 0 },
            criticalByProvider: { 'code-review': 2, native: 1 },
            posted: true,
            postedCommentId: 'c-1',
            commentTargetId: 5435,
            halted: true,
            blockerReason: 'critical blockers',
          }),
          injectedReleaseLease: async () => ({
            released: true,
            owner: 'alice',
            reason: 'released',
          }),
        }),
      /Story-scope review reported 3 critical blocker/,
    );

    const rows = [];
    await forEachLine(null, 5435, (parsed) => rows.push(parsed), config);
    const halts = rows.filter((r) => r.category === 'review-blocked');
    assert.equal(halts.length, 1);
    assert.deepEqual(halts[0].details.criticalByProvider, {
      'code-review': 2,
      native: 1,
    });
    assert.equal(halts[0].details.criticalCount, 3);
  });

  /**
   * A base-sync conflict flips the Story to `agent::blocked` and throws; the
   * claim stays with the operator who must resolve it.
   */
  it('keeps the lease and re-throws on a base-sync conflict', async (t) => {
    t.mock.module(GIT_UTILS_URL, defaultGitUtilsMock());
    mockCloseValidation(t, defaultCloseValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, defaultWorktreeManagerMock());
    const gh = makeFakeGh(() => {
      throw new Error('gh must not be invoked when base-sync fails');
    });

    const releaseCalls = [];
    const { runSingleStoryClose } = await import(`${SUT_URL}?t=lease-sync`);
    const provider = makeFakeProvider({
      initialStory: {
        id: 4258,
        state: 'open',
        title: 'sync conflict',
        labels: ['agent::executing'],
      },
    });
    await assert.rejects(
      () =>
        runSingleStoryClose({
          storyId: 4258,
          cwd: '/repo',
          skipValidation: true,
          // skipSync omitted so the base-sync phase runs and the injected
          // conflict throws.
          injectedProvider: provider,
          injectedConfig: fakeConfig(),
          injectedGh: gh,
          injectedSync: async () => ({
            synced: false,
            kind: 'conflict',
            conflictFiles: ['src/x.js'],
          }),
          injectedRunCodeReview: noopReview(),
          injectedReleaseLease: async ({ storyId }) => {
            releaseCalls.push(storyId);
            return { released: true, owner: 'alice', reason: 'released' };
          },
        }),
      /Base-sync failed \(conflict\).*src\/x\.js/,
    );

    assert.deepEqual(
      releaseCalls,
      [],
      'a base-sync conflict must leave the Story assigned to its operator',
    );
  });

  it('keeps the lease and re-throws when a close-validation gate goes red', async (t) => {
    t.mock.module(GIT_UTILS_URL, defaultGitUtilsMock());
    mockCloseValidation(t, {
      namedExports: {
        buildDefaultGates: () => [{ name: 'lint', cmd: 'npm', args: [] }],
        runCloseValidation: async () => ({
          ok: false,
          failed: [{ gate: { name: 'lint' }, status: 1, cwd: '/repo' }],
          skipped: [],
        }),
      },
    });
    t.mock.module(WORKTREE_MANAGER_URL, defaultWorktreeManagerMock());

    const releaseCalls = [];
    const { runSingleStoryClose } = await import(`${SUT_URL}?t=lease-red-gate`);
    const err = await runSingleStoryClose({
      storyId: 5784,
      cwd: '/repo',
      skipSync: true,
      noWaitForMerge: true,
      injectedProvider: makeFakeProvider({
        initialStory: {
          id: 5784,
          state: 'open',
          title: 'a red lint gate',
          labels: ['agent::executing'],
        },
      }),
      injectedConfig: fakeConfig(),
      injectedGh: makeFakeGh(() => {
        throw new Error('gh must not be reached: the gates failed first');
      }),
      injectedRunCodeReview: noopReview(),
      injectedReleaseLease: async ({ storyId }) => {
        releaseCalls.push(storyId);
        return { released: true, owner: 'alice', reason: 'released' };
      },
    }).then(
      () => null,
      (e) => e,
    );

    assert.ok(err, 'a red gate must throw, never return a failure');
    assert.equal(err.closePhase, 'close-validation');
    assert.deepEqual(
      releaseCalls,
      [],
      'a red gate must leave the Story assigned to its operator',
    );
  });
});

/**
 * Story #4860 — the close no longer drops the operator's claim the moment the
 * PR opens. Since Story #5784 the post-land tail's own step, which runs on a
 * CONFIRMED merge only, is the one release left in this runner; every failed
 * exit keeps the claim (pinned by the suite above).
 *
 * The property under test is a NEGATIVE one — "no release happened" — so each
 * test injects a release seam that records every call and asserts it stayed
 * empty. A future re-introduction of an eager release fails here rather than
 * quietly un-assigning tickets again.
 */
describe('runSingleStoryClose — the lease is held until the merge confirms (Story #4860)', () => {
  /** A `gh` that opens a PR and arms it, refusing anything else. */
  function ghOpeningPr(prUrl) {
    return makeFakeGh((args) => {
      if (args[1] === 'list') return [];
      if (args[1] === 'create') return `${prUrl}\n`;
      if (args[1] === 'merge') return 'ok';
      throw new Error(`unexpected gh: ${args.join(' ')}`);
    });
  }

  /** Stub the merge-wait phase to return a chosen outcome verbatim. */
  function mockConfirmMergePhase(t, outcome) {
    t.mock.module(CONFIRM_MERGE_PHASE_URL, {
      namedExports: {
        runConfirmMergePhase: async () => outcome,
        // The runner imports only the phase; these are re-exported so any
        // sibling importing the module URL still resolves.
        resolveMergeWaitConfig: () => ({ maxWaitSeconds: 1, pollMs: 1 }),
      },
    });
  }

  it('does not release on the no-wait ending: the PR is open and the human owns the merge', async (t) => {
    t.mock.module(GIT_UTILS_URL, defaultGitUtilsMock());
    mockCloseValidation(t, defaultCloseValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, defaultWorktreeManagerMock());

    const releaseCalls = [];
    const { runSingleStoryClose } = await import(
      `${SUT_URL}?t=lease-hold-nowait`
    );
    const { result } = await runSingleStoryClose({
      storyId: 4860,
      cwd: '/repo',
      skipValidation: true,
      skipSync: true,
      noWaitForMerge: true,
      injectedProvider: makeFakeProvider({
        initialStory: {
          id: 4860,
          state: 'open',
          title: 'hold the lease',
          labels: ['agent::executing'],
        },
      }),
      injectedConfig: fakeConfig(),
      injectedGh: ghOpeningPr('https://github.com/owner/repo/pull/860'),
      injectedRunCodeReview: noopReview(),
      injectedReleaseLease: async ({ storyId }) => {
        releaseCalls.push(storyId);
        return { released: true, owner: 'alice', reason: 'released' };
      },
    });

    assert.deepEqual(
      releaseCalls,
      [],
      'the PR is open — the Story must stay assigned to its operator',
    );
    assert.equal(result.leaseReleased, false);
    assert.match(
      result.note,
      /release the lease this close is still holding/,
      'the note tells the operator the claim is deliberately retained',
    );
  });

  it('Story #5784: releases exactly once, from the land tail, when the merge lands', async (t) => {
    t.mock.module(GIT_UTILS_URL, defaultGitUtilsMock());
    mockCloseValidation(t, defaultCloseValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, defaultWorktreeManagerMock());
    // The tail stub calls the release it is handed, so the assertion proves
    // the runner threads its release seam into the land tail.
    t.mock.module(POST_LAND_URL, {
      namedExports: {
        runPostLandTail: async (args) => {
          const outcome = await args.releaseStoryLeaseFn({
            provider: args.provider,
            storyId: args.storyId,
            config: args.config,
          });
          return {
            followUps: true,
            statusResync: true,
            worktreeReap: true,
            refCleanup: true,
            baseFastForward: true,
            tempPurge: true,
            leaseRelease: outcome.released === true,
            epicRollup: true,
            details: {},
          };
        },
      },
    });
    t.mock.module(CONFIRM_MERGE_PHASE_URL, {
      namedExports: {
        runConfirmMergePhase: async (opts) => ({
          confirmed: true,
          terminal: 'landed',
          action: 'done',
          tail: await opts.runPostLandTailFn({
            storyId: opts.storyId,
            storyBranch: opts.storyBranch,
            baseBranch: opts.baseBranch,
            cwd: opts.cwd,
            provider: opts.provider,
            config: opts.config,
            progress: opts.progress,
          }),
          prProbe: { state: 'MERGED', checksStatus: 'success' },
        }),
        resolveMergeWaitConfig: () => ({ maxWaitSeconds: 1, pollMs: 1 }),
      },
    });

    const releaseCalls = [];
    const { runSingleStoryClose } = await import(
      `${SUT_URL}?t=lease-release-on-land`
    );
    const { terminal, result } = await runSingleStoryClose({
      storyId: 5785,
      cwd: '/repo',
      skipValidation: true,
      skipSync: true,
      injectedProvider: makeFakeProvider({
        initialStory: {
          id: 5785,
          state: 'open',
          title: 'lands and releases',
          labels: ['agent::executing'],
        },
      }),
      injectedConfig: fakeConfig(),
      injectedGh: ghOpeningPr('https://github.com/owner/repo/pull/5785'),
      injectedRunCodeReview: noopReview(),
      injectedReleaseLease: async ({ storyId }) => {
        releaseCalls.push(storyId);
        return { released: true, owner: 'alice', reason: 'released' };
      },
    });

    assert.equal(terminal.status, 'landed');
    assert.deepEqual(releaseCalls, [5785], 'the land tail releases once');
    assert.equal(result.leaseReleased, true);
  });

  it('does not release on a merge.unlanded blocked terminal', async (t) => {
    t.mock.module(GIT_UTILS_URL, defaultGitUtilsMock());
    mockCloseValidation(t, defaultCloseValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, defaultWorktreeManagerMock());
    mockConfirmMergePhase(t, {
      confirmed: false,
      terminal: 'blocked',
      blockClass: 'checks-failed',
      reason: 'a required check went red',
      frictionCommentId: 'c-9',
    });

    const releaseCalls = [];
    const { runSingleStoryClose } = await import(
      `${SUT_URL}?t=lease-hold-blocked`
    );
    const { terminal } = await runSingleStoryClose({
      storyId: 4861,
      cwd: '/repo',
      skipValidation: true,
      skipSync: true,
      injectedProvider: makeFakeProvider({
        initialStory: {
          id: 4861,
          state: 'open',
          title: 'blocked but still owned',
          labels: ['agent::executing'],
        },
      }),
      injectedConfig: fakeConfig(),
      injectedGh: ghOpeningPr('https://github.com/owner/repo/pull/861'),
      injectedRunCodeReview: noopReview(),
      injectedReleaseLease: async ({ storyId }) => {
        releaseCalls.push(storyId);
        return { released: true, owner: 'alice', reason: 'released' };
      },
    });

    assert.equal(terminal.status, 'blocked');
    assert.deepEqual(
      releaseCalls,
      [],
      'a blocked Story keeps its owner: the PR is open and someone must fix it',
    );
  });

  it('Story #5533 AC-4/AC-7: a wait that hands back a DIRTY conflict ends failed at base-sync, keeping the lease and the worktree', async (t) => {
    t.mock.module(GIT_UTILS_URL, defaultGitUtilsMock());
    mockCloseValidation(t, defaultCloseValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, defaultWorktreeManagerMock());
    mockConfirmMergePhase(t, {
      confirmed: false,
      terminal: 'failed',
      phase: 'base-sync',
      reason:
        'PR #863 is DIRTY against origin/main and the merge-wait base sync could not land it (conflict): conflicting files = src/a.js',
      prProbe: { state: 'OPEN', checksStatus: 'pending' },
    });

    const releaseCalls = [];
    const provider = makeFakeProvider({
      initialStory: {
        id: 4863,
        state: 'open',
        title: 'dirty after arm',
        labels: ['agent::executing'],
      },
    });
    const { runSingleStoryClose } = await import(
      `${SUT_URL}?t=wait-dirty-failed`
    );
    const { success, result, terminal } = await runSingleStoryClose({
      storyId: 4863,
      cwd: '/repo',
      skipValidation: true,
      skipSync: true,
      injectedProvider: provider,
      injectedConfig: fakeConfig(),
      injectedGh: ghOpeningPr('https://github.com/owner/repo/pull/863'),
      injectedRunCodeReview: noopReview(),
      injectedReleaseLease: async ({ storyId }) => {
        releaseCalls.push(storyId);
        return { released: true, owner: 'alice', reason: 'released' };
      },
    });

    assert.equal(success, false);
    assert.equal(terminal.status, 'failed');
    assert.equal(terminal.phase, 'base-sync');
    assert.match(terminal.failure.reason, /src\/a\.js/);
    assert.equal(
      terminal.nextCommand,
      'node .agents/scripts/single-story-close.js --story 4863',
    );
    assert.deepEqual(releaseCalls, [], 'the Story keeps its owner');
    assert.equal(result.worktreeReaped, false, 'the worktree stays in place');
    assert.equal(
      provider
        ._updates()
        .some((u) => u.patch?.labels?.add?.includes('agent::blocked')),
      false,
      'a handed-back conflict never blocks',
    );
    const { validateTerminalEnvelope } = await import(
      '../.agents/scripts/lib/orchestration/story-deliver-terminal.js'
    );
    assert.equal(validateTerminalEnvelope(terminal).valid, true);
  });

  it('Story #5533: a re-run after the land confirms the merge without restoring a worktree it no longer has', async (t) => {
    // `--delete-branch` plus a sweep leaves no worktree, no local ref and no
    // origin branch. Restoring first would throw; the merged PR wins instead.
    const order = [];
    t.mock.module(GIT_UTILS_URL, {
      namedExports: {
        ...defaultGitUtilsMock().namedExports,
        // No local ref; `ls-remote --exit-code` exit 2: origin has no branch.
        gitSpawn: (_cwd, ...args) =>
          args[0] === 'ls-remote'
            ? { status: 2, stdout: '', stderr: '' }
            : defaultGitUtilsMock().namedExports.gitSpawn(_cwd, ...args),
        gitSync: (cwd, ...args) => {
          order.push(`${args[0]} @ ${cwd}`);
          return { status: 0, stdout: '', stderr: '' };
        },
      },
    });
    mockCloseValidation(t, defaultCloseValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, {
      namedExports: {
        WorktreeManager: class {
          async ensure() {
            order.push('ensure');
            throw new Error('restore must not run for a landed PR');
          }
        },
        parseWorktreePorcelain: (..._args) => [],
      },
    });
    mockConfirmMergePhase(t, {
      confirmed: true,
      terminal: 'landed',
      action: 'done',
      tail: {
        followUps: true,
        statusResync: true,
        worktreeReap: true,
        refCleanup: true,
        baseFastForward: true,
        tempPurge: true,
        leaseRelease: true,
        epicRollup: true,
        details: { worktreeReap: 'no-worktree' },
      },
      prProbe: { state: 'MERGED', checksStatus: 'success' },
    });
    const gh = makeFakeGh((args) => {
      if (args[1] === 'list') {
        return [
          { url: 'https://github.com/owner/repo/pull/864', state: 'MERGED' },
        ];
      }
      throw new Error(`unexpected gh: ${args.join(' ')}`);
    });

    const { runSingleStoryClose } = await import(
      `${SUT_URL}?t=landed-rerun-no-restore`
    );
    const { terminal, result } = await runSingleStoryClose({
      storyId: 4864,
      cwd: tempRoot,
      injectedProvider: makeFakeProvider({
        initialStory: {
          id: 4864,
          state: 'open',
          title: 'merged, label stale',
          labels: ['agent::closing'],
        },
      }),
      injectedConfig: fakeConfig({
        worktreeRoot: '.worktrees',
        worktreeEnabled: true,
      }),
      injectedGh: gh,
      injectedRunCodeReview: async () => {
        throw new Error('a landed PR is not reviewed again');
      },
    });

    assert.deepEqual(order, [], 'no restore, no push');
    assert.equal(terminal.status, 'landed');
    assert.equal(terminal.gates.validation, 'skipped');
    assert.equal(result.prNumber, 864);
    assert.equal(result.worktreeReaped, false, 'nothing was reaped');
  });

  it('a landed-PR probe whose gh read fails falls through to the worktree restore', async (t) => {
    t.mock.module(GIT_UTILS_URL, {
      namedExports: {
        ...defaultGitUtilsMock().namedExports,
        gitSpawn: (_cwd, ...args) =>
          args[0] === 'ls-remote'
            ? { status: 2, stdout: '', stderr: '' }
            : defaultGitUtilsMock().namedExports.gitSpawn(_cwd, ...args),
      },
    });
    mockCloseValidation(t, defaultCloseValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, defaultWorktreeManagerMock());
    const gh = makeFakeGh(() => {
      throw new Error('gh unreachable');
    });
    const { runSingleStoryClose } = await import(
      `${SUT_URL}?t=landed-probe-read-failure`
    );
    await assert.rejects(
      runSingleStoryClose({
        storyId: 4867,
        cwd: tempRoot,
        injectedProvider: makeFakeProvider({
          initialStory: {
            id: 4867,
            state: 'open',
            title: 'probe read fails',
            labels: ['agent::executing'],
          },
        }),
        injectedConfig: fakeConfig({
          worktreeRoot: '.worktrees',
          worktreeEnabled: true,
        }),
        injectedGh: gh,
        injectedRunCodeReview: noopReview(),
      }),
      // A failed read is "not merged": the restore runs and is what fails.
      /\[worktree-restore\] cannot recreate the story-4867 worktree/,
    );
  });

  // An OPEN PR on the head (a re-delivery) wins over an old merged one, and
  // a surviving tip the merged PR never held is unlanded work (Story #5877).
  for (const [variant, localRef, remoteBranch] of [
    ['an OPEN PR beside an old merged one', false, false],
    ['a surviving local story ref past the merged head', true, false],
    ['new work pushed to origin only, no PR yet', false, true],
  ])
    it(`Story #5533: a re-delivery with ${variant} never short-circuits`, async (t) => {
      const order = [];
      const wtPath = path.join(tempRoot, '.worktrees', 'story-4866');
      t.mock.module(GIT_UTILS_URL, {
        namedExports: {
          ...defaultGitUtilsMock().namedExports,
          gitSpawn: (_cwd, ...args) => {
            if (args[0] === 'show-ref') return { status: localRef ? 0 : 1 };
            if (args[0] === 'ls-remote')
              return { status: remoteBranch ? 0 : 2 };
            if (args[0] === 'fetch')
              return { status: 0, stdout: '', stderr: '' };
            return defaultGitUtilsMock().namedExports.gitSpawn(_cwd, ...args);
          },
          gitSync: (cwd, ...args) => {
            order.push(`${args[0]} @ ${cwd}`);
            return { status: 0, stdout: '', stderr: '' };
          },
        },
      });
      mockCloseValidation(t, defaultCloseValidationMock());
      t.mock.module(WORKTREE_MANAGER_URL, {
        namedExports: {
          WorktreeManager: class {
            async prune() {
              return { pruned: true };
            }
            async ensure() {
              order.push('ensure');
              mkdirSync(wtPath, { recursive: true });
              return { path: wtPath, created: true };
            }
          },
          parseWorktreePorcelain: (..._args) => [],
        },
      });
      mockConfirmMergePhase(t, {
        confirmed: false,
        terminal: 'pending',
        waitBudget: {
          maxWaitSeconds: 300,
          waitedSeconds: 300,
          cumulativeSeconds: 300,
          maxBudgetSeconds: 3600,
        },
        prProbe: { state: 'OPEN', checksStatus: 'pending' },
      });
      const gh = makeFakeGh((args) => {
        if (args[1] === 'list') {
          const merged = {
            url: 'https://github.com/owner/repo/pull/10',
            state: 'MERGED',
            headRefOid: 'old-merged-tip',
          };
          return localRef || remoteBranch
            ? [merged]
            : [
                merged,
                { url: 'https://github.com/owner/repo/pull/11', state: 'OPEN' },
              ];
        }
        if (args[1] === 'merge') return 'ok';
        throw new Error(`unexpected gh: ${args.join(' ')}`);
      });
      const { runSingleStoryClose } = await import(
        `${SUT_URL}?t=redelivery-${localRef}-${remoteBranch}`
      );
      const { result, terminal } = await runSingleStoryClose({
        storyId: 4866,
        cwd: tempRoot,
        skipValidation: true,
        skipSync: true,
        injectedProvider: makeFakeProvider({
          initialStory: {
            id: 4866,
            state: 'open',
            title: 'second delivery',
            labels: ['agent::executing'],
          },
        }),
        injectedConfig: fakeConfig({
          worktreeRoot: '.worktrees',
          worktreeEnabled: true,
        }),
        injectedGh: gh,
        injectedRunCodeReview: noopReview(),
      });
      if (!localRef && !remoteBranch) {
        assert.equal(result.prNumber, 11, 'the OPEN PR is the one waited on');
      }
      assert.equal(terminal.status, 'pending', 'never landed off the old PR');
      assert.ok(order.includes('ensure'), 'the worktree is restored as usual');
      assert.ok(order.includes(`push @ ${wtPath}`), 'the new work is pushed');
    });

  it('Story #5877: a surviving branch and worktree whose head already MERGED settles through the land tail', async (t) => {
    // The land tail's reap is pending or failed, so the worktree and branch
    // outlived the merge. Branch survival is not unlanded work.
    const order = [];
    mkdirSync(path.join(tempRoot, '.worktrees', 'story-5877'), {
      recursive: true,
    });
    t.mock.module(GIT_UTILS_URL, {
      namedExports: {
        ...defaultGitUtilsMock().namedExports,
        // Both refs survive, at the tip the merged PR carried.
        gitSpawn: (cwd, ...args) => {
          if (args[0] === 'show-ref')
            return { status: 0, stdout: 'abc5539 refs/heads/story-5877\n' };
          if (args[0] === 'ls-remote')
            return { status: 0, stdout: 'abc5539\trefs/heads/story-5877\n' };
          return defaultGitUtilsMock().namedExports.gitSpawn(cwd, ...args);
        },
        gitSync: (cwd, ...args) => {
          order.push(`${args[0]} @ ${cwd}`);
          return { status: 0, stdout: '', stderr: '' };
        },
      },
    });
    mockCloseValidation(t, {
      namedExports: {
        buildDefaultGates: () => [],
        runCloseValidation: async () => {
          order.push('validation');
          return { ok: true, failed: [] };
        },
      },
    });
    t.mock.module(WORKTREE_MANAGER_URL, {
      namedExports: {
        WorktreeManager: class {
          async ensure() {
            order.push('ensure');
            throw new Error('restore must not run for a landed PR');
          }
        },
        parseWorktreePorcelain: (..._args) => [],
      },
    });
    mockConfirmMergePhase(t, {
      confirmed: true,
      terminal: 'landed',
      action: 'done',
      tail: {
        followUps: true,
        statusResync: true,
        worktreeReap: true,
        refCleanup: true,
        baseFastForward: true,
        tempPurge: true,
        leaseRelease: true,
        epicRollup: true,
        details: {},
      },
      prProbe: { state: 'MERGED', checksStatus: 'success' },
    });
    const ghCalls = [];
    const gh = makeFakeGh((args) => {
      ghCalls.push(args.slice());
      if (args[1] === 'list') {
        return [
          {
            url: 'https://github.com/owner/repo/pull/5539',
            state: 'MERGED',
            mergedAt: '2026-10-23T16:35:01Z',
            headRefOid: 'abc5539',
          },
        ];
      }
      throw new Error(`unexpected gh: ${args.join(' ')}`);
    });
    const { runSingleStoryClose } = await import(
      `${SUT_URL}?t=5877-surviving-merged`
    );
    const { terminal, result } = await runSingleStoryClose({
      storyId: 5877,
      cwd: tempRoot,
      injectedProvider: makeFakeProvider({
        initialStory: {
          id: 5877,
          state: 'open',
          title: 'merged, reap pending',
          labels: ['agent::closing'],
        },
      }),
      injectedConfig: fakeConfig({
        worktreeRoot: '.worktrees',
        worktreeEnabled: true,
      }),
      injectedGh: gh,
      injectedRunCodeReview: async () => {
        throw new Error('a landed PR is not reviewed again');
      },
    });

    assert.deepEqual(order, [], 'no restore, sync, validation or push');
    assert.deepEqual(ghCalls, [
      [
        'pr',
        'list',
        '--head',
        'story-5877',
        '--state',
        'all',
        '--json',
        'url,state,mergedAt,headRefOid',
      ],
    ]);
    assert.equal(terminal.status, 'landed');
    assert.equal(terminal.gates.validation, 'skipped');
    assert.equal(terminal.gates.baseSync, 'skipped');
    assert.equal(result.prNumber, 5539);
  });

  it('Story #5533: a closed Story short-circuits before any worktree restore', async (t) => {
    const order = [];
    t.mock.module(GIT_UTILS_URL, defaultGitUtilsMock());
    mockCloseValidation(t, defaultCloseValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, {
      namedExports: {
        WorktreeManager: class {
          async ensure() {
            order.push('ensure');
            return { path: '/never' };
          }
        },
        parseWorktreePorcelain: (..._args) => [],
      },
    });
    const { runSingleStoryClose } = await import(
      `${SUT_URL}?t=closed-no-restore`
    );
    const { terminal } = await runSingleStoryClose({
      storyId: 4865,
      cwd: tempRoot,
      injectedProvider: makeFakeProvider({
        initialStory: {
          id: 4865,
          state: 'closed',
          title: 'already landed',
          labels: ['agent::done'],
        },
      }),
      injectedConfig: fakeConfig({
        worktreeRoot: '.worktrees',
        worktreeEnabled: true,
      }),
      injectedGh: makeFakeGh(() => {
        throw new Error('a closed Story reads no PR');
      }),
      injectedRunCodeReview: noopReview(),
    });
    assert.equal(terminal.status, 'landed');
    assert.deepEqual(order, []);
  });

  it('reports leaseReleased from the tail on a landed terminal, never from its own call', async (t) => {
    t.mock.module(GIT_UTILS_URL, defaultGitUtilsMock());
    mockCloseValidation(t, defaultCloseValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, defaultWorktreeManagerMock());
    mockConfirmMergePhase(t, {
      confirmed: true,
      terminal: 'landed',
      action: 'done',
      tail: {
        followUps: true,
        statusResync: true,
        worktreeReap: true,
        refCleanup: true,
        baseFastForward: true,
        tempPurge: true,
        leaseRelease: true,
        epicRollup: true,
        details: {},
      },
      prProbe: { checksStatus: 'success' },
    });

    const releaseCalls = [];
    const { runSingleStoryClose } = await import(
      `${SUT_URL}?t=lease-hold-landed`
    );
    const { result, terminal } = await runSingleStoryClose({
      storyId: 4862,
      cwd: '/repo',
      skipValidation: true,
      skipSync: true,
      injectedProvider: makeFakeProvider({
        initialStory: {
          id: 4862,
          state: 'open',
          title: 'landed and released',
          labels: ['agent::executing'],
        },
      }),
      injectedConfig: fakeConfig(),
      injectedGh: ghOpeningPr('https://github.com/owner/repo/pull/862'),
      injectedRunCodeReview: noopReview(),
      injectedReleaseLease: async ({ storyId }) => {
        releaseCalls.push(storyId);
        return { released: true, owner: 'alice', reason: 'released' };
      },
    });

    assert.equal(terminal.status, 'landed');
    assert.equal(
      result.leaseReleased,
      true,
      'the tail released it, so the result says so',
    );
    assert.equal(
      result.worktreeReaped,
      true,
      'Story #5533: worktreeReaped comes from the tail step',
    );
    assert.deepEqual(
      releaseCalls,
      [],
      'the runner itself never releases on the clean path — the tail owns it',
    );
    // Story #5417: per-phase durations ride the landed envelope and validate.
    for (const p of [
      'wrong-tree-guard',
      'push',
      'auto-merge',
      'confirm-merge',
    ]) {
      assert.equal(typeof terminal.phaseDurations?.[p], 'number', p);
    }
    const { validateTerminalEnvelope } = await import(
      '../.agents/scripts/lib/orchestration/story-deliver-terminal.js'
    );
    assert.equal(validateTerminalEnvelope(terminal).valid, true);
  });
});

/**
 * `merged` on close's result is derived from what the run OBSERVED, in both
 * finishers.
 *
 * Two merges the close had itself watched happen were reported as
 * `merged: false`, and the note derived from that flag then read "NOT merged":
 *
 *   - a repository with no native auto-merge is direct squash-merged
 *     synchronously by the arm phase, and under `--no-wait-merge` the no-wait
 *     finisher never looked at `directMerged` at all — it also hard-coded
 *     `pr.state: 'OPEN'` for a PR it had just merged;
 *   - a merge whose `agent::done` flip failed (a `pending` outcome carrying
 *     `mergedFlipFailed`), and the wait finisher read `waitOutcome.confirmed`
 *     alone — so the result
 *     said NOT merged while the terminal envelope for the SAME run reported
 *     `pr.state: MERGED` off the probe.
 *
 * These assert against the observed inputs (what gh did, what the wait
 * outcome carried), never against the result's own flag.
 */
describe('runSingleStoryClose — merged is what the run observed (Story #5279)', () => {
  /**
   * A `gh` whose repository has no native auto-merge: the `--auto` arm is
   * refused with the documented signature, and the direct `--squash` merge
   * that follows lands the PR. Records the merge argv so a test can assert
   * the direct merge is what actually happened.
   */
  function ghWithoutNativeAutoMerge(prUrl, mergeCalls) {
    return makeFakeGh((args) => {
      if (args[1] === 'list') return [];
      if (args[1] === 'create') return `${prUrl}\n`;
      if (args[1] === 'view') return { mergeStateStatus: 'CLEAN' };
      if (args[1] === 'merge') {
        mergeCalls.push(args.slice());
        if (args.includes('--auto')) {
          const err = new Error('gh pr merge failed');
          err.code = 1;
          err.stderr =
            'Auto merge is not allowed for this repository (GraphQL: ' +
            'enablePullRequestAutoMerge)';
          throw err;
        }
        return 'ok';
      }
      throw new Error(`unexpected gh: ${args.join(' ')}`);
    });
  }

  function mockConfirmMergePhaseOutcome(t, outcome) {
    t.mock.module(CONFIRM_MERGE_PHASE_URL, {
      namedExports: {
        runConfirmMergePhase: async () => outcome,
        resolveMergeWaitConfig: () => ({ maxWaitSeconds: 1, pollMs: 1 }),
      },
    });
  }

  it('AC-1: a direct squash-merge under --no-wait-merge reports merged and pr.state MERGED', async (t) => {
    t.mock.module(GIT_UTILS_URL, defaultGitUtilsMock());
    mockCloseValidation(t, defaultCloseValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, defaultWorktreeManagerMock());

    const mergeCalls = [];
    const { runSingleStoryClose } = await import(`${SUT_URL}?t=5279-direct`);
    const { result, terminal } = await runSingleStoryClose({
      storyId: 5279,
      cwd: '/repo',
      skipValidation: true,
      skipSync: true,
      noWaitForMerge: true,
      injectedProvider: makeFakeProvider({
        initialStory: {
          id: 5279,
          state: 'open',
          title: 'direct merge, no wait',
          labels: ['agent::executing'],
        },
      }),
      injectedConfig: fakeConfig(),
      injectedGh: ghWithoutNativeAutoMerge(
        'https://github.com/owner/repo/pull/279',
        mergeCalls,
      ),
      injectedRunCodeReview: noopReview(),
    });

    // The observed input: the arm was refused and a direct squash-merge ran.
    assert.equal(mergeCalls.length, 2, 'the --auto arm then the direct merge');
    assert.ok(mergeCalls[1].includes('--squash'));
    assert.ok(!mergeCalls[1].includes('--auto'));

    assert.equal(result.directMerged, true);
    assert.equal(result.merged, true, 'the run watched this PR merge');
    assert.equal(terminal.pr.state, 'MERGED');
    // Still `pending`: the merge landed but this ending never flips
    // agent::done, closes the issue or runs the tail — `nextCommand` does.
    assert.equal(terminal.status, 'pending');
    assert.match(terminal.nextCommand, /single-story-confirm-merge\.js/);
    assert.equal(result.leaseReleased, false);
    assert.match(result.note, /DIRECT squash-merge/);
    assert.doesNotMatch(result.note, /NOT merged/);
    assert.match(result.note, /did NOT finish the land/);
  });

  it('AC-1: a merge whose agent::done flip failed reports merged, pending on the confirm', async (t) => {
    t.mock.module(GIT_UTILS_URL, defaultGitUtilsMock());
    mockCloseValidation(t, defaultCloseValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, defaultWorktreeManagerMock());
    // The observed input: the merge landed, only the label write failed.
    mockConfirmMergePhaseOutcome(t, {
      confirmed: false,
      terminal: 'pending',
      mergedFlipFailed: true,
      reason: 'label write failed after the merge landed',
      frictionCommentId: 'c-5279',
      elapsedSeconds: 12,
      prProbe: { state: 'MERGED', checksStatus: 'success' },
    });

    const gh = makeFakeGh((args) => {
      if (args[1] === 'list') return [];
      if (args[1] === 'create') {
        return 'https://github.com/owner/repo/pull/280\n';
      }
      if (args[1] === 'view') return { mergeStateStatus: 'CLEAN' };
      if (args[1] === 'merge') return 'ok';
      throw new Error(`unexpected gh: ${args.join(' ')}`);
    });

    const { runSingleStoryClose } = await import(`${SUT_URL}?t=5279-flip`);
    const { result, terminal } = await runSingleStoryClose({
      storyId: 5280,
      cwd: '/repo',
      skipValidation: true,
      skipSync: true,
      injectedProvider: makeFakeProvider({
        initialStory: {
          id: 5280,
          state: 'open',
          title: 'merged, flip failed',
          labels: ['agent::executing'],
        },
      }),
      injectedConfig: fakeConfig(),
      injectedGh: gh,
      injectedRunCodeReview: noopReview(),
    });

    assert.equal(terminal.status, 'pending');
    assert.equal(terminal.blocked, null);
    assert.match(
      terminal.nextCommand,
      /single-story-confirm-merge\.js --story 5280$/,
    );
    // The envelope reports the merge off the probe; the result must agree.
    assert.equal(terminal.pr.state, 'MERGED');
    assert.equal(result.merged, true);
    assert.doesNotMatch(result.note, /NOT merged/);
    // …and must not claim the flip, the issue close or the tail: the whole
    // point of this block class is that they did not happen.
    assert.match(result.note, /did NOT finish the land/);
    assert.equal(result.leaseReleased, false);
  });

  it('AC-2: a failed gate tags the error with the outcomes the run observed', async (t) => {
    // The wiring half of AC-2: `gatesForFailedPhase` can only REPORT what the
    // runner hands it, so the tag itself has to be proven end to end. Without
    // it the failed terminal falls back to naming no baselines gate at all,
    // which is correct but vacuous.
    t.mock.module(GIT_UTILS_URL, defaultGitUtilsMock());
    mockCloseValidation(t, {
      namedExports: {
        buildDefaultGates: () => [
          {
            name: REAL_BASELINES_GATE_NAMES.independent,
            cmd: 'node',
            args: [],
          },
        ],
        runCloseValidation: async () => ({
          ok: false,
          failed: [
            {
              gate: { name: REAL_BASELINES_GATE_NAMES.independent },
              status: 1,
              cwd: '/repo',
            },
          ],
          skipped: [],
        }),
      },
    });
    t.mock.module(WORKTREE_MANAGER_URL, defaultWorktreeManagerMock());

    const { runSingleStoryClose } = await import(`${SUT_URL}?t=5279-gates`);
    const err = await runSingleStoryClose({
      storyId: 5282,
      cwd: '/repo',
      skipSync: true,
      noWaitForMerge: true,
      injectedProvider: makeFakeProvider({
        initialStory: {
          id: 5282,
          state: 'open',
          title: 'a red baselines gate',
          labels: ['agent::executing'],
        },
      }),
      injectedConfig: fakeConfig(),
      injectedGh: makeFakeGh(() => {
        throw new Error('gh must not be reached: the gates failed first');
      }),
      injectedRunCodeReview: noopReview(),
    }).then(
      () => null,
      (e) => e,
    );

    assert.ok(err, 'a red gate must throw, never return a failure');
    assert.equal(err.closePhase, 'close-validation');
    assert.deepEqual(err.closeGates, {
      [REAL_BASELINES_GATE_NAMES.independent]: 'failed',
    });
    assert.ok(
      !(REAL_BASELINES_GATE_NAMES.coverage in err.closeGates),
      'the entry this run never registered must not appear',
    );
  });

  it('an ordinary wait that expired unmerged is still not merged', async (t) => {
    // The negative control for the derivation above: no confirmation, no
    // flip-failed class, no direct merge — nothing observed a merge.
    t.mock.module(GIT_UTILS_URL, defaultGitUtilsMock());
    mockCloseValidation(t, defaultCloseValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, defaultWorktreeManagerMock());
    mockConfirmMergePhaseOutcome(t, {
      confirmed: false,
      terminal: 'pending',
      reason: 'still in flight',
      prProbe: { state: 'OPEN', checksStatus: 'pending' },
      waitBudget: { maxWaitSeconds: 1, waitedSeconds: 1, maxBudgetSeconds: 2 },
    });

    const gh = makeFakeGh((args) => {
      if (args[1] === 'list') return [];
      if (args[1] === 'create') {
        return 'https://github.com/owner/repo/pull/281\n';
      }
      if (args[1] === 'view') return { mergeStateStatus: 'CLEAN' };
      if (args[1] === 'merge') return 'ok';
      throw new Error(`unexpected gh: ${args.join(' ')}`);
    });

    const { runSingleStoryClose } = await import(`${SUT_URL}?t=5279-pending`);
    const { result, terminal } = await runSingleStoryClose({
      storyId: 5281,
      cwd: '/repo',
      skipValidation: true,
      skipSync: true,
      injectedProvider: makeFakeProvider({
        initialStory: {
          id: 5281,
          state: 'open',
          title: 'still in flight',
          labels: ['agent::executing'],
        },
      }),
      injectedConfig: fakeConfig(),
      injectedGh: gh,
      injectedRunCodeReview: noopReview(),
    });

    assert.equal(terminal.status, 'pending');
    assert.equal(result.merged, false);
    assert.match(result.note, /NOT merged/);
  });
});

describe('runSingleStoryClose — pipeline endings past the PR phase', () => {
  it('an already-merged PR skips the review and the arm, and hands the land to confirm', async (t) => {
    const ghCalls = [];
    const gh = makeFakeGh((args) => {
      ghCalls.push(args.slice());
      if (args[1] === 'list') {
        return [
          {
            url: 'https://github.com/owner/repo/pull/88',
            state: 'MERGED',
            mergedAt: '2026-09-25T10:00:00Z',
          },
        ];
      }
      throw new Error(`unexpected gh: ${args.join(' ')}`);
    });
    t.mock.module(GIT_UTILS_URL, defaultGitUtilsMock());
    mockCloseValidation(t, defaultCloseValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, defaultWorktreeManagerMock());

    const { runSingleStoryClose } = await import(`${SUT_URL}?t=already-merged`);
    let reviewRan = false;
    const { result, terminal } = await runSingleStoryClose({
      storyId: 88,
      cwd: '/repo',
      skipValidation: true,
      skipSync: true,
      noWaitForMerge: true,
      injectedProvider: makeFakeProvider({
        initialStory: {
          id: 88,
          state: 'open',
          title: 'Landed between invocations',
          labels: ['agent::executing'],
        },
      }),
      injectedConfig: fakeConfig(),
      injectedRunCodeReview: async () => {
        reviewRan = true;
        return { halted: false };
      },
      injectedGh: gh,
    });

    assert.equal(reviewRan, false, 'an already-merged PR is never reviewed');
    // Story #5877 — the landed probe cannot read the branch tip here, so it
    // declines; the PR phase's own probe then reports the merge.
    assert.equal(
      ghCalls.length,
      2,
      'only the two PR probes run — no create, no merge',
    );
    assert.equal(result.prNumber, 88);
    assert.equal(result.autoMergeEnabled, true);
    assert.equal(terminal.status, 'pending');
    assert.equal(
      terminal.nextCommand,
      'node .agents/scripts/single-story-confirm-merge.js --story 88',
    );
  });

  it('an un-armed PR under autoMerge=strict rests at agent::closing even with --wait-merge', async (t) => {
    const gh = makeFakeGh((args) => {
      if (args[1] === 'list') return [];
      if (args[1] === 'create')
        return 'https://github.com/owner/repo/pull/89\n';
      throw new Error(`unexpected gh: ${args.join(' ')}`);
    });
    t.mock.module(GIT_UTILS_URL, defaultGitUtilsMock());
    mockCloseValidation(t, defaultCloseValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, defaultWorktreeManagerMock());

    const { runSingleStoryClose } = await import(`${SUT_URL}?t=operator-merge`);
    const { result, terminal } = await runSingleStoryClose({
      storyId: 89,
      cwd: '/repo',
      skipValidation: true,
      skipSync: true,
      waitForMerge: true,
      injectedProvider: makeFakeProvider({
        initialStory: {
          id: 89,
          state: 'open',
          title: 'Operator merges',
          labels: ['agent::executing'],
        },
      }),
      injectedConfig: fakeConfig({ autoMerge: 'strict' }),
      injectedRunCodeReview: noopReview(),
      injectedGh: gh,
    });

    assert.equal(result.autoMergeEnabled, false);
    assert.equal(result.waitedForMerge, false);
    assert.equal(terminal.status, 'pending');
    assert.equal(terminal.phase, 'auto-merge');
  });
});

describe('runSingleStoryClose — close re-takes the Story lease (Story #5706)', () => {
  /** A provider that applies assignee patches the way GitHub does. */
  function leaseProvider(initialStory, events) {
    let story = { ...initialStory };
    const updates = [];
    return {
      getTicket: async () => ({ ...story }),
      updateTicket: async (id, patch) => {
        updates.push({ id, patch });
        if (patch.addAssignees || patch.assignees) events.push('lease');
        const assignees =
          patch.assignees ??
          (patch.addAssignees
            ? [...(story.assignees ?? []), ...patch.addAssignees]
            : story.assignees);
        const { addAssignees: _add, ...rest } = patch;
        story = { ...story, ...rest, assignees };
      },
      _story: () => story,
      _updates: () => updates,
    };
  }

  function leaseConfig() {
    return { ...fakeConfig(), github: { operatorHandle: '@alice' } };
  }

  function recordingGh(events) {
    return makeFakeGh((args) => {
      events.push(`gh:${args[1]}`);
      if (args[1] === 'list') return [];
      if (args[1] === 'create')
        return 'https://github.com/owner/repo/pull/5706\n';
      if (args[1] === 'merge') return 'ok';
      throw new Error(`unexpected gh: ${args.join(' ')}`);
    });
  }

  function recordingGit(events) {
    return defaultGitUtilsMock({
      pushImpl: (_cwd, ...args) => {
        events.push(`git:${args[0]}`);
        return { status: 0, stdout: '', stderr: '' };
      },
    });
  }

  it('AC-4: an unassigned open Story is assigned to the operator before any push or PR write', async (t) => {
    const events = [];
    t.mock.module(GIT_UTILS_URL, recordingGit(events));
    mockCloseValidation(t, defaultCloseValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, defaultWorktreeManagerMock());
    const provider = leaseProvider(
      {
        id: 5706,
        state: 'open',
        title: 're-close after a block',
        labels: ['agent::blocked'],
        assignees: [],
      },
      events,
    );
    const { runSingleStoryClose } = await import(
      `${SUT_URL}?t=lease-reacquire`
    );
    await runSingleStoryClose({
      storyId: 5706,
      cwd: '/repo',
      skipValidation: true,
      skipSync: true,
      noWaitForMerge: true,
      injectedProvider: provider,
      injectedConfig: leaseConfig(),
      injectedGh: recordingGh(events),
      injectedRunCodeReview: noopReview(),
      injectedReleaseLease: async () => ({
        released: false,
        owner: 'alice',
        reason: 'not-held',
      }),
    });
    assert.deepEqual(provider._story().assignees, ['alice']);
    assert.equal(events[0], 'lease', `lease first, got ${events.join(',')}`);
    assert.ok(
      events.some((e) => e === 'gh:create'),
      'the close went on to open the PR',
    );
  });

  it('AC-5: a foreign holder refuses the close with init wording before anything is pushed', async (t) => {
    const events = [];
    t.mock.module(GIT_UTILS_URL, recordingGit(events));
    mockCloseValidation(t, defaultCloseValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, defaultWorktreeManagerMock());
    const provider = leaseProvider(
      {
        id: 5707,
        state: 'open',
        title: 'someone else owns it',
        labels: ['agent::executing'],
        assignees: ['bob'],
      },
      events,
    );
    const { runSingleStoryClose } = await import(`${SUT_URL}?t=lease-foreign`);
    await assert.rejects(
      runSingleStoryClose({
        storyId: 5707,
        cwd: '/repo',
        skipValidation: true,
        skipSync: true,
        noWaitForMerge: true,
        injectedProvider: provider,
        injectedConfig: leaseConfig(),
        injectedGh: recordingGh(events),
        injectedRunCodeReview: noopReview(),
      }),
      /single-story lease: Story #5707 is currently held by @bob\. Another \/mandrel-deliver run owns this Story/,
    );
    assert.deepEqual(events, [], 'no push, no PR write, no lease write');
    assert.deepEqual(provider._story().assignees, ['bob']);
  });

  it('AC-5: an already-closed Story takes no lease', async (t) => {
    t.mock.module(GIT_UTILS_URL, defaultGitUtilsMock());
    mockCloseValidation(t, defaultCloseValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, defaultWorktreeManagerMock());
    const acquires = [];
    const { runSingleStoryClose } = await import(`${SUT_URL}?t=lease-closed`);
    const { result } = await runSingleStoryClose({
      storyId: 5708,
      cwd: '/repo',
      skipValidation: true,
      skipSync: true,
      noWaitForMerge: true,
      injectedProvider: makeFakeProvider({
        initialStory: {
          id: 5708,
          state: 'closed',
          title: 'Done',
          labels: ['agent::done'],
        },
      }),
      injectedConfig: leaseConfig(),
      injectedRunCodeReview: noopReview(),
      injectedGh: makeFakeGh(() => {
        throw new Error('gh must not be invoked when noop');
      }),
      injectedAcquireLease: async (args) => {
        acquires.push(args.storyId);
        return { acquired: true, owner: 'alice', reason: 'unclaimed' };
      },
    });
    assert.equal(result.reason, 'already-closed');
    assert.deepEqual(acquires, []);
  });

  it('skips the acquire when no operator handle is configured', async (t) => {
    t.mock.module(GIT_UTILS_URL, defaultGitUtilsMock());
    mockCloseValidation(t, defaultCloseValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, defaultWorktreeManagerMock());
    const acquires = [];
    const { runSingleStoryClose } = await import(
      `${SUT_URL}?t=lease-no-handle`
    );
    await runSingleStoryClose({
      storyId: 5709,
      cwd: '/repo',
      skipValidation: true,
      skipSync: true,
      noWaitForMerge: true,
      injectedProvider: makeFakeProvider({
        initialStory: {
          id: 5709,
          state: 'open',
          title: 'no handle',
          labels: ['agent::executing'],
        },
      }),
      injectedConfig: fakeConfig(),
      injectedRunCodeReview: noopReview(),
      injectedGh: recordingGh([]),
      injectedAcquireLease: async (args) => {
        acquires.push(args.storyId);
        return { acquired: true, owner: 'alice', reason: 'unclaimed' };
      },
    });
    assert.deepEqual(acquires, []);
  });
});

/**
 * Story #5793 AC-1 — a cloud session whose GitHub proxy 403s GraphQL closes a
 * Story end to end: the preflight selects REST, the PR opens with
 * `POST …/pulls`, the CCR arm is refused so the REAL merge wait squash-merges
 * on green pinned to the head SHA, and the Story lands at `agent::done` —
 * with no `gh pr` subcommand spawned.
 */
describe('runSingleStoryClose — the REST transport (Story #5793)', () => {
  const PR_URL = 'https://github.com/owner/repo/pull/5793';
  const PULL = {
    number: 5793,
    html_url: PR_URL,
    state: 'open',
    merged: false,
    merged_at: null,
    created_at: '2026-10-20T00:00:00Z',
    node_id: 'PR_5793',
    mergeable_state: 'clean',
    auto_merge: null,
    head: {
      sha: 'feed5793',
      ref: 'story-5793',
      repo: { full_name: 'owner/repo' },
    },
    base: { ref: 'main', repo: { full_name: 'owner/repo' } },
  };

  /** A `createGh` over a recording exec that speaks only REST. */
  function restOnlyGh() {
    const argvs = [];
    const bodies = [];
    const routes = {
      'GET repos/{owner}/{repo}/pulls?head={owner}:story-5793&state=all': [],
      'POST repos/{owner}/{repo}/pulls': PULL,
      'GET repos/{owner}/{repo}/pulls/5793': PULL,
      'GET repos/{owner}/{repo}/commits/feed5793/check-runs?per_page=100': {
        check_runs: [
          { name: 'test', status: 'completed', conclusion: 'success' },
        ],
      },
      'GET repos/{owner}/{repo}/commits/feed5793/status': { statuses: [] },
      'GET repos/{owner}/{repo}/rules/branches/main': [],
      'PUT repos/{owner}/{repo}/pulls/5793/ccr/auto_merge': new GhExecError(
        'gh-exec: gh exited with code 1',
        { args: [], stderr: 'gh: Not Found (HTTP 404)', code: 1 },
      ),
      'PUT repos/{owner}/{repo}/pulls/5793/merge': { merged: true, sha: 'sq1' },
      'DELETE repos/{owner}/{repo}/git/refs/heads/story-5793': {},
    };
    const exec = async ({ args, input }) => {
      argvs.push(args);
      const [, , method, endpoint] = args;
      const key = `${method} ${endpoint}`;
      if (!Object.hasOwn(routes, key)) {
        throw new Error(`unexpected gh: ${args.join(' ')}`);
      }
      bodies.push({ key, body: input ? JSON.parse(input) : null });
      if (routes[key] instanceof Error) throw routes[key];
      return { stdout: JSON.stringify(routes[key]), stderr: '', code: 0 };
    };
    return { gh: createGh(exec), argvs, bodies };
  }

  it('opens, arms, merges on green and lands with no gh pr subcommand', async (t) => {
    t.after(() => setGraphqlAvailability(null));
    t.mock.module(GIT_UTILS_URL, defaultGitUtilsMock());
    mockCloseValidation(t, defaultCloseValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, defaultWorktreeManagerMock());
    t.mock.module(POST_LAND_URL, {
      namedExports: {
        runPostLandTail: async () => ({
          followUps: true,
          statusResync: true,
          worktreeReap: true,
          refCleanup: true,
          baseFastForward: true,
          tempPurge: true,
          leaseRelease: false,
          epicRollup: true,
          details: {},
        }),
      },
    });
    const { gh, argvs, bodies } = restOnlyGh();
    // Applies `{ add, remove }` label patches, so the done flip is observable.
    let labels = ['agent::executing'];
    const provider = {
      getTicket: async () => ({
        id: 5793,
        state: 'open',
        title: 'close over REST',
        labels: [...labels],
      }),
      updateTicket: async (_id, patch) => {
        const remove = new Set(patch?.labels?.remove ?? []);
        labels = [
          ...labels.filter((l) => !remove.has(l)),
          ...(patch?.labels?.add ?? []),
        ];
      },
      getTicketComments: async () => [],
      postComment: async () => ({ id: 1 }),
    };
    const { runSingleStoryClose } = await import(
      `${SUT_URL}?t=rest-transport-e2e`
    );
    const { terminal } = await runSingleStoryClose({
      storyId: 5793,
      cwd: '/repo',
      skipValidation: true,
      skipSync: true,
      injectedProvider: provider,
      injectedConfig: fakeConfig(),
      injectedGh: gh,
      injectedRunCodeReview: noopReview(),
      injectedGraphqlProbe: async () => ({
        verdict: 'unavailable',
        available: false,
        reason: 'http-403',
        detail:
          'gh: GitHub GraphQL is not available from Claude Code sessions (HTTP 403)',
      }),
    });

    assert.equal(terminal.status, 'landed');
    assert.ok(labels.includes('agent::done'), `labels: ${labels}`);
    assert.deepEqual(
      argvs.filter((a) => a[0] !== 'api'),
      [],
      'no gh pr subcommand is spawned',
    );
    const keys = bodies.map((b) => b.key);
    assert.ok(keys.includes('POST repos/{owner}/{repo}/pulls'));
    assert.ok(
      keys.includes('PUT repos/{owner}/{repo}/pulls/5793/ccr/auto_merge'),
    );
    const merge = bodies.find(
      (b) => b.key === 'PUT repos/{owner}/{repo}/pulls/5793/merge',
    );
    assert.deepEqual(merge.body, { merge_method: 'squash', sha: 'feed5793' });
  });
});

describe('runSingleStoryClose — coordination events in the terminal envelope', () => {
  const NOW = new Date('2026-11-20T12:00:00Z');

  function mockCloseModules(t) {
    t.mock.module(GIT_UTILS_URL, defaultGitUtilsMock());
    mockCloseValidation(t, defaultCloseValidationMock());
    t.mock.module(WORKTREE_MANAGER_URL, defaultWorktreeManagerMock());
  }

  /** A no-wait close over a provider that carries a live channel. */
  async function closeWith(tag, { prepare = () => {}, env = {} } = {}) {
    const { runSingleStoryClose } = await import(`${SUT_URL}?t=${tag}`);
    const config = fakeConfig();

    const provider = Object.assign(
      makeChannelProvider(),
      makeFakeProvider({
        initialStory: {
          id: 1234,
          state: 'open',
          title: 'Test story',
          labels: ['agent::executing'],
          body: '',
        },
      }),
    );
    // A sibling's event naming this Story.
    provider.add(
      9,
      encodeEventComment(
        buildEvent(
          {
            kind: 'landed',
            summary: 'A sibling landed',
            stories: [1234],
            storyId: 9,
          },
          { now: () => NOW },
        ),
      ),
    );
    await prepare(provider, config);
    const lines = [];
    const outcome = await runSingleStoryClose({
      storyId: 1234,
      cwd: '/repo',
      skipValidation: true,
      skipSync: true,
      noWaitForMerge: true,
      injectedProvider: provider,
      injectedConfig: config,
      injectedRunCodeReview: noopReview(),
      injectedGh: makeFakeGh((args) => {
        if (args[1] === 'list') return [];
        if (args[1] === 'create') {
          return 'https://github.com/owner/repo/pull/123\n';
        }
        if (args[1] === 'merge') return 'ok';
        throw new Error(`unexpected gh: ${args.join(' ')}`);
      }),
      injectedCoordination: {
        env,
        now: () => NOW,
        write: (block) => lines.push(block),
      },
    });
    return { ...outcome, lines };
  }
  const settled = ({ success, result, terminal }) => ({
    success,
    result,
    status: terminal.status,
    phase: terminal.phase,
    gates: terminal.gates,
    nextCommand: terminal.nextCommand,
  });

  it('lists the pertinent events since the Story started, seen or not, and prints the block', async (t) => {
    mockCloseModules(t);
    // Loaded after the mocks, like the runner's own copy.
    const { surfaceInbox } = await import(
      pathToFileURL(
        path.resolve(
          REPO_ROOT,
          '.agents/scripts/lib/coordination/lifecycle.js',
        ),
      ).href
    );
    const { terminal, lines } = await closeWith('coordination-events', {
      prepare: async (provider, config) => {
        const earlier = await surfaceInbox({
          storyId: 1234,
          config,
          provider,
          env: {},
          now: () => NOW,
          write: () => {},
        });
        assert.equal(earlier.events.length, 1, 'an earlier read returned it');
      },
    });
    assert.equal(terminal.status, 'pending');
    assert.deepEqual(
      terminal.coordination.events.map((event) => event.summary),
      ['A sibling landed'],
    );
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^\[Coordination\] 1 pertinent event\(s\)/);
  });

  it('a degraded or disabled channel leaves the close otherwise unchanged and silent', async (t) => {
    mockCloseModules(t);
    const eventful = await closeWith('coordination-baseline');
    const degraded = await closeWith('coordination-degraded', {
      prepare: (provider) => {
        provider.getRepoCommentsSince = async () => {
          throw new Error('502 Bad Gateway');
        };
      },
    });
    const disabled = await closeWith('coordination-disabled', {
      env: { MANDREL_COORDINATION_DISABLED: '1' },
    });

    assert.match(
      degraded.terminal.coordination.degraded,
      /provider-error: 502 Bad Gateway/,
    );
    assert.deepEqual(disabled.terminal.coordination, {
      events: [],
      disabled: true,
    });
    for (const run of [degraded, disabled]) {
      assert.deepEqual(settled(run), settled(eventful));
      assert.deepEqual(run.terminal.coordination.events, []);
      assert.deepEqual(run.lines, []);
    }
  });
});
