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
