// The five `comment-audit.js` subcommands: each reads and writes the run
// directory and returns the JSON the caller prints.

import nodeFs from 'node:fs';
import path from 'node:path';

import { renderReport } from '../audit-to-stories/render-report.js';
import { gitSpawn } from '../git-utils.js';
import { applyVerdicts, loadState } from './apply.js';
import { buildBatches, estimateCost } from './batching.js';
import { buildInventory, languageOf } from './inventory.js';
import {
  buildExcuseReport,
  findingsOf,
  planAreas,
  summarize,
} from './report.js';
import { sameCode } from './token-equality.js';
import {
  buildSkepticBatches,
  effectiveVerdicts,
  loadPass,
} from './verdicts.js';

const EXCUSE_REPORT = 'audit-code-comments-results.json';

const writeJson = (fs, file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
};

function readJson(fs, file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeBatches(fs, dir, batches) {
  fs.rmSync(dir, { recursive: true, force: true });
  for (const batch of batches) {
    writeJson(fs, path.join(dir, `${batch.batch}.json`), batch);
  }
}

function readInventory(fs, runDir) {
  const inventory = readJson(fs, path.join(runDir, 'inventory.json'), null);
  if (!inventory) throw new Error(`no inventory.json under ${runDir}`);
  return inventory.comments;
}

const tallyBy = (items, key) =>
  items.reduce((acc, item) => {
    const k = key(item);
    acc[k] = (acc[k] ?? 0) + 1;
    return acc;
  }, {});

/**
 * Phase 0: inventory, batches and the cost preview. Refuses to overwrite an
 * existing run, whose batches verdict files are keyed to.
 */
export function runInventory(opts) {
  const { cwd, runDir, force = false, fs = nodeFs } = opts;
  const file = path.join(runDir, 'inventory.json');
  if (fs.existsSync(file) && !force) {
    throw new Error(`${file} exists; resume the run or pass --force`);
  }
  const inventory = buildInventory(opts);
  const sources = new Map();
  const readSource = (rel) => {
    if (!sources.has(rel)) {
      sources.set(rel, fs.readFileSync(path.join(cwd, rel), 'utf8'));
    }
    return sources.get(rel);
  };
  const toClassify = inventory.comments.filter((c) => !c.preclass);
  const batches = buildBatches(toClassify, readSource);
  writeJson(fs, file, {
    scope: {
      paths: opts.paths ?? [],
      changedSince: opts.changedSince ?? null,
      exclude: opts.exclude ?? [],
    },
    comments: inventory.comments,
  });
  writeBatches(fs, path.join(runDir, 'batches'), batches);
  return {
    runDir,
    files: inventory.files,
    comments: inventory.comments.length,
    preclassified: tallyBy(
      inventory.comments.filter((c) => c.preclass),
      (c) => c.preclass,
    ),
    toClassify: toClassify.length,
    skipped: Object.fromEntries(
      Object.entries(inventory.skipped).map(([k, v]) => [k, v.length]),
    ),
    unparseable: inventory.skipped.unparseable ?? [],
    unsupported: inventory.unsupported,
    batches: batches.length,
    ...estimateCost(batches.length, toClassify.length),
  };
}

const passStatus = ({ verdicts, missing, invalid }) => ({
  verdicts: verdicts.size,
  missing,
  invalid,
});

/** Phase 2: validate the classifier's verdicts and write the skeptic batches. */
export function runReview({ runDir, fs = nodeFs }) {
  const classify = loadPass(runDir, 'classify', fs);
  const batches = buildSkepticBatches(runDir, classify.verdicts, fs);
  writeBatches(fs, path.join(runDir, 'skeptic'), batches);
  return {
    classify: passStatus(classify),
    skepticBatches: batches.map((b) => b.batch),
    skeptic: passStatus(loadPass(runDir, 'skeptic', fs)),
  };
}

function areaFiles(fs, runDir, area) {
  const areas = readJson(fs, path.join(runDir, 'areas.json'), []);
  return areas.find((a) => a.area === area)?.files ?? null;
}

/** Phase 4: apply the effective verdicts, to one area or the whole run. */
export function runApply({ cwd, runDir, area, dryRun = false, fs = nodeFs }) {
  const { verdicts, unreviewed } = effectiveVerdicts(runDir, fs);
  const listed = area ? areaFiles(fs, runDir, area) : null;
  const all = readInventory(fs, runDir);
  const records = listed ? all.filter((r) => listed.includes(r.file)) : all;
  const report = applyVerdicts({
    cwd,
    records,
    verdicts,
    state: loadState(runDir, fs),
    area: listed ? undefined : area,
    dryRun,
    fs,
  });
  const result = {
    area: area ?? null,
    dryRun,
    unreviewed: unreviewed.length,
    ...report,
  };
  if (!dryRun) {
    writeJson(fs, path.join(runDir, 'apply-report.json'), result);
    fs.writeFileSync(
      path.join(runDir, 'touched.txt'),
      report.touched.map((f) => `${f}\n`).join(''),
    );
  }
  return result;
}

function gitOut(git, cwd, args) {
  const result = git(cwd, ...args);
  return result?.status === 0 ? String(result.stdout ?? '') : null;
}

function verifyFile(file, { cwd, base, git, fs }) {
  const abs = path.join(cwd, file);
  const before = gitOut(git, cwd, ['show', `${base}:${file}`]);
  if (before === null || !fs.existsSync(abs)) return 'added-or-removed';
  const after = fs.readFileSync(abs, 'utf8');
  const lang = languageOf(file);
  if (!lang) return 'unsupported';
  return sameCode(lang, before, after, file) ? null : 'code-changed';
}

/** Re-prove, for a whole branch, that only comments differ from `base`. */
export function runVerify({ cwd, base, git = gitSpawn, fs = nodeFs }) {
  const diff = gitOut(git, cwd, ['diff', '--name-only', '-z', base]);
  if (diff === null) throw new Error(`cannot diff against ${base}`);
  const files = diff.split('\0').filter(Boolean);
  const failures = files
    .map((file) => ({ file, reason: verifyFile(file, { cwd, base, git, fs }) }))
    .filter((f) => f.reason);
  return { base, checked: files.length, failures, ok: failures.length === 0 };
}

const editsFile = (record, verdicts) =>
  record.preclass === 'empty' ||
  ['delete', 'trim'].includes(verdicts.get(record.id)?.action);

/** Phase 3: summary, Excuse report, ADR candidates and the area plan. */
export function runReport({ runDir, fs = nodeFs }) {
  const records = readInventory(fs, runDir);
  const { verdicts, unreviewed } = effectiveVerdicts(runDir, fs);
  const excuses = findingsOf(records, verdicts, (v) => v.category === 'excuse');
  const adrCandidates = findingsOf(
    records,
    verdicts,
    (v) => v.category === 'decision-record' && v.decision.significant,
  );
  const groups = readJson(fs, path.join(runDir, 'excuse-groups.json'), {});
  const { report, problems, ungrouped } = buildExcuseReport(
    groups.groups ?? [],
    excuses,
  );
  const areas = planAreas(
    records.filter((r) => editsFile(r, verdicts)).map((r) => r.file),
  );
  const summary = summarize(records, verdicts);
  writeJson(fs, path.join(runDir, 'summary.json'), summary);
  writeJson(fs, path.join(runDir, 'excuses.json'), excuses);
  writeJson(fs, path.join(runDir, 'adr-candidates.json'), adrCandidates);
  writeJson(fs, path.join(runDir, 'areas.json'), areas);
  const reportPath = path.join(runDir, EXCUSE_REPORT);
  const written = report !== null && ungrouped.length === 0;
  if (written) {
    writeJson(fs, reportPath, report);
    fs.writeFileSync(
      reportPath.replace(/\.json$/, '.md'),
      renderReport(report),
    );
  }
  return {
    counts: summary.counts,
    unreviewed: unreviewed.length,
    excuses: excuses.length,
    ungroupedExcuses: ungrouped,
    groupProblems: problems,
    excuseReport: written && excuses.length > 0 ? reportPath : null,
    adrCandidates: adrCandidates.length,
    areas: areas.map((a) => ({ area: a.area, files: a.files.length })),
  };
}
