/**
 * The run: select, skeleton, refuse or send, ground, challenge, render.
 * `quick` makes one reviewer call; `standard` and `fleet` hand the measured
 * payload to the partitioned review. Every refusal throws before a request
 * is built; without `--send` nothing touches the network.
 */

import fs from 'node:fs';
import path from 'node:path';

import { writeFileAtomic } from '../util/atomic-write.js';
import { globMatcher } from '../util/glob-match.js';
import {
  buildChallengeMessages,
  buildReaskMessages,
  buildReviewMessages,
  CHALLENGE_SCHEMA,
  FINDINGS_SCHEMA,
  GUIDANCE_FILE,
  loadGuidance,
} from './charter.js';
import {
  planFleet,
  planLines,
  runFleet,
  selectChallenger,
  selectReviewers,
} from './fleet.js';
import { applyChallenge, groundFindings } from './ground.js';
import { QUICK_MODE, WHOLE_TREE } from './options.js';
import {
  assertNoSecrets,
  assertWithinContext,
  estimateTokens,
  excludeMatcher,
  findSecrets,
  listTrackedFiles,
  selectPayload,
  selectSource,
} from './payload.js';
import { callProvider, readApiKey } from './providers.js';
import {
  applyVerdicts,
  parseVerdicts,
  REPORT_FILE,
  renderReport,
  schemaErrors,
} from './render.js';
import { createSender } from './run-cache.js';
import { buildSkeleton } from './skeleton.js';

const FINDINGS_FILE = 'findings.json';
const MAX_ASKS = 2;
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
/** A report was written, but the budget ended the run before it was whole. */
const PARTIAL_EXIT = 3;

const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

function refuseApiKeyFlag(values, presets) {
  const variable =
    values.apiKeyEnv ??
    presets[values.provider]?.apiKeyEnv ??
    'the variable --api-key-env names';
  throw new Error(
    `--api-key is not accepted: a key is read only from the environment. Set ${variable} instead.`,
  );
}

function sentAs(file, sourcePaths, skeleton) {
  if (sourcePaths.has(file.path)) return 'source';
  return skeleton.whole.includes(file.path) ? 'verbatim' : 'skeleton';
}

const brief = ({ name, host, model }) => ({ name, host, model });

/** The single reviewer call of `quick`, measured against its context. */
function prepareQuick({ values, presets, tree, sources }) {
  const reviewers = selectReviewers(values, presets);
  const challenger = selectChallenger(values, presets);
  const messages = buildReviewMessages({
    skeleton: tree.skeleton.markdown,
    sources,
    guidance: tree.guidance,
  });
  const prompt = messages.map((message) => message.content).join('\n');
  const tokenEstimate = estimateTokens(prompt);
  assertWithinContext(tokenEstimate, reviewers[0].contextTokens);
  return {
    reviewers,
    challenger,
    messages,
    sentPaths: sources.map((file) => file.path),
    manifest: {
      bytes: Buffer.byteLength(prompt),
      tokenEstimate,
      calls: challenger ? 2 : 1,
    },
  };
}

/**
 * Everything decided before a key is read or a byte is sent. Outside
 * `quick`, `--scope full` with no `--since` sends the whole tree in full.
 */
/**
 * A scope that names no file would send a review of nothing. `files` is what
 * can be sent once `--exclude` is applied, so the message says which it was.
 */
function assertScopeMatches(files, scope, exclude) {
  if (scope === WHOLE_TREE) return;
  const inScope = globMatcher(scope, { dot: true });
  if (files.some((file) => inScope(file.path))) return;
  const why =
    exclude.length > 0
      ? 'matches no file that can be sent once --exclude is applied'
      : 'matches no file that can be sent';
  throw new Error(
    `--scope "${scope}" ${why}; use \`full\` or a glob that matches one`,
  );
}

