/* eslint-disable import/no-nodejs-modules, max-lines -- Reads installed package manifests and verifies the packaging configuration end to end. */
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { zip as wxtZip } from 'wxt';

import extensionConfig from '../wxt.config';

interface GlobOptions {
  cwd: string;
  dot: boolean;
  ignore: string[];
  onlyFiles: boolean;
}

interface Tinyglobby {
  globSync: (patterns: string[], options: GlobOptions) => string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isTinyglobby(value: unknown): value is Tinyglobby {
  return isRecord(value) && typeof value['globSync'] === 'function';
}

function readJsonObject(filePath: string | URL): Record<string, unknown> {
  const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
  if (!isRecord(parsed)) {
    throw new TypeError(`Expected package manifest object at ${String(filePath)}`);
  }
  return parsed;
}

function readStringProperty(target: Record<string, unknown>, key: string): string | undefined {
  const value = target[key];
  return typeof value === 'string' ? value : undefined;
}

function readRequiredDevDependency(manifest: Record<string, unknown>, name: string): string {
  const { devDependencies: devDeps } = manifest;
  const value = isRecord(devDeps) ? readStringProperty(devDeps, name) : undefined;
  if (value === undefined) {
    throw new TypeError(`Expected devDependency ${name} in apps/extension/package.json`);
  }
  return value;
}

function readVitePeerRange(wxtManifest: Record<string, unknown>): string {
  const { peerDependencies } = wxtManifest;
  const range = isRecord(peerDependencies)
    ? readStringProperty(peerDependencies, 'vite')
    : undefined;
  if (range === undefined) {
    throw new TypeError('Expected installed wxt to declare a vite peer dependency');
  }
  return range;
}

function readMajor(version: string): number {
  return Number(version.split('.')[0]);
}

function findInstalledPackageManifest(entryPath: string, name: string): Record<string, unknown> {
  let current = dirname(entryPath);
  for (;;) {
    const candidate = join(current, 'package.json');
    if (existsSync(candidate)) {
      const manifest = readJsonObject(candidate);
      if (readStringProperty(manifest, 'name') === name) {
        return manifest;
      }
    }
    const parent = dirname(current);
    if (parent === current) {
      throw new TypeError(`Could not locate installed manifest for ${name}`);
    }
    current = parent;
  }
}

function declaresViteMajor(peerRange: string, major: number): boolean {
  return peerRange
    .split('||')
    .map(alternative => alternative.trim())
    .some(alternative => new RegExp(`^(?:\\^|~|>=)?${major}\\.`).test(alternative));
}

// ZIP end-of-central-directory and central-directory entry signatures.
const END_OF_CENTRAL_DIRECTORY_SIGNATURE = 101_010_256;
const CENTRAL_DIRECTORY_ENTRY_SIGNATURE = 33_639_248;

function listArchiveEntries(zipPath: string): string[] {
  const archive = readFileSync(zipPath);
  let end = archive.length - 22;
  const minEnd = Math.max(0, end - 65_535);
  while (end >= minEnd && archive.readUInt32LE(end) !== END_OF_CENTRAL_DIRECTORY_SIGNATURE) {
    end -= 1;
  }
  if (end < minEnd) {
    throw new TypeError(`Archive has no central directory: ${zipPath}`);
  }
  const names: string[] = [];
  let offset = archive.readUInt32LE(end + 16);
  for (let count = archive.readUInt16LE(end + 10); count > 0; count -= 1) {
    if (archive.readUInt32LE(offset) !== CENTRAL_DIRECTORY_ENTRY_SIGNATURE) {
      throw new TypeError(`Archive has an invalid central directory entry: ${zipPath}`);
    }
    const nameLength = archive.readUInt16LE(offset + 28);
    names.push(archive.toString('utf8', offset + 46, offset + 46 + nameLength));
    offset +=
      46 + nameLength + archive.readUInt16LE(offset + 30) + archive.readUInt16LE(offset + 32);
  }
  return names;
}

function loadTinyglobby(): Tinyglobby {
  const wxtEntry = createRequire(import.meta.url).resolve('wxt');
  const loaded: unknown = createRequire(wxtEntry)('tinyglobby');
  if (!isTinyglobby(loaded)) {
    throw new TypeError('Expected installed wxt to depend on tinyglobby');
  }
  return loaded;
}

function remainingSourceFiles(excludes: string[]): string[] {
  const fixture = mkdtempSync(join(tmpdir(), 'wxt-source-globs-'));
  try {
    mkdirSync(join(fixture, 'nested'));
    writeFileSync(join(fixture, 'root.ts'), '');
    writeFileSync(join(fixture, 'nested', 'child.ts'), '');
    writeFileSync(join(fixture, '.hidden'), '');
    return loadTinyglobby()
      .globSync(['**/*'], { cwd: fixture, dot: true, ignore: excludes, onlyFiles: true })
      .toSorted();
  } finally {
    rmSync(fixture, { force: true, recursive: true });
  }
}

async function withEnvironment<Result>(
  environment: Record<string, string>,
  run: () => Promise<Result>
): Promise<Result> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(environment)) {
    previous.set(key, process.env[key]);
    process.env[key] = value;
  }
  try {
    return await run();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

const extensionDir = resolve(dirname(new URL(import.meta.url).pathname), '..');
const repoRoot = resolve(extensionDir, '../..');
const extensionPackage = readJsonObject(new URL('../package.json', import.meta.url));
const extensionName = readStringProperty(extensionPackage, 'name');
const extensionVersion = readStringProperty(extensionPackage, 'version');
if (extensionName === undefined || extensionVersion === undefined) {
  throw new TypeError('Expected name and version in apps/extension/package.json');
}

const GENERATED_FIXTURE_ENTRIES = new Set([
  'node_modules',
  '.output',
  '.output-e2e',
  '.wxt',
  'test-results',
  'playwright-report',
]);

function copyExtensionFixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'wxt-extension-fixture-'));
  cpSync(extensionDir, root, {
    filter: source => {
      const path = relative(extensionDir, source);
      return path === '' || !GENERATED_FIXTURE_ENTRIES.has(path.split(sep)[0] ?? '');
    },
    recursive: true,
  });
  symlinkSync(join(extensionDir, 'node_modules'), join(root, 'node_modules'), 'dir');
  return root;
}
/*
 * WXT must resolve to the pinned release and declare compatibility with the
 * pinned Vite major, otherwise the extension toolchain relies on an unpinned,
 * unsupported peer pairing.
 */
