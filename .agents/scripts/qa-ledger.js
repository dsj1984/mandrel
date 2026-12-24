#!/usr/bin/env node

/**
 * qa-ledger.js — the one command behind `/qa-run`, `/qa-explore` and
 * `/qa-assist`: start a session, record findings, triage them. It prints JSON
 * on stdout and never files, plans or labels anything on GitHub.
 */

import { createHash } from 'node:crypto';
import path from 'node:path';
import process from 'node:process';
import { parseArgs } from 'node:util';

import { runAsCli } from './lib/cli-utils.js';
import { PROJECT_ROOT, resolveConfig } from './lib/config-resolver.js';
import { routeFinding } from './lib/findings/route-finding.js';
import { routeAllOutputToStderr } from './lib/Logger.js';
import { createProvider } from './lib/provider-factory.js';
import { filterConsoleMessages } from './lib/qa/console-allowlist.js';
import { appendItems, patchItems, redactItem } from './lib/qa/ledger-store.js';
import { resolveQaSession } from './lib/qa/qa-session.js';
import { redactEvidence } from './lib/qa/redact-evidence.js';
import {
  QA_MODE_FIELDS,
  resolveQaContract,
  resolveQaEnvironment,
} from './lib/qa/resolve-qa-contract.js';
import {
  listSelectable,
  resolveSelection,
  sortScenarios,
} from './lib/qa/resolve-selection.js';
import {
  buildQaSeed,
  itemFingerprint,
  toFinding,
} from './lib/qa/triage-seed.js';
import { writeFileAtomic } from './lib/util/atomic-write.js';
import { toPosix } from './lib/util/paths.js';

const SESSION_OPTION = { 'session-id': { type: 'string' } };

const VERBS = {
  start: {
    run: runStart,
    options: {
      ...SESSION_OPTION,
      mode: { type: 'string' },
      env: { type: 'string' },
      selector: { type: 'string', multiple: true },
    },
  },
  add: {
    run: runAdd,
    options: {
      ...SESSION_OPTION,
      console: { type: 'boolean' },
      surface: { type: 'string' },
      environment: { type: 'string' },
      class: { type: 'string' },
      severity: { type: 'string' },
    },
  },
  triage: {
    run: runTriage,
    options: {
      ...SESSION_OPTION,
      decide: { type: 'string' },
      link: { type: 'string' },
    },
  },
};

function scopeOf(contract, selectors, { repoRoot }) {
  const featureRoots = contract.featureRoots.map((root) =>
    path.resolve(repoRoot, root),
  );
  const relative = (file) => toPosix(path.relative(repoRoot, file));
  if (selectors.length === 0) {
    return { selectable: listSelectable({ featureRoots, repoRoot }) };
  }
  const matched = selectors.flatMap((selector) =>
    resolveSelection({ featureRoots, repoRoot, selector }),
  );
  return {
    scenarios: sortScenarios(matched).map((s) => ({
      file: relative(s.file),
      line: s.line,
      title: s.scenarioTitle,
      tags: s.tags,
    })),
  };
}

function assertMode(mode, selectors) {
  if (!mode || !Object.hasOwn(QA_MODE_FIELDS, mode)) {
    throw new Error(
      `start needs --mode, one of: ${Object.keys(QA_MODE_FIELDS).join(', ')}`,
    );
  }
  if (mode !== 'run' && selectors.length > 0) {
    throw new Error(
      '--selector scopes a scenario sweep; use it with --mode run',
    );
  }
}

/** Resolves everything a session needs. Writes nothing. */
function runStart(values, deps) {
  const { config, repoRoot, env } = deps;
  const selectors = values.selector ?? [];
  assertMode(values.mode, selectors);
  const contract = resolveQaContract(config, { mode: values.mode });
  const environment = resolveQaEnvironment(contract, values.env, { repoRoot });
  const session = resolveQaSession({
    sessionId: values['session-id'],
    config,
    env,
  });
  return {
    sessionId: session.sessionId,
    ledgerPath: session.ledgerPath,
    resumed: session.reused,
    backlog: session.backlog.map(redactItem),
    unreadableLines: session.unreadableLines,
    environment: { ...environment, isDefault: !values.env },
    environments: Object.entries(contract.environments).map(
      ([name, { baseUrl }]) => ({ name, baseUrl }),
    ),
    personas: contract.personas,
    fixturesManifest: contract.fixturesManifest,
    designTokens: contract.designTokens,
    ...(values.mode === 'run' ? scopeOf(contract, selectors, deps) : {}),
  };
}

/** `start` invents an id when none is given; no later call may. */
function openSession(values, { config, env }) {
  const sessionId = values['session-id'] || env.QA_SESSION_ID;
  if (!sessionId?.trim()) {
    throw new Error('--session-id is required: pass the one `start` printed');
  }
  return resolveQaSession({ sessionId, config, env });
}

