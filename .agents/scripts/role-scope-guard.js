#!/usr/bin/env node

/**
 * PreToolUse hook for the role-scoped agents. Reads the hook payload on
 * stdin; exit 0 allows the call, exit 2 denies it with a one-line stderr
 * reason. Reviewer roles (`acceptance-critic`, `auditor`, any unlisted role)
 * may only write under the project's tempRoot (or that of any worktree
 * registered to the project, wherever it lives) and run no Bash mutation
 * class; `story-worker` writes freely
 * but may not bypass hooks, rewrite history, run the close tail, or commit
 * to this project off a `story-<id>` branch. A deny-list, not a sandbox.
 */

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { runAsCli } from './lib/cli-utils.js';
import { getPaths, resolveConfig } from './lib/config-resolver.js';
import { gitSpawn } from './lib/git-utils.js';
import { canonicalPath } from './lib/worktree/canonical-path.js';
import { listRegistered } from './lib/worktree/resolve-checkout.js';

const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

const GIT_WRITE_VERBS = new Set(
  'add commit push checkout switch restore reset stash rebase merge cherry-pick revert tag clean rm mv apply am'.split(
    ' ',
  ),
);
const GIT_VALUE_OPTIONS = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
]);
const GH_WRITE_VERBS = new Set(
  'create edit close reopen comment merge review ready lock delete'.split(' '),
);
const GH_LABEL_VERBS = new Set(['create', 'edit', 'delete']);
const INSTALL_VERBS = new Set([
  'install',
  'i',
  'add',
  'remove',
  'uninstall',
  'ci',
]);

/** Commands that run their argv as a command, each with its valued flags. */
const WRAPPERS = new Map([
  ['env', new Set(['-u'])],
  ['command', new Set()],
  ['nohup', new Set()],
  ['time', new Set()],
  ['exec', new Set()],
  ['builtin', new Set()],
  ['sudo', new Set(['-u', '-g', '-C'])],
  ['xargs', new Set(['-n', '-I', '-L', '-P', '-d', '-s', '-E'])],
]);

class Denied extends Error {}

function deny(rule) {
  throw new Denied(rule);
}

