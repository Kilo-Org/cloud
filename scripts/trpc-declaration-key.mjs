#!/usr/bin/env node
// Print `key=<sha256>` for the inputs of the @kilocode/trpc declaration build.
//
// The key covers every file the declaration program reads that lives in the
// repository (from `tsrs --listFilesOnly`), the build configuration, and the
// lockfile entries of the importer closures of every workspace represented in
// that listing, which pin every file the build reads under node_modules. Any
// failure exits non-zero: a key that misses an input would restore stale
// declarations.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';

import { buildKeyInput } from './build-key-inputs.mjs';
import { readDependencySnapshot } from './changed-dependencies.mjs';
import { isMainModule } from './validate.mjs';

export function declarationListing(root = process.cwd()) {
  const trpc = resolve(root, 'packages/trpc');
  const listed = execFileSync(
    resolve(root, 'node_modules/.bin/tsrs'),
    ['-p', 'tsconfig.build.json', '--listFilesOnly'],
    {
      cwd: trpc,
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    }
  )
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean);
  if (listed.length === 0) throw new Error('tsrs listed no files for packages/trpc');
  return listed
    .map(file => relative(root, resolve(trpc, file)))
    .filter(path => !path.startsWith('..') && !path.split('/').includes('node_modules'));
}

export function declarationWorkspaceDirectories(root, listing) {
  const read = path => readFileSync(resolve(root, path), 'utf8');
  const directories = new Set(['packages/trpc']);
  let importers;
  try {
    importers = Object.keys(readDependencySnapshot(read).lockfile.importers ?? {});
  } catch {
    return [...directories];
  }
  for (const file of listing) {
    const matches = importers.filter(
      directory => directory !== '.' && (file === directory || file.startsWith(`${directory}/`))
    );
    if (matches.length === 0) {
      if (importers.includes('.')) directories.add('.');
      continue;
    }
    matches.sort((left, right) => right.length - left.length);
    directories.add(matches[0]);
  }
  return [...directories].sort();
}

export function trpcDeclarationKey(root, listing = declarationListing(root)) {
  const files = new Set([
    'packages/trpc/package.json',
    'packages/trpc/tsconfig.json',
    'packages/trpc/tsconfig.build.json',
    'packages/trpc/rollup.config.mjs',
    // The action holds the build command, and this script decides the inputs:
    // a change to either must not reuse declarations built the old way.
    '.github/actions/trpc-declarations/action.yml',
    'scripts/trpc-declaration-key.mjs',
    'scripts/build-key-inputs.mjs',
  ]);
  for (const path of listing) files.add(path);
  return buildKeyInput(root, declarationWorkspaceDirectories(root, listing), files);
}

function main() {
  const root = process.cwd();
  let listing;
  try {
    listing = declarationListing(root);
  } catch {
    console.error('Failed to list tRPC declaration inputs');
    process.exitCode = 1;
    return;
  }
  console.log(`key=${trpcDeclarationKey(root, listing)}`);
}

if (isMainModule(import.meta.url, process.argv[1])) main();
