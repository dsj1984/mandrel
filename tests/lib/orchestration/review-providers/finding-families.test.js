// Finding families: class aliases fold to one slug, registered families merge
// within a run, and a checker-backed family is live only when installed.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  canonicalClass,
  checkerBackedFamilies,
  mergeFamilies,
} from '../../../../.agents/scripts/lib/orchestration/review-providers/finding-families.js';
import { findingId } from '../../../../.agents/scripts/lib/orchestration/review-providers/finding-identity.js';
import { parseProviderFindings } from '../../../../.agents/scripts/lib/orchestration/review-providers/parse-findings.js';

const INSTALLED = {
  delivery: {
    handoff: {
      firstChecks: [
        { cmd: 'node', args: ['.agents/scripts/check-comment-citations.js'] },
      ],
    },
  },
};

const critical = (cls, file, line) => ({
  severity: 'critical',
  title: `${cls} at ${file}`,
  body: 'b',
  class: cls,
  file,
  line,
  instances: [{ file, line }],
});

describe('canonicalClass', () => {
  it('folds the observed comment-citation aliases into one family', () => {
    for (const cls of [
      'comment-cites-ticket',
      'comment-cites-ticket-number',
      'comment-references-story',
      'comment-cites-issue-ids',
      'ticket-number-in-comment',
    ]) {
      assert.equal(canonicalClass(cls), 'comment-cites-ticket', cls);
    }
    assert.equal(
      canonicalClass('comment-names-removed-file'),
      'comment-names-deleted-file',
    );
  });

  it('leaves an unregistered class and an absent class alone', () => {
    assert.equal(canonicalClass('null-dereference'), 'null-dereference');
    assert.equal(canonicalClass(undefined), undefined);
  });

  it('is applied at parse time, so both aliases share one id', () => {
    const raw = JSON.stringify({
      findings: [
        { title: 'a', body: 'b', class: 'comment-cites-ticket', file: 'x.js' },
        {
          title: 'c',
          body: 'd',
          class: 'comment-cites-ticket-number',
          file: 'x.js',
        },
      ],
    });
    const [a, b] = parseProviderFindings(raw, {
      errorPrefix: 'p',
      mapSeverity: () => 'critical',
    });
    assert.equal(a.class, 'comment-cites-ticket');
    assert.equal(findingId(a), findingId(b));
  });
});

describe('mergeFamilies', () => {
  it('merges one family in a run into one finding with the instance union', () => {
    const merged = mergeFamilies([
      critical('comment-cites-ticket', 'a.js', 1),
      critical('comment-cites-ticket-number', 'b.js', 4),
      critical('comment-cites-ticket', 'a.js', 1),
    ]);
    assert.equal(merged.length, 1);
    assert.equal(merged[0].class, 'comment-cites-ticket');
    assert.deepEqual(merged[0].instances, [
      { file: 'a.js', line: 1 },
      { file: 'b.js', line: 4 },
    ]);
  });

  it('never merges two findings of an unregistered class', () => {
    const merged = mergeFamilies([
      critical('null-dereference', 'a.js', 1),
      critical('null-dereference', 'b.js', 2),
    ]);
    assert.equal(merged.length, 2);
  });
});

describe('checkerBackedFamilies', () => {
  it('is empty until the checker is listed in firstChecks', () => {
    assert.deepEqual([...checkerBackedFamilies({})], []);
    assert.deepEqual(
      [...checkerBackedFamilies(INSTALLED)],
      ['comment-cites-ticket'],
    );
  });
});
