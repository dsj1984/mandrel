/** A credited run that lost workers to host memory (exit 77), and the counts it reported. */

import { COVERAGE_HOST_RESOURCES_EXIT_CODE } from '../../coverage-capture.js';
import { isObject } from '../../json-utils.js';
import { RUNTIME_FRICTION_CATEGORIES } from '../../observability/runtime-friction.js';

const HOST_COUNT_KEYS = Object.freeze([
  'testsPassed',
  'testsFailed',
  'workersLost',
  'peakWorkerRssMb',
]);

/** One output line's `hostResources` object, else `null`; never throws. */
function hostResourcesFromLine(line) {
  try {
    const parsed = JSON.parse(line);
    return isObject(parsed) && isObject(parsed.hostResources)
      ? parsed.hostResources
      : null;
  } catch {
    return null;
  }
}

/**
 * The consumer's optional counts: the last output line that parses as a JSON
 * object with an object-valued `hostResources` key.
 *
 * @param {string} output
 * @returns {object|null}
 */
function parseHostResources(output) {
  const lines = String(output ?? '').split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line.startsWith('{')) continue;
    const found = hostResourcesFromLine(line);
    if (found) return found;
  }
  return null;
}

/** @param {object|null} counts */
function countsSuffix(counts) {
  const parts = HOST_COUNT_KEYS.filter((k) => Number.isFinite(counts?.[k])).map(
    (k) => `${k}: ${counts[k]}`,
  );
  return parts.length > 0 ? ` (${parts.join(', ')})` : '';
}

/**
 * A credited run that lost workers to host memory (exit 77): `blocked`, no
 * credit, one `host-resources` friction record. `ctx.hostResources` carries
 * the consumer's counts to the envelope.
 *
 * @param {object} ctx @param {string} name @param {string} output @param {object} extra
 * @returns {Promise<object>}
 */
export async function settleHostResources(ctx, name, output, extra) {
  const counts = parseHostResources(output);
  if (counts) ctx.hostResources = counts;
  try {
    await ctx.emitFriction({
      storyId: ctx.storyId,
      category: RUNTIME_FRICTION_CATEGORIES.HOST_RESOURCES,
      tool: 'story-handoff',
      details: {
        exitCode: COVERAGE_HOST_RESOURCES_EXIT_CODE,
        depositor: ctx.depositor,
        head: ctx.head?.slice(0, 12) ?? null,
        ...(counts ? { hostResources: counts } : {}),
      },
      config: ctx.config,
    });
  } catch {
    // Telemetry never changes the envelope.
  }
  return {
    name,
    outcome: 'failed',
    detail: `suite lost workers to host memory (exit ${COVERAGE_HOST_RESOURCES_EXIT_CODE})${countsSuffix(counts)} — no test failed, so do not re-run it unchanged on this host: use fewer workers, a larger host, or, when CI runs the suite with a coverage floor, have the capture script declare the slice over budget (exit 76) under delivery.quality.gates.coverage.onOverBudget: "defer-to-ci"`,
    reason: 'host-resources',
    stop: 'blocked',
    ...extra,
  };
}

/** The envelope's `hostResources` field, present only when the consumer reported counts. */
export function hostResourcesEnvelope(ctx) {
  return ctx.hostResources ? { hostResources: ctx.hostResources } : {};
}
