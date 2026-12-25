import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { assertDocMentions, assertDocOmits } from './helpers/doc-assert.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const WORKFLOW_PATH = path.join(
  REPO_ROOT,
  '.agents',
  'workflows',
  'mandrel-deliver.md',
);
const REFERENCE_PATH = path.join(
  REPO_ROOT,
  '.agents',
  'workflows',
  'helpers',
  'deliver-reference.md',
);
const CONFIG_DOC_PATH = path.join(
  REPO_ROOT,
  '.agents',
  'docs',
  'configuration.md',
);

const source = readFileSync(WORKFLOW_PATH, 'utf8');
const reference = readFileSync(REFERENCE_PATH, 'utf8');
const configDoc = readFileSync(CONFIG_DOC_PATH, 'utf8');

describe('/mandrel-deliver routing documentation', () => {
  it('never advertises the retired navigability journey suite (Story #5850)', () => {
    assertDocOmits(
      configDoc,
      /quality\.navigability|journeySuite/,
      'configuration docs must not name the retired delivery.quality.navigability block',
    );
  });

  it('documents the two per-Story decisions where the handoff is described', () => {
    assertDocMentions(
      reference,
      /`review-depth\.js`\): the derived level is deep on a sensitive/i,
      'the reference must say the derived level feeds review depth',
    );
    assertDocMentions(
      reference,
      /The worker does not grade its own work.*one fresh read-only call judges the whole change against every item/i,
      'the reference must say who judges the acceptance criteria',
    );
  });

  it('never advertises the deleted risk-routed audit-lens router', () => {
    assertDocOmits(
      source,
      /resolveAuditLenses|audit-lens-routing/,
      '/mandrel-deliver must not advertise the deleted risk-routed audit-lens router',
    );
    assertDocOmits(
      source,
      /risk-routed/i,
      'review depth is routed off the derived change level, never a risk verdict',
    );
  });
});
