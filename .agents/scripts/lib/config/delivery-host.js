/**
 * Which coding-agent host started a delivery. Codex sets no documented marker
 * in the shells it spawns, so its identity is passed (`--host` or
 * `MANDREL_HOST`), never sniffed; only Claude Code's `CLAUDECODE=1` is read.
 */

export const DELIVERY_HOSTS = Object.freeze(['claude', 'codex']);

const HOST_ENV_VAR = 'MANDREL_HOST';

/**
 * `--host <v>` or `--host=<v>`; the last occurrence wins.
 *
 * @param {ReadonlyArray<string>} argv
 * @returns {string|undefined}
 */
function hostFlag(argv) {
  let value;
  argv.forEach((arg, i) => {
    if (arg === '--host') value = argv[i + 1] ?? '';
    else if (arg.startsWith('--host=')) value = arg.slice('--host='.length);
  });
  return value;
}

function assertHost(value, source) {
  if (DELIVERY_HOSTS.includes(value)) return value;
  throw new Error(
    `${source} must be one of ${DELIVERY_HOSTS.join(', ')} (got "${value}").`,
  );
}

/**
 * Precedence: `--host`, then `MANDREL_HOST`, then `CLAUDECODE=1`; an explicit
 * value beats `CLAUDECODE`, so Codex launched from a Claude Code terminal
 * still resolves to `codex`.
 *
 * @param {{ argv?: ReadonlyArray<string>, env?: NodeJS.ProcessEnv }} [opts]
 * @returns {{ host: 'claude'|'codex'|null, source: '--host'|'MANDREL_HOST'|'CLAUDECODE'|null }}
 * @throws {Error} on a `--host` / `MANDREL_HOST` value outside {@link DELIVERY_HOSTS}.
 */
export function resolveDeliveryHost({ argv = [], env = process.env } = {}) {
  const flag = hostFlag(argv);
  if (flag !== undefined) {
    return { host: assertHost(flag, '--host'), source: '--host' };
  }
  const fromEnv = env[HOST_ENV_VAR];
  if (typeof fromEnv === 'string' && fromEnv.length > 0) {
    return { host: assertHost(fromEnv, HOST_ENV_VAR), source: HOST_ENV_VAR };
  }
  if (env.CLAUDECODE === '1') return { host: 'claude', source: 'CLAUDECODE' };
  return { host: null, source: null };
}
