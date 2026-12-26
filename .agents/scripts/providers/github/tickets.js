/**
 * GitHub Provider — TicketGateway: issue CRUD plus the per-instance ticket
 * cache shared across gateways. `hooks` carries cross-gateway concerns
 * (Project V2 board add).
 */

import { addIssueToBoard } from './board-add.js';
import { createInlineTicketCache } from './cache.js';
import { withTransientRetry } from './errors.js';
import { issueToTicket } from './mappers.js';
import {
  defaultRetryWarn,
  paginateRest,
  parseApiJson,
} from './request-helpers.js';

/**
 * The ticket a write's response carries, or `null` when it is not that whole
 * issue (empty, unparseable, or a partial shape).
 *
 * @param {number} ticketId
 * @param {{ stdout?: string }} result
 */
function answeredTicket(ticketId, result) {
  let issue;
  try {
    issue = parseApiJson(result);
  } catch {
    return null;
  }
  const whole =
    issue?.number === Number(ticketId) &&
    typeof issue.state === 'string' &&
    Array.isArray(issue.labels) &&
    Array.isArray(issue.assignees);
  return whole ? issueToTicket(issue) : null;
}

export class TicketGateway {
  /**
   * @param {{
   *   gh: object,
   *   owner: string,
   *   repo: string,
   *   hooks?: {
   *     addItemToProject?: (nodeId: string) => Promise<unknown>,
   *     getProjectNumber?: () => number|null,
   *   },
   *   cache?: ReturnType<typeof createInlineTicketCache>,
   * }} deps
   */
  constructor({ gh, owner, repo, hooks = {}, cache } = {}) {
    this._gh = gh;
    this.owner = owner;
    this.repo = repo;
    this._hooks = hooks;
    this._cache = cache ?? createInlineTicketCache();
  }

  /** Shared with sibling gateways so their mutations can invalidate it. */
  get cache() {
    return this._cache;
  }

  /**
   * Answered from the cache or a read already on its way. `fresh: true` always
   * sends its own request; `maxAgeMs` refuses an older cached answer.
   *
   * @param {number} ticketId
   * @param {{ fresh?: boolean, maxAgeMs?: number }} [opts]
   */
  async getTicket(ticketId, opts = {}) {
    const held = opts.fresh ? undefined : this._heldTicket(ticketId, opts);
    return held ?? this._cache.load(ticketId, () => this._readTicket(ticketId));
  }

  _heldTicket(ticketId, { maxAgeMs }) {
    const cached = Number.isFinite(maxAgeMs)
      ? this._cache.peekFresh(ticketId, maxAgeMs)
      : this._cache.peek(ticketId);
    return cached ?? this._cache.pending(ticketId);
  }

  /**
   * @field-manifest /repos/{owner}/{repo}/issues/{n}: number, id, node_id,
   *                 title, body, labels, assignees, state,
   *                 issue_dependencies_summary.total_blocked_by
   */
  async _readTicket(ticketId) {
    const result = await withTransientRetry(
      () =>
        this._gh.api({
          method: 'GET',
          endpoint: `/repos/${this.owner}/${this.repo}/issues/${ticketId}`,
        }),
      { label: `getTicket #${ticketId}`, onRetry: defaultRetryWarn },
    );
    return issueToTicket(parseApiJson(result));
  }

  /**
   * The issue's events, oldest first, never cached.
   *
   * @field-manifest /repos/{owner}/{repo}/issues/{n}/events:
   *                 id, event, label.name
   */
  async getTicketEvents(ticketId) {
    return paginateRest(
      this._gh,
      `/repos/${this.owner}/${this.repo}/issues/${ticketId}/events`,
    );
  }

  /**
   * Keep a write's answer, so the next read costs no request; an answer that
   * is not the whole issue drops the entry instead.
   */
  _keepAnswer(ticketId, result) {
    const ticket = answeredTicket(ticketId, result);
    if (ticket) this._cache.set(ticketId, ticket);
    else this._cache.invalidate(ticketId);
  }

  /**
   * Create a bare issue (the only create path) and add it to the Project V2
   * board (non-fatal, no-op without a project). The POST retries transient
   * failures; because a lost response would double-create, `findExisting` is
   * consulted before every retry POST and a hit is adopted. Callers with no
   * content identity omit it and get retry-only behaviour.
   *
   * @field-manifest POST /repos/{owner}/{repo}/issues: number, id, node_id,
   *                 html_url
   *
   * @param {{
   *   title: string,
   *   body: string,
   *   labels?: string[],
   *   findExisting?: (() => Promise<object|null>)|null,
   * }} payload
   * @returns {Promise<{
   *   id: number,
   *   number: number,
   *   internalId: number,
   *   nodeId: string,
   *   url: string,
   *   adopted: boolean,
   *   boardAdd: { added: boolean, reason?: string },
   * }>}
   */
  async createIssue({ title, body, labels = [], findExisting = null }) {
    const { issue, adopted } = await this._createIssueOrAdopt({
      title,
      body,
      labels,
      findExisting,
    });

    const boardAdd = await addIssueToBoard({
      nodeId: issue.node_id,
      issueNumber: issue.number,
      getProjectNumber: this._hooks.getProjectNumber,
      addItemToProject: this._hooks.addItemToProject,
    });

    return {
      id: issue.number,
      number: issue.number,
      internalId: issue.id,
      nodeId: issue.node_id,
      url: issue.html_url,
      adopted,
      boardAdd,
    };
  }

