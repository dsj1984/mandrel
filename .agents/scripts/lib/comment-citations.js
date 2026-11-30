/**
 * comment-citations.js — the comment-citation rule, stated once: the
 * patterns, the file scope (test files included), the `shortcut:` exemption,
 * the review-prompt clause, and the diff scan `check-comment-citations.js`
 * and the review pipeline both run.
 *
 * A block — one `/* … *\/` span, or a run of line comments on consecutive
 * lines — is matched as one text with its markers stripped, so a citation
 * wrapped across two lines is still one citation.
 */

import { tokenizeComments } from './comment-scan.js';
import { getFirstChecks } from './config/handoff.js';
import { gitSpawn } from './git-utils.js';
import { generatedPaths } from './orchestration/review-providers/generated-diff.js';

/** The checker id the finding-family registry binds to. */
export const COMMENT_CITATIONS_CHECKER = 'comment-citations';

const CHECKER_SCRIPT = /(?:^|[\\/])check-comment-citations\.js$/;

const JS_FILE = /\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/;
const HASH_FILE = /\.(?:sh|bash|py|rb|ya?ml|toml)$/;

/**
 * The scope the reviewer prompt and the checker share: every changed file in
 * a scanned language, test files included; generated paths are dropped by
 * the scan.
 */
export const COMMENT_CITATION_SCOPE = Object.freeze({
  includesTests: true,
  languages: Object.freeze({ js: JS_FILE, hash: HASH_FILE }),
});

/** The framework-prompt clause, rendered from the same scope. */
export const CITATION_PROMPT_CLAUSE =
  'A comment this diff adds, in any file and test files included, that ' +
  'cites a Story, PR or issue number outside a `shortcut:` trigger is a ' +
  'finding.';

const BUILT_IN_PATTERNS = [
  /\b(?:story|stories|epics?|issues?|prs?|pull requests?)\s*#\d+/gi,
  /\b(?:Story|Stories|Epic|Issue|PR|Pull request)\s+\d+\b/g,
  /\b[\w.-]+\/[\w.-]+#\d+\b/g,
  /\bADR[ -]?\d{6,}/g,
  /(?<![\w&/#])#\d{2,}\b/g,
];

/**
 * @param {string} file
 * @returns {'js'|'hash'|null} the comment syntax the scan reads, or null.
 */
export function scanKind(file) {
  if (JS_FILE.test(file)) return 'js';
  return HASH_FILE.test(file) ? 'hash' : null;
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

/** Strip the comment markers from each line of one JS comment. */
function jsCommentLines(text, firstLine) {
  const line = text.startsWith('//');
  return text.split('\n').map((raw, k) => ({
    line: firstLine + k,
    raw,
    text: line
      ? raw.replace(/^\/\/+/, '')
      : raw
          .replace(/^\s*\/\*+/, '')
          .replace(/\*+\/\s*$/, '')
          .replace(/^\s*\*(?!\/)/, ''),
  }));
}

/** A whitespace run holding exactly one line break joins two `//` comments. */
const ADJACENT = /^[ \t]*\r?\n[ \t]*$/;

function jsBlocks(source) {
  const blocks = [];
  let line = 1;
  let joinable = false;
  let gap = '';
  for (const part of tokenizeComments(source)) {
    if (part.kind === 'comment') {
      const lines = jsCommentLines(part.text, line);
      const isLine = part.text.startsWith('//');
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

/** Full-line `#` comments (consecutive ones joined) and trailing ` # ` comments. */
function hashBlocks(source) {
  const blocks = [];
  let open = false;
  source.split('\n').forEach((raw, k) => {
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
    const trailing = /\s#\s(.*)$/.exec(raw);
    if (trailing) blocks.push([{ line, raw, text: trailing[1] }]);
  });
  return blocks;
}

/** One block's citations, each reported at the line its match starts on. */
function blockCitations(block, patterns) {
  let joined = '';
  const starts = [];
  for (const entry of block) {
    const piece = entry.text.replace(/\s+/g, ' ').trim();
    if (!piece) continue;
    if (joined) joined += ' ';
    starts.push({ offset: joined.length, entry });
    joined += piece;
  }
  return matchesIn(joined, patterns)
    .map((hit) => {
      const owner = starts.filter((s) => s.offset <= hit.index).pop();
      return { entry: owner.entry, match: hit.match };
    })
    .filter(({ entry }) => !entry.raw.includes('shortcut:'))
    .map(({ entry, match }) => ({ line: entry.line, match }));
}

/**
 * Citations in `source`'s comments. With `addedLines`, only blocks holding
 * at least one added line are read.
 *
 * @param {string} source
 * @param {'js'|'hash'} kind
 * @param {{ addedLines?: Set<number>|null, patterns?: RegExp[] }} [opts]
 * @returns {Array<{ line: number, match: string }>}
 */
export function findCitations(source, kind, opts = {}) {
  const { addedLines = null, patterns = citationPatterns() } = opts;
  const blocks = kind === 'js' ? jsBlocks(source) : hashBlocks(source);
  return blocks
    .filter((b) => !addedLines || b.some((e) => addedLines.has(e.line)))
    .flatMap((b) => blockCitations(b, patterns));
}

/**
 * The checker's install state: listed in `delivery.handoff.firstChecks`,
 * with the `--external-id` values that entry carries.
 *
 * @param {object|null|undefined} config
 * @returns {{ installed: boolean, externalIds: string[] }}
 */
export function commentCitationInstall(config) {
  const entry = getFirstChecks(config).find((c) =>
    c.args.some((a) => CHECKER_SCRIPT.test(a)),
  );
  if (!entry) return { installed: false, externalIds: [] };
  return { installed: true, externalIds: externalIdArgs(entry.args) };
}

/** @param {string[]} args */
export function externalIdArgs(args) {
  const ids = [];
  args.forEach((arg, i) => {
    if (arg === '--external-id' && i + 1 < args.length) ids.push(args[i + 1]);
    else if (arg.startsWith('--external-id=')) ids.push(arg.slice(14));
  });
  return ids;
}

/** Added line numbers per new path, from a `-U0` diff. */
export function addedLinesByFile(diff) {
  const byFile = new Map();
  let current = null;
  for (const line of diff.split('\n')) {
    const file = /^\+\+\+ b\/(.+)$/.exec(line);
    if (file) {
      current = new Set();
      byFile.set(file[1], current);
      continue;
    }
    const hunk = /^@@ -\S+ \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk && current) {
      const start = Number(hunk[1]);
      const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
      for (let n = start; n < start + count; n += 1) current.add(n);
    }
  }
  return byFile;
}

const clip = (s) =>
  String(s ?? '')
    .trim()
    .slice(0, 300);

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
  const range = staged ? ['--cached'] : [`${base}...${head}`];
  const diff = gitSpawnFn(
    cwd,
    'diff',
    '--no-color',
    '--no-ext-diff',
    '-U0',
    '--diff-filter=AMR',
    ...range,
  );
  if (diff.status !== 0) {
    return { ok: false, reason: `git diff failed: ${clip(diff.stderr)}` };
  }
  const added = addedLinesByFile(String(diff.stdout ?? ''));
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
    const hits = findCitations(String(shown.stdout ?? ''), scanKind(file), {
      addedLines: added.get(file),
      patterns,
    });
    for (const hit of hits) findings.push({ file, ...hit });
  }
  return { ok: true, passed: findings.length === 0, findings, scanned };
}
