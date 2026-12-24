/**
 * Project-local `gh` config dir, operator identity preflight,
 * and transport-vs-auth classification. Every token here is a synthetic
 * sentinel; exec and transport are mocked, so no real `gh` ever runs.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { Volume } from 'memfs';
import { applyGhConfigDir } from '../../.agents/scripts/lib/config/gh-config-dir.js';
import { storeRoot } from '../../.agents/scripts/lib/config/git-roots.js';
import {
  PROJECT_ROOT,
  resolveConfig,
} from '../../.agents/scripts/lib/config-resolver.js';
import { getAgentrcValidator } from '../../.agents/scripts/lib/config-schema.js';
import { validate as validateGenerated } from '../../.agents/scripts/lib/generated/agentrc-validator.js';
import { ensureGhEnv } from '../../.agents/scripts/lib/gh-env.js';
import {
  classify,
  createGh,
  describeGraphqlPreflight,
  exec,
  GhAuthError,
  probeGraphqlAvailability,
  runGh,
} from '../../.agents/scripts/lib/gh-exec.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';
import { failureDetail } from '../../.agents/scripts/providers/github/gh-token-diagnostics.js';
import { addItemToProject } from '../../.agents/scripts/providers/github/projects-v2-graphql.js';
import { GitHubProvider } from '../../.agents/scripts/providers/github.js';

/** Synthetic sentinel — asserted absent from every diagnostic. */
const SENTINEL = 'ghp_SYNTHETICsentinelTOKEN000000000000';
const ENV_KEYS = ['GITHUB_TOKEN', 'GH_TOKEN', 'GH_CONFIG_DIR'];
const FIXTURE_ROOT = path.resolve(
  PROJECT_ROOT,
  '.worktrees/story-5693-identity-fixture',
);
const STORE = path.join(FIXTURE_ROOT, 'gh-store');

function assertNoToken(text) {
  assert.ok(!String(text).includes(SENTINEL), 'token sentinel leaked');
  assert.ok(!/ghp_[A-Za-z0-9]{8,}/.test(String(text)), 'token shape leaked');
}

let savedEnv;
let storeSeq = 0;
beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  // The /user memo is keyed by GH_CONFIG_DIR: a fresh dir per test is a fresh probe.
  process.env.GH_CONFIG_DIR = path.join(FIXTURE_ROOT, `store-${++storeSeq}`);
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

const BASE_CONFIG = {
  project: {
    paths: { agentRoot: '.agents', docsRoot: 'docs', tempRoot: 'temp' },
  },
  github: { owner: 'o', repo: 'r', operatorHandle: '@Expected-Op' },
};

