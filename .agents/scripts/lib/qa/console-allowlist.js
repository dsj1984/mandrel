/**
 * console-allowlist.js — deterministic console-message → ledger-item filter.
 * Each console error the allowlist does not match becomes one item;
 * `qa.consoleAllowlist` patterns suppress expected noise.
 */

/**
 * @type {ReadonlySet<string>}
 */
const ERROR_LEVELS = new Set(['error', 'severe']);

/**
 * Capture surfaces disagree on field names, so accept the common spellings.
 *
 * @returns {{ level: string, text: string }}
 */
function normaliseMessage(message) {
  if (message == null || typeof message !== 'object') {
    return { level: '', text: typeof message === 'string' ? message : '' };
  }
  const record = /** @type {Record<string, unknown>} */ (message);
  const rawLevel = record.level ?? record.type ?? record.severity ?? '';
  const rawText = record.text ?? record.message ?? record.value ?? '';
  return {
    level: String(rawLevel).toLowerCase(),
    text: String(rawText),
  };
}

/**
 * Case-sensitive substring match (not regex, so operators never escape
 * metacharacters). A blank pattern is ignored — it would swallow every error.
 */
export function isAllowlisted(text, allowlist) {
  if (!Array.isArray(allowlist) || allowlist.length === 0) {
    return false;
  }
  return allowlist.some((pattern) => {
    if (typeof pattern !== 'string' || pattern.trim() === '') {
      return false;
    }
    return text.includes(pattern);
  });
}

/** What a console error is recorded as unless the caller says otherwise. */
const CONSOLE_ITEM_DEFAULTS = Object.freeze({
  class: 'product-bug',
  severity: 'medium',
  coverage: 'unknown',
});

const EMPTY_MESSAGE = 'Console error with no text';

/**
 * The title is the first line, so a stack trace below it does not decide the
 * item's identity.
 *
 * @param {string} text
 * @param {object} fields
 */
function buildItem(text, fields) {
  const evidence = text.trim() || EMPTY_MESSAGE;
  return {
    ...CONSOLE_ITEM_DEFAULTS,
    ...fields,
    title: evidence.split('\n', 1)[0].trim(),
    evidence,
    missingTest: null,
  };
}

/**
 * Ledger items in capture order, without the id the ledger assigns. The text
 * is not redacted here: the allowlist has to match what was logged.
 *
 * @param {Array<unknown>} messages Captured console messages.
 * @param {string[]} [allowlist]
 * @param {{ class?: string, severity?: string, coverage?: string, environment?: string }} [fields]
 *   Recorded on every item, over the defaults.
 * @returns {Array<object>}
 */
export function filterConsoleMessages(messages, allowlist = [], fields = {}) {
  if (!Array.isArray(messages)) {
    return [];
  }
  return messages
    .map(normaliseMessage)
    .filter(({ level }) => ERROR_LEVELS.has(level))
    .filter(({ text }) => !isAllowlisted(text, allowlist))
    .map(({ text }) => buildItem(text, fields));
}
