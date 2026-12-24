/**
 * GitHubProvider facade — projects surface.
 *
 * Tests GitHubProvider's Projects v2 methods (ensureProjectFields,
 * isInsufficientScopes, ensureStatusField) against a faked gh-exec facade —
 * no live API calls.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createTestProvider, GitHubProvider, makeGh } from './_helpers.js';

describe('GitHubProvider — ensureProjectFields()', () => {
  it('returns empty results when projectNumber is null', async () => {
    const provider = createTestProvider({ projectNumber: null });
    const result = await provider.ensureProjectFields([
      {
        name: 'Execution',
        type: 'single_select',
        options: ['sequential', 'concurrent'],
      },
    ]);
    assert.deepEqual(result, { created: [], skipped: [] });
  });
});

describe('GitHubProvider — isInsufficientScopes()', () => {
  it('detects GraphQL INSUFFICIENT_SCOPES error', () => {
    const err = new Error(
      '[GitHubProvider] GraphQL errors: [{"type":"INSUFFICIENT_SCOPES","message":"missing project scope"}]',
    );
    assert.equal(GitHubProvider.isInsufficientScopes(err), true);
  });

  it('detects "Resource not accessible by personal access token"', () => {
    const err = new Error('Resource not accessible by personal access token');
    assert.equal(GitHubProvider.isInsufficientScopes(err), true);
  });

  it('returns false for unrelated errors', () => {
    assert.equal(
      GitHubProvider.isInsufficientScopes(new Error('404 Not Found')),
      false,
    );
    assert.equal(GitHubProvider.isInsufficientScopes(null), false);
    assert.equal(GitHubProvider.isInsufficientScopes(undefined), false);
  });
});

describe('GitHubProvider — ensureStatusField()', () => {
  it('throws when projectNumber is not configured', async () => {
    const provider = createTestProvider({ projectNumber: null });
    await assert.rejects(
      provider.ensureStatusField(['Backlog']),
      /projectNumber/,
    );
  });

  const board = (nodes) => ({
    status: 200,
    json: { data: { user: { projectV2: { id: 'PVT_1', fields: { nodes } } } } },
  });
  const statusField = (...options) => ({
    id: 'FLD_1',
    name: 'Status',
    options,
  });
  const fieldAnswer = (mutation) => ({
    status: 200,
    json: {
      data: {
        [mutation]: { projectV2Field: { id: 'FLD_1', name: 'Status' } },
      },
    },
  });
  const sentTo = (gh, mutation) =>
    gh.__exec.calls
      .map(({ input }) => JSON.parse(input))
      .filter(({ query }) => query.includes(mutation));

  it('creates the Status field with all options when missing', async () => {
    const gh = makeGh({
      'POST graphql fields(first': board([]),
      'POST graphql createProjectV2Field': fieldAnswer('createProjectV2Field'),
    });
    const provider = createTestProvider({ projectNumber: 1, gh });
    const result = await provider.ensureStatusField(['Backlog', 'Done']);
    assert.equal(result.status, 'created');
    assert.equal(result.fieldId, 'FLD_1');
    assert.deepEqual(result.added, ['Backlog', 'Done']);
    const [created] = sentTo(gh, 'createProjectV2Field');
    assert.deepEqual(
      created.variables.options.map((o) => o.name),
      ['Backlog', 'Done'],
    );
  });

  it('adds only missing options when Status already exists', async () => {
    const gh = makeGh({
      'POST graphql fields(first': board([
        statusField(
          { id: 'OPT_A', name: 'Backlog' },
          { id: 'OPT_B', name: 'Done' },
        ),
      ]),
      'POST graphql updateProjectV2Field': fieldAnswer('updateProjectV2Field'),
    });
    const provider = createTestProvider({ projectNumber: 1, gh });
    const result = await provider.ensureStatusField([
      'Backlog',
      'Planning',
      'Done',
    ]);
    assert.equal(result.status, 'updated');
    assert.deepEqual(result.added, ['Planning']);

    // Verify existing option ids were preserved in the merged list.
    const [updated] = sentTo(gh, 'updateProjectV2Field');
    const sentOptions = updated.variables.options;
    const withIds = sentOptions.filter((o) => o.id);
    assert.equal(withIds.length, 2);
    assert.ok(sentOptions.some((o) => o.name === 'Planning' && !o.id));
  });

  it('returns unchanged when every option already exists', async () => {
    const gh = makeGh({
      'POST graphql fields(first': board([
        statusField({ id: 'OPT_A', name: 'Done' }),
      ]),
    });
    const provider = createTestProvider({ projectNumber: 1, gh });
    const result = await provider.ensureStatusField(['Done']);
    assert.equal(result.status, 'unchanged');
    assert.deepEqual(result.added, []);
    assert.equal(gh.__exec.calls.length, 1);
  });

  it('returns scopes-missing when INSUFFICIENT_SCOPES surfaces', async () => {
    const gh = makeGh({
      'POST graphql': {
        status: 200,
        json: {
          errors: [
            { type: 'INSUFFICIENT_SCOPES', message: 'missing project scope' },
          ],
        },
      },
    });
    const provider = createTestProvider({ projectNumber: 1, gh });
    const result = await provider.ensureStatusField(['Backlog']);
    assert.equal(result.status, 'scopes-missing');
    assert.deepEqual(result.added, []);
  });
});

describe('GitHubProvider — ensureProjectViews removed (#4234)', () => {
  it('ensureProjectViews no longer exists on the provider', () => {
    const provider = createTestProvider({ projectNumber: 1 });
    assert.equal(
      typeof provider.ensureProjectViews,
      'undefined',
      'ensureProjectViews was hard-cutover deleted in Story #4234',
    );
  });
});
