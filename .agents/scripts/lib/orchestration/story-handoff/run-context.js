/** The handoff's shared dependencies, defaulted once, and the run context every stage reads. */

import fs from 'node:fs';
import path from 'node:path';
import { spawnStreamAsync } from '../../child-exec.js';
import { resolveCreditedDepositor } from '../../close-validation/gates.js';
import {
  orchestrationLogDir,
  storyReviewDepositPath,
} from '../../config/temp-paths.js';
import { containedBase } from '../../git/base-sync-probe.js';
import { getStoryBranch, gitSpawn } from '../../git-utils.js';
import { readPackageScripts } from '../../npm-scripts.js';
import { PROJECT_ROOT } from '../../project-root.js';
import {
  handoffStatePath,
  qualitySettings,
  readHandoffRecord,
} from '../handoff-state.js';
import { resolveRunScopedConfig } from '../run-scoped-config.js';
import { readStoryContract } from '../story-contract.js';
import { createStoryProgress } from '../story-progress.js';
import {
  STATE_LABELS,
  transitionTicketState,
  upsertStructuredComment,
} from '../ticketing.js';
import { moveHead } from './results.js';

/**
 * What an earlier run left: its `results` (see `results.js`), the HEADs it
 * acknowledged a CRAP rise or a timeout at, and the answered app check.
 *
 * @returns {{ envelope?: object, state: { results: Record<string, { digest: string, command: string }>, baseMergeSettled?: boolean, crapFloorHead?: string, timeoutHead?: string, appCheck?: object } }}
 */
function readPrior(statePath, progress) {
  const { state, envelope } = readHandoffRecord(statePath, {
    onCorrupt: (err) =>
      progress(
        'STATE',
        `⚠️ ignoring corrupt ${statePath} (${err.message}) — every step re-runs`,
      ),
  });
  return { envelope, state: { results: {}, ...state } };
}

/**
 * The base branch the Story was seeded from, as close resolves it. A config
 * that now names another one is `baseConflict`: the run refuses before it
 * merges or scores anything.
 *
 * @returns {Promise<{ baseBranch: string, baseConflict?: string }>}
 */
export async function resolveSeededBase(
  { storyId, config },
  { io, readPinFn },
) {
  try {
    const { values } = await resolveRunScopedConfig({
      storyId,
      config,
      readPinFn,
      progress: io.progress,
    });
    return values;
  } catch (err) {
    const baseBranch = config?.project?.baseBranch ?? 'main';
    return { baseBranch, baseConflict: err.message };
  }
}

/** The command that resumes a blocked Story: the stop's own, else a re-run. */
function resumeText(storyId, nextCommand) {
  return nextCommand
    ? {
        resume: nextCommand,
        advice: `Do not re-run the handoff. Run \`${nextCommand}\`: it plans this work and closes this receipt.`,
      }
    : {
        resume: `node .agents/scripts/story-handoff.js --story ${storyId}`,
        advice:
          'The worker cannot fix this by editing the branch; an operator must clear it, then re-run `story-handoff.js`.',
      };
}

/**
 * Flip `agent::blocked` and post the `friction` comment naming the reason.
 * Each write is best-effort: a failed write degrades, never masks the block.
 *
 * @param {{ storyId: number, config: object, reason: string, detail: string,
 *   nextCommand?: string, createProviderFn: Function, warn: Function }} args
 */
async function defaultBlock({
  storyId,
  config,
  reason,
  detail,
  nextCommand,
  createProviderFn,
  warn,
}) {
  const { resume, advice } = resumeText(storyId, nextCommand);
  let provider;
  try {
    provider = createProviderFn(config);
  } catch (err) {
    warn(`failed to create provider: ${err?.message ?? err}`);
    return;
  }
  try {
    await upsertStructuredComment(
      provider,
      storyId,
      'friction',
      `### story-handoff blocked: ${reason}\n\n${detail}\n\n${advice}`,
    );
  } catch (err) {
    warn(`failed to post friction comment: ${err?.message ?? err}`);
  }
  try {
    await transitionTicketState(provider, storyId, STATE_LABELS.BLOCKED, {
      block: { reason, phase: 'handoff', resume },
    });
  } catch (err) {
    warn(`failed to flip agent::blocked: ${err?.message ?? err}`);
  }
}