async function readJson(readStdin) {
  const text = await readStdin();
  try {
    return JSON.parse(text);
  } catch {
    // The parser's own message quotes the input, which is not redacted yet.
    throw new Error('nothing was recorded — stdin is not valid JSON');
  }
}

/** An entry with no level cannot be judged, so it is refused, not dropped. */
function assertConsoleLog(log) {
  if (!Array.isArray(log)) {
    throw new Error(
      'nothing was recorded — a console log is a JSON array of { level, text }',
    );
  }
  const bad = log.findIndex((m) => !(m?.level ?? m?.type ?? m?.severity));
  if (bad !== -1) {
    throw new Error(
      `nothing was recorded — console message ${bad + 1} has no \`level\``,
    );
  }
}

const CONSOLE_FLAGS = Object.freeze([
  ['surface', 'coverage'],
  ['environment', 'environment'],
  ['class', 'class'],
  ['severity', 'severity'],
]);

function consoleItems(log, values, config) {
  assertConsoleLog(log);
  const { consoleAllowlist } = resolveQaContract(config, { mode: 'explore' });
  const given = CONSOLE_FLAGS.filter(([flag]) => values[flag] !== undefined);
  return filterConsoleMessages(
    log,
    consoleAllowlist,
    Object.fromEntries(given.map(([flag, field]) => [field, values[flag]])),
  );
}

function capturedItems(input) {
  const items = Array.isArray(input) ? input : [input];
  if (items.length === 0) throw new Error('stdin holds no item to record');
  return items;
}

function assertAddFlags(values) {
  const stray = CONSOLE_FLAGS.find(([flag]) => values[flag] !== undefined);
  if (stray && !values.console) {
    throw new Error(
      `--${stray[0]} applies to --console only; set the field on the item`,
    );
  }
}

async function runAdd(values, deps) {
  assertAddFlags(values);
  const { sessionId, ledgerPath } = openSession(values, deps);
  const input = await readJson(deps.readStdin);
  const items = values.console
    ? consoleItems(input, values, deps.config)
    : capturedItems(input);
  return { sessionId, ledgerPath, added: appendItems(ledgerPath, items) };
}

const uncheckedAnswer = (reason) => ({ checked: false, reason });

function answerFrom({ decision, matchedIssue }) {
  return {
    checked: true,
    decision,
    issue: matchedIssue && {
      number: matchedIssue.number,
      state: matchedIssue.state,
      url: matchedIssue.html_url ?? null,
    },
  };
}

/** One redacted line: the reason is printed and may quote the request. */
function reasonOf(err) {
  return redactEvidence(String(err?.message ?? err)).split('\n', 1)[0];
}

/**
 * What GitHub already knows about each item. The client retries on its own, so
 * after one failure the rest are not asked: they would wait on the same fault.
 */
async function askGitHub(items, { config, makeProvider }) {
  const answers = [];
  let failure = null;
  let provider = null;
  for (const item of items) {
    if (failure === null) {
      try {
        provider ??= makeProvider(config);
        const searchIssues = (sha) => provider.searchIssues({ query: sha });
        const route = await routeFinding(toFinding(item), { searchIssues });
        answers.push(answerFrom(route));
        continue;
      } catch (err) {
        failure = reasonOf(err);
      }
    }
    answers.push(uncheckedAnswer(failure));
  }
  return answers;
}

const DECISION_RE = /^(L\d+)=(file|defer|dismiss)$/;
const LINK_RE = /^(L\d+)=#?([1-9]\d*)$/;

/** @returns {Map<string, string>} Value per item id. */
function parsePairs(raw, pattern, shape) {
  const pairs = new Map();
  for (const part of raw.split(',').map((p) => p.trim())) {
    const match = pattern.exec(part);
    if (!match) throw new Error(`"${part}" is not of the form ${shape}`);
    if (pairs.has(match[1])) throw new Error(`${match[1]} is given twice`);
    pairs.set(match[1], match[2]);
  }
  return pairs;
}

function mapValues(map, fn) {
  return new Map([...map].map(([key, value]) => [key, fn(value)]));
}

/** Named after the items it holds, so planning one seed never loses another. */
function seedPathFor({ sessionId, ledgerPath }, items) {
  const key = items.map((item) => `${item.id}:${itemFingerprint(item)}`).join();
  const hash = createHash('sha1').update(key).digest('hex').slice(0, 8);
  return path.join(path.dirname(ledgerPath), `${sessionId}-seed-${hash}.md`);
}

function recordDecisions(session, raw) {
  const decisions = parsePairs(raw, DECISION_RE, 'L1=file|defer|dismiss');
  let seedPath = null;
  const decided = patchItems(
    session.ledgerPath,
    mapValues(decisions, (disposition) => ({ disposition })),
    (items) => {
      const toFile = items.filter((item) => item.disposition === 'file');
      if (toFile.length === 0) return;
      seedPath = seedPathFor(session, toFile);
      writeFileAtomic(seedPath, buildQaSeed(toFile));
    },
  );
  return {
    decided: decided.map(({ id, disposition }) => ({ id, disposition })),
    seedPath,
    nextCommand: seedPath && `/mandrel-plan --seed-file ${seedPath}`,
  };
}

