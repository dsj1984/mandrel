/**
 * review-providers/callers-context.js — the `<callers>` block for a `deep`
 * review: lines outside the changed and generated files that reference a
 * symbol the diff removes or re-declares, by `git grep` at the head ref. A
 * symbol only added has no caller to break, so it is not looked up. A cap that
 * cuts the lookup short is reported so the provider records a degradation.
 */

import { isTestFile } from '../../test-weakening.js';
import { diffSections, sectionPath, stubbedPaths } from './generated-diff.js';
import { normalizeDepth } from './review-depth.js';

/** Widen after a measured review-time check. */
const CALLER_CONTEXT_DEPTHS = Object.freeze(['deep']);
const CALLERS_INSTRUCTION =
  'The <callers> block lists lines outside the diff that reference symbols ' +
  'the diff changes; a caller the change breaks is a finding.';

const CALLER_CAPS = Object.freeze({
  maxSymbols: 20,
  maxLinesPerSymbol: 25,
  maxChars: 30_000,
});

const IDENT = '[A-Za-z_$][\\w$]*';
const DECLARATION_PATTERNS = Object.freeze([
  new RegExp(`\\bfunction\\b\\s*\\*?\\s*(${IDENT})`, 'g'),
  new RegExp(`\\bclass\\s+(${IDENT})`, 'g'),
  new RegExp(`\\bexport\\s+(?:const|let|var)\\s+(${IDENT})`, 'g'),
]);
/** A function's name up to the `(` that opens its parameter list. */
const SIGNATURE = new RegExp(
  `(?:\\bfunction\\b\\s*\\*?\\s*(${IDENT})|\\bexport\\s+(?:const|let|var)\\s+(${IDENT})\\s*=\\s*(?:async\\s*)?)\\s*(?=\\()`,
);
const EXPORT_LIST = /\bexport\s*\{([^}]*)\}/g;
/** The path removed lines belong to; git ends a path holding a space with a tab. */
const OLD_FILE_HEADER = /^--- a\/(.+?)\t?$/m;
/** Comment prose ("the function returns…") declares nothing. */
const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*)/;
/** Docs and data hunks are prose: "the class or function…" declares nothing. */
const PROSE_FILE =
  /\.(?:md|mdx|markdown|txt|rst|json|jsonc|ya?ml|toml|lock|csv|html|svg)$/i;
