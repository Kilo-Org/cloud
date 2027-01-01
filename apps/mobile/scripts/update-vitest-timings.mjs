#!/usr/bin/env node
// Generates apps/mobile/vitest-timings.json from real Vitest JSON reporter
// output (`vitest run --reporter=json --outputFile=...`). Durations are never
// written by hand; rerun this script after running the mobile suite:
//
//   node scripts/update-vitest-timings.mjs \
//     --assert-all-ms <measured ms> \
//     --output vitest-timings.json \
//     <report.json> [<more-report.json>...]
//
// One report may cover the whole suite, or multiple reports may cover shards;
// duplicate files take the slowest observed duration so the manifest stays
// conservative.

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const MOBILE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_OUTPUT = resolve(MOBILE_ROOT, 'vitest-timings.json');
const MOUNTED_TEST_RE = /\.mounted\.test\.tsx?$/;

function parseArgs(argv) {
  let assertAllMs;
  let output = DEFAULT_OUTPUT;
  const reportPaths = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--assert-all-ms') {
      assertAllMs = Number(argv[index + 1]);
      index += 1;
    } else if (arg.startsWith('--assert-all-ms=')) {
      assertAllMs = Number(arg.slice('--assert-all-ms='.length));
    } else if (arg === '--output') {
      output = resolve(argv[index + 1]);
      index += 1;
    } else if (arg.startsWith('--output=')) {
      output = resolve(arg.slice('--output='.length));
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown option: ${arg}`);
    } else {
      reportPaths.push(resolve(arg));
    }
  }
  if (!Number.isFinite(assertAllMs) || assertAllMs <= 0) {
    throw new Error(
      '--assert-all-ms must be a positive number (measure `pnpm --filter kilo-app run assert:all`)'
    );
  }
  if (reportPaths.length === 0) {
    throw new Error('pass at least one Vitest JSON report path');
  }
  return { assertAllMs: Math.ceil(assertAllMs), output, reportPaths };
}

function toPosix(filePath) {
  return filePath.split(sep).join('/');
}

function median(values) {
  if (values.length === 0) return 1;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle];
  return Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

function readReportDurations(reportPath) {
  const report = JSON.parse(readFileSync(reportPath, 'utf8'));
  if (!Array.isArray(report?.testResults)) {
    throw new Error(`${reportPath}: Vitest JSON report has no testResults array`);
  }
  const durations = new Map();
  for (const result of report.testResults) {
    if (typeof result?.name !== 'string') {
      throw new Error(`${reportPath}: test result is missing a string name`);
    }
    const mobilePath = toPosix(relative(MOBILE_ROOT, result.name));
    if (mobilePath.startsWith('../')) {
      throw new Error(`${reportPath}: test result ${result.name} is outside ${MOBILE_ROOT}`);
    }
    const startTime = Number(result.startTime);
    const endTime = Number(result.endTime);
    if (!Number.isFinite(startTime) || !Number.isFinite(endTime) || endTime < startTime) {
      throw new Error(`${reportPath}: test result ${result.name} has invalid start/end times`);
    }
    // The file's wall-clock span covers its hooks and test execution; keep at
    // least 1 ms so an empty or fully skipped file stays in the manifest.
    const durationMs = Math.max(1, Math.ceil(endTime - startTime));
    const previous = durations.get(mobilePath) ?? 0;
    durations.set(mobilePath, Math.max(previous, durationMs));
  }
  return durations;
}

function main() {
  const { assertAllMs, output, reportPaths } = parseArgs(process.argv.slice(2));
  const durationsByPath = new Map();
  for (const reportPath of reportPaths) {
    for (const [mobilePath, durationMs] of readReportDurations(reportPath)) {
      durationsByPath.set(mobilePath, Math.max(durationsByPath.get(mobilePath) ?? 0, durationMs));
    }
  }
  if (durationsByPath.size === 0) {
    throw new Error('no test results found in the supplied reports');
  }
  const sortedPaths = [...durationsByPath.keys()].sort();
  const durationsMs = {};
  const pureDurations = [];
  const mountedDurations = [];
  for (const mobilePath of sortedPaths) {
    const durationMs = durationsByPath.get(mobilePath);
    durationsMs[mobilePath] = durationMs;
    if (MOUNTED_TEST_RE.test(mobilePath)) {
      mountedDurations.push(durationMs);
    } else {
      pureDurations.push(durationMs);
    }
  }
  const manifest = {
    version: 1,
    generatedAt: new Date().toISOString(),
    defaultWeightsMs: {
      'mobile-pure': median(pureDurations),
      'mobile-mounted': median(mountedDurations),
    },
    shardOneOverheadMs: assertAllMs,
    durationsMs,
  };
  writeFileSync(output, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(
    `wrote ${output}: ${sortedPaths.length} files, defaults ${JSON.stringify(manifest.defaultWeightsMs)}, shard-1 overhead ${assertAllMs}ms`
  );
}

main();
