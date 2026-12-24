import fs from 'node:fs';
import path from 'node:path';
import {
  applyLocalOverlay,
  formatAgentrcErrors,
} from '../../../.agents/scripts/lib/config/agentrc-overlay.js';

/** Imported on use: the generated validator needs the third-party `ajv`. */
const loadValidator = async () => {
  const [{ getAgentrcValidator }, { applyOperatorHandleEnv }] =
    await Promise.all([
      import('../../../.agents/scripts/lib/config-schema.js'),
      import('../../../.agents/scripts/lib/config/github.js'),
    ]);
  const validate = getAgentrcValidator();
  return (config) =>
    validate(applyOperatorHandleEnv({ raw: config }).raw)
      ? []
      : formatAgentrcErrors(validate.errors);
};

/** `require` and `import` word it differently; both name the specifier. */
const isAjvMissing = (err) =>
  /MODULE_NOT_FOUND$/.test(err?.code ?? '') && /'ajv[/']/.test(err.message);

const invalid = (detail, remedy) => ({ ok: false, detail, remedy });

function readEffective(projectRoot, configPath, fsImpl) {
  let committed;
  try {
    committed = JSON.parse(fsImpl.readFileSync(configPath, 'utf8'));
  } catch (err) {
    throw new Error(`Failed to parse .agentrc.json: ${err.message}`);
  }
  return applyLocalOverlay({ fsImpl, projectRoot, committed }).effective;
}

/**
 * Does the config the runtime loads (`.agentrc.json` with the local overlay)
 * pass the installed schema? Every phase after `sync` refuses to start when it
 * does not. A project without `.agentrc.json` runs on defaults and passes.
 *
 * @param {{
 *   cwd?: () => string,
 *   fsImpl?: typeof fs,
 *   load?: () => Promise<(config: object) => string[]>,
 * }} [opts] `load` resolves to a validator returning one string per error.
 * @returns {Promise<{ ok: boolean, detail: string, remedy?: string }>}
 */
export async function runConfigValid({
  cwd = () => process.cwd(),
  fsImpl = fs,
  load = loadValidator,
} = {}) {
  const projectRoot = cwd();
  const configPath = path.join(projectRoot, '.agentrc.json');
  if (!fsImpl.existsSync(configPath)) {
    return { ok: true, detail: 'no .agentrc.json — built-in defaults apply' };
  }

  let effective;
  try {
    effective = readEffective(projectRoot, configPath, fsImpl);
  } catch (err) {
    return invalid(err.message, 'Fix the JSON syntax.');
  }

  let validate;
  try {
    validate = await load();
  } catch (err) {
    if (!isAjvMissing(err)) throw err;
    return {
      ok: true,
      detail: 'ajv is not installed — skipped (see runtime-deps)',
    };
  }

  const errors = validate(effective);
  if (errors.length === 0) {
    return { ok: true, detail: '.agentrc.json matches the installed schema' };
  }
  return invalid(
    `invalid .agentrc.json: ${errors.join(', ')}`,
    'Run `npx mandrel migrate` to remove retired keys; correct any other error by hand.',
  );
}
