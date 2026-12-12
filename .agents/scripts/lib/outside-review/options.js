/**
 * The one declaration of every outside-review run input. The entry script
 * parses flags and renders `--help` from it, and a host workflow reads the
 * same rows to ask its questions, so no input is defined twice.
 */

import { parseArgs } from 'node:util';

const EFFORT_LEVELS = Object.freeze([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

export const MODE = 'quick';

const providerNames = ({ providers }) => Object.keys(providers);

/**
 * `kind` is `select | multiselect | text | confirm`. `choices` is a list, a
 * function of `{ providers }`, or absent for free text.
 *
 * @type {ReadonlyArray<{ id: string, flag: string, kind: string,
 *   choices?: readonly string[] | ((ctx: { providers: object }) => string[]),
 *   default: unknown, prompt: string }>}
 */
const OPTIONS = Object.freeze([
  {
    id: 'provider',
    flag: '--provider',
    kind: 'select',
    choices: providerNames,
    default: null,
    prompt: 'Which provider reviews the codebase?',
  },
  {
    id: 'model',
    flag: '--model',
    kind: 'text',
    default: null,
    prompt: "Which model? Leave empty for the provider's default.",
  },
  {
    id: 'baseUrl',
    flag: '--base-url',
    kind: 'text',
    default: null,
    prompt: 'Base URL of an OpenAI-compatible endpoint with no preset.',
  },
  {
    id: 'apiKeyEnv',
    flag: '--api-key-env',
    kind: 'text',
    default: null,
    prompt: 'Name of the environment variable that holds the API key.',
  },
  {
    id: 'scope',
    flag: '--scope',
    kind: 'text',
    default: 'full',
    prompt: '`full` sends the skeleton only; a glob adds matching source.',
  },
  {
    id: 'since',
    flag: '--since',
    kind: 'text',
    default: null,
    prompt: 'Add the source of files changed since this git ref.',
  },
  {
    id: 'exclude',
    flag: '--exclude',
    kind: 'multiselect',
    default: [],
    prompt: 'Globs to keep out of the payload (repeatable).',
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
    choices: providerNames,
    default: null,
    prompt: 'Provider that argues against each finding (optional).',
  },
  {
    id: 'contextTokens',
    flag: '--context-tokens',
    kind: 'text',
    default: null,
    prompt: "Context window in tokens; overrides the preset's.",
  },
  {
    id: 'send',
    flag: '--send',
    kind: 'confirm',
    default: false,
    prompt: 'Send the payload to the provider? Without it the run is dry.',
  },
  {
    id: 'verdicts',
    flag: '--verdicts',
    kind: 'text',
    default: null,
    prompt: 'Host verdicts file; re-renders the report with no network call.',
  },
]);

const PARSE_TYPES = Object.freeze({
  select: { type: 'string' },
  text: { type: 'string' },
  multiselect: { type: 'string', multiple: true },
  confirm: { type: 'boolean' },
});

const flagName = (option) => option.flag.slice(2);

function parseConfig() {
  const options = { 'api-key': { type: 'string' } };
  for (const option of OPTIONS) {
    options[flagName(option)] = PARSE_TYPES[option.kind];
  }
  return options;
}

function choicesOf(option, ctx) {
  return typeof option.choices === 'function'
    ? option.choices(ctx)
    : option.choices;
}

function checkChoice(option, value, ctx) {
  const choices = choicesOf(option, ctx);
  if (value === null || !choices || choices.includes(value)) return;
  throw new Error(
    `${option.flag} must be one of ${choices.join(', ')} (got "${value}")`,
  );
}

/**
 * Strict: an unknown flag throws. `apiKeyGiven` reports a `--api-key` the
 * caller must refuse; its value is never returned.
 *
 * @param {string[]} argv
 * @param {{ providers: object }} ctx
 * @returns {{ values: Record<string, any>, apiKeyGiven: boolean }}
 */
export function parseOptions(argv, ctx) {
  const { values: raw } = parseArgs({
    args: argv,
    options: parseConfig(),
    strict: true,
    allowPositionals: false,
  });
  const values = {};
  for (const option of OPTIONS) {
    const value = raw[flagName(option)] ?? option.default;
    if (option.kind === 'select') checkChoice(option, value, ctx);
    values[option.id] = value;
  }
  return { values, apiKeyGiven: raw['api-key'] !== undefined };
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