describe('wxt and vite compatibility', () => {
  it('installs the pinned wxt that declares the pinned vite major as a peer', () => {
    const manifest = readJsonObject(new URL('../package.json', import.meta.url));
    const pinnedWxt = readRequiredDevDependency(manifest, 'wxt');
    const pinnedVite = readRequiredDevDependency(manifest, 'vite');

    const wxtEntry = createRequire(import.meta.url).resolve('wxt');
    const wxtManifest = findInstalledPackageManifest(wxtEntry, 'wxt');
    expect(readStringProperty(wxtManifest, 'version')).toBe(pinnedWxt);
    expect(declaresViteMajor(readVitePeerRange(wxtManifest), readMajor(pinnedVite))).toBe(true);
  });
});

const archiveConfig = extensionConfig.zip;
const archiveExcludes = archiveConfig?.excludeSources ?? [];
const archiveIncludes = archiveConfig?.includeSources ?? [];

describe('wxt 0.21 archive configuration', () => {
  it('uses includeSources as the source archive allowlist', () => {
    expect(archiveIncludes).toContain('pnpm-lock.yaml');
    expect(archiveIncludes).toContain('apps/extension/entrypoints/**');
  });

  it('does not let excludeSources filter every included source file', () => {
    expect(remainingSourceFiles(archiveExcludes)).toStrictEqual([
      '.hidden',
      'nested/child.ts',
      'root.ts',
    ]);
  });

  it.each(['production', 'e2e'])(
    'packages the expected source and artifact archives without a mode suffix in %s mode',
    async mode => {
      const output = mkdtempSync(join(tmpdir(), 'wxt-zip-'));
      const fixtureRoot = copyExtensionFixture();
      try {
        await withEnvironment(
          { NODE_ENV: 'production', VITE_POSTHOG_API_KEY: 'test-key' },
          async () => {
            const files = await wxtZip({
              browser: 'firefox',
              manifestVersion: 3,
              mode,
              outDir: output,
              root: fixtureRoot,
              zip: { sourcesRoot: repoRoot },
            });
            const artifactName = `${extensionName}-${extensionVersion}-firefox.zip`;
            const sourcesName = `${extensionName}-${extensionVersion}-sources.zip`;
            expect(files.map(file => basename(file)).toSorted()).toStrictEqual([
              artifactName,
              sourcesName,
            ]);

            const artifactEntries = listArchiveEntries(join(output, artifactName));
            const sourceEntries = listArchiveEntries(join(output, sourcesName));
            expect({
              allowlistedAppShared: sourceEntries.some(entry =>
                entry.startsWith('packages/app-shared/src/')
              ),
              allowlistedEntrypoints: sourceEntries.some(entry =>
                entry.startsWith('apps/extension/entrypoints/')
              ),
              allowlistedLockfile: sourceEntries.includes('pnpm-lock.yaml'),
              allowlistedWxtConfig: sourceEntries.includes('apps/extension/wxt.config.ts'),
              artifactManifest: artifactEntries.includes('manifest.json'),
              excludesGithub: !sourceEntries.some(entry => entry.startsWith('.github/')),
              excludesMobile: !sourceEntries.some(entry => entry.startsWith('apps/mobile/src/')),
              excludesNodeModules: !sourceEntries.some(entry => entry.includes('node_modules/')),
              excludesStsSources: !sourceEntries.some(entry =>
                entry.startsWith('services/sts/src/')
              ),
              excludesTests: !sourceEntries.some(entry => entry.endsWith('.test.ts')),
              excludesWeb: !sourceEntries.some(entry => entry.startsWith('apps/web/src/')),
              hasBoundedCount: sourceEntries.length < 5000,
              hasNonEmptyCount: sourceEntries.length > 100,
            }).toStrictEqual({
              allowlistedAppShared: true,
              allowlistedEntrypoints: true,
              allowlistedLockfile: true,
              allowlistedWxtConfig: true,
              artifactManifest: true,
              excludesGithub: true,
              excludesMobile: true,
              excludesNodeModules: true,
              excludesStsSources: true,
              excludesTests: true,
              excludesWeb: true,
              hasBoundedCount: true,
              hasNonEmptyCount: true,
            });
          }
        );
      } finally {
        rmSync(fixtureRoot, { force: true, recursive: true });
        rmSync(output, { force: true, recursive: true });
      }
    },
    60_000
  );
});
