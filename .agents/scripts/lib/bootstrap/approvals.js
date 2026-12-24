/**
 * Operator approvals: the yes/no prompt, approval of each resource a run
 * would create, and the default-off opt-ins.
 */

import readline from 'node:readline/promises';
import { Logger } from '../Logger.js';

/** Yes/no prompt; non-interactive returns `defaultAnswer`. */
export async function confirmYesNo(message, interactive, defaultAnswer = true) {
  if (!interactive) return defaultAnswer;
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    const hint = defaultAnswer ? '[Y/n]' : '[y/N]';
    const raw = (await rl.question(`${message} ${hint}: `))
      .trim()
      .toLowerCase();
    if (raw === '') return defaultAnswer;
    return raw === 'y' || raw === 'yes';
  } finally {
    rl.close();
  }
}

/** Opt-ins default off; dry-run resolves them without prompting. */
const OPT_INS = Object.freeze([
  {
    key: 'withProjectBoard',
    flag: 'with-project-board',
    prompt: 'Set up project board fields (Status, custom)?',
  },
  {
    key: 'withIssueForms',
    flag: 'with-issue-forms',
    prompt: 'Generate GitHub Issue Form templates?',
  },
  {
    key: 'withQuality',
    flag: 'with-quality',
    prompt:
      'Install local quality gates (pre-commit hook, quality:preview script, baseline merge driver)?',
  },
]);

export async function resolveOptIns(state) {
  const optIns = {};
  for (const { key, flag, prompt } of OPT_INS) {
    let on = Boolean(state.flags[flag]);
    if (!state.flags['dry-run'] && !on) {
      on = await confirmYesNo(prompt, state.interactive, false);
    }
    optIns[key] = on;
  }
  return optIns;
}

/**
 * Approve each new resource separately. A declined repo aborts (nothing can
 * continue without it); a declined project clears `projectNumber` and the run
 * continues without a board, so labels are still provisioned.
 *
 * @returns {Promise<boolean>} false only when repo creation is declined.
 */
export async function approveCreation(
  state,
  answers,
  creation,
  confirm = confirmYesNo,
) {
  if (state.flags['dry-run']) return true;
  if (!(await approveNewRepo(state, answers, creation, confirm))) return false;
  await approveNewProject(state, answers, creation, confirm);
  return true;
}

async function approveNewRepo(state, answers, creation, confirm) {
  if (!creation.newRepo) return true;
  const ok = await confirm(
    `Create the new GitHub repo ${answers.owner}/${answers.repo}?`,
    state.interactive,
  );
  if (!ok) {
    Logger.error(
      '[Bootstrap] Repo creation declined — cannot continue without the repo. Exiting.',
    );
  }
  return ok;
}

async function approveNewProject(state, answers, creation, confirm) {
  if (!creation.newProject) return;
  const ok = await confirm(
    `Create the new GitHub Project V2 "${answers.projectNumber}"?`,
    state.interactive,
  );
  if (ok) return;
  answers.projectNumber = '';
  creation.newProject = false;
  Logger.info(
    '[Bootstrap] Project creation declined — skipping the Projects V2 board and continuing.',
  );
}
