import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { ensureDocsDigest } from '../.agents/scripts/lib/orchestration/docs-digest.js';
import { buildPlanContext } from '../.agents/scripts/lib/orchestration/plan-context.js';
import { makeTempDir } from '../.agents/scripts/lib/test-temp.js';

describe('docs-digest.ensureDocsDigest — shared generate-and-write export (Story #4433)', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = makeTempDir('ensure-docs-digest-');
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('writes the digest to outputPath, creating parent directories', async () => {
    const docsRoot = path.join(tmpRoot, 'docs');
    fs.mkdirSync(docsRoot, { recursive: true });
    fs.writeFileSync(
      path.join(docsRoot, 'architecture.md'),
      '## Overview\n\nThe system is layered.\n',
      'utf-8',
    );

    const outputPath = path.join(
      tmpRoot,
      'temp',
      'epic-4433',
      'docs-digest.md',
    );
    const result = await ensureDocsDigest({
      docsContextFiles: ['architecture.md'],
      docsRoot,
      outputPath,
    });

    assert.ok(result, 'ensureDocsDigest should report a written digest');
    assert.equal(result.outputPath, outputPath);
    assert.ok(fs.existsSync(outputPath), 'digest file should be written');
    const written = fs.readFileSync(outputPath, 'utf-8');
    assert.equal(written, result.digest);
    assert.match(written, /### `architecture\.md`/);
    assert.match(written, /The system is layered\./);
  });

  it('returns null and writes nothing when there is no docsContextFiles configured', async () => {
    const outputPath = path.join(
      tmpRoot,
      'temp',
      'epic-4433',
      'docs-digest.md',
    );

    const result = await ensureDocsDigest({
      docsContextFiles: [],
      docsRoot: path.join(tmpRoot, 'docs'),
      outputPath,
    });

    assert.equal(result, null);
    assert.equal(
      fs.existsSync(outputPath),
      false,
      'no file should be written when there is nothing to digest',
    );
    assert.equal(
      fs.existsSync(path.dirname(outputPath)),
      false,
      'the parent directory should not be created either',
    );
  });

  it('returns null when every configured file is missing (nothing to digest)', async () => {
    const docsRoot = path.join(tmpRoot, 'docs');
    fs.mkdirSync(docsRoot, { recursive: true });
    const outputPath = path.join(
      tmpRoot,
      'temp',
      'epic-4433',
      'docs-digest.md',
    );

    const result = await ensureDocsDigest({
      docsContextFiles: ['absent.md'],
      docsRoot,
      outputPath,
    });

    assert.equal(result, null);
    assert.equal(fs.existsSync(outputPath), false);
  });
});

describe('plan-context docsContext — the digest rides inline', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = makeTempDir('plan-docs-digest-');
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  const docsContextFor = async (settings) =>
    (
      await buildPlanContext({
        mode: 'seed',
        seedText: 'Add a flag.',
        provider: { listTicketsByLabel: async () => [] },
        settings,
        cwd: tmpRoot,
      })
    ).docsContext;

  it('carries the digest of the configured docs and writes no file', async () => {
    const docsRoot = path.join(tmpRoot, 'docs');
    fs.mkdirSync(docsRoot, { recursive: true });
    fs.writeFileSync(
      path.join(docsRoot, 'architecture.md'),
      '## Overview\n\nRequests flow inbound.\n',
      'utf-8',
    );

    const docsContext = await docsContextFor({
      paths: { docsRoot },
      docsContextFiles: ['architecture.md'],
    });

    assert.equal(docsContext.mode, 'digest-inline');
    assert.match(docsContext.digest, /### `architecture\.md`/);
    assert.match(docsContext.digest, /Requests flow inbound\./);
    assert.deepEqual(fs.readdirSync(tmpRoot), ['docs']);
  });

  it('is null when no docs are configured', async () => {
    assert.equal(await docsContextFor({}), null);
  });
});