/** A partitioned plan with no partition has no reviewer call to make. */
function assertSomethingToReview({ mode, plan }) {
  if (mode === QUICK_MODE || plan.partitions.length > 0) return;
  throw new Error(
    `refusing to send: --mode ${mode} has no source file to review, so it would make no reviewer call; widen --scope or --since`,
  );
}

/** The ids of the stored runs under `outsideDir`, newest first. */
export function storedRunIds(outsideDir) {
  if (!fs.existsSync(outsideDir)) return [];
  return fs
    .readdirSync(outsideDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && RUN_ID.test(entry.name))
    .map((entry) => entry.name)
    .sort()
    .reverse();
}

function readTree({ values, root }) {
  const quick = values.mode === QUICK_MODE;
  const scope = values.scope ?? WHOLE_TREE;
  const { files, excluded } = selectPayload({
    root,
    tracked: listTrackedFiles(root),
    exclude: values.exclude,
  });
  assertScopeMatches(files, scope, values.exclude ?? []);
  const skeleton = buildSkeleton(files);
  const sources =
    quick || values.since || scope !== WHOLE_TREE
      ? selectSource({ root, files, scope, since: values.since })
      : files;
  const guidance = excludeMatcher(values.exclude)(GUIDANCE_FILE)
    ? null
    : loadGuidance(root);
  // Every piece of repository text in the prompt. The file list is one
  // segment, so a secret-shaped path is named by its position, not printed.
  const segments = [
    {
      path: 'file-list',
      line: 1,
      text: files.map((file) => file.path).join('\n'),
    },
    ...skeleton.segments,
    ...sources.map((file) => ({ path: file.path, line: 1, text: file.text })),
    { path: GUIDANCE_FILE, line: 1, text: guidance ?? '' },
  ];
  return { files, excluded, skeleton, sources, guidance, segments };
}

/**
 * Where the payload these answers select matches a secret pattern, as
 * `path:line`; empty when it is clean. Sends and writes nothing.
 *
 * @param {{ values: Record<string, any>, root: string }} args
 * @returns {string[]}
 */
export function payloadSecretHits(args) {
  return findSecrets(readTree(args).segments);
}

function preparePayload({ values, root, presets }) {
  const quick = values.mode === QUICK_MODE;
  const { files, excluded, skeleton, sources, guidance, segments } = readTree({
    values,
    root,
  });
  assertNoSecrets(segments);
  const prepare = quick ? prepareQuick : planFleet;
  const prepared = prepare({
    values,
    presets,
    tree: { files, skeleton, guidance },
    sources,
  });
  const sourcePaths = new Set(prepared.sentPaths);
  return {
    ...prepared,
    files,
    skeleton,
    sentInFull: new Set([...sourcePaths, ...skeleton.whole]),
    manifest: {
      mode: values.mode,
      provider: brief(prepared.reviewers[0]),
      providers: prepared.reviewers.map(brief),
      challenger: prepared.challenger && brief(prepared.challenger),
      scope: values.scope,
      since: values.since,
      fileCount: files.length,
      ...prepared.manifest,
      files: files.map((file) => ({
        path: file.path,
        bytes: file.bytes,
        sent: sentAs(file, sourcePaths, skeleton),
      })),
      excluded,
    },
  };
}

/**
 * The budget a wizard offers: the plan's estimate plus its margin, `null` in
 * `quick`. Throws what the run itself would refuse with, so the operator
 * learns it at this question and not after the rest.
 *
 * @param {{ values: Record<string, any>, root: string,
 *   presets: Record<string, object> }} args
 * @returns {number|null}
 */
export function suggestBudget(args) {
  return args.values.mode === QUICK_MODE
    ? null
    : preparePayload(args).manifest.plan.suggestedBudget;
}

function parseReply(text, schema) {
  let value;
  try {
    value = JSON.parse(text.replace(/^\s*```(?:json)?\s*|\s*```\s*$/g, ''));
  } catch {
    return { value: null, errors: ['the reply is not valid JSON'] };
  }
  return { value, errors: schemaErrors(schema, value) };
}

