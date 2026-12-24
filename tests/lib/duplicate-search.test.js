import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  findSimilarOpenStories,
  overlapScore,
  seedAsSource,
  tokenize,
} from '../../.agents/scripts/lib/duplicate-search.js';

const PLAN_MARKER = '<!-- plan-story: ccdf61552bc55267 -->';

function open(id, title, body = '') {
  return { id, title, body, url: `https://github.com/acme/core/issues/${id}` };
}

/** A full Mandrel Story body around the given substance. */
function storyBody({ goal, spec, changes, acceptance, marker = '' }) {
  return [
    `## Goal\n${goal}`,
    `## Spec\n${spec}\n\n### Decisions\n\n### Constraints\n\n### Verified facts`,
    `## Changes\n${changes}`,
    `## Acceptance\n- [ ] AC-1: ${acceptance}`,
    '## Verify\n- npm test',
    '## References',
    '## Non-Goals',
    marker,
  ].join('\n\n');
}

const EXPORT_BODY = {
  goal: 'Operators download invoices as spreadsheets.',
  spec: 'Stream rows from the ledger and escape separators in memo columns.',
  changes: '- `src/invoices/export.js` — creates',
  acceptance: 'A finished download opens in any spreadsheet program.',
};
const LOGIN_BODY = {
  goal: 'Members stay signed in after closing their browser.',
  spec: 'Rotate refresh tokens and revoke them on password change.',
  changes: '- `apps/auth/session.js` — refactors-existing',
  acceptance: 'A revoked token never authenticates again.',
};

describe('duplicate-search tokenize', () => {
  it('lowercases, drops stopwords and short words, and dedupes', () => {
    assert.deepEqual(
      [...tokenize('The Quick brown FOX jumps over the lazy fox, ok')],
      ['quick', 'brown', 'fox', 'jumps', 'over', 'lazy'],
    );
  });

  it('returns an empty set for empty or non-string input', () => {
    for (const input of ['', null, undefined, 42]) {
      assert.equal(tokenize(input).size, 0);
    }
  });

  it('drops HTML comments, multi-line ones included', () => {
    assert.deepEqual(
      [...tokenize('alpha <!-- hidden\nhash123 --> beta <!--gamma-->')],
      ['alpha', 'beta'],
    );
  });

  it('drops section headings but keeps a top-level title', () => {
    assert.deepEqual(
      [...tokenize('# Widget title\r\n\r\n## Non-Goals\r\n### Spec\r\nbody')],
      ['widget', 'title', 'body'],
    );
  });
});

describe('duplicate-search overlapScore', () => {
  it('is 1 for identical sets, 0 for disjoint or empty ones', () => {
    const a = new Set(['alpha', 'beta']);
    assert.equal(overlapScore(a, new Set(a)), 1);
    assert.equal(overlapScore(a, new Set(['gamma'])), 0);
    assert.equal(overlapScore(new Set(), a), 0);
    assert.equal(overlapScore(a, new Set()), 0);
  });

  it('is the shared share of all words otherwise', () => {
    assert.equal(
      overlapScore(new Set(['alpha', 'beta']), new Set(['beta', 'gamma'])),
      1 / 3,
    );
  });
});

describe('duplicate-search seedAsSource', () => {
  it('takes the first visible line as the title', () => {
    const text = `${PLAN_MARKER}\n\n## Export invoices\n\nmore`;
    assert.deepEqual(seedAsSource(text), {
      title: 'Export invoices',
      body: text,
    });
  });

  it('survives a seed that is only a hidden comment', () => {
    assert.deepEqual(seedAsSource(PLAN_MARKER), {
      title: '',
      body: PLAN_MARKER,
    });
  });
});

