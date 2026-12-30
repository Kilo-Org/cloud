import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);

// package.json dependencies['ghostty-web'] is the single source of truth for
// the versioned Ghostty WASM asset path, shared with
// src/components/cloud-agent-next/ghostty-wasm.ts.
const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const version = packageJson.dependencies?.['ghostty-web'];
if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
  throw new Error(
    `Expected an exact ghostty-web version in apps/web/package.json, got ${JSON.stringify(version)}`
  );
}

const asset = require.resolve('ghostty-web/ghostty-vt.wasm');
const installed = JSON.parse(await readFile(join(dirname(asset), 'package.json'), 'utf8'));
if (installed.version !== version) throw new Error(`Expected ghostty-web ${version}`);

const destination = new URL(`../public/cloud-agent/ghostty/${version}/`, import.meta.url);
await mkdir(destination, { recursive: true });
await copyFile(asset, new URL('ghostty-vt.wasm', destination));
