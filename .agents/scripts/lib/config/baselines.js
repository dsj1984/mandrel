export const BASELINES_DEFAULTS = Object.freeze({
  crap: Object.freeze({ path: 'baselines/crap.json' }),
});

/**
 * @returns {{ crap: { path: string } }}
 */
export function getBaselines(config) {
  const crap = config?.delivery?.quality?.gates?.crap;
  return { crap: { path: crap?.baselinePath ?? BASELINES_DEFAULTS.crap.path } };
}
