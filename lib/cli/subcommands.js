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
        'copy .agents/ from the installed package, apply pending migrations and generate the slash commands, role agents and Codex files',
      knownFlags: ['--dry-run'],
    },
  ],
  [
    'sync-commands',
    {
      description:
        'run only the generating part of `sync`, from the .agents/ on disk',
      // No --dry-run: generating has no preview mode, and accepting the flag while syncing for real overwrote .claude/ on an
      // operator who asked for a preview. Reject it at the dispatcher.
      knownFlags: [],
    },
  ],
  [
    'sync-agents',
    {
      description: 'the same as `sync-commands`',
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
