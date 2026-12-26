// Pins the generated catalog assets and the dev watcher that refreshes them
// while Metro is running.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { syncI18nCatalogAssets, watchI18nCatalogAssets } from '../tools/sync-i18n-assets.mjs';

const tempDirs: string[] = [];
const closers: Array<() => void> = [];

function makeAppDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sync-i18n-assets-'));
  tempDirs.push(dir);
  mkdirSync(join(dir, 'src', 'i18n', 'locales'), { recursive: true });
  return dir;
}

function writeLocale(appDir: string, tag: string, catalog: unknown): void {
  writeFileSync(
    join(appDir, 'src', 'i18n', 'locales', `${tag}.json`),
    JSON.stringify(catalog, null, 2)
  );
}

function futureDate(): Date {
  return new Date(Date.now() + 5_000);
}

afterEach(() => {
  for (const close of closers.splice(0)) {
    close();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('syncI18nCatalogAssets', () => {
  it('writes minified non-English catalogs and prunes stale generated assets', () => {
    const appDir = makeAppDir();
    writeLocale(appDir, 'en', { greeting: 'Hello' });
    writeLocale(appDir, 'hi', { greeting: 'नमस्ते' });
    const outputDir = join(appDir, 'assets', 'generated', 'i18n');
    mkdirSync(outputDir, { recursive: true });
    writeFileSync(join(outputDir, 'en.txt'), '{}');
    writeFileSync(join(outputDir, 'stale.txt'), '{}');

    syncI18nCatalogAssets({ appDir });

    expect(readFileSync(join(outputDir, 'hi.txt'), 'utf8')).toBe(
      JSON.stringify({ greeting: 'नमस्ते' })
    );
    expect(existsSync(join(outputDir, 'en.txt'))).toBe(false);
    expect(existsSync(join(outputDir, 'stale.txt'))).toBe(false);
  });

  it('regenerates a catalog after its source changes', () => {
    const appDir = makeAppDir();
    writeLocale(appDir, 'hi', { greeting: 'old' });
    syncI18nCatalogAssets({ appDir });
    const outputPath = join(appDir, 'assets', 'generated', 'i18n', 'hi.txt');

    writeLocale(appDir, 'hi', { greeting: 'new' });
    const sourcePath = join(appDir, 'src', 'i18n', 'locales', 'hi.json');
    utimesSync(sourcePath, futureDate(), futureDate());
    syncI18nCatalogAssets({ appDir });

    expect(readFileSync(outputPath, 'utf8')).toBe(JSON.stringify({ greeting: 'new' }));
  });
});

describe('watchI18nCatalogAssets', () => {
  it('regenerates a catalog when its locale JSON changes', async () => {
    const appDir = makeAppDir();
    writeLocale(appDir, 'hi', { greeting: 'old' });
    syncI18nCatalogAssets({ appDir });
    const outputPath = join(appDir, 'assets', 'generated', 'i18n', 'hi.txt');

    closers.push(watchI18nCatalogAssets({ appDir }));
    writeLocale(appDir, 'hi', { greeting: 'नमस्ते' });
    const sourcePath = join(appDir, 'src', 'i18n', 'locales', 'hi.json');
    utimesSync(sourcePath, futureDate(), futureDate());

    await vi.waitFor(
      () => {
        expect(readFileSync(outputPath, 'utf8')).toBe(JSON.stringify({ greeting: 'नमस्ते' }));
      },
      { timeout: 5_000 }
    );
  });
});
