// The dispatch record on a real filesystem.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  readRecord,
  removeRecord,
  writeRecord,
} from '../../../.agents/scripts/lib/dispatch/record.js';
import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';

const configIn = (tempRoot) => ({ project: { paths: { tempRoot } } });

describe('dispatch record', () => {
  it('AC-3: writes, reads, removes, reads null, and removes again without error', () => {
    const config = configIn(makeTempDir('dispatch-record-'));
    const record = {
      storyId: 7,
      environment: 'local',
      pid: 42,
      startedAt: 'now',
    };
    const file = writeRecord(record, { config });
    assert.equal(path.basename(file), 'story-7.json');
    assert.deepEqual(readRecord(7, { config }), record);
    removeRecord(7, { config });
    assert.equal(readRecord(7, { config }), null);
    assert.doesNotThrow(() => removeRecord(7, { config }));
  });

  it('leaves no temporary file beside the record', () => {
    const tempRoot = makeTempDir('dispatch-record-');
    const config = configIn(tempRoot);
    writeRecord({ storyId: 8, environment: 'local' }, { config });
    assert.deepEqual(fs.readdirSync(path.join(tempRoot, 'dispatch')), [
      'story-8.json',
    ]);
  });
});
