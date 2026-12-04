import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { EVENT_KINDS } from '../.agents/scripts/lib/coordination/event.js';
import { makeTempDir } from '../.agents/scripts/lib/test-temp.js';
import {
  renderCliTable,
  renderCoordinationTables,
  renderDispatchTables,
  scanReasons,
  spliceRegion,
} from '../scripts/generate-reference-tables.js';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'generate-reference-tables.js');
const DOCS = [
  '.agents/README.md',
  '.agents/docs/runbooks/dispatch.md',
  '.agents/docs/runbooks/coordination-channel.md',
];
const SCHEMA = JSON.parse(
  fs.readFileSync(
    path.join(REPO_ROOT, '.agents/schemas/coordination-event.schema.json'),
    'utf8',
  ),
);

const run = (args) =>
  spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { ...process.env, AGENT_LOG_LEVEL: 'silent' },
  });

describe('render functions', () => {
  it('renders one CLI row per subcommand with its flags', () => {
    const out = renderCliTable(
      new Map([
        ['ui', { description: 'serve the board', knownFlags: ['--port'] }],
        ['doctor', { description: 'run checks', knownFlags: [] }],
      ]),
    );
    assert.match(out, /^\| `ui` \| Serve the board\. \| `--port` \|$/m);
    assert.match(out, /^\| `doctor` \| Run checks\. \| — \|$/m);
  });

  it('scans reason literals from every raising shape', () => {
    const src = [
      "refuse(action, 'a-one', 'x'); refuse(\n 'stop',\n 'b-two', d);",
      "new CloudLaunchError('c-three', `m`); new UsageRefusal('d-four', m);",
      "return { ok: false, reason: 'e-five' };",
    ];
    assert.deepEqual(scanReasons(src), [
      'a-one',
      'b-two',
      'c-three',
      'd-four',
      'e-five',
    ]);
  });

  it('refuses a dispatch reason the table does not document', () => {
    assert.throws(
      () => renderDispatchTables(['brand-new-reason']),
      /undocumented \[brand-new-reason\]/,
    );
  });

  it('refuses a coordination kind the code does not know', () => {
    const schema = structuredClone(SCHEMA);
    schema.properties.kind.enum.push('claim');
    assert.throws(
      () =>
        renderCoordinationTables(schema, EVENT_KINDS, {
          publish: {},
          inbox: {},
        }),
      /undocumented \[claim\]/,
    );
  });

  it('marks the broadcast-only kinds as reaching everyone', () => {
    const { kinds } = renderCoordinationTables(SCHEMA, EVENT_KINDS, {
      publish: {},
      inbox: {},
    });
    assert.match(
      kinds,
      /^\| `freeze` \| `coordination` \| .* \| Everyone \|$/m,
    );
    assert.match(
      kinds,
      /^\| `landed` \| `conflict` \| .* \| Readers in its scope \|$/m,
    );
  });

  it('splices only between its own markers and refuses missing ones', () => {
    const doc =
      'a\n<!-- BEGIN GENERATED:x -->\nold\n<!-- END GENERATED:x -->\nz';
    assert.equal(
      spliceRegion(doc, 'x', 'new'),
      'a\n<!-- BEGIN GENERATED:x -->\n\nnew\n\n<!-- END GENERATED:x -->\nz',
    );
    assert.throws(() => spliceRegion(doc, 'y', 'new'), /region "y"/);
  });
});

describe('drift gate', () => {
  const root = makeTempDir('reference-tables-');
  after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const rel of DOCS) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, rel), path.join(root, rel));
  }

  it('passes on the committed docs', () => {
    const res = run(['--check', '--root', root]);
    assert.equal(res.status, 0, res.stderr);
  });

  it('fails on a hand-edited table, and regenerating restores it', () => {
    const readme = path.join(root, '.agents/README.md');
    const original = fs.readFileSync(readme, 'utf8');
    fs.writeFileSync(readme, original.replace('| `ui` |', '| `ux` |'));
    const stale = run(['--check', '--root', root]);
    assert.notEqual(stale.status, 0);
    assert.match(stale.stderr + stale.stdout, /\.agents\/README\.md/);
    assert.equal(run(['--root', root]).status, 0);
    assert.equal(fs.readFileSync(readme, 'utf8'), original);
  });
});
