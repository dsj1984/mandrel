// Unit tier: the light path — a validated single-session
// delivery route for genuinely small work that keeps every quality gate and the
// landing guarantee. This suite pins the four invariants that keep the light
// path proportional rather than a planning bypass, plus the thin-entry-point
// contract that it reuses the shared engine scripts.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { describe } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildNextCommands,
  buildPredictedChanges,
  createLightReceipt,
  parseCsvPaths,
  runGateMode,
  runLightGate,
} from '../../../.agents/scripts/deliver-light.js';
import { syncClaudeCommands } from '../../../.agents/scripts/lib/claude/commands-projection.js';
import { findSimilarOpenStories } from '../../../.agents/scripts/lib/duplicate-search.js';
import {
  lightScopeRejectedCategory,
  RUNTIME_FRICTION_CATEGORIES,
} from '../../../.agents/scripts/lib/observability/runtime-friction.js';
import { resolveBackstopOutcome } from '../../../.agents/scripts/lib/orchestration/light-backstop.js';
import {
  preserveRefusedWork,
  recordGateRefusal,
} from '../../../.agents/scripts/lib/orchestration/light-escalation.js';
import {
  buildReceiptStoryTicket,
  checkLightDiffBackstop,
  deriveLightSuitability,
  isLightReceipt,
  LIGHT_DIFF_CEILINGS,
  LIGHT_RECEIPT_MARKER,
  LIGHT_REFUSAL_CLASSES,
  LIGHT_REFUSING_SENSITIVE_CLASSES,
  RECEIPT_TITLE_MAX,
  resolveLightGateOutcome,
  resolveReceiptTitle,
} from '../../../.agents/scripts/lib/orchestration/light-suitability.js';
import {
  DEFAULT_DIFF_WIDTH,
  deriveChangeLevel,
} from '../../../.agents/scripts/lib/orchestration/review-depth.js';
import { buildPullRequestFields } from '../../../.agents/scripts/lib/orchestration/single-story-close/phases/normalize-pr-title.js';
import {
  TERMINAL_BEGIN_MARKER,
  TERMINAL_END_MARKER,
  validateTerminalEnvelope,
} from '../../../.agents/scripts/lib/orchestration/story-deliver-terminal.js';
import {
  parse as parseStoryBody,
  serialize as serializeStoryBody,
} from '../../../.agents/scripts/lib/story-body/story-body.js';
import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';
import {
  assertDocMentions,
  assertDocOmits,
  readDoc,
} from '../../helpers/doc-assert.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const DELIVER_LIGHT_SRC = path.join(
  REPO_ROOT,
  '.agents',
  'scripts',
  'deliver-light.js',
);

/** Stand-in sensitive-path manifest, mirroring the review-depth fixtures. */
const RULES = {
  sensitivePaths: {
    security: { filePatterns: ['**/auth/**'] },
    billing: { filePatterns: ['**/billing/**'] },
  },
};

describe('deriveLightSuitability — only risk decides (AC-2, Story #5344)', () => {
  test('a clearly-small footprint is suitable, with no reason asked for', () => {
    const s = deriveLightSuitability({
      predictedChanges: [{ path: 'bin/hello.js', assumption: 'creates' }],
      injectedRules: RULES,
    });
    assert.equal(s.suitable, true);
    assert.equal(s.shape.route, 'lite');
    assert.equal('ledger' in s, false);
    assert.doesNotMatch(s.reasons.join(' '), /verdict/);
    // `suitable` is the whole verdict; nothing restates it.
    assert.equal('route' in s, false);
  });

  test('Story #5344: a multi-deployable footprint proceeds light — span is not a rule any more', () => {
    const s = deriveLightSuitability({
      predictedChanges: [
        { path: 'apps/api/src/a.js', assumption: 'refactors-existing' },
        { path: 'apps/web/src/b.js', assumption: 'refactors-existing' },
      ],
      injectedRules: RULES,
    });
    assert.equal(s.shape.route, 'lite', 'no absolute risk rule fires');
    assert.equal(s.suitable, true);
  });

  test('Story #5344: no decision carries a warnings[] any more', () => {
    const s = deriveLightSuitability({
      predictedChanges: [{ path: 'bin/hello.js', assumption: 'creates' }],
      injectedRules: RULES,
    });
    assert.equal('warnings' in s, false);
    assert.equal('ceilings' in s, false, 'no predicted-shape ceilings survive');
  });

  test('Story #5344: the declared effort axes are not inputs — passing them changes nothing', () => {
    const base = {
      predictedChanges: [
        { path: 'src/reporting.js', assumption: 'refactors-existing' },
      ],
      injectedRules: RULES,
    };
    const plain = deriveLightSuitability(base);
    const declared = deriveLightSuitability({
      ...base,
      predictedKinds: ['a', 'b', 'c', 'd'],
      predictedMagnitude: 'substantial',
      predictedUncertainty: 'needs-design',
    });
    assert.equal(plain.suitable, true);
    assert.deepEqual(declared.shape, plain.shape);
    assert.equal(declared.suitable, true);
  });

  test('AC-1: three instances of one mechanical edit are suitable', () => {
    const mechanical = deriveLightSuitability({
      predictedChanges: ['a', 'b', 'c'].map((p) => ({
        path: `src/${p}.js`,
        assumption: 'refactors-existing',
      })),
      injectedRules: RULES,
    });
    assert.equal(mechanical.suitable, true);
  });

  test('AC-3: marginal small work is no longer rejected on counts alone', () => {
    const s = deriveLightSuitability({
      predictedChanges: ['a', 'b', 'c', 'd', 'e'].map((p) => ({
        path: `src/widgets/${p}.js`,
        assumption: 'refactors-existing',
      })),
      injectedRules: RULES,
    });
    assert.equal(
      s.suitable,
      true,
      'over every retired count ceiling, yet plainly not epic',
    );
  });

  test('AC-5: the benchmark hello-world footprint is suitable', () => {
    const s = deriveLightSuitability({
      predictedChanges: [
        { path: 'src/server.js', assumption: 'creates' },
        { path: 'package.json', assumption: 'refactors-existing' },
        { path: 'tests/server.test.js', assumption: 'creates' },
      ],
      injectedRules: RULES,
    });
    assert.equal(s.suitable, true);
  });

  test('a sensitive-path footprint is not suitable even when small', () => {
    const s = deriveLightSuitability({
      predictedChanges: [
        { path: 'src/auth/session.js', assumption: 'creates' },
      ],
      injectedRules: RULES,
    });
    assert.equal(s.suitable, false);
    assert.equal(s.suitable, false);
    assert.equal(s.unwaivable.present, true);
    assert.deepEqual(s.unwaivable.classes, ['security']);
  });

  test('a billing footprint is not suitable even when small', () => {
    const s = deriveLightSuitability({
      predictedChanges: [
        { path: 'src/billing/invoice.js', assumption: 'refactors-existing' },
      ],
      injectedRules: RULES,
    });
    assert.equal(s.suitable, false);
    assert.deepEqual(s.unwaivable.classes, ['billing']);
  });

  test('a migration paired with its consumers is not suitable', () => {
    const s = deriveLightSuitability({
      predictedChanges: [
        { path: 'db/migrations/003_add_col.sql', assumption: 'creates' },
        { path: 'src/repo/user.js', assumption: 'refactors-existing' },
      ],
      injectedRules: { sensitivePaths: {} },
    });
    assert.equal(s.suitable, false);
    assert.equal(s.shape.code, 'migration-span');
    assert.equal(s.unwaivable.present, true);
  });

  test('is total: a prompt naming no path trips no risk rule', () => {
    assert.equal(deriveLightSuitability().suitable, true);
  });
});

describe('resolveLightGateOutcome — proceed, or escalate (Story #5344)', () => {
  test('a suitable decision proceeds light and carries no warnings channel', () => {
    const o = resolveLightGateOutcome({ suitability: { suitable: true } });
    assert.equal(o.action, 'proceed-light');
    assert.equal('warnings' in o, false);
    assert.match(
      o.reasons.join(' '),
      /diff backstop bounds the actual change set/,
    );
  });

  test('an unsuitable decision escalates whether or not the run is attended', () => {
    const o = resolveLightGateOutcome({
      suitability: { suitable: false, reasons: ['un-waivable rule'] },
    });
    assert.equal(o.action, 'escalate-plan');
    assert.equal('options' in o, false, 'there is no question to ask');
    assert.equal('override' in o, false, 'there is no answer to record');
  });

  test('is total: missing suitability escalates, never throws', () => {
    assert.equal(resolveLightGateOutcome().action, 'escalate-plan');
  });
});

/** A measured magnitude summary, the shape summarizeDiffMagnitude returns. */
const magnitudeOf = (implFiles, implLines) => ({ implFiles, implLines });

