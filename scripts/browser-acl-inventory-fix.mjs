#!/usr/bin/env node
// Fix mode for packages/db/src/browser-acl-inventory.tsv. It reuses the check's
// discovery and fingerprint logic from ./browser-acl-inventory.mjs.
//
//   pnpm check:browser-acl-inventory --fix
//
// --fix renews existing hashes only when the pinned and current sources have
// the same recognized access statements, and adds `none` only for sources
// proven to contain no access statement. Dispositions never change; --prune
// is required to remove rows. Without --fix, pending changes cause failure.

import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

import {
  auditInventory,
  encodeManifestPath,
  extractDatabaseAccess,
  findPinnedSource,
  hasAclMarker,
  manifest,
  writeManifest,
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
if (prune && !fix) {
  console.error('browser-acl-inventory: --prune requires --fix');
  process.exit(2);
}

const root = realpathSync(
  execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim()
);

function parseRows(text) {
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines.map(raw => {
    if (raw === '' || raw.startsWith('#')) return { raw };
    const [encodedPath, sha256, decision] = raw.split('\t');
    return { raw, encodedPath, sha256, decision, file: decodeURIComponent(encodedPath) };
  });
}

const rewrites = new Map();
const needsReview = [];
const additions = [];
const { original, stale } = auditInventory(root, ({ file, source, link, sha256, review }) => {
  function requireReview(reason) {
    needsReview.push(`NEEDS REVIEW: ${file} (${reason})`);
  }

  if (review && link !== undefined) return requireReview('changed symlink fingerprint');
  const current = extractDatabaseAccess(source);
  if (current === undefined || (link !== undefined && hasAclMarker(link))) {
    return requireReview('unrecognized ACL source syntax');
  }
  if (!review) {
    if (current.hasAccess) return requireReview('contains a database access statement');
    additions.push({ file, sha256 });
    return;
  }

  const pinned = findPinnedSource(root, file, review.sha256);
  if (pinned === undefined) return requireReview('pinned source not found in git history');
  const previous = extractDatabaseAccess(pinned);
  if (previous === undefined) return requireReview('unrecognized pinned ACL source syntax');
  // Checking order as well as membership keeps revocations and repeated statements intact.
  if (
    previous.statements.length !== current.statements.length ||
    previous.statements.some((statement, index) => statement !== current.statements[index])
  ) {
    return requireReview('database access statements changed');
  }
  rewrites.set(file, sha256);
});
const removed = prune ? stale : [];
const kept = prune ? [] : stale;
const staleReport = kept.map(file =>
  existsSync(join(root, file))
    ? `STALE ROW: ${file} no longer contains an ACL marker (pass --prune to remove the row)`
    : `DELETED: ${file} is not in the checkout (pass --prune to remove the row)`
);

let exitCode = needsReview.length > 0 || kept.length > 0 ? 1 : 0;

if (rewrites.size > 0) {
  console.log(`${fix ? 'rewrote' : 'stale'} hash: ${[...rewrites.keys()].join(', ')}`);
}
if (additions.length > 0) {
  console.log(
    `${fix ? 'added' : 'would add'} row (none): ${additions.map(entry => entry.file).join(', ')}`
  );
}
if (removed.length > 0) {
  console.log(`removed row: ${removed.join(', ')}`);
}
for (const line of staleReport) console.error(line);
for (const line of needsReview) console.error(line);

if (!fix) {
  if (rewrites.size > 0 || additions.length > 0) exitCode = 1;
  if (exitCode === 0) console.log('inventory: up to date');
  else console.error('inventory: stale; rerun with --fix');
  process.exit(exitCode);
}

if (rewrites.size === 0 && additions.length === 0 && removed.length === 0) {
  if (exitCode === 0) console.log('inventory: up to date');
  process.exit(exitCode);
}

const removedFiles = new Set(removed);
const lines = [];
for (const row of parseRows(original.toString('utf8'))) {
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
writeManifest(root, `${lines.join('\n')}\n`);
console.log(`wrote ${manifest}`);
process.exit(exitCode);
