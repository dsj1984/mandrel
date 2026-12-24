import fs from 'node:fs';
import { install as installAstCompat } from './escomplex-ast-compat.js';
import { analyzeModule } from './escomplex-kernel.js';
import { transpileForReport } from './transpile.js';

installAstCompat();

/**
 * The module index is Halstead-volume dominated, so tier by `worstMethod`.
 *
 * @param {string} sourceCode
 * @returns {{
 *   moduleScore: number,
 *   methods: Array<{ name: string, maintainability: number, cyclomatic: number, sloc: number|null }>,
 *   worstMethod: number|null,
 *   meanMethod: number|null,
 *   parseError: boolean,
 * }}
 */
export function calculateReport(sourceCode) {
  try {
    const result = analyzeModule(sourceCode);
    const methods = (result.methods ?? []).map((m) => ({
      name: m.name,
      maintainability:
        typeof m.maintainability === 'number'
          ? m.maintainability
          : (result.maintainability ?? 0),
      cyclomatic: m.cyclomatic ?? 0,
      sloc: m.sloc?.logical ?? null,
    }));
    const scores = methods.map((m) => m.maintainability);
    const worstMethod = scores.length > 0 ? Math.min(...scores) : null;
    const meanMethod =
      scores.length > 0
        ? scores.reduce((a, b) => a + b, 0) / scores.length
        : null;
    return {
      moduleScore: result.maintainability,
      methods,
      worstMethod,
      meanMethod,
      parseError: false,
    };
  } catch (_err) {
    return {
      moduleScore: 0,
      methods: [],
      worstMethod: null,
      meanMethod: null,
      parseError: true,
    };
  }
}

/**
 * @returns {ReturnType<typeof calculateReport>}
 */
export function calculateReportForFile(filePath) {
  try {
    const sourceCode = fs.readFileSync(filePath, 'utf-8');
    const prepared = transpileForReport(filePath, sourceCode);
    if (prepared === null) {
      return {
        moduleScore: 0,
        methods: [],
        worstMethod: null,
        meanMethod: null,
        parseError: true,
      };
    }
    return calculateReport(prepared);
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new Error(`File not found: ${filePath}`);
    }
    throw err;
  }
}

/**
 * Size-driven module drops only reach `warning`; `critical` is a real hotspot.
 *
 * @param {ReturnType<typeof calculateReport>} report
 * @returns {'critical' | 'warning' | 'healthy' | 'parse-error'}
 */
export function classifyReport(report) {
  if (!report || report.parseError) return 'parse-error';
  const { moduleScore, worstMethod, methods } = report;

  if (worstMethod !== null && worstMethod < 20) return 'critical';
  if (methods.length === 0 && moduleScore < 40) return 'critical';

  if (worstMethod !== null && worstMethod < 50) return 'warning';
  if (moduleScore < 65) return 'warning';

  return 'healthy';
}
