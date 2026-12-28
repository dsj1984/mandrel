// The `.agentrc` leaf-key ceiling. The counting rule is driven
// against small literal schemas; one case pins the real schema at the landed
// ceiling and one runs the real CLI against this repository.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { AGENTRC_SCHEMA } from '../../.agents/scripts/lib/config-settings-schema.js';
import {
  checkLeafKeyCeiling,
  formatCeilingBreach,
} from '../../scripts/lib/agentrc-key-ceiling.js';

const collectLeafKeys = (schema) => checkLeafKeyCeiling(schema).leaves;

/** The landed ceiling, read back through the check's own default. */
const AGENTRC_LEAF_KEY_CEILING = checkLeafKeyCeiling({}).ceiling;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const CLI = path.join(REPO_ROOT, 'scripts', 'check-agentrc-key-ceiling.js');

describe('collectLeafKeys', () => {
  it('counts scalar properties and recurses into namespaces', () => {
    const schema = {
      type: 'object',
      properties: {
        a: { type: 'string' },
        b: {
          type: 'object',
          properties: { c: { type: 'integer' }, d: { type: 'boolean' } },
        },
      },
    };
    assert.deepEqual(collectLeafKeys(schema), ['a', 'b.c', 'b.d']);
  });

  it('counts an open map once, however many entries it could hold', () => {
    const schema = {
      properties: {
        floors: { type: 'object', additionalProperties: { type: 'number' } },
      },
    };
    assert.deepEqual(collectLeafKeys(schema), ['floors']);
  });

  it('walks composition branches and de-duplicates their paths', () => {
    const schema = {
      properties: {
        dirs: {
          oneOf: [
            { type: 'array', items: { type: 'string' } },
            {
              type: 'object',
              properties: {
                append: { type: 'array' },
                prepend: { type: 'array' },
              },
            },
          ],
        },
      },
      allOf: [
        { properties: { dirs: { oneOf: [{ properties: { append: {} } }] } } },
      ],
    };
    assert.deepEqual(collectLeafKeys(schema), ['dirs.append', 'dirs.prepend']);
  });
});

