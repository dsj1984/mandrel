/** review-render: the review summary and the dry-run plan on sparse state. */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  renderAnswerSummary,
  renderDryRunPlan,
} from '../../../.agents/scripts/lib/bootstrap/review-render.js';

describe('renderDryRunPlan', () => {
  it('renders placeholders when nothing was answered', () => {
    const text = renderDryRunPlan({});
    assert.match(text, /owner {12}\(none\)/);
    assert.match(text, /repo {13}\(none\)/);
    assert.match(text, /project number {3}\(skip\)/);
    assert.match(text, /git init {9}yes/);
    assert.match(text, /Flags\n {2}\(none\)$/);
  });

  it('lists boolean and valued flags', () => {
    const text = renderDryRunPlan({
      flags: { 'dry-run': true, repo: 'w' },
      gitInitialized: true,
    });
    assert.match(text, /dry-run, repo=w$/);
    assert.match(text, /git init {9}no/);
  });
});

describe('renderAnswerSummary', () => {
  it('flags a folder that still needs git init', () => {
    const text = renderAnswerSummary(
      { owner: 'a', repo: 'r', baseBranch: 'main' },
      { newRepo: false, newProject: false },
      { name: '(skip)', number: '(skip)' },
      false,
      'private',
    );
    assert.match(text, /Local git {8}will be initialized/);
    assert.match(text, /Username\/handle {2}\(none\)/);
  });
});
