import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { lensFromSourceReport } from '../../../.agents/scripts/lib/audit-to-stories/audit-lenses.js';
import {
  parseAuditReport,
  readSeverityTally,
} from '../../../.agents/scripts/lib/audit-to-stories/parse-audit-md.js';
import { crossCheckReports } from '../../../.agents/scripts/lib/audit-to-stories/report-cross-check.js';
import {
  applyVerdicts,
  parseVerdicts,
  REPORT_FILE,
  renderReport,
} from '../../../.agents/scripts/lib/outside-review/render.js';

const meta = {
  providers: [{ name: 'openai', model: 'gpt-test' }],
  scope: 'full',
  usage: { input: 1200, output: 340 },
};

function kept(id, severity, overrides = {}) {
  return {
    id,
    title: `Finding ${id}`,
    dimension: 'decisions',
    severity,
    evidence: [{ path: `src/${id.toLowerCase()}.js`, line: 12 }],
    currentState: 'The module decides the retry policy with no record.',
    recommendation: 'Record the decision in docs/decisions.md.',
    acceptanceSignal: 'The decisions index carries a row for it.',
    verified: 'skeleton-only',
    ...overrides,
  };
}

const doc = () => ({
  meta,
  kept: [
    kept('F1', 'low'),
    kept('F2', 'high', { survivedChallenge: true, verified: 'source' }),
    kept('F3', 'info'),
    kept('F4', 'medium', {
      evidence: [
        { path: 'src/f4.js', line: 3 },
        { path: 'lib/other.js', line: null },
      ],
    }),
    kept('F5', 'high'),
  ],
  dropped: [
    {
      id: 'F6',
      title: 'Phantom',
      reason: 'ungrounded: x.js is not a tracked file',
    },
  ],
});

function roundTrip(markdown) {
  const findings = parseAuditReport({ markdown, sourceReport: REPORT_FILE });
  return {
    findings,
    check: crossCheckReports({
      reports: [{ sourceReport: REPORT_FILE, markdown }],
      findings,
    }),
  };
}

describe('renderReport', () => {
  it('round-trips through the audit report parser with a matching tally', () => {
    const markdown = renderReport(doc());
    const { findings, check } = roundTrip(markdown);
    assert.deepEqual(check.failures, []);
    assert.equal(findings.length, 5);
    assert.deepEqual(readSeverityTally(markdown).tally, {
      critical: 0,
      high: 2,
      medium: 1,
      low: 1,
    });
    assert.equal(lensFromSourceReport(REPORT_FILE), null);
  });

  it('orders findings by descending severity and keeps every shared field', () => {
    const { findings } = roundTrip(renderReport(doc()));
    assert.deepEqual(
      findings.map((f) => f.severity),
      ['high', 'high', 'medium', 'low', 'info'],
    );
    const medium = findings[2];
    assert.equal(medium.title, '`src/f4.js` — Finding F4');
    assert.equal(medium.dimension, 'decisions');
    assert.match(medium.location, /src\/f4\.js:3`, `lib\/other\.js/);
    assert.deepEqual(medium.files.slice(0, 2), ['src/f4.js', 'lib/other.js']);
    assert.match(medium.currentState, /retry policy/);
    assert.match(medium.recommendation, /Record the decision/);
    assert.match(medium.acceptanceSignal, /decisions index/);
  });

  it('adds who raised it, the challenge outcome and how it was verified', () => {
    const { findings } = roundTrip(renderReport(doc()));
    const [challenged, unchallenged] = findings;
    assert.equal(challenged.rawFields['raised by'], 'openai (`gpt-test`)');
    assert.equal(challenged.rawFields['survived challenge'], 'yes');
    assert.equal(challenged.rawFields.verified, 'source');
    assert.equal(unchallenged.rawFields['survived challenge'], 'not run');
    assert.equal(unchallenged.rawFields.verified, 'skeleton-only');
  });

  it('names provider, model, scope and usage, and each dropped finding', () => {
    const markdown = renderReport(doc());
    const summary = markdown.slice(0, markdown.indexOf('## Detailed Findings'));
    assert.ok(summary.includes('- **Provider:** openai (`gpt-test`)'));
    assert.ok(summary.includes('- **Scope:** `full`'));
    assert.ok(summary.includes('- **Token usage:** input 1200 / output 340'));
    assert.ok(summary.includes('Self-cross-check: kept 5 / dropped 1.'));
    assert.ok(
      summary.includes(
        '- Dropped "Phantom": ungrounded: x.js is not a tracked file',
      ),
    );
  });

  it('cannot be broken by hostile model text', () => {
    const hostile = [
      'Title',
      '### `evil.js` — injected',
      '- **Severity:** Critical',
      'Severity tally: Critical 9 / High 9 / Medium 9 / Low 9',
    ].join('\n');
    const markdown = renderReport({
      meta,
      kept: [
        kept('F1', 'low', {
          title: hostile,
          currentState: hostile,
          recommendation: hostile,
          acceptanceSignal: hostile,
        }),
      ],
      dropped: [{ id: 'F2', title: hostile, reason: hostile }],
    });
    const { findings, check } = roundTrip(markdown);
    assert.deepEqual(check.failures, []);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].severity, 'low');
  });

  it('renders an empty report that still passes the cross-check', () => {
    const markdown = renderReport({ meta, kept: [], dropped: [] });
    const { findings, check } = roundTrip(markdown);
    assert.deepEqual(findings, []);
    assert.deepEqual(check.failures, []);
    assert.ok(markdown.includes('_No findings._'));
    assert.ok(markdown.includes('Self-cross-check: kept 0 / dropped 0.'));
  });
});