describe('AC-1 github.cliConfigDir → GH_CONFIG_DIR', () => {
  beforeEach(() => {
    delete process.env.GH_CONFIG_DIR;
  });

  it('the precompiled generated validator accepts a populated github.cliConfigDir', () => {
    const cfg = {
      ...BASE_CONFIG,
      github: { ...BASE_CONFIG.github, cliConfigDir: '/tmp' },
    };
    assert.equal(
      validateGenerated(cfg),
      true,
      JSON.stringify(validateGenerated.errors),
    );
  });

  it('the runtime validator accepts a populated github.cliConfigDir', () => {
    const validate = getAgentrcValidator();
    const cfg = {
      ...BASE_CONFIG,
      github: { ...BASE_CONFIG.github, cliConfigDir: '~/.config/gh-work' },
    };
    assert.equal(validate(cfg), true, JSON.stringify(validate.errors));
  });

  it('resolves relative paths against the root and expands a leading ~', () => {
    const home = path.join(FIXTURE_ROOT, 'home');
    const vol = new Volume();
    vol.mkdirSync(path.join(home, 'gh-work'), { recursive: true });
    vol.mkdirSync(STORE, { recursive: true });
    const deps = { fsImpl: vol, homedir: () => home, warn: () => {} };
    assert.equal(
      applyGhConfigDir({ cliConfigDir: '~/gh-work' }, FIXTURE_ROOT, deps),
      path.join(home, 'gh-work'),
    );
    assert.equal(
      applyGhConfigDir({ cliConfigDir: 'gh-store' }, FIXTURE_ROOT, deps),
      STORE,
    );
  });

  it('resolveConfig never sets GH_CONFIG_DIR (#5740)', () => {
    const vol = new Volume();
    vol.mkdirSync(STORE, { recursive: true });
    vol.writeFileSync(
      path.join(FIXTURE_ROOT, '.agentrc.json'),
      JSON.stringify(BASE_CONFIG),
    );
    vol.writeFileSync(
      path.join(FIXTURE_ROOT, '.agentrc.local.json'),
      JSON.stringify({ github: { cliConfigDir: 'gh-store' } }),
    );
    resolveConfig({ cwd: FIXTURE_ROOT, ctx: { fs: vol } });
    assert.equal(process.env.GH_CONFIG_DIR, undefined);
  });

  it('a relative cliConfigDir resolves against the main checkout even when the anchor root is a worktree', () => {
    const worktree = path.join(FIXTURE_ROOT, '.worktrees', 'story-1');
    const vol = new Volume();
    vol.mkdirSync(STORE, { recursive: true });
    vol.mkdirSync(worktree, { recursive: true });
    vol.writeFileSync(
      path.join(worktree, '.agentrc.json'),
      JSON.stringify(BASE_CONFIG),
    );
    // The gitignored overlay lives only in the main checkout.
    vol.writeFileSync(
      path.join(FIXTURE_ROOT, '.agentrc.local.json'),
      JSON.stringify({ github: { cliConfigDir: 'gh-store' } }),
    );
    // `--git-common-dir` from the worktree names the main checkout's `.git`.
    const exec = (_file, args) =>
      args[1] === '--show-toplevel'
        ? `${worktree}\n`
        : `${path.join(FIXTURE_ROOT, '.git')}\n`;
    const env = {};
    assert.equal(ensureGhEnv({ cwd: worktree, env, fsImpl: vol, exec }), STORE);
    assert.equal(env.GH_CONFIG_DIR, STORE);
  });
  it('a configured directory that does not exist is a config error', () => {
    const vol = new Volume();
    vol.mkdirSync(FIXTURE_ROOT, { recursive: true });
    assert.throws(
      () =>
        applyGhConfigDir({ cliConfigDir: 'missing-store' }, FIXTURE_ROOT, {
          fsImpl: vol,
        }),
      /github\.cliConfigDir points at .*missing-store.*not an existing directory/,
    );
    assert.equal(process.env.GH_CONFIG_DIR, undefined);
  });

  it('wins over a differing inherited GH_CONFIG_DIR with one path-only warning', () => {
    const vol = new Volume();
    vol.mkdirSync(STORE, { recursive: true });
    process.env.GH_CONFIG_DIR = path.join(FIXTURE_ROOT, 'other');
    const warnings = [];
    const warn = (m) => warnings.push(m);
    applyGhConfigDir({ cliConfigDir: STORE }, FIXTURE_ROOT, {
      fsImpl: vol,
      warn,
    });
    applyGhConfigDir({ cliConfigDir: STORE }, FIXTURE_ROOT, {
      fsImpl: vol,
      warn,
    });
    assert.equal(process.env.GH_CONFIG_DIR, STORE);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /overrides the inherited GH_CONFIG_DIR/);
  });

  it('an absent key leaves the env untouched', () => {
    assert.equal(applyGhConfigDir({}, FIXTURE_ROOT), null);
    assert.equal(process.env.GH_CONFIG_DIR, undefined);
  });
});

