/**
 * What an agent delivering a Story reads must agree with the scripts it runs,
 * and each delivery rule must have one home. Nothing here limits a file's size:
 * prose sizes are a report on purpose, so a fix never has to buy its bytes.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  extractLinks,
  maskCodeRegions,
} from '../../.agents/scripts/check-doc-links.js';
import { collectAnchors } from '../../.agents/scripts/lib/doc-anchors.js';
import {
  TERMINAL_EXIT_CODES,
  TERMINAL_STATUSES,
} from '../../.agents/scripts/lib/orchestration/story-deliver-terminal.js';
import { EXIT_CODES } from '../../.agents/scripts/lib/orchestration/story-handoff/shared.js';
import { resolveWorkflowClosures } from '../../.agents/scripts/lib/workflow-closure.js';
import { assertDocMentions, assertDocOmits } from '../helpers/doc-assert.js';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
);
const HELPERS = '.agents/workflows/helpers';
const ROUTER = '.agents/workflows/mandrel-deliver.md';
const STORY = `${HELPERS}/deliver-story.md`;
const RUN = `${HELPERS}/deliver-run.md`;
const LIGHT = `${HELPERS}/deliver-light.md`;
const REFERENCE = `${HELPERS}/deliver-reference.md`;
const STORY_REFERENCE = `${HELPERS}/deliver-story-reference.md`;
const WORKER = '.agents/agents/story-worker.md';
const PLAN = '.agents/workflows/mandrel-plan.md';
const PLAN_REFERENCE = `${HELPERS}/plan-reference.md`;

const read = (rel) =>
  readFileSync(path.join(REPO_ROOT, rel), 'utf8').replaceAll('\r\n', '\n');

const helpTexts = new Map();
function help(script) {
  if (!helpTexts.has(script)) {
    const result = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, '.agents', 'scripts', script), '--help'],
      { cwd: REPO_ROOT, encoding: 'utf8', timeout: 60_000 },
    );
    assert.equal(result.status, 0, `${script} --help exited ${result.status}`);
    helpTexts.set(script, result.stdout);
  }
  return helpTexts.get(script);
}

/** `{ [code span]: { exit, action } }` of the table under `header`. */
function outcomeTable(source, header) {
  const start = source.indexOf(`| ${header} | Exit | You do |\n`);
  assert.notEqual(start, -1, `no "${header}" table`);
  const lines = source.slice(start).split('\n').slice(2);
  const end = lines.findIndex((line) => !line.startsWith('|'));
  return Object.fromEntries(
    lines.slice(0, end).map((line) => {
      const [name, exit, ...action] = line
        .slice(1, -1)
        .split('|')
        .map((cell) => cell.trim());
      return [
        name.replaceAll('`', ''),
        { exit: Number(exit), action: action.join('|') },
      ];
    }),
  );
}

const exitsOf = (table) =>
  Object.fromEntries(Object.entries(table).map(([k, v]) => [k, v.exit]));

/** Every file under `rel`, as repo-relative POSIX paths. */
const filesUnder = (rel) =>
  readdirSync(path.join(REPO_ROOT, rel), {
    recursive: true,
    withFileTypes: true,
  })
    .filter((entry) => entry.isFile())
    .map((entry) =>
      path
        .relative(REPO_ROOT, path.join(entry.parentPath, entry.name))
        .replaceAll(path.sep, '/'),
    );

