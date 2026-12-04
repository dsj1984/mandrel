import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';

import { retireCodeReviewAutoFixSeverity as step } from '../2.136.0-retire-code-review-autofix-severity.js';

const PROJECT_ROOT = '/consumer';
const BASE = path.join(PROJECT_ROOT, '.agentrc.json');
const LOCAL = path.join(PROJECT_ROOT, '.agentrc.local.json');

/** @param {Record<string, object>} initial path → config */
function makeCtx(initial) {
  const files = new Map(
    Object.entries(initial).map(([p, c]) => [p, JSON.stringify(c, null, 2)]),
  );
  let writes = 0;
  const fs = {
    readFileSync(filePath) {
      if (!files.has(filePath)) {
        const err = new Error(`ENOENT: ${filePath}`);
        err.code = 'ENOENT';
        throw err;
      }
      return files.get(filePath);
    },
    writeFileSync(filePath, contents) {
      writes += 1;
      files.set(filePath, contents);
    },
  };
  return {
    ctx: { projectRoot: PROJECT_ROOT, fs },
    read: (p) => JSON.parse(files.get(p)),
    writes: () => writes,
  };
}

describe('retireCodeReviewAutoFixSeverity', () => {
  it('ships at 2.136.0 naming the retired key', () => {
    assert.equal(step.version, '2.136.0');
    assert.match(step.description, /codeReview\.autoFixSeverity/);
  });

  it('detects nothing without the key or without a config', () => {
    const clean = makeCtx({
      [BASE]: { delivery: { codeReview: { providers: [{ name: 'native' }] } } },
    });
    assert.equal(step.detect(clean.ctx), false);
    assert.equal(step.detect(makeCtx({}).ctx), false);
  });

  it('strips the key from both surfaces, keeping siblings and pruning an emptied block', () => {
    const { ctx, read } = makeCtx({
      [BASE]: {
        delivery: {
          codeReview: {
            providers: [{ name: 'native' }],
            autoFixSeverity: 'high',
          },
        },
      },
      [LOCAL]: { delivery: { codeReview: { autoFixSeverity: 'medium' } } },
    });
    assert.equal(step.detect(ctx), true);
    step.apply(ctx);
    assert.deepEqual(read(BASE), {
      delivery: { codeReview: { providers: [{ name: 'native' }] } },
    });
    assert.deepEqual(read(LOCAL), { delivery: {} });
  });

  it('is idempotent: a second pass detects nothing and writes nothing', () => {
    const { ctx, writes } = makeCtx({
      [BASE]: { delivery: { codeReview: { autoFixSeverity: 'high' } } },
    });
    step.apply(ctx);
    assert.equal(writes(), 1);
    assert.equal(step.detect(ctx), false);
    step.apply(ctx);
    assert.equal(writes(), 1);
  });
});
