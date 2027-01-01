#!/usr/bin/env node

/**
 * `/deliver-light` entry point — a thin shell, not a second engine: a
 * risk-only suitability gate, a receipt Story, then the same init, handoff and
 * close scripts `/mandrel-deliver` uses (never reimplemented). The receipt's
 * marker makes the handoff bound the actual diff. An escalation ends the light
 * path, not the session.
 *
 * Exit codes: 0 ok, 1 usage error, 2 escalated.
 */

import { parseArgs } from 'node:util';

import { runAsCli } from './lib/cli-utils.js';
import { resolveConfig } from './lib/config-resolver.js';
import { Logger, routeAllOutputToStderr } from './lib/Logger.js';
import { recordGateRefusal } from './lib/orchestration/light-escalation.js';
import {
  buildReceiptStoryTicket,
  deriveLightSuitability,
  LIGHT_RECEIPT_MARKER,
  LIGHT_REFUSING_SENSITIVE_CLASSES,
  RECEIPT_TITLE_MAX,
  resolveLightGateOutcome,
  resolveReceiptTitle,
} from './lib/orchestration/light-suitability.js';
import {
  assemblePlanStories,
  createStoryIssues,
  planStoryFingerprint,
} from './lib/orchestration/plan-persist/story-ops.js';
import { stageTitle } from './lib/orchestration/run-session-title.js';
import {
  buildEscalationTerminal,
  emitTerminalEnvelope,
  exitCodeForTerminal,
} from './lib/orchestration/story-deliver-terminal.js';
import { createProvider } from './lib/provider-factory.js';

const HELP = `\
Usage:
  deliver-light.js --title <text> --prompt <text> [--creates csv]
                   [--refactors csv] [--amends '#id']

The thin /deliver-light entry point: suitability gate → inline receipt Story →
the same single-story-init.js / single-story-close.js engine /mandrel-deliver uses.

The gate judges RISK, not size. It refuses only on an un-waivable risk rule
the predicted PATHS trip: a sensitive-path class in
${LIGHT_REFUSING_SENSITIVE_CLASSES.join(', ')}, or a migration paired with its
consumers. Any other sensitive class
proceeds light and still buys close's deep review. Size is not judged here:
the receipt Story is marked, and story-handoff.js measures the ACTUAL diff of a
marked Story against origin/<project.baseBranch> on every run.

Options:
  --title <text>     The Story title you write, which becomes the pull request
                     and squash-commit title. Required. At most ${RECEIPT_TITLE_MAX} characters,
                     counting the amended issue's name; longer is refused, never cut.
  --prompt <text>    Operator prompt describing the change. Required.
  --creates <csv>    Predicted NEW file paths (comma-separated).
  --refactors <csv>  Predicted edited/existing file paths (comma-separated).
  --amends <#id>     Mark this as an amendment of an existing issue.
  --pretty           Pretty-print the JSON envelope.
  --help             Show this help.
`;

export function parseCsvPaths(csv) {
  if (typeof csv !== 'string' || csv.trim() === '') return [];
  return csv
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
}

/**
 * @param {{ creates?: string[], refactors?: string[] }} args
 * @returns {Array<{ path: string }>}
 */
export function buildPredictedChanges({ creates = [], refactors = [] } = {}) {
  return [...creates, ...refactors].map((path) => ({ path }));
}

/**
 * Pure. The prompt and `--amends` are deliberately not inputs: only the
 * predicted paths carry a routing signal.
 *
 * @param {{
 *   creates?: string[],
 *   refactors?: string[],
 *   injectedRules?: object,
 * }} args
 * @returns {{ action: string, suitability: object, outcome: object }}
 */
export function runLightGate({
  creates = [],
  refactors = [],
  injectedRules,
} = {}) {
  const predictedChanges = buildPredictedChanges({ creates, refactors });
  const suitability = deriveLightSuitability({
    predictedChanges,
    injectedRules,
  });
  const outcome = resolveLightGateOutcome({ suitability });
  return { action: outcome.action, suitability, outcome };
}

/**
 * The marker is part of the fingerprinted content, so a repeated prompt can
 * only adopt an open receipt that carries it too. The title is not: a re-run
 * may word it differently and is still the same receipt.
 */
function markReceipt(story) {
  const body = `${story.body}\n\n${LIGHT_RECEIPT_MARKER}`;
  return {
    ...story,
    body,
    fingerprint: planStoryFingerprint({ ...story, title: '', body }),
  };
}