describe('checkLightDiffBackstop — blocks over-magnitude actual diffs (AC-4)', () => {
  test('a small non-sensitive diff is not blocked', () => {
    const r = checkLightDiffBackstop({
      changedFiles: ['bin/hello.js', 'tests/hello.test.js'],
      magnitude: magnitudeOf(1, 40),
      injectedRules: RULES,
    });
    assert.equal(r.blocked, false);
    assert.equal(r.level, 'low');
    assert.equal(r.fileCount, 2);
  });

  test('Story #4856: a wide-but-shallow diff lands; a narrow-but-deep one does not', () => {
    // Twelve implementation files at 900 lines is real work a single session
    // absorbs; six files at 3712 lines is not, however few files it touches.
    const wide = checkLightDiffBackstop({
      changedFiles: Array.from({ length: 12 }, (_v, i) => `src/mod${i}.js`),
      magnitude: magnitudeOf(12, 900),
      injectedRules: RULES,
    });
    assert.equal(wide.blocked, false);

    const deep = checkLightDiffBackstop({
      changedFiles: Array.from({ length: 6 }, (_v, i) => `src/mod${i}.js`),
      magnitude: magnitudeOf(6, 3712),
      injectedRules: RULES,
    });
    assert.equal(deep.blocked, true);
    assert.match(deep.reasons.join(' '), /maxImplLines/);
  });

  test('Story #4856: companion churn cannot push a small change over — 40 test files, 8000 lines', () => {
    const r = checkLightDiffBackstop({
      changedFiles: [
        'src/one.js',
        ...Array.from({ length: 40 }, (_v, i) => `tests/gen${i}.test.js`),
      ],
      magnitude: magnitudeOf(1, 600),
      injectedRules: RULES,
    });
    assert.equal(r.blocked, false);
    assert.equal(r.fileCount, 41);
  });

  test('the implementation-file sprawl tripwire blocks genuine sprawl', () => {
    const r = checkLightDiffBackstop({
      changedFiles: Array.from({ length: 42 }, (_v, i) => `src/mod${i}.js`),
      magnitude: magnitudeOf(42, 803),
      injectedRules: RULES,
    });
    assert.equal(r.blocked, true);
    assert.match(r.reasons.join(' '), /maxImplFiles/);
  });

  test('a diff intersecting a sensitive-path class is blocked', () => {
    const r = checkLightDiffBackstop({
      changedFiles: ['src/auth/session.js'],
      magnitude: magnitudeOf(1, 3),
      injectedRules: RULES,
    });
    assert.equal(r.blocked, true);
    assert.deepEqual(r.classes, ['security']);
  });

  test('Story #4856: a COMPANION under a sensitive class still blocks — exemption is from counting, not risk', () => {
    const r = checkLightDiffBackstop({
      changedFiles: ['tests/auth/session.test.js', 'src/auth/session.js'],
      magnitude: magnitudeOf(0, 0),
      injectedRules: RULES,
    });
    assert.equal(r.blocked, true);
    assert.deepEqual(r.classes, ['security']);
  });

  test('AC-4 (Story #4764): relaxing the PREDICTION gate cannot land oversized work', () => {
    // The same five same-kind files the prediction gate now admits: the
    // backstop reads ground truth, so it still refuses to land them when their
    // magnitude is genuinely large. Coarse prediction, measured diff.
    const files = ['a', 'b', 'c', 'd', 'e'].map((p) => `src/widgets/${p}.js`);
    assert.equal(
      deriveLightSuitability({
        predictedChanges: files.map((path) => ({
          path,
          assumption: 'refactors-existing',
        })),
        injectedRules: RULES,
      }).suitable,
      true,
    );
    const backstop = checkLightDiffBackstop({
      changedFiles: files,
      magnitude: magnitudeOf(5, 4000),
      injectedRules: RULES,
    });
    assert.equal(backstop.blocked, true);
    assert.match(backstop.reasons.join(' '), /maxImplLines/);
  });

  test('an empty or unknown change set is blocked (cannot verify light)', () => {
    for (const changedFiles of [[], null, undefined, 'x']) {
      const r = checkLightDiffBackstop({
        changedFiles,
        magnitude: magnitudeOf(1, 1),
      });
      assert.equal(r.blocked, true);
      assert.equal(r.fileCount, Array.isArray(changedFiles) ? 0 : null);
    }
  });

  test('Story #4856: an unmeasurable magnitude blocks — absence of evidence is not evidence of smallness', () => {
    for (const magnitude of [null, undefined, {}, { implFiles: 1 }, 'x']) {
      const r = checkLightDiffBackstop({
        changedFiles: ['src/one.js'],
        magnitude,
        injectedRules: RULES,
      });
      assert.equal(r.blocked, true);
      assert.match(r.reasons.join(' '), /could not be measured/);
    }
  });

  test('honors a caller ceiling but rejects a malformed one', () => {
    assert.equal(
      checkLightDiffBackstop({
        changedFiles: ['a.js', 'b.js', 'c.js'],
        magnitude: magnitudeOf(3, 300),
        ceilings: { maxImplLines: 200 },
        injectedRules: RULES,
      }).blocked,
      true,
    );
    // A malformed ceiling falls back to the framework default (not 0/∞).
    for (const bad of [0, -1, Number.NaN, 'four', null]) {
      const r = checkLightDiffBackstop({
        changedFiles: ['a.js'],
        magnitude: magnitudeOf(1, 10),
        ceilings: { maxImplLines: bad, maxImplChurn: bad, maxImplFiles: bad },
        injectedRules: RULES,
      });
      assert.deepEqual(r.ceilings, {
        maxImplLines: LIGHT_DIFF_CEILINGS.maxImplLines,
        maxImplChurn: LIGHT_DIFF_CEILINGS.maxImplChurn,
        maxImplFiles: LIGHT_DIFF_CEILINGS.maxImplFiles,
      });
    }
  });

  test('Story #6151: a deletion-heavy diff lands — maxImplLines bounds ADDED lines', () => {
    const r = checkLightDiffBackstop({
      changedFiles: ['src/register.tsx', 'tests/register.test.js'],
      magnitude: { implFiles: 1, implLines: 1587, implAdded: 248 },
      injectedRules: RULES,
    });
    assert.equal(r.blocked, false);
    assert.match(r.reasons[0], /248 added implementation line\(s\) ≤ 1000/);
  });

  test('Story #6151: a pure deletion lands', () => {
    const r = checkLightDiffBackstop({
      changedFiles: ['src/old-a.js', 'src/old-b.js'],
      magnitude: { implFiles: 2, implLines: 3200, implAdded: 0 },
      injectedRules: RULES,
    });
    assert.equal(r.blocked, false);
  });

  test('Story #6151: a large addition is still refused on maxImplLines', () => {
    const r = checkLightDiffBackstop({
      changedFiles: ['src/new.js'],
      magnitude: { implFiles: 1, implLines: 1200, implAdded: 1200 },
      injectedRules: RULES,
    });
    assert.equal(r.blocked, true);
    assert.equal(r.refusalClass, LIGHT_REFUSAL_CLASSES.OVER_CEILING);
    assert.match(r.reasons.join(' '), /adds 1200 .*maxImplLines 1000/);
    assert.doesNotMatch(r.reasons.join(' '), /maxImplChurn/);
  });

  test('Story #6151: a mass deletion past maxImplChurn is still refused', () => {
    const r = checkLightDiffBackstop({
      changedFiles: ['src/a.js'],
      magnitude: { implFiles: 1, implLines: 5001, implAdded: 1 },
      injectedRules: RULES,
    });
    assert.equal(r.blocked, true);
    assert.match(r.reasons.join(' '), /maxImplChurn 5000/);
  });

  test('Story #6151: a deletion under a sensitive class still blocks', () => {
    const r = checkLightDiffBackstop({
      changedFiles: ['src/auth/a.js'],
      magnitude: { implFiles: 1, implLines: 40, implAdded: 0 },
      injectedRules: RULES,
    });
    assert.equal(r.blocked, true);
    assert.equal(r.refusalClass, LIGHT_REFUSAL_CLASSES.SENSITIVE_PATH);
  });

  test('Story #6151: a missing or inconsistent implAdded falls back to churn, never less', () => {
    for (const implAdded of [undefined, -1, Number.NaN, 'x', 5000]) {
      const r = checkLightDiffBackstop({
        changedFiles: ['src/a.js'],
        magnitude: { implFiles: 1, implLines: 1500, implAdded },
        injectedRules: RULES,
      });
      assert.equal(r.blocked, true, `implAdded=${implAdded}`);
      assert.equal(r.magnitude.implAdded, 1500);
    }
  });

  test('Story #4856: cardinality is no longer an axis anywhere in the ceilings', () => {
    assert.deepEqual(Object.keys(LIGHT_DIFF_CEILINGS).sort(), [
      'maxImplChurn',
      'maxImplFiles',
      'maxImplLines',
    ]);
    assert.equal(LIGHT_DIFF_CEILINGS.maxFiles, undefined);
    assert.equal(LIGHT_DIFF_CEILINGS.maxImplLines, 1000);
    assert.equal(LIGHT_DIFF_CEILINGS.maxImplChurn, 5000);
    // Aligned with review-depth's own narrow-diff scale (DEFAULT_DIFF_WIDTH
    // .softFiles) so the two stop holding different definitions of "narrow".
    assert.equal(
      LIGHT_DIFF_CEILINGS.maxImplFiles,
      DEFAULT_DIFF_WIDTH.softFiles,
    );
  });
});

