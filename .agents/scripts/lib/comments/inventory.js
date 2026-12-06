// Comment inventory: which files are in scope, and every comment block in them.

import { createHash } from 'node:crypto';
import nodeFs from 'node:fs';
import path from 'node:path';

import { parse } from '@babel/parser';
import { loadAll } from 'js-yaml';

import { gitSpawn } from '../git-utils.js';
import { generatedPaths } from '../orchestration/review-providers/generated-diff.js';
import { globMatcher } from '../util/glob-match.js';
import { preclassify } from './preclass.js';

const JS_PLUGINS = Object.freeze({
  '.js': ['jsx'],
  '.mjs': ['jsx'],
  '.cjs': ['jsx'],
  '.jsx': ['jsx'],
  '.ts': ['typescript'],
  '.mts': ['typescript'],
  '.cts': ['typescript'],
  '.tsx': ['typescript', 'jsx'],
});
const YAML_EXTENSIONS = new Set(['.yml', '.yaml']);
const SHELL_SHEBANG_RE = /^#!.*\b(?:ba|z|da|k)?sh\b/;
const GENERATED_HEAD_RE = /@generated|auto-?generated|do not edit/i;
const EXCLUDED_SEGMENTS = new Set([
  'fixtures',
  '__fixtures__',
  '__snapshots__',
  'testdata',
  'vendor',
  'node_modules',
]);
const LOCKFILE_RE =
  /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/;
const MINIFIED_RE = /\.min\.[^./]+$/;
const HEREDOC_RE = /<<-?\s*\\?(['"]?)([A-Za-z_]\w*)\1/;

/**
 * @param {string} file repo-relative POSIX path
 * @param {string} source
 * @returns {'js' | 'yaml' | 'shell' | null}
 */
export function languageOf(file, source) {
  const ext = path.posix.extname(file);
  if (ext in JS_PLUGINS) return 'js';
  if (YAML_EXTENSIONS.has(ext)) return 'yaml';
  if (ext === '.sh' || file.startsWith('.husky/')) return 'shell';
  if (ext === '' && SHELL_SHEBANG_RE.test(source.slice(0, 80))) return 'shell';
  return null;
}

/**
 * @param {string} source
 * @param {string} file
 */
export function parseJs(source, file) {
  return parse(source, {
    sourceType: 'unambiguous',
    tokens: true,
    allowReturnOutsideFunction: true,
    plugins: JS_PLUGINS[path.posix.extname(file)] ?? ['jsx'],
  });
}

const lineStart = (source, offset) => source.lastIndexOf('\n', offset - 1) + 1;
const ownLine = (source, offset) =>
  source.slice(lineStart(source, offset), offset).trim() === '';
const lineOf = (source, offset) => source.slice(0, offset).split('\n').length;

function block(source, start, end, kind) {
  return {
    start,
    end,
    line: lineOf(source, start),
    kind,
    position: ownLine(source, start) ? 'own-line' : 'trailing',
    text: source.slice(start, end),
  };
}

function jsKind(comment, source) {
  if (comment.type === 'CommentLine') return 'line';
  return /^\/\*\*(?!\*)/.test(source.slice(comment.start, comment.end))
    ? 'jsdoc'
    : 'block';
}

/** Own-line `//` comments separated by one newline merge into one block. */
function continues(source, prev, next) {
  return (
    prev.kind === 'line' &&
    next.kind === 'line' &&
    prev.position === 'own-line' &&
    /^[ \t]*\r?\n[ \t]*$/.test(source.slice(prev.end, next.start))
  );
}

function mergeRuns(source, blocks) {
  const merged = [];
  for (const next of blocks) {
    const prev = merged.at(-1);
    if (prev && continues(source, prev, next)) {
      prev.end = next.end;
      prev.text = source.slice(prev.start, prev.end);
    } else {
      merged.push(next);
    }
  }
  return merged;
}

function jsBlocks(source, file) {
  const ast = parseJs(source, file);
  const blocks = ast.comments.map((c) =>
    block(source, c.start, c.end, jsKind(c, source)),
  );
  return mergeRuns(source, blocks);
}

/** Whole-line `#` comments, one block per unbroken run; heredoc bodies skipped. */
/** The quote left open after `line`, scanning from an open `quote` or none. */
function scanQuotes(line, quote) {
  let open = quote;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (open === "'") {
      if (c === "'") open = null;
    } else if (c === '\\') {
      i += 1;
    } else if (open === '"') {
      if (c === '"') open = null;
    } else if (c === "'" || c === '"') {
      open = c;
    } else if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      break;
    }
  }
  return open;
}

function shellStep(state, line) {
  const trimmed = line.trim();
  if (state.heredoc) {
    if (trimmed === state.heredoc) state.heredoc = null;
    return false;
  }
  if (!state.quote && trimmed.startsWith('#')) return true;
  if (!state.quote) state.heredoc = HEREDOC_RE.exec(line)?.[2] ?? null;
  state.quote = scanQuotes(line, state.quote);
  return false;
}

/**
 * Per line: is it a whole-line shell comment? Lines inside a quoted string or
 * a heredoc are code. Throws on a quote or heredoc left open at end of file.
 *
 * @param {string} source
 * @returns {boolean[]}
 */
export function shellCommentLines(source) {
  const state = { quote: null, heredoc: null };
  const flags = source
    .split('\n')
    .map((line, index) =>
      index === 0 && line.startsWith('#!') ? false : shellStep(state, line),
    );
  if (state.quote || state.heredoc) throw new Error('unterminated shell text');
  return flags;
}

const yamlCommentLines = (source) =>
  source.split('\n').map((line) => line.trim().startsWith('#'));

