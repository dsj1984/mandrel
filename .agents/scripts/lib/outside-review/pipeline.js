/**
 * The quick pipeline: select, skeleton, refuse or send, ground, challenge,
 * render. Every refusal throws before a request is built; without `--send`
 * nothing touches the network.
 */

import fs from 'node:fs';
import path from 'node:path';

import { writeFileAtomic } from '../util/atomic-write.js';
import {
  buildChallengeMessages,
  buildReaskMessages,
  buildReviewMessages,
  CHALLENGE_SCHEMA,
  FINDINGS_SCHEMA,
  GUIDANCE_FILE,
  loadGuidance,
} from './charter.js';
import { applyChallenge, groundFindings } from './ground.js';
import { MODE } from './options.js';
import {
  assertNoSecrets,
  assertWithinContext,
  estimateTokens,
  excludeMatcher,
  listTrackedFiles,
  selectPayload,
  selectSource,
} from './payload.js';
import { callProvider, readApiKey, resolveProvider } from './providers.js';
import {
  applyVerdicts,
  parseVerdicts,
  REPORT_FILE,
  renderReport,
  schemaErrors,
} from './render.js';
import { buildSkeleton } from './skeleton.js';

const FINDINGS_FILE = 'findings.json';
const MAX_ASKS = 2;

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

