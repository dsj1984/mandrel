/** Build and plant valid audit reports, varying only what a test is about. */

import fs from 'node:fs';
import path from 'node:path';

export function auditFinding(overrides = {}) {
  return {
    title: 'SQLi in login handler',
    severity: 'high',
    dimension: 'security',
    files: ['src/auth/login.js'],
    location: 'src/auth/login.js:42',
    currentState: 'The login query concatenates user input.',
    recommendation: 'Parameterise the query.',
    acceptance: 'A test asserts the query is parameterised.',
    ...overrides,
  };
}

export function auditReport(overrides = {}) {
  return {
    lens: 'security',
    summary: 'Read of the change set.',
    findings: [auditFinding()],
    dropped: [],
    sections: [],
    ...overrides,
  };
}

/** Write `audit-<lens>-results.json` into `dir` and return its path. */
export function plantReport(dir, overrides = {}) {
  const report = auditReport(overrides);
  const file = path.join(dir, `audit-${report.lens}-results.json`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(report));
  return file;
}
