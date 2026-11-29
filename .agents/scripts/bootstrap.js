#!/usr/bin/env node
/**
 * bootstrap.js — single-command consumer setup for Mandrel (flags: see HELP).
 * Works on a folder that is not yet a git repo, and provisions the missing
 * pieces of a cold start: local repo, GitHub repo, Projects V2 board.
 */

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stageLegacyEntryDocRemoval } from './lib/bootstrap/agents-md-fold.js';
import {
  approveCreation,
  confirmYesNo,
  resolveOptIns,
} from './lib/bootstrap/approvals.js';
import {
  buildManualInstructions,
  COMMIT_SUBJECT,
  resolveStagePaths,
  stageBootstrapFiles,
} from './lib/bootstrap/commit-push.js';
import { listProjects, listRepos } from './lib/bootstrap/gh-list.js';
import {
  createGithubProject,
  createGithubRepo,
  ensureProjectLinked,
  logGhError,
  REPO_VISIBILITIES,
  repoExists,
  resolveRepoVisibility,
} from './lib/bootstrap/github-resources.js';
import { runPreflight } from './lib/bootstrap/preflight.js';
import { applyProjectBootstrap } from './lib/bootstrap/project-bootstrap.js';
import {
  collectAnswers,
  inferDefaults,
  parseFlags,
} from './lib/bootstrap/prompt.js';
import {
  bareRepoName,
  buildQuestionList,
  normalizeHandleAnswer,
  resolveOwnerForPicker,
  resolveSilentAccept,
} from './lib/bootstrap/questions.js';
import {
  persistProjectNumber,
  recordLedger,
  resolveBoardDecoration,
} from './lib/bootstrap/record-phases.js';
import {
  dryRunPlan,
  projectNameFor,
  renderAnswerSummary,
} from './lib/bootstrap/review-render.js';
import { runAsCli } from './lib/cli-utils.js';
import { exec } from './lib/gh-exec.js';
import { Logger } from './lib/Logger.js';

export { approveCreation } from './lib/bootstrap/approvals.js';
export {
  REPO_VISIBILITIES,
  resolveRepoVisibility,
} from './lib/bootstrap/github-resources.js';
export {
  normalizeHandleAnswer,
  resolveOwnerForPicker,
  resolveSilentAccept,
} from './lib/bootstrap/questions.js';
export {
  persistProjectNumber,
  recordLedger,
  resolveBoardDecoration,
} from './lib/bootstrap/record-phases.js';
export {
  dryRunPlan,
  renderDryRunPlan,
} from './lib/bootstrap/review-render.js';

const HELP = `bootstrap.js — single-command consumer setup for Mandrel.

Usage: node .agents/scripts/bootstrap.js [flags]

Flags:
  --owner <name>            GitHub owner (default: parsed from origin remote)
  --repo <name>             GitHub repo  (default: parsed from origin remote)
  --visibility <v>          Visibility for a newly created repo:
                            private | public | internal (default: private)
  --operator-handle <name>  GitHub handle for github.operatorHandle
  --base-branch <name>      Base branch (default: origin/HEAD or 'main')
  --project-number <n>      Projects V2 number/name (optional). An empty
                            value or \`none\` skips the board. A non-
                            interactive run with no stored number skips it
                            unless a name/number is given.
  --no-project              Skip the Projects V2 board (labels are still
                            provisioned). GH_PROJECT_NUMBER set to empty or
                            \`none\` does the same.
  --assume-yes              Accept every default + approve GitHub-admin
                            mutations. A non-TTY run requires this (or
                            --approve-github-admin) — there is no operator
                            to confirm the summary.
  --approve-github-admin    Consent to the irreversible GitHub-admin phase
                            (labels, Projects V2, branch protection, merge
                            methods) without accepting every other default.
  --skip-github             Skip the GitHub-side bootstrap entirely
  --with-quality            Opt-in: install local quality gates (pre-commit
                            hook + quality:preview/watch scripts).
                            (default: off — prompted y/N).
  --dry-run                 Collect info and print the plan; change nothing
  --with-project-board      Opt-in: provision the Projects V2 Status field
                            and custom fields (default: off — prompted y/N).
  --with-issue-forms        Opt-in: generate .github/ISSUE_TEMPLATE/story.yml
                            (default: off — prompted y/N).
  --reap-conflicting-workflows  Delete Projects V2 built-in workflows that
                            race against the orchestrator (destructive)
  --help                    Print this help
`;

