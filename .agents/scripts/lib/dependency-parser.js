import {
  parseFooterBlockedByIds,
  parseFooterBlocksIds,
} from './story-body/footer-block.js';

/**
 * Footer-scoped and strict: only a standalone `blocked by #N` line in the
 * `---` footer declares an edge. Prose mentions elsewhere never gate, so a
 * hand-written edge must live in the footer.
 */
export function parseBlockedBy(body) {
  return parseFooterBlockedByIds(body);
}

/**
 * Footer-scoped like `parseBlockedBy`: only a standalone `blocks #N` line in
 * the `---` footer declares a parent, because the cascade marks that parent
 * `agent::done`.
 */
export function parseBlocks(body) {
  return parseFooterBlocksIds(body);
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

const METADATA_FIELD_KEYS = [
  'Persona',
  'Mode',
  'Skills',
  'Focus Areas',
  'Protocol Version',
];
const METADATA_FIELD_RES = new Map(
  METADATA_FIELD_KEYS.map((k) => [
    k,
    new RegExp(`\\*\\*${k}\\*\\*\\s*:?\\s*(.+)`, 'i'),
  ]),
);

/**
 * @returns {{ persona: string, mode: string, skills: string[], focusAreas: string[], protocolVersion: string }}
 */
export function parseTaskMetadata(body) {
  const defaults = {
    persona: 'engineer',
    mode: 'fast',
    skills: [],
    focusAreas: [],
    protocolVersion: '',
  };

  if (!body) return defaults;

  const metaMatch = body.match(/##\s*Metadata\s*([\s\S]*?)(?=\n##|$)/i);
  if (!metaMatch) return defaults;

  const block = metaMatch[1];

  function extractField(key) {
    const re = METADATA_FIELD_RES.get(key);
    const m = re ? block.match(re) : null;
    return m ? m[1].trim() : null;
  }

  function extractList(key) {
    const raw = extractField(key);
    if (!raw) return [];
    return raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }

  return {
    persona: extractField('Persona') || defaults.persona,
    mode: extractField('Mode') || defaults.mode,
    skills: extractList('Skills'),
    focusAreas: extractList('Focus Areas'),
    protocolVersion:
      extractField('Protocol Version') || defaults.protocolVersion,
  };
}
