/**
 * A workflow's Claude-only description: the `claude-description` frontmatter
 * key, its rewrite into a command file's `description`, and its ceilings.
 */

/**
 * Ceilings for a workflow's `claude-description`: one entry, and the payload
 * total. Claude Code budgets its skill listing at 1% of the context window and
 * drops the least-invoked descriptions past it
 * (https://code.claude.com/docs/en/skills, read 2026-12-06). 3,000 is half the
 * listing on a 200k-token model.
 */
export const CLAUDE_DESCRIPTION_MAX = 150;
export const CLAUDE_DESCRIPTION_TOTAL_MAX = 3000;

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/;
const BEFORE_KEY = /\r?\n(?=[A-Za-z][\w-]*\s*:)/;
const SHORT_KEY = 'claude-description';
const BLOCK_SCALAR = /^[ \t]*[>|][-+]?[ \t]*(?=\r?\n|$)/;
const PLAIN_UNSAFE = /^[^A-Za-z0-9]|: | #|:$/;

/**
 * Frontmatter split into one block per column-0 key.
 *
 * @param {string} content
 * @returns {{ block: string, keys: string[] } | null}
 */
function frontmatterKeys(content) {
  const frontmatter = String(content).match(FRONTMATTER);
  if (!frontmatter) return null;
  return { block: frontmatter[0], keys: frontmatter[1].split(BEFORE_KEY) };
}

/**
 * A workflow's `claude-description` as one whitespace-collapsed line, inline
 * or folded; `null` when the key is absent or empty.
 *
 * @param {string} content - Raw workflow `.md` content.
 * @returns {string | null}
 */
export function claudeDescription(content) {
  const key = frontmatterKeys(content)?.keys.find((k) =>
    k.startsWith(`${SHORT_KEY}:`),
  );
  if (key === undefined) return null;
  const value = key
    .slice(SHORT_KEY.length + 1)
    .replace(BLOCK_SCALAR, '')
    .replace(/\s+/g, ' ')
    .trim();
  return value === '' ? null : value;
}

/**
 * `text` as a one-line YAML value. Block-scalar text is literal, so it is
 * quoted when a plain scalar would misread it; an inline value is already
 * the author's YAML and passes through.
 *
 * @param {string} key - The `claude-description` key block as authored.
 * @param {string} text - Its collapsed value.
 * @returns {string}
 */
function oneLineScalar(key, text) {
  const literal = BLOCK_SCALAR.test(key.slice(SHORT_KEY.length + 1));
  return literal && PLAIN_UNSAFE.test(text) ? JSON.stringify(text) : text;
}

/**
 * The Claude projection of a workflow's frontmatter: `description:` carries
 * the `claude-description` value on one line and that key is dropped. A
 * workflow without the key is returned unchanged.
 *
 * @param {string} content - Raw workflow `.md` content.
 * @returns {string}
 */
export function applyClaudeDescription(content) {
  const short = claudeDescription(content);
  if (short === null) return content;
  const { block, keys } = frontmatterKeys(content);
  const eol = block.includes('\r\n') ? '\r\n' : '\n';
  const shortAt = keys.findIndex((k) => k.startsWith(`${SHORT_KEY}:`));
  const longAt = keys.findIndex((k) => k.startsWith('description:'));
  const value = oneLineScalar(keys[shortAt], short);
  keys[longAt < 0 ? shortAt : longAt] = `description: ${value}`;
  if (longAt >= 0) keys.splice(shortAt, 1);
  return `---${eol}${keys.join(eol)}${eol}---${eol}${content.slice(block.length)}`;
}
