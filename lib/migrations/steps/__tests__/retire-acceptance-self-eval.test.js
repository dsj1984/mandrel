import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';

import { validateOrchestrationConfig } from '../../../../.agents/scripts/lib/config/validate-orchestration.js';
import { retireAcceptanceSelfEval as step } from '../2.148.0-retire-acceptance-self-eval.js';

const ROOT = '/consumer';
const BASE = path.join(ROOT, '.agentrc.json');
const LOCAL = path.join(ROOT, '.agentrc.local.json');

function makeCtx(initial) {
  const files = new Map(
    Object.entries(initial).map(([p, c]) => [p, JSON.stringify(c)]),
  );
  const lines = [];
  const fs = {
    readFileSync(file) {
      if (!files.has(file)) throw new Error(`ENOENT: ${file}`);
      return files.get(file);
    },
    writeFileSync: (file, contents) => files.set(file, contents),
  };
  return {
    ctx: { projectRoot: ROOT, fs, log: (line) => lines.push(line) },
    read: (p) => JSON.parse(files.get(p)),
    lines,
  };
}

describe('retireAcceptanceSelfEval', () => {
  it('ships at 2.148.0 and detects nothing on a clean config', () => {
    assert.equal(step.version, '2.148.0');
    const clean = makeCtx({ [BASE]: { delivery: { codeReview: {} } } });
    assert.equal(step.detect(clean.ctx), false);
    assert.equal(step.detect(makeCtx({}).ctx), false);
  });

  it('moves maxRounds, strips the rest, reports each, and leaves a valid config', () => {
    const h = makeCtx({
      [BASE]: {
        project: {
          paths: { agentRoot: '.agents', docsRoot: 'docs', tempRoot: 'temp' },
        },
        github: { owner: 'o', repo: 'r', operatorHandle: '@o' },
        delivery: {
          acceptanceEval: { maxRounds: 3 },
          codeReview: { onNoVerdict: 'block' },
          routing: {
            ceremonyProfile: 'strict',
            agentModels: { 'acceptance-critic': 'opus', auditor: 'sonnet' },
          },
        },
      },
    });
    assert.equal(step.detect(h.ctx), true);
    step.apply(h.ctx);
    const upgraded = h.read(BASE);
    assert.deepEqual(upgraded.delivery, {
      codeReview: { onNoVerdict: 'block', maxRounds: 3 },
      routing: { agentModels: { auditor: 'sonnet' } },
    });
    validateOrchestrationConfig(upgraded);
    assert.deepEqual(h.lines, [
      '  moved .agentrc.json delivery.acceptanceEval.maxRounds = 3 to delivery.codeReview.maxRounds',
      '  removed .agentrc.json delivery.routing.ceremonyProfile = "strict"; covered by the new default: a fresh reviewer judges every Story',
      '  removed .agentrc.json delivery.routing.agentModels.acceptance-critic; the role is gone',
    ]);
  });

  it('covers the local overlay, prunes what it emptied, and is idempotent', () => {
    const h = makeCtx({
      [BASE]: { delivery: { acceptanceEval: {} } },
      [LOCAL]: {
        delivery: {
          acceptanceEval: { maxRounds: 0 },
          routing: { ceremonyProfile: 'minimal' },
        },
      },
    });
    step.apply(h.ctx);
    assert.deepEqual(h.read(BASE), { delivery: {} });
    assert.deepEqual(h.read(LOCAL), {
      delivery: { codeReview: { maxRounds: 0 } },
    });
    assert.match(h.lines.at(-1), /"minimal"; behaviour change/);
    const logged = h.lines.length;
    assert.equal(step.detect(h.ctx), false);
    step.apply(h.ctx);
    assert.equal(h.lines.length, logged);
  });

  it('keeps a delivery.codeReview.maxRounds that is already set', () => {
    const h = makeCtx({
      [BASE]: {
        delivery: {
          acceptanceEval: { maxRounds: 5 },
          codeReview: { maxRounds: 1 },
        },
      },
    });
    step.apply(h.ctx);
    assert.deepEqual(h.read(BASE), {
      delivery: { codeReview: { maxRounds: 1 } },
    });
    assert.match(h.lines[0], /delivery\.codeReview\.maxRounds = 1 already set/);
  });
});
