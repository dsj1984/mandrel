/**
 * Unit tests for `findings-renderer.js`.
 *
 * The renderer is the single source of
 * truth for the `code-review` structured-comment body. The snapshot
 * test pins the deterministic output for a fixed `Finding[]` input so
 * future renderer changes are reviewed explicitly rather than slipping
 * in unnoticed.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { findingId } from '../../../../.agents/scripts/lib/orchestration/review-providers/finding-identity.js';

import {
  countBySeverity,
  renderFinding,
  renderFindings,
} from '../../../../.agents/scripts/lib/orchestration/review-providers/findings-renderer.js';

test('countBySeverity: tallies all four tiers and ignores unknowns', () => {
  const counts = countBySeverity([
    { severity: 'critical', title: 'a', body: '' },
    { severity: 'high', title: 'b', body: '' },
    { severity: 'high', title: 'c', body: '' },
    { severity: 'medium', title: 'd', body: '' },
    { severity: 'suggestion', title: 'e', body: '' },
    { severity: 'bogus', title: 'f', body: '' },
  ]);
  assert.deepEqual(counts, {
    critical: 1,
    high: 2,
    medium: 1,
    suggestion: 1,
  });
});

test('countBySeverity: handles empty input', () => {
  assert.deepEqual(countBySeverity([]), {
    critical: 0,
    high: 0,
    medium: 0,
    suggestion: 0,
  });
});

test('renderFinding: includes file:line attribution and category', () => {
  const out = renderFinding({
    severity: 'high',
    title: 'Missing null check',
    body: 'Guard the `user` lookup.',
    file: 'src/foo.js',
    line: 42,
    category: 'security',
  });
  assert.match(
    out,
    /^#### 🟠 Missing null check — `src\/foo\.js:42` _\[security\]_/,
  );
  assert.match(out, /Guard the `user` lookup\./);
});

test('renderFinding: file without line drops the line suffix', () => {
  const out = renderFinding({
    severity: 'medium',
    title: 't',
    body: 'b',
    file: 'README.md',
  });
  assert.match(out, /— `README\.md`/);
  assert.doesNotMatch(out, /README\.md:/);
});

test('renderFinding: no file omits attribution entirely', () => {
  const out = renderFinding({ severity: 'suggestion', title: 't', body: 'b' });
  assert.equal(out.split('\n')[0], '#### 🟢 t');
});

test('renderFindings: empty findings list renders the "no findings" branch', () => {
  const out = renderFindings({
    scope: 'story',
    ticketId: 2825,
    baseRef: 'epic/2815',
    headRef: 'story-2825',
    findings: [],
    provider: 'llm-review',
  });
  assert.match(out, /## 🔬 Code Review — Story #2825/);
  assert.match(out, /\*\*Findings\*\*: 0/);
  assert.match(out, /### ✅ No findings/);
  // Tier counts always render even when zero, in canonical order.
  const criticalIdx = out.indexOf('🔴 Critical Blocker: 0');
  const highIdx = out.indexOf('🟠 High Risk: 0');
  const mediumIdx = out.indexOf('🟡 Medium Risk: 0');
  const suggestionIdx = out.indexOf('🟢 Suggestion: 0');
  assert.ok(criticalIdx >= 0 && criticalIdx < highIdx);
  assert.ok(highIdx < mediumIdx);
  assert.ok(mediumIdx < suggestionIdx);
});

test('renderFindings: deterministic snapshot for a fixed Finding[]', () => {
  const findings = [
    {
      severity: 'critical',
      title: 'SQL injection risk',
      body: 'Concatenating user input into the query.',
      file: 'src/db/query.js',
      line: 17,
      category: 'security',
    },
    {
      severity: 'suggestion',
      title: 'Rename helper',
      body: '`doThing` reads as a verb-only noun.',
      file: 'src/util.js',
      line: 3,
    },
    {
      severity: 'high',
      title: 'Missing await',
      body: 'Promise from `save()` is dropped.',
      file: 'src/api/handler.js',
      line: 88,
    },
    {
      severity: 'medium',
      title: 'Docstring drift',
      body: 'Args list does not match signature.',
    },
  ];

  const out = renderFindings({
    scope: 'story',
    ticketId: 2815,
    baseRef: 'main',
    headRef: 'story-2815',
    findings,
    provider: 'llm-review',
  });

  const expected = [
    '## 🔬 Code Review — Story #2815',
    '',
    '**Comparison**: `main` … `story-2815`',
    '**Provider**: `llm-review`',
    '**Findings**: 4',
    '',
    '### 📦 Severity Tier Counts',
    '',
    '- 🔴 Critical Blocker: 1',
    '- 🟠 High Risk: 1',
    '- 🟡 Medium Risk: 1',
    '- 🟢 Suggestion: 1',
    '',
    '### 🔴 Critical Blocker (1)',
    '',
    '#### 🔴 SQL injection risk — `src/db/query.js:17` _[security]_',
    '',
    'Concatenating user input into the query.',
    '',
    `<!-- finding:${findingId(findings[0])} -->`,
    '',
    '### 🟠 High Risk (1)',
    '',
    '#### 🟠 Missing await — `src/api/handler.js:88`',
    '',
    'Promise from `save()` is dropped.',
    '',
    `<!-- finding:${findingId(findings[2])} -->`,
    '',
    '### 🟡 Medium Risk (1)',
    '',
    '#### 🟡 Docstring drift',
    '',
    'Args list does not match signature.',
    '',
    `<!-- finding:${findingId(findings[3])} -->`,
    '',
    '### 🟢 Suggestion (1)',
    '',
    '#### 🟢 Rename helper — `src/util.js:3`',
    '',
    '`doThing` reads as a verb-only noun.',
    '',
    `<!-- finding:${findingId(findings[1])} -->`,
    '',
  ].join('\n');

  assert.equal(out, expected);
});

test('renderFindings: same input twice produces byte-identical output', () => {
  const input = {
    scope: /** @type {'story'} */ ('story'),
    ticketId: 1,
    baseRef: 'main',
    headRef: 'story-1',
    findings: [
      { severity: 'high', title: 't', body: 'b' },
      { severity: 'high', title: 'u', body: 'b' },
    ],
    provider: 'llm-review',
  };
  assert.equal(renderFindings(input), renderFindings(input));
});

