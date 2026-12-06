// The mechanical JSDoc tag rule: a delete or trim never drops a tag whose
// type says something the code does not show. Agents judge prose only.

const TRIVIAL_TYPE_RE =
  /^(?:string|number|boolean|bigint|symbol|void|any|unknown|\*|object|Object|Function|function|undefined|null|never|Array|Error|Date|RegExp|Buffer|URL)$/;
const ALWAYS_KEPT = new Set([
  'type',
  'typedef',
  'callback',
  'property',
  'prop',
  'template',
  'enum',
  'implements',
  'extends',
  'augments',
  'this',
  'satisfies',
  'import',
  'overload',
]);
const TYPED = new Set([
  'param',
  'arg',
  'argument',
  'returns',
  'return',
  'yields',
  'yield',
]);
const NAMED = new Set([
  'param',
  'arg',
  'argument',
  'property',
  'prop',
  'template',
  'typedef',
  'callback',
]);

/**
 * A bare primitive, `void`, `any`, a built-in name, or an array, promise or
 * union of those.
 * @param {string} type
 */
function isTrivialType(type) {
  let t = type
    .trim()
    .replace(/^\.\.\./, '')
    .replace(/^[?!]/, '')
    .replace(/=$/, '')
    .trim();
  if (/^\(.*\)$/.test(t)) t = t.slice(1, -1).trim();
  const promise = /^Promise<(.*)>$/.exec(t);
  if (promise) return isTrivialType(promise[1]);
  if (t.endsWith('[]')) return isTrivialType(t.slice(0, -2));
  if (!/[<{(]/.test(t) && t.includes('|')) {
    return t.split('|').every(isTrivialType);
  }
  return TRIVIAL_TYPE_RE.test(t);
}

function typeSpan(text) {
  const open = text.indexOf('{');
  if (open < 0) return null;
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    else if (text[i] === '}' && --depth === 0) return [open, i + 1];
  }
  return null;
}

function typeOf(text) {
  const span = typeSpan(text);
  return (
    span && text.slice(span[0] + 1, span[1] - 1).replace(/\n\s*\*\s?/g, ' ')
  );
}

function mustKeep(tag, text) {
  if (ALWAYS_KEPT.has(tag)) return true;
  if (!TYPED.has(tag)) return false;
  const type = typeOf(text);
  return type != null && !isTrivialType(type);
}

const blockText = (b) => b.lines.join('\n');
const forced = (b) => mustKeep(b.tag, blockText(b));

/** `<tag> <name>` — the identity a trimmed tag shares with its original. */
function identity(b) {
  const text = blockText(b);
  const span = typeSpan(text);
  const rest = (span ? text.slice(span[1]) : text.replace(/^.*?@\w+/s, ''))
    .replace(/\n\s*\*\s?/g, ' ')
    .trim();
  return NAMED.has(b.tag) ? `${b.tag} ${rest.split(/\s+/)[0]}` : b.tag;
}

function dropTrailingBlank(lines) {
  while (lines.length > 1 && isBlank(lines.at(-1))) lines.pop();
}

/** False while a tag's `{type}` is still open across lines. */
function typeClosed(b) {
  const text = b.lines.join('\n');
  return !text.includes('{') || typeSpan(text) !== null;
}

/** A multi-line block split into its opener, prose, tag blocks and closer. */
function parseBlock(text) {
  const lines = text.split('\n');
  if (lines.length < 3) return null;
  const [first, close] = [lines[0], lines.at(-1)];
  if (!/^\/\*\*\s*$/.test(first) || !/^\s*\*\/\s*$/.test(close)) return null;
  const pre = [];
  const blocks = [];
  for (const line of lines.slice(1, -1)) {
    const open = blocks.length > 0 && !typeClosed(blocks.at(-1));
    const tag = open ? null : /^\s*\*?\s*@(\w+)/.exec(line)?.[1];
    if (tag) blocks.push({ tag, lines: [line] });
    else if (blocks.length > 0) blocks.at(-1).lines.push(line);
    else pre.push(line);
  }
  for (const b of blocks) dropTrailingBlank(b.lines);
  return { first, pre, blocks, close };
}

const isBlank = (line) => /^\s*\*?\s*$/.test(line);

function assemble({ first, pre, blocks, close }, gap = false) {
  return [
    first,
    ...pre,
    ...(gap ? [close.replace(/\*\/\s*$/, '*')] : []),
    ...blocks.flatMap((b) => b.lines),
    close,
  ].join('\n');
}

/** The trimmed block with every forced tag of the original restored. */
function mergeTrim(original, trimmedText) {
  const gutter = original.close.replace(/\*\/\s*$/, '* ');
  const trimmed = parseBlock(trimmedText) ?? {
    first: original.first,
    pre: trimmedText
      .replace(/^\/\*+\s*|\s*\*+\/$/g, '')
      .split('\n')
      .map((line) => gutter + line.replace(/^\s*\*?\s?/, '')),
    blocks: [],
    close: original.close,
  };
  const gap =
    trimmed.blocks.length === 0 &&
    trimmed.pre.length > 0 &&
    !isBlank(trimmed.pre.at(-1));
  for (const b of original.blocks.filter(forced)) {
    const match = trimmed.blocks.find((k) => identity(k) === identity(b));
    if (!match) trimmed.blocks.push(b);
    else if (!forced(match)) match.lines = b.lines;
  }
  return assemble(trimmed, gap);
}

/** Offsets of every `@tag` that opens a tag: outside a `{type}`, after a gap. */
function tagStarts(text) {
  const starts = [];
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    else if (text[i] === '}') depth = Math.max(0, depth - 1);
    else if (
      text[i] === '@' &&
      depth === 0 &&
      /[\s*]/.test(text[i - 1] ?? '')
    ) {
      starts.push(i);
    }
  }
  return starts;
}

const braceDepth = (text) =>
  (text.match(/{/g)?.length ?? 0) - (text.match(/}/g)?.length ?? 0);

/** Any tag the rule could preserve, read without trusting the braces. */
const hasTypedTag = (text) =>
  [...text.matchAll(/@(\w+)/g)].some(
    ([, tag]) => ALWAYS_KEPT.has(tag) || TYPED.has(tag),
  );

/** Does any tag, in any layout, carry a type the rule preserves? */
function hasForcedTag(text) {
  const starts = tagStarts(text);
  return starts.some((at, n) => {
    const segment = text.slice(at, starts[n + 1] ?? text.length);
    return mustKeep(/^@(\w*)/.exec(segment)[1], segment);
  });
}

/**
 * What a delete or trim of a JSDoc block must become under the tag rule.
 *
 * @param {string} original the comment as it stands in source
 * @param {'delete' | 'trim'} action
 * @param {string} [trimmedText] the classifier's text, for a trim
 * @returns {string | undefined} the replacement (the original itself when the
 *   block must stay whole), or undefined when the rule has nothing to preserve
 */
export function resolveJsdoc(original, action, trimmedText) {
  if (!original.startsWith('/**')) return undefined;
  // Unbalanced braces make every type span a guess: keep the block whole.
  if (braceDepth(original) !== 0) {
    return hasTypedTag(original) ? original : undefined;
  }
  if (!hasForcedTag(original)) return undefined;
  const parsed = parseBlock(original);
  // A layout this parser cannot split is kept whole, never guessed at.
  if (!parsed?.blocks.some(forced)) return original;
  if (action === 'trim' && trimmedText) return mergeTrim(parsed, trimmedText);
  return assemble({ ...parsed, pre: [], blocks: parsed.blocks.filter(forced) });
}
