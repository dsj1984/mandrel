/**
 * review-providers/code-review.js — a model bug review of the Story diff
 * through `claude --print --effort <input.effort ?? low>`. It asks only for
 * merge-blocking problems, so every parsed finding is `critical` and halts
 * close before auto-merge. The reviewer is handed the diff range, the Story
 * id and the diff text — never `acceptance[]`, which `acceptance-check.js`
 * judges in a call of its own.
 *
 * Cost is bounded by stripping context, not by pinning a model: an empty
 * OS temp cwd (no CLAUDE.md discovery), user-only settings, no MCP, no tools.
 *
 * A missing CLI throws at construction (the chain entry is optional). A
 * transient failure is retried once; a review still with no verdict records
 * one degraded gate via `getDegradations()` and returns no findings.
 * A diff over the cap is reviewed in file-aligned chunks, `MAX_IN_FLIGHT` at a
 * time, findings and gaps merged in chunk order. A call that times out is never
 * re-sent as is: a slice of two or more files is re-reviewed once as two
 * file-aligned halves. The timeout and the cap come from
 * `input.invokeTimeoutMs` / `maxChunkChars`. Source sections pack before tests
 * and docs, and every chunk is told it is a slice and handed the whole
 * changed-file manifest so a file changed in another chunk never reads as
 * unchanged. What went unchecked is recorded beside the findings: a truncated
 * file, files past the chunk bound and a chunk with no verdict by file name
 * (`coverage-partial`), a capped `<callers>` block by count (`context-reduced`).
 *
 * @typedef {import('./types.js').Finding}        Finding
 * @typedef {import('./types.js').ReviewInput}    ReviewInput
 * @typedef {import('./types.js').ReviewProvider} ReviewProvider
 * @typedef {import('./degraded-gates.js').GateDegradation} GateDegradation
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  spawnCaptureAsync,
  spawnCaptureNullableAsync,
} from '../../child-exec.js';
import { commentRulesSentence } from '../../comment-citations.js';
import { COMMENT_CITATIONS_CHECKER } from '../../config/comment-citation-install.js';
import { gitSpawn } from '../../git-utils.js';
import { PROJECT_ROOT } from '../../project-root.js';
import { concurrentMap } from '../../util/concurrent-map.js';
import { defaultSleep } from '../../util/sleep.js';
import { buildCallersSection } from './callers-context.js';
import {
  FINDINGS_SCHEMA_JSON,
  readAuthStatus,
  resolveVerdict,
} from './claude-verdict.js';
import { readDiff } from './generated-diff.js';
import { BUG_CLASS_RULE } from './parse-findings.js';
import {
  renderDepthDirective,
  renderExhaustiveDirective,
} from './review-depth.js';
import { renderReviewRules } from './review-guidance.js';
import { probeClaudeCli } from './security-review.js';

const claudeArgs = (effort) => [
  '--print',
  '--effort',
  effort,
  '--output-format',
  'json',
  '--json-schema',
  FINDINGS_SCHEMA_JSON,
  '--setting-sources',
  'user',
  '--strict-mcp-config',
  '--tools',
  '',
];
const AUTH_ARGS = Object.freeze(['auth', 'status', '--json']);
const DEFAULT_INVOKE_TIMEOUT_MS = 10 * 60 * 1000;
const AUTH_TIMEOUT_MS = 15 * 1000;
/** Larger diffs are reviewed in file-aligned chunks of at most this size. */
const DEFAULT_MAX_CHUNK_CHARS = 80_000;
/** Files packed past this many chunks are not reviewed; each is degraded by name. */
const MAX_REVIEW_CHUNKS = 6;
/** Calls one review step keeps in flight; the verifier and sweep share it. */
export const MAX_IN_FLIGHT = 3;
const DEGRADATION_BASE = Object.freeze({
  tool: 'code-review',
  gate: 'codeReview',
  surface: 'model-bug-review',
});

