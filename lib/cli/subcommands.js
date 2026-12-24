/** The `mandrel` CLI registry: the dispatch allowlist and the source of the README subcommand table. */

/**
 * @typedef {{ description: string, knownFlags: string[] }} SubcommandMeta
 * @type {Map<string, SubcommandMeta>}
 */
export const SUBCOMMANDS = new Map([
  [
    'init',
    {
      description: 'install and configure mandrel in the current project',
      knownFlags: [
        '--assume-yes',
        '--skip-github',
        '--owner',
        '--repo',
        '--base-branch',
        '--project-number',
        '--operator-handle',
        '--dry-run',
      ],
    },
  ],
  [
    'sync',
    {
      description:
        'materialize .agents/ from the installed package and apply pending migrations',
      knownFlags: ['--dry-run'],
    },
  ],
  [
    'sync-commands',
    {
      description:
        'regenerate .claude/commands/ and the Codex skills from .agents/workflows/',
      // No --dry-run: the projection scripts have no preview mode, and
      // accepting the flag while syncing for real overwrote .claude/ on an
      // operator who asked for a preview. Reject it at the dispatcher.
      knownFlags: [],
    },
  ],
  [
    'sync-agents',
    {
      description:
        'regenerate .claude/agents/ and the Codex role agents from .agents/agents/',
      // Same contract as sync-commands: no preview mode, so no --dry-run.
      knownFlags: [],
    },
  ],
  [
    'doctor',
    {
      description: 'run readiness checks and report remedies',
      knownFlags: [],
    },
  ],
  [
    'update',
    {
      description: 'upgrade mandrel to the newest published version',
      knownFlags: ['--dry-run', '--install-cmd'],
    },
  ],
  [
    'migrate',
    {
      description: 'apply pending migrations, or the steps of a version range',
      knownFlags: ['--from', '--to', '--dry-run'],
    },
  ],
  [
    'explain',
    {
      description: 'print resolved config values and their sources',
      knownFlags: ['--json'],
    },
  ],
  [
    'uninstall',
    {
      description:
        'remove everything Mandrel installed, keep your own files and edits, and name the command that finishes (deleting .agents/ by hand is not enough while the package is installed)',
      knownFlags: ['--include-github', '--dry-run'],
    },
  ],
]);
