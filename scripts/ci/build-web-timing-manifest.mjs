#!/usr/bin/env node
// Build the timing manifest that balances web Jest shards by measured duration.
//
// Usage (from the repository root):
//   node scripts/ci/build-web-timing-manifest.mjs --input <path> [--input <path>] \
//     [--out apps/web/src/tests/setup/timing-manifest.json] [--min-observations 3]
//
// Each input is a file or directory of `web-test` job logs (.log, .log.gz) or decoded execution
// records (.json: an array, or an object with a `records` array). To refresh the manifest, collect
// the logs of recent successful merge_group and main CI runs, then run the command above:
//   gh api 'repos/Kilo-Org/cloud/actions/workflows/ci.yml/runs?event=merge_group&status=success'
//   gh api --paginate 'repos/Kilo-Org/cloud/actions/runs/<run>/jobs?per_page=100'
//   gh api 'repos/Kilo-Org/cloud/actions/jobs/<job>/logs' --allow-escape-sequences > <dir>/<job>.log
//
// Only passed first attempts from merge_group and push runs count, once per run and command. A file
// needs --min-observations of them; otherwise the sequencer uses its path-class median. Files that
// no longer exist are dropped. Prints coverage statistics to stdout.
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gunzipSync } from 'node:zlib';

import timingPathClass from '../../apps/web/src/tests/setup/timing-path-class.cjs';
import { isMainModule } from '../validate.mjs';
import { decodeExecutionRecordLines } from './execution-record.mjs';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const DEFAULT_OUT = join(REPO_ROOT, 'apps/web/src/tests/setup/timing-manifest.json');
const MANIFEST_SCHEMA = 'web-jest-timing-manifest-v1';
const DEFAULT_MIN_OBSERVATIONS = 3;
const MIN_DURATION_MS = 50;
const MAX_DURATION_MS = 300_000;
const EVENTS = new Set(['merge_group', 'push']);
const DEFAULT_CLASS_MEDIANS_MS = { 1: 1500, 3: 2500, 4: 6400, 8: 4400 };

function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function clampedMedian(values) {
  return Math.min(MAX_DURATION_MS, Math.max(MIN_DURATION_MS, Math.round(median(values))));
}

function isObservation(record) {
  return (
    record?.runner === 'jest' &&
    record.project === 'apps/web' &&
    record.attempt === 1 &&
    record.status === 'passed' &&
    EVENTS.has(record.event) &&
    typeof record.file === 'string' &&
    Number.isFinite(record.durationMs)
  );
}

export function buildTimingManifest(
  records,
  { fileExists, minObservations = DEFAULT_MIN_OBSERVATIONS }
) {
  const seen = new Set();
  const durationsByFile = new Map();
  for (const record of records) {
    if (!isObservation(record)) continue;
    const key = JSON.stringify([record.runId, record.runAttempt, record.commandId, record.file]);
    if (seen.has(key)) continue;
    seen.add(key);
    const durations = durationsByFile.get(record.file);
    if (durations) durations.push(record.durationMs);
    else durationsByFile.set(record.file, [record.durationMs]);
  }

  const files = {};
  const classDurations = {};
  const observations = [];
  let missing = 0;
  let underObserved = 0;
  for (const file of [...durationsByFile.keys()].sort()) {
    const durations = durationsByFile.get(file);
    if (!fileExists(file)) {
      missing += 1;
    } else if (durations.length < minObservations) {
      underObserved += 1;
    } else {
      files[file] = clampedMedian(durations);
      observations.push(durations.length);
      (classDurations[timingPathClass.pathClassWeight(file)] ??= []).push(files[file]);
    }
  }
  if (observations.length === 0) throw new Error('no file has enough observations');

  const classMediansMs = {};
  for (const [weight, fallback] of Object.entries(DEFAULT_CLASS_MEDIANS_MS)) {
    classMediansMs[weight] = classDurations[weight]
      ? clampedMedian(classDurations[weight])
      : fallback;
  }
  return {
    manifest: { schema: MANIFEST_SCHEMA, classMediansMs, files },
    stats: {
      files: observations.length,
      missing,
      underObserved,
      runs: new Set([...seen].map(key => JSON.parse(key)[0])).size,
      observationsPerFile: {
        min: observations.reduce((low, count) => Math.min(low, count)),
        median: median(observations),
        max: observations.reduce((high, count) => Math.max(high, count)),
      },
      totalSeconds: Math.round(Object.values(files).reduce((sum, ms) => sum + ms, 0) / 1000),
    },
  };
}

export function readRecords(input) {
  if (statSync(input).isDirectory()) {
    return readdirSync(input)
      .sort()
      .flatMap(entry => readRecords(join(input, entry)));
  }
  if (input.endsWith('.json')) {
    const parsed = JSON.parse(readFileSync(input, 'utf8'));
    return Array.isArray(parsed) ? parsed : (parsed?.records ?? []);
  }
  if (input.endsWith('.log.gz')) {
    return decodeExecutionRecordLines(gunzipSync(readFileSync(input)).toString('utf8')).records;
  }
  if (input.endsWith('.log'))
    return decodeExecutionRecordLines(readFileSync(input, 'utf8')).records;
  return [];
}

function main() {
  const { values } = parseArgs({
    options: {
      input: { type: 'string', multiple: true },
      out: { type: 'string', default: DEFAULT_OUT },
      'min-observations': { type: 'string', default: String(DEFAULT_MIN_OBSERVATIONS) },
    },
  });
  if (!values.input) throw new Error('missing --input');
  const minObservations = Number(values['min-observations']);
  if (!Number.isInteger(minObservations) || minObservations < 1) {
    throw new Error('--min-observations must be a positive integer');
  }
  const { manifest, stats } = buildTimingManifest(values.input.flatMap(readRecords), {
    fileExists: file => existsSync(join(REPO_ROOT, file)),
    minObservations,
  });
  writeFileSync(values.out, `${JSON.stringify(manifest, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(stats, null, 2)}\n`);
}

if (isMainModule(import.meta.url, process.argv[1])) main();
