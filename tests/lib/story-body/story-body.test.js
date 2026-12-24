import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  extractChangePaths,
  parse,
  StoryBodyParseError,
  serialize,
} from '../../../.agents/scripts/lib/story-body/story-body.js';

const CANONICAL_MARKDOWN = `## Goal
Create the shared canonical Story-body parser/serializer.

## Changes
- \`.agents/scripts/lib/story-body/story-body.js\`
- \`tests/lib/story-body/story-body.test.js\`

## Acceptance
- [ ] AC-1: parse() returns a StoryBody with all sections populated
- [ ] AC-2: serialize(parse(md)) round-trips cleanly

## Verify
- npm test -- tests/lib/story-body/story-body.test.js (unit)`;

// Pre-cutover body shape: `## Changes` / `## References` as raw
// inline-JSON object bullets and unnumbered acceptance checkboxes. Live issue
// bodies in this shape are never rewritten, so parse() must accept it
// indefinitely.
const LEGACY_JSON_BULLET_MARKDOWN = `## Goal
Create the shared canonical Story-body parser/serializer.

## Changes
- ${JSON.stringify({ path: '.agents/scripts/lib/story-body/story-body.js', assumption: 'creates' })}
- ${JSON.stringify({ path: 'tests/lib/story-body/story-body.test.js', assumption: 'creates' })}

## Acceptance
- [ ] parse() returns a StoryBody with all sections populated
- [ ] serialize(parse(md)) round-trips cleanly

## Verify
- npm test -- tests/lib/story-body/story-body.test.js (unit)

## References
- ${JSON.stringify({ path: 'docs/architecture.md', assumption: 'exists' })}`;

const CANONICAL_BODY = {
  goal: 'Create the shared canonical Story-body parser/serializer.',
  changes: [
    {
      path: '.agents/scripts/lib/story-body/story-body.js',
      assumption: null,
    },
    {
      path: 'tests/lib/story-body/story-body.test.js',
      assumption: null,
    },
  ],
  acceptance: [
    'parse() returns a StoryBody with all sections populated',
    'serialize(parse(md)) round-trips cleanly',
  ],
  verify: ['npm test -- tests/lib/story-body/story-body.test.js (unit)'],
  references: [],
  depends_on: [],
};

describe('parse() — markdown', () => {
  it('returns all canonical sections from well-formed markdown', () => {
    const { body, info } = parse(CANONICAL_MARKDOWN);
    assert.equal(
      body.goal,
      'Create the shared canonical Story-body parser/serializer.',
    );
    assert.equal(body.changes.length, 2);
    assert.equal(body.acceptance.length, 2);
    assert.equal(body.verify.length, 1);
    assert.equal(body.references.length, 0);
    assert.equal(info.hasGoalSection, true);
    assert.equal(info.hasChangesSection, true);
    assert.equal(info.hasAcceptanceSection, true);
    assert.equal(info.hasVerifySection, true);
    assert.equal(info.isUnstructuredBody, false);
  });

  it('parses canonical PathEntry objects from changes', () => {
    const { body } = parse(CANONICAL_MARKDOWN);
    const first = body.changes[0];
    assert.deepEqual(first, {
      path: '.agents/scripts/lib/story-body/story-body.js',
      assumption: null,
    });
  });

  it('extracts depends_on from `blocked by` footer lines', () => {
    const md = `${CANONICAL_MARKDOWN}\n\n---\nparent: #3225\nEpic: #3211\nblocked by #3229\nblocked by #3228`;
    const { body } = parse(md);
    assert.deepEqual(body.depends_on, ['#3229', '#3228']);
  });

  it('still ends the body at an old footer that opens with `blocks #N` (Story #6465)', () => {
    const plain = parse(CANONICAL_MARKDOWN).body;
    for (const [footer, dependsOn] of [
      ['blocks #7', []],
      ['blocks #7\nblocked by #3', ['#3']],
    ]) {
      const { body } = parse(`${CANONICAL_MARKDOWN}\n\n---\n${footer}`);
      assert.deepEqual(body, { ...plain, depends_on: dependsOn });
    }
  });

  it('returns empty depends_on when no footer is present', () => {
    const { body } = parse(CANONICAL_MARKDOWN);
    assert.deepEqual(body.depends_on, []);
  });

  it('emits no warnings for a clean canonical markdown body', () => {
    const { warnings } = parse(CANONICAL_MARKDOWN);
    assert.deepEqual(warnings, []);
  });

  it('does not bleed a trailing unrecognized heading into the prior section', () => {
    // A canonical body followed by a free-form, single-word `## Notes`
    // section (a heading that matches the canonical `## Word` shape but is
    // not a recognized field).
    const md = `${CANONICAL_MARKDOWN}

## Notes
- not touching b.js
- some other negative bound`;
    const { body } = parse(md);
    assert.deepEqual(body.verify, [
      'npm test -- tests/lib/story-body/story-body.test.js (unit)',
    ]);
    assert.deepEqual(body.acceptance, [
      'parse() returns a StoryBody with all sections populated',
      'serialize(parse(md)) round-trips cleanly',
    ]);
  });

  it('still registers a recognized heading that follows an unrecognized one', () => {
    // A single-word unknown heading between Goal and Verify must close the
    // Goal section without re-entering the preamble, so the later
    // `## Verify` still registers normally.
    const md = `## Goal
Do the thing.

## Notes
- nope

## Verify
- npm test (unit)`;
    const { body } = parse(md);
    assert.equal(body.goal, 'Do the thing.');
    assert.deepEqual(body.verify, ['npm test (unit)']);
  });
});

