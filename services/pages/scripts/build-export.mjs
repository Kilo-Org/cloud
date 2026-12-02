#!/usr/bin/env node
// Materialize the dormant one-off export entry beside the pinned Pages build.
//
// `pnpm run build` fills `dist/` from `source.json`; this script adds the wrapper and the two
// reviewed export modules to `dist/worker/` without changing `wrangler.jsonc`. An operator deploys
// `dist/worker/export-wrapper.mjs` by path (with `--no-bundle`) only inside an armed window. A
// normal deploy still uses `dist/worker/index.js` and is unaffected.
import { copyFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const service = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repository = path.resolve(service, '../..');
const workerDirectory = path.join(service, 'dist', 'worker');

if (!existsSync(path.join(workerDirectory, 'index.js'))) {
  console.error('build-export: dist/worker/index.js is missing; run `pnpm run build` first');
  process.exit(1);
}

const copies = [
  [path.join(service, 'export', 'wrapper.mjs'), path.join(workerDirectory, 'export-wrapper.mjs')],
  [
    path.join(repository, 'scripts/secrets-migration/batch-copy/secret-export.mjs'),
    path.join(workerDirectory, 'secret-export.mjs'),
  ],
  [
    path.join(repository, 'scripts/secrets-migration/batch-copy/infisical-writer.mjs'),
    path.join(workerDirectory, 'infisical-writer.mjs'),
  ],
];

for (const [from, to] of copies) {
  if (!existsSync(from)) {
    console.error(`build-export: missing ${path.relative(repository, from)}`);
    process.exit(1);
  }
  copyFileSync(from, to);
  console.log(`build-export: ${path.relative(service, to)}`);
}

console.log(
  'build-export: deploy dist/worker/export-wrapper.mjs with --no-bundle only in the armed window'
);
