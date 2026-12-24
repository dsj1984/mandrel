/**
 * Importing this module clears the variables that switch worktree isolation
 * off, so a test file run directly from a cloud session resolves the same
 * isolation as `npm test`. The code under test reads them when called, so the
 * position of the import does not matter.
 */

for (const key of Object.keys(process.env)) {
  if (key.startsWith('CLAUDE_CODE_REMOTE') || key === 'AP_WORKTREE_ENABLED') {
    delete process.env[key];
  }
}