describe('a one-Story run', () => {
  it('reads two files, and is sent to the run doc only for several Stories', () => {
    const entry = resolveWorkflowClosures(REPO_ROOT).entryPoints.find(
      ({ path: rel }) => rel === ROUTER,
    );
    const bytes = (rel) => statSync(path.join(REPO_ROOT, rel)).size;
    assert.equal(
      entry.mandatoryBytes,
      bytes(ROUTER) + bytes(STORY),
      `the mandatory reads of ${ROUTER} are itself and ${STORY}`,
    );
    assertDocMentions(
      read(ROUTER),
      /\*\*One Story\*\* .*with no `story-worker` spawn/,
    );
    assertDocMentions(
      read(ROUTER),
      /\*\*Several\*\*: read \[`helpers\/deliver-run\.md`\]/,
    );
    assertDocOmits(read(STORY), /deliver-run/);
  });

  it('gives every terminal status its exit code and a next action', () => {
    const table = outcomeTable(read(STORY), '`status`');
    const schema = JSON.parse(
      read('.agents/schemas/story-deliver-terminal.schema.json'),
    );
    assert.deepEqual(
      Object.keys(table).sort(),
      [...schema.properties.status.enum].sort(),
    );
    assert.deepEqual([...TERMINAL_STATUSES].sort(), Object.keys(table).sort());
    assert.deepEqual(exitsOf(table), { ...TERMINAL_EXIT_CODES });
    for (const [status, { action }] of Object.entries(table)) {
      assert.ok(action.length > 0, `${status} says nothing to do`);
    }
  });

  it('gives every handoff outcome its exit code and a next action', () => {
    const table = outcomeTable(read(STORY), 'Outcome');
    assert.deepEqual(exitsOf(table), { ...EXIT_CODES });
    for (const [outcome, { action }] of Object.entries(table)) {
      assert.ok(action.length > 0, `${outcome} says nothing to do`);
    }
  });
});

describe('a multi-Story run in a cloud session', () => {
  it('is sent from the entry doc to the one section that covers it', () => {
    assertDocMentions(
      read(ROUTER),
      /cloud session, whether the ids came from an Epic or a list, .*helpers\/deliver-run\.md#cloud/,
    );
    const run = read(RUN);
    assert.ok(collectAnchors(run, maskCodeRegions(run)).has('cloud'));
  });

  it('says how to find the tool, what to do without it, and who lands a Story', () => {
    for (const pattern of [
      /search the `mcp__claude-code-remote__\*` server/,
      /one Story at a time, and follow §§ 2–3 without the flag/,
      /add `--cloud-workers` to every beat/,
      /Each session closes and lands its own Story/,
      /Run an entry here only when that session ended without finishing/,
      /wait about ten minutes in one background command, then beat/,
    ]) {
      assertDocMentions(read(RUN), pattern);
    }
    assert.ok(help('deliver-run.js').includes('--cloud-workers'));
  });

  it('names no session-starting tool as fact', () => {
    assertDocOmits(read(RUN), /mcp__claude-code-remote__\w/);
  });
});