describe('#5740 the gh boundary owns GH_CONFIG_DIR', () => {
  let project;
  let savedAnchor;
  beforeEach(() => {
    project = makeTempDir('mandrel-gh-env-');
    fs.mkdirSync(path.join(project, 'gh-store'));
    fs.writeFileSync(
      path.join(project, '.agentrc.local.json'),
      JSON.stringify({ github: { cliConfigDir: 'gh-store' } }),
    );
    savedAnchor = process.env.AP_AGENTRC_CWD;
    process.env.AP_AGENTRC_CWD = project;
    delete process.env.GH_CONFIG_DIR;
  });
  afterEach(() => {
    if (savedAnchor === undefined) delete process.env.AP_AGENTRC_CWD;
    else process.env.AP_AGENTRC_CWD = savedAnchor;
    fs.rmSync(project, { recursive: true, force: true });
  });

  it('the first gh spawn through exec() sets GH_CONFIG_DIR', async () => {
    const store = path.join(project, 'gh-store');
    let spawnedEnv = null;
    const spawnImpl = (_cmd, _args, opts) => {
      spawnedEnv = opts.env;
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = { end() {} };
      setImmediate(() => child.emit('close', 0, null));
      return child;
    };
    assert.equal(process.env.GH_CONFIG_DIR, undefined);
    await exec({ args: ['issue', 'list'], spawnImpl });
    assert.equal(spawnedEnv.GH_CONFIG_DIR, store);
    assert.equal(process.env.GH_CONFIG_DIR, store);
  });

  it('runGh layers the ensured store over a caller-built env', () => {
    const store = path.join(project, 'gh-store');
    let seen = null;
    runGh(
      ['--version'],
      { env: { GH_CONFIG_DIR: '/stale' } },
      (file, args, opts) => {
        seen = { file, args, env: opts.env };
        return { status: 0 };
      },
    );
    assert.deepEqual(seen.args, ['--version']);
    assert.equal(seen.file, 'gh');
    assert.equal(seen.env.GH_CONFIG_DIR, store);
  });

  it('a configured store that does not exist rejects exec() as a config error', async () => {
    fs.rmSync(path.join(project, 'gh-store'), { recursive: true });
    await assert.rejects(
      exec({
        args: ['issue', 'list'],
        spawnImpl: () => assert.fail('spawned'),
      }),
      /github\.cliConfigDir points at .*not an existing directory/,
    );
  });
});

/** Mocked gh facade: `/user` answers `login`; every call is recorded. */
function fakeGh({ login = 'expected-op', userError = null } = {}) {
  const calls = [];
  const raw = createGh(async (opts) => {
    calls.push(opts.args.join(' '));
    if (opts.args.includes('user')) {
      if (userError) throw userError;
      return { stdout: `${login}\n`, stderr: '', code: 0 };
    }
    return { stdout: '{}', stderr: '', code: 0 };
  });
  return { raw, calls };
}

function provider(gh, operatorHandle = '@Expected-Op') {
  return new GitHubProvider(
    { owner: 'o', repo: 'r', operatorHandle },
    { gh, verifyIdentity: true },
  );
}

async function mutate(p) {
  return p._gh.issue.comment(1, 'hello');
}

