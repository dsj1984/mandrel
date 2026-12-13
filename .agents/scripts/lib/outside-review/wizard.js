/**
 * The terminal wizard: asks each question the option registry yields,
 * rendered by its kind alone, and remembers the answers as the next run's
 * defaults. It never asks for, holds or stores a credential.
 */

import fs from 'node:fs';
import { createInterface } from 'node:readline';

import { writeFileAtomic } from '../util/atomic-write.js';
import { answerOf, assignAnswer, questions } from './options.js';
import { isListed, readTyped, renderPrompt } from './picks.js';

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

/**
 * Ask one question until its answer parses and passes its own rule. A
 * `confirm` takes y or n and nothing else; a long list is narrowed by typing.
 *
 * @param {{ input: NodeJS.ReadableStream, output: { write: (s: string) => void } }} io
 * @param {{ flag: string, kind: string, prompt: string, default: unknown,
 *   choices?: Array<{ value: string }>|null, required?: boolean,
 *   validate?: ((value: any) => string|null)|null }} question
 */
export async function askQuestion(io, question) {
  let asked = question;
  for (;;) {
    const raw = (await askLine(io, renderPrompt(asked))).trim();
    const answer = readTyped(raw, asked);
    if (answer.choices) asked = { ...asked, choices: answer.choices };
    else if ('error' in answer) io.output.write(`  ${answer.error}\n`);
    else return answer.value;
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
 * right shape, among the choices when there are any, passing the question's
 * own rule, and given alongside the same answer to the question it depends
 * on as this run has.
 */
function withRemembered(question, remembered, values) {
  const { id, kind, choices, dependsOn } = question;
  const value = remembered[id];
  const stale =
    dependsOn &&
    JSON.stringify(remembered[dependsOn]) !==
      JSON.stringify(answerOf(values, dependsOn));
  const usable =
    isAnswerShape(kind, value) &&
    isListed(choices, value) &&
    !stale &&
    !question.validate?.(value);
  return usable ? { ...question, default: value } : question;
}

/** A built-in default a strict list does not hold is not offered. */
function withListedDefault(question) {
  const { strict, choices, default: fallback } = question;
  const unlisted =
    strict && choices && fallback !== null && !isListed(choices, fallback);
  return unlisted ? { ...question, default: null } : question;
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
        : withRemembered(withListedDefault(question), remembered, ctx.values);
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
