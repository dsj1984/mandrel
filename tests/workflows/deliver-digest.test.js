/**
 * The deliver path used to re-read the same helper/schema set every session —
 * nine separate reads on one measured delivery, each one growing the resident
 * context every later turn re-pays. `helpers/deliver-digest.md` is the single
 * bundled read that replaces them.
 *
 * A digest only earns its existence if two things stay true, and neither is
 * self-enforcing:
 *
 *   1. It **covers** what the engine always needs. A digest missing the
 *      terminal statuses or the handoff sends the reader back to the
 *      files it was meant to replace — worse than no digest, because it is
 *      paid for AND bypassed.
 *   2. It stays **bounded**. The failure mode for a bundle is accretion: it
 *      absorbs situational material until it is as expensive as the reads it
 *      replaced. The ceiling makes that regression a red test rather than a
 *      slow drift.
 *
 * And the spine files must actually point at it, or nothing routes through it.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { assertDocMentions, assertDocOmits } from '../helpers/doc-assert.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const WORKFLOWS = path.join(REPO_ROOT, '.agents', 'workflows');
const DIGEST = path.join(WORKFLOWS, 'helpers', 'deliver-digest.md');

/**
 * Ceiling for the bundle. Comfortably above what the always-needed material
 * costs today and far below the ~5× that re-reading the individual files did.
 */
const DIGEST_BUDGET_BYTES = 9 * 1024;

const read = (p) => readFileSync(p, 'utf8');

describe('helpers/deliver-digest.md — the one bundled deliver read (AC-5)', () => {
  it('covers every always-needed surface the engine would otherwise re-read', () => {
    const digest = read(DIGEST);
    /** [what the reader came for, a token that proves it is actually here] */
    const coverage = [
      ['the dispatch decision', 'dispatchMode'],
      ['the single-Story inline rule', 'one-Story run'],
      ['the branch/merge invariants', 'story-<id>'],
      ['how deep the review goes', 'review-depth.js'],
      ['who judges acceptance', 'acceptance[]'],
      ['the one tail command', 'story-handoff.js'],
      ['the one full-suite run', 'npm test'],
      ['the terminal envelope marker', '--- STORY DELIVER TERMINAL ---'],
      ['the state-transition command', 'update-ticket-state.js'],
    ];
    for (const [surface, token] of coverage) {
      assert.ok(
        digest.includes(token),
        `the digest no longer covers ${surface} (missing "${token}") — a reader hitting that gap falls back to the per-file reads the digest exists to replace`,
      );
    }
    for (const status of ['landed', 'pending', 'blocked', 'failed']) {
      assert.ok(
        digest.includes(`\`${status}\``),
        `the digest omits the "${status}" terminal status, so a caller cannot branch on the envelope without opening the schema`,
      );
    }
  });

  it('stays inside its byte budget', () => {
    const bytes = Buffer.byteLength(read(DIGEST), 'utf8');
    assert.ok(
      bytes <= DIGEST_BUDGET_BYTES,
      `deliver-digest.md is ${bytes} bytes, over the ${DIGEST_BUDGET_BYTES}-byte budget — situational material belongs in deliver-story-reference.md / deliver-reference.md, not the always-read bundle`,
    );
  });

  it('is reachable from both deliver spines', () => {
    for (const spine of [
      path.join(WORKFLOWS, 'mandrel-deliver.md'),
      path.join(WORKFLOWS, 'helpers', 'deliver-story.md'),
    ]) {
      assert.ok(
        read(spine).includes('deliver-digest.md'),
        `${path.relative(REPO_ROOT, spine)} does not link the digest — an unreferenced bundle is paid for by nobody and read by nobody`,
      );
    }
  });

  it('the spine cites the digest instead of restating the terminal table', () => {
    const spine = read(path.join(WORKFLOWS, 'helpers', 'deliver-story.md'));
    assert.ok(
      spine.includes('digest § 6'),
      'deliver-story.md must route Step 3 / Step 7 at the digest, not carry its own copy of the status table',
    );
  });
});

describe('helpers/deliver-story.md — the orphaned-envelope fallback (#4816)', () => {
  const read = (p) => readFileSync(p, 'utf8');
  const spine = () => read(path.join(WORKFLOWS, 'helpers', 'deliver-story.md'));

  it('sends an envelope-less child turn to the persisted file first', () => {
    // Persisting the envelope buys nothing unless the router is told to read
    // it: the whole cost this removes is the recovery round trip a caller
    // pays when a worker's turn ended before it could relay.
    assertDocMentions(
      spine(),
      /temp\/orchestration\/story-deliver-terminal-<storyId>\.json/,
      'deliver-story.md must name the persisted envelope path',
    );
    assertDocMentions(
      spine(),
      /[Ll]ost envelope first: read it off disk/,
      'the fallback must come BEFORE the recovery probe, not as a footnote to it',
    );
  });

  it('warns that nothing may be started under a live handoff or close', () => {
    assertDocMentions(
      spine(),
      /run-in-flight/,
      'deliver-story.md must name the shape the probe returns for a live handoff or close',
    );
    assertDocMentions(
      spine(),
      /never start another underneath it/i,
      'the hazard (two runs racing one branch) must be stated where the operator reads it',
    );
  });
});

