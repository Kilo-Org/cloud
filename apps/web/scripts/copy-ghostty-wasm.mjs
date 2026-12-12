import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const asset = require.resolve('ghostty-web/ghostty-vt.wasm');
const version = '0.4.0-next.21.g640db46';
const installed = JSON.parse(await readFile(join(dirname(asset), 'package.json'), 'utf8'));
if (installed.version !== version) throw new Error(`Expected ghostty-web ${version}`);

const destination = new URL(`../public/cloud-agent/ghostty/${version}/`, import.meta.url);
await mkdir(destination, { recursive: true });
await copyFile(asset, new URL('ghostty-vt.wasm', destination));
