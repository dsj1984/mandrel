/**
 * The operator alert for a Story entering `agent::blocked`: one line of
 * caller-described context, sent webhook-only at severity `high`.
 */

import { redactErrorMessage } from '../error-redactor.js';
import { Logger } from '../Logger.js';

const BLOCK_TEXT_CAP = 200;
const TITLE_CAP = 80;
const CONTROL_CHARS = /\p{Cc}/gu;

/** Caller text bound for an external service: one line, redacted, capped. */
export function sanitizeBlockText(value) {
  if (value === undefined || value === null) return '';
  const oneLine = String(value).replace(/\s+/g, ' ').replace(CONTROL_CHARS, '');
  return redactErrorMessage(oneLine).trim().slice(0, BLOCK_TEXT_CAP);
}

function issueUrl(id, { owner, repo } = {}) {
  return owner && repo
    ? `https://github.com/${owner}/${repo}/issues/${id}`
    : '';
}

function labelled(label, value) {
  const text = sanitizeBlockText(value);
  return text ? `${label}${text}` : '';
}

/**
 * @param {{
 *   ticket: { id: number, title?: string },
 *   block?: { reason?: string, phase?: string, resume?: string, prUrl?: string },
 *   github?: { owner?: string, repo?: string },
 * }} args
 * @returns {string} Each part omitted when absent.
 */
export function renderBlockedAlert({ ticket, block = {}, github = {} }) {
  const title = ticket.title ? ` — ${ticket.title.slice(0, TITLE_CAP)}` : '';
  return [
    `Story blocked${title}`,
    labelled('reason: ', block.reason),
    labelled('phase: ', block.phase),
    labelled('resume: ', block.resume),
    issueUrl(ticket.id, github ?? {}),
    labelled('PR: ', block.prUrl),
  ]
    .filter(Boolean)
    .join(' · ');
}

function alertPayload(ticketId, ticketSnapshot, opts) {
  const block = opts.block ?? {};
  const phase = sanitizeBlockText(block.phase);
  return {
    severity: 'high',
    message: renderBlockedAlert({
      ticket: { id: ticketId, title: ticketSnapshot?.title },
      block,
      github: opts.config?.github,
    }),
    event: 'state-transition',
    level: 'story',
    ...(phase ? { phase } : {}),
  };
}

/**
 * Webhook only (each block site already posted its `friction` comment), and
 * awaited because CLI entry points exit as soon as `main` resolves. Never
 * throws.
 *
 * @param {{ notify: Function, ticketId: number, ticketSnapshot: object|null, opts: object, provider: object }} args
 */
export async function dispatchBlockedAlert({
  notify,
  ticketId,
  ticketSnapshot,
  opts,
  provider,
}) {
  try {
    await notify(ticketId, alertPayload(ticketId, ticketSnapshot, opts), {
      skipComment: true,
      provider,
      config: opts.config,
    });
  } catch (err) {
    Logger.warn(
      `[Ticketing] blocked alert failed for #${ticketId}: ${err?.message ?? err}`,
    );
  }
}
