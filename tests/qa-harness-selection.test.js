import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  listSelectable,
  parseTagExpression,
  resolveSelection,
} from '../.agents/scripts/lib/qa/resolve-selection.js';
import { makeTempDir } from '../.agents/scripts/lib/test-temp.js';

/**
 * Scenario-selection resolver for the agent-driven QA harness.
 *
 * The harness is invoked with a single selector (feature id, tag expression,
 * or domain) that scopes a sweep to a concrete set of `.feature` scenarios
 * under the project's feature folders. The resolver is deterministic: the
 * same selector against the same tree must produce the identical scenario
 * set on every run, sorted by (file, line).
 */

/**
 * Build a small but representative feature tree under a temp `featureRoot`:
 *
 *   <root>/login.feature                 — domain-less, @smoke / @wip
 *   <root>/billing/checkout.feature      — domain "billing", @smoke / @regression
 *   <root>/billing/invoice.feature       — domain "billing", @regression
 *   <root>/admin/users.feature           — domain "admin", @admin
 */
function mkTree() {
  const root = makeTempDir('qa-selection-');
  mkdirSync(path.join(root, 'billing'), { recursive: true });
  mkdirSync(path.join(root, 'admin'), { recursive: true });

  writeFileSync(
    path.join(root, 'login.feature'),
    [
      'Feature: Login',
      '',
      '  @smoke',
      '  Scenario: Sign in with valid credentials',
      '    Given a registered user',
      '    When they sign in',
      '    Then the dashboard appears',
      '',
      '  @wip',
      '  Scenario: Sign in with SSO',
      '    Given an SSO user',
      '    When they sign in via the provider',
      '    Then the dashboard appears',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    path.join(root, 'billing', 'checkout.feature'),
    [
      'Feature: Checkout',
      '',
      '  @smoke @regression',
      '  Scenario: Complete a purchase',
      '    Given a cart with one item',
      '    When the user checks out',
      '    Then a receipt is shown',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    path.join(root, 'billing', 'invoice.feature'),
    [
      'Feature: Invoice',
      '',
      '  @regression',
      '  Scenario: Download an invoice',
      '    Given a completed order',
      '    When the user opens billing history',
      '    Then the invoice downloads',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    path.join(root, 'admin', 'users.feature'),
    [
      'Feature: User administration',
      '',
      '  @admin',
      '  Scenario: Promote a user to admin',
      '    Given an admin operator',
      '    When they promote a user',
      '    Then the user has the admin role',
    ].join('\n'),
    'utf8',
  );

  return {
    root,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

describe('parseTagExpression — boolean grammar', () => {
  it('matches a single tag atom case-insensitively', () => {
    const pred = parseTagExpression('@Smoke');
    assert.equal(pred(new Set(['@smoke'])), true);
    assert.equal(pred(new Set(['@regression'])), false);
  });

  it('evaluates and / or / not with parentheses', () => {
    const pred = parseTagExpression('@smoke and not @wip');
    assert.equal(pred(new Set(['@smoke'])), true);
    assert.equal(pred(new Set(['@smoke', '@wip'])), false);

    const grouped = parseTagExpression('(@smoke or @regression) and not @wip');
    assert.equal(grouped(new Set(['@regression'])), true);
    assert.equal(grouped(new Set(['@regression', '@wip'])), false);
  });

  it('throws on a malformed expression', () => {
    assert.throws(() => parseTagExpression(''));
    assert.throws(() => parseTagExpression('@smoke and'));
    assert.throws(() => parseTagExpression('(@smoke'));
  });
});

/** Select under `root` alone, with ids and errors relative to `root`. */
function select(root, selector) {
  return resolveSelection({ featureRoots: [root], repoRoot: root, selector });
}

const titlesOf = (scenarios) => scenarios.map((s) => s.scenarioTitle);
const filesOf = (scenarios) => [...new Set(scenarios.map((s) => s.file))];

/** Two apps, each with its own feature folder, in one repository. */
function mkApps() {
  const repoRoot = makeTempDir('qa-selection-apps-');
  const write = (rel, title, tag) => {
    const file = path.join(repoRoot, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(
      file,
      `Feature: F\n\n  ${tag}\n  Scenario: ${title}\n    Then it shows\n`,
      'utf8',
    );
  };
  write('apps/web/features/login.feature', 'Web login', '@smoke');
  write('apps/web/features/billing/pay.feature', 'Web pay', '@web');
  write('apps/admin/features/login.feature', 'Admin login', '@smoke');
  write('apps/admin/features/billing/refund.feature', 'Refund', '@admin');
  const featureRoots = ['apps/web/features', 'apps/admin/features'].map((r) =>
    path.join(repoRoot, r),
  );
  return { repoRoot, featureRoots };
}

describe('resolveSelection — feature id', () => {
  it('resolves a bare basename id to the matching .feature file', () => {
    const { root, cleanup } = mkTree();
    try {
      const scenarios = select(root, 'feature:login');
      assert.deepEqual(filesOf(scenarios), [path.join(root, 'login.feature')]);
      assert.deepEqual(titlesOf(scenarios), [
        'Sign in with valid credentials',
        'Sign in with SSO',
      ]);
    } finally {
      cleanup();
    }
  });

  it('resolves a folder-relative path id (with or without extension, any case)', () => {
    const { root, cleanup } = mkTree();
    try {
      const withExt = select(root, 'feature:billing/checkout.feature');
      const noExt = select(root, 'feature:Billing/Checkout');
      assert.deepEqual(withExt, noExt);
      assert.deepEqual(filesOf(withExt), [
        path.join(root, 'billing', 'checkout.feature'),
      ]);
    } finally {
      cleanup();
    }
  });

  it('throws when no feature matches the id', () => {
    const { root, cleanup } = mkTree();
    try {
      assert.throws(
        () => select(root, 'feature:nonexistent'),
        /no scenarios matched "feature:nonexistent"/,
      );
    } finally {
      cleanup();
    }
  });
});

describe('resolveSelection — tag expression', () => {
  it('resolves a tag expression to the satisfying scenario set', () => {
    const { root, cleanup } = mkTree();
    try {
      // login "valid credentials" (@smoke) + checkout (@smoke @regression);
      // login SSO is @wip → excluded.
      assert.deepEqual(titlesOf(select(root, 'tag:@smoke and not @wip')), [
        'Complete a purchase',
        'Sign in with valid credentials',
      ]);
    } finally {
      cleanup();
    }
  });

  it('resolves a disjunction across domains', () => {
    const { root, cleanup } = mkTree();
    try {
      const scenarios = select(root, 'tag:@admin or @wip');
      assert.deepEqual(titlesOf(scenarios), [
        'Promote a user to admin',
        'Sign in with SSO',
      ]);
      assert.equal(filesOf(scenarios).length, 2);
    } finally {
      cleanup();
    }
  });

  it('throws when no scenario carries the tag', () => {
    const { root, cleanup } = mkTree();
    try {
      assert.throws(() => select(root, 'tag:@nope'), /no scenarios matched/);
    } finally {
      cleanup();
    }
  });
});

describe('resolveSelection — domain', () => {
  it('resolves a domain to every scenario under that subdirectory', () => {
    const { root, cleanup } = mkTree();
    try {
      assert.deepEqual(titlesOf(select(root, 'domain:billing')), [
        'Complete a purchase',
        'Download an invoice',
      ]);
    } finally {
      cleanup();
    }
  });

  it('does not match a sibling domain that shares a prefix', () => {
    const { root, cleanup } = mkTree();
    try {
      mkdirSync(path.join(root, 'billing-archive'), { recursive: true });
      writeFileSync(
        path.join(root, 'billing-archive', 'old.feature'),
        [
          'Feature: Archive',
          '',
          '  Scenario: View archive',
          '    Then it shows',
        ].join('\n'),
        'utf8',
      );
      const files = filesOf(select(root, 'domain:billing/'));
      assert.ok(files.every((f) => !f.includes('billing-archive')));
      assert.equal(files.length, 2);
    } finally {
      cleanup();
    }
  });

  it('throws when a domain has no scenarios', () => {
    const { root, cleanup } = mkTree();
    try {
      assert.throws(
        () => select(root, 'domain:no-such-domain'),
        /no scenarios matched "domain:no-such-domain"/,
      );
    } finally {
      cleanup();
    }
  });
});

describe('resolveSelection — several feature folders', () => {
  it('finds a domain and a tag in every folder, in a stable order', () => {
    const { repoRoot, featureRoots } = mkApps();
    const inBoth = (selector, roots) =>
      titlesOf(resolveSelection({ featureRoots: roots, repoRoot, selector }));
    for (const roots of [featureRoots, featureRoots.toReversed()]) {
      assert.deepEqual(inBoth('domain:billing', roots), ['Refund', 'Web pay']);
      assert.deepEqual(inBoth('tag:@smoke', roots), [
        'Admin login',
        'Web login',
      ]);
    }
  });

  it('names both folders when an id matches in two of them', () => {
    const { repoRoot, featureRoots } = mkApps();
    assert.throws(
      () =>
        resolveSelection({ featureRoots, repoRoot, selector: 'feature:login' }),
      (err) => {
        assert.match(err.message, /ambiguous/);
        assert.match(err.message, /apps\/admin\/features\/login\.feature/);
        assert.match(err.message, /apps\/web\/features\/login\.feature/);
        return true;
      },
    );
  });

  it('accepts the repo-relative path the error names', () => {
    const { repoRoot, featureRoots } = mkApps();
    const selector = 'feature:apps/web/features/login.feature';
    assert.deepEqual(
      titlesOf(resolveSelection({ featureRoots, repoRoot, selector })),
      ['Web login'],
    );
  });

  it('returns a scenario once when one folder sits inside another', () => {
    const { repoRoot, featureRoots } = mkApps();
    const nested = [featureRoots[0], path.join(featureRoots[0], 'billing')];
    assert.deepEqual(
      titlesOf(
        resolveSelection({
          featureRoots: nested,
          repoRoot,
          selector: 'tag:@web',
        }),
      ),
      ['Web pay'],
    );
  });
});

describe('listSelectable', () => {
  it('lists features, domains and tags across every folder, sorted', () => {
    const { repoRoot, featureRoots } = mkApps();
    assert.deepEqual(listSelectable({ featureRoots, repoRoot }), {
      features: [
        'apps/admin/features/billing/refund.feature',
        'apps/admin/features/login.feature',
        'apps/web/features/billing/pay.feature',
        'apps/web/features/login.feature',
      ],
      domains: ['billing'],
      tags: ['@admin', '@smoke', '@web'],
    });
  });
});

describe('resolveSelection — guards', () => {
  it('throws on anything that is not one of the three selector kinds', () => {
    for (const selector of ['login', 'mystery:x', 'feature:', 'domain:  ']) {
      assert.throws(() => select('/nowhere', selector), /is not a selector/);
    }
  });
});
