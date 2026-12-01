/**
 * comment-policy.js — the scanner and rules behind `check-comment-policy.js`.
 *
 * The policy (docs/contributing/comment-policy.md): a comment states what the
 * code cannot — a contract, an invariant, a non-obvious reason — once, at the
 * narrowest scope that owns it, and never narrates history. Two ratchets hold
 * it: comment bytes may not exceed {@link COMMENT_RATIO_CEILING} of the
 * payload's script bytes, and no comment may cite a ticket, pull request or
 * decision-record number. The tokenizer and the citation rule are the
 * shipped ones (`.agents/scripts/lib/comment-scan.js`,
 * `.agents/scripts/lib/comment-citations.js`); this arm keeps its own
 * whole-tree, tests-excluded file scope.
 */

import {
  citationPatterns,
  findCitations,
} from '../../.agents/scripts/lib/comment-citations.js';
import {
  extractComments,
  tokenizeComments,
} from '../../.agents/scripts/lib/comment-scan.js';

/**
 * The landed ceiling on comment bytes as a fraction of script bytes. It may
 * only be lowered.
 */
export const COMMENT_RATIO_CEILING = 0.3;

/** Directories whose comments the provenance lint reads. */
export const PROVENANCE_ROOTS = ['.agents/scripts', 'bin', 'lib'];

/** The directory whose comment ratio the ceiling bounds. */
export const RATIO_ROOT = '.agents/scripts';

/** JSDoc tags that form the type surface and must survive a trim. */
const TYPE_TAGS = ['param', 'returns', 'typedef', 'throws'];

/**
 * True when a script file belongs to the scanned surface: JavaScript, not a
 * test, not generated.
 *
 * @param {string} file repo-relative path with forward slashes
 * @returns {boolean}
 */
export function isScannedSource(file) {
  return (
    /\.[cm]?js$/.test(file) &&
    !/(^|\/)__tests__\//.test(file) &&
    !/\.test\.[cm]?js$/.test(file) &&
    !/(^|\/)lib\/generated\//.test(file)
  );
}

/**
 * Comment-free, formatting-free code text: comments removed, whitespace
 * outside literals dropped except where it separates two word characters,
 * and trailing commas dropped — so deleting a comment, and the reflow a
 * formatter applies afterwards, leave the result unchanged. Directive
 * comments (`biome-ignore`, `eslint-`, `@ts-`, `node:coverage`, `c8`,
 * `istanbul`) are kept, because deleting one changes tool behaviour.
 *
 * @param {string} source
 * @returns {string}
 */
export function normalizedCode(source) {
  /** @type {Array<{ literal: boolean, text: string }>} */
  const pieces = [];
  const add = (literal, text) => {
    const last = pieces[pieces.length - 1];
    if (!literal && last && !last.literal) last.text += text;
    else pieces.push({ literal, text });
  };
  for (const part of tokenizeComments(source)) {
    if (part.kind === 'literal') add(true, part.text);
    else if (part.kind === 'code') add(false, part.text);
    else if (isDirectiveComment(part.text)) add(true, part.text.trim());
    else add(false, ' ');
  }
  return pieces
    .map((p) => (p.literal ? p.text : squeeze(p.text)))
    .join('\u0001');
}

/**
 * True for a comment a tool reads: a lint or coverage directive, a type
 * directive, or a license header.
 *
 * @param {string} comment
 * @returns {boolean}
 */
function isDirectiveComment(comment) {
  return /^\/[/*]\s*(?:biome-ignore|eslint-|@ts-|node:coverage|c8 |istanbul |cli-opt-out|test-temp-allow|@license|@preserve)/.test(
    comment,
  );
}

/**
 * Collapse whitespace in a code run: drop it except between two word
 * characters, and drop trailing commas, so a formatter's reflow after a
 * comment deletion leaves the result unchanged.
 *
 * @param {string} code
 * @returns {string}
 */
function squeeze(code) {
  return code
    .replace(/\s+/g, ' ')
    .replace(/([^\w$]) | (?=[^\w$])/g, '$1')
    .replace(/,([)\]}])/g, '$1')
    .trim();
}

/**
 * Comment and total byte counts for one source.
 *
 * @param {string} source
 * @returns {{ total: number, comment: number }}
 */
export function commentBytes(source) {
  const comments = extractComments(source);
  return {
    total: Buffer.byteLength(source),
    comment: comments.reduce((n, c) => n + Buffer.byteLength(c), 0),
  };
}

/**
 * Provenance citations in `source`'s comments, by the shipped rule.
 *
 * @param {string} source
 * @returns {Array<{ line: number, match: string }>}
 */
export function findProvenance(source) {
  return findCitations(source, 'js', { patterns: citationPatterns() });
}

/**
 * The JSDoc type-surface tags in `source`, as a sorted multiset of
 * `@tag name` keys (the name only for `@param` and `@typedef`).
 *
 * @param {string} source
 * @returns {string[]}
 */
export function typeTags(source) {
  const keys = [];
  const tagRe = new RegExp(
    `@(${TYPE_TAGS.join('|')})\\b\\s*(?:\\{[^}]*\\}\\s*)?(\\[?[\\w$.]+)?`,
    'g',
  );
  for (const comment of extractComments(source)) {
    if (!comment.startsWith('/**')) continue;
    for (const m of comment.matchAll(tagRe)) {
      const named = m[1] === 'param' || m[1] === 'typedef';
      keys.push(named ? `@${m[1]} ${m[2] ?? ''}` : `@${m[1]}`);
    }
  }
  return keys.sort();
}