function safeList(fn) {
  try {
    return fn() ?? [];
  } catch {
    return [];
  }
}

/**
 * The Step 3 question list, bound to this script's `gh` listers.
 *
 * @returns {Array<object>}
 */
export function buildQuestions(
  defaults,
  flags,
  env = process.env,
  lists = {},
  opts = {},
) {
  return buildQuestionList({
    defaults,
    flags,
    env,
    lists,
    opts,
    listers: { listRepos, listProjects },
  });
}

/** Run git in `cwd` → `{ ok, status, stdout, stderr, error }`. */
function runGit(args, cwd) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  return {
    ok: !result.error && result.status === 0,
    status: result.status,
    stdout: typeof result.stdout === 'string' ? result.stdout.trim() : '',
    stderr: typeof result.stderr === 'string' ? result.stderr.trim() : '',
    error: result.error,
  };
}

/**
 * A non-persistent `-c` identity when `user.name`/`user.email` is unset (fresh
 * machine), so the commit succeeds without mutating the operator's config.
 */
function gitIdentityArgs(cwd, answers) {
  const haveName = runGit(['config', 'user.name'], cwd).ok;
  const haveEmail = runGit(['config', 'user.email'], cwd).ok;
  if (haveName && haveEmail) return [];
  const handle = answers.operatorHandle || answers.owner || 'mandrel';
  return [
    '-c',
    `user.name=${handle}`,
    '-c',
    `user.email=${handle}@users.noreply.github.com`,
  ];
}

/**
 * Idempotently init the repo and ensure a commit exists for
 * `gh repo create --push`.
 */
function ensureGitInitialized(state) {
  const cwd = state.projectRoot;
  const branch = state.answers.baseBranch || 'main';
  let initialized = false;
  if (!state.gitInitialized) {
    // `init -b` needs git ≥ 2.28; fall back to init + symbolic-ref.
    let init = runGit(['init', '-b', branch], cwd);
    if (!init.ok) {
      init = runGit(['init'], cwd);
      if (!init.ok)
        return { ok: false, error: init.stderr || 'git init failed' };
      runGit(['symbolic-ref', 'HEAD', `refs/heads/${branch}`], cwd);
    }
    initialized = true;
    state.gitInitialized = true;
    Logger.info(
      `[Bootstrap] Initialized git repo (branch ${branch}) at ${cwd}.`,
    );
  }

  // SECURITY: the commit is EMPTY, never `git add -A` — `.gitignore` is seeded
  // later, so staging now would push `.env` / `.mcp.json` to the new remote.
  let committed = false;
  if (!runGit(['rev-parse', '--verify', 'HEAD'], cwd).ok) {
    const commit = runGit(
      [
        ...gitIdentityArgs(cwd, state.answers),
        'commit',
        '--allow-empty',
        '-m',
        'Initial commit',
      ],
      cwd,
    );
    if (!commit.ok) {
      return { ok: false, error: commit.stderr || 'git commit failed' };
    }
    committed = true;
    Logger.info('[Bootstrap] Created initial commit.');
  }
  return { ok: true, initialized, committed };
}

/**
 * Wire a missing `origin` to an existing GitHub repo (the GitHub bootstrap
 * infers its target from it). A rejected push only warns: the remote just
 * needs to resolve.
 */
async function ensureGitRemote(state, execImpl = exec) {
  const cwd = state.projectRoot;
  const { owner, repo } = state.answers;
  const branch = state.answers.baseBranch || 'main';
  if (runGit(['remote', 'get-url', 'origin'], cwd).ok) return;
  if (!(await repoExists(owner, repo, execImpl))) {
    Logger.warn(
      `[Bootstrap] No 'origin' remote and ${owner}/${repo} does not exist on GitHub — skipping remote wiring.`,
    );
    return;
  }
  const url = `https://github.com/${owner}/${repo}.git`;
  const add = runGit(['remote', 'add', 'origin', url], cwd);
  if (!add.ok) {
    Logger.warn(`[Bootstrap] Could not add 'origin' remote: ${add.stderr}`);
    return;
  }
  Logger.info(`[Bootstrap] Wired 'origin' → ${url}.`);
  const push = runGit(['push', '-u', 'origin', branch], cwd);
  if (!push.ok) {
    Logger.warn(
      `[Bootstrap] 'origin' is set but push of '${branch}' failed (resolve manually, e.g. \`git pull --rebase origin ${branch}\`): ${push.stderr}`,
    );
  }
}