describe('deliver-digest § 4 — the Story is judged by the handoff, not the worker', () => {
  it('states who judges, the waiver and the app check', () => {
    const digest = read(DIGEST);
    assertDocMentions(
      digest,
      /held review judges every `acceptance\[\]` item in\s+one fresh, read-only call/,
    );
    assertDocMentions(digest, /Verify-waiver: <command> — <reason>/);
    assertDocMentions(digest, /--app-check checked\|not-possible/);
    assertDocMentions(digest, /delivery\.codeReview\.maxRounds/);
  });

  it('AC-1: no delivery surface mentions the retired self-eval step', () => {
    const agents = path.join(REPO_ROOT, '.agents', 'agents');
    const files = [
      ...['deliver-digest', 'deliver-story', 'deliver-light'].map((n) =>
        path.join(WORKFLOWS, 'helpers', `${n}.md`),
      ),
      path.join(WORKFLOWS, 'helpers', 'deliver-reference.md'),
      path.join(WORKFLOWS, 'helpers', 'deliver-story-reference.md'),
      path.join(WORKFLOWS, 'mandrel-deliver.md'),
      path.join(agents, 'story-worker.md'),
      path.join(agents, 'auditor.md'),
      path.join(agents, 'plan-critic.md'),
    ];
    for (const file of files) {
      assertDocOmits(
        read(file),
        /self-eval|acceptance-eval|verdict (?:owner|skeleton)|verdict file\b|verdictOwner|ceremony|acceptance-critic/i,
        `${path.relative(REPO_ROOT, file)} still names the retired step`,
      );
    }
  });
});

describe('deliver-digest § 5 — the one credited run (#5174, #5313, #5324)', () => {
  const digest = () => read(DIGEST);
  const spine = () => read(path.join(WORKFLOWS, 'helpers', 'deliver-story.md'));
  const worker = () =>
    read(path.join(REPO_ROOT, '.agents', 'agents', 'story-worker.md'));

  it('AC-5: names the runner-agnostic deposit, not a bare npm test', () => {
    const doc = digest();
    assertDocMentions(doc, /npm test/, 'the digest must name the runner');
    assertDocMentions(
      doc,
      /--gate test --worktree <workCwd> -- npm test/,
      'the digest must give the deposit that works whatever the test script resolves to',
    );
    assertDocOmits(
      doc,
      /run `npm test` exactly once/,
      "the digest must not carry #5313's bare-run instruction",
    );
    assertDocOmits(
      doc,
      /(before|after) the push/,
      'the digest must carry no push-before-capture ordering rule',
    );
  });

  it('AC-1: the worker points at § 5 rather than carrying a second copy', () => {
    const doc = worker();
    assertDocMentions(
      doc,
      /deliver-digest\.md/,
      'the story-worker context must name the file that carries the rule',
    );
    assertDocMentions(doc, /§ 5/, 'the pointer must name the section');
    assertDocOmits(
      doc,
      /--gate test --worktree <workCwd> -- npm test/,
      'a second copy of the invocation is exactly the drift § 5 exists to prevent',
    );
  });

  it('places the run after the last implementation commit', () => {
    for (const [label, doc] of [
      ['the digest', digest()],
      ['the spine', spine()],
    ]) {
      assertDocMentions(
        doc,
        /last implementation commit/,
        `${label} must anchor the run to the last implementation commit`,
      );
    }
  });

  it('the spine points at the digest rather than restating the run', () => {
    assertDocMentions(
      spine(),
      /digest\s+§§ 4–5/,
      'deliver-story.md Step 2 must route the run at the digest',
    );
    assert.ok(
      !spine().includes('coverage-capture.js'),
      'the spine must not carry a crediting invocation',
    );
  });

  // close's base-sync merges `origin/<baseBranch>` before its
  // gates; when that merge moves the tree, both the worker's test credit and
  // the push's coverage stamp go stale and the next capture re-runs the whole suite.
  // Merging first makes that sync a no-op.
  it('merges the base into the Story branch ahead of every check', () => {
    const doc = digest();
    assertDocMentions(
      doc,
      /merge\s+`origin\/<baseBranch>` into the Story branch\s+\*\*first\*\*, ahead of every check/,
      'the digest must bring the branch level with the base before any check',
    );
    assertDocMentions(
      doc,
      /post-capture checks: `quality-preview-crap` and `check-baselines`/,
      'the digest must name the post-capture checks after the seat',
    );
    assertDocMentions(
      doc,
      /stale CRAP rows go before step 2/,
      'the static prune',
    );
    assertDocMentions(doc, /MANDREL_HANDOFF_STEP/, 'the step env contract');
    assertDocMentions(
      doc,
      /delivery\.handoff\.postSeatChecks/,
      'the post-seat checks',
    );
    assertDocMentions(
      doc,
      /base-sync then no-ops/,
      'the digest must say why: a no-op base-sync keeps the stamp creditable',
    );
  });

  it('states the verify[] reuse rule so the suite is not spawned a third time', () => {
    assertDocMentions(
      digest(),
      /full-suite command is reported credited against the same record, never\s+respawned/,
      'the digest must state that a full-suite verify[] entry is credited, not respawned',
    );
  });
});

