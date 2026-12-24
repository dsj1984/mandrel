/**
 * The GitHub usage ledger, read back and added up. Every figure is a floor:
 * one counted call may have sent several requests, and a command killed by a
 * signal wrote no line.
 */

import fs from 'node:fs/promises';

import { ghUsageLedgerPath, tallyCalls } from './gh-usage.js';

function parseLine(line) {
  try {
    const record = JSON.parse(line);
    return Array.isArray(record?.calls) ? [record] : [];
  } catch {
    return [];
  }
}

async function readLedgerFile(file) {
  try {
    return (await fs.readFile(file, 'utf8')).split('\n').flatMap(parseLine);
  } catch {
    return [];
  }
}

/**
 * Every record in the ledger and its rotated generation.
 *
 * @param {{ config?: object, since?: string|null }} [opts] `since` keeps the
 *   commands started on or after that ISO date.
 */
export async function readGhUsage({ config, since = null } = {}) {
  const file = ghUsageLedgerPath(config);
  const records = [
    ...(await readLedgerFile(`${file}.1`)),
    ...(await readLedgerFile(file)),
  ];
  return since ? records.filter((r) => String(r.ts) >= since) : records;
}

const byLargest = (a, b) =>
  b.requests - a.requests ||
  b.refused - a.refused ||
  b.notModified - a.notModified ||
  a.name.localeCompare(b.name);

/**
 * One row per name, largest first; a name whose calls all were free has none.
 *
 * @param {Array<{ name: string, call: object }>} named
 */
function rowsOf(named) {
  const groups = Map.groupBy(named, ({ name }) => name);
  return [...groups]
    .map(([name, group]) => ({
      name,
      ...tallyCalls(group.map(({ call }) => call)),
    }))
    .filter((row) => row.requests + row.refused + row.notModified > 0)
    .sort(byLargest);
}

const endpointOf = (call) => `${call.method ?? 'gh'} ${call.shape}`;

/** Requests of the commands that named their Story, spread over those Stories. */
function perStory(records) {
  const named = records.filter((r) => Number.isInteger(r.storyId));
  const stories = new Set(named.map((r) => r.storyId)).size;
  const { requests } = tallyCalls(named.flatMap((r) => r.calls));
  return { stories, requests, average: stories ? requests / stories : null };
}

/** @param {object[]} records ledger records. */
export function summarizeGhUsage(records) {
  const named = (nameOf) =>
    records.flatMap((r) =>
      r.calls.map((call) => ({ name: nameOf(r, call), call })),
    );
  return {
    floor: true,
    commands: records.length,
    total: tallyCalls(records.flatMap((r) => r.calls)),
    perStory: perStory(records),
    byCommand: rowsOf(named((r) => String(r.script))),
    byEndpoint: rowsOf(named((_r, call) => endpointOf(call))),
    byHour: rowsOf(named((r) => `${String(r.ts).slice(0, 13)}:00Z`)),
    byHost: rowsOf(named((r) => String(r.host))),
  };
}