function recordLinks({ ledgerPath }, raw, { config }) {
  const links = parsePairs(raw, LINK_RE, 'L1=<issue number>');
  const { owner, repo } = config.github ?? {};
  if (!owner || !repo) {
    throw new Error(
      '--link needs github.owner and github.repo in .agentrc.json',
    );
  }
  const linked = patchItems(
    ledgerPath,
    mapValues(links, (number) => ({
      disposition: 'file',
      routedTo: {
        issue: Number(number),
        url: `https://github.com/${owner}/${repo}/issues/${number}`,
        kind: 'story',
      },
    })),
  );
  return { linked: linked.map(({ id, routedTo }) => ({ id, routedTo })) };
}

async function runTriage(values, deps) {
  if (values.decide !== undefined && values.link !== undefined) {
    throw new Error('--decide and --link are separate calls');
  }
  const session = openSession(values, deps);
  const where = {
    sessionId: session.sessionId,
    ledgerPath: session.ledgerPath,
  };
  if (values.decide !== undefined) {
    return { ...where, ...recordDecisions(session, values.decide) };
  }
  if (values.link !== undefined) {
    return { ...where, ...recordLinks(session, values.link, deps) };
  }
  const answers = await askGitHub(session.backlog, deps);
  return {
    ...where,
    unreadableLines: session.unreadableLines,
    items: session.backlog.map((item, i) => ({
      ...redactItem(item),
      github: answers[i],
    })),
  };
}

async function readProcessStdin() {
  if (process.stdin.isTTY) throw new Error('pipe the JSON to record on stdin');
  let text = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

/**
 * @param {string[]} argv
 * @param {{ config?: object, env?: NodeJS.ProcessEnv, repoRoot?: string,
 *   readStdin?: () => Promise<string>|string,
 *   makeProvider?: (config: object) => object }} [deps]
 * @returns {Promise<object>} The JSON envelope the command prints.
 */
export async function runQaLedger(argv, deps = {}) {
  const [name, ...args] = argv;
  if (!name || !Object.hasOwn(VERBS, name)) {
    throw new Error(`expected a verb: ${Object.keys(VERBS).join(', ')}`);
  }
  const { run, options } = VERBS[name];
  const { values } = parseArgs({ args, options, strict: true });
  return run(values, {
    config: deps.config ?? resolveConfig(),
    env: process.env,
    repoRoot: PROJECT_ROOT,
    readStdin: readProcessStdin,
    makeProvider: createProvider,
    ...deps,
  });
}

/** The message alone: a workflow relays it to the operator verbatim. */
function reportFailure(err) {
  process.stderr.write(`[qa-ledger] ${err?.message ?? err}\n`);
  process.exitCode = 1;
}

async function main() {
  routeAllOutputToStderr();
  const envelope = await runQaLedger(process.argv.slice(2));
  process.stdout.write(`${JSON.stringify(envelope, null, 2)}\n`);
}

runAsCli(import.meta.url, main, {
  source: 'qa-ledger',
  onError: reportFailure,
  // A refused lookup is an answer here: the item is reported unchecked.
  ownsRateLimit: true,
  usage: {
    invocation:
      'node .agents/scripts/qa-ledger.js (start | add | triage) [options]',
    summary:
      'Start a QA session, record redacted findings on its ledger, and triage them into a /mandrel-plan seed. Prints JSON.',
    flags: [
      [
        '--session-id <id>',
        'The session to open (or QA_SESSION_ID). start invents one when it is absent; add and triage require it.',
      ],
      [
        '--mode <run|explore|assist>',
        'start: the workflow asking. Only what it reads must be configured.',
      ],
      [
        '--env <name|url>',
        'start: a qa.environments name, or a URL on its origin. Absent, the default environment is used and marked isDefault.',
      ],
      [
        '--selector <selector>',
        'start --mode run: feature:<id>, tag:<expression> or domain:<name>; repeatable. Absent, what can be selected is listed.',
      ],
      [
        '--console',
        'add: stdin is a console log, a JSON array of { level, text }. Each error the allowlist does not match is recorded.',
      ],
      ['--surface <label>', 'add --console: the surface it was captured on.'],
      ['--environment <name>', 'add --console: the environment.'],
      ['--class <class>', 'add --console: default product-bug.'],
      ['--severity <level>', 'add --console: default medium.'],
      [
        '--decide <L1=file,L2=defer>',
        'triage: record file, defer or dismiss per item, and write one plan seed for the items to file.',
      ],
      ['--link <L1=4712>', 'triage: record the Story each filed item became.'],
    ],
    notes: [
      'add reads one JSON item or a JSON array on stdin. title, class, severity, evidence, coverage and missingTest are required; locus, environment, method, notes and relates are optional.',
      'triage with neither --decide nor --link lists the backlog with what GitHub already knows about each item.',
    ],
  },
});
