import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * contract tests for the decision log and the pattern archive.
 *
 * `docs/decisions.md` is an index; every ADR is its own file under
 * `docs/decisions/`. These pin the invariants the ADR pruning depends on:
 *
 *   1. Every ADR file carries a `**Status:**` line and an H1 identifier equal
 *      to its file name, so a cross-reference by identifier resolves to
 *      exactly one file.
 *   2. An `Accepted` ADR names a `**Surface:**` path that exists on disk. An
 *      ADR is a claim about the current system; a decision cannot be in force
 *      while the file it decided is gone. Body paths are deliberately NOT
 *      checked — an ADR legitimately records what was true when written.
 *   3. Every link between the entry file and the ADR files resolves, and the
 *      index lists every ADR file exactly once, Accepted ones above Closed.
 *   4. The entry file carries no ADR body and stays a small mandatory read.
 *   5. Every section archived out of `docs/patterns.md` leaves a pointer line
 *      behind in the live doc, so relocated history is never orphaned.
 */

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
);
const DECISIONS = path.join(REPO_ROOT, 'docs', 'decisions.md');
const DECISIONS_DIR = path.join(REPO_ROOT, 'docs', 'decisions');
const PATTERNS = path.join(REPO_ROOT, 'docs', 'patterns.md');
const ARCHIVE = path.join(REPO_ROOT, 'docs', 'archive', 'patterns-2026-07.md');
const ENTRY_FILE_CEILING_BYTES = 100_000;

/** GitHub-flavoured heading slug. */
export function slugify(heading) {
  return heading
    .toLowerCase()
    .replace(/[^\w\- ]+/g, '')
    .trim()
    .replace(/ /g, '-');
}

/** The `20260507-1114a` / `004` style identifier carried by an ADR heading. */
export function adrIdentifier(title) {
  const match = title.match(/^ADR[- ]+([\w-]+)\s*:/);
  return match ? match[1] : null;
}

/** One ADR file: its H1 title, identifier and block lines. */
export function parseAdrFile(file, source) {
  const lines = source.split('\n');
  const h1 = lines.find((l) => l.startsWith('# '));
  const title = h1 ? h1.slice(2).trim() : '';
  const statusLine = lines.find((l) => l.includes('**Status:**')) ?? '';
  const status = statusLine.split('**Status:**')[1]?.trim() ?? '';
  const surfaceLine = lines.find((l) => l.includes('**Surface:**')) ?? '';
  return {
    file,
    title,
    id: adrIdentifier(title),
    status,
    surface: surfaceLine.match(/`([^`]+)`/)?.[1] ?? null,
    isAccepted: /^Accepted/i.test(status),
    hasStatus: statusLine !== '',
  };
}

function readAdrs() {
  return fs
    .readdirSync(DECISIONS_DIR)
    .filter((f) => f.endsWith('.md'))
    .sort()
    .map((f) =>
      parseAdrFile(f, fs.readFileSync(path.join(DECISIONS_DIR, f), 'utf8')),
    );
}

/** Relative `.md` link targets in `source`, anchors and URLs excluded. */
function relativeMdLinks(source) {
  return [...source.matchAll(/\]\(([^)\s]+)\)/g)]
    .map((m) => m[1])
    .filter((t) => !/^[a-z][a-z0-9+.-]*:/i.test(t) && !t.startsWith('#'))
    .map((t) => t.split('#')[0])
    .filter((t) => t.endsWith('.md'));
}

test('every ADR file declares a Status line', () => {
  const adrs = readAdrs();
  assert.ok(
    adrs.length > 20,
    `expected a populated decisions directory, saw ${adrs.length} files`,
  );
  assert.deepEqual(
    adrs.filter((a) => !a.hasStatus).map((a) => a.file),
    [],
    'every ADR file must declare **Status:** — the log reads an unmarked entry as in force, so the absent field is the case that must fail loudly',
  );
});

test('every Accepted ADR names a Surface path that exists on disk', () => {
  const adrs = readAdrs();
  assert.deepEqual(
    adrs.filter((a) => a.isAccepted && !a.surface).map((a) => a.file),
    [],
    'an Accepted ADR must declare **Surface:** `<path>` naming the surface it governs',
  );
  const absent = adrs
    .filter((a) => a.isAccepted)
    .filter((a) => !fs.existsSync(path.join(REPO_ROOT, a.surface)));
  assert.deepEqual(
    absent.map((a) => `${a.file} -> ${a.surface}`),
    [],
    'an ADR cannot stay Accepted once its surface is gone — mark it Superseded by <ref> or Reverted (<date>) in place',
  );
});

test('every ADR identifier equals its file name, so identifiers are unique', () => {
  const mismatched = readAdrs()
    .filter((a) => a.id === null || `${a.id}.md` !== a.file)
    .map((a) => `${a.file}: ${a.title}`);
  assert.deepEqual(
    mismatched,
    [],
    'each ADR file carries one `# ADR <identifier>: <title>` H1 whose identifier is its file name',
  );
});