const PROMPT_HEAD =
  'You are reviewing the diff `{baseRef}...{headRef}` for Story #{ticketId} ' +
  'before it merges. {depthDirective}\n\n' +
  'Report ONLY problems you would block this merge for: a bug that makes ' +
  'the change behave incorrectly, crash, lose data, or break an existing ' +
  'caller. Do not report style, naming, refactoring ideas, missing tests or ' +
  'anything you would merge anyway. For each problem give the file, the ' +
  'line in the new version, why it is wrong, and how to show it fails (an ' +
  'input, command or test that exposes it). A `shortcut:` comment naming ' +
  'its ceiling and trigger is a decision, not a finding, unless this diff ' +
  'itself crosses the ceiling. {commentRules}\n\n' +
  `${BUG_CLASS_RULE}\n\n` +
  'Set `claim` when the problem rests on a checkable fact: ' +
  '{"kind":"path-absent","path":"<file>"} when a file the change needs is ' +
  'missing, or {"kind":"symbol-referenced","symbol":"<name>","path":"<its ' +
  'definition file>"} when a removed or renamed symbol still has callers, ' +
  'or {"kind":"file-unchanged","path":"<file>"} when the problem is that ' +
  'another file was not updated. Otherwise leave it null.\n\n' +
  '{scopeNote}{guidance}' +
  'Answer with a JSON object of this exact shape, no prose around it:\n\n' +
  '{"findings":[{"title":"...","body":"Why it is wrong: ... How to show it ' +
  'fails: ...","file":"...","line":1,"category":"bug","class":"...",' +
  '"instances":[{"file":"...","line":1}],"claim":null}]}\n\n' +
  'Emit {"findings":[]} if there is nothing you would block the merge for.\n\n';

const WHOLE_DIFF_NOTE =
  'The diff below is authoritative — files on disk may not reflect it. ';

/** @param {number} index - 1-based. */
const sliceNote = (index, total) =>
  `The diff below is chunk ${index} of ${total} of one change, split for ` +
  'size; files on disk may not reflect it. Every file in <manifest> is ' +
  'changed by this change, even when its hunks sit in another chunk: never ' +
  'report a listed file as unchanged or missing, and set a file-unchanged ' +
  'claim on any problem that rests on another file not being updated. ';

const TEST_PATH =
  /(?:^|\/)(?:__tests__|tests?|e2e|features)\/|\.(?:test|spec)\.|\.feature$/;
const DOCS_PATH = /(?:^|\/)docs\/|\.(?:md|mdx|txt)$/i;

/** Pack order: 0 source, 1 tests, 2 docs — the chunk bound falls on the last. */
function tierOf(file) {
  if (TEST_PATH.test(file)) return 1;
  return DOCS_PATH.test(file) ? 2 : 0;
}

const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function compareSections(a, b) {
  return (
    a.tier - b.tier ||
    compareText(path.posix.dirname(a.file), path.posix.dirname(b.file)) ||
    compareText(a.file, b.file)
  );
}

/**
 * Split a diff at `diff --git` boundaries into per-file sections.
 *
 * @returns {{ file: string, text: string }[]}
 */
function splitSections(diff) {
  const starts = [...diff.matchAll(/^diff --git /gm)].map((m) => m.index);
  if (starts[0] !== 0) starts.unshift(0);
  return starts.map((start, i) => {
    const text = diff.slice(start, starts[i + 1] ?? diff.length);
    const name =
      text.match(/^\+\+\+ b\/(.+)$/m) ??
      text.match(/^diff --git a\/.+ b\/(.+)$/m);
    return { file: name ? name[1] : '(unnamed)', text };
  });
}

/**
 * The first chunk with room for `section` at or after the last chunk holding
 * an earlier tier, so no test or doc sits in a chunk ahead of a source section.
 */
function openChunk(chunks, section, budget) {
  const floor = chunks.findLastIndex((c) => c.tier < section.tier);
  return chunks
    .slice(Math.max(floor, 0))
    .find((c) => c.size + section.text.length <= budget);
}

/**
 * First-fit, tier by tier, into chunks of at most `budget` characters; a
 * section over the budget gets a chunk of its own (truncated when reviewed).
 *
 * @param {{ file: string, text: string }[]} sections
 */
