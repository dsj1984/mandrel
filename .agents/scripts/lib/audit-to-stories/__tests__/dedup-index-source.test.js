/**
 * Provider-less dedup: every finding is answered from a corpus the
 * caller already holds.
 *
 * These tests pin the
 * honesty invariants that keep a provider-less run from reading as "checked, found
 * nothing" when it checked nothing at all.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { __testing as auditCli } from '../../../audit-to-stories.js';
import { makeTempDir } from '../../test-temp.js';
import { answerFindings, classifyGroups } from '../dedupe-against-github.js';
import {
  renderFingerprintFooter,
  renderSemanticKeyFooter,
  withFingerprints,
} from '../finding-adapter.js';
import { plantReport } from './fixtures/audit-report.js';

const { buildPlan, dedupIndexWarning } = auditCli;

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

function auditFinding(dimension, normalisedTitle, file) {
  return {
    dimension,
    normalisedTitle,
    files: file ? [file] : [],
    // The `audit::*` labels the pre-fetch lists over are derived from the
    // source report, not the dimension — an unlabelled finding resolves to no
    // lens and short-circuits the pre-fetch before the port is ever called.
    sourceReport: 'temp/audits/audit-security-results.md',
  };
}
function fakeGroup(findings) {
  const stamped = withFingerprints(findings);
  return { groupKey: `g-${stamped[0]?.fingerprint?.short}`, findings: stamped };
}
function footerFor(finding) {
  return renderFingerprintFooter(withFingerprints([finding]));
}

const FINDING = auditFinding('injection', 'sqli in login', 'src/a.js');

describe('an injected issue corpus dedups without a provider', () => {
  it('classifies skip-open off the corpus with no provider at all', async () => {
    const { classifications, summary, dedupIndex } = await classify({
      groups: [fakeGroup([FINDING])],
      issues: [
        { number: 4182, state: 'open', body: `body\n${footerFor(FINDING)}\n` },
      ],
    });

    assert.equal(classifications[0].action, 'skip-open');
    assert.equal(classifications[0].matchedIssues[0].number, 4182);
    assert.equal(summary.skipOpen, 1);
    assert.deepEqual(dedupIndex, { source: 'injected', size: 1 });
  });

  it('classifies skip-reoccurring when the corpus holds only a closed match', async () => {
    const { classifications, summary } = await classify({
      groups: [fakeGroup([FINDING])],
      issues: [{ number: 4076, state: 'closed', body: footerFor(FINDING) }],
    });

    assert.equal(classifications[0].action, 'skip-reoccurring');
    assert.equal(summary.skipReoccurring, 1);
  });

  it('never consults the provider when a corpus is supplied, and agrees with the provider-less run', async () => {
    const groups = () => [fakeGroup([FINDING])];
    const issues = [
      { number: 4182, state: 'open', body: `body\n${footerFor(FINDING)}\n` },
    ];

    const withProvider = await classify({
      groups: groups(),
      listAuditIssues: () => {
        throw new Error('listAuditIssues must not be called');
      },
      issues,
    });
    const without = await classify({
      groups: groups(),
      issues,
    });

    assert.equal(withProvider.classifications[0].action, 'skip-open');
    assert.equal(withProvider.summary.skipOpen, 1);
    assert.deepEqual(
      withProvider.classifications.map((c) => c.action),
      without.classifications.map((c) => c.action),
    );
  });

  it('confirms a reworded finding by semantic key from the corpus alone', async () => {
    // Same dimension and file, different wording: the fingerprint drifts, the
    // location-based semantic key does not. The index already holds that map,
    // so confirmation needs no request.
    const filed = auditFinding('injection', 'sqli in login', 'src/a.js');
    const reworded = auditFinding(
      'injection',
      'unparameterised query in the login handler',
      'src/a.js',
    );
    assert.notEqual(
      withFingerprints([filed])[0].fingerprint.full,
      withFingerprints([reworded])[0].fingerprint.full,
    );

    const { classifications } = await classify({
      groups: [fakeGroup([reworded])],
      issues: [
        {
          number: 4190,
          state: 'open',
          body: `${footerFor(filed)}\n${renderSemanticKeyFooter(withFingerprints([filed]))}`,
        },
      ],
    });

    assert.equal(classifications[0].action, 'skip-open');
    assert.equal(classifications[0].matchedIssues[0].number, 4190);
  });
});

describe('an empty corpus is a first sweep, not an absent index', () => {
  it('runs dedup, reports the injected source at size 0, and classifies create', async () => {
    const { classifications, summary, dedupIndex } = await classify({
      groups: [fakeGroup([FINDING])],
      issues: [],
    });

    assert.equal(classifications[0].action, 'create');
    assert.equal(summary.create, 1);
    assert.deepEqual(dedupIndex, { source: 'injected', size: 0 });
  });

  it('warns in text distinct from the skipped warning', () => {
    const empty = dedupIndexWarning({ source: 'injected', size: 0 });
    assert.match(empty, /0 issues supplied via --issues-file/);
    assert.match(empty, /fetch that\s+returned nothing|broken/i);
    assert.doesNotMatch(empty, /dedup skipped/i);

    const populated = dedupIndexWarning({ source: 'injected', size: 12 });
    assert.match(populated, /12 issue\(s\)/);
  });
});

describe('buildPlan runs dedup off a corpus even under --no-provider', () => {
  const reportPath = plantReport(makeTempDir('audit-dedup-index-'), {
    findings: [],
  });

  async function runBuildPlan({ useProvider, issues, answerSpy }) {
    const warnings = [];
    const plan = await buildPlan(
      { useProvider, issuesFile: issues ? 'issues.json' : undefined },
      {
        collectReportPathsImpl: async () => [reportPath],
        loadProviderImpl: async () => {
          throw new Error('a corpus or --no-provider loads no provider');
        },
        loadIssuesFileImpl: () => issues,
        answerFindingsImpl: answerSpy,
        logger: { warn: (m) => warnings.push(m) },
      },
    );
    return { plan, warnings };
  }

  it('classifies through the dedupe module and suppresses the --no-provider warning', async () => {
    let received = null;
    const { plan, warnings } = await runBuildPlan({
      useProvider: true,
      issues: [{ number: 7, state: 'open', body: 'x' }],
      answerSpy: async (args) => {
        received = args;
        return {
          findings: args.findings,
          dedupIndex: { source: 'injected', size: 1 },
        };
      },
    });

    assert.ok(received, 'the dedupe module was invoked');
    assert.equal(received.listAuditIssues, undefined);
    assert.deepEqual(received.issues, [
      { number: 7, state: 'open', body: 'x' },
    ]);
    assert.equal(plan.summary.dedupApplied, true);
    assert.deepEqual(plan.summary.dedupIndex, { source: 'injected', size: 1 });
    assert.ok(
      !warnings.some((w) => /dedup skipped \(--no-provider\)/i.test(w)),
      'a run that deduped must not claim dedup was skipped',
    );
    assert.ok(warnings.some((w) => /dedup index: 1 issue/.test(w)));
  });

  it('still warns dedup was skipped when --no-provider carries no corpus', async () => {
    let called = false;
    const { plan, warnings } = await runBuildPlan({
      useProvider: false,
      issues: null,
      answerSpy: async () => {
        called = true;
        return { findings: [] };
      },
    });

    assert.equal(called, false);
    assert.equal(plan.summary.dedupApplied, false);
    assert.ok(warnings.some((w) => /dedup skipped \(--no-provider\)/i.test(w)));
  });
});