/** A string runs to its close quote, or to end of line when unclosed. */
const STRING_LITERAL = /(['"`])(?:\\.|(?!\1)[^\\])*(?:\1|$)/g;
const INLINE_COMMENT = /\/\*.*?\*\/|\/\/.*$/g;

/** `export { A, B as C }` exports `A` and `C`. */
function exportListNames(list) {
  const ident = new RegExp(`^${IDENT}$`);
  return list
    .split(',')
    .map(
      (entry) =>
        entry
          .trim()
          .split(/\s+as\s+/)
          .pop()
          ?.trim() ?? '',
    )
    .filter((name) => ident.test(name) && name !== 'default');
}

function symbolsOnLine(line) {
  const out = [];
  for (const pattern of DECLARATION_PATTERNS) {
    for (const match of line.matchAll(pattern)) out.push(match[1]);
  }
  for (const match of line.matchAll(EXPORT_LIST)) {
    out.push(...exportListNames(match[1]));
  }
  return out;
}

/** Hunk bodies only, so the `---` header never contributes. */
const hunksOf = (section) => section.split(/^(?=@@ )/m).slice(1);

function isSourceSection(section) {
  const file = OLD_FILE_HEADER.exec(section)?.[1];
  return Boolean(file) && !PROSE_FILE.test(file) && !isTestFile(file);
}

/**
 * The code of a hunk line with strings blanked, then comments cut (that order
 * keeps a `//` inside a URL string); `''` for a comment-only line.
 */
function hunkCode(line) {
  const body = line.slice(1);
  if (COMMENT_LINE.test(body)) return '';
  return body.replace(STRING_LITERAL, "''").replace(INLINE_COMMENT, '');
}

const parenBalance = (code) => code.split('(').length - code.split(')').length;

/** The signature `code` opens: its name and the parens it leaves open. */
function openSignature(code) {
  const match = SIGNATURE.exec(code);
  if (!match) return null;
  const rest = code.slice(match.index + match[0].length);
  return { name: match[1] ?? match[2], depth: parenBalance(rest) };
}

/**
 * The signature the hunk header names when the hunk starts inside it. The
 * header may name a function whose body the hunk is in, so this one counts
 * only once its closing paren is seen.
 */
function headerSignature(header) {
  const open = openSignature(header.replace(/^@@.*?@@/, ''));
  return open?.depth > 0 ? { ...open, guessed: true } : null;
}

/**
 * Functions with a changed line inside a parameter list that spans lines,
 * where the declaration's first line is itself unchanged. Read on the old
 * side, so a new function is never one.
 */
function resignedFunctions(hunk) {
  const [header, ...lines] = hunk.split('\n');
  const names = [];
  let open = headerSignature(header);
  let changed = false;
  for (const line of lines) {
    const code = hunkCode(line);
    const added = line.startsWith('+');
    const opened = added ? null : openSignature(code);
    if (opened) {
      open = opened;
      changed = false;
    } else if (open && !added) open.depth += parenBalance(code);
    if (!open) continue;
    changed ||= /^[+-]/.test(line) && code.trim() !== '';
    if (open.depth > 0) continue;
    if (changed) names.push(open.name);
    open = null;
    changed = false;
  }
  return open && changed && !open.guessed ? [...names, open.name] : names;
}

const removedDeclarations = (hunk) =>
  hunk
    .split('\n')
    .filter((line) => line.startsWith('-'))
    .flatMap((line) => symbolsOnLine(hunkCode(line)));

/** Longest first: short names grep noisily. */
function changedSymbols(sections) {
  const names = sections
    .filter(isSourceSection)
    .flatMap(hunksOf)
    .flatMap((hunk) => [
      ...removedDeclarations(hunk),
      ...resignedFunctions(hunk),
    ]);
  return [...new Set(names)].sort(
    (a, b) => b.length - a.length || a.localeCompare(b),
  );
}

/** @returns {{ file: string, text: string }|null} */
function parseHit(raw, headRef) {
  const prefix = `${headRef}:`;
  const rest = raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
  const match = /^(.*?):(\d+):(.*)$/.exec(rest);
  if (!match) return null;
  const [, file, line, code] = match;
  return { file, text: `${file}:${line}: ${code.trim()}` };
}

/** The lines naming `symbol` at the head, or `null` when the lookup failed. */
function readHits(symbol, { cwd, gitSpawnFn, headRef }) {
  const args = ['grep', '-n', '-w', '-F', '-e', symbol, headRef, '--', '.'];
  const result = gitSpawnFn(cwd, ...args);
  if (result.status === 1) return [];
  if (result.status !== 0) return null;
  return result.stdout
    .split('\n')
    .map((raw) => parseHit(raw, headRef))
    .filter((hit) => hit !== null);
}

/** Files whose lines never enter the block: the changed ones and the stubs. */
function omittedFiles(sections, lookups, deps) {
  const touched = new Set(sections.map(sectionPath));
  const others = new Set(
    lookups.flatMap(({ hits }) => (hits ?? []).map((hit) => hit.file)),
  ).difference(touched);
  return touched.union(stubbedPaths([...others], deps));
}

/**
 * @param {{ symbol: string, hits: { file: string, text: string }[]|null }[]} lookups
 * @returns {{ body: string, unchecked: number }} `unchecked` counts the
 *   symbols whose lookup failed or was cut by a cap.
 */
function renderLookups(lookups, omitted, caps) {
  const sections = [];
  let unchecked = 0;
  let used = 0;
  for (const { symbol, hits } of lookups) {
    const callers = hits?.filter((hit) => !omitted.has(hit.file));
    if (callers?.length === 0) continue;
    const kept = callers?.slice(0, caps.maxLinesPerSymbol) ?? [];
    const section = `## ${symbol}\n${kept.map((hit) => hit.text).join('\n')}\n`;
    if (!callers || used + section.length > caps.maxChars) {
      unchecked += 1;
      continue;
    }
    if (callers.length > kept.length) unchecked += 1;
    sections.push(section);
    used += section.length;
  }
  const body =
    sections.length > 0
      ? sections.join('\n')
      : '(no references to changed symbols outside the changed files)\n';
  return { body, unchecked };
}

function buildCallersContext({ diff, caps, ...deps }) {
  const sections = diffSections(diff);
  const symbols = changedSymbols(sections);
  const lookups = symbols
    .slice(0, caps.maxSymbols)
    .map((symbol) => ({ symbol, hits: readHits(symbol, deps) }));
  const omitted = omittedFiles(sections, lookups, deps);
  const { body, unchecked } = renderLookups(lookups, omitted, caps);
  return { body, unchecked: unchecked + symbols.length - lookups.length };
}

/**
 * The instruction plus `<callers>` block at `deep` ('' below it), and a
 * degradation `reason` counting the symbols a cap or a failed lookup left
 * unchecked. `caps` overrides the 20 / 25 / 30,000 limits
 * (tests).
 */
export function buildCallersSection({
  diff,
  input,
  cwd,
  gitSpawnFn,
  caps = CALLER_CAPS,
}) {
  if (!CALLER_CONTEXT_DEPTHS.includes(normalizeDepth(input.depth))) {
    return { text: '', reason: null };
  }
  const { body, unchecked } = buildCallersContext({
    diff,
    headRef: input.headRef,
    cwd,
    gitSpawnFn,
    caps,
  });
  return {
    text: `\n${CALLERS_INSTRUCTION}\n\n<callers>\n${body}</callers>\n`,
    reason:
      unchecked > 0
        ? `callers block incomplete: ${unchecked} symbol(s) not checked in full`
        : null,
  };
}