describe('deliver-digest § 5 — the credited run follows close registration (#5477)', () => {
  const REFERENCE = path.join(WORKFLOWS, 'helpers', 'deliver-reference.md');
  const section = () => {
    const src = read(DIGEST);
    const start = src.indexOf('## 5.');
    const rest = src.slice(start + 3);
    return rest.slice(0, rest.indexOf('\n## '));
  };

  it('AC-1: states both depositors with their invocations and signals', () => {
    const doc = section();
    assertDocMentions(
      doc,
      /coverage or CRAP gate on \*\*and\*\* a `captureScript`/,
      'the predicate must be the one close registers coverage-capture on',
    );
    assertDocMentions(
      doc,
      /`node <main-repo>\/\.agents\/scripts\/coverage-capture\.js --cwd <workCwd>`/,
      'the capture-active depositor must be named with its exact invocation',
    );
    assertDocMentions(doc, /`Wrote content-digest capture stamp`/);
    assertDocMentions(
      doc,
      /evidence-gate\.js --standalone --scope-id <storyId> --gate test --worktree <workCwd> -- npm test/,
    );
    assertDocMentions(doc, /`✓ test passed`/);
    assertDocMentions(doc, /No second `npm test`/);
  });

  it('AC-1: the rule has no second home in the workflow or agent prose', () => {
    for (const rel of [
      '.agents/workflows/helpers/deliver-story.md',
      '.agents/workflows/helpers/deliver-reference.md',
      '.agents/workflows/helpers/deliver-story-reference.md',
      '.agents/workflows/mandrel-deliver.md',
      '.agents/agents/story-worker.md',
      'docs/architecture.md',
    ]) {
      const doc = read(path.join(REPO_ROOT, rel));
      assertDocOmits(
        doc,
        /coverage-capture\.js --cwd <workCwd>/,
        `${rel} restates the capture invocation that lives in digest § 5`,
      );
      assertDocOmits(
        doc,
        /--gate test --worktree <workCwd> -- npm test/,
        `${rel} restates the test depositor that lives in digest § 5`,
      );
    }
  });

  it('AC-2: the relocated situational prose is reachable from a § 5 pointer', () => {
    assertDocMentions(
      section(),
      /\[`deliver-reference\.md`\]\(deliver-reference\.md\) § Credited run/,
    );
    const ref = read(REFERENCE);
    assertDocMentions(ref, /## Credited run \(situational\) \{#credited-run\}/);
    for (const [what, pattern] of [
      ['the runner shapes', /routes through mandrel's own runner/],
      ['background dispatch', /dispatch it in the \*\*background\*\*/],
      [
        'the runs between handoffs',
        /Run the scoped projects for the roots you changed,\s+not the whole suite/,
      ],
    ]) {
      assertDocMentions(ref, pattern, `the reference must carry ${what}`);
    }
  });
});

// The worker's post-implementation tail is ONE deterministic command. Every
// surface that describes the tail must say so, or a worker reading any one of
// them falls back to hand-running the steps the command now owns.
describe('the worker tail is story-handoff.js', () => {
  const SURFACES = [
    '.agents/agents/story-worker.md',
    '.agents/workflows/helpers/deliver-story.md',
    '.agents/workflows/helpers/deliver-digest.md',
    '.agents/workflows/helpers/deliver-reference.md',
    '.agents/workflows/helpers/deliver-light.md',
  ];

  it('AC-8: every tail surface names the handoff command', () => {
    for (const rel of SURFACES) {
      const doc = read(path.join(REPO_ROOT, rel));
      assertDocMentions(
        doc,
        /story-handoff\.js/,
        `${rel} must name the one tail command`,
      );
    }
  });

  it('AC-8: digest § 5 carries the handoff and its three statuses', () => {
    const src = read(DIGEST);
    const start = src.indexOf('## 5.');
    const rest = src.slice(start + 3);
    const section = rest.slice(0, rest.indexOf('\n## '));
    assertDocMentions(
      section,
      /story-handoff\.js --story <storyId> --cwd <workCwd>/,
    );
    for (const status of ['ready', 'fix-required', 'blocked']) {
      assertDocMentions(section, new RegExp(`\`${status}\``));
    }
    // The one block a re-run cannot clear must say so beside the others.
    assertDocMentions(
      section,
      /`light-scope` is .*?run\s+the envelope's `nextCommand` \(`\/mandrel-plan <id>`\), not the handoff again/s,
    );
  });
});

describe('docs/SDLC.md describes the handoff (#5518, AC-9)', () => {
  it('names story-handoff.js and its three statuses', () => {
    const doc = read(path.join(REPO_ROOT, 'docs', 'SDLC.md'));
    assertDocMentions(doc, /story-handoff\.js --story <id> --cwd\s+<workCwd>/);
    for (const status of ['ready', 'fix-required', 'blocked']) {
      assertDocMentions(doc, new RegExp(`\\*\\*\`${status}\`\\*\\*`));
    }
  });
});

// a source conflict at close's base-sync no longer blocks: close
// hands it back as `failed` at `phase: base-sync` with the close re-run as
// `nextCommand`. Both the digest and the spine must route that envelope to a
// fix in the worktree, with the blocked path only as the fallback.
describe('base-sync conflict routing — resolve, then re-run close (#5520)', () => {
  const spine = () => read(path.join(WORKFLOWS, 'helpers', 'deliver-story.md'));

  it('AC-4: the digest routes a base-sync failure to a fix in workCwd and nextCommand', () => {
    const doc = read(DIGEST);
    assertDocMentions(
      doc,
      /`base-sync` conflict \(files in `failure\.reason`\): resolve in `workCwd`, commit, run `nextCommand`; block only if you cannot/,
      'deliver-digest § 6 must route the base-sync failure envelope',
    );
  });

  it('AC-4: the spine routes the same envelope, blocked only as the fallback', () => {
    assertDocMentions(
      spine(),
      /`phase: base-sync` conflict comes back with labels untouched — resolve it in `workCwd`, commit, run `nextCommand`, and take the blocked path only if you cannot/,
      'deliver-story.md Step 3 must route the base-sync failure envelope',
    );
  });
});

// A reference section that now points at a script's --help is only sound
// while that help prints what the section used to say. Each row pairs a
// pointing doc with tokens from the facts that moved into the script.
describe('reference docs point at script help that carries the moved facts', () => {
  const HELPERS = path.join(WORKFLOWS, 'helpers');
  const help = (script) => {
    const result = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, '.agents', 'scripts', script), '--help'],
      { cwd: REPO_ROOT, encoding: 'utf8', timeout: 60_000 },
    );
    assert.equal(result.status, 0, `${script} --help exited ${result.status}`);
    return result.stdout;
  };
  const ROWS = [
    [
      'deliver-reference.md',
      'story-handoff.js',
      [
        'MANDREL_HANDOFF_STEP',
        'firstChecks',
        'preflightConcurrency',
        'coveredByCi',
        'crapFloorHead',
        'seat rows for new methods',
        'reviewRound',
        'After a CRITICAL',
        'signals.ndjson',
      ],
    ],
    [
      'deliver-reference.md',
      'story-review-compute.js',
      ['patch-id', 'Unreviewed'],
    ],
    [
      'deliver-reference.md',
      'single-story-close.js',
      ['skipped-already-at-head', 'bodyTrailers', 'MANDREL_HANDOFF_STEP=push'],
    ],
    [
      'deliver-reference.md',
      'closeout-audit.js',
      ['board-status', 'sweep lock'],
    ],
    ['deliver-reference.md', 'deliver-run.js', ['stalledDispatch']],
    ['deliver-story-reference.md', 'single-story-init.js', ['boardSync']],
    [
      'worktree-lifecycle.md',
      'boot-sweep.js',
      ['merged-branch-sweep.lock', 'protected[]', '--no-fast-forward'],
    ],
    [
      'deliver-story-reference.md',
      'single-story-close.js',
      ['base-sync-refused', 'handoff-blocked', 'leaseReleased'],
    ],
    [
      'plan-reference.md',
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
    ['worktree-lifecycle.md', 'drain-pending-cleanup.js', ['taskkill']],
  ];

  for (const [doc, script, tokens] of ROWS) {
    it(`${doc} points at ${script} --help, which prints the moved facts`, () => {
      const source = read(path.join(HELPERS, doc));
      assert.ok(
        source.includes(script) && source.includes('--help'),
        `${doc} must point the reader at ${script} --help`,
      );
      const text = help(script);
      for (const token of tokens) {
        assert.ok(
          text.includes(token),
          `${script} --help no longer prints "${token}" — the fact ${doc} points at it for`,
        );
      }
    });
  }
});
