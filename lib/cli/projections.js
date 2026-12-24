/**
 * Generate both hosts' files from the `.agents/` tree on disk, copying
 * nothing: the slash commands, the role agents, the Codex skills and the Codex
 * agents. Reaches `ajv` through the config, so import it on demand.
 */

import {
  CLAUDE_AGENTS_DIR,
  syncClaudeAgents,
} from '../../.agents/scripts/lib/claude/agents-projection.js';
import {
  CLAUDE_COMMANDS_DIR,
  syncClaudeCommands,
} from '../../.agents/scripts/lib/claude/commands-projection.js';
import {
  CODEX_AGENTS_DIR,
  syncCodexAgents,
} from '../../.agents/scripts/lib/codex/agents-projection.js';
import {
  CODEX_SKILLS_DIR,
  syncCodexSkills,
} from '../../.agents/scripts/lib/codex/skills-projection.js';
import { getAgentModels } from '../../.agents/scripts/lib/config/agent-models.js';
import { resolveConfig } from '../../.agents/scripts/lib/config-resolver.js';

const TREES = [
  {
    dir: CLAUDE_COMMANDS_DIR,
    noun: 'slash commands',
    sync: syncClaudeCommands,
  },
  {
    dir: CLAUDE_AGENTS_DIR,
    noun: 'role agents',
    // Validated: an invalid config or an unknown role fails the run.
    sync: ({ projectRoot, warn }) =>
      syncClaudeAgents({
        projectRoot,
        agentModels: getAgentModels(resolveConfig({ cwd: projectRoot })),
        warn,
      }),
  },
  { dir: CODEX_SKILLS_DIR, noun: 'Codex skills', sync: syncCodexSkills },
  { dir: CODEX_AGENTS_DIR, noun: 'Codex agents', sync: syncCodexAgents },
];

/**
 * @param {{ projectRoot: string, write: (s: string) => void }} opts
 */
export function generateProjections({ projectRoot, write }) {
  const warn = (line) => write(`⚠️  ${line.trim()}\n`);
  for (const { dir, noun, sync } of TREES) {
    const { written, removed, total } = sync({ projectRoot, warn });
    write(
      `✅  Generated ${total} ${noun} in ${dir}/ (${written.length} written, ${removed.length} removed)\n`,
    );
  }
}
