#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'jsonc-parser';
import { buildPagesWorker, runBuild } from '../../pages/scripts/pinned.mjs';

const service = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function build(localArchive) {
  const committed = parse(readFileSync(path.join(service, 'wrangler.jsonc'), 'utf8'));
  return buildPagesWorker({ service, committed, localArchive });
}

await runBuild('build.mjs', build);
