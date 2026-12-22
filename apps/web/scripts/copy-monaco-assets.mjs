import { cp, mkdir, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);

export const MONACO_EDITOR_VERSION = '0.55.1';

export function assertMonacoEditorVersion(
  installedVersion,
  expectedVersion = MONACO_EDITOR_VERSION
) {
  if (installedVersion !== expectedVersion) {
    throw new Error(
      `Expected monaco-editor ${expectedVersion}, found ${installedVersion ?? 'unknown'}`
    );
  }
}

export async function copyMonacoAssets({
  packageJsonPath = require.resolve('monaco-editor/package.json'),
  publicDir = fileURLToPath(new URL('../public/', import.meta.url)),
} = {}) {
  const packageDir = dirname(packageJsonPath);
  const installed = JSON.parse(await readFile(packageJsonPath, 'utf8'));
  assertMonacoEditorVersion(installed.version);

  const sourceDir = join(packageDir, 'min', 'vs');
  const destinationDir = join(publicDir, 'monaco', MONACO_EDITOR_VERSION, 'vs');
  await mkdir(dirname(destinationDir), { recursive: true });
  await rm(destinationDir, { recursive: true, force: true });
  await cp(sourceDir, destinationDir, { recursive: true });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await copyMonacoAssets();
}
