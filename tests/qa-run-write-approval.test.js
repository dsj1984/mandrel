/**
 * An operator can approve a mutating scenario on a read-only QA environment.
 * The sweep asks and the per-scenario helper decides, so the approval only
 * works while both sides name the same input and the same limits.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { assertDocMentions } from './helpers/doc-assert.js';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const read = (rel) =>
  readFileSync(path.join(REPO_ROOT, '.agents', ...rel.split('/')), 'utf8');

const sweep = read('workflows/qa-run.md');
const helper = read('workflows/helpers/qa-run-scenario.md');
const core = read('workflows/helpers/qa-core.md');
const skill = read('skills/stack/qa/qa-harness/SKILL.md');

describe('write approval on a read-only QA environment', () => {
  it('is asked for by name, and only when an operator can answer', () => {
    assertDocMentions(
      sweep,
      /naming the environment .* each\s.*excluded scenario .* wait for an explicit yes/i,
      'the operator must see the target and the scenarios before approving',
    );
    assertDocMentions(
      sweep,
      /With no operator to ask, do not ask: the scenarios stay excluded/i,
      'an unattended sweep must stay read-only',
    );
  });

  it('covers only the confirmed scenarios, environment and session', () => {
    assertDocMentions(
      sweep,
      /covers \*\*only\*\* the scenarios they confirmed, in that environment, .*for this session/i,
      'one yes must not open the rest of the sweep',
    );
  });

  it('reaches the helper, which still blocks without it', () => {
    for (const [doc, name] of [
      [sweep, 'the sweep'],
      [helper, 'the helper'],
    ]) {
      assertDocMentions(
        doc,
        /`writesApproved`/,
        `${name} must name the approval input`,
      );
    }
    assertDocMentions(
      helper,
      /`environment\.allowWrites` is `false` and `writesApproved` is not `true`.*MUST NOT be executed/i,
      'the guard must hold when the approval is absent',
    );
    assertDocMentions(
      helper,
      /without `writesApproved: true` — return `blocked`/i,
      'the closing constraint must state the same condition as the guard',
    );
  });

  it('is reported, so the operator sees what ran under it', () => {
    assertDocMentions(
      sweep,
      /each scenario .*that ran under the operator's \*\*write approval\*\*, by name/i,
      'the sweep report must list the approved scenarios',
    );
  });

  it('is named by the skill and the core, and never lifts exploration', () => {
    for (const [doc, name] of [
      [core, 'qa-core'],
      [skill, 'qa-harness'],
    ]) {
      assertDocMentions(
        doc,
        /operator approved that scenario in-session/i,
        `${name} must allow what the sweep allows`,
      );
    }
    assertDocMentions(
      skill,
      /`\/qa-explore` and `\/qa-assist` have no exception.*no approval gives them one/i,
      'exploratory modes must stay read-only',
    );
  });
});