describe('buildReceiptStoryTicket — minimal receipt Story (AC-5)', () => {
  test('says only what was asked, and carries the named footprint', () => {
    const ticket = buildReceiptStoryTicket({
      title: 'fix: show the current year in the footer',
      prompt: 'Fix the footer copyright year',
      changedFiles: ['src/footer.js', 'tests/footer.test.js'],
    });
    assert.deepEqual(ticket.body, {
      goal: 'Fix the footer copyright year',
      changes: [{ path: 'src/footer.js' }, { path: 'tests/footer.test.js' }],
      acceptance: ['This is done: Fix the footer copyright year'],
      verify: ['npm test'],
    });
    assert.equal(ticket.title, 'fix: show the current year in the footer');
    assert.ok(typeof ticket.slug === 'string' && ticket.slug.length > 0);
  });

  test('an amendment is prefixed and notes the amended issue', () => {
    const ticket = buildReceiptStoryTicket({
      title: 'fix: darken the label',
      prompt: 'tweak the label color',
      changedFiles: ['src/label.js'],
      amends: '#123',
    });
    assert.equal(ticket.title, 'fix: amend #123: darken the label');
    assert.equal(ticket.body.goal, 'tweak the label color Amends #123.');
    assert.deepEqual(ticket.body.acceptance, [
      'This is done: tweak the label color Amends #123.',
    ]);
  });

  test('a prompt of several lines is still one acceptance item', () => {
    const { body } = buildReceiptStoryTicket({
      title: 'feat: rename the flag',
      prompt: 'Rename the flag\n- in the help\n- in the docs',
    });
    assert.deepEqual(parseStoryBody(serializeStoryBody(body)).body.acceptance, [
      'This is done: Rename the flag - in the help - in the docs',
    ]);
  });

  test('two unrelated receipts do not look alike to the duplicate check', () => {
    const [source, open] = [
      'Fix the footer copyright year',
      'Raise the webServer boot timeout',
    ].map((prompt, id) => {
      const { title, body } = buildReceiptStoryTicket({
        title: prompt,
        prompt,
      });
      return { id, url: null, title, body: serializeStoryBody(body) };
    });
    assert.deepEqual(
      findSimilarOpenStories({ sources: [source], openStories: [open] }),
      [],
    );
  });

  test('rejects an empty prompt — a receipt with nothing to record', () => {
    assert.throws(() => buildReceiptStoryTicket({ prompt: '' }), /prompt/);
    assert.throws(() => buildReceiptStoryTicket({}), /prompt/);
  });
});

describe('resolveReceiptTitle — the title is written, never cut', () => {
  const AT_LIMIT = `fix: ${'a'.repeat(RECEIPT_TITLE_MAX - 5)}`;

  test('a title up to the limit is kept whole, whatever the prompt length', () => {
    const prompt = 'word '.repeat(200).trim();
    const ticket = buildReceiptStoryTicket({ title: AT_LIMIT, prompt });
    assert.equal(ticket.title, AT_LIMIT);
    assert.equal(ticket.body.goal, prompt);
  });

  test('a missing or blank title is refused, saying what to pass', () => {
    for (const title of [undefined, '', '  \n ']) {
      assert.throws(
        () => resolveReceiptTitle({ title }),
        /--title <text> is required.*at most 72 characters/,
      );
    }
  });

  test('a title over the limit is refused with its length and the limit', () => {
    assert.throws(
      () => resolveReceiptTitle({ title: `${AT_LIMIT}a` }),
      /is 73 characters and the limit is 72/,
    );
    assert.throws(
      () => resolveReceiptTitle({ title: AT_LIMIT, amends: '#123' }),
      /is 84 characters, counting the words that name #123 .* limit is 72/,
    );
  });

  for (const [title, story, pr] of [
    ['outline it', 'Amend #123: outline it', 'fix: amend #123: outline it'],
    ['fix: outline it', 'fix: amend #123: outline it'],
    ['feat(ui)!: outline it', 'feat(ui)!: amend #123: outline it'],
    ['Amend #123: fix: outline it', 'fix: amend #123: outline it'],
    ['fix: amend #123: outline it', 'fix: amend #123: outline it'],
    ['fix: amend #123: fix: outline it', 'fix: amend #123: outline it'],
    ['fix: outline it, as #123 asked', 'fix: outline it, as #123 asked'],
    ['fix(#123): outline it', 'fix(#123): outline it'],
    ['#123: fix: outline it', 'fix: amend #123: outline it'],
    ['amend #123: #123: fix!: outline it', 'fix!: amend #123: outline it'],
    ['#123 outline it', '#123 outline it', 'fix: #123 outline it'],
    ['fix: undo #1234', 'fix: amend #123: undo #1234'],
  ]) {
    test(`amending 123 with "${title}" names it once, under one type`, () => {
      const resolved = resolveReceiptTitle({ title, amends: '#123' });
      assert.equal(resolved, story);
      const { title: prTitle } = buildPullRequestFields({
        storyTitle: resolved,
        storyId: 9,
        storyBranch: 'story-9',
        baseBranch: 'main',
        gitSpawn: () => ({ status: 0, stdout: 'fix: x\u0000' }),
      });
      assert.equal(prTitle, `${pr ?? story} (#9)`);
    });
  }
});

describe('resolveReceiptTitle — an amendment title it cannot tidy', () => {
  for (const title of [
    '#123 fix: outline it',
    'Amend issue #123: fix: outline it',
    'Fix: outline it',
    'fix(#123): outline what #123 drew',
    'fix: undo #123 as #123 asked',
  ]) {
    test(`"${title}" is refused, saying what to pass`, () => {
      assert.throws(
        () => resolveReceiptTitle({ title, amends: '#123' }),
        /pass --title "<type>: <outcome>"/,
      );
    });
  }

  test('a word that only ends like a type is not one', () => {
    assert.equal(
      resolveReceiptTitle({ title: 'fix: drop the prefix: key', amends: 123 }),
      'fix: amend #123: drop the prefix: key',
    );
  });
});

describe('deliver-light entry helpers', () => {
  test('parseCsvPaths splits, trims, and drops empties', () => {
    assert.deepEqual(parseCsvPaths(' a.js , b.js ,,'), ['a.js', 'b.js']);
    assert.deepEqual(parseCsvPaths(''), []);
    assert.deepEqual(parseCsvPaths(undefined), []);
  });

  test('buildPredictedChanges lists both flags as plain paths', () => {
    const changes = buildPredictedChanges({
      creates: ['a.js'],
      refactors: ['b.js'],
    });
    assert.deepEqual(changes, [{ path: 'a.js' }, { path: 'b.js' }]);
  });
});

describe('runLightGate — end-to-end gate over the entry inputs (AC-3, AC-6)', () => {
  test('a small prompt proceeds light with no reason given', () => {
    const gate = runLightGate({
      prompt: 'add a bin/hello.js greeter',
      creates: ['bin/hello.js'],
      injectedRules: RULES,
    });
    assert.equal(gate.action, 'proceed-light');
  });

  test('a sensitive-path prompt escalates — attended or not (Story #5313)', () => {
    const gate = runLightGate({
      prompt: 'rework the whole billing pipeline',
      refactors: ['src/billing/a.js', 'src/billing/b.js', 'src/billing/c.js'],
      injectedRules: RULES,
    });
    assert.equal(gate.action, 'escalate-plan');
    assert.equal(gate.suitability.unwaivable.code, 'sensitive-path');
  });

  test('--amends: a SMALL amendment routes light', () => {
    const gate = runLightGate({
      prompt: 'fix the off-by-one in the counter',
      refactors: ['src/counter.js'],
      amends: '#4200',
      injectedRules: RULES,
    });
    assert.equal(gate.action, 'proceed-light');
  });

  test('Story #5344: the retired effort flags are not inputs — the gate ignores them', () => {
    const gate = runLightGate({
      prompt: 'make the counter configurable somehow',
      refactors: ['src/counter.js'],
      kinds: ['a', 'b', 'c', 'd'],
      magnitude: 'substantial',
      uncertainty: 'needs-design',
      injectedRules: RULES,
    });
    assert.equal(gate.action, 'proceed-light');
    assert.equal('warnings' in gate.outcome, false);
  });

  test('--amends: a HEAVY amendment escalates to /mandrel-plan', () => {
    const gate = runLightGate({
      prompt: 'amend: overhaul auth and add a migration',
      creates: ['src/auth/new.js'],
      amends: '#4200',
      injectedRules: RULES,
    });
    assert.equal(gate.action, 'escalate-plan');
  });
});

describe('buildNextCommands — hands off to the shared engine (AC-1, AC-8)', () => {
  test('references single-story-init.js and single-story-close.js by name', () => {
    const cmds = buildNextCommands(4741);
    assert.match(cmds.init, /single-story-init\.js --story 4741/);
    assert.match(cmds.close, /single-story-close\.js --story 4741/);
  });
});

describe('createLightReceipt — authors the receipt via the plan-persist surface (AC-5)', () => {
  test('assembles the ticket and creates it through createStoryIssues', async () => {
    const calls = [];
    const provider = {
      createIssue: async (payload) => {
        calls.push(payload);
        return { id: 4741, url: 'https://example/4741' };
      },
    };
    const receipt = await createLightReceipt({
      provider,
      title: 'feat: greet from bin/hello.js',
      prompt: 'add a bin/hello.js greeter',
      changedFiles: ['bin/hello.js'],
    });
    assert.equal(receipt.storyId, 4741);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].title, 'feat: greet from bin/hello.js');
    assert.match(calls[0].body, /add a bin\/hello\.js greeter/);
  });

  test('the posted body carries the marker after the last list, where the parser ignores it', async () => {
    let posted;
    await createLightReceipt({
      provider: {
        createIssue: async ({ body }) => {
          posted = body;
          return { id: 4741 };
        },
      },
      title: 'feat: greet from bin/hello.js',
      prompt: 'add a bin/hello.js greeter',
      changedFiles: ['bin/hello.js'],
    });
    const lines = posted.split('\n');
    assert.ok(lines.indexOf(LIGHT_RECEIPT_MARKER) > lines.indexOf('## Verify'));
    assert.equal(isLightReceipt(posted), true);
    assert.deepEqual(parseStoryBody(posted).body.verify, ['npm test']);
  });
});