describe('the rules an agent once skipped', () => {
  it('are stated in what an inline run reads', () => {
    for (const [rule, pattern] of [
      [
        'prefix every path with the worktree root',
        /Prefix every Edit\/Write\/Read path with the absolute worktree root/,
      ],
      [
        'never end the turn while close runs',
        /never end your turn while it is still running/,
      ],
      [
        'long commands go to the background with a timeout',
        /handoff and every merge confirm in the \*\*background\*\* with an explicit timeout/,
      ],
      [
        'a base conflict is resolved in the worktree, then close re-runs',
        /`failed` at `base-sync`, a conflict\*\* .*Resolve it in the worktree: .*re-run close/,
      ],
      [
        'a lost envelope is read from disk first',
        /Read it from disk before doing anything else\..*story-deliver-terminal-<storyId>\.json/,
      ],
      [
        'nothing starts under a live run',
        /`run-in-flight`.*never start another underneath it/,
      ],
    ]) {
      assertDocMentions(read(STORY), pattern, `${STORY} lost: ${rule}`);
    }
  });

  it('are stated in the worker context where they apply to it', () => {
    for (const [rule, pattern] of [
      [
        'prefix every path with the worktree root',
        /Prefix \*\*every\*\* Read\/Edit\/Write path with that absolute root/,
      ],
      [
        'the long handoff goes to the background with a timeout',
        /in the \*\*background\*\* with an explicit timeout/,
      ],
      [
        'a base conflict is resolved in the worktree',
        /a base conflict: `git merge origin\/<base>` in `workCwd`/,
      ],
      [
        'a lost envelope is read from disk first',
        /story-handoff-<storyId>\.json`: read it before anything else/,
      ],
    ]) {
      assertDocMentions(read(WORKER), pattern, `${WORKER} lost: ${rule}`);
    }
  });
});

describe('each delivery rule has one home', () => {
  const DELIVERY_DOCS = [ROUTER, STORY, RUN, LIGHT, REFERENCE, STORY_REFERENCE];

  /** Every pattern is in `home` and in no other delivery doc. */
  const onlyIn = (home, patterns, docs = DELIVERY_DOCS) => {
    for (const pattern of patterns) {
      assertDocMentions(read(home), pattern);
      for (const rel of docs.filter((doc) => doc !== home)) {
        assertDocOmits(read(rel), pattern, `${rel} repeats a rule of ${home}`);
      }
    }
  };

  it('the beat, the serialized closes and the confirmations: the run doc', () => {
    onlyIn(RUN, [
      /\[--handoff <id>\]\.\.\./,
      /`ready\[\]`\*\* → spawn/,
      /Close one Story at a time/i,
      /`confirm\[\]`/,
      /holds no terminal envelope/,
      /`done: true`/,
    ]);
  });

  it('how the handoff works inside, the credited run included: the reference', () => {
    onlyIn(
      REFERENCE,
      [
        /coverage-capture\.js --cwd <workCwd>/,
        /--gate test --worktree <workCwd> -- npm test/,
        /Wrote content-digest capture stamp/,
        /`seat-static`/,
        /`bank-lower-baselines`/,
      ],
      [...DELIVERY_DOCS, WORKER, 'docs/architecture.md'],
    );
    assert.match(
      read('docs/decisions/20260917-5341.md'),
      /^\*\*Surface:\*\* `\.agents\/workflows\/helpers\/deliver-reference\.md`$/m,
    );
  });

  it('land or block, and what an inline run is, are said once', () => {
    onlyIn(STORY, [/\*\*Land or block/]);
    onlyIn(ROUTER, [/both worker and orchestrator/]);
  });

  it('every delivery surface names the one handoff command', () => {
    for (const rel of [WORKER, STORY, REFERENCE]) {
      assertDocMentions(read(rel), /story-handoff\.js/, rel);
    }
    const sdlc = read('docs/SDLC.md');
    assertDocMentions(sdlc, /story-handoff\.js --story <id> --cwd\s+<workCwd>/);
    for (const status of Object.keys(EXIT_CODES)) {
      assertDocMentions(sdlc, new RegExp(`\\*\\*\`${status}\`\\*\\*`));
    }
  });

  it('no delivery surface mentions the retired self-eval step', () => {
    for (const rel of [...DELIVERY_DOCS, WORKER, '.agents/agents/auditor.md']) {
      assertDocOmits(
        read(rel),
        /self-eval|acceptance-eval|verdict (?:owner|skeleton)|verdict file\b|verdictOwner|ceremony|acceptance-critic/i,
        `${rel} still names the retired step`,
      );
    }
  });
});

describe('story-handoff.js --help', () => {
  it('names every flag, every exit code and what to do for each outcome', () => {
    const text = help('story-handoff.js');
    for (const flag of [
      '--story <id>',
      '--cwd <path>',
      '--app-check <status>',
      '--app-evidence <text>',
      '--report-all',
    ]) {
      assert.ok(text.includes(`\n  ${flag}`), `--help omits ${flag}`);
    }
    for (const [outcome, exit] of Object.entries(EXIT_CODES)) {
      assert.match(text, new RegExp(`^ +${exit} +${outcome} +\\S`, 'm'));
    }
  });
});

describe('planning docs', () => {
  it('every link from the plan workflow to the reference names a section', () => {
    const anchors = collectAnchors(
      read(PLAN_REFERENCE),
      maskCodeRegions(read(PLAN_REFERENCE)),
    );
    const links = extractLinks(maskCodeRegions(read(PLAN)))
      .map(({ target }) => target)
      .filter((target) => target.startsWith('helpers/plan-reference.md'));
    assert.ok(links.length > 0, 'the scan found no link to judge');
    for (const target of links) {
      const [, section] = target.split('#');
      assert.ok(section && anchors.has(section), `${target} names no section`);
    }
  });

  it('the reference and the help say an edited draft is not adopted', () => {
    for (const source of [read(PLAN_REFERENCE), help('plan-persist.js')]) {
      assertDocMentions(
        source,
        /editing a draft Story in any way stops a resumed persist from adopting it/i,
      );
    }
  });

  it('the reference keeps the three things an operator chooses or relies on', () => {
    for (const kept of [
      '--no-rewrite-source',
      '--no-close-superseded',
      '`superseded-by`',
    ]) {
      assert.ok(read(PLAN_REFERENCE).includes(kept), kept);
    }
  });
});

