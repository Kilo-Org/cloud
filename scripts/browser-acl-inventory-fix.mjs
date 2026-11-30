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
  findPinnedSources,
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

const rewrites = new Map();
const needsReview = [];
const additions = [];
const pendingHistory = new Map();
const { original, rows, stale } = auditInventory(root, ({ file, source, link, sha256, review }) => {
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

  pendingHistory.set(file, { pinnedHash: review.sha256, sha256, current });
});
const pinned = findPinnedSources(
  root,
  [...pendingHistory].map(([file, candidate]) => [file, candidate.pinnedHash])
);
for (const [file, { current, sha256 }] of pendingHistory) {
  const { previous, reason } = pinned.get(file);
  if (!previous) {
    needsReview.push(`NEEDS REVIEW: ${file} (${reason})`);
    continue;
  }
  // Checking order as well as membership keeps revocations and repeated statements intact.
  if (
    previous.statements.length !== current.statements.length ||
    previous.statements.some((statement, index) => statement !== current.statements[index])
  ) {
    needsReview.push(`NEEDS REVIEW: ${file} (database access statements changed)`);
    continue;
  }
  rewrites.set(file, sha256);
}
const removed = prune ? stale : [];
const kept = prune ? [] : stale;
const staleReport = kept.map(file =>
  existsSync(join(root, file))
    ? `STALE ROW: ${file} no longer contains an ACL marker (pass --prune to remove the row)`
    : `DELETED: ${file} is not in the checkout (pass --prune to remove the row)`
);

const pending = rewrites.size > 0 || additions.length > 0 || removed.length > 0;
const exitCode = needsReview.length > 0 || kept.length > 0 || (!fix && pending) ? 1 : 0;

if (fix && pending) {
  const removedFiles = new Set(removed);
  const lines = [];
  for (const row of rows) {
    if (removedFiles.has(row.file)) continue;
    const sha256 = rewrites.get(row.file);
    lines.push(sha256 ? `${row.encodedPath}\t${sha256}\t${row.decision}` : row.raw);
  }
  for (const entry of additions) {
    lines.push(`${encodeManifestPath(entry.file)}\t${entry.sha256}\tnone`);
  }
  writeManifest(root, original, Buffer.from(`${lines.join('\n')}\n`));
}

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

if (fix && pending) console.log(`wrote ${manifest}`);
else if (exitCode === 0) console.log('inventory: up to date');
else if (!fix) console.error('inventory: stale; rerun with --fix');
process.exit(exitCode);
