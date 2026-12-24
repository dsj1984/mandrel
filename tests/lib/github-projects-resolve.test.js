import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  addItemToProject,
  isScopesMissingEnvelope,
  resolveOrCreateProject,
} from '../../.agents/scripts/providers/github/projects-v2-graphql.js';

describe('isScopesMissingEnvelope', () => {
  it('detects { scopesMissing: true }', () => {
    assert.equal(isScopesMissingEnvelope({ scopesMissing: true }), true);
  });

  it('rejects null/undefined and primitive types', () => {
    assert.equal(isScopesMissingEnvelope(null), false);
    assert.equal(isScopesMissingEnvelope(undefined), false);
    assert.equal(isScopesMissingEnvelope('id-123'), false);
    assert.equal(isScopesMissingEnvelope(42), false);
    assert.equal(isScopesMissingEnvelope(true), false);
    assert.equal(isScopesMissingEnvelope(0), false);
    assert.equal(isScopesMissingEnvelope(''), false);
  });

  it('rejects objects without scopesMissing: true', () => {
    assert.equal(isScopesMissingEnvelope({}), false);
    assert.equal(isScopesMissingEnvelope({ scopesMissing: false }), false);
    assert.equal(isScopesMissingEnvelope({ id: 'P_1' }), false);
    assert.equal(isScopesMissingEnvelope({ scopesMissing: 'yes' }), false);
  });
});

describe('resolveOrCreateProject — public surface', () => {
  it('is an exported AsyncFunction', () => {
    assert.equal(typeof resolveOrCreateProject, 'function');
    assert.equal(resolveOrCreateProject.constructor.name, 'AsyncFunction');
  });
});

describe('addItemToProject — scope refusal reaches the caller (Story #5727)', () => {
  /** A ctx whose every GraphQL request fails with `errors`. */
  function ctxAnswering(errors) {
    const requests = [];
    return {
      requests,
      projectNumber: 3,
      projectOwner: 'acme',
      state: { projectId: null },
      graphql: async (query, variables) => {
        requests.push({ query, variables });
        throw new Error(
          `[GitHubProvider] GraphQL errors: ${JSON.stringify(errors)}`,
        );
      },
    };
  }

  it('re-throws an INSUFFICIENT_SCOPES board lookup instead of reading it as "no board"', async () => {
    const ctx = ctxAnswering([
      {
        type: 'INSUFFICIENT_SCOPES',
        message:
          'Your token has not been granted the required scopes to execute this query.',
      },
    ]);
    await assert.rejects(addItemToProject(ctx, 'NODE'), /INSUFFICIENT_SCOPES/);
    assert.equal(ctx.requests.length, 1, 'fails on the first rung');
  });

  it('still treats an owner miss on every rung as a soft no-op', async () => {
    const ctx = ctxAnswering([{ type: 'NOT_FOUND', message: 'nope' }]);
    assert.equal(await addItemToProject(ctx, 'NODE'), undefined);
    assert.equal(ctx.requests.length, 2);
  });
});