  /**
   * @param {{ title: string, body: string, labels: string[] }} payload
   */
  async _postIssue(payload) {
    return parseApiJson(
      await this._gh.api({
        method: 'POST',
        endpoint: `/repos/${this.owner}/${this.repo}/issues`,
        body: payload,
      }),
    );
  }

  /**
   * Did a prior attempt land? `ECONNRESET` looks the same before and after
   * the server commits, so only the server's state can say.
   *
   * @param {(() => Promise<object|null>)|null} findExisting
   */
  async _findAlreadyCreated(findExisting) {
    return typeof findExisting === 'function' ? await findExisting() : null;
  }

  /**
   * @param {{ title: string, body: string, labels: string[], findExisting: (() => Promise<object|null>)|null }} args
   * @returns {Promise<{ issue: object, adopted: boolean }>}
   */
  async _createIssueOrAdopt({ title, body, labels, findExisting }) {
    let posts = 0;
    return withTransientRetry(
      async () => {
        if (posts > 0) {
          const issue = await this._findAlreadyCreated(findExisting);
          if (issue) return { issue, adopted: true };
        }
        posts += 1;
        const issue = await this._postIssue({ title, body, labels });
        return { issue, adopted: false };
      },
      { label: `createIssue "${title}"`, onRetry: defaultRetryWarn },
    );
  }

  /**
   * Additive assignee write: cannot evict an assignee another run added
   * concurrently. Empty/absent list is a no-op.
   */
  async _addAssignees(ticketId, logins) {
    if (!(logins?.length > 0)) return;
    const result = await withTransientRetry(
      () =>
        this._gh.api({
          method: 'POST',
          endpoint: `/repos/${this.owner}/${this.repo}/issues/${ticketId}/assignees`,
          body: { assignees: logins },
        }),
      { label: `addAssignees #${ticketId}`, onRetry: defaultRetryWarn },
    );
    this._keepAnswer(ticketId, result);
  }

  /**
   * Add-only with no other PATCH fields uses the atomic additive labels POST
   * (no read-before-write); otherwise returns the merged label set for the
   * caller's PATCH. Retried because parallel write fan-outs hit the secondary
   * rate limit; a genuine failure still throws.
   */
  async _applyLabelMutations(
    ticketId,
    labelMutations,
    hasOtherPatchFields,
    ticketSnapshot = null,
  ) {
    const { add = [], remove = [] } = labelMutations;

    if (add.length > 0 && remove.length === 0 && !hasOtherPatchFields) {
      await withTransientRetry(
        () =>
          this._gh.api({
            method: 'POST',
            endpoint: `/repos/${this.owner}/${this.repo}/issues/${ticketId}/labels`,
            body: { labels: add },
          }),
        { label: `addLabels #${ticketId}`, onRetry: defaultRetryWarn },
      );
      return { skipPatch: true };
    }

    const ticket = ticketSnapshot ?? (await this.getTicket(ticketId));
    const currentLabels = new Set(ticket.labels ?? []);
    for (const l of remove) currentLabels.delete(l);
    for (const l of add) currentLabels.add(l);

    return { skipPatch: false, mergedLabels: Array.from(currentLabels) };
  }

  /**
   * `mutations.addAssignees` appends rather than replaces: the lease claim
   * needs a simultaneous claimer to show up as a co-assignment (what its
   * `lost-race` back-out keys on) instead of being silently evicted.
   * `mutations.assignees` replaces (steal/release paths).
   *
   * @field-manifest POST /repos/{owner}/{repo}/issues/{n}/assignees: as `_readTicket`
   * @field-manifest PATCH /repos/{owner}/{repo}/issues/{n}: as `_readTicket`
   */
  async updateTicket(ticketId, mutations) {
    await this._addAssignees(ticketId, mutations.addAssignees);
    const patch = {};
    if (mutations.title !== undefined) patch.title = mutations.title;
    if (mutations.body !== undefined) patch.body = mutations.body;
    if (mutations.assignees) patch.assignees = mutations.assignees;
    if (mutations.state !== undefined) patch.state = mutations.state;
    if (mutations.state_reason !== undefined)
      patch.state_reason = mutations.state_reason;

    if (mutations.labels) {
      const hasOtherPatchFields = Object.keys(patch).length > 0;
      const result = await this._applyLabelMutations(
        ticketId,
        mutations.labels,
        hasOtherPatchFields,
        mutations._ticketSnapshot ?? null,
      );
      if (result.skipPatch) {
        // The labels endpoint answers with labels, not the issue.
        this._cache.invalidate(ticketId);
        return;
      }
      patch.labels = result.mergedLabels;
    }

    if (Object.keys(patch).length > 0) {
      const result = await withTransientRetry(
        () =>
          this._gh.api({
            method: 'PATCH',
            endpoint: `/repos/${this.owner}/${this.repo}/issues/${ticketId}`,
            body: patch,
          }),
        { label: `updateTicket #${ticketId}`, onRetry: defaultRetryWarn },
      );
      this._keepAnswer(ticketId, result);
    }
  }
}