/** True when `abs` sits strictly below `root`. */
function isInside(root, abs) {
  const rel = path.relative(root, abs);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** True when `abs` sits under `<checkout>/<tempRoot>/` of a registered worktree. */
function inWorktreeTemp(abs, projectDir, tempRoot) {
  const real = canonicalPath(abs);
  return listRegistered(projectDir, { gitSpawn }).some((wt) =>
    isInside(canonicalPath(path.resolve(wt.path, tempRoot)), real),
  );
}

/**
 * @param {{ projectDir: string, cwd: string, tempRoot: string }} ctx
 */
function checkWriteTarget(target, { projectDir, cwd, tempRoot }) {
  if (typeof target !== 'string' || target === '') {
    deny('write target path missing');
  }
  const posix = target.replace(/\\/g, '/');
  if (process.platform !== 'win32' && /^[A-Za-z]:\//.test(posix)) {
    deny(`write target ${target} is outside ${tempRoot}/`);
  }
  const abs = path.resolve(cwd, posix);
  if (isInside(path.resolve(projectDir, tempRoot), abs)) return;
  if (inWorktreeTemp(abs, projectDir, tempRoot)) return;
  deny(`write target ${target} is outside ${tempRoot}/`);
}

function dropEnvPrefixes(words) {
  while (words.length && /^[A-Za-z_]\w*=/.test(words[0])) words.shift();
}

/**
 * @param {string[]} words argv whose head is a wrapper command
 * @param {Set<string>} valued the wrapper's flags that take a value
 */
function dropWrapper(words, valued) {
  words.shift();
  while (words[0]?.startsWith('-')) {
    words.splice(0, valued.has(words[0]) ? 2 : 1);
  }
}

function rawWords(segment) {
  return segment
    .trim()
    .replace(/^[{$]+/, '')
    .split(/\s+/)
    .map((w) => w.replace(/^['"]|['"]$/g, ''))
    .filter(Boolean);
}

/**
 * Whitespace tokens of one segment, quotes stripped, env prefixes and
 * wrapper commands (`env`, `sudo`, `xargs`, …) dropped.
 */
function tokens(segment) {
  const words = rawWords(segment);
  for (;;) {
    dropEnvPrefixes(words);
    if (!words.length) return words;
    words[0] = path.posix.basename(words[0]);
    const valued = WRAPPERS.get(words[0]);
    if (!valued) return words;
    dropWrapper(words, valued);
  }
}

/** @param {string[]} args git argv after `git`, global options dropped */
function gitCommand(args) {
  let i = 0;
  while (args[i]?.startsWith('-')) i += GIT_VALUE_OPTIONS.has(args[i]) ? 2 : 1;
  return args.slice(i);
}

function gitRule(args) {
  const [verb, sub, ...rest] = gitCommand(args);
  if (GIT_WRITE_VERBS.has(verb)) return `git ${verb}`;
  if (verb === 'worktree' && ['add', 'remove', 'prune'].includes(sub)) {
    return `git worktree ${sub}`;
  }
  const branchFlags = ['-d', '-D', '-m', '-M', '--delete', '--move'];
  if (verb === 'branch' && [sub, ...rest].some((a) => branchFlags.includes(a)))
    return 'git branch delete/rename';
  return null;
}

function ghApiRule(args) {
  for (let i = 0; i < args.length; i += 1) {
    const method = /^(?:-X|--method)=?(.*)$/.exec(args[i]);
    const value = method && (method[1] || args[i + 1] || '');
    if (method && value.toUpperCase() !== 'GET') return 'gh api write method';
    if (/^(?:-[fF]|--field|--raw-field|--input)(?:=|$)/.test(args[i])) {
      return 'gh api with request fields';
    }
  }
  return null;
}

function ghRule(args) {
  const [group, verb] = args;
  if ((group === 'issue' || group === 'pr') && GH_WRITE_VERBS.has(verb)) {
    return `gh ${group} ${verb}`;
  }
  if (group === 'label' && GH_LABEL_VERBS.has(verb)) return `gh label ${verb}`;
  return group === 'api' ? ghApiRule(args.slice(1)) : null;
}

function isInPlaceFlag(arg) {
  return (
    /^--in-place(=|$)/.test(arg) ||
    (/^-[A-Za-z]*i/.test(arg) && !/^-M/i.test(arg))
  );
}

function segmentRule(words) {
  const [cmd, ...args] = words;
  if (cmd === 'git') return gitRule(args);
  if (cmd === 'gh') return ghRule(args);
  if (cmd === 'sed' || cmd === 'perl') {
    return args.some(isInPlaceFlag) ? `${cmd} -i` : null;
  }
  if (['npm', 'pnpm', 'yarn'].includes(cmd) && INSTALL_VERBS.has(args[0])) {
    return `${cmd} ${args[0]}`;
  }
  return null;
}

/**
 * True when `args` carries a long flag in `long` (or `--flag=value`) or a
 * short-flag cluster holding one of `short`'s letters.
 */
function hasFlag(args, long, short = '') {
  return args.some(
    (a) =>
      long.includes(a.split('=')[0]) ||
      (/^-[A-Za-z]+$/.test(a) && [...short].some((c) => a.includes(c))),
  );
}

function workerGitRule(args) {
  const [verb, ...rest] = gitCommand(args);
  if (
    (verb === 'commit' || verb === 'push') &&
    hasFlag(rest, ['--no-verify', '--no-gpg-sign'], 'n')
  ) {
    return `git ${verb} hook bypass`;
  }
  if (verb === 'commit' && hasFlag(rest, ['--amend']))
    return 'git commit --amend';
  if (verb === 'reset' && hasFlag(rest, ['--hard'])) return 'git reset --hard';
  if (verb === 'checkout' && hasFlag(rest, ['--force'], 'f')) {
    return 'git checkout --force';
  }
  if (
    verb === 'push' &&
    hasFlag(rest, ['--force', '--force-with-lease'], 'f')
  ) {
    return 'git push --force';
  }
  return null;
}

/**
 * Directory a git call runs in: each `-C` applied in turn to the running
 * directory, as git does. Null when unknown.
 */
function gitDir(args, dir) {
  let at = dir;
  for (
    let i = 0;
    args[i]?.startsWith('-');
    i += GIT_VALUE_OPTIONS.has(args[i]) ? 2 : 1
  ) {
    if (args[i] !== '-C') continue;
    const to = args[i + 1] ?? '';
    at = path.isAbsolute(to) ? to : at && path.resolve(at, to);
  }
  return at;
}

/** @returns {string[] | null} rev-parse output lines; null when git fails */
function revParse(dir, ...args) {
  try {
    const res = gitSpawn(
      dir,
      'rev-parse',
      '--path-format=absolute',
      '--git-common-dir',
      ...args,
    );
    return res.status === 0 ? res.stdout.split(/\r?\n/) : null;
  } catch {
    return null;
  }
}

/** Git prints a path as typed, so a Windows 8.3 short name must resolve. */
function sameDir(a, b) {
  try {
    return fs.realpathSync.native(a) === fs.realpathSync.native(b);
  } catch {
    return false;
  }
}

/** Branch checked out at `at` when that is this project's repository. */
function projectBranch(at, projectDir) {
  const here = at && projectDir && revParse(at, '--abbrev-ref', 'HEAD');
  const home = here && revParse(projectDir);
  return home && sameDir(here[0], home[0]) ? here[1] : null;
}

/**
 * Denies a commit in this project's repository off a `story-<id>` branch.
 * Any directory the probe cannot place in this project is allowed.
 *
 * @param {{ dir: string | null, projectDir?: string }} ctx
 */
function commitBranchRule(args, { dir, projectDir }) {
  if (gitCommand(args)[0] !== 'commit') return null;
  const branch = projectBranch(gitDir(args, dir), projectDir);
  if (!branch || /^story-\d+$/.test(branch)) return null;
  return `git commit on '${branch}', not a story-<id> branch`;
}

/** @param {string[]} words the script name, or `node [flags] <script>` */
function scriptName(words) {
  if (words[0] !== 'node') return words[0];
  const script = words.slice(1).find((w) => !w.startsWith('-'));
  return script && path.posix.basename(script.replace(/\\/g, '/'));
}

function workerRule(words, ctx) {
  const [cmd, ...args] = words;
  if (cmd === 'git') return workerGitRule(args) ?? commitBranchRule(args, ctx);
  if (
    cmd === 'gh' &&
    args[0] === 'pr' &&
    ['create', 'edit', 'merge'].includes(args[1])
  ) {
    return `gh pr ${args[1]}`;
  }
  const script = scriptName(words);
  if (script === 'single-story-close.js') return script;
  return script === 'update-ticket-state.js' ? closeStateRule(args) : null;
}

function closeStateRule(args) {
  const at = args.findIndex((a) => a === '--state' || a.startsWith('--state='));
  const state = at < 0 ? '' : (args[at].split('=')[1] ?? args[at + 1]);
  return ['agent::done', 'agent::closing'].includes(state)
    ? `update-ticket-state.js --state ${state}`
    : null;
}

/**
 * Subshells, substitutions and brace groups become segment breaks; a brace
 * only as a whole word, so `{owner}` placeholders and `${VAR}` survive.
 */
function flattenGroups(command) {
  return command
    .replace(/\$\(|[`()]/g, ';')
    .replace(/(^|\s)[{}](?=\s|;|$)/g, '$1;');
}

/** Per-role policy; a role not listed gets the reviewer policy. */
const ROLE_POLICIES = new Map([
  [
    'story-worker',
    { bashRule: workerRule, label: 'forbidden', scopeWrites: false },
  ],
]);
const REVIEWER_POLICY = {
  bashRule: segmentRule,
  label: 'mutation',
  scopeWrites: true,
};

/**
 * Running directory after a segment: a `cd` moves it, and one whose target
 * is not a plain path leaves it unknown (null).
 */
function afterCd(dir, [cmd, target, ...more]) {
  if (cmd !== 'cd') return dir;
  if (!dir || !target || more.length || /^[-~]|[$*?]/.test(target)) return null;
  return path.resolve(dir, target);
}

/**
 * @param {typeof REVIEWER_POLICY} policy
 * @param {{ dir: string | null, projectDir?: string }} ctx `dir` follows `cd`
 */
function checkBash(command, policy, ctx) {
  if (typeof command !== 'string') deny('Bash command missing');
  const flat = flattenGroups(command);
  for (const segment of flat.split(/\|\||&&|(?<![&>])&(?![&>])|[;|\n]/)) {
    const words = tokens(segment);
    const rule = policy.bashRule(words, ctx);
    if (rule) deny(`${policy.label} class '${rule}'`);
    ctx.dir = afterCd(ctx.dir, words);
  }
}

function evaluate(payload, role) {
  const policy = ROLE_POLICIES.get(role) ?? REVIEWER_POLICY;
  const tool = payload?.tool_name;
  const input = payload?.tool_input ?? {};
  const projectDir = process.env.CLAUDE_PROJECT_DIR || payload?.cwd;
  if (tool === 'Bash') {
    return checkBash(input.command, policy, { dir: payload.cwd, projectDir });
  }
  if (!policy.scopeWrites || !WRITE_TOOLS.has(tool)) return;
  if (!projectDir) deny('no project directory to scope writes to');
  const { tempRoot } = getPaths(
    resolveConfig({ cwd: projectDir, validate: false }),
  );
  checkWriteTarget(input.file_path ?? input.notebook_path, {
    projectDir,
    cwd: payload.cwd || projectDir,
    tempRoot,
  });
}

async function main() {
  const { values } = parseArgs({ options: { role: { type: 'string' } } });
  const role = values.role ?? 'unknown-role';
  let tool = 'unknown-tool';
  try {
    let payload;
    try {
      payload = JSON.parse(fs.readFileSync(0, 'utf8'));
    } catch {
      deny('stdin is not a JSON hook payload (fail closed)');
    }
    tool = payload?.tool_name ?? tool;
    evaluate(payload, role);
    return 0;
  } catch (err) {
    const rule = err instanceof Denied ? err.message : `guard error: ${err}`;
    process.stderr.write(
      `role-scope-guard: ${role} ${tool} denied — ${rule}\n`,
    );
    return 2;
  }
}

runAsCli(import.meta.url, main, {
  source: 'role-scope-guard',
  propagateExitCode: true,
  exitCode: 2,
  usage: {
    invocation: 'node .agents/scripts/role-scope-guard.js --role <role>',
    summary:
      'PreToolUse hook: deny role-scoped agent writes and Bash command classes outside its role policy (exit 2).',
    flags: [
      [
        '--role <role>',
        'The role whose policy applies; named in a deny reason.',
      ],
    ],
  },
});
