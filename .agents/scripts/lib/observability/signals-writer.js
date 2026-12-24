/**
 * Append-only writer and readers for per-Story `signals.ndjson`. Best-effort:
 * failures are logged, never thrown. No buffering — emitters run in
 * sub-agents that may exit abruptly.
 */

import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';

import { signalsFile } from '../config/temp-paths.js';
import { Logger } from '../Logger.js';
import { validateSignal } from './signal-validator.js';

function validateOrDrop(record, label) {
  const { valid, violatingField, message } = validateSignal(record);
  if (valid) return true;
  Logger.warn(
    `signals-writer: dropping schema-invalid ${label} record — violating field '${violatingField}' (${message}).`,
  );
  return false;
}

async function appendOne(targetPath, record) {
  let line;
  try {
    line = `${JSON.stringify(record)}\n`;
  } catch (err) {
    Logger.warn(
      `signals-writer: failed to serialise record for ${targetPath}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return false;
  }

  try {
    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    await fs.appendFile(targetPath, line, 'utf8');
    return true;
  } catch (err) {
    Logger.warn(
      `signals-writer: append failed for ${targetPath}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return false;
  }
}

/**
 * @param {{ epicId: number, storyId: number, signal: unknown, config?: object }} args
 */
export async function appendSignal(args) {
  const { epicId, storyId, signal, config } = args ?? {};
  let target;
  try {
    target = signalsFile(epicId, storyId, config);
  } catch (err) {
    Logger.warn(
      `signals-writer: invalid epicId/storyId for appendSignal: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return false;
  }
  if (!validateOrDrop(signal, 'signal')) return false;
  return appendOne(target, signal);
}

/**
 * Shared reader spine; malformed lines and callback throws are skipped.
 *
 * @param {(parsed: unknown, lineNumber: number) => unknown | Promise<unknown>} cb
 * @returns {Promise<{ linesRead: number, linesParsed: number, missing: boolean }>}
 */
async function forEachLineIn(target, cb, label) {
  try {
    await fs.access(target);
  } catch {
    return { linesRead: 0, linesParsed: 0, missing: true };
  }

  let linesRead = 0;
  let linesParsed = 0;
  const stream = createReadStream(target, { encoding: 'utf8' });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });

  try {
    for await (const rawLine of rl) {
      linesRead += 1;
      if (rawLine.length === 0) continue;
      let parsed;
      try {
        parsed = JSON.parse(rawLine);
      } catch (err) {
        Logger.warn(
          `signals-writer: malformed JSON at ${target}:${linesRead} (${
            err instanceof Error ? err.message : String(err)
          })`,
        );
        continue;
      }
      linesParsed += 1;
      try {
        await cb(parsed, linesRead);
      } catch (err) {
        Logger.warn(
          `signals-writer: ${label} cb threw at ${target}:${linesRead}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
  } catch (err) {
    Logger.warn(
      `signals-writer: ${label} read failed for ${target}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }

  return { linesRead, linesParsed, missing: false };
}

/**
 * @param {(parsed: unknown, lineNumber: number) => unknown | Promise<unknown>} cb
 * @returns {Promise<{ linesRead: number, linesParsed: number, missing: boolean }>}
 */
export async function forEachLine(epicId, storyId, cb, config) {
  if (typeof cb !== 'function') {
    Logger.warn('signals-writer: forEachLine called without a callback');
    return { linesRead: 0, linesParsed: 0, missing: false };
  }

  let target;
  try {
    target = signalsFile(epicId, storyId, config);
  } catch (err) {
    Logger.warn(
      `signals-writer: invalid epicId/storyId for forEachLine: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return { linesRead: 0, linesParsed: 0, missing: false };
  }

  return forEachLineIn(target, cb, 'forEachLine');
}
