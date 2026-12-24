/** Render the readable markdown view of a valid audit report. Pure. */

import {
  SEVERITIES,
  sortBySeverity,
  tallyBySeverity,
} from '../findings/severity.js';
import { findingHeading } from './read-report.js';

/**
 * A value of several lines is indented under its bullet, so an open code fence
 * or a heading inside it ends with the bullet.
 */
function bullet(label, value) {
  if (!value.includes('\n')) return `- **${label}:** ${value}`;
  const indented = value.replace(/^(?=.*\S)/gm, '  ');
  return `- **${label}:**\n\n${indented}\n`;
}

function findingBlock(finding) {
  return [
    `### ${findingHeading(finding)}`,
    '',
    bullet('Dimension', finding.dimension),
    bullet('Severity', finding.severity),
    bullet('Location', finding.location),
    bullet('Files', finding.files.map((f) => `\`${f}\``).join(', ') || 'none'),
    ...Object.entries(finding.extra ?? {}).map(([k, v]) => bullet(k, v)),
    bullet('Current State', finding.currentState),
    bullet('Recommendation & Rationale', finding.recommendation),
    bullet('Acceptance signal', finding.acceptance),
    '',
  ].join('\n');
}

/** Close a code fence left open, which would swallow the rest of the view. */
function closed(markdown) {
  const text = markdown.trim();
  const fences = text.match(/^ {0,3}(?:`{3,}|~{3,})/gm) ?? [];
  return fences.length % 2 === 0 ? text : `${text}\n${fences.at(-1)}`;
}

/** `Info` asks for no work, so the tally leaves it out. */
function tallyLine(findings) {
  const tally = tallyBySeverity(findings);
  const counts = SEVERITIES.filter((level) => level !== 'info').map(
    (level) => `${level[0].toUpperCase()}${level.slice(1)} ${tally[level]}`,
  );
  return `Severity tally: ${counts.join(' / ')}`;
}

/**
 * @param {object} report
 * @returns {string}
 */
export function renderReport({ lens, summary, findings, dropped, sections }) {
  return [
    `# Audit report: ${lens}`,
    '',
    '## Executive Summary',
    '',
    closed(summary),
    '',
    `Self-cross-check: kept ${findings.length} / dropped ${dropped.length}.`,
    '',
    ...dropped.map(({ title, reason }) => bullet(title, reason)),
    ...(dropped.length > 0 ? [''] : []),
    tallyLine(findings),
    '',
    '## Detailed Findings',
    '',
    ...(findings.length > 0
      ? sortBySeverity(findings).map(findingBlock)
      : ['_No findings._', '']),
    ...sections.flatMap(({ heading, body }) => [
      `## ${heading}`,
      '',
      closed(body),
      '',
    ]),
  ].join('\n');
}
