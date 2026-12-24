/**
 * Re-export facade over `ticketing/` (reads and state mutators) so callers import everything from one path.
 */

export {
  assertValidStructuredCommentType,
  findStructuredComment,
  LABEL_MERGE_MAX_AGE_MS,
  STATE_LABELS,
} from './ticketing/reads.js';
export {
  postStructuredComment,
  transitionTicketState,
  upsertStructuredComment,
} from './ticketing/state.js';
