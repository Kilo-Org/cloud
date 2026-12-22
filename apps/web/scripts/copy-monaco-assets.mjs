import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function hasMatchingMonacoAssets(destinationDir, versionPath, expectedVersion) {
  return (
    existsSync(join(destinationDir, 'loader.js')) &&
    existsSync(versionPath) &&
    readFileSync(versionPath, 'utf8').trim() === expectedVersion
  );
}

export function ensureMonacoAssets() {
  const require = createRequire(import.meta.url);
  const { version } = JSON.parse(
    readFileSync(require.resolve('monaco-editor/package.json'), 'utf8')
  );
  const sourceDir = dirname(require.resolve('monaco-editor/min/vs/loader.js'));
  const rootDir = fileURLToPath(new URL('../public/monaco-editor/', import.meta.url));
  const destinationDir = join(rootDir, 'vs');
  const versionPath = join(rootDir, '.version');

  if (hasMatchingMonacoAssets(destinationDir, versionPath, version)) {
    return;
  }

  const stagingDir = join(rootDir, `.vs-tmp-${process.pid}-${Date.now()}`);
  mkdirSync(rootDir, { recursive: true });
  try {
    cpSync(sourceDir, stagingDir, { recursive: true });
    rmSync(destinationDir, { recursive: true, force: true });
    renameSync(stagingDir, destinationDir);
    writeFileSync(versionPath, `${version}\n`, 'utf8');
  } catch (error) {
    rmSync(stagingDir, { recursive: true, force: true });
    if (hasMatchingMonacoAssets(destinationDir, versionPath, version)) {
      return;
    }
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  ensureMonacoAssets();
}
