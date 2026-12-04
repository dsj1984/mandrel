/**
 * Markdown anchor resolution on GitHub's terms, for link checkers that
 * validate a `#fragment` against the headings of the file it points at.
 *
 * @module lib/doc-anchors
 */

// GitHub's algorithm: lowercase, drop everything but letters, marks, digits,
// connector punctuation, spaces and hyphens, then each space becomes a hyphen.
export function slugifyHeading(text) {
  return text
    .replace(/<[^>]*>/g, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '')
    .replace(/ /g, '-');
}

/**
 * Anchors a Markdown file exposes: heading slugs with GitHub's `-N` suffix
 * for repeats, `{#id}` heading attributes, and `<a id|name="...">` targets.
 * @param {string} source
 * @param {string} masked `source` with code regions blanked, line for line,
 *   so a `#` inside a fence is not read as a heading.
 * @returns {Set<string>}
 */
export function collectAnchors(source, masked) {
  const anchors = new Set();
  const seen = new Map();
  const original = source.split('\n');
  const maskedLines = masked.split('\n');
  for (let i = 0; i < original.length; i++) {
    if (!/^#{1,6}\s/.test(maskedLines[i])) continue;
    let text = original[i].replace(/^#{1,6}\s+/, '').replace(/\s+#+\s*$/, '');
    const explicitId = text.match(/\s*\{#([^}\s]+)\}\s*$/);
    if (explicitId) {
      anchors.add(explicitId[1].toLowerCase());
      text = text.slice(0, explicitId.index);
    }
    const base = slugifyHeading(text);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    anchors.add(count === 0 ? base : `${base}-${count}`);
  }
  for (const m of source.matchAll(/<a\s[^>]*\b(?:id|name)="([^"]+)"/g)) {
    anchors.add(m[1].toLowerCase());
  }
  return anchors;
}

/**
 * The link's `#fragment`, percent-decoded and lowercased for comparison
 * against `collectAnchors`; `''` when the link carries none.
 * @param {string} target
 */
export function linkFragment(target) {
  const hash = target.indexOf('#');
  if (hash === -1) return '';
  const fragment = target.slice(hash + 1);
  try {
    return decodeURIComponent(fragment).toLowerCase();
  } catch {
    return fragment.toLowerCase();
  }
}