describe('AC-2 identity preflight before the first mutation', () => {
  it('refuses on mismatch, naming expected, actual and the config dir; no mutation is sent', async () => {
    process.env.GH_CONFIG_DIR = STORE;
    const { raw, calls } = fakeGh({ login: 'someone-else' });
    const p = provider(raw);
    await assert.rejects(mutate(p), (err) => {
      assert.equal(err.name, 'GitHubIdentityError');
      assert.equal(err.code, 'identity-mismatch');
      assert.match(err.message, /@expected-op/);
      assert.match(err.message, /@someone-else/);
      assert.ok(err.message.includes(STORE));
      assertNoToken(err.message);
      return true;
    });
    assert.deepEqual(calls, ['api -X GET user --jq .login']);
  });

  it('matches case-insensitively with a leading @ stripped, probing /user once per process', async () => {
    const { raw, calls } = fakeGh({ login: 'EXPECTED-OP' });
    const p = provider(raw);
    await mutate(p);
    await p._gh.api({
      method: 'PATCH',
      endpoint: 'repos/o/r/issues/1',
      body: {},
    });
    await provider(raw)._gh.label.create('x');
    assert.equal(calls.filter((c) => c.endsWith('user --jq .login')).length, 1);
    assert.equal(calls.length, 4);
  });

  it('reads (GET, GraphQL queries) never trigger the probe', async () => {
    const { raw, calls } = fakeGh({ login: 'someone-else' });
    const p = provider(raw);
    await p._gh.api({ endpoint: 'repos/o/r/issues' });
    await p._gh.api({
      method: 'POST',
      endpoint: 'graphql',
      body: { query: 'query{viewer{login}}' },
    });
    await p._gh.issue.view(1, ['title']);
    assert.ok(!calls.some((c) => c.includes('user --jq')));
  });

  it('a Projects change is refused before it is sent', async () => {
    const board = {
      createProjectV2: { projectV2: { id: 'P', number: 9 } },
      addProjectV2ItemById: { item: { id: 'I' } },
      user: { id: 'U', projectV2: { id: 'P' } },
    };
    const changes = {
      createProjectV2: (p) => p.resolveOrCreateProject(),
      addProjectV2ItemById: (p) => {
        p.projectNumber = 9;
        return addItemToProject(p._ctx, 'N');
      },
    };
    for (const [mutation, change] of Object.entries(changes)) {
      for (const login of ['someone-else', 'expected-op']) {
        process.env.GH_CONFIG_DIR = path.join(
          FIXTURE_ROOT,
          `${mutation}-${login}`,
        );
        const sent = [];
        const raw = createGh(async ({ args, input }) => {
          if (args.includes('user')) return { stdout: `${login}\n` };
          sent.push(JSON.parse(input).query);
          return { stdout: JSON.stringify({ data: board }) };
        });
        const outcome = change(provider(raw));
        if (login === 'expected-op') await outcome;
        else await assert.rejects(outcome, { code: 'identity-mismatch' });
        const mutations = sent.filter((query) => query.includes(mutation));
        assert.equal(mutations.length, login === 'expected-op' ? 1 : 0);
      }
    }
  });

  it('a GraphQL mutation is gated', async () => {
    const { raw, calls } = fakeGh({ login: 'someone-else' });
    await assert.rejects(
      provider(raw)._gh.api({
        method: 'POST',
        endpoint: 'graphql',
        body: { query: 'mutation{x}' },
      }),
      { name: 'GitHubIdentityError' },
    );
    assert.equal(calls.length, 1);
  });

  it('writes are gated; a DELETE and a padded GraphQL mutation both probe first', async () => {
    const { raw, calls } = fakeGh({ login: 'someone-else' });
    const p = provider(raw);
    await assert.rejects(
      p._gh.api({ method: 'delete', endpoint: 'repos/o/r/labels/x' }),
      { code: 'identity-mismatch' },
    );
    await assert.rejects(
      p._gh.api({
        method: 'POST',
        endpoint: 'graphql',
        body: { query: ' mutation{a}' },
      }),
      { code: 'identity-mismatch' },
    );
    assert.deepEqual(calls, ['api -X GET user --jq .login']);
  });
});

describe('AC-3 exemptions', () => {
  for (const key of ['GITHUB_TOKEN', 'GH_TOKEN']) {
    it(`an env-supplied ${key} skips the identity check`, async () => {
      process.env[key] = SENTINEL;
      const { raw, calls } = fakeGh({ login: 'someone-else' });
      await mutate(provider(raw));
      assert.deepEqual(calls, ['issue comment 1 --body-file -']);
    });
  }

  for (const handle of [null, '@[USERNAME]', '@']) {
    it(`operatorHandle ${JSON.stringify(handle)} skips the identity check`, async () => {
      const { raw, calls } = fakeGh({ login: 'someone-else' });
      await mutate(provider(raw, handle));
      assert.deepEqual(calls, ['issue comment 1 --body-file -']);
    });
  }
});