describe('parse() — path entry shapes (Story #5342)', () => {
  it('throws StoryBodyParseError for a prose bullet in markdown', () => {
    const md = `## Goal\nWire X to Y.\n\n## Changes\n- src/foo.js: extract handler\n\n## Acceptance\n- [ ] it works\n\n## Verify\n- npm test (unit)`;
    assert.throws(
      () => parse(md),
      (err) => {
        assert.ok(err instanceof StoryBodyParseError);
        assert.match(err.message, /is prose, not a path/);
        return true;
      },
    );
  });

  it('AC-1: parses the path shapes git tracks but the old token class refused', () => {
    // Route-segment paths and extensionless top-level files were rejected as
    // prose by the `[\w@*-]*[/.][\w@./*-]+` class the bare bullet used to
    // carry — the object form accepted every one of them without complaint.
    for (const path of [
      'app/[slug]/page.tsx',
      'app/(marketing)/page.tsx',
      'src/routes/$id.svelte',
      'Makefile',
      'src/{a,b}/mod.ts',
      'packages/ui/Button+icon.tsx',
      'docs/~draft.md',
      'scripts/build#1.sh',
      'src/a:b.ts',
    ]) {
      const md = `## Goal\nWire X to Y.\n\n## Changes\n- \`${path}\`\n\n## Acceptance\n- [ ] it works\n\n## Verify\n- npm test (unit)`;
      assert.deepEqual(
        parse(md).body.changes,
        [{ path, assumption: null }],
        `bare bullet must parse as a path entry: ${path}`,
      );
      // And unbackticked, which is the other documented default form.
      const bare = md.replace(`\`${path}\``, path);
      assert.deepEqual(parse(bare).body.changes, [{ path, assumption: null }]);
    }
  });

  it('AC-3: names a whitespace-bearing bullet as prose, not as an unparseable path', () => {
    const md = `## Goal\nWire X to Y.\n\n## Changes\n- rework the handler wiring\n\n## Acceptance\n- [ ] it works\n\n## Verify\n- npm test (unit)`;
    assert.throws(
      () => parse(md),
      (err) => {
        assert.ok(err instanceof StoryBodyParseError);
        assert.match(err.message, /is prose, not a path/);
        assert.doesNotMatch(err.message, /names no usable path/);
        return true;
      },
    );
  });

  it('AC-3: a single token that is no path is refused as a path, not as prose', () => {
    // The counterpart refusal: no whitespace, so "write it as a path" is the
    // wrong advice — the bullet named nothing at all.
    const md = `## Goal\nWire X to Y.\n\n## Changes\n- \`\`\n\n## Acceptance\n- [ ] it works\n\n## Verify\n- npm test (unit)`;
    assert.throws(
      () => parse(md),
      (err) => {
        assert.ok(err instanceof StoryBodyParseError);
        assert.match(err.message, /names no usable path/);
        return true;
      },
    );
  });

  it('keeps a malformed inline-JSON bullet failing closed rather than reading it as a path', () => {
    const md = `## Goal\nWire X to Y.\n\n## Changes\n- {"path":}\n\n## Acceptance\n- [ ] it works\n\n## Verify\n- npm test (unit)`;
    assert.throws(() => parse(md), /names no usable path/);
  });

  it('throws StoryBodyParseError for prose entries in structured object input', () => {
    const obj = {
      goal: 'Wire X to Y.',
      changes: [{ path: 'src/foo.js', assumption: null }, 'src/bar.js: edit'],
      acceptance: ['foo test passes'],
      verify: ['npm test (unit)'],
    };
    assert.throws(() => parse(obj), StoryBodyParseError);
  });

  it('parses a bare path bullet with a null assumption and round-trips it', () => {
    const md = `## Goal\nWire X to Y.\n\n## Changes\n- src/foo.js\n- \`src/bar.js\`\n\n## Acceptance\n- [ ] it works\n\n## Verify\n- npm test`;
    const { body } = parse(md);
    assert.deepEqual(body.changes, [
      { path: 'src/foo.js', assumption: null },
      { path: 'src/bar.js', assumption: null },
    ]);
    // The bare form survives serialization rather than silently acquiring a
    // derivation the author never made — persist fills it in by probing base.
    const round = serialize(body);
    assert.match(round, /^- `src\/foo\.js`$/m);
    assert.deepEqual(parse(round).body.changes, body.changes);
  });

  it('parses an object entry that names only a path', () => {
    const { body } = parse({
      goal: 'Wire X to Y.',
      changes: [{ path: 'src/foo.js' }],
      acceptance: ['it works'],
      verify: ['npm test'],
    });
    assert.deepEqual(body.changes, [{ path: 'src/foo.js', assumption: null }]);
  });
});

