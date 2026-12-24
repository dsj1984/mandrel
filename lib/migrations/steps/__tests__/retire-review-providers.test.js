/**
 * The step, run the way an upgrade runs it: over a real project directory,
 * with the shipped registry and retired-key list.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { getAgentrcValidator } from '../../../../.agents/scripts/lib/config-schema.js';
import { makeTempDir } from '../../../../.agents/scripts/lib/test-temp.js';
import { applyPending } from '../../pending.js';

const FILES = ['.agentrc.json', '.agentrc.local.json'];

const roots = [];
after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

const pinning = (providers, rest = {}) => ({
  delivery: { codeReview: { providers, ...rest } },
});

/** A config that validates apart from what `delivery` holds. */
const configWith = (delivery) => ({
  project: {
    paths: { agentRoot: '.agents', docsRoot: 'docs', tempRoot: 'temp' },
  },
  ...delivery,
});

function project(...contents) {
  const root = makeTempDir('retire-review-providers-');
  roots.push(root);
  contents.forEach((config, i) => {
    fs.writeFileSync(path.join(root, FILES[i]), JSON.stringify(config));
  });
  return root;
}

/** One upgrade; the lines it printed. */
function upgrade(root) {
  const lines = [];
  applyPending({ projectRoot: root, log: (line) => lines.push(line) });
  return lines;
}

const read = (root, file) => fs.readFileSync(path.join(root, file), 'utf8');
const readJson = (root, file) => JSON.parse(read(root, file));
const accepts = (config) => getAgentrcValidator()(config);

const CODEX = {
  name: 'codex',
  scopes: ['story'],
  optional: true,
  when: { labelAny: ['risk::high'] },
};

describe('the upgrade step for the removed review providers', () => {
  it('drops the removed entries from both files, keeps the others as they are, and runs once', () => {
    const base = configWith(
      pinning(
        [
          { name: 'native' },
          CODEX,
          { name: 'security-review', optional: true },
          { name: 'ultrareview', manualPrompt: true },
          { name: 'code-review', manualPrompt: true },
          { name: 'llm-review' },
        ],
        { maxRounds: 3 },
      ),
    );
    assert.equal(accepts(base), false);
    const root = project(
      base,
      pinning([{ name: 'native' }, { name: 'code-review' }]),
    );

    const lines = upgrade(root);

    const upgraded = readJson(root, FILES[0]);
    assert.equal(accepts(upgraded), true);
    assert.deepEqual(
      upgraded,
      configWith(pinning([CODEX, { name: 'llm-review' }], { maxRounds: 3 })),
    );
    assert.deepEqual(
      readJson(root, FILES[1]),
      pinning([{ name: 'code-review' }]),
    );
    const printed = lines.join('\n');
    for (const name of ['native', 'security-review', 'ultrareview']) {
      assert.match(
        printed,
        new RegExp(`\\.agentrc\\.json .*removed \\{"name":"${name}"`),
      );
    }
    assert.match(
      printed,
      /\.agentrc\.local\.json .*removed \{"name":"native"\}/,
    );

    const before = FILES.map((file) => read(root, file));
    assert.deepEqual(upgrade(root), []);
    assert.deepEqual(
      FILES.map((file) => read(root, file)),
      before,
    );
  });

  it('removes the key when no entry is left, and says the default applies', () => {
    const root = project(
      configWith(pinning([{ name: 'native' }], { onNoVerdict: 'block' })),
      pinning([{ name: 'security-review' }]),
    );
    const lines = upgrade(root);
    const upgraded = readJson(root, FILES[0]);
    assert.equal(accepts(upgraded), true);
    assert.deepEqual(upgraded.delivery.codeReview, { onNoVerdict: 'block' });
    assert.deepEqual(readJson(root, FILES[1]), {
      delivery: { codeReview: {} },
    });
    assert.equal(
      lines.filter((l) => /the default model review applies/.test(l)).length,
      2,
    );
  });

  it('keeps an entry whose manualPrompt was off, without the flag', () => {
    const root = project(
      configWith(pinning([{ ...CODEX, manualPrompt: false }])),
    );
    const lines = upgrade(root);
    assert.deepEqual(readJson(root, FILES[0]), configWith(pinning([CODEX])));
    assert.match(
      lines.join('\n'),
      /removed the manualPrompt flag from "codex"/,
    );
    assert.deepEqual(upgrade(root), []);
  });

  it('leaves a config without such an entry byte-identical', () => {
    for (const config of [
      configWith({}),
      configWith(pinning([CODEX])),
      configWith(pinning([])),
    ]) {
      const root = project(config);
      const before = read(root, FILES[0]);
      assert.deepEqual(upgrade(root), []);
      assert.equal(read(root, FILES[0]), before);
    }
  });
});