/**
 * @param {{
 *   provider: object,
 *   title: string,
 *   prompt: string,
 *   changedFiles?: string[],
 *   amends?: string|number|null,
 *   assembleFn?: typeof assemblePlanStories,
 *   createFn?: typeof createStoryIssues,
 * }} args
 * @returns {Promise<{ storyId: number, url: string|undefined }>}
 */
export async function createLightReceipt({
  provider,
  title,
  prompt,
  changedFiles = [],
  amends = null,
  assembleFn = assemblePlanStories,
  createFn = createStoryIssues,
} = {}) {
  const ticket = buildReceiptStoryTicket({
    title,
    prompt,
    changedFiles,
    amends,
  });
  const { stories } = assembleFn([ticket]);
  const { created } = await createFn({
    provider,
    stories: stories.map(markReceipt),
  });
  const receipt = created[0];
  if (!receipt || !Number.isInteger(receipt.id)) {
    throw new Error(
      '[deliver-light] receipt Story creation did not return a numeric id',
    );
  }
  return { storyId: receipt.id, url: receipt.url };
}

/**
 * @returns {{ init: string, close: string }}
 */
export function buildNextCommands(storyId) {
  return {
    init: `node .agents/scripts/single-story-init.js --story ${storyId}`,
    close: `node .agents/scripts/single-story-close.js --story ${storyId} --cwd <main-repo>`,
  };
}

function emit(envelope, pretty) {
  process.stdout.write(
    pretty
      ? `${JSON.stringify(envelope, null, 2)}\n`
      : `${JSON.stringify(envelope)}\n`,
  );
}

/**
 * The escalate branch sits above every creation call site, so "nothing was
 * started" is a property of the control flow, not a claim of the envelope.
 *
 * @param {{
 *   createProviderFn?: typeof createProvider,
 *   resolveConfigFn?: typeof resolveConfig,
 *   createReceiptFn?: typeof createLightReceipt,
 *   emitFn?: typeof emit,
 *   emitTerminalFn?: typeof emitTerminalEnvelope,
 * }} [deps]
 */
export async function runGateMode(values, deps = {}) {
  const {
    createProviderFn = createProvider,
    resolveConfigFn = resolveConfig,
    createReceiptFn = createLightReceipt,
    emitFn = emit,
    emitTerminalFn = emitTerminalEnvelope,
    recordRefusalFn = recordGateRefusal,
  } = deps;

  if (String(values.prompt ?? '').trim() === '') {
    process.stderr.write(HELP);
    throw new Error('[deliver-light] --prompt <text> is required');
  }
  resolveReceiptTitle(values);

  const gate = runLightGate({
    creates: parseCsvPaths(values.creates),
    refactors: parseCsvPaths(values.refactors),
  });

  if (gate.action !== 'proceed-light') {
    const envelope = buildEscalationTerminal({
      prompt: String(values.prompt),
      reasons: gate.outcome.reasons,
    });
    emitTerminalFn(envelope);
    // Telemetered so the rules stay recalibratable from evidence.
    await recordRefusalFn({ gate, amends: values.amends });
    Logger.warn(
      `[deliver-light] ESCALATED to /mandrel-plan — the light path ENDS here; run ${envelope.nextCommand}, seeded with these reasons: ${gate.outcome.reasons.join('; ')}`,
    );
    return exitCodeForTerminal(envelope);
  }

  const config = resolveConfigFn();
  const provider = createProviderFn(config);
  const receipt = await createReceiptFn({
    provider,
    title: values.title,
    prompt: String(values.prompt),
    changedFiles: [
      ...parseCsvPaths(values.creates),
      ...parseCsvPaths(values.refactors),
    ],
    amends: values.amends ?? null,
  });
  emitFn(
    {
      mode: 'gate',
      action: 'proceed-light',
      storyId: receipt.storyId,
      url: receipt.url,
      nextCommands: buildNextCommands(receipt.storyId),
      outcome: gate.outcome,
      sessionTitle: stageTitle(config, 'deliver-prompt', {
        text: values.prompt,
      }),
    },
    values.pretty,
  );
  Logger.info(
    `[deliver-light] receipt Story #${receipt.storyId} created — hand off to single-story-init.js.`,
  );
  return 0;
}

async function main() {
  const { values } = parseArgs({
    options: {
      title: { type: 'string' },
      prompt: { type: 'string' },
      creates: { type: 'string' },
      refactors: { type: 'string' },
      amends: { type: 'string' },
      pretty: { type: 'boolean', default: false },
    },
    allowPositionals: false,
  });

  // stdout is a JSON stream — keep human-readable output on stderr.
  routeAllOutputToStderr();

  return runGateMode(values);
}

runAsCli(import.meta.url, main, {
  source: 'deliver-light',
  propagateExitCode: true,
  usage: HELP,
});
