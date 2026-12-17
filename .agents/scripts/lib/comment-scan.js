/**
 * comment-scan.js — a dependency-free JavaScript comment tokenizer.
 *
 * It understands string, template (including nested `${}` expressions) and
 * regular-expression literals, so a `//` inside a URL or a `/*` inside a
 * regex is never mistaken for a comment. Regex-versus-division is decided by
 * the previous significant token, the heuristic every highlighter uses.
 */

const KEYWORDS_BEFORE_EXPRESSION = new Set([
  'return',
  'typeof',
  'instanceof',
  'in',
  'of',
  'new',
  'delete',
  'void',
  'throw',
  'case',
  'do',
  'else',
  'yield',
  'await',
]);

/**
 * Whether a `/` at the current position opens a regex literal, judged from the
 * code emitted so far.
 *
 * @param {string} code code-only text preceding the slash
 */
function slashOpensRegex(code) {
  const trimmed = code.trimEnd();
  if (trimmed === '') return true;
  const last = trimmed[trimmed.length - 1];
  if (/[\w$]/.test(last)) {
    const word = /[\w$]+$/.exec(trimmed)[0];
    return KEYWORDS_BEFORE_EXPRESSION.has(word);
  }
  return !/[)\].'"`]/.test(last);
}

export function endOfString(s, start) {
  const quote = s[start];
  let i = start + 1;
  while (i < s.length) {
    if (s[i] === '\\') i += 2;
    else if (s[i] === quote || s[i] === '\n') return i + 1;
    else i += 1;
  }
  return s.length;
}

function endOfRegex(s, start) {
  let i = start + 1;
  let inClass = false;
  while (i < s.length) {
    const ch = s[i];
    if (ch === '\\') i += 2;
    else if (ch === '\n') return i;
    else {
      if (ch === '[') inClass = true;
      else if (ch === ']') inClass = false;
      else if (ch === '/' && !inClass) {
        i += 1;
        while (i < s.length && /[a-z]/i.test(s[i])) i += 1;
        return i;
      }
      i += 1;
    }
  }
  return s.length;
}

/**
 * Index just past the comment opening at `i`, or -1 when none opens there.
 */
export function endOfComment(s, i) {
  if (s[i] !== '/') return -1;
  if (s[i + 1] === '/') {
    const nl = s.indexOf('\n', i);
    return nl === -1 ? s.length : nl;
  }
  if (s[i + 1] === '*') {
    const close = s.indexOf('*/', i + 2);
    return close === -1 ? s.length : close + 2;
  }
  return -1;
}

/**
 * A single-pass scanner. `templateStack` holds the brace depth at which each
 * open template `${` expression began, so its closing `}` resumes the template.
 */
class CommentScanner {
  constructor(s) {
    this.s = s;
    /** @type {Array<{ kind: 'code' | 'comment' | 'literal', text: string }>} */
    this.parts = [];
    this.code = '';
    this.tail = '';
    this.templateStack = [];
    this.braceDepth = 0;
  }

  remember(text) {
    this.tail = (this.tail + text).slice(-64);
  }

  pushCode(ch) {
    this.code += ch;
    this.remember(ch);
  }

  /**
   * @param {'comment' | 'literal'} kind
   */
  pushOther(kind, start, end) {
    if (this.code) this.parts.push({ kind: 'code', text: this.code });
    this.code = '';
    const text = this.s.slice(start, end);
    this.parts.push({ kind, text });
    if (kind === 'literal') this.remember(text);
    return end;
  }

  /**
   * Scan template text from `start` to the closing backtick or the next `${`.
   */
  endOfTemplate(start) {
    const s = this.s;
    let j = start;
    while (j < s.length) {
      if (s[j] === '\\') j += 2;
      else if (s[j] === '`') return j + 1;
      else if (s[j] === '$' && s[j + 1] === '{') {
        this.templateStack.push(this.braceDepth);
        this.braceDepth += 1;
        return j + 2;
      } else j += 1;
    }
    return s.length;
  }

  /**
   * End of the literal opening at `i`, or -1 when none opens there.
   */
  endOfLiteral(i) {
    const ch = this.s[i];
    if (ch === "'" || ch === '"') return endOfString(this.s, i);
    if (ch === '`') return this.endOfTemplate(i + 1);
    if (ch === '/' && slashOpensRegex(this.tail)) return endOfRegex(this.s, i);
    return -1;
  }

  /**
   * Consume a brace at `i`; a `}` closing a template expression resumes the
   * template as a literal.
   */
  brace(i) {
    const ch = this.s[i];
    if (ch === '{') this.braceDepth += 1;
    else {
      this.braceDepth -= 1;
      const top = this.templateStack[this.templateStack.length - 1];
      if (this.templateStack.length > 0 && top === this.braceDepth) {
        this.templateStack.pop();
        return this.pushOther('literal', i, this.endOfTemplate(i + 1));
      }
    }
    this.pushCode(ch);
    return i + 1;
  }

  step(i) {
    const commentEnd = endOfComment(this.s, i);
    if (commentEnd !== -1) return this.pushOther('comment', i, commentEnd);
    const literalEnd = this.endOfLiteral(i);
    if (literalEnd !== -1) return this.pushOther('literal', i, literalEnd);
    if (this.s[i] === '{' || this.s[i] === '}') return this.brace(i);
    this.pushCode(this.s[i]);
    return i + 1;
  }
}

/**
 * @returns {Array<{ kind: 'code' | 'comment' | 'literal', text: string }>}
 */
export function tokenizeComments(source) {
  const scanner = new CommentScanner(String(source ?? ''));
  let i = 0;
  while (i < scanner.s.length) i = scanner.step(i);
  if (scanner.code) scanner.parts.push({ kind: 'code', text: scanner.code });
  return scanner.parts;
}

export function extractComments(source) {
  return tokenizeComments(source)
    .filter((p) => p.kind === 'comment')
    .map((p) => p.text);
}