/** The `send` of a one-call run: the call itself, its raw reply kept. */
function directSend(ctx, dir) {
  return async ({ label, ...request }) => {
    const reply = await callProvider({
      ...request,
      effort: ctx.values.effort,
      fetchImpl: ctx.fetchImpl,
      sleep: ctx.sleep,
    });
    const file = path.join(dir, `${label}.json`);
    writeFileAtomic(file, reply.raw);
    return { ...reply, file };
  };
}

/**
 * One call plus, on an invalid reply, one re-ask stating the errors. Every raw
 * reply is kept on disk; a second invalid reply fails the run. `null` when
 * `run.send` declined to make the call.
 */
async function askValidated(run, { label, provider, messages, schema }) {
  const apiKey = readApiKey(provider, run.env);
  let conversation = messages;
  let rawFile = null;
  for (let ask = 1; ask <= MAX_ASKS; ask += 1) {
    const reply = await run.send({
      label: `${label}-${ask}`,
      provider,
      apiKey,
      messages: conversation,
      schema,
    });
    run.progress({ label: `${label}-${ask}`, provider, reply });
    if (reply === null) return null;
    run.usage.input += reply.usage.input;
    run.usage.output += reply.usage.output;
    rawFile = reply.file;
    const { value, errors } = parseReply(reply.text, schema.schema);
    if (errors.length === 0) return value;
    conversation = buildReaskMessages(messages, reply.text, errors);
  }
  throw new Error(
    `the ${label} failed validation twice; the raw reply is kept at ${path.relative(run.root, rawFile)}`,
  );
}

async function reviewQuick(ctx, run, prepared) {
  const { challenger } = prepared;
  const [provider] = prepared.reviewers;
  run.send = directSend(ctx, run.dir);
  const reply = await askValidated(run, {
    label: 'reply',
    provider,
    messages: prepared.messages,
    schema: FINDINGS_SCHEMA,
  });
  const grounded = groundFindings({
    findings: reply.findings,
    files: new Map(prepared.files.map((file) => [file.path, file.text])),
    sentInFull: prepared.sentInFull,
  });
  if (!challenger || grounded.kept.length === 0) return grounded;
  const challenge = await askValidated(run, {
    label: 'challenge',
    provider: challenger,
    messages: buildChallengeMessages(grounded.kept),
    schema: CHALLENGE_SCHEMA,
  });
  return applyChallenge(grounded, challenge.verdicts);
}

/**
 * The partitioned review under its budget. `meta.partial` is set when the
 * budget ended the run early; what was reviewed is still reported.
 */
async function reviewFleet(ctx, run, plan) {
  if (plan.budgetTokens === null) {
    throw new Error(
      `refusing to send: --mode ${ctx.values.mode} needs --budget-tokens (the estimate plus a quarter is ${plan.manifest.plan.suggestedBudget})`,
    );
  }
  const sender = createSender({
    dir: run.dir,
    budgetTokens: plan.budgetTokens,
    concurrency: plan.concurrency,
    effort: ctx.values.effort,
    fetchImpl: ctx.fetchImpl,
    sleep: ctx.sleep,
  });
  run.send = sender.send;
  run.progress = progressWriter(
    ctx.out,
    plan.manifest.calls,
    () => sender.budget,
  );
  const result = await runFleet(plan, (spec) => askValidated(run, spec));
  const partial = sender.budget.exhausted
    ? { reviewed: result.partitionsReviewed, total: plan.partitions.length }
    : null;
  return {
    kept: result.kept,
    dropped: result.dropped,
    meta: {
      calls: sender.calls,
      tokens: { spent: sender.budget.spent, budget: plan.budgetTokens },
      notReviewed: plan.notReviewed,
      synthesis: result.synthesis,
      partial,
    },
  };
}