describe('findSimilarOpenStories', () => {
  const source = {
    title: 'Export invoices as spreadsheets',
    body: storyBody(EXPORT_BODY),
  };

  it('returns a near-copy with its id, title, score and link, never the source', () => {
    const copy = storyBody({
      ...EXPORT_BODY,
      spec: 'Stream rows from the ledger and quote separators in memo columns.',
    });
    const [match, ...rest] = findSimilarOpenStories({
      sources: [source],
      openStories: [
        open(1, source.title, source.body),
        open(2, 'Invoice spreadsheet download', copy),
        open(3, 'Keep members signed in', storyBody(LOGIN_BODY)),
      ],
      excludeIds: [1],
    });
    assert.deepEqual(rest, []);
    assert.equal(match.id, 2);
    assert.equal(match.title, 'Invoice spreadsheet download');
    assert.equal(match.url, 'https://github.com/acme/core/issues/2');
    assert.ok(match.score > 0.6 && match.score < 1, String(match.score));
  });

  it('gives the same score with or without hidden comments on either side', () => {
    const scoreOf = (sourceMarker, storyMarker) =>
      findSimilarOpenStories({
        sources: [
          {
            title: source.title,
            body: storyBody({ ...EXPORT_BODY, marker: sourceMarker }),
          },
        ],
        openStories: [
          open(
            2,
            'Invoice download',
            storyBody({ ...EXPORT_BODY, marker: storyMarker }),
          ),
        ],
      })[0].score;
    const plain = scoreOf('', '');
    assert.equal(scoreOf(PLAN_MARKER, ''), plain);
    assert.equal(scoreOf('', PLAN_MARKER), plain);
    assert.equal(scoreOf(PLAN_MARKER, '<!-- other\nlines -->'), plain);
  });

  it('ignores Stories that share only section headings and everyday words', () => {
    assert.deepEqual(
      findSimilarOpenStories({
        sources: [source],
        openStories: [
          open(3, 'Keep members signed in', storyBody(LOGIN_BODY)),
          open(4, 'What it is for', storyBody({ ...LOGIN_BODY, spec: 'It.' })),
        ],
      }),
      [],
    );
    const tiny = (goal) => `## Goal\n${goal}\n\n## Acceptance\n\n## Verify`;
    assert.deepEqual(
      findSimilarOpenStories({
        sources: [{ title: 'Export invoices', body: tiny('Download.') }],
        openStories: [open(5, 'Rotate tokens', tiny('Revoke.'))],
      }),
      [],
      'headings do not add up to a match however short the Stories are',
    );
  });

  it('matches a one-line seed against a title its body would drown out', () => {
    const [match] = findSimilarOpenStories({
      sources: [seedAsSource('export the invoices as spreadsheets')],
      openStories: [open(7, source.title, source.body)],
    });
    assert.equal(match.id, 7);
    assert.equal(match.score, 1);
  });

  it('compares and caps each source on its own', () => {
    const crowd = Array.from({ length: 8 }, (_, i) =>
      open(100 + i, source.title, source.body),
    );
    const login = {
      title: 'Keep members signed in',
      body: storyBody(LOGIN_BODY),
    };
    const nearLogin = open(
      9,
      'Session persistence',
      storyBody({ ...LOGIN_BODY, acceptance: 'Sessions outlive restarts.' }),
    );
    const out = findSimilarOpenStories({
      sources: [source, login],
      openStories: [...crowd, nearLogin],
    });
    assert.deepEqual(
      out.map((m) => m.id),
      [100, 101, 102, 103, 104, 9],
      'the weaker match of the second source survives the first one crowd',
    );
  });

  it('keeps the best score of a Story that matches two sources', () => {
    const out = findSimilarOpenStories({
      sources: [
        { title: 'Export invoices as archives', body: '' },
        source,
        { title: 'Export invoices as printouts', body: '' },
      ],
      openStories: [open(7, source.title, source.body)],
    });
    assert.deepEqual(
      out.map((m) => [m.id, m.score]),
      [[7, 1]],
    );
  });

  it('finds nothing for a source without words', () => {
    assert.deepEqual(
      findSimilarOpenStories({
        sources: [{ title: '', body: 'the and of' }],
        openStories: [open(7, source.title, source.body)],
      }),
      [],
    );
  });
});
