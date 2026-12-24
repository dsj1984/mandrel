/**
 * What triage says about a ledger item: its identity, and its entry in the
 * plan seed `/mandrel-plan --seed-file` reads. The footers and records use the
 * audit format, so plan persist carries them onto the Stories.
 */

import { auditFindingRecord } from '../findings/audit-finding-record.js';
import {
  fingerprintFinding,
  fingerprintFooter,
} from '../findings/route-finding.js';
import { sortBySeverity } from '../findings/severity.js';
import { redactItem } from './ledger-store.js';

/** The file of a `file:line` locus; '' when none is pinned. */
function rootCauseFile(locus) {
  if (typeof locus !== 'string') return '';
  return locus
    .replaceAll('\\', '/')
    .replace(/(?::\d|#L\d)[\s\S]*$/, '')
    .replace(/^\.\//, '')
    .trim();
}

/** An item from before titles existed is known by its evidence line. */
function titleOf(item) {
  return item.title ?? item.evidence;
}

/**
 * The item as `routeFinding` reads it. Severity and wording stay out, so a
 * regraded item keeps its fingerprint. Redacted first, so an item captured
 * without redaction matches the Story its redacted seed became.
 *
 * @param {object} item
 */
export function toFinding(item) {
  const clean = redactItem(item);
  return {
    title: titleOf(clean),
    area: clean.coverage,
    primaryFile: rootCauseFile(clean.locus),
    severity: '',
    labels: [clean.class],
  };
}

/** @returns {string} The 40-character fingerprint of one item. */
export function itemFingerprint(item) {
  return fingerprintFinding(toFinding(item)).full;
}

/**
 * Rendered text cannot open a comment, so nothing captured can forge a footer.
 * Applied to whole blocks, before the real footers are added, so no field can
 * be missed.
 */
function withoutComments(markdown) {
  return markdown.replaceAll('<!--', '&lt;!--');
}

function indented(value) {
  return String(value).trim().replaceAll(/\r?\n/g, '\n    ');
}

const SEED_FIELDS = Object.freeze([
  ['Surface', 'coverage'],
  ['Environment', 'environment'],
  ['Method', 'method'],
  ['Root cause', 'locus'],
  ['Evidence', 'evidence'],
  ['Missing test', 'missingTest'],
  ['Notes', 'notes'],
]);

function renderItem(item) {
  const sha = itemFingerprint(item);
  const file = rootCauseFile(item.locus);
  const title = String(titleOf(item)).trim().replaceAll(/\s+/g, ' ');
  const body = [
    `### ${item.id}: ${title}`,
    '',
    `- **Kind:** ${item.class}, ${item.severity}`,
    ...SEED_FIELDS.filter(([, key]) => item[key]).map(
      ([label, key]) => `- **${label}:** ${indented(item[key])}`,
    ),
  ].join('\n');
  return [
    withoutComments(body),
    '',
    fingerprintFooter(sha),
    auditFindingRecord({ sha, files: file ? [file] : [] }),
  ].join('\n');
}

function renderKeyFiles(items) {
  const files = items.map((item) => rootCauseFile(item.locus)).filter(Boolean);
  if (files.length === 0) return '_(no root cause is pinned to a file)_';
  return [...new Set(files)]
    .sort()
    .map((file) => `- \`${file}\``)
    .join('\n');
}

/**
 * The plan seed for the items the operator chose to file, worst first. It does
 * not group them: how they split into Stories is the planner's call.
 *
 * @param {object[]} items
 * @returns {string}
 */
export function buildQaSeed(items) {
  const clean = sortBySeverity(items.map(redactItem));
  const noun = clean.length === 1 ? 'finding' : 'findings';
  return [
    '# Idea Seed: QA Findings',
    '',
    '## Problem Statement',
    '',
    `A QA session recorded ${clean.length} ${noun} that the operator chose to file.`,
    '',
    '## MVP Scope',
    '',
    clean.map(renderItem).join('\n\n'),
    '',
    '## Key Files',
    '',
    withoutComments(renderKeyFiles(clean)),
    '',
  ].join('\n');
}
