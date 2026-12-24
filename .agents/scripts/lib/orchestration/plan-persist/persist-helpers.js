import { validateTaskBodies } from '../task-body-validator.js';
import { validateAndNormalizeTickets } from '../ticket-validator.js';
import { normalizeAcceptanceHandles } from './acceptance-handle-repair.js';
import { repairChangeEntries } from './changes-repair.js';
import { addModuleMockFlags } from './verify-flag-repair.js';

export function resolveBaseBranchRef(config) {
  return config?.project?.baseBranch ?? 'main';
}

/**
 * Repair the mechanical `acceptance[]` / path-list / `verify[]` formalities
 * (reported on `repairs`), then validate.
 *
 * @param {object[]} tickets Mutated in place.
 * @param {{ cwd?: string }} [opts]
 * @returns {object[] & { warnings: string[], repairs: object[] }}
 */
export function validateTickets(tickets, { cwd = process.cwd() } = {}) {
  const repairs = [
    ...normalizeAcceptanceHandles(tickets),
    ...addModuleMockFlags(tickets, { cwd }),
    ...repairChangeEntries(tickets),
  ];
  const validated = validateAndNormalizeTickets(tickets);
  validateTaskBodies(validated);
  Object.defineProperty(validated, 'repairs', {
    value: repairs,
    enumerable: false,
    configurable: true,
    writable: true,
  });
  return validated;
}
