/** provider-adapter and wire-edges: sparse provider replies and refusals. */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadProvider } from '../provider-adapter.js';
import { wireEdges } from '../wire-edges.js';

const CONFIG = { github: { owner: 'acme', repo: 'widget' } };

describe('loadProvider', () => {
  it('reads a null search or list reply as no hits', async () => {
    const adapter = await loadProvider({
      resolveConfigImpl: () => CONFIG,
      createProviderImpl: () => ({
        searchIssues: async () => null,
        listIssuesByLabel: async () => null,
      }),
    });
    assert.deepEqual(await adapter.findIssuesByFingerprint('abc'), []);
    assert.deepEqual(await adapter.listAuditIssues(['audit::security']), []);
  });

  it('resolves the configured provider factory when none is injected', async () => {
    const adapter = await loadProvider({ resolveConfigImpl: () => CONFIG });
    assert.equal(typeof adapter.findIssuesByFingerprint, 'function');
    assert.equal(typeof adapter.updateTicket, 'function');
  });
});

describe('wireEdges', () => {
  it('names an unknown refusal when the provider load carries no reason', async () => {
    await assert.rejects(
      () =>
        wireEdges(
          { plan: {}, issueByGroupKey: {} },
          {
            loadProviderImpl: async () => {
              throw new Error('boom');
            },
          },
        ),
      /the provider could not be loaded \(unknown\)\. \[boom\]/,
    );
  });

  it('wires a plan with no classifications or edges as empty', async () => {
    let seen;
    await wireEdges(
      { plan: {}, issueByGroupKey: {} },
      {
        loadProviderImpl: async () => ({ updateTicket: async () => {} }),
        wireImpl: async (args) => {
          seen = args;
          return {};
        },
      },
    );
    assert.deepEqual(seen.groups, []);
    assert.deepEqual(seen.edges, []);
  });
});