function writeReport({ root, paths, out }, doc) {
  const file = path.join(paths.auditResultsDir, REPORT_FILE);
  writeFileAtomic(path.resolve(root, file), renderReport(doc));
  out.write(
    `[outside-review] kept ${doc.kept.length} / dropped ${doc.dropped.length} → ${file}\n`,
  );
}

function latestRun(outsideDir) {
  const runs = fs.existsSync(outsideDir)
    ? fs
        .readdirSync(outsideDir)
        .filter((id) => fs.existsSync(path.join(outsideDir, id, FINDINGS_FILE)))
        .sort()
    : [];
  if (runs.length === 0) {
    throw new Error('no run with a findings.json to re-render');
  }
  return runs[runs.length - 1];
}

/** `--verdicts`: re-render a stored run; no provider is resolved or called. */
function rerender(ctx, outsideDir) {
  const { runId, verdicts } = parseVerdicts(
    fs.readFileSync(path.resolve(ctx.root, ctx.values.verdicts), 'utf8'),
  );
  const run = runId ?? latestRun(outsideDir);
  const doc = JSON.parse(
    fs.readFileSync(path.join(outsideDir, run, FINDINGS_FILE), 'utf8'),
  );
  const known = new Set(doc.kept.map((finding) => finding.id));
  const unknown = Object.keys(verdicts).filter((id) => !known.has(id));
  if (unknown.length > 0) {
    throw new Error(
      `the verdicts name finding ids run ${run} did not keep: ${unknown.join(', ')}`,
    );
  }
  writeReport(ctx, applyVerdicts(doc, verdicts));
  return 0;
}

/**
 * What a run would send and where, one line each: the body of the dry-run
 * output and of the consent screen.
 *
 * @param {object} manifest
 * @returns {string[]}
 */
export function manifestLines(manifest) {
  const hosts = [...manifest.providers, manifest.challenger]
    .filter(Boolean)
    .map((target) => target.host);
  return [
    `  files: ${manifest.fileCount}`,
    `  calls: ${manifest.calls}`,
    `  token estimate: ${manifest.tokenEstimate}`,
    `  destination: ${hosts.join(', ')}`,
    ...planLines(manifest),
  ];
}

function printDryRun(out, manifest, dir) {
  const [files, ...rest] = manifestLines(manifest);
  const bytes = manifest.bytes ? [`  bytes: ${manifest.bytes}`] : [];
  out.write(
    [
      '[outside-review] dry run: nothing was sent.',
      files,
      ...bytes,
      ...rest,
      `  artifacts: ${dir}`,
      '  Re-run with --send to send it.',
      '',
    ].join('\n'),
  );
}

const runIdAt = (ms) => new Date(ms).toISOString().replace(/[-:.]/g, '');

/** `--resume`: the id of a stored run of a partitioned mode, checked. */
function resumedRun({ mode, resume }, outsideDir) {
  if (mode === QUICK_MODE) {
    throw new Error('--resume applies to --mode standard and fleet only');
  }
  if (!RUN_ID.test(resume) || !fs.existsSync(path.join(outsideDir, resume))) {
    throw new Error('--resume does not name a stored run');
  }
  return resume;
}

/** The run's id and directory, with what would be sent written into it. */
function openRun(ctx, prepared, outsideDir) {
  const { values, now = Date.now } = ctx;
  const runId = values.resume ? resumedRun(values, outsideDir) : runIdAt(now());
  const dir = path.join(outsideDir, runId);
  writeFileAtomic(path.join(dir, 'skeleton.md'), prepared.skeleton.markdown);
  writeFileAtomic(
    path.join(dir, 'manifest.json'),
    json({ runId, ...prepared.manifest }),
  );
  return { runId, dir };
}

const scopeLabel = ({ scope, since }) =>
  since ? `${scope} since ${since}` : scope;

/** Reads every key first, so a missing one fails before any request. */
const count = (n) => n.toLocaleString('en-US');

