import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { resolveDeliveryHost } from '../../../.agents/scripts/lib/config/delivery-host.js';

describe('resolveDeliveryHost — precedence', () => {
  it('reads CLAUDECODE=1 as the claude host', () => {
    assert.deepEqual(resolveDeliveryHost({ env: { CLAUDECODE: '1' } }), {
      host: 'claude',
      source: 'CLAUDECODE',
    });
  });

  it('lets an explicit MANDREL_HOST beat CLAUDECODE=1', () => {
    const env = { CLAUDECODE: '1', MANDREL_HOST: 'codex' };
    assert.deepEqual(resolveDeliveryHost({ env }), {
      host: 'codex',
      source: 'MANDREL_HOST',
    });
  });

  it('lets --host beat MANDREL_HOST, in both flag spellings', () => {
    const env = { CLAUDECODE: '1', MANDREL_HOST: 'codex' };
    for (const argv of [
      ['--story', '9', '--host', 'claude'],
      ['--host=claude'],
    ]) {
      assert.deepEqual(resolveDeliveryHost({ argv, env }), {
        host: 'claude',
        source: '--host',
      });
    }
  });

  it('returns no host without a signal, and for CLAUDECODE other than 1', () => {
    for (const env of [{}, { CLAUDECODE: '0' }, { MANDREL_HOST: '' }]) {
      assert.deepEqual(resolveDeliveryHost({ env }), {
        host: null,
        source: null,
      });
    }
  });

  it('rejects an unrecognised value, naming the accepted ones', () => {
    assert.throws(
      () => resolveDeliveryHost({ env: { MANDREL_HOST: 'cursor' } }),
      /MANDREL_HOST must be one of claude, codex \(got "cursor"\)/,
    );
    assert.throws(
      () => resolveDeliveryHost({ argv: ['--host'], env: {} }),
      /--host must be one of claude, codex/,
    );
  });
});
