/**
 * comment-scan-languages.js — comment tokenizers for SQL, CSS and Astro, the
 * non-JavaScript syntaxes the comment-citation scan reads. Each returns the
 * parts `tokenizeComments` returns, covering the whole source, and throws
 * {@link UnscannableError} on a construct left open rather than guessing.
 */

import { endOfComment, endOfString, tokenizeComments } from './comment-scan.js';

/** Thrown when a file cannot be read as its language; the scan fails closed. */
export class UnscannableError extends Error {}

function closeOf(s, from, marker, what) {
  const at = s.indexOf(marker, from);
  if (at === -1) throw new UnscannableError(`unterminated ${what}`);
  return at + marker.length;
}

/** SQL quotes span lines and escape by doubling, which re-opening covers. */
function endOfSqlQuote(s, i) {
  return closeOf(s, i + 1, s[i], 'quoted string or identifier');
}

function endOfCssString(s, i) {
  const end = endOfString(s, i);
  if (end - 1 === i || s[end - 1] !== s[i]) {
    throw new UnscannableError('unterminated string');
  }
  return end;
}

/**
 * Parts from `spans` (comment and literal ranges, in order), with the gaps
 * between them as code.
 */
function partsFromSpans(s, spans) {
  const parts = [];
  let at = 0;
  for (const { kind, start, end } of spans) {
    if (start > at) parts.push({ kind: 'code', text: s.slice(at, start) });
    parts.push({ kind, text: s.slice(start, end) });
    at = end;
  }
  if (at < s.length) parts.push({ kind: 'code', text: s.slice(at) });
  return parts;
}

/**
 * A `/* *\/` (and optional line-comment) language whose quotes are literals.
 */
function tokenizeFlat(source, { line, quotes, endOfQuote }) {
  const s = String(source ?? '');
  const spans = [];
  let i = 0;
  while (i < s.length) {
    let end = -1;
    let kind = 'comment';
    if (line && s.startsWith(line, i)) {
      const nl = s.indexOf('\n', i);
      end = nl === -1 ? s.length : nl;
    } else if (s.startsWith('/*', i)) {
      end = closeOf(s, i + 2, '*/', 'block comment');
    } else if (quotes.includes(s[i])) {
      kind = 'literal';
      end = endOfQuote(s, i);
    }
    if (end === -1) i += 1;
    else {
      spans.push({ kind, start: i, end });
      i = end;
    }
  }
  return partsFromSpans(s, spans);
}

/** `--` and `/* *\/` comments; quoted strings and identifiers are literals. */
export const tokenizeSql = (source) =>
  tokenizeFlat(source, {
    line: '--',
    quotes: `'"\``,
    endOfQuote: endOfSqlQuote,
  });

/** `/* *\/` comments; quoted strings are literals. */
export const tokenizeCss = (source) =>
  tokenizeFlat(source, {
    line: null,
    quotes: `'"`,
    endOfQuote: endOfCssString,
  });