function packChunks(sections, budget) {
  const chunks = [];
  const ordered = sections
    .map((s) => ({ ...s, tier: tierOf(s.file) }))
    .sort(compareSections);
  for (const section of ordered) {
    const size = section.text.length;
    const open = openChunk(chunks, section, budget);
    if (open) {
      open.sections.push(section);
      open.size += size;
    } else {
      chunks.push({ sections: [section], size, tier: section.tier });
    }
  }
  return chunks;
}

/**
 * Two file-aligned halves of roughly equal size, pack order kept.
 *
 * @template {{ text: string }} T
 * @param {T[]} sections - two or more.
 * @returns {[T[], T[]]}
 */
function halve(sections) {
  const total = sections.reduce((n, s) => n + s.text.length, 0);
  let size = 0;
  const reached = sections.findIndex((s) => {
    size += s.text.length;
    return size >= total / 2;
  });
  const at = Math.min(Math.max(reached + 1, 1), sections.length - 1);
  return [sections.slice(0, at), sections.slice(at)];
}

const sectionsOf = (text) =>
  splitSections(text).filter((s) => s.text.length > 0);

/** @param {{ text: string }[]} sections */
const joinText = (sections) => sections.map((s) => s.text).join('');

/** @param {{ file: string }[]} sections */
const filesOf = (sections) => sections.map((s) => s.file).join(', ');

/**
 * The diff packed as the review packs it: at most `MAX_REVIEW_CHUNKS` texts,
 * each clipped to `maxChars`.
 *
 * @returns {string[]}
 */
export function diffChunks(text, maxChars = DEFAULT_MAX_CHUNK_CHARS) {
  if (text.length <= maxChars) return [text];
  return packChunks(sectionsOf(text), maxChars)
    .slice(0, MAX_REVIEW_CHUNKS)
    .map((c) => joinText(c.sections).slice(0, maxChars));
}

/** Every changed file, so a slice never reads another slice's file as unchanged. */
function manifestOf(sections) {
  const files = sections
    .map((s) => s.file)
    .filter((file) => file !== '(unnamed)');
  return `<manifest>\n${files.join('\n')}\n</manifest>\n`;
}

