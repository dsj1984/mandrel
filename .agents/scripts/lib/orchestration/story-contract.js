/**
 * The Story body lists a delivery is judged against (`acceptance[]`,
 * `verify[]`), and the `verify[]` waivers the branch's commits declare.
 */

import { rethrowPrimaryLimit } from '../gh-rate-limit.js';
import { gitSpawn } from '../git-utils.js';
import { parse as parseStoryBody } from '../story-body/story-body.js';
import { isLightReceipt } from './light-suitability.js';
import {
  classifyVerifyEntries,
  normalizeVerifyCommand,
} from './verify-credit.js';

/**
 * @typedef {{ acceptance: string[], verify: string[], light: boolean, title?: string }} StoryContract
 *   `light` marks a receipt the light path opened.
 * @typedef {{ command: string, reason: string }} VerifyWaiver
 */

/**
 * @param {{ storyId: number|string, provider: object|(() => object) }} args
 *   A thunk lets a provider that fails to build read as an unreadable body.
 * @returns {Promise<StoryContract|null>} `null` when the body cannot be read.
 *   Rejects on a used-up GitHub limit, which names when to ask again.
 */
export async function readStoryContract({ storyId, provider }) {
  try {
    const resolved = typeof provider === 'function' ? provider() : provider;
    const ticket = await resolved.getTicket(Number(storyId));
    if (typeof ticket?.body !== 'string') return null;
    const { acceptance, verify } = parseStoryBody(ticket.body).body;
    return {
      acceptance: acceptance ?? [],
      verify: verify ?? [],
      light: isLightReceipt(ticket.body),
      title: ticket.title,
    };
  } catch (err) {
    rethrowPrimaryLimit(err);
    return null;
  }
}

/** The line and its indented continuations: commitlint caps a line at 100. */
const WAIVER_LINE = /^Verify-waiver:[ \t]*(.*(?:\r?\n[ \t]+\S.*)*)/gim;
/** A typeset dash only: ` -- ` and ` - ` can be part of a command. */
const SEPARATED_REASON = /^\s+[—–]\s+(\S.*)$/;

function matchWaiver(text, commands) {
  const plain = text.replace(/`/g, '').replace(/\s+/g, ' ').trim();
  for (const command of commands) {
    const bare = command.replace(/`/g, '');
    if (!plain.startsWith(bare)) continue;
    const reason = SEPARATED_REASON.exec(plain.slice(bare.length))?.[1];
    if (reason) return { command, reason };
  }
  return null;
}

/**
 * Each `Verify-waiver: <command> — <reason>` line of a `<base>..<head>`
 * commit message that names one of `entries`; one without a reason waives
 * nothing, and an unreadable log waives nothing.
 *
 * @param {{ cwd: string, base: string, head: string, entries: string[],
 *   git?: typeof gitSpawn }} args
 * @returns {VerifyWaiver[]}
 */
export function readVerifyWaivers({
  cwd,
  base,
  head,
  entries,
  git = gitSpawn,
}) {
  const commands = entries.map(normalizeVerifyCommand);
  if (commands.length === 0) return [];
  let log;
  try {
    const res = git(cwd, 'log', '--format=%B', `${base}..${head}`);
    log = res?.status === 0 ? String(res.stdout ?? '') : '';
  } catch {
    return [];
  }
  const waivers = new Map();
  for (const [, text] of log.matchAll(WAIVER_LINE)) {
    const waiver = matchWaiver(text, commands);
    if (waiver) waivers.set(waiver.command, waiver);
  }
  return [...waivers.values()];
}

/**
 * `runReview` given what to judge beside the bugs. `contract` is the caller's
 * read of the Story body, `null` for an unreadable one; `undefined` reads it
 * through the review's provider. An unreadable body is a warning, not a stop.
 *
 * @param {(opts: object) => Promise<object>} runReview
 * @param {{ contract?: StoryContract|null, deferPost: boolean,
 *   progress: (tag: string, msg: string) => void }} input
 */
export function judgingAcceptance(
  runReview,
  { contract, deferPost, progress },
) {
  return async (opts) => {
    const { ticketId: storyId, provider } = opts;
    const story =
      contract === undefined
        ? await readStoryContract({ storyId, provider })
        : contract;
    if (!story) {
      progress(
        'REVIEW',
        `⚠️ Story #${storyId}'s body could not be read; its acceptance[] is not judged.`,
      );
    }
    return runReview({
      ...opts,
      deferPost,
      acceptance: {
        criteria: story?.acceptance ?? null,
        waivers: readVerifyWaivers({
          cwd: opts.cwd,
          base: opts.baseRef,
          head: opts.headRef,
          entries: classifyVerifyEntries(story?.verify).scoped,
          git: opts.gitSpawnFn,
        }),
      },
    });
  };
}
