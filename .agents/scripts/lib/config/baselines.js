export const BASELINES_DEFAULTS = Object.freeze({
  crap: Object.freeze({ path: 'baselines/crap.json' }),
  maintainability: Object.freeze({ path: 'baselines/maintainability.json' }),
});

/**
 * @returns {{ crap: { path: string }, maintainability: { path: string } }}
 */
export function getBaselines(config) {
  const gates = config?.delivery?.quality?.gates ?? {};
  const merge = (key) => ({
    path: gates[key]?.baselinePath ?? BASELINES_DEFAULTS[key].path,
  });
  return {
    crap: merge('crap'),
    maintainability: merge('maintainability'),
  };
}
