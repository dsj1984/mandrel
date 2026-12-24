import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { makeTempDir } from '../.agents/scripts/lib/test-temp.js';
import {
  main,
  parseArgv,
  validateRequiredArgs,
  writeUsageErrors,
} from '../.agents/scripts/resync-status-column.js';

describe('resync-status-column CLI', () => {
  it('accepts --ticket', () => {
    const v = parseArgv(['--ticket', '2813']);
    const { ticketId, errors } = validateRequiredArgs(v);
    assert.equal(ticketId, 2813);
    assert.deepEqual(errors, []);
  });

  it('accepts --story as an alias for --ticket', () => {
    const v = parseArgv(['--story', '2813']);
    const { ticketId, errors } = validateRequiredArgs(v);
    assert.equal(ticketId, 2813);
    assert.deepEqual(errors, []);
  });

  it('rejects missing id with a clear message', () => {
    const { errors } = validateRequiredArgs(parseArgv([]));
    assert.equal(errors.length, 1);
    assert.match(errors[0], /--ticket <id> .* --story <id>.* required/);
  });

  it('rejects non-positive ids', () => {
    const { errors } = validateRequiredArgs(parseArgv(['--ticket', '0']));
    assert.equal(errors.length, 1);
  });

  it('rejects non-numeric ids', () => {
    const { errors } = validateRequiredArgs(
      parseArgv(['--ticket', 'not-a-number']),
    );
    assert.equal(errors.length, 1);
  });

  it('writes validation errors with the usage text', () => {
    let stderr = '';
    writeUsageErrors(['bad ticket'], {
      write(chunk) {
        stderr += chunk;
      },
    });

    assert.match(stderr, /\[resync-status-column\] bad ticket/);
    assert.match(
      stderr,
      /Usage: node \.agents\/scripts\/resync-status-column\.js/,
    );
  });

  /** Runs the command over a fake board; `items` are the Story's board items. */
  async function resync({ labels, projectNumber = 1, items }) {
    const sent = [];
    const out = [];
    const provider = {
      owner: 'o',
      repo: 'r',
      projectNumber,
      getTicket: async (id) => ({ id, labels }),
      graphql: async (query, vars) => {
        sent.push({ query, vars });
        if (query.includes('projectItems(first')) {
          return {
            repository: { issue: { projectItems: { nodes: items ?? [] } } },
          };
        }
        if (query.includes('updateProjectV2ItemFieldValue')) return {};
        const project = {
          id: 'PROJ',
          field: {
            id: 'FIELD',
            options: ['Todo', 'In Progress', 'On Hold', 'Done'].map((name) => ({
              id: `opt-${name}`,
              name,
            })),
          },
        };
        return {
          organization: { projectV2: project },
          user: { projectV2: project },
          viewer: { projectV2: project },
        };
      },
    };
    await main(['--story', '6465'], {
      provider,
      config: { project: { paths: { tempRoot: makeTempDir('resync-') } } },
      stdout: { write: (chunk) => out.push(chunk) },
    });
    const writes = sent.filter((c) => c.query.includes('mutation('));
    return { envelope: JSON.parse(out.join('')), sent, writes };
  }

  const ON_BOARD = [{ id: 'ITEM', project: { id: 'PROJ' } }];

  for (const [label, column] of [
    ['agent::done', 'Done'],
    ['agent::closing', 'In Progress'],
  ]) {
    it(`sets ${column} from ${label} with one write and no read-back`, async () => {
      const { envelope, sent, writes } = await resync({
        labels: ['type::story', label],
        items: ON_BOARD,
      });
      assert.deepEqual(envelope, { ticketId: 6465, status: 'synced', column });
      assert.equal(writes.length, 1);
      assert.equal(writes[0].vars.optionId, `opt-${column}`);
      assert.equal(sent.at(-1), writes[0], 'nothing follows the write');
    });
  }

  it('skips a Story with no board, off the board, or with no state label', async () => {
    for (const [input, reason] of [
      [{ labels: ['agent::done'], projectNumber: null }, 'no-project'],
      [{ labels: ['agent::done'] }, 'not-on-project'],
      [{ labels: ['type::story'], items: ON_BOARD }, 'no-matching-label'],
    ]) {
      const { envelope, writes } = await resync(input);
      assert.deepEqual(envelope, { ticketId: 6465, status: 'skipped', reason });
      assert.equal(writes.length, 0);
    }
  });
});