describe('isLightReceipt — which body is a receipt', () => {
  const planned = '## Goal\ng\n\n## Spec\nSPEC\n\n## Acceptance\n- [ ] AC-1: a';

  test('a marker line after the lists counts, whatever follows it', () => {
    for (const tail of [
      LIGHT_RECEIPT_MARKER,
      `${LIGHT_RECEIPT_MARKER}\r\n\r\n<!-- plan-story: 0123456789abcdef -->`,
      `${LIGHT_RECEIPT_MARKER}\n\n> **Amended:** also the docs.`,
    ]) {
      assert.equal(isLightReceipt(`${planned}\n\n${tail}`), true, tail);
    }
  });

  test('a planned Story that only quotes the marker is no receipt', () => {
    for (const body of [
      planned,
      planned.replace('SPEC', LIGHT_RECEIPT_MARKER),
      `${planned}\n- [ ] AC-2: writes \`${LIGHT_RECEIPT_MARKER}\``,
      '',
    ]) {
      assert.equal(isLightReceipt(body), false, body);
    }
  });
});

const rowsOf = (...triples) =>
  triples.map(([additions, deletions, path]) => ({
    additions,
    deletions,
    path,
  }));

/**
 * Drive the backstop pass through its public entry point, which forwards the
 * git seams to the internal run. Returns the verdict.
 */
const backstop = async (args) =>
  (
    await resolveBackstopOutcome({
      emitFn: async () => true,
      // Never shell out to git from a unit test — the preservation push has
      // its own coverage below.
      preserveFn: () => ({
        preserved: true,
        branch: 'story-x',
        remoteRef: 'origin/story-x',
        detail: 'stub',
      }),
      ...args,
    })
  ).result;

describe('the backstop pass re-checks the ACTUAL branch diff (AC-4)', () => {
  test('a clean small diff is not blocked', async () => {
    const r = await backstop({
      storyId: 4741,
      injectedRules: RULES,
      computeFn: () => ({ files: ['bin/hello.js'] }),
      readRowsFn: () => rowsOf([20, 4, 'bin/hello.js']),
    });
    assert.equal(r.blocked, false);
    assert.deepEqual(r.magnitude, {
      implFiles: 1,
      implLines: 24,
      implAdded: 20,
    });
  });

  test('Story #6151: a pure-deletion branch diff lands; a large-addition one does not', async () => {
    const deletion = await backstop({
      storyId: 6151,
      injectedRules: RULES,
      computeFn: () => ({ files: ['bin/a.js', 'bin/b.js'] }),
      readRowsFn: () => rowsOf([0, 1500, 'bin/a.js'], [0, 900, 'bin/b.js']),
    });
    assert.equal(deletion.blocked, false);
    const addition = await backstop({
      storyId: 6151,
      injectedRules: RULES,
      computeFn: () => ({ files: ['bin/a.js'] }),
      readRowsFn: () => rowsOf([1100, 0, 'bin/a.js']),
    });
    assert.equal(addition.blocked, true);
    assert.match(addition.reasons.join(' '), /maxImplLines/);
  });

  test('an over-magnitude diff is blocked', async () => {
    const r = await backstop({
      storyId: 4741,
      injectedRules: RULES,
      computeFn: () => ({ files: ['a.js', 'b.js'] }),
      readRowsFn: () => rowsOf([2000, 500, 'a.js'], [10, 2, 'b.js']),
    });
    assert.equal(r.blocked, true);
    assert.match(r.reasons.join(' '), /maxImplLines/);
  });

  test('a sensitive-path diff is blocked whatever its magnitude', async () => {
    const r = await backstop({
      storyId: 4741,
      injectedRules: RULES,
      computeFn: () => ({ files: ['src/auth/a.js'] }),
      readRowsFn: () => rowsOf([1, 0, 'src/auth/a.js']),
    });
    assert.equal(r.blocked, true);
  });

  test('an unenumerable diff (files: null) is blocked', async () => {
    const r = await backstop({
      storyId: 4741,
      computeFn: () => ({ files: null }),
      readRowsFn: () => rowsOf([1, 1, 'a.js']),
    });
    assert.equal(r.blocked, true);
  });

  test('Story #4856: an unreadable numstat (rows: null) is blocked', async () => {
    const r = await backstop({
      storyId: 4741,
      injectedRules: RULES,
      computeFn: () => ({ files: ['bin/hello.js'] }),
      readRowsFn: () => null,
    });
    assert.equal(r.blocked, true);
    assert.match(r.reasons.join(' '), /could not be measured/);
  });

  test('Story #4856: both git surfaces are read against the same refs', async () => {
    const seen = [];
    await backstop({
      storyId: 4741,
      baseRef: 'main',
      injectedRules: RULES,
      computeFn: (args) => {
        seen.push(args);
        return { files: ['bin/hello.js'] };
      },
      readRowsFn: (args) => {
        seen.push(args);
        return rowsOf([1, 0, 'bin/hello.js']);
      },
    });
    assert.equal(seen.length, 2);
    assert.equal(seen[0].headRef, 'story-4741');
    assert.equal(seen[1].headRef, 'story-4741');
    assert.equal(seen[0].baseRef, seen[1].baseRef);
  });
});

describe('deliver-light.js is a thin entry point, not a second engine (AC-8)', () => {
  const src = readFileSync(DELIVER_LIGHT_SRC, 'utf8');

  test('names the shared engine scripts it hands off to', () => {
    assert.match(src, /single-story-init\.js/);
    assert.match(src, /single-story-close\.js/);
  });

  test('does not reimplement worktree / branch / PR / push mechanics', () => {
    const forbidden = [
      /worktree add/,
      /checkout -b/,
      /git push/,
      /createPullRequest/,
      /git branch /,
    ];
    for (const pat of forbidden) {
      assert.doesNotMatch(
        src,
        pat,
        `deliver-light.js must not reimplement engine mechanics (${pat})`,
      );
    }
  });
});

/**
 * Over-scope gate inputs. The only prediction-time refusal
 * is an un-waivable risk rule, so the fixture is a sensitive footprint rather
 * than a large one.
 */
const OVER_SCOPE = {
  title: 'refactor: rework billing',
  prompt: 'rework the whole billing pipeline end to end',
  refactors: 'src/billing/report.js,src/billing/ledger.js',
};

/**
 * Drive `runGateMode` with every side-effecting seam replaced by a spy, so a
 * test can assert not merely that the envelope SAYS nothing was created but
 * that the code never reached the call sites that would create anything.
 *
 * @param {object} [config] what the resolved config reads as
 * @returns {Promise<{ code: number, terminals: object[], gateEnvelopes: object[], created: number, providers: number, receiptArgs: object[] }>}
 */
async function driveGate(values, config = {}) {
  const terminals = [];
  const gateEnvelopes = [];
  const receiptArgs = [];
  let created = 0;
  let providers = 0;
  const code = await runGateMode(
    { title: 'fix: a title', ...values },
    {
      createProviderFn: () => {
        providers += 1;
        return {};
      },
      resolveConfigFn: () => config,
      createReceiptFn: async (args) => {
        created += 1;
        receiptArgs.push(args);
        return { storyId: 1, url: 'https://example/1', title: 't' };
      },
      emitFn: (envelope) => gateEnvelopes.push(envelope),
      emitTerminalFn: (envelope) => terminals.push(envelope),
    },
  );
  return { code, terminals, gateEnvelopes, created, providers, receiptArgs };
}