function callOutcome(reply) {
  if (reply === null) return 'not sent: the token budget is reached';
  if (reply.cached) return 'reused from the stored run, no tokens spent';
  return `${count(reply.usage.input)} in / ${count(reply.usage.output)} out`;
}

/**
 * One line to `out` as each call settles: its place among the planned
 * calls, what it was, what it cost and, under a budget, the running total.
 * A reply that fails validation is asked again, so the count can pass the
 * plan's.
 *
 * @param {{ write: (s: string) => void }} out
 * @param {number} planned
 * @param {() => { spent: number, limit: number }} [budget]
 */
function progressWriter(out, planned, budget) {
  let settled = 0;
  return ({ label, provider, reply }) => {
    settled += 1;
    const total = budget
      ? `; ${count(budget().spent)} of ${count(budget().limit)} budget tokens`
      : '';
    out.write(
      `[outside-review] call ${settled} of ${planned}: ${label} (${provider.name}) ${callOutcome(reply)}${total}\n`,
    );
  };
}

async function sendAndReport(ctx, prepared, { runId, dir }) {
  const { values, root } = ctx;
  for (const target of [...prepared.reviewers, prepared.challenger]) {
    if (target) readApiKey(target, ctx.env);
  }
  const run = {
    root,
    dir,
    env: ctx.env,
    usage: { input: 0, output: 0 },
    progress: progressWriter(ctx.out, prepared.manifest.calls),
  };
  const review = values.mode === QUICK_MODE ? reviewQuick : reviewFleet;
  const { kept, dropped, meta } = await review(ctx, run, prepared);
  const doc = {
    runId,
    meta: {
      providers: prepared.reviewers.map(({ name, model }) => ({ name, model })),
      scope: scopeLabel(values),
      usage: run.usage,
      ...meta,
    },
    kept,
    dropped,
  };
  writeFileAtomic(path.join(dir, FINDINGS_FILE), json(doc));
  writeReport(ctx, doc);
  return partialExit(ctx.out, runId, meta?.partial);
}

function partialExit(out, runId, partial) {
  if (!partial) return 0;
  out.write(
    `[outside-review] partial: budget reached with ${partial.reviewed} of ${partial.total} partitions reviewed. --resume ${runId} with a larger --budget-tokens continues it.\n`,
  );
  return PARTIAL_EXIT;
}

/**
 * @param {{ values: Record<string, any>, apiKeyGiven?: boolean, root: string,
 *   env: Record<string, string|undefined>, presets: Record<string, object>,
 *   paths: { auditOutputDir: string, auditResultsDir: string },
 *   fetchImpl: typeof fetch, out: { write: (s: string) => void },
 *   sleep?: (ms: number) => Promise<void>, now?: () => number,
 *   confirmSend?: (manifest: object) => Promise<boolean> }} ctx
 *   `confirmSend` is asked for consent when `--send` was not given.
 * @returns {Promise<number>} 0, or 3 when the budget ended the run with a
 *   partial report; every refusal and failure throws
 */
export async function runOutsideReview(ctx) {
  const { values, root, presets, paths } = ctx;
  const outsideDir = path.resolve(root, paths.auditOutputDir, 'outside');
  if (ctx.apiKeyGiven) refuseApiKeyFlag(values, presets);
  if (values.verdicts) return rerender(ctx, outsideDir);

  const prepared = preparePayload({ values, root, presets });
  const opened = openRun(ctx, prepared, outsideDir);
  const wantsSend = values.send || Boolean(ctx.confirmSend);
  if (wantsSend) assertSomethingToReview(prepared.manifest);
  const send = values.send || (await ctx.confirmSend?.(prepared.manifest));
  if (send) return sendAndReport(ctx, prepared, opened);
  printDryRun(ctx.out, prepared.manifest, path.relative(root, opened.dir));
  return 0;
}
