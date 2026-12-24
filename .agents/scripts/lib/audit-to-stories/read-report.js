/**
 * Read an audit report, check it against `audit-report.schema.json` and turn
 * its findings into the shape grouping, the seed and Story bodies read.
 */

import fs from 'node:fs';
import path from 'node:path';

import { createAjv } from '../util/ajv.js';

const SCHEMA_URL = new URL(
  '../../../schemas/audit-report.schema.json',
  import.meta.url,
);

let validator = null;
function reportValidator() {
  // `verbose` puts the failing schema on each error, for its description.
  validator ??= createAjv({ allErrors: true, verbose: true }).compile(
    JSON.parse(fs.readFileSync(SCHEMA_URL, 'utf8')),
  );
  return validator;
}

/** `/findings/2/extra/Route ~1 Door` as `findings[2].extra.Route / Door`. */
function placeOf(instancePath) {
  return instancePath
    .split('/')
    .slice(1)
    .map((key) => key.replaceAll('~1', '/').replaceAll('~0', '~'))
    .map((key) => (/^\d+$/.test(key) ? `[${key}]` : `.${key}`))
    .join('')
    .replace(/^\./, '');
}

/** @param {import('ajv').ErrorObject} error */
function describeProblem({ instancePath, keyword, params, message, ...error }) {
  const place = placeOf(instancePath);
  const inside = place ? `${place}.` : '';
  if (keyword === 'required') {
    return `${inside}${params.missingProperty} is required`;
  }
  if (keyword === 'additionalProperties') {
    return `${inside}${params.additionalProperty} is not a report field; a field the lens adds goes in the finding's extra`;
  }
  const at = place || 'the report';
  if (keyword === 'pattern') {
    return `${at} must be ${error.parentSchema.description}`;
  }
  if (keyword === 'enum') {
    return `${at} must be one of ${params.allowedValues.join(', ')}`;
  }
  return `${at} ${message}`;
}

/** A report carries its lens twice, and the labels come from the file name. */
function lensProblems(lens, file) {
  const named = /^audit-(.+)-results\.json$/.exec(path.basename(file))?.[1];
  if (!named) return ['the file must be named audit-<lens>-results.json'];
  if (lens === named || typeof lens !== 'string') return [];
  return [`lens must be "${named}", the name in the file name`];
}

function parseJson(file) {
  try {
    return { report: JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch (error) {
    const what =
      error instanceof SyntaxError ? 'is not valid JSON' : 'cannot be read';
    return { problem: `the file ${what}: ${error.message}` };
  }
}

/**
 * @param {string} file
 * @returns {{ report: object|null, problems: string[] }} the report, or `null`
 *   and every problem with it, each named by its place in the file.
 */
export function readReport(file) {
  const { report, problem } = parseJson(file);
  if (problem) return { report: null, problems: [problem] };
  const validate = reportValidator();
  validate(report);
  const problems = [
    ...(validate.errors ?? []).map(describeProblem),
    ...lensProblems(report?.lens, file),
  ];
  return { report: problems.length > 0 ? null : report, problems };
}

/** The title a finding is filed and fingerprinted under. */
export function findingHeading({ title, files }) {
  return files.length > 0 ? `\`${files[0]}\` — ${title}` : title;
}

/** Fingerprints hash this, so any change to it re-files every open finding. */
function normaliseTitle(title) {
  return title
    .toLowerCase()
    .replace(/[`*_]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/[^a-z0-9 -]/g, '')
    .trim();
}

/** Story bodies put a field on one bullet, where a heading in it is harmless. */
function oneLine(text) {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join(' ');
}

/**
 * @param {object} report a valid report.
 * @param {string} sourceReport the path it was read from.
 * @returns {Array<{
 *   dimension: string,
 *   severity: 'critical'|'high'|'medium'|'low'|'info',
 *   title: string,
 *   normalisedTitle: string,
 *   files: string[],
 *   location: string,
 *   currentState: string,
 *   recommendation: string,
 *   acceptanceSignal: string,
 *   extra: Record<string, string>,
 *   sourceReport: string,
 * }>}
 */
export function findingsOfReport(report, sourceReport) {
  return report.findings.map((finding) => {
    const title = findingHeading(finding);
    return {
      dimension: finding.dimension.toLowerCase(),
      severity: finding.severity,
      title,
      normalisedTitle: normaliseTitle(title),
      files: finding.files,
      location: finding.location,
      currentState: oneLine(finding.currentState),
      recommendation: oneLine(finding.recommendation),
      acceptanceSignal: oneLine(finding.acceptance),
      extra: finding.extra ?? {},
      sourceReport,
    };
  });
}