describe('AC-4 transport is never read as expired auth', () => {
  it('a transport failure on the /user probe is reported as transport, not mismatch', async () => {
    const userError = classify({
      args: ['api'],
      code: 1,
      stderr: 'dial tcp: lookup api.github.com: no such host',
    });
    assert.equal(userError.name, 'GhTransportError');
    const { raw, calls } = fakeGh({ userError });
    await assert.rejects(mutate(provider(raw)), (err) => {
      assert.equal(err.code, 'identity-transport');
      assert.doesNotMatch(err.message, /gh auth login/);
      return true;
    });
    assert.equal(calls.length, 1);
  });

  it('a 401 on the /user probe carries the re-authentication remedy', async () => {
    const userError = classify({
      args: ['api'],
      code: 1,
      stderr: 'HTTP 401: Bad credentials',
    });
    assert.ok(userError instanceof GhAuthError);
    const { raw } = fakeGh({ userError });
    await assert.rejects(mutate(provider(raw)), (err) => {
      assert.equal(err.code, 'identity-auth');
      assert.match(err.message, /gh auth login/);
      return true;
    });
  });

  it('a sandbox-denied gh spawn classifies as transport', () => {
    const err = classify({
      args: ['api'],
      spawnError: Object.assign(new Error('x'), { code: 'EPERM' }),
    });
    assert.equal(err.name, 'GhTransportError');
    assert.doesNotMatch(err.message, /gh auth login/);
  });

  it('the GraphQL preflight never gives a transport failure the auth-failed copy', async () => {
    const failing = {
      api: async () => {
        throw classify({
          args: ['api'],
          code: 1,
          stderr: 'error connecting to api.github.com',
        });
      },
    };
    const probe = await probeGraphqlAvailability({ ghFacade: failing });
    assert.notEqual(probe.verdict, 'auth-failed');
    assert.equal(probe.reason, 'transport-inconclusive');
    assert.doesNotMatch(describeGraphqlPreflight(probe), /gh auth login/);
  });
});

describe('AC-6 no token in any diagnostic', () => {
  it('redacts a token-shaped string gh echoes into stderr', () => {
    const detail = failureDetail(
      Object.assign(new Error('Command failed'), {
        stderr: `first line\nunexpected value ${SENTINEL}\n`,
      }),
    );
    assert.equal(detail, 'unexpected value [redacted]');
    assertNoToken(failureDetail(new Error(`no stderr ${SENTINEL}`)));
  });

  it('a failure that says nothing is still described', () => {
    for (const failure of [undefined, null, {}, { stderr: ' \n' }]) {
      assert.equal(failureDetail(failure), 'unknown error');
    }
  });

  it('a failed identity check never carries a token gh echoed', async () => {
    const userError = Object.assign(new Error(`boom ${SENTINEL}`), {
      stderr: `HTTP 500 ${SENTINEL}`,
    });
    const { raw } = fakeGh({ userError });
    await assert.rejects(mutate(provider(raw)), (err) => {
      assertNoToken(err.message);
      return true;
    });
  });
});

describe('runGh reports a gh-env config error instead of throwing (#5740)', () => {
  it('returns a failed spawnSync-shaped result and never spawns', () => {
    const project = makeTempDir('mandrel-rungh-bad-');
    fs.writeFileSync(
      path.join(project, '.agentrc.local.json'),
      JSON.stringify({ github: { cliConfigDir: 'missing-store' } }),
    );
    const saved = process.env.AP_AGENTRC_CWD;
    process.env.AP_AGENTRC_CWD = project;
    try {
      const result = runGh(['--version'], {}, () => assert.fail('spawned'));
      assert.equal(result.status, null);
      assert.match(result.error.message, /not an existing directory/);
      assert.match(result.stderr, /missing-store/);
    } finally {
      if (saved === undefined) delete process.env.AP_AGENTRC_CWD;
      else process.env.AP_AGENTRC_CWD = saved;
      fs.rmSync(project, { recursive: true, force: true });
    }
  });
});