test('renderFindings: omits provider line as "(unspecified)" when absent', () => {
  const out = renderFindings({
    scope: 'story',
    ticketId: 1,
    baseRef: 'main',
    headRef: 'story-1',
    findings: [],
  });
  assert.match(out, /\*\*Provider\*\*: _\(unspecified\)_/);
});

test('renderFinding: an ungrounded or truncated-context finding says why', () => {
  const out = renderFinding({
    severity: 'suggestion',
    title: 'Missing migration',
    body: 'b',
    ungrounded: 'git cat-file found db/0398.sql',
    context: 'reviewed-with-truncated-context',
  });
  assert.match(
    out,
    /Not blocking: ungrounded — git cat-file found db\/0398\.sql/,
  );
  assert.match(out, /Context: reviewed-with-truncated-context/);
  assert.doesNotMatch(
    renderFinding({ severity: 'critical', title: 't', body: 'b' }),
    /Not blocking|Context:/,
  );
});

test('renderFinding: a verifier-refuted finding says it is not blocking and why', () => {
  const text = renderFinding({
    severity: 'suggestion',
    title: 'Null deref',
    body: 'b',
    unverified: 'the value is checked on L4',
  });
  assert.match(
    text,
    /_Not blocking: unverified — the value is checked on L4\._/,
  );
});

test('renderFindings: states the critical-verification tally only when a verifier ran', () => {
  const base = {
    ticketId: 1,
    baseRef: 'main',
    headRef: 'h',
    findings: [],
    provider: 'llm-review',
  };
  const ran = renderFindings({
    ...base,
    verification: {
      attempted: 3,
      confirmed: 1,
      refuted: 1,
      uncertain: 0,
      errored: 1,
    },
  });
  assert.match(
    ran,
    /\*\*Critical verification\*\*: 3 attempted · 1 confirmed · 1 refuted · 0 uncertain · 1 errored/,
  );
  assert.doesNotMatch(renderFindings(base), /Critical verification/);
  assert.doesNotMatch(
    renderFindings({ ...base, verification: { attempted: 0 } }),
    /Critical verification/,
  );
});