describe('escalate-plan emits a terminal envelope and exits non-zero (AC-1)', () => {
  test('the envelope is schema-valid, escalated, and names the /mandrel-plan next command', async () => {
    const { code, terminals, gateEnvelopes } = await driveGate({
      ...OVER_SCOPE,
    });

    assert.equal(terminals.length, 1, 'exactly one terminal envelope');
    const env = terminals[0];
    assert.equal(validateTerminalEnvelope(env).valid, true);
    assert.equal(env.kind, 'story-deliver-terminal');
    assert.equal(env.status, 'escalated');
    assert.equal(env.phase, 'suitability-gate');
    assert.match(env.nextCommand, /^\/mandrel-plan "/);
    assert.match(env.nextCommand, /billing pipeline/);

    // Non-zero: a caller must not be able to read escalation as success.
    assert.notEqual(code, 0);
    assert.equal(code, 2);

    // The terminal replaces the walk-past-able gate envelope; it does not
    // accompany it. One session, one terminal output.
    assert.equal(gateEnvelopes.length, 0);
  });

  test('the gate reasons survive verbatim into the envelope', async () => {
    const { terminals } = await driveGate({ ...OVER_SCOPE });
    const reasons = terminals[0].escalation.reasons.join(' ');
    assert.match(reasons, /un-waivable/);
    assert.match(reasons, /sensitive-path class\(es\) billing/);
    assert.match(reasons, /fails closed to \/mandrel-plan/);
  });
});

describe('an escalated run starts nothing (AC-2)', () => {
  test('never reaches the receipt-Story call site', async () => {
    const { created, providers } = await driveGate({
      ...OVER_SCOPE,
    });
    assert.equal(created, 0, 'no receipt Story may be authored');
    assert.equal(
      providers,
      0,
      'the escalate path must not even build a provider',
    );
  });

  test('the envelope records no Story, no branch, and no worktree', async () => {
    const { terminals } = await driveGate({ ...OVER_SCOPE });
    const env = terminals[0];
    assert.equal(env.storyId, null, 'an escalated run names no Story');
    assert.deepEqual(env.escalation.created, {
      receiptStory: false,
      storyBranch: false,
      worktree: false,
    });
  });

  test('end to end from a NON-repo cwd: no git, no GitHub, still terminal', () => {
    // The strongest available pin on "nothing was started": run the real CLI
    // somewhere with no git repository at all. Anything that cut a branch,
    // materialized a worktree, or resolved repo config would fail here; a
    // clean exit 2 with a valid envelope proves the path did none of it.
    const cwd = makeTempDir('light-escalate-');
    const result = spawnSync(
      process.execPath,
      [
        DELIVER_LIGHT_SRC,
        '--title',
        'refactor: rework billing',
        '--prompt',
        OVER_SCOPE.prompt,
        '--refactors',
        OVER_SCOPE.refactors,
      ],
      { cwd, encoding: 'utf8' },
    );

    assert.equal(result.status, 2, result.stderr);
    assert.ok(!existsSync(path.join(cwd, '.worktrees')), 'no worktree');
    assert.ok(!existsSync(path.join(cwd, '.git')), 'no repo touched');

    const body = result.stdout
      .split(TERMINAL_BEGIN_MARKER)[1]
      ?.split(TERMINAL_END_MARKER)[0];
    assert.ok(body, 'the terminal envelope must be recoverable from stdout');
    const env = JSON.parse(body);
    assert.equal(env.status, 'escalated');
    assert.equal(env.storyId, null);
    assert.equal(validateTerminalEnvelope(env).valid, true);
  });
});

describe('attended and unattended over-scope both escalate (Story #5313)', () => {
  test('an attended risk refusal is the same terminal — there is no question to wait for', async () => {
    const { code, terminals, gateEnvelopes, created } = await driveGate({
      ...OVER_SCOPE,
    });
    assert.equal(terminals.length, 1);
    assert.equal(terminals[0].status, 'escalated');
    assert.equal(gateEnvelopes.length, 0);
    assert.equal(code, 2);
    assert.equal(created, 0);
  });

  test('proceed-light is untouched — receipt authored, no terminal, no warnings channel', async () => {
    const { code, terminals, gateEnvelopes, created } = await driveGate({
      prompt: 'add a bin/hello.js greeter',
      creates: 'bin/hello.js',
    });
    assert.equal(code, 0);
    assert.equal(created, 1);
    assert.equal(terminals.length, 0);
    assert.equal(gateEnvelopes[0].action, 'proceed-light');
    assert.equal(Object.hasOwn(gateEnvelopes[0], 'warnings'), false);
  });

  test('proceed-light carries the light-path start title, null when titles are off', async () => {
    const values = {
      prompt: 'add a bin/hello.js greeter; rm it',
      creates: 'bin/hello.js',
    };
    const { gateEnvelopes } = await driveGate(values);
    assert.deepEqual(gateEnvelopes[0].sessionTitle, {
      title: '◑ add a bin/hello.js greeter; rm it',
      apply: true,
    });
    const off = await driveGate(values, {
      delivery: { routing: { sessionTitles: false } },
    });
    assert.equal(off.gateEnvelopes[0].sessionTitle, null);
  });

  test('Story #5344: a footprint past every retired ceiling proceeds light silently', async () => {
    const { code, terminals, gateEnvelopes, created } = await driveGate({
      prompt: 'raise the webServer boot timeout',
      refactors:
        'apps/web/playwright.config.ts,apps/staff/playwright.config.ts',
    });
    assert.equal(code, 0);
    assert.equal(created, 1);
    assert.equal(terminals.length, 0);
    assert.equal(gateEnvelopes[0].action, 'proceed-light');
    assert.equal(Object.hasOwn(gateEnvelopes[0], 'warnings'), false);
    assert.equal(
      Object.hasOwn(gateEnvelopes[0], 'override'),
      false,
      'the override record went with the gate it answered',
    );
  });
});

describe('the workflow states escalation is terminal for the path (AC-3)', () => {
  // Prose assertions go through doc-assert: these claims are about what the
  // document SAYS, and a plain `assert.match` would silently also be pinning
  // where the 80-column wrap happens to fall.
  const doc = readDoc(
    path.join(REPO_ROOT, '.agents', 'workflows', 'helpers', 'deliver-light.md'),
  );

  test('names the envelope as the terminal output', () => {
    assertDocMentions(
      doc,
      /envelope IS this session's terminal output for the light path/i,
      'the workflow must state the escalated envelope IS the terminal output',
    );
    assertDocMentions(doc, /status.{0,4}:.{0,4}"?escalated/i);
  });

  test('Story #5344: in-session /mandrel-plan is permitted and seeded, not barred', () => {
    assertDocOmits(
      doc,
      /forbidden/i,
      'the ban is lifted; no clause may still call in-session planning forbidden',
    );
    assertDocMentions(
      doc,
      /in this same session/i,
      'the loosening must be stated in so many words',
    );
    assertDocMentions(
      doc,
      /`escalation\.reasons`/,
      'the seeding instruction must name the field to carry over',
    );
    assertDocMentions(
      doc,
      /fresh session is still the safer default/i,
      'the fresh-session alternative must survive as the recommended default',
    );
  });

  test('records the empirical reason the ban existed, and what now measures it', () => {
    // Without the measurement this is style; with it, it is a finding. Pin
    // the numbers themselves — a doc that kept the word "empirically" but
    // dropped the 1-vs-4 comparison would have lost exactly what makes the
    // history legible to the next session reading it. The record is the ADR;
    // the workflow carries only the instructions and a pointer to it.
    const adr = readDoc(
      path.join(REPO_ROOT, 'docs', 'decisions', '20260917-5344.md'),
    );
    assertDocMentions(doc, /decisions\/20260917-5344\.md/);
    assertDocMentions(adr, /mandrel-bench/i);
    assertDocMentions(
      adr,
      /authored \*\*one\*\* Story against that\s+scenario's 3[–-]5 contract/i,
      'the under-decomposition finding must name what in-session planning produced',
    );
    assertDocMentions(
      adr,
      /fresh session on the identical\s+seed authored \*\*four\*\*/i,
      'the finding is only legible next to the fresh-session comparison',
    );
    assertDocMentions(adr, /under-decompos/i);
    assertDocMentions(
      adr,
      /light-arm cell of mandrel-bench/i,
      'the doc must name the cell that decides whether the loosening stays',
    );
  });

  test('states that an escalated run leaves no Story, branch, or worktree', () => {
    assertDocMentions(
      doc,
      /no receipt Story, no `story-<id>` branch, and no worktree/i,
      'the workflow must name all three artifacts an escalated run does not create',
    );
  });
});

describe('the workflow gates on risk, not on a declared size (Story #5344)', () => {
  const doc = readDoc(
    path.join(REPO_ROOT, '.agents', 'workflows', 'helpers', 'deliver-light.md'),
  );

  test('states outright that a self-declared size is not a measurement', () => {
    assertDocMentions(
      doc,
      /A size you declare about your own request is not a measurement/i,
      'the workflow must say why the declared axes are gone',
    );
  });

  test('names the one gate and where size is really enforced', () => {
    assertDocMentions(
      doc,
      /one gate/i,
      'a reader must know there is a single prediction-time gate',
    );
    assertDocMentions(
      doc,
      /Size is enforced where ground truth is available/i,
      'the doc must point at the diff backstop as the real enforcement',
    );
  });

  test('does not send the reader back to the retired shape flags', () => {
    assertDocOmits(
      doc,
      /--kinds|--magnitude|--uncertainty|STORY_SHAPE_CEILINGS/,
      'the retired flags and constant must not survive in the procedure',
    );
  });

  test('keeps the sensitivity hard gate stated as absolute', () => {
    assertDocMentions(
      doc,
      /A sensitive path.*however small or mechanical the change/i,
      'dropping the size ceilings must not read as relaxing sensitivity',
    );
  });
});

// Projection is also the whole retirement mechanism: `helpers/` is skipped by
// the projector and the orphan-reap removes any command with no source
// workflow, so a consumer's stale `/deliver-light` disappears on their next
// sync with no migration step. This test is what proves that still holds.

describe('the light path does not project a command (AC-7, Story #4760)', () => {
  test('sync-claude-commands writes no deliver-light command', () => {
    const dest = makeTempDir('light-cmd-');
    // Seed the destination with the command a pre-#4760 consumer would have,
    // so this exercises the orphan-reap rather than merely a non-write.
    writeFileSync(
      path.join(dest, 'deliver-light.md'),
      '<!-- AUTO-GENERATED — do not edit. -->\n',
    );

    syncClaudeCommands({
      projectRoot: makeTempDir('light-cmd-root-'),
      payloadSrc: path.join(REPO_ROOT, '.agents', 'workflows'),
      destDir: dest,
    });
    assert.equal(
      existsSync(path.join(dest, 'deliver-light.md')),
      false,
      'a stale /deliver-light command survived the sync — consumers would keep ' +
        'a second delivery door that no workflow backs',
    );
    assert.ok(
      existsSync(path.join(dest, 'mandrel-deliver.md')),
      'the one delivery door must still project',
    );
  });
});

/**
 * The consumer shape that motivated the retired override: one mechanical
 * constant bump at sites that straddle two apps.
 */
const SPANNING_SCOPE = Object.freeze({
  predictedChanges: [
    { path: 'apps/web/playwright.config.ts', assumption: 'refactors-existing' },
    {
      path: 'apps/staff/playwright.config.ts',
      assumption: 'refactors-existing',
    },
  ],
  injectedRules: RULES,
});

describe('the predicted shape no longer objects at all (Story #5344 AC-2)', () => {
  test('a multi-deployable prediction is simply lite — the axis is gone', () => {
    const s = deriveLightSuitability(SPANNING_SCOPE);
    assert.equal(s.suitable, true);
    assert.equal(s.shape.code, null);
    assert.equal('warnings' in s, false);
  });

  test('an unknown footprint is likewise not a stop — the backstop owns it', () => {
    for (const [code, overrides] of [
      ['no-changes', { predictedChanges: [] }],
      [
        'glob-footprint',
        { predictedChanges: [{ path: 'src/**/*.ts', assumption: 'creates' }] },
      ],
    ]) {
      const s = deriveLightSuitability({ ...SPANNING_SCOPE, ...overrides });
      assert.equal(s.shape.code, code, `fixture yields ${code}`);
      assert.equal(s.suitable, true, `${code} must not refuse`);
    }
  });

  test('a risk rule still refuses the same fixture', () => {
    const s = deriveLightSuitability({
      ...SPANNING_SCOPE,
      predictedChanges: [
        ...SPANNING_SCOPE.predictedChanges,
        { path: 'apps/web/auth/session.ts', assumption: 'refactors-existing' },
      ],
    });
    assert.equal(s.suitable, false);
    assert.equal(s.unwaivable.code, 'sensitive-path');
  });
});

describe('deliver-light.js CLI — the retired flags are gone (Story #5344 AC-1)', () => {
  test('--help documents exactly the surviving gate flags', () => {
    const result = spawnSync(process.execPath, [DELIVER_LIGHT_SRC, '--help'], {
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    for (const flag of [
      '--title',
      '--prompt',
      '--creates',
      '--refactors',
      '--amends',
    ]) {
      assert.ok(result.stdout.includes(flag), `--help must document ${flag}`);
    }
    assert.doesNotMatch(result.stdout, /--operator-proceed-light/);
    assert.doesNotMatch(result.stdout, /ask-operator/);
    assert.doesNotMatch(result.stdout, /--kinds|--magnitude|--uncertainty/);
    assert.doesNotMatch(result.stdout, /--route\b/);
    assert.doesNotMatch(result.stdout, /--acceptance\b/);
    assert.doesNotMatch(result.stdout, /--yes\b/);
    assert.doesNotMatch(result.stdout, /--(?:backstop|story|reason)\b/);
  });

  test('each retired flag is REJECTED as unknown, not silently ignored', () => {
    for (const flag of [
      '--kinds',
      '--magnitude',
      '--uncertainty',
      '--route',
      '--acceptance',
      '--backstop',
      '--story',
      '--reason',
    ]) {
      const result = spawnSync(
        process.execPath,
        [DELIVER_LIGHT_SRC, '--prompt', 'x', flag, 'z'],
        { encoding: 'utf8' },
      );
      assert.equal(result.status, 1, `${flag} must be a usage error`);
      assert.match(result.stderr, new RegExp(`Unknown option '${flag}'`));
      assert.equal(result.stdout, '');
    }
  });

  test('the parser owns no retired flag — a phantom flag would be silently ignored', () => {
    const src = readFileSync(DELIVER_LIGHT_SRC, 'utf8');
    assert.doesNotMatch(src, /operator-proceed-light/);
    assert.doesNotMatch(src, /ask-operator/);
    const options = src.slice(src.indexOf('const { values } = parseArgs('));
    for (const key of [
      'kinds',
      'magnitude',
      'uncertainty',
      'route',
      'acceptance',
      'yes',
      'backstop',
      'story',
      'reason',
    ]) {
      assert.doesNotMatch(
        options,
        new RegExp(`\\b${key}: \\{ type:`),
        `${key} must not survive as a parser option`,
      );
    }
  });
});

describe('the workflow describes one gate, not a size declaration (Story #5344)', () => {
  const doc = readDoc(
    path.join(REPO_ROOT, '.agents', 'workflows', 'helpers', 'deliver-light.md'),
  );

  test('no longer names a warnings[] channel or the retired answer flag', () => {
    assertDocOmits(
      doc,
      /`warnings\[\]`|ask-operator|--operator-proceed-light/,
      'the retired outcomes and their flags must not survive in prose',
    );
  });

  test('keeps sensitivity and the diff backstop as the hard edges', () => {
    assertDocMentions(
      doc,
      /Two rules refuse, attended or not, and nothing waives them/i,
      'dropping the shape gate must not read as relaxing sensitivity',
    );
    assertDocMentions(
      doc,
      /A migration paired with its consumers/i,
      'the second refusing rule must be named beside the sensitive classes',
    );
    assertDocMentions(
      doc,
      /\(deliver-reference\.md#light-scope\)/,
      'the workflow must point at the one place the size limits are described',
    );
    const { maxImplLines, maxImplChurn, maxImplFiles } = LIGHT_DIFF_CEILINGS;
    assertDocMentions(
      readDoc(
        path.join(
          REPO_ROOT,
          '.agents',
          'workflows',
          'helpers',
          'deliver-reference.md',
        ),
      ),
      new RegExp(
        `\`LIGHT_DIFF_CEILINGS\`: ${maxImplLines} added implementation lines, ${maxImplChurn} lines added and deleted, and ${maxImplFiles} implementation files`,
      ),
      'the backstop is the only remaining size block and must be named with its limits',
    );
  });
});

/** An over-ceiling refusal through the public entry point, seams stubbed. */
const refuse = (seams) =>
  resolveBackstopOutcome({
    storyId: 4741,
    injectedRules: RULES,
    computeFn: () => ({ files: ['a.js', 'b.js'] }),
    readRowsFn: () => rowsOf([2000, 500, 'a.js'], [10, 2, 'b.js']),
    preserveFn: ({ storyId }) => ({
      preserved: true,
      branch: `story-${storyId}`,
      remoteRef: `origin/story-${storyId}`,
      detail: `refused work preserved on origin/story-${storyId}`,
    }),
    emitFn: async () => true,
    ...seams,
  });

describe('a blocked backstop recycles the receipt Story (Story #4856)', () => {
  test('the recycle command hands the receipt to /mandrel-plan tickets mode', async () => {
    // Tickets mode files planned work and closes the receipt as superseded, so
    // it becomes the plan's INPUT rather than an open issue with no successor.
    const outcome = await refuse({});
    assert.equal(outcome.nextCommand, '/mandrel-plan 4741');
  });

  test('a clean backstop carries no recycle command', async () => {
    const outcome = await resolveBackstopOutcome({
      storyId: 4741,
      injectedRules: RULES,
      computeFn: () => ({ files: ['bin/hello.js'] }),
      readRowsFn: () => [{ additions: 2, deletions: 0, path: 'bin/hello.js' }],
    });
    assert.equal(outcome.result.blocked, false);
    assert.equal(outcome.nextCommand, null);
  });

  test('the workflow routes the receipt through /mandrel-plan rather than orphaning it', () => {
    const doc = readDoc(
      path.join(
        REPO_ROOT,
        '.agents',
        'workflows',
        'helpers',
        'deliver-light.md',
      ),
    );
    for (const pattern of [
      /recycle the receipt/i,
      /tickets mode/i,
      /no successor/,
      /evidence the plan should read/,
    ]) {
      assertDocMentions(
        doc,
        pattern,
        'the handoff step must route a blocked backstop through /mandrel-plan tickets mode rather than leaving the receipt open',
      );
    }
  });
});

describe('light-path rejections are telemetered (Story #4856)', () => {
  test('a scope rejection emits one light-scope-rejected friction signal', async () => {
    const seen = [];
    const config = { project: {} };
    await refuse({
      config,
      emitFn: async (args) => {
        seen.push(args);
        return true;
      },
    });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].category, 'light-scope-rejected-over-ceiling');
    assert.equal(seen[0].tool, 'story-handoff');
    assert.equal(seen[0].storyId, 4741);
    assert.equal(seen[0].config, config, 'the handoff’s own signals root');
    assert.equal(seen[0].details.surface, 'diff-backstop');
    assert.equal(seen[0].details.implLines, 2512);
    assert.equal(seen[0].details.implAdded, 2010);
    assert.equal(seen[0].details.implFiles, 2);
    assert.deepEqual(seen[0].details.ceilings, { ...LIGHT_DIFF_CEILINGS });
  });

  test('telemetry never changes the verdict — a throwing emitter is swallowed', async () => {
    const outcome = await refuse({
      emitFn: async () => {
        throw new Error('signals unwritable');
      },
    });
    assert.equal(outcome.result.blocked, true);
    assert.equal(outcome.nextCommand, '/mandrel-plan 4741');
  });

  test('an escalating gate hands the refusal to the recorder', async () => {
    const seen = [];
    const code = await runGateMode(
      {
        title: 'refactor: rework reporting',
        prompt: 'rework the whole reporting pipeline end to end',
        refactors: 'apps/billing/x.js,apps/web/y.js',
        amends: '#4321',
      },
      {
        emitFn: () => {},
        emitTerminalFn: () => {},
        recordRefusalFn: async (args) => {
          seen.push(args);
          return true;
        },
      },
    );
    assert.equal(code, 2);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].gate.action, 'escalate-plan');
    assert.equal(seen[0].amends, '#4321');
  });

  test('the recorder attributes a gate refusal to the --amends Story', async () => {
    const seen = [];
    await recordGateRefusal({
      gate: {
        action: 'escalate-plan',
        outcome: { reasons: ['too big'] },
        suitability: { shape: { code: 'sensitive-path' } },
      },
      amends: '#4321',
      recordFrictionFn: async (args) => {
        seen.push(args);
        return true;
      },
    });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].storyId, 4321);
    assert.equal(seen[0].surface, 'suitability-gate');
    assert.equal(seen[0].details.action, 'escalate-plan');
    assert.equal(seen[0].details.code, 'sensitive-path');
  });

  test('a bare prompt has no Story context to attribute a signal to', async () => {
    // Deliberate: the escalating path creates no receipt, and the signals
    // stream is keyed on a Story id. Attributing it to a fabricated id would be
    // worse than recording nothing.
    const attributions = [];
    for (const amends of [undefined, '#12', '12', 'nonsense', '0']) {
      await recordGateRefusal({
        gate: { action: 'escalate-plan', outcome: { reasons: [] } },
        amends,
        emitFn: async (args) => {
          attributions.push(args.storyId);
          return true;
        },
      });
    }
    assert.deepEqual(attributions, [null, 12, 12, null, null]);
  });
});

