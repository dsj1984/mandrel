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
function mergeTrim(original, trimmedText, source) {
  // A short trimmed block that carries tags of its own cannot be merged
  // without risking a duplicate: the comment is kept as it was.
  if (!parseBlock(trimmedText) && /(?<=^|[\s*])@\w/.test(trimmedText)) {
    return source;
  }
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
  // Tags follow the original, in its order: a forced tag verbatim, since its
  // type is not the classifier's to judge; any other only where the trim kept it.
  const kept = new Map(trimmed.blocks.map((k) => [identity(k), k]));
  trimmed.blocks = original.blocks
    .map((b) => (forced(b) ? b : kept.get(identity(b))))
    .filter(Boolean);
  return assemble(trimmed, gap);
}

/**
 * How many tags the rule must preserve, read tag by tag so a stray brace
 * elsewhere in the block cannot hide one. A type whose braces do not close
 * counts: what cannot be read is kept.
 */
function forcedTagCount(text) {
  const tags = [...text.matchAll(/(?<=^|[\s*])@(\w+)/g)].filter(
    ([, tag]) => ALWAYS_KEPT.has(tag) || TYPED.has(tag),
  );
  return tags.filter(([, tag], n) => {
    if (ALWAYS_KEPT.has(tag)) return true;
    const segment = text.slice(
      tags[n].index,
      tags[n + 1]?.index ?? text.length,
    );
    const type = typeOf(segment);
    return type === null ? segment.includes('{') : !isTrivialType(type);
  }).length;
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
  const expected = forcedTagCount(original);
  if (expected === 0) return undefined;
  const parsed = parseBlock(original);
  // Kept whole unless the block parser accounts for every tag the count found.
  if (parsed?.blocks.filter(forced).length !== expected) return original;
  if (action === 'trim' && trimmedText) {
    return mergeTrim(parsed, trimmedText, original);
  }
  return assemble({ ...parsed, pre: [], blocks: parsed.blocks.filter(forced) });
}
