/* eslint-disable import/no-nodejs-modules -- Reads the installed package manifests. */
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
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
