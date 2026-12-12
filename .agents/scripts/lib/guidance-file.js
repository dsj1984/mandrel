/**
 * guidance-file.js — reads a consumer guidance file (REVIEW.md, PLANNING.md)
 * that is rendered into an agent prompt as data. A missing, unreadable or
 * empty file is a no-op, so a prompt without guidance stays byte-identical.
 */

import fs from 'node:fs';
import path from 'node:path';
import { Logger } from './Logger.js';

export const MAX_GUIDANCE_CHARS = 8000;

/**
 * @param {{
 *   root: string,
 *   file: string,
 *   readFileFn?: (file: string) => string,
 *   warn?: (message: string) => void,
 * }} args `file` is relative to `root`; a path resolving outside it is not read.
 * @returns {{ text: string, file: string, omittedChars: number }|null}
 *   `text` is trimmed and cut at MAX_GUIDANCE_CHARS; `omittedChars` counts
 *   what the cut dropped.
 */
export function loadGuidanceFile({
  root,
  file,
  readFileFn = (abs) => fs.readFileSync(abs, 'utf8'),
  warn = (message) => Logger.warn(message),
}) {
  const absRoot = path.resolve(root);
  const abs = path.resolve(absRoot, file);
  const rel = path.relative(absRoot, abs);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    warn(`[guidance] ${file} resolves outside the project root; not read.`);
    return null;
  }
  let raw;
  try {
    raw = readFileFn(abs);
  } catch {
    return null;
  }
  const trimmed = String(raw).trim();
  if (trimmed.length === 0) return null;
  return {
    text: trimmed.slice(0, MAX_GUIDANCE_CHARS),
    file,
    omittedChars: Math.max(0, trimmed.length - MAX_GUIDANCE_CHARS),
  };
}
