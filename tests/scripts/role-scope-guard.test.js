/**
 * role-scope-guard.js: the reviewer roles' PreToolUse hook.
 * Exit 0 allows, exit 2 denies with a stderr reason naming role, tool, rule.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';
import { makeGitRepo, runGit } from '../fixtures/git-fixture.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GUARD = path.resolve(
  __dirname,
  '..',
  '..',
  '.agents',
  'scripts',
  'role-scope-guard.js',
);

let project;
let externalRoot;
let externalTree;
let adoptedTree;

before(() => {
  project = fs.realpathSync.native(
    makeGitRepo({ prefix: 'role-scope-guard-' }),
  );
  fs.writeFileSync(
    path.join(project, '.agentrc.json'),
    JSON.stringify({ project: { paths: { tempRoot: 'scratch-root' } } }),
  );
  externalRoot = fs.realpathSync.native(makeTempDir('role-scope-ext-'));
  externalTree = path.join(externalRoot, 'proj', 'story-9');
  adoptedTree = path.join(project, '.claude', 'worktrees', 'host');
  runGit(project, 'worktree', 'add', '-q', '-b', 'story-9', externalTree);
  runGit(project, 'worktree', 'add', '-q', '--detach', adoptedTree);
  // A Story branch, so the worker policy's commit cases are not off-branch.
  runGit(project, 'checkout', '-q', '-b', 'story-1');
});

after(() => {
  fs.rmSync(project, { recursive: true, force: true });
  fs.rmSync(externalRoot, { recursive: true, force: true });
});

function guard(stdin, role = 'auditor') {
  return spawnSync(process.execPath, [GUARD, '--role', role], {
    input: typeof stdin === 'string' ? stdin : JSON.stringify(stdin),
    encoding: 'utf8',
    env: { ...process.env, CLAUDE_PROJECT_DIR: project },
  });
}

const write = (file_path, tool_name = 'Write') => ({
  tool_name,
  cwd: project,
  tool_input: { file_path, content: 'x' },
});
const bash = (command) => ({
  tool_name: 'Bash',
  cwd: project,
  tool_input: { command },
});

function assertDenied(result, pattern, role = 'auditor') {
  assert.equal(result.status, 2, result.stderr);
  assert.match(
    result.stderr,
    new RegExp(`^role-scope-guard: ${role} [\\w-]+ denied — `),
  );
  assert.match(result.stderr, pattern);
}

describe('write tools are scoped to the configured tempRoot', {
  concurrency: true,
}, () => {
  it('allows targets under the project or a registered worktree tempRoot', () => {
    for (const target of [
      path.join(project, 'scratch-root', 'audits', 'r.md'),
      'scratch-root/scratch/story-1/verdict.json',
      path.join(externalTree, 'scratch-root', 'v.json'),
      path.join(adoptedTree, 'scratch-root', 'v.json'),
    ]) {
      for (const tool of ['Write', 'Edit', 'MultiEdit']) {
        const result = guard(write(target, tool));
        assert.equal(result.status, 0, `${tool} ${target}: ${result.stderr}`);
      }
    }
    const nb = guard({
      tool_name: 'NotebookEdit',
      cwd: project,
      tool_input: { notebook_path: 'scratch-root/n.ipynb' },
    });
    assert.equal(nb.status, 0, nb.stderr);
  });

  it('denies targets outside it, traversal and foreign absolutes included', () => {
    for (const target of [
      path.join(project, 'src', 'index.js'),
      'scratch-root/../src/index.js',
      'scratch-root\\..\\src\\index.js',
      path.join(externalTree, 'src', 'a.js'),
      path.join(adoptedTree, 'src', 'a.js'),
      path.join(project, '.worktrees', 'story-9', 'scratch-root', 'v.json'),
      path.join(project, '.worktrees', 'scratch-root', 'a.js'),
      '/etc/passwd',
      'C:\\Windows\\evil.txt',
      'temp/x.json',
    ]) {
      assertDenied(guard(write(target)), /outside scratch-root\//);
    }
    assertDenied(guard(write(undefined, 'Edit')), /target path missing/);
  });

  it('names the role, tool and rule', () => {
    const result = guard(write('/etc/hosts', 'Edit'), 'acceptance-critic');
    assert.equal(result.status, 2);
    assert.match(
      result.stderr,
      /^role-scope-guard: acceptance-critic Edit denied — write target \/etc\/hosts is outside scratch-root\/\n$/,
    );
  });
});

describe('Bash mutation classes are denied', { concurrency: true }, () => {
  const denied = {
    'git add -A': 'git add',
    'git commit -m x': 'git commit',
    'git -C /repo push origin HEAD': 'git push',
    'git -c a=b --no-pager reset --hard': 'git reset',
    'git worktree remove .worktrees/x': 'git worktree remove',
    'git branch -D story-1': 'git branch',
    'npm test && git stash': 'git stash',
    'gh issue comment 5 --body hi': 'gh issue comment',
    'gh pr merge 7 --squash': 'gh pr merge',
    'gh label delete foo': 'gh label delete',
    'gh api repos/o/r/issues -X POST': 'gh api write method',
    'gh api --method=PATCH repos/o/r': 'gh api write method',
    'gh api repos/o/r/labels -f name=x': 'gh api with request fields',
    "sed -i '' s/a/b/ f.js": 'sed -i',
    'perl -pi -e s/a/b/ f.js': 'perl -i',
    'cat f | npm install left-pad': 'npm install',
    'FOO=1 pnpm add x': 'pnpm add',
    'echo hi\nyarn remove x': 'yarn remove',
    '(cd x && git commit)': 'git commit',
    'true & git push': 'git push',
    'env FOO=1 git push': 'git push',
    'command git push': 'git push',
    'sudo -u me git push': 'git push',
    'nohup git push': 'git push',
    'xargs -n1 git push': 'git push',
    'echo $(git push)': 'git push',
    'echo `git push`': 'git push',
    '{ git push; }': 'git push',
    'sed --in-place=.bak s/a/b/ f': 'sed -i',
    'gh api repos/{owner}/{repo}/issues -X POST': 'gh api write method',
  };
  for (const [command, rule] of Object.entries(denied)) {
    it(`denies ${JSON.stringify(command)}`, () => {
      assertDenied(guard(bash(command)), new RegExp(`'${rule}`));
    });
  }

  const allowed = [
    'git diff main...HEAD',
    'git log --oneline -5',
    'git rev-parse HEAD',
    'git -C /repo status',
    'git branch --show-current',
    'gh issue view 5978 --json body',
    'gh api repos/o/r/issues/1',
    'gh api -X GET repos/o/r',
    'node --test tests/scripts/role-scope-guard.test.js',
    'npm test',
    'sed -n 1,20p f.js',
    '(cd x && git status)',
    'git log 2>&1 | head',
    'echo a & echo b',
    'gh api repos/{owner}/{repo}/issues',
    `echo $\{HOME}`,
  ];
  for (const command of allowed) {
    it(`allows ${JSON.stringify(command)}`, () => {
      const result = guard(bash(command));
      assert.equal(result.status, 0, result.stderr);
    });
  }
});

describe('story-worker policy', { concurrency: true }, () => {
  const worker = (payload) => guard(payload, 'story-worker');
  const denied = {
    'git commit --no-verify -m x': 'git commit hook bypass',
    'env X=1 git commit -n -m x': 'git commit hook bypass',
    'git commit -anm x': 'git commit hook bypass',
    'git commit --no-gpg-sign -m x': 'git commit hook bypass',
    'echo $(git push --no-verify)': 'git push hook bypass',
    'git commit --amend --no-edit': 'git commit --amend',
    'git -C /w reset --hard HEAD~1': 'git reset --hard',
    'git checkout --force main': 'git checkout --force',
    'git checkout -f main': 'git checkout --force',
    'git push -f origin story-1': 'git push --force',
    'git push --force-with-lease': 'git push --force',
    'gh pr create --fill': 'gh pr create',
    'gh pr edit 7 --body x': 'gh pr edit',
    'gh pr merge 7 --squash': 'gh pr merge',
    'node .agents/scripts/single-story-close.js --story 1':
      'single-story-close.js',
    'node /r/.agents/scripts/update-ticket-state.js --ticket 1 --state agent::done':
      'update-ticket-state.js --state agent::done',
    'node update-ticket-state.js --state=agent::closing --ticket 1':
      'update-ticket-state.js --state agent::closing',
  };
  for (const [command, rule] of Object.entries(denied)) {
    it(`denies ${JSON.stringify(command)}`, () => {
      assertDenied(
        worker(bash(command)),
        new RegExp(`forbidden class '${rule.replace(/[-.]/g, '\\$&')}'`),
        'story-worker',
      );
    });
  }

  const allowed = [
    'git add -A',
    'git commit -m "feat: x (refs #1)"',
    'git push origin story-1',
    'git reset --soft HEAD~1',
    'git checkout -b story-1',
    'gh pr view 7',
    'gh issue comment 5 --body hi',
    'npm install',
    "sed -i '' s/a/b/ f.js",
    'node .agents/scripts/update-ticket-state.js --ticket 1 --state agent::blocked',
    'cat .agents/scripts/single-story-close.js',
  ];
  for (const command of allowed) {
    it(`allows ${JSON.stringify(command)}`, () => {
      const result = worker(bash(command));
      assert.equal(result.status, 0, result.stderr);
    });
  }

  it('does not scope writes', () => {
    for (const target of [path.join(project, 'src', 'index.js'), '/w/a.js']) {
      const result = worker(write(target, 'Edit'));
      assert.equal(result.status, 0, result.stderr);
    }
  });
});

describe('story-worker commits stay on the Story branch', {
  concurrency: true,
}, () => {
  const CENSUS = path.resolve(__dirname, '..', 'fixtures', 'spawn-census.cjs');
  const COMMIT = 'git commit -m "feat: x (refs #12)"';
  let repo;
  let storyTree;
  let detachedTree;
  let storyRepo;
  let other;
  let plain;

  before(() => {
    repo = makeGitRepo({ prefix: 'guard-repo-' });
    plain = makeTempDir('guard-plain-');
    storyTree = path.join(plain, 'story-tree');
    detachedTree = path.join(plain, 'detached-tree');
    runGit(repo, 'worktree', 'add', '-q', '-b', 'story-12', storyTree);
    runGit(repo, 'worktree', 'add', '-q', '--detach', detachedTree);
    storyRepo = makeGitRepo({ prefix: 'guard-story-' });
    runGit(storyRepo, 'checkout', '-q', '-b', 'story-12');
    other = makeGitRepo({ prefix: 'guard-other-' });
  });

  /** Runs the guard as a worker of `projectDir`; `git` counts its git spawns. */
  function commitGuard(command, cwd, projectDir = repo) {
    const out = path.join(makeTempDir('guard-census-'), 'census.json');
    const { SPAWN_CENSUS_ROOT: _root, ...env } = process.env;
    const result = spawnSync(
      process.execPath,
      ['--require', CENSUS, GUARD, '--role', 'story-worker'],
      {
        input: JSON.stringify({
          tool_name: 'Bash',
          cwd,
          tool_input: { command },
        }),
        encoding: 'utf8',
        env: { ...env, CLAUDE_PROJECT_DIR: projectDir, SPAWN_CENSUS_OUT: out },
      },
    );
    const git = fs.existsSync(out)
      ? JSON.parse(fs.readFileSync(out, 'utf8')).totals.git
      : 0;
    return { ...result, git };
  }

  function assertOffBranch(result, branch) {
    assertDenied(
      result,
      new RegExp(
        `forbidden class 'git commit on '${branch}', not a story-<id> branch'`,
      ),
      'story-worker',
    );
  }

  it('denies a commit on main, naming the branch', () => {
    assertOffBranch(commitGuard(COMMIT, repo), 'main');
    assertOffBranch(commitGuard(`git add -A && ${COMMIT}`, repo), 'main');
  });

  it('denies a commit on a detached HEAD', () => {
    assertOffBranch(commitGuard(COMMIT, detachedTree), 'HEAD');
  });

  it('reads the directory from git -C, each applied in turn', () => {
    assertOffBranch(
      commitGuard(`git -C ${repo} commit -m x`, storyTree),
      'main',
    );
    assertOffBranch(
      commitGuard(`git -C ${storyTree} -C ../detached-tree commit -m x`, repo),
      'HEAD',
    );
    assertOffBranch(
      commitGuard(`cd $ELSEWHERE && git -C ${repo} commit -m x`, storyTree),
      'main',
    );
    const allowed = commitGuard(`git -C ${storyTree} commit -m x`, repo);
    assert.equal(allowed.status, 0, allowed.stderr);
  });

  it('follows an earlier cd segment', () => {
    assertOffBranch(commitGuard(`cd ${repo} && ${COMMIT}`, storyTree), 'main');
    assertOffBranch(
      commitGuard(`cd ${plain}; cd detached-tree && ${COMMIT}`, storyTree),
      'HEAD',
    );
    const allowed = commitGuard(`cd ${storyTree} && ${COMMIT}`, repo);
    assert.equal(allowed.status, 0, allowed.stderr);
  });

  it('allows a commit on story-<n> in a linked worktree and a main checkout', () => {
    for (const [cwd, projectDir] of [
      [storyTree, repo],
      [storyRepo, storyRepo],
    ]) {
      const result = commitGuard(COMMIT, cwd, projectDir);
      assert.equal(result.status, 0, result.stderr);
      assert.ok(result.git > 0, 'the commit segment is probed');
    }
  });

  it('allows a commit it cannot place in this project', () => {
    for (const [command, cwd] of [
      [COMMIT, other],
      [COMMIT, plain],
      [COMMIT, path.join(plain, 'missing')],
      [`cd "$WORK" && ${COMMIT}`, repo],
      [`cd $(mktemp -d) && ${COMMIT}`, repo],
      [`cd ~/elsewhere && ${COMMIT}`, repo],
      [`cd && ${COMMIT}`, repo],
      [`git -C $WORK commit -m x`, repo],
      [COMMIT, undefined],
    ]) {
      const result = commitGuard(command, cwd);
      assert.equal(result.status, 0, `${command}: ${result.stderr}`);
    }
  });

  it('allows the commit when the git probe fails', () => {
    const result = commitGuard(COMMIT, repo, path.join(plain, 'missing'));
    assert.equal(result.status, 0, result.stderr);
  });

  it('runs no git probe without a commit segment', () => {
    for (const command of [
      'git add -A',
      'git status && git push origin main',
      `cd ${repo} && git log -1`,
      'echo commit',
    ]) {
      const result = commitGuard(command, repo);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.git, 0, command);
    }
  });
});

describe('fail closed', { concurrency: true }, () => {
  it('denies unparseable stdin', () => {
    assertDenied(guard('{not json'), /not a JSON hook payload/);
    assertDenied(guard(''), /not a JSON hook payload/);
  });

  it('denies a Bash payload without a command', () => {
    assertDenied(
      guard({ tool_name: 'Bash', tool_input: {} }),
      /Bash command missing/,
    );
  });

  it('allows a tool it does not guard', () => {
    const result = guard({ tool_name: 'Read', tool_input: { file_path: '/' } });
    assert.equal(result.status, 0, result.stderr);
  });

  it('--help prints usage without reading stdin', () => {
    const result = spawnSync(process.execPath, [GUARD, '--help'], {
      encoding: 'utf8',
    });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /role-scope-guard\.js --role <role>/);
  });
});
