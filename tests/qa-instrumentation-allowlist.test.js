import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  filterConsoleMessages,
  isAllowlisted,
} from '../.agents/scripts/lib/qa/console-allowlist.js';

/**
 * Console-allowlist instrumentation filter.
 *
 * The QA harness captures per-surface console messages and turns
 * non-allowlisted console errors into ledger items while suppressing
 * benign noise matched by `qa.consoleAllowlist`. These tests pin the two
 * load-bearing behaviours:
 *
 *   1. a console error not matched by any allowlist pattern → an item;
 *   2. a console message matched by an allowlist pattern → suppressed.
 */

describe('isAllowlisted', () => {
  it('matches a message text against any substring pattern', () => {
    assert.equal(
      isAllowlisted('ResizeObserver loop limit exceeded', [
        'ResizeObserver loop limit exceeded',
      ]),
      true,
    );
  });

  it('matches on a partial substring, not just full equality', () => {
    assert.equal(
      isAllowlisted('Download the React DevTools for a better experience', [
        'React DevTools',
      ]),
      true,
    );
  });

  it('returns false when no pattern matches', () => {
    assert.equal(
      isAllowlisted('Uncaught TypeError: x is not a function', [
        'ResizeObserver',
      ]),
      false,
    );
  });

  it('treats an empty or absent allowlist as no suppression', () => {
    assert.equal(isAllowlisted('anything', []), false);
    assert.equal(isAllowlisted('anything', undefined), false);
  });

  it('ignores blank patterns so they never swallow every error', () => {
    assert.equal(isAllowlisted('a real error', ['', '   ']), false);
  });
});

describe('filterConsoleMessages — non-allowlisted error becomes an item', () => {
  it('emits exactly one item for a console error with no allowlist match', () => {
    const items = filterConsoleMessages(
      [{ level: 'error', text: 'TypeError: foo is null\n  at a.js:1' }],
      ['ResizeObserver'],
      { coverage: 'dashboard' },
    );

    assert.deepEqual(items, [
      {
        class: 'product-bug',
        severity: 'medium',
        coverage: 'dashboard',
        title: 'TypeError: foo is null',
        evidence: 'TypeError: foo is null\n  at a.js:1',
        missingTest: null,
      },
    ]);
  });

  it('records what the caller says over the defaults', () => {
    const [item] = filterConsoleMessages([{ level: 'error', text: 'x' }], [], {
      class: 'tooling-dx',
      severity: 'low',
      environment: 'staging',
    });
    assert.equal(item.class, 'tooling-dx');
    assert.equal(item.severity, 'low');
    assert.equal(item.environment, 'staging');
    assert.equal(item.coverage, 'unknown');
  });

  it('escalates a severe-level message and keeps capture order', () => {
    const items = filterConsoleMessages([
      { level: 'error', text: 'first failure' },
      { type: 'severe', message: 'second failure' },
    ]);
    assert.deepEqual(
      items.map((i) => i.evidence),
      ['first failure', 'second failure'],
    );
  });

  it('keeps an error that carries no text', () => {
    const [item] = filterConsoleMessages([{ level: 'error', text: ' ' }]);
    assert.equal(item.title, 'Console error with no text');
  });

  it('never escalates non-error levels', () => {
    const messages = [
      { level: 'log', text: 'just a log line' },
      { level: 'info', text: 'informational' },
      { level: 'warning', text: 'a warning, not an error' },
    ];

    assert.deepEqual(filterConsoleMessages(messages, []), []);
  });
});

describe('filterConsoleMessages — allowlisted message is suppressed', () => {
  it('produces nothing for an error matched by an allowlist pattern', () => {
    const messages = [
      { level: 'error', text: 'ResizeObserver loop limit exceeded' },
    ];

    assert.deepEqual(
      filterConsoleMessages(messages, ['ResizeObserver loop limit exceeded']),
      [],
    );
  });

  it('suppresses only the allowlisted error and keeps the rest', () => {
    const items = filterConsoleMessages(
      [
        { level: 'error', text: 'ResizeObserver loop limit exceeded' },
        { level: 'error', text: 'Uncaught ReferenceError: bar is not defined' },
      ],
      ['ResizeObserver loop limit exceeded'],
      { coverage: 'checkout' },
    );

    assert.equal(items.length, 1);
    assert.equal(items[0].title, 'Uncaught ReferenceError: bar is not defined');
    assert.equal(items[0].coverage, 'checkout');
  });
});

describe('filterConsoleMessages — defensive input handling', () => {
  it('returns an empty array for a non-array input', () => {
    assert.deepEqual(filterConsoleMessages(null), []);
    assert.deepEqual(filterConsoleMessages(undefined), []);
  });

  it('ignores an entry it cannot read a level from', () => {
    assert.deepEqual(filterConsoleMessages([null, 'text', {}]), []);
  });

  it('is deterministic across repeated runs over the same input', () => {
    const messages = [
      { level: 'error', text: 'error A' },
      { level: 'error', text: 'benign B' },
      { level: 'error', text: 'error C' },
    ];
    const allowlist = ['benign B'];

    const first = filterConsoleMessages(messages, allowlist);
    const second = filterConsoleMessages(messages, allowlist);

    assert.deepEqual(first, second);
    assert.deepEqual(
      first.map((i) => i.title),
      ['error A', 'error C'],
    );
  });
});