describe('what ships points only at what ships', () => {
  /** Generated from the workflows and never published. */
  const isGenerated = (rel) => rel.startsWith('.agents/skills/workflows/');

  it('nothing refers to the deleted digest, ADR history and changelog aside', () => {
    const retired = `deliver-${'digest'}`;
    const isHistory = (rel) =>
      rel.startsWith('docs/decisions/') || rel === 'docs/CHANGELOG.md';
    const rootDocs = readdirSync(REPO_ROOT).filter((f) => f.endsWith('.md'));
    const files = [
      ...['.agents', 'bin', 'lib', 'docs'].flatMap(filesUnder),
      ...rootDocs,
    ].filter(
      (rel) => /\.(md|js|mjs|cjs|json|ya?ml)$/.test(rel) && !isGenerated(rel),
    );
    assert.ok(files.length > 100, 'the scan found too few files to judge');
    assert.deepEqual(
      files.filter((rel) => !isHistory(rel) && read(rel).includes(retired)),
      [],
    );
    assert.equal(
      existsSync(path.join(REPO_ROOT, HELPERS, `${retired}.md`)),
      false,
    );
  });

  it('no relative link under .agents leads to a file outside the npm package', () => {
    const { files: published } = JSON.parse(read('package.json'));
    const roots = published.filter((entry) => !entry.startsWith('!'));
    const isPublished = (rel) =>
      rel === 'package.json' ||
      roots.some((root) =>
        root.endsWith('/') ? `${rel}/`.startsWith(root) : rel === root,
      );
    const docs = filesUnder('.agents').filter(
      (rel) => rel.endsWith('.md') && !isGenerated(rel),
    );
    const leaks = docs.flatMap((rel) =>
      extractLinks(maskCodeRegions(read(rel)))
        .map(({ target }) => target.split('#')[0])
        .filter((target) => target && !/^[a-z][a-z0-9+.-]*:/i.test(target))
        .map((target) =>
          path.posix.normalize(
            path.posix.join(path.posix.dirname(rel), target),
          ),
        )
        .filter((target) => !isPublished(target))
        .map((target) => `${rel} → ${target}`),
    );
    assert.deepEqual(leaks, []);
  });
});

// A section that points at a script's --help is only sound while that help
// prints what the section used to say.
describe('reference docs point at script help that carries the facts', () => {
  const ROWS = [
    [REFERENCE, 'story-review-compute.js', ['patch-id', 'Unreviewed']],
    [REFERENCE, 'closeout-audit.js', ['board-status', 'sweep lock']],
    [
      STORY_REFERENCE,
      'single-story-close.js',
      [
        'skipped-already-at-head',
        'bodyTrailers',
        'MANDREL_HANDOFF_STEP=push',
        'base-sync-refused',
        'handoff-blocked',
        'leaseReleased',
      ],
    ],
    [STORY_REFERENCE, 'single-story-init.js', ['boardSync']],
    [
      `${HELPERS}/worktree-lifecycle.md`,
      'boot-sweep.js',
      ['merged-branch-sweep.lock', 'protected[]', '--no-fast-forward'],
    ],
    [
      `${HELPERS}/worktree-lifecycle.md`,
      'drain-pending-cleanup.js',
      ['taskkill'],
    ],
    [
      PLAN_REFERENCE,
      'plan-persist.js',
      [
        '|| exit 1',
        'pinned-identifier',
        'sourceTicketOrigin',
        'plan-rewrite',
        'superseded-by',
        'older than 7 days',
      ],
    ],
  ];

  for (const [doc, script, tokens] of ROWS) {
    it(`${path.posix.basename(doc)} points at ${script} --help`, () => {
      const source = read(doc);
      assert.ok(
        source.includes(script) && source.includes('--help'),
        `${doc} must point the reader at ${script} --help`,
      );
      for (const token of tokens) {
        assert.ok(
          help(script).includes(token),
          `${script} --help no longer prints "${token}", the fact ${doc} points at it for`,
        );
      }
    });
  }
});