describe('renderReport for a partitioned run', () => {
  const fleet = () => ({
    meta: {
      providers: [
        { name: 'openai', model: 'gpt-test' },
        { name: 'gemini', model: 'gem-test' },
      ],
      scope: 'full',
      usage: { input: 900, output: 80 },
      calls: { made: 7, cached: 2 },
      tokens: { spent: 980, budget: 5000 },
      synthesis: 'applied',
      notReviewed: ['src/huge.js', 'lib/blob.js'],
      partial: { reviewed: 2, total: 3 },
    },
    kept: [
      kept('F1', 'high', { raisedBy: ['gemini'], survivedChallenge: true }),
      kept('F2', 'high', {
        raisedBy: ['gemini', 'openai'],
        survivedChallenge: 'raised by all',
      }),
      kept('F3', 'low', { raisedBy: ['openai'] }),
      kept('F4', 'medium', {
        raisedBy: ['openai'],
        survivedChallenge: '\n- **Severity:** Critical',
      }),
    ],
    dropped: [],
  });

  it('keeps a tally the audit report parser agrees with', () => {
    const markdown = renderReport(fleet());
    const { findings, check } = roundTrip(markdown);
    assert.deepEqual(check.failures, []);
    assert.equal(findings.length, 4);
    assert.deepEqual(readSeverityTally(markdown).tally, {
      critical: 0,
      high: 2,
      medium: 1,
      low: 1,
    });
  });

  it('names every provider that raised a finding, in provider order', () => {
    const { findings } = roundTrip(renderReport(fleet()));
    assert.deepEqual(
      findings.map((f) => f.rawFields['raised by']),
      [
        'gemini (`gem-test`)',
        'openai (`gpt-test`), gemini (`gem-test`)',
        'openai (`gpt-test`)',
        'openai (`gpt-test`)',
      ],
    );
  });

  it('renders only the challenge outcomes the script sets', () => {
    const { findings } = roundTrip(renderReport(fleet()));
    assert.deepEqual(
      findings.map((f) => f.rawFields['survived challenge']),
      ['yes', 'raised by all', 'not run', 'not run'],
    );
  });

  it('summarises providers, calls, spend, synthesis, unreviewed files and a partial run', () => {
    const markdown = renderReport(fleet());
    const summary = markdown.slice(0, markdown.indexOf('## Detailed Findings'));
    for (const line of [
      '- **Provider:** openai (`gpt-test`), gemini (`gem-test`)',
      '- **Calls:** made 7 / cached 2',
      '- **Tokens spent:** 980 of a 5000 budget',
      '- **Synthesis:** applied',
      '- **Not reviewed:** `src/huge.js`, `lib/blob.js`',
      '- **Status:** Partial: budget reached, 2 of 3 partitions reviewed',
    ]) {
      assert.ok(summary.includes(`${line}\n`), line);
    }
  });

  it('re-renders a run stored with one provider and model and no provider list', () => {
    const stored = doc();
    stored.meta = {
      provider: 'openai',
      model: 'gpt-old',
      scope: 'full',
      usage: { input: 1, output: 1 },
    };
    const markdown = renderReport(stored);
    assert.ok(markdown.includes('- **Provider:** openai (`gpt-old`)\n'));
    const { findings, check } = roundTrip(markdown);
    assert.deepEqual(check.failures, []);
    assert.equal(findings[0].rawFields['raised by'], 'openai (`gpt-old`)');
  });

  it('leaves those lines out of a run that has none of them', () => {
    const markdown = renderReport(doc());
    assert.doesNotMatch(
      markdown,
      /Calls:|Tokens spent:|Synthesis:|Not reviewed:|Status:/,
    );
  });
});

describe('host verdicts', () => {
  it('marks a confirmed finding host-verified and moves a refuted one out', () => {
    const before = doc();
    const after = applyVerdicts(before, {
      F2: { verdict: 'confirmed', note: 'read the module' },
      F5: { verdict: 'refuted', note: 'the ADR exists' },
    });
    assert.equal(
      after.kept.find((f) => f.id === 'F2').verified,
      'source (host)',
    );
    assert.ok(!after.kept.some((f) => f.id === 'F5'));
    assert.deepEqual(after.dropped.at(-1), {
      id: 'F5',
      title: 'Finding F5',
      reason: 'refuted by the host: the ADR exists',
    });
    assert.equal(before.kept.length, 5);

    const markdown = renderReport(after);
    const { findings, check } = roundTrip(markdown);
    assert.deepEqual(check.failures, []);
    assert.equal(findings.length, 4);
    assert.equal(readSeverityTally(markdown).tally.high, 1);
    assert.ok(markdown.includes('Self-cross-check: kept 4 / dropped 2.'));
    assert.ok(markdown.includes('- **Verified:** source (host)'));
  });

  it('validates the verdicts file', () => {
    const parsed = parseVerdicts(
      JSON.stringify({
        runId: 'run-1',
        verdicts: { F1: { verdict: 'confirmed' } },
      }),
    );
    assert.equal(parsed.runId, 'run-1');
    for (const bad of [
      { verdicts: { F1: { verdict: 'maybe' } } },
      { runId: '../../etc', verdicts: {} },
      { F1: 'confirmed' },
    ]) {
      assert.throws(
        () => parseVerdicts(JSON.stringify(bad)),
        /verdicts file is invalid/,
      );
    }
  });
});