/** @param {Finding[]} findings */
function dedupeFindings(findings) {
  const seen = new Set();
  return findings.filter((f) => {
    const key = JSON.stringify([f.file, f.line, f.title]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * @param {ReviewInput} input
 * @param {string} callers - the `<callers>` section, or '' below `deep`.
 * @param {string} [scope] - the slice note and `<manifest>` of a chunk.
 */
function buildPrompt(input, diff, callers, cap, scope = WHOLE_DIFF_NOTE) {
  const truncated = diff.length > cap;
  const body = truncated ? diff.slice(0, cap) : diff;
  const note = truncated ? `\n[diff truncated at ${cap} characters]\n` : '';
  const head = PROMPT_HEAD.replace('{baseRef}', input.baseRef)
    .replace('{headRef}', input.headRef)
    .replace('{ticketId}', String(input.ticketId))
    .replace('{scopeNote}', scope)
    .replace(
      '{commentRules}',
      commentRulesSentence(
        input.ownedRules?.includes(COMMENT_CITATIONS_CHECKER) === true,
      ),
    )
    .replace(
      '{depthDirective}',
      renderDepthDirective(input.depth) +
        renderExhaustiveDirective(input.exhaustive),
    )
    .replace('{guidance}', () => renderReviewRules(input));
  return `${head}<diff>\n${body}${note}\n</diff>\n${callers}`;
}

/**
 * A Windows shell joins argv unquoted, which would drop `--tools ""` and
 * split the schema; quote each arg for the MSVCRT argv parser.
 */
function quoteWindowsArg(arg) {
  const escaped = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1');
  return `"${escaped}"`;
}

/**
 * Async, so close's concurrent gate children keep draining. Shared with the
 * critical verifier.
 *
 * @param {ReadonlyArray<string>} args
 * @param {{ cwd: string, input?: string, timeout: number, run?: Function, platform: string }} opts
 * @returns {Promise<{ status: number, stdout: string, stderr: string }>}
 */
export function runClaude(args, opts) {
  return spawnCaptureAsync('claude', ...claudeSpawn(args, opts));
}

/** `runClaude`, but a timeout, kill or spawn error stays `status: null`. */
function runClaudeNullable(args, opts) {
  return spawnCaptureNullableAsync('claude', ...claudeSpawn(args, opts));
}

/** The argv and spawn options both runners share. */
function claudeSpawn(args, { cwd, input, timeout, run, platform }) {
  const shell = platform === 'win32';
  return [
    shell ? args.map(quoteWindowsArg) : [...args],
    { cwd, input: input ?? '', shell, timeout, ...(run ? { run } : {}) },
  ];
}

/**
 * @param {ReviewInput} input
 */
function assertInput(input) {
  const { baseRef, headRef, ticketId } = input ?? {};
  if (!baseRef || !headRef) {
    throw new TypeError(
      '[code-review] runReview requires baseRef and headRef.',
    );
  }
  if (!Number.isInteger(ticketId) || ticketId <= 0) {
    throw new TypeError(
      '[code-review] runReview requires a positive integer ticketId.',
    );
  }
}

function runAuthStatus(runDir, deps, runner = runClaude) {
  return runner(AUTH_ARGS, {
    cwd: runDir,
    timeout: AUTH_TIMEOUT_MS,
    run: deps.authSpawnFn,
    platform: deps.platform,
  });
}

function runReviewer(runDir, prompt, effort, deps) {
  return runClaudeNullable(claudeArgs(effort), {
    cwd: runDir,
    input: prompt,
    timeout: deps.timeoutMs,
    run: deps.spawnFn,
    platform: deps.platform,
  });
}

/** The runner's SIGTERM reads as `claude`'s own exit 143, so time the call. */
async function timedReview(runDir, prompt, effort, deps) {
  const startedAt = deps.nowFn();
  const result = await runReviewer(runDir, prompt, effort, deps);
  const elapsed = deps.nowFn() - startedAt;
  return result.status !== 0 && elapsed >= deps.timeoutMs
    ? timeoutVerdict(result, deps.timeoutMs)
    : resolveVerdict(result);
}

/**
 * Preflight, then the review, both from a fresh OS temp dir removed after.
 *
 * @returns {Promise<{ findings: Finding[] } | { reason: string, retryable?: boolean }>}
 */
function reviewInTempDir(prompt, effort, deps) {
  return inTempDir(async (runDir) => {
    const auth = readAuthStatus(await runAuthStatus(runDir, deps));
    if (!auth.ok) return auth;
    deps.logger?.info?.(
      `[code-review] Invoking claude --print --effort ${effort} (${auth.detail})...`,
    );
    return timedReview(runDir, prompt, effort, deps);
  });
}

async function inTempDir(fn) {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mandrel-code-review-'));
  try {
    return await fn(runDir);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
}

/**
 * The review's auth preflight on its own, for a caller that must know before
 * any review runs. A timeout or spawn error is retryable — it says nothing
 * about the login.
 *
 * @returns {Promise<{ ok: true, detail: string } | { ok: false, reason: string, retryable?: boolean }>}
 */
function authPreflight(deps) {
  return inTempDir(async (runDir) => {
    const result = await runAuthStatus(runDir, deps, runClaudeNullable);
    if (result.status !== null) return readAuthStatus(result);
    return {
      ok: false,
      reason: `claude auth status could not run: ${result.stderr || 'timed out'}`,
      retryable: true,
    };
  });
}

/** Not retryable: the same prompt would only time out again. */
function timeoutVerdict({ status }, timeoutMs) {
  return {
    reason:
      `claude --print timed out after ${Math.round(timeoutMs / 1000)}s ` +
      `(status ${status ?? 'killed'}); raise ` +
      'delivery.codeReview.invokeTimeoutMs or lower ' +
      'delivery.codeReview.maxChunkChars',
    retryable: false,
    timedOut: true,
  };
}

async function pauseFor({ delayMs }, deps) {
  if (delayMs) await (deps.sleepFn ?? defaultSleep)(delayMs);
}

/** One invocation, re-run once when its failure is transient-shaped. */
async function reviewWithRetry(prompt, effort, deps) {
  const first = await reviewInTempDir(prompt, effort, deps);
  if (!first.retryable) return first;
  deps.logger?.warn?.(
    `[code-review] No verdict (${first.reason}); retrying once.`,
  );
  await pauseFor(first, deps);
  return reviewInTempDir(prompt, effort, deps);
}

/** @param {ReviewInput} input */
const effortOf = (input) => input.effort ?? 'low';

/** @param {ReviewInput} input */
const maxCharsOf = (input) => input.maxChunkChars ?? DEFAULT_MAX_CHUNK_CHARS;

function assertCliPresent(probeFn) {
  if (probeFn()) return;
  throw new Error(
    '[ReviewProviderFactory] codeReview provider "code-review" requires ' +
      'the `claude` CLI on PATH but it was not detected. Install the ' +
      'Claude Code CLI, or keep the entry `optional: true` so hosts ' +
      'without it skip the model bug review.',
  );
}

/**
 * @param {{
 *   probeFn?: () => boolean,
 *   gitSpawnFn?: typeof gitSpawn,
 *   spawnFn?: Function,
 *   authSpawnFn?: Function,
 *   sleepFn?: (ms: number) => Promise<void>,
 *   nowFn?: () => number,
 *   platform?: string,
 *   logger?: { info?: Function, warn?: Function },
 * }} [deps] - `spawnFn` / `authSpawnFn` replace the async runner for the
 *   review and the `claude auth status` preflight.
 * @returns {ReviewProvider & {
 *   getDegradations: () => GateDegradation[],
 *   preflight: () => ReturnType<typeof authPreflight>,
 * }}
 */
export function createCodeReviewProviderForRegistry(deps = {}) {
  assertCliPresent(deps.probeFn ?? probeClaudeCli);
  const gitSpawnFn = deps.gitSpawnFn ?? gitSpawn;
  const runDeps = {
    ...deps,
    platform: deps.platform ?? process.platform,
    nowFn: deps.nowFn ?? Date.now,
  };
  /** @type {GateDegradation[]} */
  let degradations = [];

  /** Record a not-checked slice without replacing the findings. */
  function noteDegradation(reason, kind) {
    degradations.push({ ...DEGRADATION_BASE, kind, reason });
    deps.logger?.warn?.(`[code-review] Not checked: ${reason}.`);
  }

  function settle(verdict) {
    if (!('reason' in verdict)) return verdict.findings;
    degradations.push({
      ...DEGRADATION_BASE,
      kind: 'verdict-missing',
      reason: verdict.reason,
    });
    deps.logger?.warn?.(`[code-review] No verdict: ${verdict.reason}.`);
    return [];
  }

  /**
   * No chunk with a verdict is a review with none: one record naming every
   * file. Otherwise each chunk without one is a partial gap.
   */
  function noteChunkGaps(failed, total) {
    if (failed.length > 0 && failed.length === total) {
      const reasons = [...new Set(failed.map((f) => f.reason))].join('; ');
      const files = failed.map((f) => f.files).join(', ');
      noteDegradation(`no verdict for ${files}: ${reasons}`, 'verdict-missing');
      return;
    }
    for (const { files, reason } of failed) {
      noteDegradation(`no verdict for ${files}: ${reason}`, 'coverage-partial');
    }
  }

  /**
   * Each slice with its verdict; a timed-out multi-file slice is halved once.
   * The halves run one after the other, so a slice never holds more than one
   * of the `MAX_IN_FLIGHT` calls.
   */
  async function reviewSlice(run, sections, promptFor) {
    const call = (part, half) =>
      reviewWithRetry(promptFor(part, half), effortOf(run.input), run.deps);
    const verdict = await call(sections, null);
    if (!verdict.timedOut || sections.length < 2) {
      return [{ sections, verdict }];
    }
    deps.logger?.warn?.(
      `[code-review] ${verdict.reason}; re-reviewing as two halves.`,
    );
    const results = [];
    for (const [half, part] of halve(sections).entries()) {
      results.push({ sections: part, verdict: await call(part, half) });
    }
    return results;
  }

  /** Merged, de-duplicated findings; each slice with no verdict is a gap. */
  function collect(results) {
    const findings = [];
    const failed = [];
    for (const { sections, verdict } of results) {
      if ('reason' in verdict) {
        failed.push({ files: filesOf(sections), reason: verdict.reason });
      } else findings.push(...verdict.findings);
    }
    noteChunkGaps(failed, results.length);
    return dedupeFindings(findings);
  }

  /** A diff within the cap: one call, its halves told they are slices. */
  async function reviewWhole(run, text) {
    const sections = sectionsOf(text);
    const cap = maxCharsOf(run.input);
    const results = await reviewSlice(run, sections, (part, half) =>
      half === null
        ? buildPrompt(run.input, text, run.callers, cap)
        : buildPrompt(
            run.input,
            joinText(part),
            run.callers,
            cap,
            sliceNote(half + 1, 2) + manifestOf(sections),
          ),
    );
    const [only] = results;
    return results.length === 1 && !only.verdict.timedOut
      ? settle(only.verdict)
      : collect(results);
  }

  /**
   * The `<callers>` block, guidance, the slice note and the manifest ride every chunk,
   * so they come out of the budget; chunk numbers are one digit, so the
   * note's length is fixed before packing.
   */
  async function reviewInChunks(run, text) {
    const { input, callers } = run;
    const sections = sectionsOf(text);
    const manifest = manifestOf(sections);
    const budget =
      maxCharsOf(input) -
      callers.length -
      renderReviewRules(input).length -
      manifest.length -
      sliceNote(MAX_REVIEW_CHUNKS, MAX_REVIEW_CHUNKS).length;
    const chunks = packChunks(sections, budget);
    const overflow = chunks
      .splice(MAX_REVIEW_CHUNKS)
      .flatMap((c) => c.sections.map((s) => s.file));
    if (overflow.length > 0) {
      noteDegradation(
        `review bounded at ${MAX_REVIEW_CHUNKS} chunks: ${overflow.length} ` +
          `file(s) not reviewed: ${overflow.join(', ')}`,
        'coverage-partial',
      );
    }
    for (const chunk of chunks.filter((c) => c.size > budget)) {
      noteDegradation(
        `${filesOf(chunk.sections)} truncated at ${budget} characters: ` +
          `${chunk.size - budget} characters not reviewed`,
        'coverage-partial',
      );
    }
    const results = await concurrentMap(
      chunks,
      (chunk, index) => {
        const scope = sliceNote(index + 1, chunks.length) + manifest;
        return reviewSlice(run, chunk.sections, (part) =>
          buildPrompt(input, joinText(part), callers, budget, scope),
        );
      },
      { concurrency: MAX_IN_FLIGHT },
    );
    return collect(results.flat());
  }

  return {
    async runReview(input) {
      degradations = [];
      assertInput(input);
      const diff = readDiff(gitSpawnFn, input, PROJECT_ROOT);
      if ('reason' in diff) return settle(diff);
      if (diff.text.trim().length === 0) return [];
      const callers = buildCallersSection({
        diff: diff.text,
        input,
        cwd: PROJECT_ROOT,
        gitSpawnFn,
      });
      if (callers.reason) noteDegradation(callers.reason, 'context-reduced');
      const run = {
        input,
        callers: callers.text,
        deps: {
          ...runDeps,
          timeoutMs: input.invokeTimeoutMs ?? DEFAULT_INVOKE_TIMEOUT_MS,
        },
      };
      return diff.text.length > maxCharsOf(input)
        ? reviewInChunks(run, diff.text)
        : reviewWhole(run, diff.text);
    },
    getDegradations() {
      return degradations.map((d) => ({ ...d }));
    },
    preflight() {
      return authPreflight(runDeps);
    },
  };
}
