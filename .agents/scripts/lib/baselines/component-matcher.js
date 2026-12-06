/**
 * @param {{ includes?: string } | null | undefined} component
 */
export function componentMatches(component, p) {
  if (!component || typeof component.includes !== 'string') return false;
  return p === component.includes || p.startsWith(`${component.includes}/`);
}
