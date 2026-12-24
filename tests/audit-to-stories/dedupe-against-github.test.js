import assert from 'node:assert/strict';
import path from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { __testing } from '../../.agents/scripts/audit-to-stories.js';
import {
  answerFindings,
  classifyGroups,
} from '../../.agents/scripts/lib/audit-to-stories/dedupe-against-github.js';
import {
  renderFingerprintFooter,
  renderSemanticKeyFooter,
  withFingerprints,
} from '../../.agents/scripts/lib/audit-to-stories/finding-adapter.js';

// Build real audit findings (dimension/normalisedTitle/files) so the
// classifier's routeFinding call recomputes exactly the sha the group
// carries — the production invariant. The dedupe module owns no fingerprint
// logic; it routes every finding through the shared helper.
function auditFinding(dimension, normalisedTitle, file) {
  return { dimension, normalisedTitle, files: file ? [file] : [] };
}
function fakeGroup(findings) {
  const stamped = withFingerprints(findings);
  return { groupKey: `g-${stamped[0]?.fingerprint?.short}`, findings: stamped };
}
function shaOf(finding) {
  return withFingerprints([finding])[0].fingerprint.full;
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

const FINDING_A = auditFinding('injection', 'sqli in login', 'src/a.js');
const FINDING_B = auditFinding('xss', 'reflected xss in search', 'src/b.js');
const FINDING_C = auditFinding('secrets', 'hardcoded token', 'src/c.js');

function footerFor(finding) {
  return renderFingerprintFooter(withFingerprints([finding]));
}

test('dedup marks a brand-new group "create"', async () => {
  const groups = [fakeGroup([FINDING_A])];
  const issues = [];
  const { classifications, summary } = await classify({ groups, issues });
  assert.equal(classifications[0].action, 'create');
  assert.equal(summary.create, 1);
});

test('dedup marks an open-issue match "skip-open"', async () => {
  const groups = [fakeGroup([FINDING_A])];
  const issues = [
    { number: 42, state: 'OPEN', body: `prelude\n${footerFor(FINDING_A)}\n` },
  ];
  const { classifications, summary } = await classify({ groups, issues });
  assert.equal(classifications[0].action, 'skip-open');
  assert.equal(classifications[0].matchedIssues[0].number, 42);
  assert.equal(summary.skipOpen, 1);
});

test('dedup marks a closed-only match "skip-reoccurring"', async () => {
  const groups = [fakeGroup([FINDING_A])];
  const issues = [{ number: 100, state: 'CLOSED', body: footerFor(FINDING_A) }];
  const { classifications, summary } = await classify({ groups, issues });
  assert.equal(classifications[0].action, 'skip-reoccurring');
  assert.equal(summary.skipReoccurring, 1);
});

test('dedup ignores false-positive search hits that lack the footer', async () => {
  const groups = [fakeGroup([FINDING_A])];
  const issues = [
    {
      number: 7,
      state: 'OPEN',
      body: `Mentions ${shaOf(FINDING_A)} in prose but no fingerprint footer.`,
    },
  ];
  const { classifications } = await classify({ groups, issues });
  // The sha is in the body, but not in a footer → still create.
  assert.equal(classifications[0].action, 'create');
});

test('dedup handles a group whose findings span multiple matched issues', async () => {
  const groups = [fakeGroup([FINDING_A, FINDING_B])];
  const issues = [
    { number: 9, state: 'OPEN', body: footerFor(FINDING_A) },
    { number: 10, state: 'CLOSED', body: footerFor(FINDING_B) },
  ];
  const { classifications } = await classify({ groups, issues });
  // Any OPEN match beats CLOSED — action is skip-open.
  assert.equal(classifications[0].action, 'skip-open');
  assert.equal(classifications[0].matchedIssues.length, 2);
});

test('dedup summary tallies multiple groups', async () => {
  const groups = [
    fakeGroup([FINDING_A]),
    fakeGroup([FINDING_B]),
    fakeGroup([FINDING_C]),
  ];
  const issues = [
    { number: 1, state: 'OPEN', body: footerFor(FINDING_A) },
    { number: 2, state: 'CLOSED', body: footerFor(FINDING_B) },
  ];
  const { summary } = await classify({ groups, issues });
  assert.deepEqual(summary, {
    create: 1,
    createWithPriorIssues: 0,
    skipOpen: 1,
    skipReoccurring: 1,
  });
});

test('answerFindings refuses to run with neither a corpus nor a listing', async () => {
  await assert.rejects(
    answerFindings({ findings: withFingerprints([FINDING_A]) }),
    /a listAuditIssues port or an `issues` corpus is required/,
  );
});

test('the two halves refuse a non-array input', async () => {
  await assert.rejects(
    answerFindings({ findings: null, issues: [] }),
    /findings must be an array/,
  );
  assert.throws(() => classifyGroups(null), /groups must be an array/);
});

test('a finding with no fingerprint is never matched', async () => {
  const { findings } = await answerFindings({
    findings: [FINDING_A],
    issues: [{ number: 1, state: 'open', body: footerFor(FINDING_A) }],
  });
  assert.equal(findings[0].dedup.decision, 'new');
  assert.equal(classifyGroups([{ findings }]).summary.create, 1);
});

const { loadProviderOrNull } = __testing;
const CONFIG = { github: { owner: 'o', repo: 'r' } };

const FAILING_LISTING_FIXTURE = path.resolve(
  import.meta.dirname,
  '../../.agents/scripts/lib/audit-to-stories/__tests__/fixtures/failing-listing-provider.js',
);

test('the fixture-provider path is still returned verbatim (AC-2, Story #5143)', async () => {
  // A bare absolute path is not a valid ESM specifier on Windows, where it
  // parses as protocol `d:` — the production `loadFixtureProvider` converts
  // with `pathToFileURL` for the same reason.
  const fixture = await import(pathToFileURL(FAILING_LISTING_FIXTURE).href);
  const previous = process.env.AUDIT_TO_STORIES_PROVIDER_FIXTURE;
  process.env.AUDIT_TO_STORIES_PROVIDER_FIXTURE = FAILING_LISTING_FIXTURE;
  try {
    const loaded = await loadProviderOrNull({
      resolveConfigImpl: () => {
        throw new Error('the fixture short-circuits before any config read');
      },
    });
    assert.equal(loaded, fixture.default, 'the fixture object, unwrapped');
  } finally {
    if (previous === undefined)
      delete process.env.AUDIT_TO_STORIES_PROVIDER_FIXTURE;
    else process.env.AUDIT_TO_STORIES_PROVIDER_FIXTURE = previous;
  }
});

test('loadProviderOrNull is null whenever no listing can be offered', async () => {
  const listing = () => ({ listIssuesByLabel: async () => [] });
  const refusals = {
    'no owner or repo': { resolveConfigImpl: () => ({ github: {} }) },
    'a config that does not resolve': {
      resolveConfigImpl: () => {
        throw new Error('unexpected token in .agentrc.json');
      },
      createProviderImpl: listing,
    },
    'a provider that cannot be constructed': {
      resolveConfigImpl: () => CONFIG,
      createProviderImpl: () => {
        throw new Error('no token');
      },
    },
    'a provider with a search but no label listing': {
      resolveConfigImpl: () => CONFIG,
      createProviderImpl: () => ({ searchIssues: async () => [] }),
    },
  };
  for (const [name, seams] of Object.entries(refusals)) {
    assert.equal(await loadProviderOrNull(seams), null, name);
  }
});

test('loadProviderOrNull needs a listing and no search, and offers only the listing', async () => {
  const adapter = await loadProviderOrNull({
    resolveConfigImpl: () => CONFIG,
    createProviderImpl: () => ({ listIssuesByLabel: async () => null }),
  });
  assert.deepEqual(Object.keys(adapter), ['listAuditIssues']);
  assert.deepEqual(await adapter.listAuditIssues(['audit::security']), []);
});

test('loadProviderOrNull resolves the configured provider factory when none is injected', async () => {
  const adapter = await loadProviderOrNull({ resolveConfigImpl: () => CONFIG });
  assert.equal(typeof adapter.listAuditIssues, 'function');
});

const SOURCE_REPORT = 'temp/audits/audit-security-results.md';

/** A finding shaped so `auditLabelsForFindings` resolves it to a real lens. */
function labelledFinding(index) {
  return {
    ...auditFinding('injection', `finding number ${index}`, `src/f${index}.js`),
    sourceReport: SOURCE_REPORT,
  };
}

test('one listing answers any number of findings, and nothing else is asked', async () => {
  const findings = Array.from({ length: 100 }, (_, i) => labelledFinding(i));
  const issues = findings.slice(0, 30).map((finding, i) => ({
    number: 1000 + i,
    state: 'open',
    body: footerFor(finding),
  }));
  issues.push({ number: 2000, state: 'open', body: 'no footer here' });

  const requests = [];
  const adapter = await loadProviderOrNull({
    resolveConfigImpl: () => CONFIG,
    // A real client has both; any use of the search is recorded.
    createProviderImpl: () => ({
      async searchIssues(args) {
        requests.push(['search', args]);
        return [];
      },
      async listIssuesByLabel({ labels }) {
        requests.push(['list', labels]);
        return issues;
      },
    }),
  });
  const answered = await answerFindings({
    findings: withFingerprints(findings),
    listAuditIssues: adapter.listAuditIssues,
  });

  assert.deepEqual(requests, [['list', 'audit::security']]);
  assert.deepEqual(answered.dedupIndex, { source: 'prefetch', size: 31 });
  const matched = answered.findings.filter((f) => f.dedup.matchedIssue);
  assert.equal(matched.length, 30);
  assert.deepEqual(matched[0].dedup.matchedIssue, {
    number: 1000,
    state: 'open',
  });
});

test('the listing covers the labels of the corpus findings, not only the answered ones', async () => {
  const listed = [];
  await answerFindings({
    findings: withFingerprints([labelledFinding(1)]),
    corpusFindings: [
      labelledFinding(1),
      { sourceReport: 'temp/audits/audit-quality-results.md' },
    ],
    listAuditIssues: async (labels) => {
      listed.push(labels);
      return [];
    },
  });
  assert.deepEqual(listed, [['audit::quality', 'audit::security']]);
});

test('nothing is listed when there is nothing to answer', async () => {
  const answered = await answerFindings({
    findings: [],
    corpusFindings: [labelledFinding(1)],
    listAuditIssues: async () => {
      throw new Error('must not be called');
    },
  });
  assert.deepEqual(answered, { findings: [] });
});

test('AC-11: a closed local fingerprint match still routes as a regression', async () => {
  const finding = labelledFinding(1);
  const { classifications } = await classify({
    groups: [fakeGroup([finding])],
    listAuditIssues: async () => [
      { number: 7, state: 'closed', body: footerFor(finding) },
    ],
  });
  assert.equal(classifications[0].action, 'skip-reoccurring');
  assert.equal(classifications[0].matchedIssues[0].number, 7);
});

test('a failed listing stops the run, naming the failure and both ways on', async () => {
  const cause = new Error('gh: HTTP 502\n  Bad Gateway');
  await assert.rejects(
    answerFindings({
      findings: withFingerprints([labelledFinding(2)]),
      listAuditIssues: async () => {
        throw cause;
      },
    }),
    (err) => {
      assert.match(err.message, /dedup listing failed: gh: HTTP 502 Bad Gate/);
      assert.match(err.message, /--issues-file <path>/);
      assert.match(err.message, /--no-provider/);
      assert.equal(err.cause, cause);
      return true;
    },
  );
});

test('a listing that rejects with a bare string is still named', async () => {
  await assert.rejects(
    answerFindings({
      findings: withFingerprints([labelledFinding(2)]),
      listAuditIssues: () => Promise.reject('socket hang up'),
    }),
    /dedup listing failed: socket hang up\./,
  );
});

test('AC-11: the adapter lists once per label, dedupes by number, and normalises state', async () => {
  const listed = [];
  const adapter = await loadProviderOrNull({
    resolveConfigImpl: () => ({ github: { owner: 'o', repo: 'r' } }),
    createProviderImpl: () => ({
      async listIssuesByLabel({ state, labels }) {
        listed.push({ state, labels });
        // The same issue is returned under both labels — a cross-audit Story.
        return [
          { number: 11, state: 'OPEN', body: `by ${labels}`, title: 't' },
          {
            number: 12,
            state: 'CLOSED',
            state_reason: 'not_planned',
            body: '',
          },
        ];
      },
    }),
  });

  const issues = await adapter.listAuditIssues([
    'audit::security',
    'audit::quality',
  ]);
  assert.deepEqual(listed, [
    { state: 'all', labels: 'audit::security' },
    { state: 'all', labels: 'audit::quality' },
  ]);
  assert.deepEqual(
    issues.map((i) => [i.number, i.state]),
    [
      [11, 'open'],
      [12, 'closed'],
    ],
  );
  // First-seen wins, so the record is the one from the first label queried.
  assert.equal(issues[0].body, 'by audit::security');
});

// Same dimension and file as FINDING_A, reworded: shares only its semantic key.
const REWORDED_A = auditFinding('injection', 'unsanitised query', 'src/a.js');

/** A pre-fetched corpus entry located at FINDING_A's file, not its identity. */
function locatedAt(number, state, stateReason) {
  return {
    number,
    state,
    stateReason,
    body: renderSemanticKeyFooter(withFingerprints([FINDING_A])),
  };
}

async function classifyAgainst(issues) {
  return classify({
    groups: [fakeGroup([REWORDED_A])],
    issues,
  });
}

for (const stateReason of ['completed', 'duplicate']) {
  test(`close reason: a key-only match closed as ${stateReason} classifies create and names it`, async () => {
    const { classifications, summary } = await classifyAgainst([
      locatedAt(4784, 'closed', stateReason),
    ]);
    assert.equal(classifications[0].action, 'create');
    assert.deepEqual(classifications[0].matchedIssues, []);
    assert.deepEqual(classifications[0].priorIssues, [
      { number: 4784, state: 'closed', stateReason },
    ]);
    assert.equal(summary.create, 1);
    assert.equal(summary.createWithPriorIssues, 1);
    assert.equal(summary.skipReoccurring, 0);
  });
}

for (const stateReason of ['not_planned', null]) {
  test(`close reason: a key-only match closed as ${stateReason} still classifies skip-reoccurring`, async () => {
    const { classifications } = await classifyAgainst([
      locatedAt(4785, 'closed', stateReason),
    ]);
    assert.equal(classifications[0].action, 'skip-reoccurring');
    assert.equal(classifications[0].matchedIssues[0].number, 4785);
  });
}

test('close reason: a fingerprint match closed as completed still classifies skip-reoccurring', async () => {
  const { classifications } = await classify({
    groups: [fakeGroup([FINDING_A])],
    issues: [
      {
        number: 4786,
        state: 'closed',
        stateReason: 'completed',
        body: footerFor(FINDING_A),
      },
    ],
  });
  assert.equal(classifications[0].action, 'skip-reoccurring');
});

test('close reason: an open key-only match still classifies skip-open beside a completed one', async () => {
  const { classifications } = await classifyAgainst([
    locatedAt(5444, 'closed', 'completed'),
    locatedAt(5682, 'open', null),
  ]);
  assert.equal(classifications[0].action, 'skip-open');
  assert.equal(classifications[0].matchedIssues[0].number, 5682);
});

test('close reason: a group lists each prior issue once across its findings', async () => {
  const twin = auditFinding('injection', 'string-built query', 'src/a.js');
  const { classifications } = await classify({
    groups: [fakeGroup([REWORDED_A, twin])],
    issues: [locatedAt(5816, 'closed', 'completed')],
  });
  assert.equal(classifications[0].action, 'create');
  assert.deepEqual(
    classifications[0].priorIssues.map((i) => i.number),
    [5816],
  );
});

const LENS_REPORT = 'temp/audits/audit-clean-code-results.md';

/** One clean-code finding; the dimension is free text the auditor words anew. */
function lensFinding(dimension, title, file, sourceReport = LENS_REPORT) {
  return {
    ...auditFinding(dimension, title.toLowerCase(), file),
    title,
    sourceReport,
  };
}

/** An issue exactly as the filer stamps it for `finding`. */
function filedFor(finding, number, state, stateReason = null) {
  const stamped = withFingerprints([finding]);
  return {
    number,
    state,
    stateReason,
    body: `${renderFingerprintFooter(stamped)}\n${renderSemanticKeyFooter(stamped)}`,
  };
}

const FILED = lensFinding('dry', 'Copied parser', 'src/a.js');
const RELABELLED = lensFinding(
  "dry (don't repeat yourself)",
  'Copied parser',
  'src/a.js',
);

async function classifyOne(finding, issues) {
  const { classifications } = await classify({
    groups: [fakeGroup([finding])],
    issues,
  });
  return classifications[0];
}

test('lens key: the same finding under another dimension label is already tracked, by name', async () => {
  assert.notEqual(shaOf(FILED), shaOf(RELABELLED));
  const verdict = await classifyOne(RELABELLED, [filedFor(FILED, 61, 'open')]);
  assert.equal(verdict.action, 'skip-open');
  assert.deepEqual(verdict.matchedIssues, [{ number: 61, state: 'open' }]);
  assert.deepEqual(verdict.lensMatches, [
    { finding: 'Copied parser', issue: 61 },
  ]);
});

test('lens key: an exact or location match is not reported as a lens match', async () => {
  const verdict = await classifyOne(FILED, [filedFor(FILED, 61, 'open')]);
  assert.equal(verdict.action, 'skip-open');
  assert.deepEqual(verdict.lensMatches, []);
});

test('lens key: a closed issue under another dimension silences nothing', async () => {
  for (const reason of ['not_planned', 'completed', 'duplicate', null]) {
    const verdict = await classifyOne(RELABELLED, [
      filedFor(FILED, 62, 'closed', reason),
    ]);
    assert.equal(verdict.action, 'create', String(reason));
  }
});

test('lens key: findings without a file do not share one', async () => {
  const filed = lensFinding('dry', 'No shared vocabulary', null);
  const other = lensFinding('naming', 'Vague module names', null);
  const verdict = await classifyOne(other, [filedFor(filed, 63, 'open')]);
  assert.equal(verdict.action, 'create');
});

test('lens key: another lens, or a report that is no canonical lens, does not match', async () => {
  const security = 'temp/audits/audit-security-results.md';
  const census = 'temp/audits/audit-guard-census-results.md';
  for (const report of [security, census]) {
    const other = lensFinding(
      'other words',
      'Copied parser',
      'src/a.js',
      report,
    );
    const verdict = await classifyOne(other, [filedFor(FILED, 64, 'open')]);
    assert.equal(verdict.action, 'create', report);
  }
  // Nor do two findings of the same bespoke report share a key.
  const verdict = await classifyOne(
    lensFinding('two', 'Second', 'src/a.js', census),
    [filedFor(lensFinding('one', 'First', 'src/a.js', census), 65, 'open')],
  );
  assert.equal(verdict.action, 'create');
});

test('lens key: an issue filed before the key existed still matches as it did', async () => {
  const old = {
    number: 66,
    state: 'open',
    body: '<!-- audit-semantic-keys: dry␟src/a.js -->',
  };
  const reworded = lensFinding('dry', 'Reworded parser copy', 'src/a.js');
  assert.equal((await classifyOne(reworded, [old])).action, 'skip-open');
  assert.equal((await classifyOne(RELABELLED, [old])).action, 'create');
});
