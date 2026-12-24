/**
 * duplicate-search.js — rank open Stories that overlap what is being planned
 * (word overlap: a triage signal, not semantic search). Pure: the caller owns
 * the open-Story listing.
 */

const STOPWORDS = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'but',
  'by',
  'for',
  'from',
  'has',
  'have',
  'how',
  'if',
  'in',
  'into',
  'is',
  'it',
  'its',
  'me',
  'might',
  'not',
  'of',
  'on',
  'or',
  'our',
  'should',
  'so',
  'than',
  'that',
  'the',
  'their',
  'them',
  'then',
  'there',
  'these',
  'they',
  'this',
  'those',
  'to',
  'we',
  'what',
  'when',
  'which',
  'who',
  'why',
  'will',
  'with',
  'would',
  'you',
  'your',
]);

/**
 * Lower, and unrelated Stories match on shared project vocabulary; measured in
 * ADR `20260610-planning-determinism-dispositions`.
 */
const MIN_SCORE = 0.3;
const MAX_RESULTS_PER_SOURCE = 5;

const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;
/** `##` and deeper: every Story carries the same section headings. */
const SECTION_HEADING_RE = /^#{2,6}[ \t].*$/gm;

/**
 * The words a text is compared by, without the parts no author chose: hidden
 * comments (the plan marker is a hash) and section headings.
 *
 * @returns {Set<string>}
 */
export function tokenize(text) {
  if (!text || typeof text !== 'string') return new Set();
  const tokens = text
    .replace(HTML_COMMENT_RE, '')
    .replace(SECTION_HEADING_RE, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 3 && !STOPWORDS.has(t));
  return new Set(tokens);
}

/**
 * @param {Set<string>} a
 * @param {Set<string>} b
 */
export function overlapScore(a, b) {
  if (!a || !b || a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const tok of a) if (b.has(tok)) intersection += 1;
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/**
 * Plain seed text as a comparable source: its first visible line is its title.
 *
 * @param {string} text
 * @returns {{ title: string, body: string }}
 */
export function seedAsSource(text) {
  const firstLine = text
    .replace(HTML_COMMENT_RE, '')
    .split('\n')
    .find((line) => line.trim() !== '');
  return { title: (firstLine ?? '').replace(/^\s*#+\s*/, ''), body: text };
}

function wordsOf({ title, body }) {
  return { title: tokenize(title), full: tokenize(`${title}\n${body}`) };
}

/**
 * Whole text against whole text, or title against title, whichever is higher:
 * a one-line seed can never score against a whole body.
 */
function similarity(source, story) {
  return Math.max(
    overlapScore(source.full, story.full),
    overlapScore(source.title, story.title),
  );
}

/**
 * Open Stories that resemble any source, best score first. Each source is
 * compared and capped on its own, so one cannot dilute or crowd out another.
 *
 * @param {{
 *   sources: Array<{ title: string, body: string }>,
 *   openStories: Array<{ id: number, title: string, body: string, url: string|null }>,
 *   excludeIds?: Iterable<number>,
 * }} args
 * @returns {Array<{ id: number, title: string, score: number, url: string|null }>}
 */
export function findSimilarOpenStories({
  sources,
  openStories,
  excludeIds = [],
}) {
  const excluded = new Set(excludeIds);
  const candidates = openStories
    .filter((story) => !excluded.has(story.id))
    .map((story) => ({ story, words: wordsOf(story) }));

  const best = new Map();
  for (const source of sources) {
    const words = wordsOf(source);
    const matches = candidates
      .map(({ story, words: storyWords }) => ({
        id: story.id,
        title: story.title,
        score: Number(similarity(words, storyWords).toFixed(4)),
        url: story.url,
      }))
      .filter((match) => match.score >= MIN_SCORE)
      .sort(byScore)
      .slice(0, MAX_RESULTS_PER_SOURCE);
    for (const match of matches) {
      if (match.score > (best.get(match.id)?.score ?? 0)) {
        best.set(match.id, match);
      }
    }
  }
  return [...best.values()].sort(byScore);
}

function byScore(a, b) {
  return b.score - a.score || a.id - b.id;
}
