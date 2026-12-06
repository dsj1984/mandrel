// Batches for the classifier and skeptic passes, and the cost preview.

export const MAX_BATCH_COMMENTS = 45;
export const MAX_BATCH_BYTES = 14 * 1024;
const CONTEXT_BEFORE = 3;
const CONTEXT_AFTER = 8;
// Measured on the first whole-repo run: 64M subagent tokens over 462 batches.
const TOKENS_PER_BATCH = 138_000;
// Share of classified comments the skeptic re-read on that run (595 of 16,400).
const SKEPTIC_SHARE = 0.04;

/**
 * The code lines around a comment, for a judge that has not opened the file.
 * @param {string} source
 * @param {{ start: number, end: number }} comment
 */
export function contextOf(source, comment) {
  const before = source.slice(0, comment.start).split('\n').slice(0, -1);
  const after = source.slice(comment.end).split('\n').slice(1);
  return {
    before: before.slice(-CONTEXT_BEFORE).join('\n'),
    after: after.slice(0, CONTEXT_AFTER).join('\n'),
  };
}

const entryBytes = (entry) => Buffer.byteLength(JSON.stringify(entry));
const batchName = (index) => `batch-${String(index + 1).padStart(4, '0')}`;

function fits(batch, bytes, count) {
  return (
    batch.comments.length + count <= MAX_BATCH_COMMENTS &&
    batch.bytes + bytes <= MAX_BATCH_BYTES
  );
}

function groupByFile(entries) {
  const groups = new Map();
  for (const entry of entries) {
    if (!groups.has(entry.file)) groups.set(entry.file, []);
    groups.get(entry.file).push(entry);
  }
  return [...groups.values()];
}

/**
 * Pack entries into batches under both caps, ordered by path. A file stays
 * whole when it fits an empty batch; a larger file spills across batches.
 *
 * @param {object[]} entries each carries `file`
 * @returns {Array<{ batch: string, comments: object[] }>}
 */
export function packBatches(entries) {
  const sorted = [...entries].sort(
    (a, b) => a.file.localeCompare(b.file) || a.line - b.line,
  );
  const batches = [{ comments: [], bytes: 0 }];
  for (const group of groupByFile(sorted)) {
    const groupBytes = group.reduce((sum, e) => sum + entryBytes(e), 0);
    const empty = { comments: [], bytes: 0 };
    if (
      !fits(batches.at(-1), groupBytes, group.length) &&
      fits(empty, groupBytes, group.length)
    ) {
      batches.push(empty);
    }
    for (const entry of group) {
      const bytes = entryBytes(entry);
      if (!fits(batches.at(-1), bytes, 1) && batches.at(-1).comments.length) {
        batches.push({ comments: [], bytes: 0 });
      }
      batches.at(-1).comments.push(entry);
      batches.at(-1).bytes += bytes;
    }
  }
  return batches
    .filter((b) => b.comments.length > 0)
    .map((b, index) => ({ batch: batchName(index), comments: b.comments }));
}

/**
 * @param {object[]} comments inventory records with no `preclass`
 * @param {(file: string) => string} readSource
 */
export function buildBatches(comments, readSource) {
  const entries = comments.map((c) => ({
    id: c.id,
    file: c.file,
    line: c.line,
    kind: c.kind,
    position: c.position,
    text: c.text,
    context: contextOf(readSource(c.file), c),
  }));
  return packBatches(entries);
}

/**
 * @param {number} batches classifier batch count
 * @param {number} comments comments sent to the classifier
 */
export function estimateCost(batches, comments) {
  const skepticBatches = Math.ceil(
    (comments * SKEPTIC_SHARE) / MAX_BATCH_COMMENTS,
  );
  return {
    agents: batches + skepticBatches,
    skepticBatches,
    estimatedTokens: batches * TOKENS_PER_BATCH,
  };
}