test('every relative link between the entry file and the ADR files resolves', () => {
  const sources = [
    [DECISIONS, fs.readFileSync(DECISIONS, 'utf8')],
    ...fs
      .readdirSync(DECISIONS_DIR)
      .filter((f) => f.endsWith('.md'))
      .map((f) => {
        const abs = path.join(DECISIONS_DIR, f);
        return [abs, fs.readFileSync(abs, 'utf8')];
      }),
  ];
  const broken = sources.flatMap(([abs, source]) =>
    relativeMdLinks(source)
      .filter((t) => !fs.existsSync(path.resolve(path.dirname(abs), t)))
      .map((t) => `${path.relative(REPO_ROOT, abs)} -> ${t}`),
  );
  assert.deepEqual(broken, [], 'decision-log links must resolve to a file');
});

test('the entry file carries no ADR body and stays under its byte ceiling', () => {
  const source = fs.readFileSync(DECISIONS, 'utf8');
  assert.equal(
    /^## ADR/m.test(source),
    false,
    'docs/decisions.md is the index — an ADR body belongs in docs/decisions/<identifier>.md',
  );
  const bytes = Buffer.byteLength(source);
  assert.ok(
    bytes < ENTRY_FILE_CEILING_BYTES,
    `docs/decisions.md is ${bytes} bytes; the mandatory-read index must stay under ${ENTRY_FILE_CEILING_BYTES}`,
  );
});

test('the index lists every ADR file exactly once with its current status', () => {
  const source = fs.readFileSync(DECISIONS, 'utf8');
  const start = source.indexOf('<!-- ADR-INDEX:START -->');
  const end = source.indexOf('<!-- ADR-INDEX:END -->');
  assert.ok(
    start !== -1 && end > start,
    'docs/decisions.md must carry a delimited index block',
  );
  const index = source.slice(start, end);
  const rows = [...index.matchAll(/^\| \[[^\]]*\]\(decisions\/([^)]+)\)/gm)];
  const listed = rows.map((m) => m[1]);

  const adrs = readAdrs();
  const files = new Set(adrs.map((a) => a.file));
  const counts = new Map();
  for (const f of listed) counts.set(f, (counts.get(f) ?? 0) + 1);
  assert.deepEqual(
    adrs.filter((a) => counts.get(a.file) !== 1).map((a) => a.file),
    [],
    'the index must list every ADR file exactly once',
  );
  assert.deepEqual(
    listed.filter((f) => !files.has(f)),
    [],
    'the index must not name an ADR file that is absent',
  );

  const closedHeading = index.indexOf('**Closed (');
  assert.ok(
    closedHeading !== -1,
    'the index must separate in-force entries from closed ones',
  );
  for (const adr of adrs.filter((a) => a.isAccepted)) {
    const at = index.indexOf(`](decisions/${adr.file})`);
    assert.ok(
      at < closedHeading,
      `Accepted ADR listed under Closed: ${adr.file}`,
    );
  }
});

test('every archived pattern section has a pointer line in docs/patterns.md', () => {
  const archive = fs.readFileSync(ARCHIVE, 'utf8');
  const live = fs.readFileSync(PATTERNS, 'utf8');

  const sections = archive
    .split('\n')
    .filter((l) => l.startsWith('## '))
    .map((l) => l.slice(3).trim());
  assert.ok(
    sections.length >= 5,
    `expected the archived sections, saw ${sections.length}`,
  );

  const orphaned = sections.filter(
    (heading) =>
      !live.includes(
        `[${heading}](archive/patterns-2026-07.md#${slugify(heading)})`,
      ),
  );
  assert.deepEqual(
    orphaned,
    [],
    'relocated history must leave a pointer line behind in the live doc',
  );

  const archiveAnchors = new Set(sections.map(slugify));
  const broken = [...live.matchAll(/archive\/patterns-2026-07\.md#([^)]+)\)/g)]
    .map((m) => m[1])
    .filter((a) => !archiveAnchors.has(a));
  assert.deepEqual(
    [...new Set(broken)],
    [],
    'archive pointers must resolve to an archived section',
  );
});

test('no archived pattern section is left duplicated in the live doc', () => {
  const archive = fs.readFileSync(ARCHIVE, 'utf8');
  const live = fs.readFileSync(PATTERNS, 'utf8');
  const liveHeadings = new Set(
    live
      .split('\n')
      .filter((l) => l.startsWith('## '))
      .map((l) => l.slice(3).trim()),
  );
  const duplicated = archive
    .split('\n')
    .filter((l) => l.startsWith('## '))
    .map((l) => l.slice(3).trim())
    .filter((h) => liveHeadings.has(h));
  assert.deepEqual(
    duplicated,
    [],
    'an archived section must be moved, not copied',
  );
});
