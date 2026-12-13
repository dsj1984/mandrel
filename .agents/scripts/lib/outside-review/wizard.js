/**
 * The terminal wizard: asks each question the option registry yields,
 * rendered by its kind alone, and remembers the answers as the next run's
 * defaults. It never asks for, holds or stores a credential.
 */

import fs from 'node:fs';
import { createInterface } from 'node:readline';

import { writeFileAtomic } from '../util/atomic-write.js';
import { answerOf, assignAnswer, questions } from './options.js';

/** Typed at a prompt to drop a remembered default. */
const CLEAR = '-';

/**
 * One line from `io.input`. A closed input rejects rather than hanging.
 *
 * @param {{ input: NodeJS.ReadableStream, output?: { write: (s: string) => void } }} io
 * @param {string} text
 * @returns {Promise<string>}
 */
export function askLine({ input, output }, text) {
  const rl = createInterface({ input, terminal: false });
  output?.write(text);
  return new Promise((resolve, reject) => {
    // Closed inside the handler so a line already buffered behind this one
    // stays in the stream for the next question.
    rl.once('line', (line) => {
      resolve(line);
      rl.close();
    });
    rl.once('close', () =>
      reject(new Error('input closed before an answer was given')),
    );
  });
}

function choiceNote(choice) {
  if (!choice.apiKeyEnv) return '';
  return `  (${choice.apiKeyEnv} ${choice.keyPresent ? 'set' : 'not set'})`;
}

function defaultHint({ kind, default: fallback, required }) {
  if (kind === 'confirm') return fallback ? '[Y/n]' : '[y/N]';
  const empty = Array.isArray(fallback) ? fallback.length === 0 : !fallback;
  if (empty) return required ? '' : '[none]';
  const shown = Array.isArray(fallback) ? fallback.join(' ') : fallback;
  return required ? `[${shown}]` : `[${shown}, ${CLEAR} for none]`;
}

function renderPrompt(question) {
  const lines = ['', question.prompt];
  (question.choices ?? []).forEach((choice, index) => {
    lines.push(`  ${index + 1}) ${choice.value}${choiceNote(choice)}`);
  });
  const hint = defaultHint(question);
  return `${lines.join('\n')}\n${question.flag}${hint && ` ${hint}`}: `;
}

function pickChoice(raw, { kind, choices }) {
  const byNumber = /^\d+$/.test(raw) ? choices[Number(raw) - 1] : undefined;
  const picked = byNumber ?? choices.find((choice) => choice.value === raw);
  if (picked) return { value: picked.value };
  if (kind === 'text') return { value: raw };
  return { error: `pick 1-${choices.length} or type a listed name` };
}

/** Several picks on one line, each a number or a listed name. */
function pickSeveral(raw, question) {
  const words = raw.split(/\s+/);
  if (!question.choices) return { value: words };
  const picks = words.map((word) => pickChoice(word, question));
  const failed = picks.find((pick) => 'error' in pick);
  return failed ?? { value: [...new Set(picks.map((pick) => pick.value))] };
}

const emptyValue = (kind) => (kind === 'multiselect' ? [] : null);

function parseAnswer(raw, question) {
  const { kind, choices, default: fallback, required } = question;
  if (kind === 'confirm') {
    return { value: raw === '' ? Boolean(fallback) : /^y(es)?$/i.test(raw) };
  }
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
  const error = question.validate?.(answer.value) ?? null;
  return error ? { error } : answer;
}

/**
 * Ask one question until its answer parses. `confirm` is true only on an
 * explicit yes.
 *
 * @param {{ input: NodeJS.ReadableStream, output: { write: (s: string) => void } }} io
 * @param {{ flag: string, kind: string, prompt: string, default: unknown,
 *   choices?: Array<{ value: string }>|null, required?: boolean,
 *   validate?: ((value: any) => string|null)|null }} question
 */
export async function askQuestion(io, question) {
  for (;;) {
    const raw = (await askLine(io, renderPrompt(question))).trim();
    const answer = checkedAnswer(raw, question);
    if (!('error' in answer)) return answer.value;
    io.output.write(`  ${answer.error}\n`);
  }
}

function isAnswerShape(kind, value) {
  if (kind === 'multiselect') {
    return (
      Array.isArray(value) && value.every((item) => typeof item === 'string')
    );
  }
  return typeof value === 'string' && value.length > 0;
}

/**
 * The remembered answer as the default, when it is still a valid one: the
 * right shape, among the choices when there are any, and given alongside the
 * same answer to the question it depends on as this run has.
 */
function withRemembered(question, remembered, values) {
  const { id, kind, choices, dependsOn } = question;
  const value = remembered[id];
  const stale =
    dependsOn &&
    JSON.stringify(remembered[dependsOn]) !==
      JSON.stringify(answerOf(values, dependsOn));
  const names = new Set((choices ?? []).map((choice) => choice.value));
  const listed = !choices || [value].flat().every((one) => names.has(one));
  return isAnswerShape(kind, value) && listed && !stale
    ? { ...question, default: value }
    : question;
}

/**
 * Ask every question outside `skip`, writing each answer into `ctx.values`.
 * A consent question is returned unasked: it is asked last, by the caller,
 * once it can show what the answer commits to.
 *
 * @param {{ input: NodeJS.ReadableStream, output: { write: (s: string) => void } }} io
 * @param {import('./options.js').OptionContext} ctx
 * @param {{ skip?: Set<string>, remembered?: Record<string, unknown>,
 *   afterAnswer?: (id: string) => Promise<void> }} [opts] `afterAnswer` runs
 *   once an answer is stored, before the next question is resolved.
 * @returns {Promise<object[]>} the unasked consent questions
 */
export async function askQuestions(
  io,
  ctx,
  { skip, remembered = {}, afterAnswer } = {},
) {
  const held = [];
  for await (const question of questions(ctx, { skip })) {
    if (question.consent) {
      held.push(question);
      continue;
    }
    const asked =
      question.kind === 'confirm'
        ? question
        : withRemembered(question, remembered, ctx.values);
    assignAnswer(ctx.values, question.id, await askQuestion(io, asked));
    await afterAnswer?.(question.id);
  }
  return held;
}

/** @returns {Record<string, unknown>} `{}` when the file is absent or unreadable */
export function readAnswers(file) {
  try {
    const { answers } = JSON.parse(fs.readFileSync(file, 'utf8'));
    return answers && typeof answers === 'object' ? answers : {};
  } catch {
    return {};
  }
}

/**
 * Remember the non-consent answers. Only question ids are written, so
 * nothing outside the registry's question set can reach the file.
 *
 * @param {string} file
 * @param {import('./options.js').OptionContext} ctx
 */
export async function writeAnswers(file, ctx) {
  const answers = {};
  for await (const { id, kind } of questions({ providers: ctx.providers })) {
    if (kind !== 'confirm') answers[id] = answerOf(ctx.values, id);
  }
  writeFileAtomic(file, `${JSON.stringify({ answers }, null, 2)}\n`);
}
