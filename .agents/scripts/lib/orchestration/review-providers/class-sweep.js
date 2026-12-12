/**
 * review-providers/class-sweep.js — one follow-up pass over the diff for each
 * CRITICAL still blocking after grounding and verification, asking for every
 * other location of the same defect. The locations join that finding's
 * `instances` (deduplicated, marked `swept`), so one fix commit covers the
 * class and a later raise at a swept location is the same survival chain.
 *
 * `BUG_CLASS_RULE` already asks the reviewer for every instance; one pass
 * does not reliably list them, hence a second. The sweep only adds: it never
 * changes a severity or removes an instance, and a call that errors leaves
 * its findings as they were and records a degradation.
 *
 * @typedef {import('./types.js').Finding} Finding
 * @typedef {import('./degraded-gates.js').GateDegradation} GateDegradation
 */

import os from 'node:os';

import { gitSpawn } from '../../git-utils.js';
import { isObject } from '../../json-utils.js';
import { PROJECT_ROOT } from '../../project-root.js';
import { clip } from './claude-verdict.js';
import { diffChunks, runClaude } from './code-review.js';
import { hasVerifier, MAX_IN_FLIGHT, runPooled } from './critical-verifier.js';
import { canonicalClass, checkerBackedFamilies } from './finding-families.js';
import { findingId, findingInstances } from './finding-identity.js';
import { readDiff } from './generated-diff.js';
import { probeClaudeCli } from './security-review.js';

/** Distinct classes swept per run, in finding order. */
const MAX_SWEPT_CLASSES = 3;
const SWEEP_TIMEOUT_MS = 5 * 60 * 1000;
const BODY_LIMIT = 2000;
const DEGRADATION_BASE = Object.freeze({
  tool: 'class-sweep',
  gate: 'codeReview',
  surface: 'class-sweep',
});

const LOCATION = {
  type: 'object',
  properties: { file: { type: 'string' }, line: { type: 'integer' } },
  required: ['file'],
};
const SWEEP_SCHEMA_JSON = JSON.stringify({
  type: 'object',
  properties: {
    sweeps: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          finding: { type: 'integer' },
          locations: { type: 'array', items: LOCATION },
        },
        required: ['finding', 'locations'],
      },
    },
  },
  required: ['sweeps'],
});

/** No tools: the diff in the prompt is all it reads. */
const SWEEP_ARGS = Object.freeze([
  '--print',
  '--output-format',
  'json',
  '--json-schema',
  SWEEP_SCHEMA_JSON,
  '--setting-sources',
  'user',
  '--strict-mcp-config',
  '--tools',
  '',
]);

const blocking = (f) =>
  f?.severity === 'critical' && !f.unverified && !f.ungrounded;

/** A class-less finding is a class of its own. */
const classOf = (f) => canonicalClass(f.class) || findingId(f);

/**
 * The blocking CRITICALs of the first `MAX_SWEPT_CLASSES` classes; a
 * checker-backed family is its checker's to sweep.
 *
 * @param {Finding[]} findings
 * @param {Set<string>} backed
 * @returns {number[]} indexes into `findings`.
 */
function sweepTargets(findings, backed) {
  const classes = new Set();
  const targets = [];
  findings.forEach((f, i) => {
    if (!blocking(f) || backed.has(canonicalClass(f.class))) return;
    const cls = classOf(f);
    if (!classes.has(cls) && classes.size >= MAX_SWEPT_CLASSES) return;
    classes.add(cls);
    targets.push(i);
  });
  return targets;
}

function buildSweepPrompt(defects, diff, { baseRef, headRef }, slice) {
  return (
    `A code reviewer raised the defects below against the change \`${baseRef}...${headRef}\`. ` +
    'For each one, list every OTHER location in the diff below where the same ' +
    'defect appears: the same mistake, not a different bug. Give the file and ' +
    'the line in the new version. Leave out locations already in `instances`, ' +
    'and give an empty list when there is none.' +
    (slice ? ` The diff is ${slice} of one change, split for size.` : '') +
    ' Answer as JSON: {"sweeps":[{"finding":0,"locations":[{"file":"...","line":1}]}]}\n\n' +
    `<defects>\n${JSON.stringify(defects, null, 2)}\n</defects>\n\n` +
    `<diff>\n${diff}\n</diff>\n`
  );
}

const defectOf = (f, index) => ({
  finding: index,
  title: f.title,
  body: typeof f.body === 'string' ? f.body.slice(0, BODY_LIMIT) : '',
  class: f.class ?? null,
  instances: findingInstances(f),
});

function tryParseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** @returns {{ sweeps: object[] } | { error: string }} */
function parseSweep(result) {
  const envelope = result.status === 0 ? tryParseJson(result.stdout) : null;
  const ok =
    isObject(envelope) &&
    envelope.subtype === 'success' &&
    envelope.is_error !== true;
  const payload = ok
    ? isObject(envelope.structured_output)
      ? envelope.structured_output
      : tryParseJson(String(envelope.result ?? ''))
    : null;
  if (isObject(payload) && Array.isArray(payload.sweeps)) {
    return { sweeps: payload.sweeps };
  }
  return result.status === 0
    ? { error: 'sweep output did not parse' }
    : {
        error: `claude --print exited ${result.status}: ${clip(result.stderr || result.stdout) || '<no output>'}`,
      };
}

/** One sweep call; never throws. */
async function runSweep(prompt, ctx) {
  try {
    return parseSweep(
      await runClaude(SWEEP_ARGS, {
        cwd: os.tmpdir(),
        input: prompt,
        timeout: SWEEP_TIMEOUT_MS,
        run: ctx.spawnFn,
        platform: ctx.platform,
      }),
    );
  } catch (err) {
    return { error: clip(err?.message ?? err) };
  }
}

const isLocation = (l) =>
  isObject(l) &&
  typeof l.file === 'string' &&
  l.file.length > 0 &&
  (l.line === undefined || Number.isInteger(l.line));

/** @param {{ file: string, line?: number }} i */
const locationKey = (i) => `${i.file}:${i.line ?? ''}`;

/** `f` with `locations` appended to its instances, each new one marked swept. */
function withSwept(f, locations) {
  const instances = findingInstances(f);
  const seen = new Set(instances.map(locationKey));
  const added = [];
  for (const l of locations.filter(isLocation)) {
    const key = locationKey(l);
    if (seen.has(key)) continue;
    seen.add(key);
    added.push({
      file: l.file,
      ...(Number.isInteger(l.line) ? { line: l.line } : {}),
      swept: true,
    });
  }
  return added.length > 0 ? { ...f, instances: [...instances, ...added] } : f;
}

const degradation = (reason) => ({ ...DEGRADATION_BASE, reason });

const titles = (findings, targets) =>
  targets.map((i) => `"${findings[i].title}"`).join(', ');

/** The diff chunks to sweep, or a degradation when there is no diff to read. */
function sweepDiff(reviewInput, opts) {
  const diff = readDiff(
    opts.gitSpawnFn ?? gitSpawn,
    reviewInput,
    opts.cwd ?? PROJECT_ROOT,
  );
  if ('reason' in diff) return { reason: diff.reason };
  return { chunks: diffChunks(diff.text, reviewInput.maxChunkChars) };
}

/**
 * Sweep each blocking CRITICAL's class across the diff: one call per review
 * chunk for every target at once, through the verifier's pool. A review with
 * no verifier gets no sweep.
 *
 * @param {{ findings: Finding[], reviewInput: { baseRef: string,
 *   headRef: string, maxChunkChars?: number }, opts: object,
 *   config?: object }} args
 * @returns {Promise<{ findings: Finding[], degradations: GateDegradation[] }>}
 */
export async function sweepClasses({ findings, reviewInput, opts, config }) {
  const none = { findings, degradations: [] };
  if (!hasVerifier(opts)) return none;
  const targets = sweepTargets(findings, checkerBackedFamilies(config));
  if (targets.length === 0) return none;
  const seams = opts.verifier ?? {};
  const named = titles(findings, targets);
  if (!(seams.probeFn ?? probeClaudeCli)()) {
    return {
      findings,
      degradations: [
        degradation(`${named} not swept: claude CLI not found on PATH`),
      ],
    };
  }
  const diff = sweepDiff(reviewInput, opts);
  if (diff.reason) {
    return {
      findings,
      degradations: [degradation(`${named} not swept: ${diff.reason}`)],
    };
  }
  const chunks = diff.chunks.filter((c) => c.trim().length > 0);
  const defects = targets.map((i) => defectOf(findings[i], i));
  const ctx = {
    spawnFn: seams.spawnFn,
    platform: seams.platform ?? process.platform,
  };
  const results = await runPooled(
    chunks.map((chunk, n) => () => {
      const slice =
        chunks.length > 1 ? `chunk ${n + 1} of ${chunks.length}` : '';
      return runSweep(
        buildSweepPrompt(defects, chunk, reviewInput, slice),
        ctx,
      );
    }),
    MAX_IN_FLIGHT,
  );
  return merge(findings, targets, results, named);
}

function merge(findings, targets, results, named) {
  const found = new Map(targets.map((i) => [i, []]));
  const degradations = [];
  results.forEach((r, n) => {
    if ('error' in r) {
      degradations.push(
        degradation(`${named} not swept in chunk ${n + 1}: ${r.error}`),
      );
      return;
    }
    for (const s of r.sweeps) {
      if (isObject(s) && found.has(s.finding) && Array.isArray(s.locations)) {
        found.get(s.finding).push(...s.locations);
      }
    }
  });
  return {
    findings: findings.map((f, i) =>
      found.has(i) ? withSwept(f, found.get(i)) : f,
    ),
    degradations,
  };
}
