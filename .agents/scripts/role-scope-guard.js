#!/usr/bin/env node

/**
 * PreToolUse hook for the role-scoped agents. Reads the hook payload on
 * stdin; exit 0 allows the call, exit 2 denies it with a one-line stderr
 * reason. Reviewer roles (`acceptance-critic`, `auditor`, any unlisted role)
 * may only write under the project's tempRoot (or a `.worktrees/<name>/`
 * checkout's) and run no Bash mutation class; `story-worker` writes freely
 * but may not bypass hooks, rewrite history, or run the close tail. A
 * deny-list, not a sandbox.
 */

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { runAsCli } from './lib/cli-utils.js';
import { getPaths, resolveConfig } from './lib/config-resolver.js';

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

/** @param {string} rule */
function deny(rule) {
  throw new Denied(rule);
}

/** True when `abs` sits strictly below `root`. */
function isInside(root, abs) {
  const rel = path.relative(root, abs);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * @param {string} target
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
  const worktrees = path.resolve(projectDir, '.worktrees');
  if (isInside(worktrees, abs)) {
    const name = path.relative(worktrees, abs).split(path.sep)[0];
    if (isInside(path.resolve(worktrees, name, tempRoot), abs)) return;
  }
  deny(`write target ${target} is outside ${tempRoot}/`);
}

/** @param {string[]} words drops leading `NAME=value` env prefixes */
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

/** @param {string} segment */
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

/** @param {string[]} args git argv after `git` */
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

/** @param {string[]} args gh argv after `gh api` */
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

/** @param {string[]} args gh argv after `gh` */
function ghRule(args) {
  const [group, verb] = args;
  if ((group === 'issue' || group === 'pr') && GH_WRITE_VERBS.has(verb)) {
    return `gh ${group} ${verb}`;
  }
  if (group === 'label' && GH_LABEL_VERBS.has(verb)) return `gh label ${verb}`;
  return group === 'api' ? ghApiRule(args.slice(1)) : null;
}

/** @param {string} arg true when a sed/perl argv entry edits in place */
function isInPlaceFlag(arg) {
  return (
    /^--in-place(=|$)/.test(arg) ||
    (/^-[A-Za-z]*i/.test(arg) && !/^-M/i.test(arg))
  );
}

/** @param {string[]} words */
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
 * @param {string[]} args
 * @param {string[]} long
 * @param {string} [short]
 */
function hasFlag(args, long, short = '') {
  return args.some(
    (a) =>
      long.includes(a.split('=')[0]) ||
      (/^-[A-Za-z]+$/.test(a) && [...short].some((c) => a.includes(c))),
  );
}

/** @param {string[]} args git argv after `git` */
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

/** @param {string[]} words the script name, or `node [flags] <script>` */
function scriptName(words) {
  if (words[0] !== 'node') return words[0];
  const script = words.slice(1).find((w) => !w.startsWith('-'));
  return script && path.posix.basename(script.replace(/\\/g, '/'));
}

/** @param {string[]} words */
function workerRule(words) {
  const [cmd, ...args] = words;
  if (cmd === 'git') return workerGitRule(args);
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

/** @param {string[]} args update-ticket-state.js argv */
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
 * @param {string} command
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
 * @param {unknown} command
 * @param {typeof REVIEWER_POLICY} policy
 */
function checkBash(command, policy) {
  if (typeof command !== 'string') deny('Bash command missing');
  const flat = flattenGroups(command);
  for (const segment of flat.split(/\|\||&&|(?<![&>])&(?![&>])|[;|\n]/)) {
    const rule = policy.bashRule(tokens(segment));
    if (rule) deny(`${policy.label} class '${rule}'`);
  }
}

/**
 * @param {any} payload the parsed PreToolUse payload
 * @param {string} role
 */
function evaluate(payload, role) {
  const policy = ROLE_POLICIES.get(role) ?? REVIEWER_POLICY;
  const tool = payload?.tool_name;
  const input = payload?.tool_input ?? {};
  if (tool === 'Bash') return checkBash(input.command, policy);
  if (!policy.scopeWrites || !WRITE_TOOLS.has(tool)) return;
  const projectDir = process.env.CLAUDE_PROJECT_DIR || payload.cwd;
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

/** @returns {Promise<number>} */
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