/**
 * A footprint whose recorded objection is the absolute `sensitive-path` rule.
 */
const DOUBLE_OBJECTION_SCOPE = Object.freeze({
  predictedChanges: [
    { path: 'src/auth/session.ts', assumption: 'refactors-existing' },
    { path: 'src/report.ts', assumption: 'creates' },
    { path: 'docs/notes.md', assumption: 'documents' },
  ],
  injectedRules: RULES,
});

describe('the prediction gate names the un-waivable class up front (AC-1, AC-2)', () => {
  test('the risk class is reported independently of the recorded code', () => {
    const s = deriveLightSuitability(DOUBLE_OBJECTION_SCOPE);
    assert.equal(s.shape.code, 'sensitive-path');
    assert.equal(s.unwaivable.present, true);
    assert.equal(s.unwaivable.code, 'sensitive-path');
    assert.deepEqual(s.unwaivable.classes, ['security']);
    assert.match(s.reasons.join(' '), /un-waivable/);
    assert.match(s.reasons.join(' '), /security/);
  });

  test('a seed that will hit the un-waivable verdict is unsuitable for the light path', () => {
    const s = deriveLightSuitability(DOUBLE_OBJECTION_SCOPE);
    assert.equal(s.suitable, false);
    assert.equal(s.suitable, false);
  });

  test('every objection is a reason string, in one voice', () => {
    const s = deriveLightSuitability(DOUBLE_OBJECTION_SCOPE);
    assert.ok(
      s.reasons.every((r) => typeof r === 'string' && r.trim() !== ''),
      'every objection is prose the gate already prints',
    );
    assert.match(s.reasons.join(' '), /take this to \/mandrel-plan now/);
  });

  test('a clean footprint reports no un-waivable rule at all', () => {
    const s = deriveLightSuitability({
      ...SPANNING_SCOPE,
      predictedChanges: [
        { path: 'apps/web/x.ts', assumption: 'refactors-existing' },
      ],
    });
    assert.equal(s.unwaivable.present, false);
    assert.equal(s.unwaivable.code, null);
    assert.equal(s.suitable, true);
  });

  test('a rejection with no judgeable shape claims no un-waivable rule', () => {
    // `no-changes` never builds a risk shape, so there are no risk facts to
    // read — and inventing one would be worse than reporting nothing.
    const s = deriveLightSuitability({
      ...SPANNING_SCOPE,
      predictedChanges: [],
    });
    assert.equal(s.shape.shape, null);
    assert.equal(s.unwaivable.present, false);
    assert.equal(s.unwaivable.reason, null);
    assert.deepEqual(s.unwaivable.classes, []);
  });

  test('a migration span is reported as un-waivable too', () => {
    const s = deriveLightSuitability({
      ...SPANNING_SCOPE,
      predictedChanges: [
        { path: 'db/migrations/001.sql', assumption: 'creates' },
        { path: 'src/reader.ts', assumption: 'refactors-existing' },
      ],
    });
    assert.equal(s.unwaivable.present, true);
    assert.equal(s.unwaivable.code, 'migration-span');
  });
});