/** Everything decided before a key is read or a byte is sent. */
function preparePayload({ values, root, presets }) {
  const provider = resolveProvider(values, presets);
  const challenger = values.challengeProvider
    ? resolveProvider({ provider: values.challengeProvider }, presets)
    : null;
  const { files, excluded } = selectPayload({
    root,
    tracked: listTrackedFiles(root),
    exclude: values.exclude,
  });
  const skeleton = buildSkeleton(files);
  const sources = selectSource({
    root,
    files,
    scope: values.scope,
    since: values.since,
  });
  const guidance = excludeMatcher(values.exclude)(GUIDANCE_FILE)
    ? null
    : loadGuidance(root);
  // Every piece of repository text in the prompt. The file list is one
  // segment, so a secret-shaped path is named by its position, not printed.
  assertNoSecrets([
    {
      path: 'file-list',
      line: 1,
      text: files.map((file) => file.path).join('\n'),
    },
    ...skeleton.segments,
    ...sources.map((file) => ({ path: file.path, line: 1, text: file.text })),
    { path: GUIDANCE_FILE, line: 1, text: guidance ?? '' },
  ]);
  const messages = buildReviewMessages({
    skeleton: skeleton.markdown,
    sources,
    guidance,
  });
  const prompt = messages.map((message) => message.content).join('\n');
  const tokenEstimate = estimateTokens(prompt);
  assertWithinContext(tokenEstimate, provider.contextTokens);
  const sourcePaths = new Set(sources.map((file) => file.path));
  return {
    provider,
    challenger,
    files,
    skeleton,
    messages,
    sentInFull: new Set([...sourcePaths, ...skeleton.whole]),
    manifest: {
      mode: MODE,
      provider: {
        name: provider.name,
        host: provider.host,
        model: provider.model,
      },
      challenger: challenger && {
        name: challenger.name,
        host: challenger.host,
        model: challenger.model,
      },
      scope: values.scope,
      since: values.since,
      fileCount: files.length,
      bytes: Buffer.byteLength(prompt),
      tokenEstimate,
      calls: challenger ? 2 : 1,
      files: files.map((file) => ({
        path: file.path,
        bytes: file.bytes,
        sent: sentAs(file, sourcePaths, skeleton),
      })),
      excluded,
    },
  };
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

/**
 * One call plus, on an invalid reply, one re-ask stating the errors. Every raw
 * reply is kept on disk; a second invalid reply fails the run.
 */
async function askValidated(run, { label, provider, messages, schema }) {
  const apiKey = readApiKey(provider, run.env);
  let conversation = messages;
  let rawFile = null;
  for (let ask = 1; ask <= MAX_ASKS; ask += 1) {
    const reply = await callProvider({
      provider,
      apiKey,
      messages: conversation,
      schema,
      effort: run.effort,
      fetchImpl: run.fetchImpl,
      sleep: run.sleep,
    });
    run.usage.input += reply.usage.input;
    run.usage.output += reply.usage.output;
    rawFile = path.join(run.dir, `${label}-${ask}.json`);
    writeFileAtomic(rawFile, reply.raw);
    const { value, errors } = parseReply(reply.text, schema.schema);
    if (errors.length === 0) return value;
    conversation = buildReaskMessages(messages, reply.text, errors);
  }
  throw new Error(
    `the ${label} failed validation twice; the raw reply is kept at ${path.relative(run.root, rawFile)}`,
  );
}

async function review(run, prepared) {
  const { provider, challenger } = prepared;
  for (const target of [provider, challenger]) {
    if (target) readApiKey(target, run.env);
  }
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

function printDryRun(out, manifest, dir) {
  const hosts = [manifest.provider, manifest.challenger]
    .filter(Boolean)
    .map((target) => target.host);
  out.write(
    [
      '[outside-review] dry run: nothing was sent.',
      `  files: ${manifest.fileCount}`,
      `  bytes: ${manifest.bytes}`,
      `  token estimate: ${manifest.tokenEstimate}`,
      `  calls: ${manifest.calls}`,
      `  destination: ${hosts.join(', ')}`,
      `  artifacts: ${dir}`,
      '  Re-run with --send to send it.',
      '',
    ].join('\n'),
  );
}

const runIdAt = (ms) => new Date(ms).toISOString().replace(/[-:.]/g, '');

/**
 * @param {{ values: Record<string, any>, apiKeyGiven?: boolean, root: string,
 *   env: Record<string, string|undefined>, presets: Record<string, object>,
 *   paths: { auditOutputDir: string, auditResultsDir: string },
 *   fetchImpl: typeof fetch, out: { write: (s: string) => void },
 *   sleep?: (ms: number) => Promise<void>, now?: () => number,
 *   confirmSend?: (manifest: object) => Promise<boolean> }} ctx
 *   `confirmSend` is asked for consent when `--send` was not given.
 * @returns {Promise<number>} 0; every refusal and failure throws
 */
export async function runOutsideReview(ctx) {
  const { values, root, presets, paths, out, now = Date.now } = ctx;
  const outsideDir = path.resolve(root, paths.auditOutputDir, 'outside');
  if (ctx.apiKeyGiven) refuseApiKeyFlag(values, presets);
  if (values.verdicts) return rerender(ctx, outsideDir);

  const prepared = preparePayload({ values, root, presets });
  const runId = runIdAt(now());
  const dir = path.join(outsideDir, runId);
  writeFileAtomic(path.join(dir, 'skeleton.md'), prepared.skeleton.markdown);
  writeFileAtomic(
    path.join(dir, 'manifest.json'),
    json({ runId, ...prepared.manifest }),
  );
  const send = values.send || (await ctx.confirmSend?.(prepared.manifest));
  if (!send) {
    printDryRun(out, prepared.manifest, path.relative(root, dir));
    return 0;
  }

  const run = {
    root,
    dir,
    env: ctx.env,
    effort: values.effort,
    fetchImpl: ctx.fetchImpl,
    sleep: ctx.sleep,
    usage: { input: 0, output: 0 },
  };
  const { kept, dropped } = await review(run, prepared);
  const doc = {
    runId,
    meta: {
      provider: prepared.provider.name,
      model: prepared.provider.model,
      scope: values.since
        ? `${values.scope} since ${values.since}`
        : values.scope,
      usage: run.usage,
    },
    kept,
    dropped,
  };
  writeFileAtomic(path.join(dir, FINDINGS_FILE), json(doc));
  writeReport(ctx, doc);
  return 0;
}