async function runGithubBootstrap(answers, opts) {
  const { runBootstrap, preflightGh, preflightRuntimeDeps } = await import(
    './agents-bootstrap-github.js'
  );
  await preflightGh();
  await preflightRuntimeDeps();
  const { resolveConfig, validateOrchestrationConfig } = await import(
    './lib/config-resolver.js'
  );
  // persistProjectNumber has already written the number, so the provider
  // reuses the board instead of creating another.
  const config = resolveConfig();
  validateOrchestrationConfig(config);
  return runBootstrap(config, {
    project: config.project,
    github: config.github,
    assumeYes: opts.assumeYes,
    baseBranch: answers.baseBranch,
    // Default-deny at the boundary gate (see parseAndValidate).
    githubAdminApproved: opts.githubAdminApproved === true,
    withProjectBoard: opts.withProjectBoard === true,
    reapConflictingWorkflows: Boolean(opts.reapConflictingWorkflows),
  });
}

/**
 * Step 1 — parse argv and compute GitHub-admin consent once: an interactive
 * run consents via the summary confirmation; a non-TTY run MUST pass
 * `--assume-yes` or `--approve-github-admin` or halts before any mutation.
 * The downstream gate in `runBootstrap` is default-deny.
 */
export function parseAndValidate(argv, opts = {}) {
  const stdout = opts.stdout ?? process.stdout;
  const stdin = opts.stdin ?? process.stdin;
  const flags = parseFlags(argv);
  if (flags.help) {
    stdout.write(HELP);
    return { ok: false, exit: 0 };
  }
  const interactive = Boolean(stdin.isTTY) && !flags['assume-yes'];
  const assumeYes = Boolean(flags['assume-yes']);
  const approveGithubAdmin = Boolean(flags['approve-github-admin']);
  if (!interactive && !assumeYes && !approveGithubAdmin) {
    Logger.error(
      '[Bootstrap] non-TTY run requires --assume-yes or --approve-github-admin ' +
        '(no operator is present to confirm the GitHub-admin mutations).',
    );
    return { ok: false, exit: 1 };
  }
  const githubAdminApproved = interactive || assumeYes || approveGithubAdmin;
  if (resolveRepoVisibility(flags) === null) {
    Logger.error(
      `[Bootstrap] invalid --visibility "${flags.visibility}". ` +
        `Expected one of: ${REPO_VISIBILITIES.join(', ')}.`,
    );
    return { ok: false, exit: 1 };
  }
  return {
    ok: true,
    payload: { flags, interactive, assumeYes, githubAdminApproved },
  };
}

/** Step 1b — resolve paths, infer defaults from git, and echo them. */
export function prepareContext(state, opts = {}) {
  const scriptUrl = opts.scriptUrl ?? import.meta.url;
  const here = path.dirname(fileURLToPath(scriptUrl));
  const projectRoot = opts.projectRoot ?? process.cwd();
  const agentRoot = path.resolve(here, '..');
  const defaults = inferDefaults(projectRoot);
  const silentAccept = resolveSilentAccept(defaults, state.flags);

  Logger.info('[\n');
  Logger.info('[Bootstrap] Checking existing GitHub values:');
  Logger.info(`  GitHub Repo Owner  ${defaults.owner ?? '(unknown)'}`);
  Logger.info(`  GitHub Repo Name   ${defaults.repo ?? '(unknown)'}`);
  Logger.info(`  Base Branch        ${defaults.baseBranch ?? '(unknown)'}`);
  Logger.info(`  GitHub Username    ${defaults.operatorHandle ?? '(unknown)'}`);

  return {
    ok: true,
    payload: { projectRoot, agentRoot, defaults, silentAccept },
  };
}

/** Step 2 — preflight; the work-tree check is informational only. */
export async function runPreflightPhase(state, opts = {}) {
  const run = opts.run ?? runPreflight;
  const skipGithub = Boolean(state.flags['skip-github']);
  const result = await run({
    skipGithub,
    requireWorkTree: false,
    checkProjectScope: !skipGithub,
  });

  for (const check of result.checks) {
    if (check.ok) {
      // The informational git check shows the real state; its ✗ never aborts.
      const glyph =
        typeof check.gitInitialized === 'boolean' && !check.gitInitialized
          ? '✗'
          : '✓';
      Logger.info(
        `[Bootstrap] ${glyph} ${check.name}${check.detail ? ` — ${check.detail}` : ''}`,
      );
    } else {
      Logger.error(`[Bootstrap] ✗ ${check.name}: ${check.remedy}`);
    }
  }

  if (!result.ok) {
    Logger.error(
      '[Bootstrap] Preflight failed. Resolve the issues above and re-run.',
    );
    return { ok: false, exit: 1 };
  }

  return {
    ok: true,
    payload: { preflight: result, gitInitialized: result.gitInitialized },
  };
}

