/**
 * comment-citations.js — the comment-citation rule, stated once: the
 * patterns, the file scope (test files included), the `shortcut:` exemption,
 * the review-prompt clause, and the diff scan `check-comment-citations.js`
 * and the review pipeline both run.
 *
 * A block — one `/* … *\/` or `<!-- -->` span, or a run of line comments on
 * consecutive lines — is matched as one text with its markers stripped, so a citation
 * wrapped across two lines is still one citation.
 */

import { tokenizeComments } from './comment-scan.js';
import {
  tokenizeAstro,
  tokenizeCss,
  tokenizeSql,
  UnscannableError,
} from './comment-scan-languages.js';
import { clip, readAddedLines } from './git-added-lines.js';
import { gitSpawn } from './git-utils.js';
import { generatedPaths } from './orchestration/review-providers/generated-diff.js';

const JS_FILE = /\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/;
const HASH_FILE = /\.(?:sh|bash|py|rb|ya?ml|toml)$/;

/**
 * The scope the reviewer prompt and the checker share: every changed file in
 * a scanned language, test files included; generated paths are dropped by
 * the scan.
 */
const COMMENT_CITATION_SCOPE = Object.freeze({
  includesTests: true,
  languages: Object.freeze({
    js: JS_FILE,
    hash: HASH_FILE,
    feature: /\.feature$/,
    sql: /\.sql$/,
    css: /\.css$/,
    astro: /\.astro$/,
  }),
});

/**
 * The framework prompt's comment rules. The citation clause names no file
 * scope, matching {@link COMMENT_CITATION_SCOPE}: test files included. It is
 * left out when the installed checker owns the rule at the reviewed head.
 */
export function commentRulesSentence(citationsOwned) {
  return citationsOwned
    ? 'A comment this diff adds that names a file this diff deletes is a finding.'
    : 'A comment this diff adds that cites a Story, PR or issue number ' +
        'outside a `shortcut:` trigger, or that names a file this diff ' +
        'deletes, is a finding.';
}

const BUILT_IN_PATTERNS = [
  /\b(?:story|stories|epics?|issues?|prs?|pull requests?)\s*#\d+/gi,
  /\b(?:Story|Stories|Epic|Issue|PR|Pull request)\s+\d+\b/g,
  /\b[\w.-]+\/[\w.-]+#\d+\b/g,
  /\bADR[ -]?\d{6,}/g,
  /(?<![\w&/#])#\d{2,}\b/g,
];

/**
 * @returns {'js'|'hash'|'feature'|'sql'|'css'|'astro'|null} the comment
 *   syntax the scan reads, or null.
 */
export function scanKind(file) {
  const languages = Object.entries(COMMENT_CITATION_SCOPE.languages);
  return languages.find(([, re]) => re.test(file))?.[0] ?? null;
}

/**
 * @param {string[]} [externalIds] regex sources for project-specific ids.
 * @returns {RegExp[]} throws on a source that does not compile.
 */
export function citationPatterns(externalIds = []) {
  return [
    ...BUILT_IN_PATTERNS,
    ...externalIds.map((src) => new RegExp(String(src), 'gu')),
  ];
}

/** Matches in `text`, earliest first, overlapping ones dropped. */
function matchesIn(text, patterns) {
  const hits = [];
  for (const re of patterns) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) {
      hits.push({ index: m.index, end: m.index + m[0].length, match: m[0] });
    }
  }
  hits.sort((a, b) => a.index - b.index || b.end - a.end);
  const kept = [];
  for (const h of hits) {
    const last = kept[kept.length - 1];
    if (!last || h.index >= last.end) kept.push(h);
  }
  return kept;
}

const LINE_MARKER = /^(?:\/\/+|--+)/;

function commentLines(text, firstLine) {
  const line = LINE_MARKER.test(text);
  return text.split('\n').map((raw, k) => ({
    line: firstLine + k,
    raw,
    text: line
      ? raw.replace(LINE_MARKER, '')
      : raw
          .replace(/^\s*(?:\/\*+|<!--)/, '')
          .replace(/(?:\*+\/|-->)\s*$/, '')
          .replace(/^\s*\*(?!\/)/, ''),
  }));
}

/** A whitespace run holding exactly one line break joins two line comments. */
const ADJACENT = /^[ \t]*\r?\n[ \t]*$/;

function tokenBlocks(parts) {
  const blocks = [];
  let line = 1;
  let joinable = false;
  let gap = '';
  for (const part of parts) {
    if (part.kind === 'comment') {
      const lines = commentLines(part.text, line);
      const isLine = LINE_MARKER.test(part.text);
      if (isLine && joinable && ADJACENT.test(gap)) {
        blocks[blocks.length - 1].push(...lines);
      } else blocks.push(lines);
      joinable = isLine;
      gap = '';
    } else if (part.kind === 'code') {
      gap += part.text;
    } else {
      joinable = false;
    }
    line += part.text.split('\n').length - 1;
  }
  return blocks;
}

/**
 * Full-line `#` comments (consecutive ones joined) and, with `trailing`,
 * trailing ` # ` comments.
 */
