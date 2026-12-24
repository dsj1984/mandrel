/**
 * Unit tests for `.agents/scripts/providers/github/issues.js` — the native
 * parent lookup, whose `null` ends the Epic update at init.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { IssuesGateway } from '../../../.agents/scripts/providers/github/issues.js';

function makeGateway(answer) {
  const requests = [];
  const gh = {
    api: async (request) => {
      requests.push(request);
      return { stdout: JSON.stringify(answer) };
    },
  };
  return {
    gateway: new IssuesGateway({ gh, owner: 'o', repo: 'r' }),
    requests,
  };
}

const parentAnswer = (parent) => ({
  data: { repository: { issue: { parent } } },
});

describe('IssuesGateway — getParentIssue', () => {
  it('maps the parent to a ticket in one request', async () => {
    const { gateway, requests } = makeGateway(
      parentAnswer({
        number: 90,
        databaseId: 900,
        id: 'I_90',
        title: 'Epic',
        body: '- [ ] #1',
        state: 'OPEN',
        labels: { nodes: [{ name: 'type::epic' }] },
        assignees: { nodes: [] },
      }),
    );
    const parent = await gateway.getParentIssue(1);
    assert.equal(parent.id, 90);
    assert.equal(parent.nodeId, 'I_90');
    assert.equal(parent.state, 'open');
    assert.deepEqual(parent.labels, ['type::epic']);
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].body.variables, {
      owner: 'o',
      repo: 'r',
      number: 1,
    });
  });

  it('answers null for an issue with no parent', async () => {
    const { gateway } = makeGateway(parentAnswer(null));
    assert.equal(await gateway.getParentIssue(1), null);
  });

  it('throws when GitHub answers with errors, rather than reading "no parent"', async () => {
    const { gateway } = makeGateway({ errors: [{ message: 'no such field' }] });
    await assert.rejects(gateway.getParentIssue(1), /no such field/);
  });

  it('sends nothing for a number that is no issue', async () => {
    const { gateway, requests } = makeGateway({});
    for (const bad of [0, -1, 'x', undefined]) {
      assert.equal(await gateway.getParentIssue(bad), null);
    }
    assert.equal(requests.length, 0);
  });
});
