import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import {
  assertMonacoEditorVersion,
  copyMonacoAssets,
  MONACO_EDITOR_VERSION,
} from './copy-monaco-assets.mjs';

const require = createRequire(import.meta.url);

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'copy-monaco-assets-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function createFakeMonacoPackage(dir, version) {
  const packageDir = join(dir, 'monaco-editor');
  const vsDir = join(packageDir, 'min', 'vs');
  const files = [
    ['loader.js', '// loader'],
    ['editor/editor.main.js', '// editor'],
    ['editor/editor.main.css', '/* editor */'],
    ['editor/editor.main.nls.js', '// nls'],
    ['language/json/json.worker.js', '// worker'],
  ];
  for (const [relativePath, contents] of files) {
    const filePath = join(vsDir, relativePath);
    await mkdir(dirname(filePath), { recursive: true });
    await writeFile(filePath, contents);
  }
  const packageJsonPath = join(packageDir, 'package.json');
  await writeFile(packageJsonPath, JSON.stringify({ version }));
  return packageJsonPath;
}

test('assertMonacoEditorVersion rejects version drift', () => {
  assert.throws(() => assertMonacoEditorVersion('0.55.0'), /Expected monaco-editor 0\.55\.1/);
  assert.doesNotThrow(() => assertMonacoEditorVersion(MONACO_EDITOR_VERSION));
});

test('copyMonacoAssets copies monaco-editor/min/vs into the versioned public path', async () => {
  await withTempDir(async dir => {
    const packageJsonPath = await createFakeMonacoPackage(dir, MONACO_EDITOR_VERSION);
    const publicDir = join(dir, 'public');

    await copyMonacoAssets({ packageJsonPath, publicDir });

    const vsDir = join(publicDir, 'monaco', MONACO_EDITOR_VERSION, 'vs');
    for (const file of [
      'loader.js',
      'editor/editor.main.js',
      'editor/editor.main.css',
      'editor/editor.main.nls.js',
      'language/json/json.worker.js',
    ]) {
      const contents = await readFile(join(vsDir, file), 'utf8');
      assert.ok(contents.length > 0, `${file} should be copied`);
    }
  });
});

test('copyMonacoAssets rejects package version mismatches', async () => {
  await withTempDir(async dir => {
    const packageJsonPath = await createFakeMonacoPackage(dir, '0.0.0');
    await assert.rejects(
      copyMonacoAssets({ packageJsonPath, publicDir: join(dir, 'public') }),
      /Expected monaco-editor 0\.55\.1/
    );
  });
});

test('installed monaco-editor matches the pinned version and bundle layout', async () => {
  const packageJsonPath = require.resolve('monaco-editor/package.json');
  const installed = JSON.parse(await readFile(packageJsonPath, 'utf8'));
  assert.equal(installed.version, MONACO_EDITOR_VERSION);

  await withTempDir(async publicDir => {
    await copyMonacoAssets({ packageJsonPath, publicDir });
    const vsDir = join(publicDir, 'monaco', MONACO_EDITOR_VERSION, 'vs');
    for (const file of ['loader.js', 'editor/editor.main.js', 'editor/editor.main.css']) {
      const contents = await readFile(join(vsDir, file), 'utf8');
      assert.ok(contents.length > 0, `${file} should be copied`);
    }
  });
});
