#!/usr/bin/env node
// Materialize the dormant one-off export entry beside the pinned Pages build.
//
// `pnpm run build` fills `dist/` from `source.json`; this script adds the wrapper and the two
// reviewed export modules to `dist/worker/`, then writes an export-only Wrangler config derived
// from `wrangler.jsonc`. The normal config is not changed, so an ordinary deploy still uses
// `dist/worker/index.js`. Wrangler's no-bundle rules do not collect .js/.mjs siblings by default;
// the generated config adds one ESModule rule for the entry's three imports.
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse } from 'jsonc-parser';

const EXPORT_ENTRY = 'dist/worker/export-wrapper.mjs';
// No-bundle rule globs resolve against the entry's directory, so these are siblings of the
// wrapper, not paths from the package root.
const EXPORT_MODULES = ['index.js', 'secret-export.mjs', 'infisical-writer.mjs'];

/** The normal config with only the export entry, assets path and ESModule rule changed. */
export function exportConfig(committed) {
  const config = structuredClone(committed);
  delete config.$schema;
  config.main = EXPORT_ENTRY;
  config.no_bundle = true;
  if (config.assets) config.assets.directory = 'dist/public';
  config.rules = [...(config.rules ?? []), { type: 'ESModule', globs: EXPORT_MODULES }];
  return config;
}

function main() {
  const service = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const repository = path.resolve(service, '../..');
  const workerDirectory = path.join(service, 'dist', 'worker');
  if (!existsSync(path.join(workerDirectory, 'index.js'))) {
    throw new Error('dist/worker/index.js is missing; run `pnpm run build` first');
  }

  const copies = [
    [
      path.join(repository, 'scripts/secrets-migration/batch-copy/pages-export-wrapper.mjs'),
      path.join(workerDirectory, 'export-wrapper.mjs'),
    ],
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
    if (!existsSync(from)) throw new Error(`missing ${path.relative(repository, from)}`);
    copyFileSync(from, to);
    console.log(`build-export: ${path.relative(service, to)}`);
  }

  const configPath = path.join(service, 'wrangler.export.generated.jsonc');
  const committed = parse(readFileSync(path.join(service, 'wrangler.jsonc'), 'utf8'));
  writeFileSync(configPath, `${JSON.stringify(exportConfig(committed), null, 2)}\n`);
  console.log(`build-export: ${path.relative(service, configPath)}`);
  console.log('build-export: deploy with --config wrangler.export.generated.jsonc --no-bundle');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(`build-export: ${error.message}`);
    process.exit(1);
  }
}
