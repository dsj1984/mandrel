import { Minimatch } from 'minimatch';

const BASE_OPTIONS = Object.freeze({ platform: 'linux', nocomment: true });

// `dir/**` also matches `dir` itself, as picomatch did; `!dir/**` excludes it.
function compile(pattern, opts) {
  const options = { ...BASE_OPTIONS, ...opts };
  const mm = new Minimatch(pattern, options);
  if (!pattern.endsWith('/**')) return (file) => mm.match(file);
  const dir = new Minimatch(pattern.slice(0, -3), options);
  return mm.negate
    ? (file) => mm.match(file) && dir.match(file)
    : (file) => mm.match(file) || dir.match(file);
}

/**
 * @param {string|string[]} patterns A path matches when ANY pattern does.
 * @param {{ dot?: boolean }} [opts]
 * @returns {(file: string) => boolean}
 */
export function globMatcher(patterns, opts = {}) {
  const matchers = [patterns].flat().map((p) => compile(p, opts));
  return (file) => matchers.some((match) => match(file));
}

/**
 * @param {{ dot?: boolean }} [opts]
 */
export function isGlobMatch(file, patterns, opts = {}) {
  return globMatcher(patterns, opts)(file);
}

/**
 * The pattern that matches exactly `file` and nothing else: every character
 * a glob gives meaning to is escaped, braces and a leading `!` included.
 */
export function escapeGlob(file) {
  return file.replace(/[\\*?[\]{}()!+@|,]/g, '\\$&');
}

const hasMagic = (segment) => new Minimatch(segment, BASE_OPTIONS).hasMagic();

/**
 * Split a glob into its static directory prefix and whether it has magic. A
 * literal path is its own base; a leading `!` is not part of the base.
 *
 * @returns {{ base: string, isGlob: boolean }}
 */
export function scanGlob(glob) {
  const text = String(glob).replace(/^!/, '');
  const segments = text.split('/');
  const firstMagic = segments.findIndex(hasMagic);
  if (firstMagic === -1) return { base: text, isGlob: false };
  const base = segments.slice(0, firstMagic).join('/');
  return {
    base: base === '' && text.startsWith('/') ? '/' : base,
    isGlob: true,
  };
}