/**
 * Which answers name resources that do not exist yet: a repo `repoExists`
 * denies, or a non-numeric (typed) project answer.
 */
async function detectCreation(answers, skipGithub) {
  const creation = { newRepo: false, newProject: false };
  if (skipGithub) return creation;
  if (answers.repo && answers.owner) {
    creation.newRepo = !(await repoExists(answers.owner, answers.repo, exec));
  }
  const pn = answers.projectNumber;
  if (typeof pn === 'string' && pn.length > 0 && !/^\d+$/.test(pn)) {
    creation.newProject = true;
  }
  return creation;
}

/**
 * `{ name, number }` for the summary; the picker stores only the number, so
 * an existing project's name is looked up.
 */
function resolveProjectDisplay(answers, skipGithub, projectsList) {
  const pn = answers.projectNumber;
  if (!pn) return { name: '(skip)', number: '(skip)' };
  if (!/^\d+$/.test(pn)) return { name: pn, number: '(new)' };
  if (skipGithub) return { name: '(unknown)', number: pn };
  const projects =
    projectsList ?? safeList(() => listProjects({ owner: answers.owner }));
  return { name: projectNameFor(pn, projects), number: pn };
}

async function confirmSummary(state, answers, creation, projectsList) {
  const skipGithub = Boolean(state.flags['skip-github']);
  const project = resolveProjectDisplay(answers, skipGithub, projectsList);
  Logger.info(
    renderAnswerSummary(
      answers,
      creation,
      project,
      state.gitInitialized,
      resolveRepoVisibility(state.flags),
    ),
  );
  return confirmYesNo('Is this correct?', state.interactive);
}

/** Owner repo/project lists, fetched once for pickers and summary. */
function fetchPickerLists(state, skipGithub) {
  const owner = resolveOwnerForPicker(state.defaults, state.flags);
  if (skipGithub || !owner) return { reposList: [], projectsList: [] };
  return {
    reposList: safeList(() => listRepos({ owner }).map(bareRepoName)),
    projectsList: safeList(() => listProjects({ owner })),
  };
}

/**
 * Steps 3 + 4 — collect answers and loop until the summary is confirmed, then
 * get creation approval and the opt-ins.
 */
export async function collectAndConfirm(state) {
  const skipGithub = Boolean(state.flags['skip-github']);
  const lists = fetchPickerLists(state, skipGithub);
  let silentAccept = state.silentAccept;
  for (;;) {
    const { answers, missing } = await collectAnswers({
      questions: buildQuestions(
        state.defaults,
        state.flags,
        process.env,
        lists,
        { interactive: state.interactive },
      ),
      flags: state.flags,
      interactive: state.interactive,
      assumeYes: state.assumeYes,
      silentAccept,
    });
    if (missing.length > 0) {
      Logger.error(
        `[Bootstrap] missing required answers: ${missing.join(', ')}. ` +
          'Pass them as flags (e.g. `--owner <name> --repo <name>`), or run ' +
          'with `--skip-github` to configure the files/local setup only and ' +
          'wire GitHub later.',
      );
      return { ok: false, exit: 1 };
    }
    answers.operatorHandle = normalizeHandleAnswer(
      answers.operatorHandle || answers.owner,
    );

    const creation = await detectCreation(answers, skipGithub);
    if (!(await confirmSummary(state, answers, creation, lists.projectsList))) {
      Logger.info('[Bootstrap] Okay — let’s try again.');
      silentAccept = [];
      continue;
    }
    if (!(await approveCreation(state, answers, creation))) {
      return { ok: false, exit: 1 };
    }
    const optIns = await resolveOptIns(state);
    return { ok: true, payload: { answers, creation, ...optIns } };
  }
}

/**
 * Step 5 — provision a cold start in dependency order: local git, GitHub repo
 * (or `origin` wiring), Projects V2 board, repo↔board link. Every step is
 * idempotent; `--skip-github` still runs the local git init.
 */
