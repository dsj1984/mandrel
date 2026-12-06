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
const CONFIG_DOC_PATH = path.join(
  REPO_ROOT,
  '.agents',
  'docs',
  'configuration.md',
);

const source = readFileSync(WORKFLOW_PATH, 'utf8');
const configDoc = readFileSync(CONFIG_DOC_PATH, 'utf8');

describe('/mandrel-deliver ceremony documentation (Epic #4131 F1/F4)', () => {
  it('never advertises the retired navigability journey suite (Story #5850)', () => {
    assertDocOmits(
      configDoc,
      /quality\.navigability|journeySuite/,
      'configuration docs must not name the retired delivery.quality.navigability block',
    );
  });

  it('documents the two per-Story decisions in /mandrel-deliver', () => {
    // the derived level feeds REVIEW DEPTH, not the acceptance
    // verdict owner, which the ceremony profile alone names. The workflow has
    // to name both mechanisms so a reader does not collapse them into one.
    assertDocMentions(
      source,
      /derived level.*review depth/i,
      '/mandrel-deliver must say the derived level feeds review depth',
    );
    assertDocMentions(
      source,
      /ceremony profile alone/i,
      '/mandrel-deliver must name the profile as the sole ceremony input',
    );
    assertDocMentions(
      source,
      /ceremony-routing\.js/,
      '/mandrel-deliver must name the routing mechanism for the ceremony',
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
      'ceremony is routed off the derived change level, never a risk verdict',
    );
  });
});
