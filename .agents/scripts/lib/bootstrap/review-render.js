/** The operator-facing review summary and the `--dry-run` plan. */

import { Logger } from '../Logger.js';
import { resolveRepoVisibility } from './github-resources.js';

export function renderAnswerSummary(
  answers,
  creation,
  project,
  gitInitialized,
  visibility,
) {
  const newRepoNote = creation.newRepo
    ? `  will be created as ${visibility}`
    : '';
  const lines = [
    '=== Review choices ===',
    `  Repo owner       ${answers.owner}`,
    `  Username/handle  ${answers.operatorHandle || '(none)'}`,
    `  Repo name        ${answers.repo}${newRepoNote}`,
    `  Base branch      ${answers.baseBranch}`,
    `  Project V2 name  ${project.name}${creation.newProject ? '  will be created' : ''}`,
    `  Project V2 #     ${project.number}`,
    `  Local git        ${gitInitialized ? 'initialized' : 'will be initialized'}`,
  ];
  return lines.join('\n');
}

export function projectNameFor(pn, projects) {
  const match = projects.find((p) => p.value === pn);
  if (!match) return '(unknown)';
  const m = /^(.*)\s+\(#\d+\)$/.exec(match.label);
  return m ? m[1] : match.label;
}

export function renderDryRunPlan(state) {
  const a = state.answers ?? {};
  const c = state.creation ?? {};
  const flagList = Object.entries(state.flags ?? {}).map(([k, v]) =>
    v === true ? k : `${k}=${v}`,
  );
  return [
    '\n=== Dry run — nothing will be changed ===',
    'Values',
    `  owner            ${a.owner ?? '(none)'}`,
    `  operator handle  ${a.operatorHandle ?? '(none)'}`,
    `  repo             ${a.repo ?? '(none)'}`,
    `  base branch      ${a.baseBranch ?? '(none)'}`,
    `  project number   ${a.projectNumber || '(skip)'}`,
    '',
    'Creation',
    `  git init         ${state.gitInitialized ? 'no' : 'yes'}`,
    `  new repo         ${c.newRepo ? `yes (${resolveRepoVisibility(state.flags)})` : 'no'}`,
    `  new project      ${c.newProject ? 'yes' : 'no'}`,
    '',
    'Flags',
    `  ${flagList.length ? flagList.join(', ') : '(none)'}`,
  ].join('\n');
}

/** --dry-run gate: print the plan and halt before any mutation. */
export function dryRunPlan(state) {
  if (!state.flags['dry-run']) return { ok: true, payload: {} };
  Logger.info(
    '[Bootstrap] --dry-run: no files, GitHub settings, or labels will be changed.',
  );
  Logger.info(renderDryRunPlan(state));
  return { ok: false, exit: 0 };
}
