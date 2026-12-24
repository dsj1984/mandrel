/** The one reader of an append-only NDJSON ledger and its rotated generation. */

import fs from 'node:fs/promises';

function parseLine(line) {
  try {
    const record = JSON.parse(line);
    return record ? [record] : [];
  } catch {
    return [];
  }
}

async function readGeneration(file) {
  try {
    return (await fs.readFile(file, 'utf8')).split('\n').flatMap(parseLine);
  } catch {
    return [];
  }
}

/**
 * Every record in an NDJSON ledger and its rotated generation; an absent file
 * or a torn line is no record.
 *
 * @param {string} file
 * @param {string|null} [since] keeps records whose `ts` is on or after it.
 * @returns {Promise<object[]>}
 */
export async function readLedger(file, since = null) {
  const records = [
    ...(await readGeneration(`${file}.1`)),
    ...(await readGeneration(file)),
  ];
  return since ? records.filter((r) => String(r.ts) >= since) : records;
}
