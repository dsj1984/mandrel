/**
 * Strip `delivery.codeReview.autoFixSeverity`: only its own default read it.
 * The held review halts on every finding it raises, so no severity threshold
 * routes on-branch fixes.
 */

import { createRetireAgentrcKeyStep } from '../helpers/retire-agentrc-key.js';

export const retireCodeReviewAutoFixSeverity = createRetireAgentrcKeyStep({
  version: '2.136.0',
  description:
    'strip the retired delivery.codeReview.autoFixSeverity key from ' +
    '.agentrc.json and .agentrc.local.json — nothing but its own default ' +
    'read it (Story #6263)',
  keys: [
    { path: ['delivery', 'codeReview', 'autoFixSeverity'], pruneDepth: 1 },
  ],
});
