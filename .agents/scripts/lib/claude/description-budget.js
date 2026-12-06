/**
 * The listing budget for projected Claude commands: over-ceiling
 * `claude-description` values are reported, never refused.
 */

import {
  applyClaudeDescription,
  CLAUDE_DESCRIPTION_MAX,
  CLAUDE_DESCRIPTION_TOTAL_MAX,
  claudeDescription,
} from './command-description.js';

/**
 * One line per `claude-description` over its ceiling, and one when the values
 * together pass the total. `requireKey` also reports a workflow without one.
 *
 * @param {Iterable<[string, string]>} sources - `[rel, raw content]` pairs.
 * @param {{ requireKey?: boolean }} [opts]
 * @returns {string[]}
 */
function findingsFor(sources, { requireKey = false } = {}) {
  const findings = [];
  let total = 0;
  for (const [rel, content] of sources) {
    const short = claudeDescription(content);
    if (short === null) {
      if (requireKey) findings.push(`${rel}: no claude-description`);
      continue;
    }
    total += short.length;
    const over = short.length - CLAUDE_DESCRIPTION_MAX;
    if (over > 0) {
      findings.push(
        `${rel}: claude-description is ${short.length} characters, ${over} over the ${CLAUDE_DESCRIPTION_MAX} ceiling`,
      );
    }
  }
  const overTotal = total - CLAUDE_DESCRIPTION_TOTAL_MAX;
  if (overTotal > 0) {
    findings.push(
      `claude-description total is ${total} characters, ${overTotal} over the ${CLAUDE_DESCRIPTION_TOTAL_MAX} ceiling`,
    );
  }
  return findings;
}

/**
 * A command map with each `claude-description` applied. Every finding goes to
 * `warn` first; the projection is the same either way.
 *
 * @param {Map<string, string>} commands - Content keyed by relative path.
 * @param {{ warn?: (line: string) => void, requireKey?: boolean }} [opts]
 * @returns {Map<string, string>}
 */
export function projectClaudeDescriptions(
  commands,
  { warn = () => {}, requireKey = false } = {},
) {
  for (const finding of findingsFor(commands, { requireKey })) {
    warn(`  budget   ${finding}`);
  }
  return new Map(
    [...commands].map(([rel, body]) => [rel, applyClaudeDescription(body)]),
  );
}
