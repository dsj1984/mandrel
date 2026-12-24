/**
 * Test fixture: a dedup provider whose label listing fails. Loaded via the
 * `AUDIT_TO_STORIES_PROVIDER_FIXTURE` seam so the real CLI meets a failed
 * listing without any network.
 */

export default {
  async listAuditIssues() {
    throw new Error(
      process.env.AUDIT_TO_STORIES_FIXTURE_ERROR ??
        'gh-exec: gh exited with code 1 (HTTP 502)',
    );
  },
};