const VOID_ELEMENTS = new Set(
  'area base br col embed hr img input link meta param source track wbr'.split(
    ' ',
  ),
);
const RAW_ELEMENTS = new Set(['script', 'style']);
/** Code a `<` may follow and still open a JSX element. */
const JSX_AFTER = /(?:^|[(,=:?&|{[!;>]|\breturn)\s*$/;
const FRONTMATTER = /(\s*---[ \t]*\r?\n)([\s\S]*?)^---[ \t]*(?:\r?\n|$)/my;
const TAG_NAME = /<([\w:.-]*)/y;

/**
 * An Astro component: frontmatter and `<script>` bodies read as JavaScript;
 * the template reads `<!-- -->` comments and the JavaScript comments inside
 * `{ }` expressions, including JSX nested in them. Attribute values and
 * expression strings are literals.
 */
class AstroScanner {
  constructor(s) {
    this.s = s;
    this.spans = [];
  }

  add(kind, start, end) {
    this.spans.push({ kind, start, end });
    return end;
  }

  /** JavaScript parts of `s[start, end)`, mapped onto this file. */
  addJs(start, end) {
    let at = start;
    for (const part of tokenizeComments(this.s.slice(start, end))) {
      const next = at + part.text.length;
      if (part.kind !== 'code') this.add(part.kind, at, next);
      at = next;
    }
  }

  frontmatter() {
    FRONTMATTER.lastIndex = 0;
    const m = FRONTMATTER.exec(this.s);
    if (m) {
      this.addJs(m[1].length, m[1].length + m[2].length);
      return m[0].length;
    }
    if (/^\s*---/.test(this.s)) {
      throw new UnscannableError('unterminated frontmatter');
    }
    return 0;
  }

  /**
   * Template text from `i`. Inside an element (`inElement`) it returns past
   * the element's closing tag; at the top level it runs to the end.
   */
  text(i, inElement) {
    const s = this.s;
    while (i < s.length) {
      if (s.startsWith('<!--', i)) {
        i = this.add('comment', i, closeOf(s, i + 4, '-->', 'HTML comment'));
      } else if (s[i] === '{') i = this.expression(i + 1);
      else if (s.startsWith('</', i)) {
        i = closeOf(s, i, '>', 'closing tag');
        if (inElement) return i;
      } else if (/^<[A-Za-z>]/.test(s.slice(i, i + 2))) {
        i = inElement ? this.element(i) : this.openTag(i).end;
      } else i += 1;
    }
    if (inElement) throw new UnscannableError('unclosed element');
    return i;
  }

  /** An element in a JSX expression, through its closing tag. */
  element(i) {
    const tag = this.openTag(i);
    if (tag.closed) return tag.end;
    return this.text(tag.end, true);
  }

  /**
   * The tag opening at `i`. A raw element (`script`, `style`) is consumed
   * through its closing tag; `closed` is true when nothing else is.
   */
  openTag(i) {
    const s = this.s;
    TAG_NAME.lastIndex = i;
    const name = TAG_NAME.exec(s)[1].toLowerCase();
    let j = i + 1 + name.length;
    while (j < s.length && s[j] !== '>') {
      if (s[j] === '"' || s[j] === "'") {
        j = this.add('literal', j, closeOf(s, j + 1, s[j], 'attribute value'));
      } else if (s[j] === '{') j = this.expression(j + 1);
      else j += 1;
    }
    if (j >= s.length) throw new UnscannableError(`unclosed <${name}> tag`);
    const end = j + 1;
    const selfClosing = s[j - 1] === '/';
    if (RAW_ELEMENTS.has(name) && !selfClosing) {
      const close = s.toLowerCase().indexOf(`</${name}`, end);
      if (close === -1) throw new UnscannableError(`unclosed <${name}>`);
      if (name === 'script') this.addJs(end, close);
      return { end: closeOf(s, close, '>', 'closing tag'), closed: true };
    }
    return { end, closed: selfClosing || VOID_ELEMENTS.has(name) };
  }

  /** A `{ }` expression from just past its `{`; returns past its `}`. */
  expression(i) {
    const s = this.s;
    let depth = 0;
    let code = '';
    while (i < s.length) {
      const commentEnd = endOfComment(s, i);
      const ch = s[i];
      if (commentEnd !== -1) {
        if (commentEnd === s.length && s[i + 1] === '*') {
          closeOf(s, i + 2, '*/', 'block comment');
        }
        i = this.add('comment', i, commentEnd);
      } else if (ch === "'" || ch === '"') {
        i = this.add('literal', i, endOfString(s, i));
      } else if (ch === '`') i = this.template(i + 1);
      else if (
        ch === '<' &&
        /[A-Za-z>]/.test(s[i + 1]) &&
        JSX_AFTER.test(code)
      ) {
        i = this.element(i);
        code += ')';
      } else {
        if (ch === '{') depth += 1;
        else if (ch === '}' && depth-- === 0) return i + 1;
        code = (code + ch).slice(-16);
        i += 1;
      }
    }
    throw new UnscannableError('unclosed { expression');
  }

  /**
   * A template literal from just past its backtick; returns past its close.
   * It stays code so the comments of its `${}` expressions do not overlap it.
   */
  template(i) {
    const s = this.s;
    while (i < s.length) {
      if (s[i] === '\\') i += 2;
      else if (s[i] === '`') return i + 1;
      else if (s.startsWith('${', i)) i = this.expression(i + 2);
      else i += 1;
    }
    throw new UnscannableError('unterminated template literal');
  }
}

/**
 * @returns {Array<{ kind: 'code' | 'comment' | 'literal', text: string }>}
 * @throws {UnscannableError} on a construct left open.
 */
export function tokenizeAstro(source) {
  const scanner = new AstroScanner(String(source ?? ''));
  scanner.text(scanner.frontmatter(), false);
  scanner.spans.sort((a, b) => a.start - b.start);
  return partsFromSpans(scanner.s, scanner.spans);
}
