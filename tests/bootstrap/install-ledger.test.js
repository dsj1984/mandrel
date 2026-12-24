import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  buildLedgerRecord,
  hashFile,
  LEDGER_RELATIVE_PATH,
  LEDGER_SCHEMA_VERSION,
  readInstallLedger,
  writeInstallLedger,
} from '../../.agents/scripts/lib/bootstrap/install-ledger.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';

const ledgerPath = (root) => path.join(root, LEDGER_RELATIVE_PATH);

const record = () =>
  buildLedgerRecord({
    entries: [
      {
        phaseGroup: 'core',
        target: '.gitignore',
        action: 'append',
        reversible: true,
      },
    ],
    approvedGroups: ['core'],
    appliedAt: '2026-10-21T00:00:00.000Z',
  });

describe('install ledger', () => {
  it('round-trips a written ledger and leaves no tmp sibling behind', () => {
    const root = makeTempDir('ledger-');
    const result = writeInstallLedger(root, record());
    assert.equal(result.path, ledgerPath(root));
    assert.deepEqual(readInstallLedger(root), record());
    assert.deepEqual(fs.readdirSync(path.join(root, '.agents')), [
      '.install-manifest.json',
    ]);
  });

  it('records the hash of a file the install wrote, at the same schema', () => {
    const root = makeTempDir('ledger-');
    const file = path.join(root, 'a.json');
    fs.writeFileSync(file, '{}\n');
    const entry = (target) => ({
      phaseGroup: 'core',
      target,
      action: 'create',
      reversible: true,
    });
    const { schemaVersion, entries } = buildLedgerRecord({
      entries: [entry('a.json'), entry('b.json')],
      approvedGroups: ['core'],
      installedHashes: { 'a.json': hashFile(file) },
    });
    assert.equal(schemaVersion, 2);
    assert.equal(LEDGER_SCHEMA_VERSION, 2);
    assert.match(entries[0].installedHash, /^sha256:[0-9a-f]{64}$/);
    assert.equal(Object.hasOwn(entries[1], 'installedHash'), false);
    fs.writeFileSync(file, '{ }\n');
    assert.notEqual(hashFile(file), entries[0].installedHash);
  });

  it('reads an absent ledger as null', () => {
    assert.equal(readInstallLedger(makeTempDir('ledger-')), null);
  });

  it('throws InstallLedgerCorruptError naming the file on a truncated ledger', () => {
    const root = makeTempDir('ledger-');
    writeInstallLedger(root, record());
    const target = ledgerPath(root);
    const full = fs.readFileSync(target, 'utf8');
    fs.writeFileSync(target, full.slice(0, full.length / 2));
    assert.throws(
      () => readInstallLedger(root),
      (err) =>
        err.name === 'InstallLedgerCorruptError' &&
        err.path === target &&
        err.message.includes(target),
    );
  });
});
