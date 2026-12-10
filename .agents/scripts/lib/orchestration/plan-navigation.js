/**
 * Opt-in: no `planning.navigation.routeGlobs` means a silent no-op.
 *
 * @returns {{ routeGlobs: string[], navRegistry: string[] }}
 */
export function resolveNavConfig(config) {
  const nav = config?.planning?.navigation ?? {};
  const toList = (v) =>
    (Array.isArray(v) ? v : v == null ? [] : [v])
      .filter((s) => typeof s === 'string' && s.trim().length > 0)
      .map((s) => s.trim());
  return {
    routeGlobs: toList(nav.routeGlobs),
    navRegistry: toList(nav.navRegistry),
  };
}

/**
 * Paths a Story declares: `"path": "…"` change descriptors plus path-like
 * inline code spans.
 */
export function extractStoryPaths(body) {
  if (typeof body !== 'string' || body.length === 0) return [];
  const paths = new Set();
  for (const m of body.matchAll(/"path"\s*:\s*"([^"]+)"/g)) {
    paths.add(m[1]);
  }
  for (const m of body.matchAll(/`([^`]+)`/g)) {
    const token = m[1].trim();
    if (/[/.]/.test(token) && !token.includes(' ')) paths.add(token);
  }
  return [...paths];
}
