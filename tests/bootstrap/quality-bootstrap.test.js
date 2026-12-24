import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ensureBaselineMergeDriver,
  hasBaselineMergeDriverConfig,
  removeBaselineMergeDriverConfig,
  withoutBaselineMergeAttribute,
} from '../../.agents/scripts/lib/bootstrap/baseline-merge-driver.js';
import {
  applyQualityBootstrap,
  DOWNSTREAM_PRE_COMMIT,
  PRE_COMMIT_MARKER,
} from '../../.agents/scripts/lib/bootstrap/quality-bootstrap.js';
import { gitSpawn } from '../../.agents/scripts/lib/git-utils.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';
// `mandrel sync` is the consumer-side install site for the driver's per-clone
// half, so its wiring belongs with the driver's own bootstrap tests rather
// than with the sync command's copy/prune contract.
import { runSync } from '../../lib/cli/sync.js';

let tmpRoot;

function writeJson(p, obj) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
}

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

beforeEach(() => {
  tmpRoot = makeTempDir('quality-bootstrap-');
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// The git half of the merge driver is stubbed so no run writes into whatever
// repo the suite happens to execute inside.
const noGit = () => ({ status: 1, stdout: '', stderr: '' });

function bootstrap(projectRoot, extra = {}) {
  return applyQualityBootstrap({
    projectRoot,
    spawnImpl: noGit,
    ...extra,
  });
}

function makeProject(overrides = {}) {
  const root = path.join(tmpRoot, 'project');
  fs.mkdirSync(root, { recursive: true });
  if (overrides.packageJson !== false) {
    writeJson(
      path.join(root, 'package.json'),
      overrides.packageJson ?? {
        name: 'tmp-project',
        version: '0.0.0',
        type: 'module',
        scripts: { test: 'echo ok' },
      },
    );
  }
  if (overrides.agentrc !== false) {
    writeJson(
      path.join(root, '.agentrc.json'),
      overrides.agentrc ?? {
        agentSettings: { baseBranch: 'main' },
      },
    );
  }
  return root;
}

describe('quality-bootstrap — fresh tmp project', () => {
  it('installs the hook, the preview script and the merge driver, and nothing else', () => {
    const projectRoot = makeProject();
    const agentrc = path.join(projectRoot, '.agentrc.json');
    const configBefore = fs.readFileSync(agentrc, 'utf8');

    const first = bootstrap(projectRoot);
    assert.equal(first.hook.action, 'created');
    assert.equal(first.scripts.action, 'updated');
    assert.equal(first.mergeDriver.attributes, 'created');

    assert.equal(
      fs.readFileSync(path.join(projectRoot, '.husky', 'pre-commit'), 'utf8'),
      DOWNSTREAM_PRE_COMMIT,
    );
    assert.ok(DOWNSTREAM_PRE_COMMIT.includes(PRE_COMMIT_MARKER));
    assert.deepEqual(readJson(path.join(projectRoot, 'package.json')).scripts, {
      test: 'echo ok',
      'quality:preview':
        'node .agents/scripts/quality-preview.js --changed-since HEAD',
    });
    assert.deepEqual(fs.readdirSync(projectRoot).sort(), [
      '.agentrc.json',
      '.gitattributes',
      '.husky',
      'package.json',
    ]);
    assert.equal(fs.readFileSync(agentrc, 'utf8'), configBefore);

    const second = bootstrap(projectRoot);
    assert.equal(second.hook.action, 'already-present');
    assert.equal(second.scripts.action, 'no-change');
    assert.equal(second.mergeDriver.action, 'already-present');
  });
});

describe('quality-bootstrap — preserves operator overrides', () => {
  it('does not clobber a custom .husky/pre-commit hook', () => {
    const projectRoot = makeProject();
    const hookPath = path.join(projectRoot, '.husky', 'pre-commit');
    fs.mkdirSync(path.dirname(hookPath), { recursive: true });
    const customBody = '#!/usr/bin/env sh\nnpm run my-custom-check\n';
    fs.writeFileSync(hookPath, customBody);

    const result = bootstrap(projectRoot).hook;
    assert.equal(result.action, 'custom-hook-skip');
    assert.match(result.notice, /Custom \.husky\/pre-commit detected/);
    assert.equal(fs.readFileSync(hookPath, 'utf8'), customBody);
    assert.ok(result.snippet.includes(PRE_COMMIT_MARKER));

    // The marker is the detection key once the operator merges it by hand.
    fs.writeFileSync(hookPath, `${customBody}${PRE_COMMIT_MARKER}\n`);
    assert.equal(bootstrap(projectRoot).hook.action, 'already-present');
  });

  it('preserves an existing npm script value', () => {
    const scripts = {
      'quality:preview': 'node my-custom-preview.js',
      test: 'echo ok',
    };
    const projectRoot = makeProject({
      packageJson: { name: 'tmp-project', version: '0.0.0', scripts },
    });

    const result = bootstrap(projectRoot).scripts;
    assert.equal(result.action, 'no-change');
    assert.deepEqual(result.scripts, { 'quality:preview': 'already-present' });
    assert.deepEqual(
      readJson(path.join(projectRoot, 'package.json')).scripts,
      scripts,
    );
  });
});

describe('quality-bootstrap — degraded environments', () => {
  it('reports missing-package-json when package.json is absent', () => {
    const projectRoot = makeProject({ packageJson: false });
    const result = bootstrap(projectRoot).scripts;
    assert.equal(result.action, 'missing-package-json');
  });
});

describe('quality-bootstrap — baselines merge driver (AC-6)', () => {
  // Asserted as a literal, not imported: this string is the contract a
  // consumer's `.gitattributes` must end up carrying, so the test should
  // fail if the installer changes it.
  const BASELINE_MERGE_ATTRIBUTE = 'baselines/*.json merge=mandrel-baseline';

  const PRE_EXISTING = [
    '* text=auto eol=lf',
    '*.png binary',
    'docs/** linguist-documentation',
  ].join('\n');

  it('creates a .gitattributes carrying only the attribute line', () => {
    const projectRoot = makeProject();
    const result = ensureBaselineMergeDriver({ projectRoot, spawnImpl: noGit });

    assert.equal(result.attributes, 'created');
    assert.equal(
      fs.readFileSync(path.join(projectRoot, '.gitattributes'), 'utf8'),
      `${BASELINE_MERGE_ATTRIBUTE}\n`,
    );
  });

  it('appends to an existing file, leaving every prior line untouched', () => {
    const projectRoot = makeProject();
    const target = path.join(projectRoot, '.gitattributes');
    fs.writeFileSync(target, `${PRE_EXISTING}\n`);

    const result = ensureBaselineMergeDriver({ projectRoot, spawnImpl: noGit });
    assert.equal(result.attributes, 'appended');

    const lines = fs.readFileSync(target, 'utf8').split('\n').filter(Boolean);
    assert.deepEqual(lines.slice(0, 3), PRE_EXISTING.split('\n'));
    assert.equal(
      lines.filter((l) => l === BASELINE_MERGE_ATTRIBUTE).length,
      1,
      'the attribute line appears exactly once',
    );
  });

  it('is idempotent — a second run reports already-present and changes no bytes', () => {
    const projectRoot = makeProject();
    const target = path.join(projectRoot, '.gitattributes');
    fs.writeFileSync(target, `${PRE_EXISTING}\n`);

    ensureBaselineMergeDriver({ projectRoot, spawnImpl: noGit });
    const afterFirst = fs.readFileSync(target);

    const second = ensureBaselineMergeDriver({ projectRoot, spawnImpl: noGit });
    assert.equal(second.action, 'already-present');
    assert.equal(second.attributes, 'already-present');
    assert.ok(fs.readFileSync(target).equals(afterFirst));
  });

  it('does not glue its line onto a file with no trailing newline', () => {
    const projectRoot = makeProject();
    const target = path.join(projectRoot, '.gitattributes');
    fs.writeFileSync(target, '*.png binary');
    ensureBaselineMergeDriver({ projectRoot, spawnImpl: noGit });
    const lines = fs.readFileSync(target, 'utf8').split('\n').filter(Boolean);
    assert.deepEqual(lines, ['*.png binary', BASELINE_MERGE_ATTRIBUTE]);
  });

  it('ignores a commented-out registration', () => {
    const projectRoot = makeProject();
    const target = path.join(projectRoot, '.gitattributes');
    fs.writeFileSync(target, `# ${BASELINE_MERGE_ATTRIBUTE}\n`);
    const result = ensureBaselineMergeDriver({ projectRoot, spawnImpl: noGit });
    assert.equal(result.attributes, 'appended');
  });

  it('registers the per-clone driver config inside a git repo', () => {
    const projectRoot = makeProject();
    const calls = [];
    const spawnImpl = (_cmd, args) => {
      calls.push(args.join(' '));
      if (args[0] === 'rev-parse') return { status: 0, stdout: '.git' };
      if (args.includes('--get')) return { status: 1, stdout: '' };
      return { status: 0, stdout: '' };
    };
    const result = ensureBaselineMergeDriver({ projectRoot, spawnImpl });
    assert.equal(result.config, 'set');
    assert.ok(
      calls.some((c) => c.includes('merge.mandrel-baseline.driver')),
      'sets the driver command for this clone',
    );
  });

  it('reports not-a-repo rather than failing outside a git repository', () => {
    const projectRoot = makeProject();
    const result = ensureBaselineMergeDriver({ projectRoot, spawnImpl: noGit });
    assert.equal(result.config, 'not-a-repo');
  });
});

describe('baselines merge driver — installed wherever base-sync runs (Story #5277, AC-1)', () => {
  const BASELINE_MERGE_ATTRIBUTE = 'baselines/*.json merge=mandrel-baseline';

  /** Record every `git config` write a run performs. */
  function repoSpawn({ existing = null } = {}) {
    const writes = [];
    const spawnImpl = (_cmd, args) => {
      if (args[0] === 'rev-parse') return { status: 0, stdout: '.git' };
      if (args.includes('--get')) {
        return existing === null
          ? { status: 1, stdout: '' }
          : { status: 0, stdout: `${existing}\n` };
      }
      writes.push(args);
      return { status: 0, stdout: '' };
    };
    spawnImpl.writes = writes;
    return spawnImpl;
  }

  function driverValue(spawnImpl) {
    return spawnImpl.writes.find(
      (args) => args[2] === 'merge.mandrel-baseline.driver',
    )?.[3];
  }

  it('installs a command whose first token is an absolute path to node', () => {
    // Git runs a merge driver through a shell whose PATH is whatever launched
    // git — a GUI client, a Finder-launched editor, launchd. A bare `node`
    // there is not found, the driver never starts, and git silently falls back
    // to the text merge the driver exists to replace.
    const projectRoot = makeProject();
    const spawnImpl = repoSpawn();
    ensureBaselineMergeDriver({ projectRoot, spawnImpl });

    const command = driverValue(spawnImpl);
    const [firstToken] = command.match(/"[^"]*"|\S+/g);
    const nodePath = firstToken.replace(/^"|"$/g, '');
    assert.ok(path.isAbsolute(nodePath), `${nodePath} is not an absolute path`);
    assert.equal(nodePath, process.execPath);
    // Quoted, so an installation under a path with a space still starts.
    assert.equal(firstToken, `"${process.execPath}"`);
    assert.match(command, /\.agents\/scripts\/merge-baseline\.js %O %A %B %P$/);
  });

  it('rewrites a stale relative-node command left by an earlier install', () => {
    const projectRoot = makeProject();
    const spawnImpl = repoSpawn({
      existing: 'node .agents/scripts/merge-baseline.js %O %A %B %P',
    });
    const result = ensureBaselineMergeDriver({ projectRoot, spawnImpl });
    assert.equal(result.config, 'set');
    assert.match(driverValue(spawnImpl), /^"/);
  });

  describe('configOnly — the half a consumer sync may install', () => {
    it('writes the config key when .gitattributes already declares the attribute', () => {
      const projectRoot = makeProject();
      fs.writeFileSync(
        path.join(projectRoot, '.gitattributes'),
        `${BASELINE_MERGE_ATTRIBUTE}\n`,
      );
      const spawnImpl = repoSpawn();
      const result = ensureBaselineMergeDriver({
        projectRoot,
        configOnly: true,
        spawnImpl,
      });
      assert.equal(result.action, 'updated');
      assert.equal(result.config, 'set');
      assert.ok(driverValue(spawnImpl));
    });

    it('creates no .gitattributes in a project that never opted in', () => {
      // `mandrel sync` materializes `.agents/`; it is not an opt-in to the
      // quality surface, so it must not start routing a consumer's files
      // through a merge driver they never asked for.
      const projectRoot = makeProject();
      const spawnImpl = repoSpawn();
      const result = ensureBaselineMergeDriver({
        projectRoot,
        configOnly: true,
        spawnImpl,
      });
      assert.equal(result.action, 'skipped');
      assert.equal(result.config, 'skipped');
      assert.equal(
        fs.existsSync(path.join(projectRoot, '.gitattributes')),
        false,
      );
      assert.deepEqual(spawnImpl.writes, []);
    });
  });

  it('this repo installs it from `prepare`, so `npm install` completes it', () => {
    // The half that cannot ship with the repository is installed by the one
    // command every contributor runs. Asserting the wiring rather than the
    // effect: running `npm install` inside a test would rewrite the config of
    // whatever repository the suite happens to execute in.
    // `new URL(...).pathname` is a URL path, not a filesystem path: on Windows
    // it reads `/D:/a/mandrel/...`, and resolving that yields `D:\D:\a\...`.
    // `fileURLToPath` is the only spelling that round-trips on both platforms.
    const repoRoot = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../..',
    );
    const pkg = readJson(path.join(repoRoot, 'package.json'));
    assert.match(pkg.scripts.prepare, /baselines:merge-driver/);
    assert.equal(
      pkg.scripts['baselines:merge-driver'],
      'node .agents/scripts/merge-baseline.js --install',
    );
  });

  it('mandrel sync installs the same key in a consumer checkout', () => {
    // The config half is per-clone and therefore absent in every fresh clone,
    // while the attribute half is tracked and always present — so the half
    // that cannot travel is installed by the one command every consumer runs.
    // Driven through `runSync` itself rather than its seam's default, so the
    // wiring is what is proven.
    const consumerRoot = path.join(tmpRoot, 'consumer');
    const packageRoot = path.join(tmpRoot, 'pkg');
    fs.mkdirSync(path.join(packageRoot, '.agents'), { recursive: true });
    fs.writeFileSync(path.join(packageRoot, '.agents', 'x.md'), 'x\n');
    writeJson(path.join(packageRoot, 'package.json'), { version: '9.9.9' });
    fs.mkdirSync(consumerRoot, { recursive: true });
    fs.writeFileSync(
      path.join(consumerRoot, '.gitattributes'),
      `${BASELINE_MERGE_ATTRIBUTE}\n`,
    );

    const seen = [];
    runSync({
      argv: [],
      resolvePackageRoot: () => packageRoot,
      cwd: () => consumerRoot,
      write: () => {},
      writeErr: () => {},
      exit: () => {},
      ensureMergeDriver: (ctx) => {
        seen.push(ctx);
        return ensureBaselineMergeDriver({ ...ctx, spawnImpl: repoSpawn() });
      },
    });

    assert.equal(seen.length, 1);
    assert.equal(seen[0].projectRoot, consumerRoot);
    assert.equal(seen[0].configOnly, true, 'sync never writes .gitattributes');
  });
});

describe('baselines merge driver — taken out again', () => {
  const KEY = 'merge.mandrel-baseline.driver';

  function makeRepo(name) {
    const root = path.join(tmpRoot, name);
    fs.mkdirSync(root, { recursive: true });
    assert.equal(gitSpawn(root, 'init', '-q').status, 0);
    return root;
  }

  const setKey = (root, key = KEY) =>
    assert.equal(gitSpawn(root, 'config', '--local', key, 'x').status, 0);

  it('removes only its own config section', () => {
    const root = makeRepo('repo');
    assert.equal(hasBaselineMergeDriverConfig(root), false);
    setKey(root);
    setKey(root, 'merge.mandrel-baseline.name');
    setKey(root, 'merge.other.driver');
    assert.equal(hasBaselineMergeDriverConfig(root), true);
    removeBaselineMergeDriverConfig(root);
    assert.equal(hasBaselineMergeDriverConfig(root), false);
    const left = gitSpawn(root, 'config', '--local', '--get-regexp', '^merge');
    assert.equal(left.stdout, 'merge.other.driver x');
    assert.throws(() => removeBaselineMergeDriverConfig(root), /section/);
  });

  it('leaves a registration the enclosing repository made for itself', () => {
    const outer = makeRepo('outer');
    const nested = path.join(outer, 'packages', 'app');
    fs.mkdirSync(nested, { recursive: true });
    setKey(outer);
    assert.equal(hasBaselineMergeDriverConfig(nested), true);
    fs.writeFileSync(
      path.join(outer, '.gitattributes'),
      'baselines/*.json merge=mandrel-baseline\n',
    );
    assert.equal(hasBaselineMergeDriverConfig(nested), false);
    assert.equal(hasBaselineMergeDriverConfig(outer), true);
  });

  it('finds nothing outside a repository', () => {
    assert.equal(hasBaselineMergeDriverConfig(tmpRoot), false);
  });

  it('cuts the attribute, and the line only when nothing else is on it', () => {
    const before = [
      '# merge=mandrel-baseline is explained here',
      '*.png binary',
      'baselines/*.json merge=mandrel-baseline',
      '"with space/*.json" merge=mandrel-baseline',
      'baselines/*.json text merge=mandrel-baseline eol=lf',
      'other.json merge=mandrel-baseline-two',
      '',
    ].join('\n');
    assert.equal(
      withoutBaselineMergeAttribute(before),
      [
        '# merge=mandrel-baseline is explained here',
        '*.png binary',
        'baselines/*.json text eol=lf',
        'other.json merge=mandrel-baseline-two',
        '',
      ].join('\n'),
    );
  });
});
