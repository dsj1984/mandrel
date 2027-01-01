/** Lifts declared git trailers from already-read branch commits; no spawn. */

import { getPullRequestDelivery } from '../../../config/pull-request.js';
import { Logger } from '../../../Logger.js';

const TRAILER_LINE = /^(BREAKING CHANGE|[A-Za-z][A-Za-z0-9-]*)\s*:\s*(.*)$/;
const BREAKING_KEY = /^BREAKING[ -]CHANGE$/;

/**
 * A paragraph's `[key, value]` pairs with folded values joined, or null when
 * any line is neither a trailer nor a continuation. A breaking note may wrap
 * unindented, as Conventional Commits allows.
 */
function foldTrailers(paragraph) {
  const pairs = [];
  for (const line of paragraph.split('\n')) {
    const match = TRAILER_LINE.exec(line);
    const open = pairs.at(-1);
    if (match) {
      pairs.push([match[1], match[2].trim()]);
    } else if (open && (/^\s/.test(line) || BREAKING_KEY.test(open[0]))) {
      open[1] = `${open[1]} ${line.trim()}`.trim();
    } else {
      return null;
    }
  }
  return pairs;
}

/** The trailing run of all-trailer paragraphs, keyed lower-case. */
function parseTrailers(message) {
  const body = message
    .trim()
    .split(/\n\s*\n/)
    .slice(1);
  const folded = body.map(foldTrailers);
  const run = folded.slice(folded.lastIndexOf(null) + 1).flat();
  return new Map(
    run
      .filter(([, value]) => value)
      .map(([key, value]) => [key.toLowerCase(), value]),
  );
}

/** Whether a line below the subject opens with `<key>:`. */
function mentionsKey(message, key) {
  return message
    .trim()
    .split('\n')
    .slice(1)
    .some((line) => TRAILER_LINE.exec(line)?.[1].toLowerCase() === key);
}

/**
 * The last liftable value per declared key, led by a blank separator. A
 * newer commit whose value could not be lifted is warned about by subject; a
 * key on no commit is logged, never invented.
 */
export function liftTrailers({ commitMessages, config, logger = Logger }) {
  const parsed = commitMessages.map(parseTrailers);
  const lines = [];
  for (const key of getPullRequestDelivery(config).bodyTrailers) {
    const id = key.toLowerCase();
    const carrier = parsed.findLastIndex((t) => t.has(id));
    const missed = commitMessages
      .slice(carrier + 1)
      .filter((message) => mentionsKey(message, id))
      .map((message) => `"${message.trim().split('\n')[0]}"`);
    if (carrier >= 0) lines.push(`${key}: ${parsed[carrier].get(id)}`);
    if (missed.length > 0) {
      logger.warn(
        `[normalize-pr-title] declared trailer "${key}" was not copied to the PR body from commit ${missed.join(', ')}: it must sit in the closing paragraphs made only of trailers, on one line or with its continuation lines indented.`,
      );
    } else if (carrier < 0) {
      logger.info(
        `[normalize-pr-title] declared trailer "${key}" is on no branch commit; the PR body omits it.`,
      );
    }
  }
  return lines.length > 0 ? ['', ...lines] : [];
}
