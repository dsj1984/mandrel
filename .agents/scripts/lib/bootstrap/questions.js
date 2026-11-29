/**
 * The Step 3 question list and the git-inferred defaults accepted without a
 * prompt. The repo / project listers are injected so the entry script owns
 * the `gh` binding.
 */

export function bareRepoName(slug) {
  const slash = slug.indexOf('/');
  return slash === -1 ? slug : slug.slice(slash + 1);
}

/**
 * Strip one leading `@`: the starter template's `@[USERNAME]` would otherwise
 * seed `@@foo`, and the flag/env paths bypass the interactive validator.
 *
 * @param {string|undefined|null} handle
 * @returns {string|undefined|null} the input with a single leading `@` removed
 */
export function normalizeHandleAnswer(handle) {
  if (typeof handle !== 'string') return handle;
  return handle.replace(/^@/, '');
}

/** Resolve the GitHub owner for the pickers: flag → env → inferred default. */
export function resolveOwnerForPicker(defaults, flags, env = process.env) {
  if (typeof flags?.owner === 'string' && flags.owner.length > 0) {
    return flags.owner;
  }
  if (typeof env?.GH_OWNER === 'string' && env.GH_OWNER.length > 0) {
    return env.GH_OWNER;
  }
  if (typeof defaults?.owner === 'string' && defaults.owner.length > 0) {
    return defaults.owner;
  }
  return null;
}

/** A stored number first, so a re-run never reads as a new board. */
function projectDefault(defaults, flags, opts) {
  if (defaults.projectNumber) return defaults.projectNumber;
  const interactive = opts.interactive ?? !flags?.['assume-yes'];
  return interactive ? defaults.repo : null;
}

const OWNER_QUESTION = Object.freeze({
  key: 'owner',
  flag: 'owner',
  env: 'GH_OWNER',
  message: '\n\nGitHub repo owner',
  validate: (v) =>
    /^[A-Za-z0-9][A-Za-z0-9-]*$/.test(v) ? null : 'Invalid GitHub owner',
});

const HANDLE_QUESTION = Object.freeze({
  key: 'operatorHandle',
  flag: 'operator-handle',
  env: 'GH_OPERATOR_HANDLE',
  message: 'GitHub username/handle without preceding@ (default: same as owner)',
  required: false,
  validate: (v) =>
    v.length === 0 || /^[A-Za-z0-9-]+$/.test(v)
      ? null
      : 'Invalid GitHub handle',
});

const BASE_BRANCH_QUESTION = Object.freeze({
  key: 'baseBranch',
  flag: 'base-branch',
  env: 'GH_BASE_BRANCH',
  message: 'Base branch',
  required: true,
  validate: (v) => (v.length > 0 ? null : 'Base branch is required'),
});

/**
 * A picker over a pre-fetched list, falling back to a live fetch keyed off
 * the typed `answers.owner` when the owner was unknown up front.
 *
 * @param {string[]|undefined} prefetched
 * @param {(answers: object) => string|null} pickerOwner
 * @param {(owner: string) => Array<unknown>} fetchFor
 */
function pickerOver(prefetched, pickerOwner, fetchFor) {
  return {
    list: (answers) => {
      if (Array.isArray(prefetched) && prefetched.length > 0) return prefetched;
      const o = pickerOwner(answers);
      return o ? fetchFor(o) : [];
    },
  };
}

function repoQuestion(defaults, required, picker) {
  return {
    key: 'repo',
    flag: 'repo',
    env: 'GH_REPO',
    message: 'New GitHub repo name',
    pickerMessage:
      'GitHub repo name  - Select existing or press ENTER to create',
    default: defaults.repo,
    required,
    picker,
    validate: (v) =>
      /^[A-Za-z0-9._-]+$/.test(v) ? null : 'Invalid GitHub repo name',
  };
}

function projectQuestion(defaultValue, picker) {
  return {
    key: 'projectNumber',
    flag: 'project-number',
    env: 'GH_PROJECT_NUMBER',
    skipFlag: 'no-project',
    message: 'New GitHub Project V2 name',
    pickerMessage:
      'GitHub Project V2 name  - Select existing or press ENTER to create',
    default: defaultValue,
    required: false,
    picker,
    // Blank (skip), an existing number, or a new project name.
    validate: (v) =>
      v.length === 0 || /^\d+$/.test(v) || /^[A-Za-z0-9 ._-]+$/.test(v)
        ? null
        : 'Invalid project name',
  };
}

/**
 * The Step 3 question list. `opts.interactive` (default: no `--assume-yes`)
 * picks the project default: a non-interactive run never creates a board
 * from the repo name — only a stored number or an explicit value selects one.
 *
 * @param {{ defaults: object, flags: object, env: object, lists: object,
 *   opts: object, listers: { listRepos: Function, listProjects: Function } }} args
 * @returns {Array<object>}
 */
export function buildQuestionList({
  defaults,
  flags,
  env,
  lists,
  opts,
  listers,
}) {
  const owner = resolveOwnerForPicker(defaults, flags, env);
  const pickerOwner = (answers) => answers?.owner || owner;
  // owner/repo are optional under --skip-github, so a remote-less folder can
  // still be configured non-interactively.
  const required = !flags?.['skip-github'];
  const repoPicker = pickerOver(lists.reposList, pickerOwner, (o) =>
    listers.listRepos({ owner: o }).map(bareRepoName),
  );
  const projectPicker = pickerOver(lists.projectsList, pickerOwner, (o) =>
    listers.listProjects({ owner: o }),
  );
  return [
    { ...OWNER_QUESTION, default: defaults.owner, required },
    { ...HANDLE_QUESTION, default: defaults.owner },
    repoQuestion(defaults, required, repoPicker),
    { ...BASE_BRANCH_QUESTION, default: defaults.baseBranch || 'main' },
    projectQuestion(projectDefault(defaults, flags, opts), projectPicker),
  ];
}

const INFERRED_KEYS = Object.freeze([
  'owner',
  'repo',
  'baseBranch',
  'operatorHandle',
]);
const FLAG_BY_KEY = Object.freeze({
  owner: 'owner',
  repo: 'repo',
  baseBranch: 'base-branch',
  operatorHandle: 'operator-handle',
});
const ENV_BY_KEY = Object.freeze({
  owner: 'GH_OWNER',
  repo: 'GH_REPO',
  baseBranch: 'GH_BASE_BRANCH',
  operatorHandle: 'GH_OPERATOR_HANDLE',
});

/** Keys whose git-inferred default is accepted without prompting. */
export function resolveSilentAccept(defaults, flags, env = process.env) {
  const out = [];
  for (const key of INFERRED_KEYS) {
    const value = defaults?.[key];
    if (typeof value !== 'string' || value.length === 0) continue;
    if (typeof flags?.[FLAG_BY_KEY[key]] === 'string') continue;
    if (typeof env?.[ENV_BY_KEY[key]] === 'string') continue;
    out.push(key);
  }
  return out;
}
