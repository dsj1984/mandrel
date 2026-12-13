/**
 * Reading one answer: how a question and its choices are shown, how a typed
 * line becomes a value, and how a long list is narrowed.
 */

/** Typed at a prompt to drop a remembered default. */
const CLEAR = '-';

/** A list longer than this is searched by typing, never printed whole. */
const MAX_LISTED = 20;

/** A multi-pick is always listed: its answer is several names at once. */
const isLong = (question) =>
  question.kind !== 'multiselect' &&
  (question.choices?.length ?? 0) > MAX_LISTED;

function choiceLines(question) {
  const choices = question.choices ?? [];
  if (isLong(question)) {
    return [`  ${choices.length} choices: type part of a name to narrow them`];
  }
  return choices.map(
    (choice, index) => `  ${index + 1}) ${choice.value}${choiceNote(choice)}`,
  );
}

function choiceNote(choice) {
  if (!choice.apiKeyEnv) return '';
  return `  (${choice.apiKeyEnv} ${choice.keyPresent ? 'set' : 'not set'})`;
}

function pickChoice(raw, question) {
  const { kind, choices, strict } = question;
  // A long list shows no numbers, so a number there is only ever a name.
  const byNumber =
    !isLong(question) && /^\d+$/.test(raw)
      ? choices[Number(raw) - 1]
      : undefined;
  const picked = byNumber ?? choices.find((choice) => choice.value === raw);
  if (picked) return { value: picked.value };
  if (kind === 'text' && !strict) return { value: raw };
  return isLong(question)
    ? { error: 'type a listed name, or part of one to narrow the list' }
    : { error: `pick 1-${choices.length} or type a listed name` };
}

/**
 * Typing into a long list: an exact name is the answer, one match is the
 * answer, several matches become the list to pick from, and none is an
 * error unless the question also takes free text.
 */
function narrow(raw, question) {
  const exact = question.choices.find((choice) => choice.value === raw);
  if (exact) return { value: exact.value };
  const needle = raw.toLowerCase();
  const matches = question.choices.filter((choice) =>
    choice.value.toLowerCase().includes(needle),
  );
  if (matches.length === 1) return { value: matches[0].value };
  if (matches.length > 1) return { choices: matches };
  return question.kind === 'text' && !question.strict
    ? { value: raw }
    : { error: `nothing listed contains "${raw}"` };
}

/** Several picks on one line, each a number or a listed name. */
function pickSeveral(raw, question) {
  const words = raw.split(/\s+/);
  if (!question.choices) return { value: words };
  const picks = words.map((word) => pickChoice(word, question));
  const failed = picks.find((pick) => 'error' in pick);
  return failed ?? { value: [...new Set(picks.map((pick) => pick.value))] };
}

export function isListed(choices, value) {
  if (!choices) return true;
  const names = new Set(choices.map((choice) => choice.value));
  return [value].flat().every((one) => names.has(one));
}

function defaultHint({ kind, default: fallback, required }) {
  if (kind === 'confirm') return fallback ? '[Y/n]' : '[y/N]';
  const empty = Array.isArray(fallback) ? fallback.length === 0 : !fallback;
  if (empty) return required ? '' : '[none]';
  const shown = Array.isArray(fallback) ? fallback.join(' ') : fallback;
  return required ? `[${shown}]` : `[${shown}, ${CLEAR} for none]`;
}

export function renderPrompt(question) {
  const lines = ['', question.prompt, ...choiceLines(question)];
  const hint = defaultHint(question);
  return `${lines.join('\n')}\n${question.flag}${hint && ` ${hint}`}: `;
}

const emptyValue = (kind) => (kind === 'multiselect' ? [] : null);

function parseConfirm(raw, fallback) {
  if (raw === '') return { value: Boolean(fallback) };
  if (/^y(es)?$/i.test(raw)) return { value: true };
  if (/^no?$/i.test(raw)) return { value: false };
  return { error: 'answer y or n' };
}

function parseAnswer(raw, question) {
  const { kind, choices, default: fallback, required } = question;
  if (kind === 'confirm') return parseConfirm(raw, fallback);
  const value = raw === '' ? fallback : raw === CLEAR ? emptyValue(kind) : raw;
  if (value === null || value.length === 0) {
    return required ? { error: 'an answer is required' } : { value };
  }
  if (value !== raw) return { value };
  if (kind === 'multiselect') return pickSeveral(raw, question);
  return choices ? pickChoice(raw, question) : { value: raw };
}

/** The parsed answer, or the error the question's own rule gives it. */
function checkedAnswer(raw, question) {
  const answer = parseAnswer(raw, question);
  if ('error' in answer) return answer;
  const { value } = answer;
  const empty = value === null || value.length === 0;
  const error = empty ? null : (question.validate?.(value) ?? null);
  return error ? { error } : answer;
}

/**
 * One typed line read against `question`: `{ value }`, `{ error }`, or
 * `{ choices }` when it narrowed a long list to several still to pick from.
 */
export function readTyped(raw, question) {
  const typed = raw !== '' && raw !== CLEAR;
  const narrowed = typed && isLong(question) ? narrow(raw, question) : null;
  if (narrowed && !('value' in narrowed)) return narrowed;
  return checkedAnswer(narrowed?.value ?? raw, question);
}
