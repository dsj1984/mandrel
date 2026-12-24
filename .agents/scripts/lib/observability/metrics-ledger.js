/**
 * Size-capped rotation shared by the append-only NDJSON ledgers.
 */

import fs from 'node:fs/promises';

/** ~5000 records; rotation only fires on pathological accumulation. */
export const MAX_LEDGER_BYTES = 1024 * 1024;

/**
 * Roll over to `<file>.1` (replacing any prior) when the append would exceed
 * `maxBytes`.
 *
 * @returns {Promise<boolean>} true when a rotation happened.
 */
export async function rotateIfNeeded(filePath, incomingBytes, maxBytes) {
  let size = 0;
  try {
    size = (await fs.stat(filePath)).size;
  } catch {
    return false;
  }
  if (size + incomingBytes <= maxBytes) return false;
  await fs.rename(filePath, `${filePath}.1`);
  return true;
}