export function sharedDeps(config, deps) {
  const progress = deps.progress ?? (() => {});
  return {
    git: deps.git ?? gitSpawn,
    runCommand: deps.runCommand ?? spawnStreamAsync,
    progress,
    logDir: deps.logDir ?? orchestrationLogDir(config),
    env: deps.env ?? process.env,
    now: deps.now ?? Date.now,
    evidenceCwd: deps.evidenceCwd ?? PROJECT_ROOT,
    createProviderFn: deps.createProviderFn,
    readContract: deps.readContract ?? readStoryContract,
    writeSignal: deps.writeSignal,
    readSignals: deps.readSignals,
    block:
      deps.block ??
      ((args) =>
        defaultBlock({
          ...args,
          createProviderFn: deps.createProviderFn,
          warn: (m) => progress('BLOCK', m),
        })),
  };
}

function evidenceWriters(logDir, storyId) {
  const evidencePathFor = (name) =>
    path.join(logDir, `story-handoff-${storyId}-${name}.log`);
  const writeEvidence = (name, text) => {
    const file = evidencePathFor(name);
    fs.writeFileSync(file, text ?? '', 'utf8');
    return file;
  };
  return { evidencePathFor, writeEvidence };
}

/**
 * The shared run context: the Story's identity, the shared I/O, the prior
 * run's state and the fields the stages settle as they run.
 *
 * @param {{ storyId: number, cwd: string, config: object, reportAll: boolean,
 *   baseBranch: string, baseConflict?: string, baseSync?: { baselineRef?: string }|null,
 *   reviewOverridden?: boolean }} input
 */
export function createContext(input, io, deps) {
  const { storyId, cwd, config, reportAll, baseBranch } = input;
  fs.mkdirSync(io.logDir, { recursive: true });
  const prior = readPrior(handoffStatePath(io.logDir, storyId), io.progress);
  const storyProgress = createStoryProgress({
    storyId,
    stage: 'handoff',
    config,
  });
  const ctx = {
    storyId,
    cwd,
    config,
    branch: getStoryBranch(storyId),
    baseBranch,
    baseConflict: input.baseConflict,
    /** Set when close already synced the base, with the commit it synced to. */
    baseSync: input.baseSync,
    /** The base commit this run compares with; the base merge settles it again. */
    baselineRef:
      input.baseSync?.baselineRef ??
      containedBase({ cwd, baseBranch, gitSpawn: io.git }),
    git: io.git,
    runCommand: io.runCommand,
    progress: io.progress,
    env: io.env,
    now: io.now,
    evidenceCwd: io.evidenceCwd,
    reportAll,
    state: prior.state,
    /** This run's settled ratchet runs, by ratchet key. */
    ratchetRuns: {},
    settings: qualitySettings(config),
    reviewRetry: !reportAll && prior.envelope?.cause === 'review-critical',
    reviewOverridden: input.reviewOverridden === true,
    reviewRound: null,
    review: null,
    reviewPending: null,
    reviewSettled: null,
    reviewMs: null,
    reviewPath: storyReviewDepositPath(storyId, config),
    scripts: (deps.readPackageScriptsFn ?? readPackageScripts)(cwd),
    storyProgress,
    /** @type {import('../story-contract.js').StoryContract|null} */
    contract: null,
    appCheck: null,
    verifyWaivers: [],
    // Undefined fields take runStreamed's defaults.
    stream: {
      heartbeatMs: deps.heartbeatMs,
      timeoutMs: deps.commandTimeoutMs,
      signalTarget: deps.signalTarget,
      reraise: deps.reraise,
      fsImpl: deps.evidenceFs,
    },
    ...evidenceWriters(io.logDir, storyId),
  };
  const plan = resolveCreditedDepositor({
    config,
    baseBranch,
    scripts: ctx.scripts,
    cwd,
    getChangedFilesImpl: deps.getChangedFilesFn,
  });
  ctx.depositor = plan.depositor;
  ctx.skipBranch = plan.skipBranch;
  moveHead(ctx);
  return ctx;
}