test('renderFinding: a finding with several instances renders once, listing every location and its class', () => {
  const finding = {
    severity: 'critical',
    title: 'Unbounded retry',
    body: 'Loops forever on a 500.',
    file: 'src/a.js',
    line: 4,
    class: 'unbounded-retry',
    instances: [
      { file: 'src/a.js', line: 4 },
      { file: 'src/b.js', line: 19 },
      { file: 'src/c.js' },
    ],
  };
  const out = renderFindings({
    ticketId: 1,
    baseRef: 'main',
    headRef: 'h',
    findings: [finding],
  });
  assert.equal(out.match(/#### 🔴 Unbounded retry/g).length, 1);
  assert.match(out, /`unbounded-retry`/);
  assert.match(
    out,
    /Instances:\n- `src\/a\.js:4`\n- `src\/b\.js:19`\n- `src\/c\.js`/,
  );
  assert.ok(out.includes(`<!-- finding:${findingId(finding)} -->`));
});

test('renderFinding: a single-location finding carries no Instances list', () => {
  const out = renderFinding({
    severity: 'high',
    title: 't',
    body: 'b',
    file: 'src/a.js',
    line: 1,
    instances: [{ file: 'src/a.js', line: 1 }],
  });
  assert.doesNotMatch(out, /Instances:/);
});

test('renderFindings: a repeat renders collapsed under Previously raised, without its body', () => {
  const repeat = {
    severity: 'critical',
    title: 'Unbounded retry',
    body: 'BODY-NOT-REPOSTED',
    file: 'src/a.js',
    line: 9,
    class: 'unbounded-retry',
    repeat: true,
  };
  const fresh = { severity: 'high', title: 'New one', body: 'fresh body' };
  const out = renderFindings({
    ticketId: 1,
    baseRef: 'main',
    headRef: 'h',
    findings: [repeat, fresh],
  });
  assert.doesNotMatch(out, /BODY-NOT-REPOSTED/);
  assert.doesNotMatch(out, /### 🔴 Critical Blocker \(/);
  assert.match(out, /- 🔴 Critical Blocker: 1/);
  assert.match(out, /### ♻️ Previously raised \(1\)/);
  const id = findingId(repeat);
  assert.match(
    out,
    new RegExp(`- 🔴 Unbounded retry — \`${id}\` — \`src/a\\.js:9\``),
  );
  assert.ok(out.includes(`<!-- finding:${id} -->`));
  assert.match(out, /fresh body/);
});

test('renderFindings: states how many findings skipPaths dropped', () => {
  const out = renderFindings({
    ticketId: 1,
    baseRef: 'main',
    headRef: 'h',
    findings: [],
    skipped: 3,
  });
  assert.match(out, /\*\*Skipped by `skipPaths`\*\*: 3/);
  const none = renderFindings({
    ticketId: 1,
    baseRef: 'main',
    headRef: 'h',
    findings: [],
  });
  assert.doesNotMatch(none, /skipPaths/);
});

const earlier = (id, status, reason) => ({
  id,
  title: `Bug ${id}`,
  instances: [{ file: 'src/a.js', line: 3 }],
  headSha: 'abc123',
  status,
  ...(reason ? { reason } : {}),
});

test('#5974 AC-6: Earlier CRITICALs lists each with its status, on a zero-finding run too', () => {
  const out = renderFindings({
    ticketId: 1,
    baseRef: 'main',
    headRef: 'h',
    findings: [],
    earlierCriticals: [
      earlier('a', 'fixed', 'gone'),
      earlier('b', 'refuted', 'guarded'),
      earlier('c', 'overridden'),
    ],
  });
  assert.match(out, /### 🔁 Earlier CRITICALs \(3\)/);
  assert.ok(
    out.includes(
      '- Bug a — `a` — `src/a.js:3` — raised at `abc123` — **fixed**: gone',
    ),
  );
  assert.match(out, /`b` .* — \*\*refuted\*\*: guarded/);
  assert.match(out, /`c` .* — \*\*overridden\*\*$/m);
  assert.match(out, /### ✅ No findings/);
});

test('#5974 AC-6: a carried CRITICAL renders only under Earlier CRITICALs, and no unqualified no-findings claim', () => {
  const carried = {
    severity: 'critical',
    title: 'Bug c',
    body: 'CARRIED-BODY',
    file: 'src/a.js',
    line: 3,
    carried: 'still there',
    carriedId: 'c',
    repeat: true,
  };
  const out = renderFindings({
    ticketId: 1,
    baseRef: 'main',
    headRef: 'h',
    findings: [carried],
    earlierCriticals: [earlier('c', 'still-open', 'still there')],
  });
  assert.match(out, /- 🔴 Critical Blocker: 1/);
  assert.match(out, /\*\*still open\*\*: still there/);
  assert.doesNotMatch(out, /CARRIED-BODY|Previously raised|No findings/);
  assert.doesNotMatch(out, /### 🔴 Critical Blocker \(/);
  const open = renderFindings({
    ticketId: 1,
    baseRef: 'main',
    headRef: 'h',
    findings: [],
    earlierCriticals: [earlier('c', 'still-open')],
  });
  assert.doesNotMatch(open, /No findings/);
  const none = renderFindings({
    ticketId: 1,
    baseRef: 'main',
    headRef: 'h',
    findings: [],
  });
  assert.doesNotMatch(none, /Earlier CRITICALs/);
});

test('renderFindings: a degraded gate suppresses the unqualified "No findings" claim (Story #4839 AC-2)', () => {
  const degradations = [
    {
      tool: 'native-review-lint',
      gate: 'scoped-lint',
      surface: 'markdownlint',
      kind: 'verdict-missing',
      reason: 'runner-not-installed',
    },
  ];

  const degradedBody = renderFindings({
    ticketId: 4839,
    baseRef: 'main',
    headRef: 'story-4839',
    findings: [],
    provider: 'llm-review',
    degradations,
  });

  assert.equal(
    degradedBody.includes('### ✅ No findings'),
    false,
    'a review that could not run a gate must never render an unqualified clean verdict',
  );
  assert.match(degradedBody, /Degraded gates\*\*: 1 \(did not run\)/);
  assert.match(degradedBody, /### ⚠️ Degraded Gates \(1\)/);
  assert.match(degradedBody, /scoped-lint.+markdownlint.+runner-not-installed/);
  assert.match(degradedBody, /### ⚠️ No findings — 1 gate\(s\) did not run/);

  // AC-3: the severity tally is untouched — the degradation is not a finding.
  assert.match(degradedBody, /- 🔴 Critical Blocker: 0/);
  assert.match(degradedBody, /- 🟠 High Risk: 0/);
  assert.match(degradedBody, /- 🟡 Medium Risk: 0/);
  assert.match(degradedBody, /- 🟢 Suggestion: 0/);
  assert.match(degradedBody, /\*\*Findings\*\*: 0/);
});

test('renderFindings: a healthy review body is byte-identical with an absent or empty degradation list (AC-5)', () => {
  const base = {
    ticketId: 4839,
    baseRef: 'main',
    headRef: 'story-4839',
    findings: [],
    provider: 'llm-review',
  };

  const withoutField = renderFindings(base);
  const withEmpty = renderFindings({ ...base, degradations: [] });

  assert.equal(withEmpty, withoutField);
  assert.match(withoutField, /### ✅ No findings/);
  assert.equal(withoutField.includes('Degraded'), false);
  assert.equal(withoutField.includes('less context'), false);
});

const gap = (kind, reason = `${kind} reason`) => ({
  tool: 'code-review',
  gate: 'codeReview',
  surface: 'model-bug-review',
  kind,
  reason,
});

const renderGaps = (...degradations) =>
  renderFindings({
    ticketId: 1,
    baseRef: 'main',
    headRef: 'h',
    findings: [],
    provider: 'llm-review',
    degradations,
  });

/** The bullets a consumer counts, in today's exact form. */
const didNotRunBullets = (body) =>
  body.match(
    /^- `[^`]+` → `[^`]+` \([a-z-]+\) could not execute — .+ \(emitter: `[^`]+`\)\.$/gm,
  ) ?? [];

test('AC-4: a review whose only gaps are context-reduced says it had less context, never that a gate did not run', () => {
  const body = renderGaps(
    gap('context-reduced', 'callers block incomplete: 2 symbol(s)'),
    { surface: 'class-sweep', reason: 'a record with no kind' },
  );
  assert.doesNotMatch(body, /\*\*Degraded gates\*\*|Degraded Gates/);
  assert.doesNotMatch(body, /did(?: \*\*)?not run|could not execute/i);
  assert.match(body, /### ℹ️ Reviewed with less context \(2\)/);
  assert.match(
    body,
    /^- \*\*model-bug-review\*\*: callers block incomplete: 2 symbol\(s\)$/m,
  );
  assert.match(body, /^- \*\*class-sweep\*\*: a record with no kind$/m);
  assert.match(body, /### ✅ No findings/);
});

test('AC-5: the header line and bullets keep their form, and the count is the bullets, not the context-reduced records', () => {
  const body = renderGaps(
    gap('verdict-missing', 'boom'),
    gap('context-reduced'),
    gap('coverage-partial', 'cut'),
  );
  assert.match(body, /^\*\*Degraded gates\*\*: 2 \(did not run\)$/m);
  assert.deepEqual(didNotRunBullets(body), [
    '- `codeReview` → `model-bug-review` (verdict-missing) could not execute — boom (emitter: `code-review`).',
    '- `codeReview` → `model-bug-review` (coverage-partial) could not execute — cut (emitter: `code-review`).',
  ]);
  assert.match(body, /### ⚠️ No findings — 2 gate\(s\) did not run/);
  assert.match(body, /### ℹ️ Reviewed with less context \(1\)/);
});

test('AC-4: no review recommends npm run lint', () => {
  for (const kind of [
    'verdict-missing',
    'coverage-partial',
    'context-reduced',
  ]) {
    assert.doesNotMatch(renderGaps(gap(kind)), /npm run lint/);
  }
});