describe('checkLeafKeyCeiling', () => {
  const schema = { properties: { a: {}, b: {}, c: {} } };

  it('passes at the ceiling', () => {
    assert.deepEqual(checkLeafKeyCeiling(schema, 3), {
      leaves: ['a', 'b', 'c'],
      count: 3,
      ceiling: 3,
      ok: true,
    });
  });

  it('fails one key above the ceiling', () => {
    assert.equal(checkLeafKeyCeiling(schema, 2).ok, false);
  });

  it('the landed ceiling is 158 (183 before Story #5382, +1 for #5459 scratch, +1 for #5472 captureScope, +1 for #5485 coverage.timeoutMs, +1 for #5519 agentModels, +1 for #5605 duplication.formats, +2 for #5668 execution.capacity/workloads, +1 for #5693 github.cliConfigDir, +2 for #5717 crap.coveragePath/captureScript, +1 for #5737 coverage.captureScript, -1 for #5738 retiring duplication.formats, +4 for #5848 project.policies, +1 for #5849 duplication.additionalFormats, -3 for #5850 retiring delivery.quality.navigability, +1 for #5875 pullRequest.bodyTrailers, +1 for #5880 commands.testChanged, +1 for #5917 codeReview.sensitivePaths, +2 for #5920 codeReview.guidanceFile/skipPaths, +1 for #5949 coverage.onOverBudget, +3 for #5954 coverage.nonInputGlobs/captureHandlesConfigChanges and close.baseSync, +1 for #5976 codeReview.effortByDepth, +1 for #5977 feedbackLoop.outcomeRecord, +2 for #5955 coverage.suiteOfRecord/ciRatchetCheck, +1 for #5958 coverage.ownFixDeltaMaxFiles, +1 for #5960 handoff.postSeatChecks, +1 for #5964 ratchets.coveredByLint, +1 for #5997 execution.preflightConcurrency, +1 for #5982 codeReview.onNoVerdict, +1 for #6028 duplication.scanHeapMb, +1 for #6031 crap.previewScope, +5 for #6040 orchestrate.requeueCommand/releaseVeto, +3 for #6050 close.revalidateAfterBaseSync/revalidateCiChecks/revalidateAlwaysPaths, +1 for #6068 crap.untestableWiringGlobs, +1 for #6099 handoff.firstChecks, +1 for #6108 delivery.environments, +1 for #6119 routing.sessionTitles, +1 for #6137 delivery.dispatchModels, +2 for #6156 codeReview.invokeTimeoutMs/maxChunkChars, +2 for #6157 github.coordination.enabled/trustedAuthors, +1 for #6229 ratchets.coveredByCi, -1 for #6263 retiring codeReview.autoFixSeverity, +1 for #6351 handoff.earlyReview, +1 for #6358 planning.guidanceFile, +2 for #6384 notifications.blockedCommand, +1 for #6402 coverage.newFileMinimum, -1 for moving the self-eval round cap to codeReview.maxRounds and retiring routing.ceremonyProfile, -9 for retiring gates.maintainability, -1 for retiring quality.autoRefresh, -2 for retiring delivery.environments and delivery.dispatchModels, -2 for retiring github.coordination, -1 for retiring feedbackLoop.retroProposals, -2 for retiring duplication.scanHeapMb and duplication.baselinePath, -3 for retiring the delivery.ci advisory gate, -3 for retiring the delivery.close revalidation keys, -1 for retiring refactorStage, which nothing read, +1 for deliverRunner.cloudConcurrencyCap)', () => {
    assert.equal(AGENTRC_LEAF_KEY_CEILING, 158);
  });

  it('holds the real schema at the landed ceiling', () => {
    const { count, ok } = checkLeafKeyCeiling(AGENTRC_SCHEMA);
    assert.equal(ok, true);
    assert.equal(
      count,
      AGENTRC_LEAF_KEY_CEILING,
      'the ceiling tracks the landed count; lower it when a key is removed',
    );
  });

  it('the removed keys are gone from the real schema', () => {
    const leaves = new Set(collectLeafKeys(AGENTRC_SCHEMA));
    for (const removed of [
      'delivery.quality.gates.duplication.formats',
      'delivery.quality.gates.duplication.scanHeapMb',
      'delivery.quality.gates.duplication.baselinePath',
      'delivery.codeReview.autoFixSeverity',
      'delivery.environments',
      'delivery.dispatchModels',
      'delivery.refactorStage.enabled',
      'delivery.close.revalidateAfterBaseSync',
      'delivery.close.revalidateCiChecks',
      'delivery.close.revalidateAlwaysPaths',
      'delivery.feedbackLoop.retroProposals',
      'github.coordination.enabled',
      'github.coordination.trustedAuthors',
      'delivery.quality.navigability.routeGlobs',
      'delivery.quality.navigability.navRegistry',
      'delivery.quality.navigability.journeySuite',
      'delivery.quality.gates.lint.enabled',
      'delivery.quality.gates.lighthouse.routes',
      'delivery.quality.gates.mutation.strykerConfigPath',
      'delivery.auditToStories.autoComment',
      'delivery.ci.watch.pollIntervalMs',
      'github.defaultTimeoutMs',
    ]) {
      assert.equal(leaves.has(removed), false, removed);
    }
    for (const kept of [
      'delivery.deliverRunner.concurrencyCap',
      'delivery.routing.roleScopedAgents',
      'delivery.routing.closeAndLand',
      'delivery.ci.autoMerge',
      'delivery.close.baseSync',
      'github.operatorHandle',
      'project.baseBranch',
    ]) {
      assert.equal(leaves.has(kept), true, kept);
    }
  });
});

describe('the raise-and-record rule (Story #5743)', () => {
  const DERIVATION_CLAUSE =
    /existing source of truth the new key could not (be )?derived? from/;

  it('the failure text names the count, the ceiling and the derivation clause', () => {
    const line = formatCeilingBreach({ count: 140, ceiling: 138 });
    assert.match(line, /140 leaf key\(s\) exceeds the ceiling of 138\./);
    assert.match(line, DERIVATION_CLAUSE);
    assert.match(line, /docs\/decisions\.md/);
  });

  it('the module header and the ceiling ADR carry the same clause', () => {
    const header = readFileSync(
      path.join(REPO_ROOT, 'scripts', 'lib', 'agentrc-key-ceiling.js'),
      'utf8',
    );
    const decisions = readFileSync(
      path.join(REPO_ROOT, 'docs', 'decisions', '20260918-5382.md'),
      'utf8',
    ).replace(/\s+/g, ' ');
    assert.match(header.replace(/\s*\*\s*/g, ' '), DERIVATION_CLAUSE);
    assert.match(decisions, DERIVATION_CLAUSE);
    assert.match(decisions, /Derive, don't declare/);
    assert.match(decisions, /Story #5738.*duplication\.formats/);
    assert.match(decisions, /Story #5737.*per artifact/);
  });
});

describe('the CLI', () => {
  it('exits 0 against this repository', () => {
    const result = spawnSync(process.execPath, [CLI], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /leaf key\(s\), ceiling \d+ — ok/);
  });
});
