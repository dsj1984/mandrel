/** The ratchet commands' lenient read of a committed baseline file. */

import fs from 'node:fs';

/** `null` when the file is missing, unparseable or not an object. */
export function readJsonBaseline(baselinePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}