describe('storeRoot compares the work tree root canonically (#5740)', () => {
  // git prints C:/Users/runneradmin/...; the root may be C:\\USERS\\... .
  const exec = (_file, args) =>
    args[1] === '--show-toplevel' ? 'C:/Repo/.worktrees/s1\n' : '/main/.git\n';

  it("on win32 a backslashed, differently-cased root matches git's toplevel", () => {
    assert.equal(storeRoot('c:\\REPO\\.worktrees\\s1', exec, 'win32'), '/main');
  });

  it('on posix the same spellings are different directories', () => {
    const root = 'c:\\REPO\\.worktrees\\s1';
    assert.equal(storeRoot(root, exec, 'linux'), root);
  });
});

describe('the gh store root follows the project, not the enclosing repo (#5740)', () => {
  const made = [];
  afterEach(() => {
    for (const dir of made.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  const git = (cwd, ...args) =>
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
      { cwd, stdio: 'pipe' },
    );

  it('a project nested in a larger repo resolves a relative store against itself', () => {
    const mono = makeTempDir('mandrel-mono-');
    made.push(mono);
    git(mono, 'init', '-q');
    const app = path.join(mono, 'app');
    fs.mkdirSync(path.join(app, 'gh-store'), { recursive: true });
    fs.writeFileSync(
      path.join(app, '.agentrc.local.json'),
      JSON.stringify({ github: { cliConfigDir: 'gh-store' } }),
    );
    const env = {};
    assert.equal(ensureGhEnv({ cwd: app, env }), path.join(app, 'gh-store'));
  });

  it('a project that is a git submodule resolves a relative store against itself', () => {
    const lib = makeTempDir('mandrel-sub-src-');
    const sup = makeTempDir('mandrel-sub-super-');
    made.push(lib, sup);
    git(lib, 'init', '-q');
    git(lib, 'commit', '-q', '--allow-empty', '-m', 'init');
    git(sup, 'init', '-q');
    git(
      sup,
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      '-q',
      lib,
      'app',
    );
    const app = path.join(sup, 'app');
    fs.mkdirSync(path.join(app, 'gh-store'));
    fs.writeFileSync(
      path.join(app, '.agentrc.local.json'),
      JSON.stringify({ github: { cliConfigDir: 'gh-store' } }),
    );
    const dir = ensureGhEnv({ cwd: app, env: {} });
    assert.equal(
      fs.realpathSync.native(dir),
      fs.realpathSync.native(path.join(app, 'gh-store')),
    );
  });

  it('a linked worktree reached through a non-canonical path still finds the main checkout overlay and store', () => {
    // makeTempDir is not realpath-ed: on macOS it sits under /var, git under /private/var.
    const main = makeTempDir('mandrel-wt-main-');
    made.push(main);
    git(main, 'init', '-q');
    fs.writeFileSync(
      path.join(main, '.gitignore'),
      '.agentrc.local.json\ngh-store\n',
    );
    git(main, 'add', '.');
    git(main, 'commit', '-q', '-m', 'init');
    fs.mkdirSync(path.join(main, 'gh-store'));
    fs.writeFileSync(
      path.join(main, '.agentrc.local.json'),
      JSON.stringify({ github: { cliConfigDir: 'gh-store' } }),
    );
    const worktree = path.join(main, '.worktrees', 'story-1');
    git(main, 'worktree', 'add', '-q', worktree);
    const env = {};
    const dir = ensureGhEnv({ cwd: worktree, env });
    assert.equal(
      fs.realpathSync.native(dir),
      fs.realpathSync.native(path.join(main, 'gh-store')),
    );
  });
});
