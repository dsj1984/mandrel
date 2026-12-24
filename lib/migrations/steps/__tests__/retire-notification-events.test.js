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

/** A config with `github` merged over the required keys. */
const configWith = (github) => ({
  project: {
    paths: { agentRoot: '.agents', docsRoot: 'docs', tempRoot: 'temp' },
  },
  github: { owner: 'o', repo: 'r', operatorHandle: '@o', ...github },
});

function project(base, local) {
  const root = makeTempDir('retire-notification-events-');
  roots.push(root);
  const contents = [base, local];
  FILES.forEach((file, i) => {
    if (contents[i]) {
      fs.writeFileSync(path.join(root, file), JSON.stringify(contents[i]));
    }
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

function assertValid(config) {
  const validate = getAgentrcValidator();
  assert.equal(validate(config), true, JSON.stringify(validate.errors));
}

describe('the upgrade step for the retired notification events', () => {
  it('takes the event out of both files, keeps every other value, and runs once', () => {
    const base = configWith({
      coordination: { enabled: false, trustedAuthors: ['alice'] },
      notifications: {
        mentionOperator: true,
        commentEvents: ['story-merged'],
        webhookEvents: ['story-merged', 'coordination', 'operator-message'],
      },
    });
    const local = {
      github: { notifications: { webhookEvents: ['coordination'] } },
    };
    assert.equal(getAgentrcValidator()(base), false);
    const root = project(base, local);

    const lines = upgrade(root);

    const upgraded = readJson(root, FILES[0]);
    assertValid(upgraded);
    assert.deepEqual(
      upgraded,
      configWith({
        notifications: {
          mentionOperator: true,
          commentEvents: ['story-merged'],
          webhookEvents: ['story-merged', 'operator-message'],
        },
      }),
    );
    // Empty means "send nothing"; a missing key would restore the defaults.
    assert.deepEqual(readJson(root, FILES[1]), {
      github: { notifications: { webhookEvents: [] } },
    });
    for (const file of FILES) {
      assert.ok(
        lines.some((l) => l.includes(`removed coordination from ${file} `)),
        lines.join('\n'),
      );
    }

    const before = FILES.map((file) => read(root, file));
    assert.deepEqual(upgrade(root), []);
    assert.deepEqual(
      FILES.map((file) => read(root, file)),
      before,
    );
  });

  it('accepts a config that turned the channel on and names no event list', () => {
    const root = project(configWith({ coordination: { enabled: true } }));
    upgrade(root);
    const upgraded = readJson(root, FILES[0]);
    assertValid(upgraded);
    assert.deepEqual(upgraded, configWith({}));
  });

  it('leaves a list without the event, and a file it cannot read, as they are', () => {
    const root = project(
      configWith({ notifications: { webhookEvents: ['story-merged'] } }),
    );
    fs.writeFileSync(path.join(root, FILES[1]), '{ not json');
    const before = FILES.map((file) => read(root, file));
    assert.deepEqual(upgrade(root), []);
    assert.deepEqual(
      FILES.map((file) => read(root, file)),
      before,
    );
  });
});
