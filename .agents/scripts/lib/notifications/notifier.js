/**
 * Notification helpers — severity vocabulary and webhook URL resolver for
 * `notify.js`. Both channels (GitHub comments, Slack webhook) gate only on
 * their event allowlists; severity is envelope metadata:
 *   - low    — routine progress.
 *   - medium — operator-visible milestones (a Story merged).
 *   - high   — operator must act (a Story blocked, or closing without
 *              auto-merge): webhook prefix
 *              `[Action Required]`, and comments always `@mention` the
 *              operator.
 *
 * The webhook URL comes only from `process.env.NOTIFICATION_WEBHOOK_URL`,
 * never from `.agentrc.json` or `.mcp.json`.
 */

export const SEVERITY_RANK = Object.freeze({ low: 0, medium: 1, high: 2 });

export function resolveWebhookUrl() {
  return process.env.NOTIFICATION_WEBHOOK_URL?.trim() || null;
}
