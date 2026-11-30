#!/usr/bin/env node
// Fix mode for packages/db/src/browser-acl-inventory.tsv. It reuses the check's
// discovery and fingerprint logic from ./browser-acl-inventory.mjs.
//
//   pnpm check:browser-acl-inventory --fix
//
// --fix rewrites the hash column of existing rows whose source bytes changed
// and appends a `none` row for a newly detected file only when that file
// contains no database access statement. An existing disposition is never
// changed, and a row is never removed without --prune. Without --fix the script
// reports what it would change and exits non-zero when the manifest is stale.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  discoverAclSources,
  encodeManifestPath,
  hasDatabaseAccess,
  manifest,
  readReviews,
} from './browser-acl-inventory.mjs';

const options = new Set(process.argv.slice(2));
for (const option of options) {
  if (option !== '--fix' && option !== '--prune') {
    console.error(`browser-acl-inventory: unknown option ${option}`);
    process.exit(2);
  }
}
const fix = options.has('--fix');
const prune = options.has('--prune');

const root = realpathSync(
  execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim()
);
const manifestPath = join(root, manifest);
const original = readFileSync(manifestPath);
readReviews(original);

function parseRows(text) {
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines.map(raw => {
    if (raw === '' || raw.startsWith('#')) return { raw };
    const [encodedPath, sha256, decision] = raw.split('\t');
    return { raw, encodedPath, sha256, decision, file: decodeURIComponent(encodedPath) };
  });
}

const rows = parseRows(original.toString('utf8'));
const detected = discoverAclSources(root);
const detectedByFile = new Map(detected.map(entry => [entry.file, entry]));
const rowFiles = new Set(rows.filter(row => row.file !== undefined).map(row => row.file));

const rewrites = new Map();
const staleRows = [];
for (const row of rows) {
  if (row.file === undefined) continue;
  const entry = detectedByFile.get(row.file);
  if (entry === undefined) {
    staleRows.push(row);
  } else if (entry.sha256 !== row.sha256) {
    rewrites.set(row.file, entry.sha256);
  }
}

const needsReview = [];
const additions = [];
for (const entry of detected) {
  if (rowFiles.has(entry.file)) continue;
  if (hasDatabaseAccess(entry.source)) needsReview.push(entry.file);
  else additions.push({ file: entry.file, sha256: entry.sha256 });
}

const removed = prune ? staleRows : [];
const kept = prune ? [] : staleRows;
const staleReport = kept.map(row =>
  existsSync(join(root, row.file))
    ? `STALE ROW: ${row.file} no longer contains an ACL marker (pass --prune to remove the row)`
    : `DELETED: ${row.file} is not in the checkout (pass --prune to remove the row)`
);

let exitCode = 0;
if (needsReview.length > 0) exitCode = 1;
if (staleRows.length > 0 && !prune) exitCode = 1;

if (rewrites.size > 0) {
  console.log(`${fix ? 'rewrote' : 'stale'} hash: ${[...rewrites.keys()].join(', ')}`);
}
if (additions.length > 0) {
  console.log(
    `${fix ? 'added' : 'would add'} row (none): ${additions.map(entry => entry.file).join(', ')}`
  );
}
if (removed.length > 0) {
  console.log(`removed row: ${removed.map(row => row.file).join(', ')}`);
}
for (const line of staleReport) console.error(line);
for (const file of needsReview) console.error(`NEEDS REVIEW: ${file}`);

if (!fix) {
  if (rewrites.size > 0 || additions.length > 0) exitCode = 1;
  if (exitCode === 0) console.log('inventory: up to date');
  else console.error('inventory: stale; rerun with --fix');
  process.exit(exitCode);
}

if (rewrites.size === 0 && additions.length === 0 && removed.length === 0) {
  console.log('inventory: up to date');
  process.exit(exitCode);
}

const removedFiles = new Set(removed.map(row => row.file));
const lines = [];
for (const row of rows) {
  if (row.file === undefined) {
    lines.push(row.raw);
    continue;
  }
  if (removedFiles.has(row.file)) continue;
  const sha256 = rewrites.get(row.file) ?? row.sha256;
  lines.push(`${row.encodedPath}\t${sha256}\t${row.decision}`);
}
for (const entry of additions) {
  lines.push(`${encodeManifestPath(entry.file)}\t${entry.sha256}\tnone`);
}
writeFileSync(manifestPath, `${lines.join('\n')}\n`);
console.log(`wrote ${manifest}`);
process.exit(exitCode);