describe('parse() — machine comment markers in path sections', () => {
  // Plan-persist appends audit provenance and plan-story markers after the
  // last section; when that section is References they land in a path list.
  const auditSeededBody = [
    '## Goal',
    'Wire X to Y.',
    '',
    '## Changes',
    '- src/foo.js',
    '',
    '## Acceptance',
    '- [ ] it works',
    '',
    '## Verify',
    '- npm test',
    '',
    '## References',
    '- `docs/foo.md` — exists',
    '',
    '<!-- audit-fingerprints: 35ef3c6af68330191c590d627d0ede1b85d08790 -->',
    '<!-- audit-semantic-keys: solid␟src/foo.js -->',
    '',
    '',
    '<!-- plan-story: 0fb6766e8d24d695 -->',
  ].join('\n');

  it('skips whole-line HTML comments trailing a References list', () => {
    const { body } = parse(auditSeededBody);
    assert.deepEqual(body.references, [
      { path: 'docs/foo.md', assumption: null },
    ]);
  });

  it('skips whole-line HTML comments inside a Changes list', () => {
    const md =
      '## Goal\nWire X to Y.\n\n## Changes\n- src/foo.js\n<!-- audit-labels: audit::quality -->\n- src/bar.js\n\n## Acceptance\n- [ ] it works';
    const { body } = parse(md);
    assert.deepEqual(
      body.changes.map((e) => e.path),
      ['src/foo.js', 'src/bar.js'],
    );
  });

  it('keeps the plan-story marker out of a trailing Verify list', () => {
    // deliver-light receipt shape: Verify is the last section, so the
    // fingerprint persist appends lands under it.
    const receipt = [
      '## Goal',
      'Fix the thing.',
      '',
      '## Acceptance',
      '- [ ] AC-1: The change lands.',
      '',
      '## Verify',
      '- npm test (unit)',
      '',
      '<!-- plan-story: cfcda707c9a9abf6 -->',
    ].join('\n');
    const { body } = parse(receipt);
    assert.deepEqual(body.verify, ['npm test (unit)']);
    assert.deepEqual(body.acceptance, ['The change lands.']);
  });

  it('skips whole-line comments inside Acceptance and Non-Goals lists', () => {
    const md =
      '## Goal\nWire X.\n\n## Acceptance\n- [ ] it works\n<!-- note -->\n\n## Non-Goals\n- no Y\n<!-- plan-story: abc123 -->';
    const { body } = parse(md);
    assert.deepEqual(body.acceptance, ['it works']);
    assert.deepEqual(body.non_goals, ['no Y']);
  });

  it('ends a trailing References list at a blockquote instead of parsing it as an entry', () => {
    const md = [
      '## Goal',
      'Wire X to Y.',
      '',
      '## Changes',
      '- src/foo.js',
      '',
      '## Acceptance',
      '- [ ] it works',
      '',
      '## References',
      '- `docs/foo.md` — exists',
      '',
      '> **Amended 2026-12-04:** scope narrowed after review.',
      '',
      '<!-- plan-story: 0fb6766e8d24d695 -->',
    ].join('\n');
    const { body, warnings } = parse(md);
    assert.deepEqual(body.references, [
      { path: 'docs/foo.md', assumption: null },
    ]);
    assert.deepEqual(
      body.changes.map((e) => e.path),
      ['src/foo.js'],
    );
    assert.ok(warnings.some((w) => w.startsWith('path-list-trailing-prose')));
  });

  it('ends a trailing Changes list at a prose paragraph', () => {
    const md =
      '## Goal\nWire X.\n\n## Acceptance\n- [ ] it works\n\n## Changes\n- src/foo.js\n- src/bar.js\n\nNote: bar is shared with a sibling Story.';
    const { body } = parse(md);
    assert.deepEqual(
      body.changes.map((e) => e.path),
      ['src/foo.js', 'src/bar.js'],
    );
  });

  it('still refuses a prose bullet that merely contains a comment', () => {
    const md =
      '## Goal\nWire X to Y.\n\n## Changes\n- src/foo.js <!-- note --> extra words\n\n## Acceptance\n- [ ] it works';
    assert.throws(() => parse(md), StoryBodyParseError);
  });
});

describe('parse() — appended attribution footer (Story #6436)', () => {
  const FOOTER = [
    '',
    '---',
    '_Generated by [Claude Code](https://claude.ai/code)_',
  ];
  const SECTIONS = {
    changes: ['## Changes', '- `src/foo.js` — creates'],
    acceptance: ['## Acceptance', '- [ ] AC-1: it works'],
    verify: ['## Verify', '- npm test (unit)'],
    references: ['## References', '- `docs/foo.md` — exists'],
    non_goals: ['## Non-Goals', '- no Y'],
  };

  /** A body whose last section is `last`, followed by `tail`. */
  function bodyEndingWith(last, tail) {
    const { [last]: lastSection, ...rest } = SECTIONS;
    return ['## Goal', 'Wire X.', ...Object.values(rest).flat(), ...lastSection]
      .concat(tail)
      .join('\n');
  }

  for (const last of Object.keys(SECTIONS)) {
    for (const [eol, name] of [
      ['\n', 'LF'],
      ['\r\n', 'CRLF'],
    ]) {
      it(`yields only the authored entries when ${last} is last (${name})`, () => {
        const md = bodyEndingWith(last, FOOTER).replaceAll('\n', eol);
        const { body, warnings } = parse(md);
        assert.deepEqual(body.changes, [
          { path: 'src/foo.js', assumption: null },
        ]);
        assert.deepEqual(body.acceptance, ['it works']);
        assert.deepEqual(body.verify, ['npm test (unit)']);
        assert.deepEqual(body.references, [
          { path: 'docs/foo.md', assumption: null },
        ]);
        assert.deepEqual(body.non_goals, ['no Y']);
        assert.deepEqual(warnings, []);
      });
    }
  }

  it('parses an empty path section that holds only the footer', () => {
    const md = ['## Goal', 'Wire X.', '## Changes', ...FOOTER].join('\n');
    assert.deepEqual(parse(md).body.changes, []);
  });

  it('skips every thematic-break spelling and a session-linked attribution', () => {
    for (const rule of ['---', '***', '___', '- - -', '-----']) {
      const { body } = parse(
        bodyEndingWith('verify', [
          '',
          rule,
          '_Generated by [Claude Code](https://claude.ai/code/session_01Ab)_',
        ]),
      );
      assert.deepEqual(body.verify, ['npm test (unit)'], rule);
    }
  });

  it('still reads blocked-by edges on either side of the attribution', () => {
    const edge = ['', '---', 'blocked by #7'];
    for (const tail of [
      [...FOOTER, ...edge],
      [...edge, ...FOOTER],
    ]) {
      const { body } = parse(bodyEndingWith('verify', tail));
      assert.deepEqual(body.depends_on, ['#7']);
      assert.deepEqual(body.verify, ['npm test (unit)']);
    }
  });

  it('keeps authored verify lines that carry no bullet', () => {
    // The Issue Form asks for one command per line, and live bodies number them.
    const md = [
      '## Goal',
      'Wire X.',
      '## Verify',
      'npm run lint',
      '1. npm test',
      '- node cli.js --- _Generated by [Claude Code](https://claude.ai/code)_',
      ...FOOTER,
    ].join('\n');
    assert.deepEqual(parse(md).body.verify, [
      'npm run lint',
      '1. npm test',
      'node cli.js --- _Generated by [Claude Code](https://claude.ai/code)_',
    ]);
  });
});

