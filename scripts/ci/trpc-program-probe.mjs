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

const ENTRY_SOURCES = ['packages/trpc/src/index.ts', 'packages/trpc/src/mobile.ts'];
const SOURCE_SUFFIX = /\.tsx?$/;

const fail = reason => ({ types_changed: true, reason });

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
  if (parsed === null) return fail('the changed-path list could not be read');
  if (parsed.length === 0) return fail('the changed-path list is empty');
  if (!Array.isArray(listing) || listing.length === 0) {
    return fail('the compiler listing is empty');
  }
  const listed = new Set();
  for (const path of listing) {
    if (typeof path !== 'string' || path.length === 0) {
      return fail('the compiler listing is unreadable');
    }
    listed.add(path);
  }
  for (const entry of ENTRY_SOURCES) {
    if (!listed.has(entry)) return fail(`the compiler listing lacks ${entry}`);
  }
  const workspaceList = Array.isArray(workspaces) ? workspaces : [];
  const listedWorkspaces = new Set();
  for (const path of listed) {
    const owner = workspaceOwner(path, workspaceList);
    if (owner) listedWorkspaces.add(owner);
  }
  for (const { status, path } of parsed) {
    if (listed.has(path)) {
      return fail(`changed path is in the declaration program: ${path}`);
    }
    const owner = workspaceOwner(path, workspaceList);
    if (owner !== null && !listedWorkspaces.has(owner)) {
      const name = path.slice(path.lastIndexOf('/') + 1);
      if (status !== 'M' && status !== 'A') {
        return fail(`structural change in a workspace with no listed file: ${status} ${path}`);
      }
      if (name === 'package.json' || /^tsconfig.*\.json$/.test(name)) {
        return fail(`manifest or config change in a workspace with no listed file: ${path}`);
      }
      continue;
    }
    if (status !== 'M') {
      return fail(`structural change outside the declaration program: ${status} ${path}`);
    }
    if (!SOURCE_SUFFIX.test(path)) {
      return fail(`non-source change outside the declaration program: ${path}`);
    }
  }
  return {
    types_changed: false,
    reason: `no changed path intersects the declaration program (${parsed.length} changed path(s))`,
  };
}

function firstLine(error) {
  const detail = String(error?.stderr ?? error?.message ?? error);
  const line = detail.split('\n').find(Boolean) ?? detail;
  return line.trim();
}

export function runProbe({ base, root = process.cwd() } = {}) {
  if (!base) return fail('no base revision was provided');
  let records;
  try {
    records = execFileSync('git', ['diff', '--name-status', '--no-renames', '-z', base, 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (error) {
    return fail(`git diff against ${base} failed: ${firstLine(error)}`);
  }
  let listing;
  try {
    listing = declarationListing(root);
  } catch (error) {
    return fail(`the tRPC compiler listing failed: ${firstLine(error)}`);
  }
  let workspaces;
  try {
    workspaces = workspaceDirs(root);
  } catch (error) {
    return fail(`the workspace list could not be read: ${firstLine(error)}`);
  }
  return probeTypesChanged(records, listing, workspaces);
}

const probeErrorReason = reason =>
  reason === 'no base revision was provided' ||
  reason.startsWith('git diff against ') ||
  reason.startsWith('the tRPC compiler listing failed') ||
  reason.startsWith('the workspace list could not be read: ') ||
  reason.startsWith('probe failed: ');

function main() {
  let result;
  try {
    result = runProbe({ base: process.env.TRPC_PROBE_BASE ?? '' });
  } catch (error) {
    result = fail(`probe failed: ${firstLine(error)}`);
  }
  if (probeErrorReason(result.reason)) {
    console.error(`::warning::trpc program probe: ${result.reason}`);
  } else {
    console.error(`trpc program probe: ${result.reason}`);
  }
  console.log(`types_changed=${result.types_changed}`);
}

if (import.meta.main) main();