function hashBlocks(source, trailing) {
  const blocks = [];
  let open = false;
  source.split(/\r?\n/).forEach((raw, k) => {
    const line = k + 1;
    if (line === 1 && raw.startsWith('#!')) {
      open = false;
      return;
    }
    const full = /^\s*#(.*)$/.exec(raw);
    if (full) {
      const entry = { line, raw, text: full[1] };
      if (open) blocks[blocks.length - 1].push(entry);
      else blocks.push([entry]);
      open = true;
      return;
    }
    open = false;
    const tail = trailing && /\s#\s(.*)$/.exec(raw);
    if (tail) blocks.push([{ line, raw, text: tail[1] }]);
  });
  return blocks;
}

/**
 * One paragraph's citations, each reported at the line its match starts on.
 * A `shortcut:` marker exempts only the citations after it in its paragraph:
 * its trigger may wrap, but a citation before it, or in a later paragraph,
 * still counts.
 */
function paragraphCitations(paragraph, patterns) {
  let joined = '';
  const starts = [];
  for (const entry of paragraph) {
    const piece = entry.text.replace(/\s+/g, ' ').trim();
    if (joined) joined += ' ';
    starts.push({ offset: joined.length, entry });
    joined += piece;
  }
  const shortcutAt = joined.indexOf('shortcut:');
  return matchesIn(joined, patterns)
    .filter((hit) => shortcutAt === -1 || hit.index < shortcutAt)
    .map((hit) => ({
      line: starts.filter((s) => s.offset <= hit.index).pop().entry.line,
      match: hit.match,
    }));
}

/** A block split at its blank comment lines. */
function paragraphs(block) {
  const out = [[]];
  for (const entry of block) {
    if (entry.text.trim() === '') out.push([]);
    else out[out.length - 1].push(entry);
  }
  return out.filter((p) => p.length > 0);
}

const blockCitations = (block, patterns) =>
  paragraphs(block).flatMap((p) => paragraphCitations(p, patterns));

/** Gherkin has no trailing comments: a later `#` in a step is text. */
const BLOCK_READERS = {
  js: (s) => tokenBlocks(tokenizeComments(s)),
  hash: (s) => hashBlocks(s, true),
  feature: (s) => hashBlocks(s, false),
  sql: (s) => tokenBlocks(tokenizeSql(s)),
  css: (s) => tokenBlocks(tokenizeCss(s)),
  astro: (s) => tokenBlocks(tokenizeAstro(s)),
};

/**
 * Citations in `source`'s comments. With `addedLines`, only blocks holding
 * at least one added line are read.
 *
 * @param {string} source
 * @param {NonNullable<ReturnType<typeof scanKind>>} kind
 * @throws {UnscannableError} when `source` cannot be read as `kind`.
 * @param {{ addedLines?: Set<number>|null, patterns?: RegExp[] }} [opts]
 * @returns {Array<{ line: number, match: string }>}
 */
export function findCitations(source, kind, opts = {}) {
  const { addedLines = null, patterns = citationPatterns() } = opts;
  return BLOCK_READERS[kind](source)
    .filter((b) => !addedLines || b.some((e) => addedLines.has(e.line)))
    .flatMap((b) => blockCitations(b, patterns));
}

/**
 * Scan the comments a diff adds. Committed mode reads `<base>...<head>` and
 * file content at `head`; staged mode reads the index against HEAD. Content
 * always comes from git objects, never the working tree.
 *
 * @param {{ cwd: string, base?: string, head?: string, staged?: boolean,
 *   externalIds?: string[], gitSpawnFn?: typeof gitSpawn }} input
 * @returns {{ ok: true, passed: boolean, findings: Array<{ file: string, line: number, match: string }>, scanned: string[] }
 *   | { ok: false, reason: string }}
 */
export function scanCommentCitations(input) {
  const {
    cwd,
    base,
    head = 'HEAD',
    staged = false,
    externalIds = [],
    gitSpawnFn = gitSpawn,
  } = input;
  const patterns = citationPatterns(externalIds);
  const diff = readAddedLines({ cwd, base, head, staged, gitSpawnFn });
  if (!diff.ok) return diff;
  const { added } = diff;
  const candidates = [...added.keys()].filter((f) => scanKind(f));
  const generated = generatedPaths(candidates, { cwd, gitSpawnFn });
  const scanned = candidates.filter((f) => !generated.has(f));
  const findings = [];
  for (const file of scanned) {
    const shown = gitSpawnFn(cwd, 'show', `${staged ? '' : head}:${file}`);
    if (shown.status !== 0) {
      return {
        ok: false,
        reason: `git show ${file} failed: ${clip(shown.stderr)}`,
      };
    }
    let hits;
    try {
      hits = findCitations(String(shown.stdout ?? ''), scanKind(file), {
        addedLines: added.get(file),
        patterns,
      });
    } catch (err) {
      if (!(err instanceof UnscannableError)) throw err;
      return { ok: false, reason: `cannot scan ${file}: ${err.message}` };
    }
    for (const hit of hits) findings.push({ file, ...hit });
  }
  return { ok: true, passed: findings.length === 0, findings, scanned };
}
