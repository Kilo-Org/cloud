import { cp, readFile, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

// next.config.mjs serves the versioned path with an immutable Cache-Control, so the
// declared pin must exactly match the installed package before copying.
const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const version = packageJson.dependencies?.['monaco-editor'];
const source = new URL('../node_modules/monaco-editor/', import.meta.url);
const installed = JSON.parse(await readFile(new URL('package.json', source), 'utf8'));
if (installed.version !== version) {
  throw new Error(
    `Expected monaco-editor ${version}, but installed version is ${installed.version}`
  );
}

const root = new URL('../public/monaco-editor/', import.meta.url);
await rm(root, { recursive: true, force: true });
await cp(fileURLToPath(new URL('min/vs', source)), fileURLToPath(new URL(`${version}/vs`, root)), {
  recursive: true,
});
