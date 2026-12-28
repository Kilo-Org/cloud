#!/usr/bin/env node
// Decide whether a change can alter the @kilocode/trpc declaration program.
//
// A negative answer is only safe when the changed-path list was read without
// error and is non-empty, the compiler listing succeeded and names both entry
// sources, no changed path is in the listing, and every change in a workspace
// the listing reaches (or outside every workspace) is an existing TypeScript
// source modification. Any doubt answers true so the caller builds and checks
// the declarations.
import { execFileSync } from 'node:child_process';

import { workspaceDirs } from '../affected-workspaces.mjs';
import { declarationListing } from '../trpc-declaration-key.mjs';
import { isMainModule } from '../validate.mjs';

const ENTRY_SOURCES = ['packages/trpc/src/index.ts', 'packages/trpc/src/mobile.ts'];
const SOURCE_SUFFIX = /\.tsx?$/;
const ERROR_CODES = new Set([
  'no_base',
  'git_diff_failed',
  'listing_failed',
  'workspace_list_failed',
  'probe_failed',
]);

const verdict = (types_changed, code, reason, { changed = 0, status } = {}) => ({
  types_changed,
  code,
  reason,
  changed,
  ...(status ? { status: status[0] } : {}),
});
const fail = (code, reason, detail) => verdict(true, code, reason, detail);

function parseRecords(raw) {
  if (typeof raw !== 'string') return null;
  if (raw.length > 0 && !raw.endsWith('\0')) return null;
  const tokens = raw.split('\0');
  if (tokens.length > 0 && tokens[tokens.length - 1] === '') tokens.pop();
  if (tokens.length % 2 !== 0) return null;
  const records = [];
  for (let index = 0; index < tokens.length; index += 2) {
    const status = tokens[index];
    const path = tokens[index + 1];
    if (!/^[A-Z][0-9]*$/.test(status) || !path) return null;
    // --no-renames prevents R/C records; one here means the record stream
    // cannot be read as status/path pairs.
    if (status.startsWith('R') || status.startsWith('C')) return null;
    records.push({ status, path });
  }
  return records;
}

function workspaceOwner(path, workspaces) {
  let owner = null;
  for (const dir of workspaces) {
    if (path === dir || path.startsWith(`${dir}/`)) {
      if (!owner || dir.length > owner.length) owner = dir;
    }
  }
  return owner;
}

export function probeTypesChanged(records, listing, workspaces = []) {
  const parsed = parseRecords(records);
  if (parsed === null) return fail('diff_unreadable', 'the changed-path list could not be read');
  if (parsed.length === 0) return fail('diff_empty', 'the changed-path list is empty');
  const changed = parsed.length;
  if (!Array.isArray(listing) || listing.length === 0) {
    return fail('listing_empty', 'the compiler listing is empty', { changed });
  }
  const listed = new Set();
  for (const path of listing) {
    if (typeof path !== 'string' || path.length === 0) {
      return fail('listing_unreadable', 'the compiler listing is unreadable', { changed });
    }
    listed.add(path);
  }
  for (const entry of ENTRY_SOURCES) {
    if (!listed.has(entry)) {
      return fail('listing_missing_entry', `the compiler listing lacks ${entry}`, { changed });
    }
  }
  const workspaceList = Array.isArray(workspaces) ? workspaces : [];
  const listedWorkspaces = new Set();
  for (const path of listed) {
    const owner = workspaceOwner(path, workspaceList);
    if (owner) listedWorkspaces.add(owner);
  }
  for (const { status, path } of parsed) {
    if (listed.has(path)) {
      return fail('in_program', `changed path is in the declaration program: ${path}`, {
        changed,
        status,
      });
    }
    const owner = workspaceOwner(path, workspaceList);
    if (owner !== null && !listedWorkspaces.has(owner)) {
      const name = path.slice(path.lastIndexOf('/') + 1);
      if (status !== 'M' && status !== 'A') {
        return fail(
          'structural_unlisted',
          `structural change in a workspace with no listed file: ${status} ${path}`,
          { changed, status }
        );
      }
      if (name === 'package.json' || /^tsconfig.*\.json$/.test(name)) {
        return fail(
          'manifest_unlisted',
          `manifest or config change in a workspace with no listed file: ${path}`,
          { changed, status }
        );
      }
      continue;
    }
    if (status !== 'M') {
      return fail(
        'structural_outside',
        `structural change outside the declaration program: ${status} ${path}`,
        { changed, status }
      );
    }
    if (!SOURCE_SUFFIX.test(path)) {
      return fail(
        'non_source_outside',
        `non-source change outside the declaration program: ${path}`,
        {
          changed,
          status,
        }
      );
    }
  }
  return verdict(
    false,
    'no_intersection',
    `no changed path intersects the declaration program (${parsed.length} changed path(s))`,
    { changed }
  );
}

export function runProbe({ base, root = process.cwd() } = {}) {
  if (!base) return fail('no_base', 'no base revision was provided');
  let records;
  try {
    records = execFileSync('git', ['diff', '--name-status', '--no-renames', '-z', base, 'HEAD'], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch {
    return fail('git_diff_failed', 'git diff failed');
  }
  let listing;
  try {
    listing = declarationListing(root);
  } catch {
    return fail('listing_failed', 'the tRPC compiler listing failed');
  }
  let workspaces;
  try {
    workspaces = workspaceDirs(root);
  } catch {
    return fail('workspace_list_failed', 'the workspace list could not be read');
  }
  return probeTypesChanged(records, listing, workspaces);
}

function runnerLine(result) {
  const fields = [`reason=${result.code}`, `changed=${result.changed}`];
  if (result.status) fields.push(`status=${result.status}`);
  return `trpc program probe: ${fields.join(' ')}`;
}

function main() {
  let result;
  try {
    result = runProbe({ base: process.env.TRPC_PROBE_BASE ?? '' });
  } catch {
    result = fail('probe_failed', 'probe failed');
  }
  if (ERROR_CODES.has(result.code)) {
    console.error(`::warning::${runnerLine(result)}`);
  } else {
    console.error(runnerLine(result));
  }
  console.log(`types_changed=${result.types_changed}`);
}

if (isMainModule(import.meta.url, process.argv[1])) main();
