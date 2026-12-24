/** What a diagnostic may say about the token `gh` uses: never its value. */

const TOKEN_SHAPE =
  /\b(?:gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,})\b/g;

function redactTokens(text) {
  return String(text ?? '').replace(TOKEN_SHAPE, '[redacted]');
}

/** The last stderr line, where `gh` prints the reason, else the message. */
export function failureDetail(err) {
  const lines = String(err?.stderr ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  return redactTokens(lines.at(-1) ?? err?.message ?? 'unknown error');
}

/** `gh` prefers an exported token to its own store. */
export function hasExportedToken(env) {
  return Boolean(env.GITHUB_TOKEN || env.GH_TOKEN);
}