function hashRuns(source, { shell }) {
  const blocks = [];
  const flags = shell ? shellCommentLines(source) : yamlCommentLines(source);
  let offset = 0;
  let run = null;
  for (const [index, line] of source.split('\n').entries()) {
    if (flags[index]) {
      run ??= { start: offset + line.indexOf('#') };
      run.end = offset + line.trimEnd().length;
    } else if (run) {
      blocks.push(block(source, run.start, run.end, 'hash'));
      run = null;
    }
    offset += line.length + 1;
  }
  if (run) blocks.push(block(source, run.start, run.end, 'hash'));
  return blocks;
}

const yamlDump = (source) => JSON.stringify(loadAll(source));

/** A YAML `#` run is a comment only when removing it leaves the document equal. */
function yamlBlocks(source) {
  const baseline = yamlDump(source);
  return hashRuns(source, { shell: false }).filter((b) => {
    const from = lineStart(source, b.start);
    const without = source.slice(0, from) + source.slice(b.end + 1);
    try {
      return yamlDump(without) === baseline;
    } catch {
      return false;
    }
  });
}

const EXTRACTORS = {
  js: jsBlocks,
  yaml: yamlBlocks,
  shell: (source) => hashRuns(source, { shell: true }),
};

/**
 * Every comment block in one file, in source order. Throws when the file does
 * not parse.
 *
 * @param {string} file repo-relative POSIX path
 * @param {string} source
 * @param {'js' | 'yaml' | 'shell'} lang
 */
export function extractComments(file, source, lang) {
  const fileSha = createHash('sha1').update(source).digest('hex');
  return EXTRACTORS[lang](source, file).map((b) => ({
    id: `c${createHash('sha1')
      .update(`${file}\n${b.start}\n${b.text}`)
      .digest('hex')
      .slice(0, 12)}`,
    file,
    lang,
    ...b,
    fileSha,
    preclass: preclassify(b.text),
  }));
}

function pathExclusion(file, isExcluded) {
  if (isExcluded(file)) return 'excluded';
  if (LOCKFILE_RE.test(file)) return 'lockfile';
  if (MINIFIED_RE.test(file)) return 'minified';
  const segment = file.split('/').find((s) => EXCLUDED_SEGMENTS.has(s));
  if (!segment) return null;
  return segment === 'vendor' || segment === 'node_modules'
    ? 'vendored'
    : 'fixture';
}

function gitList(cwd, git, args) {
  const result = git(cwd, ...args);
  if (result?.status !== 0) {
    throw new Error(`git ${args[0]} failed: ${result?.stderr ?? ''}`.trim());
  }
  return String(result.stdout ?? '')
    .split('\0')
    .filter(Boolean);
}

/**
 * Tracked files in scope, before any content is read.
 *
 * @param {object} scope
 * @param {string} scope.cwd
 * @param {string[]} [scope.paths] pathspecs; empty means the whole tree
 * @param {string | null} [scope.changedSince] a ref: only files changed against it
 * @param {typeof gitSpawn} [scope.git]
 */
function listScopedFiles({ cwd, paths = [], changedSince, git }) {
  const spawn = git ?? gitSpawn;
  const tracked = gitList(cwd, spawn, ['ls-files', '-z', '--', ...paths]);
  if (!changedSince) return tracked;
  const changed = new Set(
    gitList(cwd, spawn, [
      'diff',
      '--name-only',
      '-z',
      '--diff-filter=ACMR',
      changedSince,
    ]),
  );
  return tracked.filter((file) => changed.has(file));
}

function inventoryFile(file, cwd, fs, tally) {
  let source;
  try {
    source = fs.readFileSync(path.join(cwd, file), 'utf8');
  } catch {
    return skip(tally, 'unreadable', file);
  }
  const lang = languageOf(file, source);
  if (!lang) {
    const ext = path.posix.extname(file) || '(none)';
    tally.unsupported[ext] = (tally.unsupported[ext] ?? 0) + 1;
    return [];
  }
  const head = source.split('\n', 5).join('\n');
  if (GENERATED_HEAD_RE.test(head)) return skip(tally, 'generated', file);
  try {
    const comments = extractComments(file, source, lang);
    tally.files += 1;
    return comments;
  } catch {
    return skip(tally, 'unparseable', file);
  }
}

function skip(tally, reason, file) {
  tally.skipped[reason] ??= [];
  tally.skipped[reason].push(file);
  return [];
}

/**
 * @param {object} opts
 * @param {string} opts.cwd
 * @param {string[]} [opts.paths]
 * @param {string | null} [opts.changedSince]
 * @param {string[]} [opts.exclude] globs
 * @param {typeof gitSpawn} [opts.git]
 * @param {typeof nodeFs} [opts.fs]
 * @returns {{ comments: object[], files: number, skipped: Record<string, string[]>, unsupported: Record<string, number> }}
 */
export function buildInventory(opts) {
  const { cwd, exclude = [], fs = nodeFs } = opts;
  const git = opts.git ?? gitSpawn;
  const tally = { files: 0, skipped: {}, unsupported: {} };
  const isExcluded = exclude.length
    ? globMatcher(exclude, { dot: true })
    : () => false;
  const candidates = listScopedFiles({ ...opts, git }).filter((file) => {
    const reason = pathExclusion(file, isExcluded);
    if (reason) skip(tally, reason, file);
    return !reason;
  });
  const generated = generatedPaths(candidates, { cwd, gitSpawnFn: git });
  const comments = candidates.flatMap((file) =>
    generated.has(file)
      ? skip(tally, 'generated', file)
      : inventoryFile(file, cwd, fs, tally),
  );
  return { comments, ...tally };
}
