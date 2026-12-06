import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { stripJsComments } from '../../../../.agents/scripts/lib/source-text/strip-js-comments.js';
import { findMergeLockoutViolations } from '../../../../scripts/check-lifecycle-lint.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const SCRIPTS_DIR = path.join(REPO_ROOT, '.agents', 'scripts');

export function assertMergeGateOrdering(records) {
  const violations = [];
  const reportedSeqIds = new Set();
  let readySeen = false;
  for (const r of records) {
    if (!r || typeof r !== 'object') continue;
    // Only `completed` records count as a fully-landed ready emit —
    // `emitted` alone (without `completed`) means the bus crashed
    // mid-handler, and a `failed` record means the listener threw.
    // Neither is a safe predecessor for an arm.
    if (r.event === 'epic.merge.ready' && r.kind === 'completed') {
      readySeen = true;
    }
    if (r.event === 'epic.merge.armed' && r.kind !== 'failed') {
      const seqKey = String(r.seqId ?? '');
      if (!readySeen && !reportedSeqIds.has(seqKey)) {
        reportedSeqIds.add(seqKey);
        violations.push({
          seqId: r.seqId ?? null,
          reason: 'epic.merge.armed without preceding epic.merge.ready',
        });
      }
    }
  }
  return { ok: violations.length === 0, violations };
}

function healthyLedger() {
  return [
    { kind: 'emitted', event: 'pr.created', seqId: 1 },
    { kind: 'completed', event: 'pr.created', seqId: 1 },
    { kind: 'emitted', event: 'epic.watch.start', seqId: 2 },
    { kind: 'completed', event: 'epic.watch.start', seqId: 2 },
    { kind: 'emitted', event: 'epic.watch.end', seqId: 3 },
    { kind: 'completed', event: 'epic.watch.end', seqId: 3 },
    { kind: 'emitted', event: 'epic.merge.ready', seqId: 4 },
    { kind: 'completed', event: 'epic.merge.ready', seqId: 4 },
    { kind: 'emitted', event: 'epic.merge.armed', seqId: 5 },
    { kind: 'completed', event: 'epic.merge.armed', seqId: 5 },
  ];
}

function armedWithoutReadyLedger() {
  return [
    { kind: 'emitted', event: 'pr.created', seqId: 1 },
    { kind: 'completed', event: 'pr.created', seqId: 1 },
    { kind: 'emitted', event: 'epic.merge.armed', seqId: 2 },
    { kind: 'completed', event: 'epic.merge.armed', seqId: 2 },
  ];
}

describe('assertMergeGateOrdering (lifecycle invariant)', () => {
  it('returns ok:true for a healthy fixture', () => {
    const out = assertMergeGateOrdering(healthyLedger());
    assert.equal(out.ok, true);
    assert.deepEqual(out.violations, []);
  });

  it('flags an armed-before-ready ledger as a violation', () => {
    const out = assertMergeGateOrdering(armedWithoutReadyLedger());
    assert.equal(out.ok, false);
    assert.equal(out.violations.length, 1);
    assert.match(
      out.violations[0].reason,
      /epic\.merge\.armed without preceding epic\.merge\.ready/,
    );
  });

  it('flags an armed event that only follows a FAILED ready emit', () => {
    const ledger = [
      { kind: 'emitted', event: 'epic.merge.ready', seqId: 1 },
      { kind: 'failed', event: 'epic.merge.ready', seqId: 1 },
      { kind: 'emitted', event: 'epic.merge.armed', seqId: 2 },
    ];
    const out = assertMergeGateOrdering(ledger);
    assert.equal(out.ok, false);
    assert.equal(out.violations.length, 1);
  });

  it('passes when ready precedes armed even with intervening events', () => {
    const ledger = [
      { kind: 'emitted', event: 'epic.merge.ready', seqId: 1 },
      { kind: 'completed', event: 'epic.merge.ready', seqId: 1 },
      { kind: 'emitted', event: 'notification.emitted', seqId: 2 },
      { kind: 'emitted', event: 'checkpoint.written', seqId: 3 },
      { kind: 'emitted', event: 'epic.merge.armed', seqId: 4 },
    ];
    const out = assertMergeGateOrdering(ledger);
    assert.equal(out.ok, true);
  });
});

describe('merge-gate-ordering: gh pr merge appears only in auto-merge.js', () => {
  it('repo-wide grep confirms the literal is confined to the Story close path', () => {
    // The lint backstop already enforces this at `npm run lint`
    // time; this contract test calls the same helper independently
    // so a future divergence between lint and contract is caught.
    // Match the SCRIPTS_DIR scope the production lint runner uses
    // (`check-lifecycle-lint.js` main()) so the contract test
    // checks the same surface the merge-lockout rule enforces.
    const violations = findMergeLockoutViolations(SCRIPTS_DIR, {
      read: readFileSync,
    });
    assert.equal(
      violations.length,
      0,
      `expected zero merge-lockout violations; got ${violations.length}:\n${violations
        .map((v) => `  ${v.file}:${v.line} — ${v.hint}`)
        .join('\n')}`,
    );
  });

  it('auto-merge.js itself DOES contain the literal (production sanity)', () => {
    // The whole point of the lockout is that ONE file legitimately
    // calls `gh pr merge`. If the Story close auto-merge phase doesn't
    // carry the literal anymore, the safety chain is broken.
    const armerPath = path.join(
      REPO_ROOT,
      '.agents',
      'scripts',
      'lib',
      'orchestration',
      'single-story-close',
      'phases',
      'auto-merge.js',
    );
    const text = readFileSync(armerPath, 'utf8');
    const stripped = stripJsComments(text);
    assert.match(
      stripped,
      /gh.*pr.*merge/,
      'auto-merge.js MUST contain a gh pr merge call site',
    );
  });
});
