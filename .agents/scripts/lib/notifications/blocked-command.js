/**
 * The consumer command for a Story entering `agent::blocked`
 * (`github.notifications.blockedCommand`): the channel for a host that holds
 * no webhook secret.
 */

import { spawnCaptureNullableAsync } from '../child-exec.js';
import { TEST_TEMP_ROOT_ENV } from '../config/temp-paths.js';
import { redactErrorMessage } from '../error-redactor.js';
import { Logger } from '../Logger.js';
import { resolveBlockConfig } from './blocked-alert.js';

const BLOCKED_COMMAND_TIMEOUT_MS = 30_000;
const STDERR_TAIL_CAP = 300;

/**
 * Spawn without a shell. Resolves `null`, spawning nothing, under the test
 * runner, whose env scrub arms the scratch tempRoot.
 *
 * @param {string} cmd
 * @param {string[]} args
 * @param {{ env?: NodeJS.ProcessEnv, timeoutMs?: number }} [opts]
 * @returns {Promise<{ status: number|null, stderr: string }|null>} `status`
 *   is `null` on a timeout, kill or missing binary.
 */
export async function spawnBlockedCommand(
  cmd,
  args,
  { env = process.env, timeoutMs = BLOCKED_COMMAND_TIMEOUT_MS } = {},
) {
  if (env[TEST_TEMP_ROOT_ENV]) return null;
  return spawnCaptureNullableAsync(cmd, args, { timeout: timeoutMs });
}

function stderrTail(stderr) {
  const oneLine = String(stderr ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return redactErrorMessage(oneLine.slice(-STDERR_TAIL_CAP));
}

async function runConfigured(ticketId, opts) {
  const config = await resolveBlockConfig(opts);
  const command = config?.github?.notifications?.blockedCommand;
  if (!command?.cmd) return;
  const args = (command.args ?? []).map((arg) =>
    arg.replaceAll('{story}', String(ticketId)),
  );
  const run = opts._runBlockedCommand ?? spawnBlockedCommand;
  const result = await run(command.cmd, args);
  if (!result || result.status === 0) return;
  Logger.warn(
    `[Ticketing] blocked command \`${command.cmd}\` for #${ticketId} failed (status=${result.status}): ${stderrTail(result.stderr)}`,
  );
}

/**
 * Awaited, because CLI entry points exit as soon as `main` resolves. Never
 * throws and never retries.
 *
 * @param {{ ticketId: number, opts: { config?: object, _runBlockedCommand?: Function } }} args
 *   `_runBlockedCommand` is a test seam replacing {@link spawnBlockedCommand}.
 */
export async function dispatchBlockedCommand({ ticketId, opts }) {
  try {
    await runConfigured(ticketId, opts);
  } catch (err) {
    Logger.warn(
      `[Ticketing] blocked command failed for #${ticketId}: ${err?.message ?? err}`,
    );
  }
}