export async function provisionResources(state, deps = {}) {
  const execImpl = deps.exec ?? exec;
  if (!initLocalGit(state)) return { ok: false, exit: 1 };
  if (state.flags['skip-github']) {
    const { newRepo, newProject } = state.creation;
    if (newRepo || newProject) {
      Logger.info(
        '[Bootstrap] --skip-github set; not creating the GitHub repo/project.',
      );
    }
    return { ok: true, payload: {} };
  }
  if (!(await provisionGithub(state, execImpl))) return { ok: false, exit: 1 };
  return { ok: true, payload: {} };
}

/** Init the local repo and its first commit; false on failure. */
function initLocalGit(state) {
  const git = ensureGitInitialized(state);
  if (!git.ok) {
    Logger.error(`[Bootstrap] git initialization failed: ${git.error}`);
    return false;
  }
  if (!git.initialized && !git.committed) {
    Logger.info('[Bootstrap] git already initialized — leaving as-is.');
  }
  return true;
}

/** Repo, board, then the link between them; false on a failed create. */
async function provisionGithub(state, execImpl) {
  const { newRepo, newProject } = state.creation;
  if (!(await provisionGithubRepo(state, execImpl))) return false;
  if (!(await provisionGithubProject(state, execImpl))) return false;
  if (!newRepo && !newProject) {
    Logger.info('[Bootstrap] No new GitHub resources needed.');
  }
  await ensureProjectLinked(state, execImpl);
  return true;
}

/** Create the new repo, or wire `origin` to an existing one; false on failure. */
async function provisionGithubRepo(state, execImpl) {
  if (!state.creation.newRepo) {
    await ensureGitRemote(state, execImpl);
    return true;
  }
  try {
    await createGithubRepo(state, execImpl);
    return true;
  } catch (err) {
    logGhError('repo create', err);
    return false;
  }
}

/** Create (or adopt) the typed board; false on failure. */
async function provisionGithubProject(state, execImpl) {
  if (!state.creation.newProject) return true;
  try {
    await createGithubProject(state, execImpl);
    state.creation.newProject = false;
    return true;
  } catch (err) {
    logGhError('project create', err);
    return false;
  }
}

/** Step 6a — project-side bootstrap (every phase runs). */
export async function executeBootstrap(state) {
  Logger.info(
    `[Bootstrap] Starting project bootstrap at ${state.projectRoot} (owner=${state.answers.owner} repo=${state.answers.repo} base=${state.answers.baseBranch})`,
  );
  const report = await applyProjectBootstrap({
    projectRoot: state.projectRoot,
    agentRoot: state.agentRoot,
    answers: state.answers,
    withQuality: state.withQuality === true,
    withIssueForms: state.withIssueForms === true,
  });
  return { ok: true, payload: { report } };
}

/** Step 6b — GitHub-side bootstrap. Honours `--skip-github`. */
export async function executeGithubBootstrap(state) {
  if (state.flags['skip-github']) {
    Logger.info('[Bootstrap] --skip-github set; skipping GitHub bootstrap.');
    return { ok: true, payload: {} };
  }
  try {
    state.report.github = await runGithubBootstrap(state.answers, {
      assumeYes: state.assumeYes,
      githubAdminApproved: state.githubAdminApproved === true,
      withProjectBoard: resolveBoardDecoration(state),
      reapConflictingWorkflows: Boolean(
        state.flags['reap-conflicting-workflows'],
      ),
    });
  } catch (err) {
    logGhError('GitHub bootstrap', err);
    state.report.github = { error: err.message };
  }
  return { ok: true, payload: {} };
}

/**
 * Step 7 — offer to commit + push the wiring: delivery worktrees check out
 * tracked files only, so an uncommitted `.agents/` breaks every Story. Runs
 * last, after `.gitignore` is seeded; staging is an allowlist that refuses
 * secret files regardless. Non-interactive runs only print the commands —
 * never an unasked-for push.
 */
