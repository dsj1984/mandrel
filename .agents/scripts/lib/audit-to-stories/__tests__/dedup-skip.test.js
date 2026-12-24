/**
 * Colocated dedup tests.
 *
 * The dedup is driven through the real fingerprint footer the production path
 * stamps into issue bodies (rendered by `renderFingerprintFooter`), over an
 * in-memory corpus. A known-fingerprint hit must
 * classify as `skip-open` (open issue) or `skip-reoccurring` (closed issue).
 *
 * Also asserts the loud `dedupSkippedWarning` text the CLI emits when no
 * provider port resolves (or `--no-provider` is passed).
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { __testing as auditCli } from '../../../audit-to-stories.js';
import { answerFindings, classifyGroups } from '../dedupe-against-github.js';
import {
  renderFingerprintFooter,
  withFingerprints,
} from '../finding-adapter.js';

const { dedupSkippedWarning } = auditCli;

function auditFinding(dimension, normalisedTitle, file) {
  return { dimension, normalisedTitle, files: file ? [file] : [] };
}
function fakeGroup(findings) {
  const stamped = withFingerprints(findings);
  return { groupKey: `g-${stamped[0]?.fingerprint?.short}`, findings: stamped };
}
function footerFor(finding) {
  // The footer the dedup gate confirms identity against — exactly what the
  // story-body stamps into an opened issue.
  return renderFingerprintFooter(withFingerprints([finding]));
}
/** Answer the groups' findings, then fold: the two halves `buildPlan` runs. */
async function classify({ groups, ...source }) {
  const answeredGroups = [];
  let dedupIndex;
  for (const group of groups) {
    const answered = await answerFindings({
      findings: group.findings,
      ...source,
    });
    dedupIndex = answered.dedupIndex;
    answeredGroups.push({ ...group, findings: answered.findings });
  }
  return { ...classifyGroups(answeredGroups), dedupIndex };
}

const FINDING = auditFinding('injection', 'sqli in login', 'src/a.js');

describe('dedup classifies a known-fingerprint match as skip-*', () => {
  it('skip-open when the matching issue is OPEN', async () => {
    const groups = [fakeGroup([FINDING])];
    const issues = [
      { number: 4182, state: 'OPEN', body: `body\n${footerFor(FINDING)}\n` },
    ];

    const { classifications, summary } = await classify({
      groups,
      issues,
    });

    assert.equal(classifications[0].action, 'skip-open');
    assert.equal(classifications[0].matchedIssues[0].number, 4182);
    assert.equal(summary.skipOpen, 1);
  });

  it('skip-reoccurring when the only match is a CLOSED issue (one of the prior closed audit::* findings)', async () => {
    const groups = [fakeGroup([FINDING])];
    const issues = [
      { number: 4076, state: 'CLOSED', body: footerFor(FINDING) },
    ];

    const { classifications, summary } = await classify({
      groups,
      issues,
    });

    assert.equal(classifications[0].action, 'skip-reoccurring');
    assert.equal(summary.skipReoccurring, 1);
  });

  it('create when no issue carries the fingerprint footer', async () => {
    const groups = [fakeGroup([FINDING])];
    const issues = [];

    const { classifications, summary } = await classify({
      groups,
      issues,
    });

    assert.equal(classifications[0].action, 'create');
    assert.equal(summary.create, 1);
  });
});

describe('dedupSkippedWarning (loud, operator-visible)', () => {
  it('names the missing provider port and warns duplicates will be opened', () => {
    const msg = dedupSkippedWarning('no-provider-port');
    assert.match(msg, /dedup skipped \(no provider port\)/i);
    assert.match(msg, /no label listing/);
    assert.match(msg, /duplicate/i);
  });

  it('frames --no-provider as a deliberate opt-out, still warning of duplicates', () => {
    const msg = dedupSkippedWarning('disabled');
    assert.match(msg, /dedup skipped \(--no-provider\)/i);
    assert.match(msg, /duplicate/i);
  });
});
