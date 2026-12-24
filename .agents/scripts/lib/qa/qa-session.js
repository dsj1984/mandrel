/**
 * QA session resolution and ledger reads. A resumed session-id reads its
 * NDJSON ledger and carries the open items forward as the backlog. This
 * module only reads; `ledger-store.js` writes.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { tempRootFrom } from '../config/temp-paths.js';

const QA_LEDGER_DIRNAME = 'qa';

/**
 * Only two outcomes close an item: dismissed, or filed with its Story
 * recorded. Everything else is offered again, a deferred item included.
 *
 * @param {{ disposition?: unknown, routedTo?: unknown }} item
 */
export function isBacklog(item) {
  if (item?.disposition === 'dismiss') return false;
  return !(item?.disposition === 'file' && item.routedTo);
}

/**
 * Filesystem-safe slug; guards against a hostile label escaping `qa/`.
 */
function slugifySessionId(raw) {
  const slug = String(raw)
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  return slug.length > 0 ? slug : deriveSessionId();
}

/**
 * Date-prefixed with short entropy so same-day runs never collide.
 */
function deriveSessionId() {
  const date = new Date().toISOString().slice(0, 10);
  const entropy = crypto.randomBytes(4).toString('hex');
  return `qa-${date}-${entropy}`;
}

/**
 * @param {{ sessionId?: string, env?: NodeJS.ProcessEnv }} [opts]
 */
export function resolveSessionId(opts = {}) {
  const explicit = opts.sessionId;
  if (typeof explicit === 'string' && explicit.trim().length > 0) {
    return slugifySessionId(explicit);
  }
  const fromEnv = (opts.env ?? process.env).QA_SESSION_ID;
  if (typeof fromEnv === 'string' && fromEnv.trim().length > 0) {
    return slugifySessionId(fromEnv);
  }
  return deriveSessionId();
}

export function ledgerPathFor(sessionId, config) {
  const slug = slugifySessionId(sessionId);
  return path.join(tempRootFrom(config), QA_LEDGER_DIRNAME, `${slug}.ndjson`);
}

/**
 * `null` for a line that holds no item, so a crashed run's partial ledger
 * still resumes.
 *
 * @returns {object|null}
 */
export function parseLedgerLine(line) {
  try {
    const value = JSON.parse(line);
    return value && typeof value === 'object' && !Array.isArray(value)
      ? value
      : null;
  } catch {
    return null;
  }
}

/**
 * @param {{ fsImpl?: typeof fs }} [opts]
 * @returns {{ exists: boolean, items: object[], backlog: object[], unreadableLines: number }}
 */
export function readLedger(ledgerPath, opts = {}) {
  const fsImpl = opts.fsImpl ?? fs;
  if (!fsImpl.existsSync(ledgerPath)) {
    return { exists: false, items: [], backlog: [], unreadableLines: 0 };
  }
  const raw = fsImpl.readFileSync(ledgerPath, 'utf8');
  const lines = raw.split('\n').filter((line) => line.trim().length > 0);
  const items = lines.map(parseLedgerLine).filter(Boolean);
  return {
    exists: true,
    items,
    backlog: items.filter(isBacklog),
    unreadableLines: lines.length - items.length,
  };
}

/**
 * `reused: true` means a ledger exists and the run must append to it.
 *
 * @param {{
 *   sessionId?: string,
 *   config?: object,
 *   env?: NodeJS.ProcessEnv,
 *   fsImpl?: typeof fs,
 * }} [opts]
 * @returns {{
 *   sessionId: string,
 *   ledgerPath: string,
 *   reused: boolean,
 *   items: object[],
 *   backlog: object[],
 *   unreadableLines: number,
 * }}
 */
export function resolveQaSession(opts = {}) {
  const sessionId = resolveSessionId({
    sessionId: opts.sessionId,
    env: opts.env,
  });
  const ledgerPath = ledgerPathFor(sessionId, opts.config);
  const { exists, ...ledger } = readLedger(ledgerPath, {
    fsImpl: opts.fsImpl,
  });
  return { sessionId, ledgerPath, reused: exists, ...ledger };
}
