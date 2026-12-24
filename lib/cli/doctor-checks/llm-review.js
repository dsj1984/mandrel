import fs from 'node:fs';
import { resolveDeliveryHost } from '../../../.agents/scripts/lib/config/delivery-host.js';
import { DEFAULT_REVIEW_PROVIDERS } from '../../../.agents/scripts/lib/config/review-chain-default.js';
import { probeOrderFor } from '../../../.agents/scripts/lib/config/review-provider-clis.js';
import { readEffectiveAgentrc } from './effective-agentrc.js';
import { spawn } from './spawn.js';

/** What a host without any usable reviewer means, and the way out. */
function noReviewDetail(clis, pinned) {
  const named = (clis.size > 0 ? [...clis] : ['claude', 'codex'])
    .map((cli) => `\`${cli}\``)
    .join(' or ');
  const unpin = pinned ? ', or change the pinned codeReview.providers' : '';
  return `no review will run on this host: ${named} is not on PATH — install ${named} and sign in${unpin}`;
}

/**
 * `delivery.codeReview.providers` from `.agentrc.json` with
 * `.agentrc.local.json` merged over it; unset or empty is the default chain.
 *
 * @param {{ readFileSync: Function }} fsImpl
 * @returns {{ entries: ReadonlyArray<object>, pinned: boolean }}
 */
function readReviewChain(projectRoot, fsImpl) {
  const effective = readEffectiveAgentrc(projectRoot, fsImpl);
  const providers = effective?.delivery?.codeReview?.providers;
  return Array.isArray(providers) && providers.length > 0
    ? { entries: providers, pinned: true }
    : { entries: DEFAULT_REVIEW_PROVIDERS, pinned: false };
}

async function firstOnPath(clis, onPath) {
  for (const cli of clis) {
    if (await onPath(cli)) return cli;
  }
  return undefined;
}

/** The invoking host, or this check's failure for an unrecognised value. */
function invokingHost(env) {
  try {
    return { resolved: resolveDeliveryHost({ env }) };
  } catch (err) {
    return {
      failure: {
        ok: false,
        detail: err.message,
        remedy: 'Set MANDREL_HOST to claude or codex, or unset it.',
      },
    };
  }
}

const hostPhrase = ({ host, source }) =>
  host ? `host ${host} via ${source}` : 'no host signal';

/**
 * Which CLI will serve each LLM provider in the effective review chain for
 * the invoking host, probed host-first as the review does. Fails only for a
 * pinned non-optional provider whose CLI is missing — the same hard failure
 * close would hit at construction — or an unrecognised `MANDREL_HOST`.
 *
 * @param {{
 *   projectRoot?: string,
 *   cwd?: () => string,
 *   runner?: (cmd: string, args: string[], opts?: object) => { status: number|null },
 *   fsImpl?: { readFileSync: Function, existsSync: Function },
 *   platform?: string,
 *   env?: NodeJS.ProcessEnv,
 * }} [opts]
 * @returns {Promise<{ ok: boolean, detail: string, remedy?: string }>}
 */
export async function runLlmReviewProvider({
  projectRoot,
  cwd,
  runner = spawn,
  fsImpl = fs,
  platform = process.platform,
  env = process.env,
} = {}) {
  const { resolved, failure } = invokingHost(env);
  if (failure) return failure;
  const root = projectRoot ?? (cwd ?? (() => process.cwd()))();
  const { entries, pinned } = readReviewChain(root, fsImpl);
  const seen = new Map();
  const onPath = async (cli) => {
    if (!seen.has(cli)) {
      const r = await runner(cli, ['--version'], {
        shell: platform === 'win32',
        timeout: 5000,
      });
      seen.set(cli, r?.status === 0);
    }
    return seen.get(cli);
  };

  const served = [];
  const missing = [];
  const wanted = new Set();
  for (const entry of entries) {
    const clis = probeOrderFor(entry?.name, resolved.host);
    if (!clis) continue;
    for (const cli of clis) wanted.add(cli);
    const cli = await firstOnPath(clis, onPath);
    if (cli) served.push(`${entry.name} via ${cli}`);
    else if (entry.optional !== true) missing.push(entry.name);
  }

  if (missing.length > 0) {
    return {
      ok: false,
      detail: `codeReview.providers pins ${missing.join(', ')} without optional: true, but its CLI is not on PATH — close would fail at review`,
      remedy:
        'Install the missing CLI (`claude` or `codex`), mark the entry `optional: true`, or remove it from codeReview.providers.',
    };
  }
  if (served.length === 0) {
    return {
      ok: true,
      detail: noReviewDetail(wanted, pinned),
    };
  }
  return {
    ok: true,
    detail: `${pinned ? 'pinned' : 'default'} chain reviews with ${served.join(', ')} (${hostPhrase(resolved)})`,
  };
}
