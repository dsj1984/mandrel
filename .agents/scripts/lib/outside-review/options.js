/**
 * The one declaration of every outside-review run input. The entry script
 * parses flags and renders `--help` from it, and a host workflow reads the
 * same rows to ask its questions, so no input is defined twice.
 */

import { parseArgs } from 'node:util';

/** The scope that selects every file; any other scope is a glob. */
export const WHOLE_TREE = 'full';

const EFFORT_LEVELS = Object.freeze([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

/** `quick` sends one call; the other two review full source in partitions. */
export const QUICK_MODE = 'quick';
export const FLEET_MODE = 'fleet';
const MODES = Object.freeze([QUICK_MODE, 'standard', FLEET_MODE]);

const partitioned = (values) => values.mode !== QUICK_MODE;

/** `fleet` reviews with two or more providers; the other modes with one. */
function providerCount(names, { mode }) {
  const count = new Set(names).size;
  if (mode === FLEET_MODE) {
    return count < 2
      ? `\`fleet\` needs two or more providers (got ${count})`
      : null;
  }
  return count > 1 ? `\`${mode}\` takes one provider (got ${count})` : null;
}

/** Why `value` is not a whole number of 1 or more, or `null`. */
export function wholeNumberError(value) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 1
    ? null
    : `takes a whole number of 1 or more (got "${value}")`;
}

const unmatched = (globs, { countMatches }) =>
  countMatches ? globs.filter((glob) => countMatches(glob) === 0) : [];

function scopeError(scope, _values, ctx) {
  if (scope === WHOLE_TREE || unmatched([scope], ctx).length === 0) return null;
  return `"${scope}" matches no file that can be sent; \`full\` reviews the whole tree`;
}

/** Each glob must match a file, and together they must leave the scope one. */
const emptiesScope = (globs, scope, { countMatches }) =>
  Boolean(countMatches) &&
  scope !== WHOLE_TREE &&
  countMatches(scope, globs) === 0;

function excludeError(globs, { scope }, ctx) {
  const none = unmatched(globs, ctx);
  if (none.length > 0)
    return `matches no file that can be sent: ${none.join(', ')}`;
  return emptiesScope(globs, scope, ctx)
    ? `would exclude every file --scope "${scope}" selects`
    : null;
}

const sinceError = (ref, _values, { refExists }) =>
  refExists && !refExists(ref) ? `"${ref}" is not a git ref here` : null;

const storedRuns = ({ listRuns }) =>
  listRuns ? listRuns().map((value) => ({ value })) : null;

const providerChoices = ({ providers, env = {} }) =>
  Object.entries(providers).map(([value, preset]) => ({
    value,
    apiKeyEnv: preset.apiKeyEnv,
    keyPresent: Boolean(env[preset.apiKeyEnv]),
  }));

/**
 * @typedef {{ providers: object, env?: Record<string, string|undefined>,
 *   values?: Record<string, any>,
 *   countMatches?: (glob: string, exclude?: string[]) => number,
 *   refExists?: (ref: string) => boolean, listRuns?: () => string[],
 *   listModels?: () => Promise<Array<{ value: string }>|null>,
 *   suggestBudget?: () => number|null }} OptionContext
 *   `values` holds the answers so far; the three repository probes are
 *   absent where there is no checkout to ask; `listModels` is absent offline, and
 *   `suggestBudget` wherever the payload has not been measured.
 */

/**
 * `kind` is `select | multiselect | text | confirm`. `choices` is a list or
 * a function of the context (it may be async), absent for free text; a
 * `text` option with choices also takes a value outside them. `default` may
 * be a function of the context: a suggestion to the operator that flag
 * parsing ignores. `flagOnly` keeps an option out of the question set, and
 * `required` says whether a run cannot start without it. `dependsOn` names
 * the option an answer is only meaningful together with. `listAs` lets the
 * flag repeat: the option keeps the first value and the named key holds all,
 * and it is asked as a multi-pick. `appliesWhen` says, from the answers so
 * far and the context, whether the option is asked at all. `validate`
 * returns why an answer cannot stand, or `null`. `strict` takes only a
 * listed choice whenever there is a list, and `requiredWhenListed` then
 * makes an answer required. `consent` marks the one answer asked last, once
 * the caller can show what it commits to.
 *
 * @type {ReadonlyArray<{ id: string, flag: string, kind: string,
 *   choices?: readonly string[] | ((ctx: OptionContext) => any),
 *   default: unknown, prompt: string, flagOnly?: boolean, dependsOn?: string,
 *   listAs?: string, consent?: boolean,
 *   appliesWhen?: (values: Record<string, any>) => boolean,
 *   validate?: (value: any, values: Record<string, any>) => string|null,
 *   required?: (values: Record<string, any>) => boolean }>}
 */
const OPTIONS = Object.freeze([
  {
    id: 'mode',
    flag: '--mode',
    kind: 'select',
    choices: MODES,
    default: QUICK_MODE,
    prompt:
      '`quick` reviews the skeleton in one call; `standard` reviews full source in partitions; `fleet` does that with several providers.',
  },
  {
    id: 'provider',
    flag: '--provider',
    kind: 'select',
    choices: providerChoices,
    default: null,
    listAs: 'providers',
    dependsOn: 'mode',
    validate: providerCount,
    prompt:
      'Which provider reviews the codebase? `fleet` takes two or more (the flag repeats); the other modes take one.',
    required: (values) => !values.baseUrl && !values.verdicts,
  },
  {
    id: 'model',
    flag: '--model',
    kind: 'text',
    strict: true,
    requiredWhenListed: true,
    choices: ({ listModels }) => listModels?.() ?? null,
    default: ({ providers, values }) =>
      providers[values?.provider]?.defaultModel ?? null,
    dependsOn: 'provider',
    prompt: "Which model? Leave empty for the provider's default.",
  },
  {
    id: 'baseUrl',
    flag: '--base-url',
    kind: 'text',
    default: null,
    flagOnly: true,
    prompt: 'Base URL of an OpenAI-compatible endpoint with no preset.',
  },
  {
    id: 'apiKeyEnv',
    flag: '--api-key-env',
    kind: 'text',
    default: null,
    flagOnly: true,
    prompt: 'Name of the environment variable that holds the API key.',
  },
  {
    id: 'scope',
    flag: '--scope',
    kind: 'text',
    default: WHOLE_TREE,
    required: () => true,
    validate: scopeError,
    prompt:
      '`full`, or a glob of the files to send in full (it must match a tracked file).',
  },
  {
    id: 'since',
    flag: '--since',
    kind: 'text',
    default: null,
    validate: sinceError,
    prompt: 'Add the source of files changed since this git ref.',
  },
  {
    id: 'exclude',
    flag: '--exclude',
    kind: 'multiselect',
    default: [],
    validate: excludeError,
    prompt:
      'Globs to keep out of the payload (repeatable; each must match a tracked file).',
  },
  {
    id: 'effort',
    flag: '--effort',
    kind: 'select',
    choices: EFFORT_LEVELS,
    default: null,
    prompt: 'Reasoning effort; omitted from the request when unset.',
  },
  {
    id: 'challengeProvider',
    flag: '--challenge-provider',
    kind: 'select',
    choices: providerChoices,
    default: null,
    dependsOn: 'mode',
    appliesWhen: (values) => values.mode !== FLEET_MODE,
    prompt:
      'Provider that argues against each finding (optional; `fleet` providers challenge each other).',
  },
  {
    id: 'byDimension',
    flag: '--by-dimension',
    kind: 'confirm',
    default: false,
    dependsOn: 'mode',
    appliesWhen: partitioned,
    prompt:
      'One reviewer call per charter dimension: five times the reviewer calls.',
  },
  {
    id: 'budgetTokens',
    flag: '--budget-tokens',
    kind: 'text',
    default: ({ suggestBudget }) => suggestBudget?.() ?? null,
    dependsOn: 'mode',
    appliesWhen: partitioned,
    validate: wholeNumberError,
    prompt:
      'Most tokens a `standard` or `fleet` run may spend; neither sends without it.',
    required: (values) => values.mode !== QUICK_MODE && values.send === true,
  },
  {
    id: 'concurrency',
    flag: '--concurrency',
    kind: 'text',
    default: '4',
    dependsOn: 'mode',
    appliesWhen: partitioned,
    validate: wholeNumberError,
    prompt: 'Calls in flight per provider in `standard` and `fleet`.',
  },
  {
    id: 'resume',
    flag: '--resume',
    kind: 'text',
    default: null,
    dependsOn: 'mode',
    strict: true,
    choices: storedRuns,
    appliesWhen: (values, ctx) =>
      partitioned(values) && storedRuns(ctx)?.length !== 0,
    prompt:
      'Run id to resume: its stored replies are reused, not re-requested.',
  },
  {
    id: 'contextTokens',
    flag: '--context-tokens',
    kind: 'text',
    default: null,
    flagOnly: true,
    prompt: "Context window in tokens; overrides the preset's.",
  },
  {
    id: 'send',
    flag: '--send',
    kind: 'confirm',
    default: false,
    consent: true,
    prompt: 'Send the payload to the provider? Without it the run is dry.',
  },
  {
    id: 'verdicts',
    flag: '--verdicts',
    kind: 'text',
    default: null,
    flagOnly: true,
    prompt: 'Host verdicts file; re-renders the report with no network call.',
  },
  {
    id: 'apiKeyStdin',
    flag: '--api-key-stdin',
    kind: 'confirm',
    default: false,
    flagOnly: true,
    prompt:
      'Read the API key as one line from stdin; every other input must be a flag.',
  },
  {
    id: 'questions',
    flag: '--questions',
    kind: 'confirm',
    default: false,
    flagOnly: true,
    prompt: 'Print the question set as JSON and exit; asks and sends nothing.',
  },
]);

const PARSE_TYPES = Object.freeze({
  select: { type: 'string' },
  text: { type: 'string' },
  multiselect: { type: 'string', multiple: true },
  confirm: { type: 'boolean' },
});

const flagName = (option) => option.flag.slice(2);

const parseType = (option) =>
  option.listAs ? PARSE_TYPES.multiselect : PARSE_TYPES[option.kind];

function parseConfig() {
  const options = { 'api-key': { type: 'string' } };
  for (const option of OPTIONS) options[flagName(option)] = parseType(option);
  return options;
}

const asChoice = (choice) =>
  typeof choice === 'string' ? { value: choice } : choice;

/** @returns {Array<{ value: string }>|null|Promise<Array<{ value: string }>|null>} */
function choicesOf(option, ctx) {
  const choices =
    typeof option.choices === 'function' ? option.choices(ctx) : option.choices;
  return Array.isArray(choices) ? choices.map(asChoice) : (choices ?? null);
}

function checkChoice(option, value, ctx) {
  const names = choicesOf(option, ctx).map((choice) => choice.value);
  if (value === null || names.includes(value)) return;
  throw new Error(
    `${option.flag} must be one of ${names.join(', ')} (got "${value}")`,
  );
}

const staticDefault = (option) =>
  typeof option.default === 'function' ? null : option.default;

function checkChoices(option, value, ctx) {
  if (option.kind !== 'select') return;
  for (const one of [value].flat()) checkChoice(option, one, ctx);
}

const byId = (id) => OPTIONS.find((option) => option.id === id);

/** Write one answer into `values`, as flag parsing would have. */
export function assignAnswer(values, id, value) {
  assignValue(values, byId(id), value);
}

/** The whole answer to `id`: every value of a repeatable option. */
export function answerOf(values, id) {
  return values[byId(id)?.listAs ?? id];
}

/** Under `listAs` the option keeps the first value given and the key all. */
function assignValue(values, option, value) {
  if (!option.listAs) {
    values[option.id] = value;
    return;
  }
  const all = [value].flat().filter(Boolean);
  values[option.id] = all[0] ?? null;
  values[option.listAs] = all;
}

/**
 * Strict: an unknown flag throws. `apiKeyGiven` reports a `--api-key` the
 * caller must refuse; its value is never returned. `supplied` holds the id
 * of every option the command line set.
 *
 * @param {string[]} argv
 * @param {OptionContext} ctx
 * @returns {{ values: Record<string, any>, supplied: Set<string>,
 *   apiKeyGiven: boolean }}
 */
export function parseOptions(argv, ctx) {
  const { values: raw } = parseArgs({
    args: argv,
    options: parseConfig(),
    strict: true,
    allowPositionals: false,
  });
  const values = {};
  const supplied = new Set();
  for (const option of OPTIONS) {
    const given = raw[flagName(option)];
    if (given !== undefined) supplied.add(option.id);
    const value = given ?? staticDefault(option);
    checkChoices(option, value, ctx);
    assignValue(values, option, value);
  }
  return { values, supplied, apiKeyGiven: raw['api-key'] !== undefined };
}

/** @returns {string[]} the flag of each required option `values` lacks */
export function missingRequired(values) {
  return OPTIONS.filter(
    (option) => option.required?.(values) && values[option.id] === null,
  ).map((option) => option.flag);
}

const isAsked = (option, ctx, skip) =>
  !option.flagOnly &&
  !skip.has(option.id) &&
  !(ctx.values && option.appliesWhen?.(ctx.values, ctx) === false);

const defaultOf = (option, ctx) =>
  typeof option.default === 'function' ? option.default(ctx) : option.default;

const validatorOf = (option, ctx) =>
  option.validate
    ? (value) => option.validate(value, ctx.values ?? {}, ctx)
    : null;

/** A list that came back empty is no list: the question is free text. */
async function listOf(option, ctx) {
  const resolved = await choicesOf(option, ctx);
  return resolved?.length ? resolved : null;
}

const isRequired = (option, choices, ctx) =>
  Boolean(option.requiredWhenListed && choices) ||
  Boolean(option.required?.(ctx.values ?? {}));

async function toQuestion(option, ctx) {
  const choices = await listOf(option, ctx);
  return {
    id: option.id,
    flag: option.flag,
    kind: option.listAs ? 'multiselect' : option.kind,
    consent: Boolean(option.consent),
    validate: validatorOf(option, ctx),
    prompt: option.prompt,
    choices,
    strict: Boolean(option.strict),
    default: defaultOf(option, ctx),
    required: isRequired(option, choices, ctx),
    dependsOn: option.dependsOn ?? null,
  };
}

/**
 * The question set, one option at a time, so a question resolved later sees
 * the answers `ctx.values` gained meanwhile. Options in `skip` are never
 * resolved, nor is one that does not apply to those answers; with no
 * answers at all every question is listed.
 *
 * @param {OptionContext} ctx
 * @param {{ skip?: Set<string> }} [opts]
 * @returns {AsyncGenerator<{ id: string, flag: string, kind: string,
 *   prompt: string, choices: Array<{ value: string }>|null, default: unknown,
 *   required: boolean, dependsOn: string|null, consent: boolean,
 *   validate: ((value: any) => string|null)|null }>}
 */
export async function* questions(ctx, { skip = new Set() } = {}) {
  for (const option of OPTIONS) {
    if (isAsked(option, ctx, skip)) yield await toQuestion(option, ctx);
  }
}

const VALUE_HINT = Object.freeze({
  select: ' <name>',
  text: ' <value>',
  multiselect: ' <glob>',
  confirm: '',
});

/** `[flag, description]` rows for the `--help` block. */
export function usageFlags() {
  return OPTIONS.map((option) => [
    `${option.flag}${VALUE_HINT[option.kind]}`,
    option.prompt,
  ]);
}