describe('parse() — unstructured body (no sections)', () => {
  it('returns minimal body from preamble text', () => {
    const md =
      'Create the shared canonical Story-body parser.\n\n---\nparent: #3225\nEpic: #3211';
    const { body, info, warnings } = parse(md);
    assert.ok(body.goal.length > 0);
    assert.equal(info.isUnstructuredBody, true);
    assert.ok(warnings.some((w) => w.startsWith('unstructured-body')));
  });

  it('extracts depends_on from footer even for unstructured body', () => {
    const md =
      'Some freeform text.\n\n---\nparent: #3225\nEpic: #3211\nblocked by #100';
    const { body } = parse(md);
    assert.deepEqual(body.depends_on, ['#100']);
  });
});

describe('parse() — structured object input', () => {
  it('normalises a decomposer-emitted structured object', () => {
    const obj = {
      goal: 'Wire X to Y.',
      changes: [
        { path: 'src/foo.js', assumption: null },
        { path: 'src/bar.js', assumption: null },
      ],
      acceptance: ['foo test passes'],
      verify: ['npm test (unit)'],
      depends_on: ['story-abc'],
    };
    const { body, warnings } = parse(obj);
    assert.equal(body.goal, 'Wire X to Y.');
    assert.deepEqual(body.changes, [
      { path: 'src/foo.js', assumption: null },
      { path: 'src/bar.js', assumption: null },
    ]);
    assert.ok(!warnings.some((w) => w.startsWith('legacy-path-entry')));
    assert.deepEqual(body.depends_on, ['story-abc']);
  });

  it('drops a retired estimated_test_files key from a structured object', () => {
    const obj = {
      goal: 'X.',
      changes: [],
      acceptance: [],
      verify: [],
      estimated_test_files: 5,
    };
    const { body, warnings } = parse(obj);
    assert.ok(!('estimated_test_files' in body));
    assert.deepEqual(warnings, []);
  });

  it('normalises references to PathEntry objects', () => {
    const obj = {
      goal: 'X.',
      changes: [],
      acceptance: [],
      verify: [],
      references: [{ path: 'docs/foo.md', assumption: null }],
    };
    const { body } = parse(obj);
    assert.deepEqual(body.references, [
      { path: 'docs/foo.md', assumption: null },
    ]);
  });
});

describe('parse() — error cases', () => {
  it('throws StoryBodyParseError for null input', () => {
    assert.throws(() => parse(null), StoryBodyParseError);
  });

  it('throws StoryBodyParseError for undefined input', () => {
    assert.throws(() => parse(undefined), StoryBodyParseError);
  });

  it('throws StoryBodyParseError for numeric input', () => {
    assert.throws(() => parse(42), StoryBodyParseError);
  });

  it('throws StoryBodyParseError for malformed object PathEntry in changes', () => {
    const obj = {
      goal: 'X.',
      changes: [{ path: 'src/foo.js', assumption: 'invalid-assumption' }],
      acceptance: [],
      verify: [],
    };
    assert.throws(() => parse(obj), StoryBodyParseError);
  });

  it('throws StoryBodyParseError for malformed object PathEntry in markdown changes', () => {
    const md = `## Goal\nX.\n\n## Changes\n- {"path":"src/foo.js","assumption":"not-valid"}\n\n## Acceptance\n- [ ] pass\n\n## Verify\n- npm test (unit)`;
    assert.throws(() => parse(md), StoryBodyParseError);
  });
});

