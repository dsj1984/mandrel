/**
 * How a resolve reads tickets: from one open-Story listing where it can,
 * several at a time where it cannot.
 *
 * @module lib/orchestration/ticket-reads
 */

import { Logger } from '../Logger.js';
import { TYPE_LABELS } from '../label-constants.js';
import { isEpicTicket } from './epic-container.js';

/** Modest enough for GitHub's secondary rate limits. */
export const FETCH_CONCURRENCY = 5;

/**
 * Every open Story, in one labelled list query. Never rejects, so the caller
 * can tell a failed listing from an empty one.
 *
 * @param {object} provider
 * @returns {Promise<{ tickets: object[], error?: string }>}
 */
export async function listOpenStories(provider) {
  if (typeof provider?.listTicketsByLabel !== 'function') {
    return { tickets: [], error: 'the provider cannot list issues by label' };
  }
  try {
    const tickets = await provider.listTicketsByLabel({
      state: 'open',
      labels: TYPE_LABELS.STORY,
    });
    return { tickets: Array.isArray(tickets) ? tickets : [] };
  } catch (err) {
    return { tickets: [], error: String(err?.message ?? err) };
  }
}

/**
 * One listing answers for every open Story; a single Story id is not worth
 * it. A failed listing leaves the single reads to answer.
 */
export async function primeFromListing(provider, ids) {
  const single =
    ids.length === 1 && !isEpicTicket(await provider.getTicket(ids[0]));
  if (single) return;
  const { tickets, error } = await listOpenStories(provider);
  if (error) {
    Logger.warn(
      `[resolve-stories] Could not list the open Stories (${error}) — reading each one instead.`,
    );
  }
  provider.primeTickets(tickets);
}