export async function offerCommitPush(state, deps = {}) {
  if (state.flags['dry-run']) return { ok: true, payload: {} };
  const runGitImpl = deps.runGit ?? runGit;
  const confirmImpl = deps.confirm ?? confirmYesNo;
  const cwd = state.projectRoot;
  const branch = state.answers.baseBranch || 'main';
  const stagePaths = resolveStagePaths(cwd);
  const instructions = buildManualInstructions({
    stagePaths,
    baseBranch: branch,
  });

  if (!state.interactive) {
    Logger.info(`\n[Bootstrap] ${instructions}`);
    return { ok: true, payload: { commitPush: { action: 'instructed' } } };
  }

  const accepted = await confirmImpl(
    'Commit and push the Mandrel setup?',
    state.interactive,
  );
  if (!accepted) {
    Logger.info(`\n[Bootstrap] ${instructions}`);
    return { ok: true, payload: { commitPush: { action: 'declined' } } };
  }

  const added = stageBootstrapFiles({ projectRoot: cwd, runGit: runGitImpl });
  // The folded-away CLAUDE.md deletion rides the same commit.
  const staged = stageLegacyEntryDocRemoval({
    projectRoot: cwd,
    runGit: runGitImpl,
    after: added,
  });
  if (!staged.ok) {
    Logger.warn(`[Bootstrap] Could not stage the wiring: ${staged.error}`);
    Logger.info(`\n[Bootstrap] ${instructions}`);
    return { ok: true, payload: { commitPush: { action: 'stage-failed' } } };
  }
  return commitAndPush({ state, cwd, branch, instructions, runGitImpl });
}

/**
 * Commit the staged wiring and push it; a failed push keeps the commit.
 *
 * @returns {{ ok: true, payload: { commitPush: { action: string } } }}
 */
function commitAndPush({ state, cwd, branch, instructions, runGitImpl }) {
  const commit = runGitImpl(
    [...gitIdentityArgs(cwd, state.answers), 'commit', '-m', COMMIT_SUBJECT],
    cwd,
  );
  if (!commit.ok) {
    // Benign when the wiring is already committed.
    Logger.warn(
      `[Bootstrap] git commit did not create a commit (already committed?): ${commit.stderr || commit.stdout}`,
    );
    Logger.info(`\n[Bootstrap] ${instructions}`);
    return { ok: true, payload: { commitPush: { action: 'commit-skipped' } } };
  }
  Logger.info('[Bootstrap] Committed the Mandrel wiring.');
  const push = runGitImpl(['push', '-u', 'origin', branch], cwd);
  if (!push.ok) {
    Logger.warn(
      `[Bootstrap] Commit landed but push of '${branch}' failed (push it manually with \`git push -u origin ${branch}\`): ${push.stderr}`,
    );
    return { ok: true, payload: { commitPush: { action: 'push-failed' } } };
  }
  Logger.info(`[Bootstrap] Pushed '${branch}' to origin.`);
  return { ok: true, payload: { commitPush: { action: 'committed-pushed' } } };
}

export async function runPipeline(phases) {
  let state = {};
  for (const phase of phases) {
    const result = await phase(state);
    if (!result.ok) return { ok: false, exit: result.exit, state };
    state = { ...state, ...(result.payload ?? {}) };
  }
  return { ok: true, state };
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const phases = deps.phases ?? [
    () => parseAndValidate(argv),
    (s) => prepareContext(s),
    (s) => runPreflightPhase(s),
    (s) => collectAndConfirm(s),
    (s) => dryRunPlan(s),
    (s) => provisionResources(s),
    (s) => executeBootstrap(s),
    (s) => persistProjectNumber(s),
    (s) => executeGithubBootstrap(s),
    (s) => recordLedger(s),
    (s) => offerCommitPush(s),
  ];
  const result = await runPipeline(phases);
  if (!result.ok) return result.exit;

  // A GitHub failure is non-fatal to the pipeline (the ledger still records
  // what landed) but MUST NOT exit 0.
  const githubError = result.state?.report?.github?.error;
  if (githubError) {
    Logger.error(
      `\n[Bootstrap] GitHub bootstrap failed: ${githubError}. ` +
        'Project-side setup (labels are GitHub-side; the local .agentrc.json / ' +
        'quality-gate / workflow files that were applied are recorded in the ' +
        'install ledger) completed, but the GitHub label/board/protection ' +
        'setup did not. Resolve the cause above (commonly `gh auth login` or a ' +
        'missing repo/project scope) and re-run `mandrel bootstrap` — the run is ' +
        'idempotent and will skip what already succeeded.',
    );
    return 1;
  }

  Logger.info('\n[Bootstrap] Done.');
  return 0;
}

runAsCli(import.meta.url, main, {
  source: 'Bootstrap',
  propagateExitCode: true,
  usage: HELP,
});
