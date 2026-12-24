import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { beforeEach, describe, it } from 'node:test';

import {
  MAX_LEDGER_BYTES,
  rotateIfNeeded,
} from '../../../.agents/scripts/lib/observability/metrics-ledger.js';
import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';

describe('rotateIfNeeded', () => {
  let file;
  beforeEach(() => {
    file = path.join(makeTempDir('metrics-ledger-'), 'ledger.ndjson');
  });

  it('caps a ledger at 1 MiB', () => {
    assert.equal(MAX_LEDGER_BYTES, 1024 * 1024);
  });

  it('does nothing when there is no ledger yet', async () => {
    assert.equal(await rotateIfNeeded(file, 10, 5), false);
  });

  it('keeps the ledger while the append still fits', async () => {
    await fs.writeFile(file, '12345');
    assert.equal(await rotateIfNeeded(file, 5, 10), false);
    assert.equal(await fs.readFile(file, 'utf8'), '12345');
  });

  it('rolls the ledger over, replacing the earlier generation', async () => {
    await fs.writeFile(file, '123456');
    await fs.writeFile(`${file}.1`, 'older');
    assert.equal(await rotateIfNeeded(file, 5, 10), true);
    assert.equal(await fs.readFile(`${file}.1`, 'utf8'), '123456');
    await assert.rejects(fs.stat(file), { code: 'ENOENT' });
  });
});
