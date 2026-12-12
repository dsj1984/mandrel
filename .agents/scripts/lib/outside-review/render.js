/**
 * Renders the audit report from a run's findings document, in the finding
 * block shape the `audit-to-stories` parser reads. Model text is untrusted:
 * it is flattened so it can open no heading, bullet or second tally line.
 */

import { sortBySeverity } from '../findings/severity.js';
import { createAjv } from '../util/ajv.js';

export const REPORT_FILE = 'audit-outside-results.md';

const TALLY_LEVELS = ['High', 'Medium', 'Low'];
const HOST_VERIFIED = 'source (host)';

const VERDICTS_SCHEMA = {
  type: 'object',
  required: ['verdicts'],
  additionalProperties: false,
  properties: {
    runId: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_-]*$' },
    verdicts: {
      type: 'object',
      additionalProperties: {
        type: 'object',
        required: ['verdict'],
        additionalProperties: false,
        properties: {
          verdict: { enum: ['confirmed', 'refuted'] },
          note: { type: 'string' },
        },
      },
    },
  },
};

/** @returns {string[]} one message per schema error; empty when valid */
export function schemaErrors(schema, value) {
  const validate = createAjv({ allErrors: true }).compile(schema);
  if (validate(value)) return [];
  return validate.errors.map((e) => `${e.instancePath || '/'} ${e.message}`);
}

/** Throws on a malformed verdicts file. */
export function parseVerdicts(raw) {
  const parsed = JSON.parse(raw);
  const errors = schemaErrors(VERDICTS_SCHEMA, parsed);
  if (errors.length > 0) {
    throw new Error(`the verdicts file is invalid: ${errors.join('; ')}`);
  }
  return parsed;
}

const flat = (value) =>
  String(value ?? '')
    .replace(/\s+/g, ' ')
    .replace(/severity\s+tally/gi, 'severity-tally')
    .trim();

const capitalise = (word) => word.charAt(0).toUpperCase() + word.slice(1);

function location(evidence) {
  return evidence
    .map((e) => `\`${e.line === null ? e.path : `${e.path}:${e.line}`}\``)
    .join(', ');
}

/** The challenge outcome of a finding every provider raised on its own. */
export const RAISED_BY_ALL = 'raised by all';

const CHALLENGE_OUTCOMES = new Map([
  [true, 'yes'],
  [RAISED_BY_ALL, RAISED_BY_ALL],
]);

/** A run stored before providers were listed names one provider and model. */
const providersOf = (meta) =>
  meta.providers ?? [{ name: meta.provider, model: meta.model }];

const providerLabel = ({ name, model }) => `${name} (\`${model}\`)`;

/** The providers that raised it; a finding that names none was raised by all. */
function raisedByLabel(finding, providers) {
  const names = finding.raisedBy ?? providers.map(({ name }) => name);
  return providers
    .filter(({ name }) => names.includes(name))
    .map(providerLabel)
    .join(', ');
}

function findingBlock(finding, raisedBy) {
  return [
    `### \`${finding.evidence[0].path}\` — ${flat(finding.title).replace(/`/g, "'")}`,
    '',
    `- **Dimension:** ${finding.dimension}`,
    `- **Severity:** ${capitalise(finding.severity)}`,
    `- **Location:** ${location(finding.evidence)}`,
    `- **Current State:** ${flat(finding.currentState)}`,
    `- **Recommendation & Rationale:** ${flat(finding.recommendation)}`,
    `- **Acceptance signal:** ${flat(finding.acceptanceSignal)}`,
    `- **Raised by:** ${raisedBy}`,
    `- **Survived challenge:** ${CHALLENGE_OUTCOMES.get(finding.survivedChallenge) ?? 'not run'}`,
    `- **Verified:** ${finding.verified}`,
  ].join('\n');
}

function tallyLine(kept) {
  const counts = TALLY_LEVELS.map((level) => {
    const n = kept.filter((f) => f.severity === level.toLowerCase()).length;
    return `${level} ${n}`;
  });
  return `Severity tally: Critical 0 / ${counts.join(' / ')}`;
}

/** Summary lines only a partitioned run has; each is absent when unset. */
function runLines({ calls, tokens, synthesis, notReviewed = [], partial }) {
  return [
    calls && `- **Calls:** made ${calls.made} / cached ${calls.cached}`,
    tokens &&
      `- **Tokens spent:** ${tokens.spent} of a ${tokens.budget} budget`,
    synthesis && `- **Synthesis:** ${flat(synthesis)}`,
    notReviewed.length > 0 &&
      `- **Not reviewed:** ${notReviewed.map((file) => `\`${flat(file)}\``).join(', ')}`,
    partial &&
      `- **Status:** Partial: budget reached, ${partial.reviewed} of ${partial.total} partitions reviewed`,
  ].filter(Boolean);
}

/**
 * @param {{ meta: { providers: Array<{ name: string, model: string }>,
 *   scope: string, usage: { input: number, output: number },
 *   calls?: { made: number, cached: number },
 *   tokens?: { spent: number, budget: number }, synthesis?: string|null,
 *   notReviewed?: string[],
 *   partial?: { reviewed: number, total: number }|null }, kept: object[],
 *   dropped: Array<{ title: string, reason: string }> }} doc
 *   A kept finding's `raisedBy` names the providers that raised it.
 * @returns {string}
 */
export function renderReport({ meta, kept, dropped }) {
  const findings = sortBySeverity(kept);
  const providers = providersOf(meta);
  return [
    '# Outside-model review',
    '',
    '## Executive Summary',
    '',
    `- **Provider:** ${providers.map(providerLabel).join(', ')}`,
    `- **Scope:** \`${flat(meta.scope)}\``,
    `- **Token usage:** input ${meta.usage.input} / output ${meta.usage.output}`,
    ...runLines(meta),
    '',
    `Self-cross-check: kept ${kept.length} / dropped ${dropped.length}.`,
    ...dropped.map((d) => `- Dropped "${flat(d.title)}": ${flat(d.reason)}`),
    '',
    tallyLine(kept),
    '',
    '## Detailed Findings',
    '',
    findings.length > 0
      ? findings
          .map((f) => findingBlock(f, raisedByLabel(f, providers)))
          .join('\n\n')
      : '_No findings._',
    '',
  ].join('\n');
}

/**
 * A confirmed finding becomes host-verified; a refuted one moves to the
 * dropped list with the host's note. Pure, so a re-render from the stored
 * document is repeatable.
 *
 * @param {{ kept: object[], dropped: object[] }} doc
 * @param {Record<string, { verdict: string, note?: string }>} verdicts
 */
export function applyVerdicts(doc, verdicts) {
  const kept = [];
  const dropped = [...doc.dropped];
  for (const finding of doc.kept) {
    const entry = verdicts[finding.id];
    if (entry?.verdict === 'refuted') {
      dropped.push({
        id: finding.id,
        title: finding.title,
        reason: `refuted by the host: ${entry.note ?? 'no note'}`,
      });
    } else if (entry?.verdict === 'confirmed') {
      kept.push({ ...finding, verified: HOST_VERIFIED });
    } else kept.push(finding);
  }
  return { ...doc, kept, dropped };
}
