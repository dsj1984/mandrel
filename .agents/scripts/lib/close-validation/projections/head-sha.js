import { gitSpawn as defaultGitSpawn } from '../../git-utils.js';

function parseHeadSha(stdout) {
  const sha = (stdout || '').trim();
  return sha.length > 0 ? sha : null;
}

/**
 * Never throws; `null` disables the evidence skip so the gate runs.
 *
 * @param {typeof defaultGitSpawn} [gitSpawn]
 */
export function defaultGetHeadSha(cwd, gitSpawn = defaultGitSpawn) {
  try {
    const res = gitSpawn(cwd, 'rev-parse', 'HEAD');
    if (res.status !== 0) return null;
    return parseHeadSha(res.stdout);
  } catch {
    return null;
  }
}
