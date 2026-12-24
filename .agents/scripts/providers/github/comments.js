/**
 * GitHub Provider — CommentGateway: issue-comment CRUD. The structured
 * marker is added upstream by the shared comment writer; this layer adds only
 * the visible type badge.
 */

import {
  paginateRest,
  parseApiJson,
  patchIfPresent,
} from './request-helpers.js';

// 50,000 comments: a wide `story-outcomes-report --since` window stays readable.
const REPO_COMMENTS_PAGE_CAP = 500;

// Visible headers downstream consumers grep for — keep them byte-stable.
const TYPE_BADGES = {
  progress: '🔄 **Progress**',
  friction: '⚠️ **Friction**',
  notification: '📢 **Notification**',
};

function withBadge({ type, body }) {
  const badge = TYPE_BADGES[type];
  return badge ? `${badge}\n\n${body}` : body;
}

export class CommentGateway {
  /**
   * @param {{
   *   gh: object,
   *   owner: string,
   *   repo: string,
   *   hooks?: { invalidateTicket?: (id: number) => void },
   * }} deps
   */
  constructor({ gh, owner, repo, hooks = {} } = {}) {
    this._gh = gh;
    this.owner = owner;
    this.repo = repo;
    this._hooks = hooks;
  }

  /**
   * `body` must round-trip verbatim: structured-comment lookup greps it.
   *
   * @field-manifest /repos/{owner}/{repo}/issues/{n}/comments:
   *                 id, body, created_at, user, author_association
   */
  async getTicketComments(ticketId) {
    return paginateRest(this._gh, `${this._issues()}/${ticketId}/comments`);
  }

  _issues() {
    return `/repos/${this.owner}/${this.repo}/issues`;
  }

  /**
   * @field-manifest /repos/{owner}/{repo}/issues/comments:
   *                 id, body, issue_url, updated_at, created_at, user,
   *                 author_association
   */
  async getRepoCommentsSince(since, { signal } = {}) {
    return paginateRest(
      this._gh,
      `${this._issues()}/comments?since=${encodeURIComponent(since)}`,
      { pageCap: REPO_COMMENTS_PAGE_CAP, signal },
    );
  }

  async deleteComment(commentId) {
    await this._gh.api({
      method: 'DELETE',
      endpoint: `${this._issues()}/comments/${commentId}`,
    });
  }

  /**
   * Edit a comment in place, badged as a posted one. Answers null when GitHub
   * reports the comment gone; any other failure throws once the transient
   * retries are spent.
   *
   * @field-manifest PATCH /repos/{owner}/{repo}/issues/comments/{id}:
   *                 none (the caller already holds the id)
   */
  async updateComment(commentId, payload) {
    const found = await patchIfPresent(
      this._gh,
      `${this._issues()}/comments/${commentId}`,
      { body: withBadge(payload) },
    );
    return found ? { commentId } : null;
  }

  /**
   * Accepts `{ body, type }` or a bare string; a known `type` gets its badge
   * prepended.
   *
   * @field-manifest POST /repos/{owner}/{repo}/issues/{n}/comments:
   *                 id (returned for the caller's `commentId`)
   */
  async postComment(ticketId, payload) {
    const normalized =
      typeof payload === 'string' ? { body: payload } : (payload ?? {});
    const result = await this._gh.api({
      method: 'POST',
      endpoint: `${this._issues()}/${ticketId}/comments`,
      body: { body: withBadge(normalized) },
    });
    const comment = parseApiJson(result);
    if (typeof this._hooks.invalidateTicket === 'function') {
      this._hooks.invalidateTicket(ticketId);
    }
    return { commentId: comment.id };
  }
}
