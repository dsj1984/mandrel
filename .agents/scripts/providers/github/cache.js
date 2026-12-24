/**
 * GitHub Provider — per-instance ticket cache. No TTL: `peekFresh` bounds age
 * per call, and a write replaces or drops its ticket's entry.
 *
 * Reads in flight are shared through `load`. Each `set`, `invalidate` or newer
 * `load` of a ticket supersedes the read in flight: that read still answers
 * whoever awaits it, but its older answer is never stored.
 *
 * @param {{ now?: () => number }} [opts]
 * @returns {{
 *   has(ticketId: number): boolean,
 *   peek(ticketId: number): object|undefined,
 *   peekFresh(ticketId: number, maxAgeMs: number): object|undefined,
 *   set(ticketId: number, ticket: object): void,
 *   primeIfAbsent(ticket: object): void,
 *   pending(ticketId: number): Promise<object>|undefined,
 *   load(ticketId: number, read: () => Promise<object>): Promise<object>,
 *   invalidate(ticketId: number): void,
 * }}
 */
export function createInlineTicketCache({ now = Date.now } = {}) {
  /** @type {Map<number, { ticket: object, insertedAt: number }>} */
  const store = new Map();
  /** @type {Map<number, Promise<object>>} The newest read in flight. */
  const reads = new Map();

  function set(ticketId, ticket) {
    reads.delete(ticketId);
    store.set(ticketId, { ticket, insertedAt: now() });
  }

  function load(ticketId, read) {
    const isNewest = () => reads.get(ticketId) === current;
    const current = read().then(
      (ticket) => {
        if (isNewest()) set(ticketId, ticket);
        return ticket;
      },
      (err) => {
        if (isNewest()) reads.delete(ticketId);
        throw err;
      },
    );
    reads.set(ticketId, current);
    return current;
  }

  function primeIfAbsent(ticket) {
    if (!ticket || typeof ticket.id !== 'number') return;
    if (store.has(ticket.id)) return;
    if (!ticket.labelSet && Array.isArray(ticket.labels)) {
      ticket.labelSet = new Set(ticket.labels);
    }
    store.set(ticket.id, { ticket, insertedAt: now() });
  }

  return {
    has(ticketId) {
      return store.has(ticketId);
    },

    peek(ticketId) {
      return store.get(ticketId)?.ticket;
    },

    peekFresh(ticketId, maxAgeMs) {
      const entry = store.get(ticketId);
      if (!entry) return undefined;
      if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) return undefined;
      if (now() - entry.insertedAt >= maxAgeMs) return undefined;
      return entry.ticket;
    },

    set,

    primeIfAbsent,

    pending(ticketId) {
      return reads.get(ticketId);
    },

    load,

    invalidate(ticketId) {
      reads.delete(ticketId);
      store.delete(ticketId);
    },
  };
}
