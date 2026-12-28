#!/usr/bin/env node
// Fill `dist/` with the output shell from the Pages release that
// `../pages-prod/source.json` pins.
//
// `output/worker.js` is built by nteract's release workflow; this script only
// verifies and copies it. It compiles, bundles and runs nothing from nteract.
//
// The output shell follows the production Pages pin (`../pages-prod/source.json`)
// so staging-only bumps in `../pages/source.json` do not mutate production's
// output shell. This script reads it, downloads and checks the archive with the
// same code as the Pages build (`../pages/scripts/pinned.mjs`), compares the
// package's `output/wrangler.json` with `wrangler.jsonc`, checks
// `output/worker.js` against the sha256 the build receipt certifies, and writes
// that one module to `dist/worker.js`. It runs as `predeploy`, so
// `deploy-workers.yml` fills `dist/` right before `wrangler deploy`.
//
// Every string it prints from the archive goes through `printable` or
// `JSON.stringify`, so the package cannot write a workflow command into the
// job log.
//
// `--archive FILE` reads a local archive instead of downloading one, for a
// package built by hand. The digest check still applies.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'jsonc-parser';
import { runBuild, withPinnedPackage } from '../../pages/scripts/pinned.mjs';
import { buildShell } from './shell.mjs';

const service = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sourcePath = path.resolve(service, '../pages-prod/source.json');

async function build(localArchive) {
  const committed = parse(readFileSync(path.join(service, 'wrangler.jsonc'), 'utf8'));
  return withPinnedPackage(
    localArchive,
    opened => buildShell(opened, committed, service),
    sourcePath
  );
}

await runBuild('build.mjs', build);