describe('a risk rule escalates and names itself (AC-1)', () => {
  test('the gate escalates and names the un-waivable rule', () => {
    const outcome = resolveLightGateOutcome({
      suitability: deriveLightSuitability(DOUBLE_OBJECTION_SCOPE),
    });
    assert.equal(outcome.action, 'escalate-plan');
    assert.match(
      outcome.reasons.join(' '),
      /un-waivable: the predicted footprint intersects sensitive-path/,
    );
  });

  test('a risk-free footprint proceeds — the risk rule did not widen', () => {
    const outcome = resolveLightGateOutcome({
      suitability: deriveLightSuitability(SPANNING_SCOPE),
    });
    assert.equal(outcome.action, 'proceed-light');
    assert.equal('warnings' in outcome, false);
  });
});

describe('a refused light run leaves its work recoverable (AC-3)', () => {
  test('the story branch is published to origin', () => {
    const calls = [];
    const r = preserveRefusedWork({
      storyId: 4741,
      cwd: '/repo',
      gitFn: (cwd, ...args) => {
        calls.push([cwd, ...args]);
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(r.preserved, true);
    assert.equal(r.branch, 'story-4741');
    assert.equal(r.remoteRef, 'origin/story-4741');
    // A re-run can find a pull request open, so the text claims nothing of one.
    assert.doesNotMatch(r.detail, /PR/);
    assert.deepEqual(calls, [
      ['/repo', 'push', '--set-upstream', 'origin', 'story-4741'],
    ]);
  });

  test('a failed push is REPORTED, never swallowed and never thrown', () => {
    for (const gitFn of [
      () => ({ status: 128, stdout: '', stderr: 'no upstream configured' }),
      () => {
        throw new Error('git missing');
      },
    ]) {
      const r = preserveRefusedWork({ storyId: 4741, cwd: '/repo', gitFn });
      assert.equal(r.preserved, false);
      assert.equal(r.remoteRef, null);
      assert.match(r.detail, /LOCAL ONLY/);
    }
  });

  test('a blocked backstop preserves before it reports, in the caller’s worktree', async () => {
    const order = [];
    const gitFn = () => ({ status: 0, stdout: '' });
    const outcome = await refuse({
      cwd: '/wt',
      gitFn,
      preserveFn: (args) => {
        order.push('push');
        assert.deepEqual(args, { storyId: 4741, cwd: '/wt', gitFn });
        return { preserved: true };
      },
      emitFn: async () => order.push('record'),
    });
    assert.equal(outcome.result.blocked, true);
    assert.equal(outcome.preservation.preserved, true);
    assert.deepEqual(order, ['push', 'record']);
  });

  test('a clean backstop preserves nothing — there is nothing to recover', async () => {
    const outcome = await resolveBackstopOutcome({
      storyId: 4741,
      injectedRules: RULES,
      computeFn: () => ({ files: ['bin/hello.js'] }),
      readRowsFn: () => rowsOf([2, 0, 'bin/hello.js']),
      preserveFn: () => {
        throw new Error('must not preserve on a clean backstop');
      },
    });
    assert.equal(outcome.result.blocked, false);
    assert.equal(outcome.preservation, null);
  });

  test('the refusal telemetry records whether the work was preserved', async () => {
    const seen = [];
    await refuse({
      preserveFn: () => ({ preserved: false }),
      emitFn: async (args) => {
        seen.push(args);
        return true;
      },
    });
    assert.equal(seen[0].details.preserved, false);
  });
});

describe('checkLightDiffBackstop — refusalClass is the machine-readable half', () => {
  test('a clean verdict carries no class', () => {
    const r = checkLightDiffBackstop({
      changedFiles: ['bin/hello.js'],
      magnitude: magnitudeOf(1, 40),
      injectedRules: RULES,
    });
    assert.equal(r.blocked, false);
    assert.equal(r.refusalClass, null);
  });

  test('each blocked cause carries its own distinct class', () => {
    const classOf = (args) =>
      checkLightDiffBackstop({ injectedRules: RULES, ...args }).refusalClass;

    const seen = {
      emptyChangeSet: classOf({
        changedFiles: [],
        magnitude: magnitudeOf(1, 10),
      }),
      unenumerable: classOf({
        changedFiles: null,
        magnitude: magnitudeOf(1, 10),
      }),
      sensitive: classOf({
        changedFiles: ['src/auth/a.js'],
        magnitude: magnitudeOf(1, 10),
      }),
      unmeasurable: classOf({
        changedFiles: ['bin/hello.js'],
        magnitude: null,
      }),
      overCeiling: classOf({
        changedFiles: ['bin/hello.js'],
        magnitude: magnitudeOf(1, 99999),
      }),
    };

    for (const [cause, value] of Object.entries(seen)) {
      assert.equal(typeof value, 'string', `${cause} carries a class`);
      assert.ok(value.length > 0, `${cause} class is non-empty`);
    }
    // An empty change set is not an unreadable one: the first asks for a
    // commit, the second refuses because nothing can be verified.
    const distinct = new Set([
      seen.emptyChangeSet,
      seen.unenumerable,
      seen.sensitive,
      seen.unmeasurable,
      seen.overCeiling,
    ]);
    assert.equal(distinct.size, 5, 'unrelated causes must not share a class');
  });

  test('an unreadable sensitive-path manifest is its own class, not a magnitude verdict', () => {
    // `deriveChangeLevel` answers `{ level: null, classes: [] }` when the rules
    // manifest cannot be read — non-sensitivity is then unproven, which is a
    // different refusal from "too big" and must not aggregate with it.
    const r = checkLightDiffBackstop({
      changedFiles: ['bin/hello.js'],
      magnitude: magnitudeOf(1, 10),
      selectSensitivePathClassesFn: () => {
        throw new Error('audit-rules.json is unreadable');
      },
    });
    assert.equal(r.blocked, true);
    assert.equal(r.refusalClass, LIGHT_REFUSAL_CLASSES.SENSITIVITY_UNKNOWN);
    assert.match(r.reasons.join(' '), /classification unavailable/);
  });

  test('sensitivity wins the class when a diff is BOTH sensitive and over-ceiling', () => {
    const r = checkLightDiffBackstop({
      changedFiles: ['src/auth/a.js'],
      magnitude: magnitudeOf(9, 99999),
      injectedRules: RULES,
    });
    assert.equal(r.blocked, true);
    assert.equal(r.refusalClass, LIGHT_REFUSAL_CLASSES.SENSITIVE_PATH);
    // Both objections are still reported — only the CLASS is singular.
    assert.match(r.reasons.join(' '), /sensitive-path class/);
    assert.match(r.reasons.join(' '), /maxImplLines/);
  });

  test('an enumerated-empty diff asks for a commit, never for an escalation', () => {
    const r = checkLightDiffBackstop({
      changedFiles: [],
      magnitude: magnitudeOf(0, 0),
    });
    assert.equal(r.blocked, true, 'nothing committed is nothing to hand off');
    assert.equal(r.refusalClass, LIGHT_REFUSAL_CLASSES.NOTHING_COMMITTED);
    assert.doesNotMatch(r.reasons.join(' '), /mandrel-plan/);
  });

  test('an UNENUMERABLE diff is refused as unverifiable', () => {
    const r = checkLightDiffBackstop({
      changedFiles: null,
      magnitude: magnitudeOf(1, 10),
    });
    assert.equal(r.refusalClass, LIGHT_REFUSAL_CLASSES.CHANGE_SET_UNKNOWN);
    assert.match(r.reasons.join(' '), /escalate to \/mandrel-plan/);
  });
});

describe('the light-refusal friction category encodes the refusal class', () => {
  test('a class-less refusal keeps the bare category', () => {
    assert.equal(
      RUNTIME_FRICTION_CATEGORIES.LIGHT_SCOPE_REJECTED,
      'light-scope-rejected',
    );
    assert.equal(
      lightScopeRejectedCategory(null),
      'light-scope-rejected',
      'the suitability gate refuses before any diff exists',
    );
    for (const blank of [undefined, '', '   ', 42]) {
      assert.equal(lightScopeRejectedCategory(blank), 'light-scope-rejected');
    }
  });

  test('a classed refusal files under its own category', () => {
    assert.equal(
      lightScopeRejectedCategory(LIGHT_REFUSAL_CLASSES.SENSITIVE_PATH),
      'light-scope-rejected-sensitive-path',
    );
    assert.notEqual(
      lightScopeRejectedCategory(LIGHT_REFUSAL_CLASSES.SENSITIVE_PATH),
      lightScopeRejectedCategory(LIGHT_REFUSAL_CLASSES.CHANGE_SET_UNKNOWN),
    );
  });

  test('the suitability GATE refusal is unchanged — it still emits the bare category', async () => {
    const seen = [];
    await recordGateRefusal({
      gate: { action: 'escalate-plan', outcome: { reasons: ['too broad'] } },
      amends: '#4741',
      emitFn: async (args) => {
        seen.push(args);
        return true;
      },
    });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].category, 'light-scope-rejected');
    assert.equal(seen[0].details.surface, 'suitability-gate');
  });

  test('the diff-backstop refusal emits the CLASSED category and records the class', async () => {
    const seen = [];
    const emitFn = async (args) => {
      seen.push(args);
      return true;
    };
    await refuse({ computeFn: () => ({ files: ['src/auth/a.js'] }), emitFn });
    await refuse({ computeFn: () => ({ files: null }), emitFn });

    assert.equal(seen[0].category, 'light-scope-rejected-sensitive-path');
    assert.equal(seen[1].category, 'light-scope-rejected-change-set-unknown');
    // The class rides in `details` too, so a filed body can name it.
    assert.equal(seen[0].details.refusalClass, 'sensitive-path');
    // Both still start with the shared stem, so a `friction::light-scope-*`
    // filter still finds every light-path refusal.
    for (const signal of seen) {
      assert.match(signal.category, /^light-scope-rejected-/);
    }
  });

  test('a branch with nothing committed is neither pushed nor recorded', async () => {
    const outcome = await refuse({
      computeFn: () => ({ files: [] }),
      preserveFn: () => {
        throw new Error('must not push a branch with nothing committed');
      },
      emitFn: () => {
        throw new Error('must not record a refusal');
      },
    });
    assert.equal(outcome.result.blocked, true);
    assert.equal(outcome.nextCommand, null);
    assert.equal(outcome.preservation, null);
  });
});

describe('the backstop verdict stays pure (Story #5238)', () => {
  test('light-suitability.js invokes no git and no child process', () => {
    const src = readFileSync(
      path.join(
        REPO_ROOT,
        '.agents',
        'scripts',
        'lib',
        'orchestration',
        'light-suitability.js',
      ),
      'utf8',
    );
    // Git reads belong to the wrapper; the verdict must remain a pure function
    // of what it is handed.
    for (const forbidden of [/gitSpawn/, /child_process/, /execFileSync/]) {
      assert.doesNotMatch(src, forbidden);
    }
  });
});

describe('only security, billing and data-migration refuse the light path', () => {
  const PROCEEDS = {
    'public-api': 'src/api/users.js',
    'destructive-mutation': 'src/jobs/purge-cache.js',
    'deploy-runtime': '.github/workflows/ci.yml',
  };
  const REFUSES = {
    security: 'src/auth/session.js',
    billing: 'src/billing/invoice.js',
    'data-migration': 'db/seeds/users.js',
  };

  test('the refusing set is exactly the three classes', () => {
    assert.deepEqual(
      [...LIGHT_REFUSING_SENSITIVE_CLASSES].sort(),
      Object.keys(REFUSES).sort(),
    );
  });

  for (const [cls, file] of Object.entries(PROCEEDS)) {
    test(`${cls} passes the gate and the backstop, and still derives level high`, () => {
      const gate = runLightGate({
        refactors: [file],
      });
      assert.equal(
        gate.action,
        'proceed-light',
        gate.outcome.reasons.join(' '),
      );
      const backstop = checkLightDiffBackstop({
        changedFiles: [file],
        magnitude: { implFiles: 1, implLines: 3, implAdded: 2 },
      });
      assert.equal(backstop.blocked, false, backstop.reasons.join(' '));
      assert.equal(backstop.level, 'high');
      assert.deepEqual(backstop.classes, [cls]);
      assert.equal(deriveChangeLevel({ changedFiles: [file] }).level, 'high');
    });
  }

  for (const [cls, file] of Object.entries(REFUSES)) {
    test(`${cls} is refused at the gate and at the backstop`, () => {
      const gate = runLightGate({
        refactors: [file],
      });
      assert.equal(gate.action, 'escalate-plan');
      assert.deepEqual(gate.suitability.unwaivable.classes, [cls]);
      const backstop = checkLightDiffBackstop({
        changedFiles: [file],
        magnitude: { implFiles: 1, implLines: 3, implAdded: 2 },
      });
      assert.equal(backstop.blocked, true);
      assert.equal(backstop.refusalClass, LIGHT_REFUSAL_CLASSES.SENSITIVE_PATH);
      assert.equal(deriveChangeLevel({ changedFiles: [file] }).level, 'high');
    });
  }
});

describe('the workflow leaves the backstop to the handoff and names the refusing classes', () => {
  const doc = readFileSync(
    path.join(REPO_ROOT, '.agents', 'workflows', 'helpers', 'deliver-light.md'),
    'utf8',
  );

  test('no step runs the size check, and a refusal says what to run', () => {
    assert.doesNotMatch(doc, /--backstop|--reason/);
    const procedure = doc.slice(doc.indexOf('## Procedure'));
    const steps = [...procedure.matchAll(/^\d+\. \*\*([^*]+)\*\*/gm)];
    assert.deepEqual(
      steps.map((m) => m[1]),
      [
        'Predict + gate.',
        'Deliver the receipt.',
        'When the handoff ends `blocked` with `cause: "light-scope"`',
      ],
    );
    const refusal = procedure.slice(steps[2].index);
    assert.match(refusal, /run the envelope's `nextCommand`/);
    assertDocMentions(refusal, /Do not run the handoff again and do not land/);
    assert.match(refusal, /or could not be read/);
  });

  test('the refusing classes are named, as the exported constant', () => {
    const listed = LIGHT_REFUSING_SENSITIVE_CLASSES.map((c) => `\`${c}\``);
    assert.ok(doc.includes(listed.join(', ').replace(/, (?=[^,]*$)/, ' and ')));
    assert.match(doc, /LIGHT_REFUSING_SENSITIVE_CLASSES/);
  });
});
