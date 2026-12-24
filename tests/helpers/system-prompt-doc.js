/**
 * The entry-doc text the install writes, spelled out rather than imported:
 * consumers have it on disk, so a change to it must fail the tests that wire,
 * move and remove it.
 */

import {
  SYSTEM_PROMPT_IMPORT,
  SYSTEM_PROMPT_READ_DIRECTIVE,
} from '../../.agents/scripts/lib/bootstrap/agents-md-fold.js';

export const SYSTEM_PROMPT_BLOCK = `## System Prompt

${SYSTEM_PROMPT_IMPORT}

${SYSTEM_PROMPT_READ_DIRECTIVE}
`;

export const SYSTEM_PROMPT_ENTRY_DOC = `# Agent Protocols

${SYSTEM_PROMPT_BLOCK}`;
