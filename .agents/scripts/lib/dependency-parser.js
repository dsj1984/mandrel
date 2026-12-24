import { parseFooterBlockedByIds } from './story-body/footer-block.js';

/**
 * Footer-scoped and strict: only a standalone `blocked by #N` line in the
 * `---` footer declares an edge. Prose mentions elsewhere never gate, so a
 * hand-written edge must live in the footer.
 */
export function parseBlockedBy(body) {
  return parseFooterBlockedByIds(body);
}

/**
 * Line-anchored `Epic: #N`, so prose like "this Epic: #…" cannot match.
 */
export function extractEpicIdFromBody(body) {
  if (!body) return null;
  const m = body.match(/^Epic:\s*#(\d+)/im);
  return m ? Number.parseInt(m[1], 10) : null;
}

export function isSafeBranchComponent(value) {
  return /^[a-zA-Z0-9._\-/]+$/.test(value);
}
