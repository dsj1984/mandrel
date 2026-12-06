/**
 * Friction-signal emit helper shared by the baseline gates. The gate
 * supplies the violation payload; this helper owns the canonical envelope
 * shape (`kind`/`ts`/`emitter`) and swallows append errors after a warn
 * so observability outages never block a gate run.
 *
 * `details` is always an object; a string is wrapped as `{ message }`.
 */

import { appendSignal } from '../signals/index.js';

export async function emitFrictionSignal({
  storyId,
  epicId,
  category,
  tool,
  details,
  payload,
  config,
  logger = console,
  logLabel = 'gate',
  appendSignalFn = appendSignal,
}) {
  if (!storyId || !epicId) return;
  const detailsObj =
    typeof details === 'string'
      ? { message: details }
      : details && typeof details === 'object'
        ? details
        : {};
  try {
    await appendSignalFn({
      epicId,
      storyId,
      signal: {
        kind: 'friction',
        ts: new Date().toISOString(),
        epicId,
        storyId,
        category,
        emitter: { tool },
        details: detailsObj,
        ...payload,
      },
      config,
    });
  } catch (err) {
    logger.warn(
      `[${logLabel}] friction signal append failed: ${err?.message ?? err}`,
    );
  }
}
