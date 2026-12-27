/**
 * plan-critics-workflow.test.js — the /mandrel-plan critic contract in prose:
 * the retired planning-fork helpers stay gone, the gates keep their stop
 * conditions, and an operator's pre-mortem request reaches the critic with no
 * script in between that could decline it.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { assertDocMentions } from './helpers/doc-assert.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const planSource = readAgentsFile('workflows/mandrel-plan.md');
const referenceSource = readAgentsFile('workflows/helpers/plan-reference.md');

function readAgentsFile(relativePath) {
  return fs.readFileSync(path.join(REPO_ROOT, '.agents', relativePath), 'utf8');
}

function section(headingPattern, source = planSource) {
  return (
    source.match(
      new RegExp(`${headingPattern}[\\s\\S]*?(?=\\n#{2,3} )`),
    )?.[0] ?? ''
  );
}

describe('/mandrel-plan critic workflow — retired helper surface stays gone', () => {
  it('uses plan.md as the sole planning workflow source', () => {
    assertDocMentions(
      planSource,
      /Single planning path/i,
      'plan.md is the sole planning workflow',
    );
    assertDocMentions(
      planSource,
      /no Epic\/Story router/i,
      'the Epic/Story planning fork is retired',
    );
  });

  it('does not reference deleted planning-fork helper files', () => {
    for (const deleted of [
      'helpers/plan-epic.md',
      'helpers/plan-story.md',
      'helpers/split-triage-gate.md',
      'helpers/plan-epic-reference.md',
    ]) {
      assert.doesNotMatch(planSource, new RegExp(deleted.replace('.', '\\.')));
    }
  });

  it('does not resurrect the retired epic-scoped critic sub-agents', () => {
    assert.doesNotMatch(planSource, /epic-plan-premortem/);
    assert.doesNotMatch(planSource, /epic-plan-consolidate/);
  });
});

describe('/mandrel-plan critic workflow — the pre-mortem is operator-invoked, not a spine step (Story #5312)', () => {
  it('carries no step 2.5 and spawns the critic only on the operator request', () => {
    assert.doesNotMatch(planSource, /### 2\.5/);
    assertDocMentions(
      planSource,
      /pre-mortem.*only when the operator asks for it, spawn one fresh `general-purpose` sub-agent on the draft files/i,
      'the request spawns the critic directly',
    );
  });

  it('puts no script between the request and the spawn', () => {
    const premortem = section('## The pre-mortem critic', referenceSource);
    assertDocMentions(
      premortem,
      /spawn it, whatever the plan contains/i,
      'nothing in the plan can decline the request',
    );
    assert.match(premortem, /`subagent_type: general-purpose`/);
    assert.doesNotMatch(premortem, /\.agents\/scripts\//);
    for (const source of [planSource, referenceSource]) {
      assert.doesNotMatch(source, /plan-critics|dispatch: (?:true|false)/);
    }
  });

  it('gives the critic its whole charter: inputs, blindness, read-only limit, fields', () => {
    const premortem = section('## The pre-mortem critic', referenceSource);
    assertDocMentions(
      premortem,
      /Leave out the authoring transcript/i,
      'the maker keeps its case to itself',
    );
    const charter = premortem.match(/(?:^>.*\n)+/m)?.[0].replace(/^> ?/gm, '');
    assert.ok(charter, 'the charter is one block to paste');
    assert.match(charter, /`stories\.json`/);
    assert.match(charter, /`techspec\.md`/);
    assertDocMentions(
      charter,
      /Do not look for the planner's reasoning/i,
      'the critic does not go looking for the case either',
    );
    assertDocMentions(
      charter,
      /Only read and report: edit, create or persist nothing/i,
      'no harness scope enforces read-only, so the charter must',
    );
    assert.deepEqual(
      [...charter.matchAll(/^- `(\w+)` — /gm)].map(([, field]) => field),
      ['severity', 'target', 'finding', 'remedy'],
    );
  });

  it('Gate #1 stops only for a HITL unknown or a duplicate, with the offers on one advisory line (Story #5427)', () => {
    const interrogate = section('### 1\\. Interrogate');
    assert.match(interrogate, /\*\*Gate #1\*\*/);
    assert.match(interrogate, /STOP only when/);
    assert.match(interrogate, /sharpened plan intent/);
    assert.match(interrogate, /HITL unknown/);
    assert.match(interrogate, /\*\*one advisory line\*\*/);
    assert.doesNotMatch(interrogate, /deliverLightSuggestion/);
    assert.doesNotMatch(planSource, /lite route/);
  });

  it('has the agent report a duplicate check that did not run', () => {
    const interrogate = section('### 1\\. Interrogate');
    assertDocMentions(
      interrogate,
      /`duplicateCheckError`.*tell the operator the duplicate check did not run/i,
      'a failed listing is said out loud',
    );
  });
});

describe('/mandrel-plan critic workflow — persist no longer evaluates critics', () => {
  const persistSource = fs.readFileSync(
    path.join(
      REPO_ROOT,
      '.agents',
      'scripts',
      'lib',
      'orchestration',
      'plan-persist',
      'run-plan-persist.js',
    ),
    'utf8',
  );

  it('has no evaluatePlanCritics call left in the persist pipeline', () => {
    assert.doesNotMatch(persistSource, /evaluatePlanCritics/);
  });

  it('stops at gate #2 on a review request before plan-persist writes, with no flag', () => {
    const persist = section('### 3\\. Persist');
    assert.match(persist, /\*\*Gate #2\*\*/);
    assertDocMentions(
      persist,
      /the operator asked to review: stop here/i,
      'a review request stops the agent before the command',
    );
    assert.doesNotMatch(planSource, /--force-review/);
    assertDocMentions(
      persist,
      /before persist/i,
      'Gate #2 runs before persist',
    );
    assert.match(persist, /node \.agents\/scripts\/plan-persist\.js/);
  });
});