describe('serialize()', () => {
  it('emits ## Goal, ## Changes, ## Acceptance, ## Verify sections', () => {
    const out = serialize(CANONICAL_BODY);
    assert.ok(out.includes('## Goal\n'));
    assert.ok(out.includes('## Changes\n'));
    assert.ok(out.includes('## Acceptance\n'));
    assert.ok(out.includes('## Verify\n'));
  });

  it('omits ## References section when empty', () => {
    const out = serialize(CANONICAL_BODY);
    assert.ok(!out.includes('## References'));
  });

  it('includes ## References when non-empty', () => {
    const body = {
      ...CANONICAL_BODY,
      references: [{ path: 'docs/arch.md', assumption: null }],
    };
    const out = serialize(body);
    assert.ok(out.includes('## References'));
    assert.ok(out.includes('docs/arch.md'));
  });

  it('emits acceptance items with `- [ ] AC-<n>:` prefix', () => {
    const out = serialize(CANONICAL_BODY);
    assert.ok(out.includes('- [ ] AC-1: parse() returns'));
    assert.ok(out.includes('- [ ] AC-2: serialize(parse(md)) round-trips'));
  });

  it('includes footer when opts.includeFooter = true', () => {
    const out = serialize(CANONICAL_BODY, {
      includeFooter: true,
      footer: { parent: 3225 },
    });
    assert.ok(out.includes('---'));
    assert.ok(out.includes('parent: #3225'));
  });

  // serializeFooter has no `Epic: #N` branch. `pr-base-guard.js`
  // hard-refuses a Story body carrying that footer, so emitting one here would
  // let the framework generate work it would then reject at delivery. A caller
  // still passing the retired `footer.epic` field must get no Epic line rather
  // than a silently-undeliverable body.
  it('never emits an Epic: #N footer line, even when footer.epic is passed', () => {
    const out = serialize(CANONICAL_BODY, {
      includeFooter: true,
      footer: { parent: 3225, epic: 3211 },
    });
    assert.ok(out.includes('parent: #3225'));
    assert.doesNotMatch(out, /Epic: #/i);
  });

  it('includes `blocked by` lines in footer for non-empty depends_on', () => {
    const body = { ...CANONICAL_BODY, depends_on: ['#100', '#200'] };
    const out = serialize(body, {
      includeFooter: true,
      footer: { parent: 3211 },
    });
    assert.ok(out.includes('blocked by #100'));
    assert.ok(out.includes('blocked by #200'));
  });

  it('never emits a retired estimated_test_files meta key', () => {
    const body = { ...CANONICAL_BODY, estimated_test_files: 7 };
    const out = serialize(body);
    assert.ok(!out.includes('estimated_test_files'));
  });

  it('throws StoryBodyParseError for null body', () => {
    assert.throws(() => serialize(null), StoryBodyParseError);
  });
});

describe('extractChangePaths()', () => {
  it('returns path strings from PathEntry objects', () => {
    const changes = [
      { path: 'src/foo.js', assumption: null },
      { path: 'src/bar.js', assumption: null },
    ];
    const paths = extractChangePaths(changes);
    assert.deepEqual(paths, [
      { path: 'src/foo.js', isGlob: false },
      { path: 'src/bar.js', isGlob: false },
    ]);
  });

  it('flags glob-bearing paths as isGlob: true', () => {
    const changes = [
      { path: 'tests/**/*.test.js', assumption: null },
      { path: 'src/foo.js', assumption: null },
    ];
    const paths = extractChangePaths(changes);
    assert.equal(paths[0].isGlob, true);
    assert.equal(paths[1].isGlob, false);
  });

  it('handles legacy string-form entries', () => {
    const changes = ['src/foo.js: edit'];
    const paths = extractChangePaths(changes);
    assert.equal(paths[0].path, 'src/foo.js: edit');
    assert.equal(paths[0].isGlob, false);
  });

  it('returns empty array for non-array input', () => {
    assert.deepEqual(extractChangePaths(null), []);
    assert.deepEqual(extractChangePaths(undefined), []);
  });
});

describe('round-trip: serialize → parse', () => {
  it('round-trips a full canonical body through serialize/parse', () => {
    const body = {
      goal: 'Implement the canonical parser.',
      changes: [
        {
          path: '.agents/scripts/lib/story-body/story-body.js',
          assumption: null,
        },
      ],
      acceptance: ['All tests pass'],
      verify: ['npm test (unit)'],
      references: [{ path: 'docs/arch.md', assumption: null }],
      depends_on: [],
    };
    const md = serialize(body);
    const { body: reparsed } = parse(md);

    assert.equal(reparsed.goal, body.goal);
    assert.deepEqual(reparsed.changes, body.changes);
    assert.deepEqual(reparsed.acceptance, body.acceptance);
    assert.deepEqual(reparsed.verify, body.verify);
    assert.deepEqual(reparsed.references, body.references);
    assert.deepEqual(reparsed.depends_on, body.depends_on);
  });
});

describe('non_goals (advisory negative-scope section)', () => {
  it('round-trips a body WITH non_goals populated through serialize/parse', () => {
    const body = {
      goal: 'Add an optional negative-scope section.',
      changes: [
        {
          path: '.agents/scripts/lib/story-body/story-body.js',
          assumption: null,
        },
      ],
      acceptance: ['non_goals round-trips'],
      verify: ['node --test (unit)'],
      references: [],
      non_goals: [
        'Making non_goals validator-gating',
        'Migrating existing standalone bodies',
      ],
      depends_on: [],
    };
    const md = serialize(body);
    assert.match(md, /^## Non-Goals$/m);
    const { body: reparsed, info } = parse(md);
    assert.deepEqual(reparsed.non_goals, body.non_goals);
    assert.equal(info.hasNonGoalsSection, true);
  });

  it('round-trips a body WITHOUT non_goals (empty) byte-identically', () => {
    const body = {
      goal: 'No negative-scope bounds here.',
      changes: [{ path: 'lib/x.js', assumption: null }],
      acceptance: ['it works'],
      verify: ['node --test (unit)'],
      references: [],
      non_goals: [],
      depends_on: [],
    };
    const md = serialize(body);
    // An empty non_goals emits no section — the body must be byte-identical
    // to the same body serialized without the field at all.
    const { non_goals, ...withoutNonGoals } = body;
    assert.equal(serialize(withoutNonGoals), md);
    assert.equal(/## Non-Goals/.test(md), false);

    const { body: reparsed, info } = parse(md);
    assert.deepEqual(reparsed.non_goals, []);
    assert.equal(info.hasNonGoalsSection, false);
  });

  it('parses the canonical ## Non-Goals heading into non_goals[]', () => {
    const md = `## Goal
g

## Non-Goals
- do not touch the validator
- do not migrate existing bodies`;
    const { body, info } = parse(md);
    assert.deepEqual(body.non_goals, [
      'do not touch the validator',
      'do not migrate existing bodies',
    ]);
    assert.equal(info.hasNonGoalsSection, true);
  });

  it('does NOT treat a non_goals-only body as legacy (predicate unchanged)', () => {
    // isUnstructuredBody keys off goal/changes/acceptance/verify only — a body
    // carrying ONLY a ## Non-Goals section and none of those is still a legacy
    // string body, proving non_goals was not added to the predicate.
    const md = `## Non-Goals
- nothing structured here`;
    const { info } = parse(md);
    assert.equal(info.isUnstructuredBody, true);
  });
});

describe('parse(): per-section sub-parser behavior', () => {
  it('joins multi-line goal content into a single one-line string', () => {
    const md = `## Goal
First clause
second clause

## Acceptance
- [ ] something`;
    const { body } = parse(md);
    assert.equal(body.goal, 'First clause second clause');
  });

  it('drops blank acceptance/verify bullets and strips checkbox markers', () => {
    const md = `## Goal
g

## Acceptance
- [ ] first criterion
- [x] second criterion

## Verify
- npm test (unit)
-   `;
    const { body } = parse(md);
    assert.deepEqual(body.acceptance, ['first criterion', 'second criterion']);
    assert.deepEqual(body.verify, ['npm test (unit)']);
  });

  it('stops a structured section at an unrecognized heading (extended content does not bleed in)', () => {
    // producers (audit-to-stories) append non-canonical
    // `## Agent Prompts` / `## Context` blocks after the canonical sections.
    // Those headings — single- or multi-word — must terminate the prior
    // section so their lines are not absorbed into verify[] / acceptance[].
    const md = `## Goal
g

## Acceptance
- [ ] observable outcome

## Verify
- npm run lint (validate)
- npm test (unit)

## Agent Prompts

**Some finding**

\`\`\`
do the thing
\`\`\`

## Context

linked report`;
    const { body } = parse(md);
    assert.deepEqual(body.verify, [
      'npm run lint (validate)',
      'npm test (unit)',
    ]);
    assert.deepEqual(body.acceptance, ['observable outcome']);
  });

  it('rejects prose change entries in markdown', () => {
    const md = `## Goal
g

## Changes
- ${JSON.stringify({ path: 'src/a.js', assumption: 'creates' })}
- src/b.js: legacy bullet

## Acceptance
- [ ] x`;
    assert.throws(
      () => parse(md),
      (err) => {
        assert.ok(err instanceof StoryBodyParseError);
        assert.match(err.message, /is prose, not a path/);
        return true;
      },
    );
  });

  it('parses object-form reference entries', () => {
    const md = `## Goal
g

## Acceptance
- [ ] x

## References
- ${JSON.stringify({ path: 'docs/arch.md', assumption: 'exists' })}`;
    const { body, info } = parse(md);
    assert.equal(info.hasReferencesSection, true);
    assert.deepEqual(body.references, [
      { path: 'docs/arch.md', assumption: null },
    ]);
  });

  it('returns the unstructured-body shape when no structured sections exist', () => {
    const md = `Just a plain prose body with no headings.

---
blocked by #42`;
    const { body, info, warnings } = parse(md);
    assert.equal(info.isUnstructuredBody, true);
    assert.equal(body.goal, 'Just a plain prose body with no headings.');
    assert.deepEqual(body.changes, []);
    assert.deepEqual(body.acceptance, []);
    assert.deepEqual(body.verify, []);
    assert.deepEqual(body.references, []);
    assert.deepEqual(body.depends_on, ['#42']);
    assert.ok(warnings.some((w) => w.startsWith('unstructured-body:')));
  });
});

describe('parse()/serialize() — v2 `## Slicing` section', () => {
  const SLICING_MARKDOWN = `## Goal
Deliver the widget end to end.

## Slicing
- slice 1: schema + migration
- slice 2: API handler on the schema
- slice 3: UI wired to the API

## Changes
- ${JSON.stringify({ path: 'src/widget.ts', assumption: 'creates' })}

## Acceptance
- [ ] widget renders

## Verify
- npm test (unit)`;

  it('parse() captures the slice plan verbatim and flags the section', () => {
    const { body, info } = parse(SLICING_MARKDOWN);
    assert.equal(
      body.slicing,
      '- slice 1: schema + migration\n- slice 2: API handler on the schema\n- slice 3: UI wired to the API',
    );
    assert.equal(info.hasSlicingSection, true);
  });

  it('parse() yields empty slicing and false flag when the section is absent', () => {
    const { body, info } = parse(CANONICAL_MARKDOWN);
    assert.equal(body.slicing, '');
    assert.equal(info.hasSlicingSection, false);
  });

  it('serialize() emits `## Slicing` right after `## Goal` when present', () => {
    const md = serialize({
      goal: 'g',
      slicing: '- slice 1: do the thing',
      changes: [{ path: 'src/a.ts', assumption: null }],
      acceptance: ['done'],
      verify: ['npm test (unit)'],
    });
    assert.match(
      md,
      /## Goal\ng\n\n## Slicing\n- slice 1: do the thing\n\n## Changes/,
    );
  });

  it('serialize() omits the section for a pre-v2 body (byte-identical)', () => {
    const withoutField = serialize(CANONICAL_BODY);
    const withEmptyField = serialize({ ...CANONICAL_BODY, slicing: '' });
    assert.equal(withEmptyField, withoutField);
    assert.doesNotMatch(withoutField, /## Slicing/);
  });

  it('round-trips: parse(serialize(body)) preserves the slice plan', () => {
    const { body } = parse(SLICING_MARKDOWN);
    const reparsed = parse(serialize(body)).body;
    assert.equal(reparsed.slicing, body.slicing);
    assert.equal(serialize(reparsed), serialize(body));
  });

  it('structured-object parse preserves an inline slicing string', () => {
    const { body } = parse({
      goal: 'g',
      slicing: '- slice 1: x',
      changes: [{ path: 'src/a.ts', assumption: null }],
      acceptance: ['a'],
      verify: ['npm test (unit)'],
    });
    assert.equal(body.slicing, '- slice 1: x');
  });
});

describe('parse()/serialize() — `## Spec` section', () => {
  const SPEC_MARKDOWN = `## Goal
Deliver the widget end to end.

## Slicing
- slice 1: schema + migration

## Spec
Use the existing widget repository seam.
- Persist widget state through the existing store.
- Reuse the current route registration flow.

## Changes
- ${JSON.stringify({ path: 'src/widget.ts', assumption: 'creates' })}

## Acceptance
- [ ] widget renders

## Verify
- npm test (unit)`;

  it('parse() captures the folded Tech Spec verbatim and flags the section', () => {
    const { body, info } = parse(SPEC_MARKDOWN);
    assert.equal(
      body.spec,
      'Use the existing widget repository seam.\n- Persist widget state through the existing store.\n- Reuse the current route registration flow.',
    );
    assert.equal(info.hasSpecSection, true);
  });

  it('parse() yields empty spec and false flag when the section is absent', () => {
    const { body, info } = parse(CANONICAL_MARKDOWN);
    assert.equal(body.spec, '');
    assert.equal(info.hasSpecSection, false);
  });

  it('serialize() emits `## Spec` after `## Slicing` and before `## Changes` when present', () => {
    const md = serialize({
      goal: 'g',
      slicing: '- slice 1: do the thing',
      spec: 'Implementation notes\n- Keep the existing seam',
      changes: [{ path: 'src/a.ts', assumption: null }],
      acceptance: ['done'],
      verify: ['npm test (unit)'],
    });
    assert.match(
      md,
      /## Goal\ng\n\n## Slicing\n- slice 1: do the thing\n\n## Spec\nImplementation notes\n- Keep the existing seam\n\n## Changes/,
    );
  });

  it('serialize() omits absent or empty spec so pre-v2 bodies round-trip byte-identically', () => {
    const withoutField = serialize(CANONICAL_BODY);
    const withEmptyField = serialize({ ...CANONICAL_BODY, spec: '' });
    assert.equal(withEmptyField, withoutField);
    assert.doesNotMatch(withoutField, /## Spec/);
    assert.equal(serialize(parse(CANONICAL_MARKDOWN).body), CANONICAL_MARKDOWN);
  });

  it('round-trips: parse(serialize(body)) preserves the folded Tech Spec', () => {
    const { body } = parse(SPEC_MARKDOWN);
    const reparsed = parse(serialize(body)).body;
    assert.equal(reparsed.spec, body.spec);
    assert.equal(serialize(reparsed), serialize(body));
  });

  it('preserves nested headings and interior blank lines inside the folded spec', () => {
    const markdown = `## Goal
Ship the widget.

## Spec
Overview paragraph.

## Architecture
Use the existing repository.

### Risks
- Migration ordering.

## Acceptance
- [ ] widget ships

## Verify
- npm test (unit)`;
    const { body } = parse(markdown);
    assert.equal(
      body.spec,
      [
        'Overview paragraph.',
        '',
        '## Architecture',
        'Use the existing repository.',
        '',
        '### Risks',
        '- Migration ordering.',
      ].join('\n'),
    );
    assert.deepEqual(body.acceptance, ['widget ships']);
  });

  it('structured-object parse preserves an inline spec string', () => {
    const { body, info } = parse({
      goal: 'g',
      spec: 'Use the existing story-body serializer.',
      changes: [{ path: 'src/a.ts', assumption: null }],
      acceptance: ['a'],
      verify: ['npm test (unit)'],
    });
    assert.equal(body.spec, 'Use the existing story-body serializer.');
    assert.equal(info.hasSpecSection, true);
  });
});

describe('Story #4600 — numbered AC-<n> acceptance handles', () => {
  it('serialize() renders stable 1-based AC-<n> prefixes and parse() strips them (round-trip)', () => {
    const acceptance = [
      'first observable outcome',
      'second observable outcome',
      'third observable outcome',
    ];
    const body = { ...CANONICAL_BODY, acceptance };
    const md = serialize(body);
    assert.ok(md.includes('- [ ] AC-1: first observable outcome'));
    assert.ok(md.includes('- [ ] AC-2: second observable outcome'));
    assert.ok(md.includes('- [ ] AC-3: third observable outcome'));
    const { body: reparsed } = parse(md);
    assert.deepEqual(reparsed.acceptance, acceptance);
  });

  it('parse() leaves an unnumbered legacy acceptance checkbox unchanged', () => {
    const { body } = parse(LEGACY_JSON_BULLET_MARKDOWN);
    assert.deepEqual(body.acceptance, [
      'parse() returns a StoryBody with all sections populated',
      'serialize(parse(md)) round-trips cleanly',
    ]);
  });

  it('does not strip AC-like prose that is not a leading handle', () => {
    const body = {
      ...CANONICAL_BODY,
      acceptance: ['the AC-3: marker mid-sentence survives'],
    };
    const { body: reparsed } = parse(serialize(body));
    assert.deepEqual(reparsed.acceptance, body.acceptance);
  });
});

describe('Story #4600 — humanized Changes / References bullets', () => {
  it('serialize() emits prose bullets with no raw JSON and parse() recovers identical entries', () => {
    const body = {
      ...CANONICAL_BODY,
      references: [{ path: 'docs/architecture.md', assumption: null }],
    };
    const md = serialize(body);
    assert.ok(!md.includes('{"path":'));
    assert.ok(
      md.includes('- `.agents/scripts/lib/story-body/story-body.js`\n'),
    );
    assert.ok(md.endsWith('- `docs/architecture.md`'));
    const { body: reparsed } = parse(md);
    assert.deepEqual(reparsed.changes, body.changes);
    assert.deepEqual(reparsed.references, body.references);
  });

  it('parse() still accepts the legacy JSON-object bullet shape (never rewritten)', () => {
    const { body: legacy } = parse(LEGACY_JSON_BULLET_MARKDOWN);
    const { body: rehumanized } = parse(serialize(legacy));
    assert.deepEqual(rehumanized.changes, legacy.changes);
    assert.deepEqual(rehumanized.references, legacy.references);
    assert.deepEqual(legacy.changes, [
      {
        path: '.agents/scripts/lib/story-body/story-body.js',
        assumption: null,
      },
      {
        path: 'tests/lib/story-body/story-body.test.js',
        assumption: null,
      },
    ]);
    assert.deepEqual(legacy.references, [
      { path: 'docs/architecture.md', assumption: null },
    ]);
  });

  it('fails closed on a humanized bullet with an invalid assumption', () => {
    const md = `## Goal
g

## Changes
- \`src/foo.js\` — not-an-assumption

## Acceptance
- [ ] x`;
    assert.throws(
      () => parse(md),
      (err) => {
        assert.ok(err instanceof StoryBodyParseError);
        assert.match(err.message, /humanized bullet but not a valid PathEntry/);
        return true;
      },
    );
  });
});

describe('Story #5312 — the retired meta block and wide line are skipped, never re-emitted', () => {
  it('parses a body authored with a meta block and a Wide line, dropping both on re-serialize', () => {
    const legacy = [
      '## Goal',
      'Create the shared canonical Story-body parser/serializer.',
      '',
      '> **Wide:** mechanical sweep across every consumer site',
      '',
      '## Changes',
      '- `.agents/scripts/lib/story-body/story-body.js` — creates',
      '',
      '## Acceptance',
      '- [ ] AC-1: parse() returns a StoryBody',
      '',
      '## Verify',
      '- npm test',
      '',
      '<!-- meta: {"wide":{"reason":"mechanical sweep"},"reason_to_exist":"one reason"} -->',
    ].join('\n');
    const { body } = parse(legacy);
    assert.equal(
      body.goal,
      'Create the shared canonical Story-body parser/serializer.',
    );
    assert.equal('wide' in body, false);
    assert.equal('reason_to_exist' in body, false);
    assert.deepEqual(body.verify, ['npm test']);
    const md = serialize(body);
    assert.doesNotMatch(md, /<!-- meta/);
    assert.doesNotMatch(md, /\*\*Wide:\*\*/);
  });
});

describe('parse()/serialize() — `## Context` section (Story #5516)', () => {
  const CONTEXT_MARKDOWN = `## Goal
Hand the deliverer the planner's verified facts.

## Spec
Register the section after Spec.

## Context
- Entry point: \`.agents/scripts/lib/story-body/story-body.js\` — \`HEADING_TO_FIELD\`.
- Mirror: the \`slicing\` text block.

### Traps
- A body without it must round-trip byte-identically.

## Changes
- \`.agents/scripts/lib/story-body/story-body.js\`

## Acceptance
- [ ] AC-1: context round-trips

## Verify
- node --test tests/lib/story-body/story-body.test.js`;

  it('AC-1: parses the section as a text block, keeping its sub-headings', () => {
    const { body, info } = parse(CONTEXT_MARKDOWN);
    assert.equal(info.hasContextSection, true);
    assert.match(body.context, /^- Entry point: /);
    assert.match(body.context, /### Traps\n- A body without it/);
    assert.equal(body.spec, 'Register the section after Spec.');
  });

  it('AC-1: serializes Context between Spec and Changes and round-trips', () => {
    const { body } = parse(CONTEXT_MARKDOWN);
    const md = serialize(body);
    assert.equal(md, CONTEXT_MARKDOWN);
    assert.ok(md.indexOf('## Spec') < md.indexOf('## Context'));
    assert.ok(md.indexOf('## Context') < md.indexOf('## Changes'));
  });

  it('a body carrying both Slicing and Context round-trips unchanged', () => {
    const markdown = CONTEXT_MARKDOWN.replace(
      '\n\n## Spec\n',
      '\n\n## Slicing\n1. Parse — verify: npm test\n2. Serialize\n\n## Spec\n',
    );
    const { body } = parse(markdown);
    assert.match(body.slicing, /^1\. Parse/);
    assert.match(body.context, /^- Entry point: /);
    assert.equal(serialize(body), markdown);
  });

  it('AC-1: a body without Context parses to an empty field and serializes byte-identically', () => {
    const { body, info } = parse(CANONICAL_MARKDOWN);
    assert.equal(body.context, '');
    assert.equal(info.hasContextSection, false);
    assert.equal(serialize(body), CANONICAL_MARKDOWN);
    assert.equal(
      serialize({ ...CANONICAL_BODY, context: '' }),
      serialize(CANONICAL_BODY),
    );
  });

  it('a `### Context` sub-heading inside a Spec stays Spec prose', () => {
    const markdown = `## Goal
g

## Spec
Intro.

### Context
Spec-internal background.

## Acceptance
- [ ] a

## Verify
- npm test`;
    const { body, info } = parse(markdown);
    assert.equal(info.hasContextSection, false);
    assert.match(body.spec, /### Context\nSpec-internal background\./);
    assert.equal(serialize(body), markdown.replace('- [ ] a', '- [ ] AC-1: a'));
  });

  it('AC-2: the structured-object shape carries a context field into the rendered body', () => {
    const { body, info } = parse({
      goal: 'g',
      spec: 's',
      context: '- Entry point: `src/a.ts` — `run`',
      changes: ['src/a.ts'],
      acceptance: ['a'],
      verify: ['npm test'],
    });
    assert.equal(info.hasContextSection, true);
    assert.equal(body.context, '- Entry point: `src/a.ts` — `run`');
    assert.match(
      serialize(body),
      /## Spec\ns\n\n## Context\n- Entry point: `src\/a\.ts` — `run`\n\n## Changes/,
    );
  });
});

describe('path labels: only a removal is written', () => {
  const bodyWith = (changes, references) =>
    [
      '## Goal',
      'g',
      '',
      '## Changes',
      ...changes,
      '',
      '## Acceptance',
      '- [ ] AC-1: a',
      '',
      '## References',
      ...references,
    ].join('\n');

  for (const label of ['creates', 'refactors-existing', 'exists']) {
    it(`accepts and drops an old \`${label}\` label in every shape`, () => {
      const plain = [{ path: 'src/a.js', assumption: null }];
      for (const entry of [
        `\`src/a.js\` — ${label}`,
        JSON.stringify({ path: 'src/a.js', assumption: label }),
      ]) {
        const { body } = parse(bodyWith([`- ${entry}`], [`- ${entry}`]));
        assert.deepEqual(body.changes, plain);
        assert.deepEqual(body.references, plain);
        assert.deepEqual(parse({ changes: [entry] }).body.changes, plain);
      }
      const entry = { path: 'src/a.js', assumption: label };
      const { body } = parse({ changes: [entry], references: [entry] });
      assert.deepEqual([body.changes, body.references], [plain, plain]);
      // A caller that still hands the label straight to serialize() writes none.
      assert.equal(
        serialize({ changes: [entry], references: [entry] }),
        '## Changes\n- `src/a.js`\n\n## References\n- `src/a.js`',
      );
    });
  }

  it('keeps `deletes`, and writes it beside the path', () => {
    const md = bodyWith(
      ['- `src/a.js`', '- `src/old.js` — deletes'],
      ['- `docs/b.md`'],
    );
    const { body } = parse(md);
    assert.deepEqual(body.changes, [
      { path: 'src/a.js', assumption: null },
      { path: 'src/old.js', assumption: 'deletes' },
    ]);
    assert.equal(serialize(body), md);
  });

  it('refuses an unknown word, naming both valid forms', () => {
    for (const changes of [
      ['`src/old.js` — delete'],
      [{ path: 'src/old.js', assumption: 'delete' }],
    ]) {
      assert.throws(() => parse({ changes }), StoryBodyParseError);
    }
    assert.throws(
      () => parse({ changes: ['`src/old.js` — delete'] }),
      /Suggested fix: `src\/old\.js`, or `src\/old\.js` — deletes for a removal/,
    );
  });
});
