/* eslint-disable import/no-nodejs-modules -- Reads the installed Playwright package. */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

function readJsonObject(filePath: string | URL): object {
  const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
  if (typeof parsed !== 'object' || parsed === null) {
    throw new TypeError(`Expected package manifest object at ${String(filePath)}`);
  }
  return parsed;
}

function readStringProperty(target: object, key: string): string | undefined {
  const value: unknown = Reflect.get(target, key);
  return typeof value === 'string' ? value : undefined;
}

function readPinnedPlaywrightVersion(): string | undefined {
  const manifest = readJsonObject(new URL('../package.json', import.meta.url));
  const devDeps: unknown = Reflect.get(manifest, 'devDependencies');
  if (typeof devDeps !== 'object' || devDeps === null) {
    return undefined;
  }
  return readStringProperty(devDeps, '@playwright/test');
}

function resolveInstalledPlaywright() {
  const fromExtension = createRequire(import.meta.url);
  const testManifestPath = fromExtension.resolve('@playwright/test/package.json');
  const fromPlaywrightTest = createRequire(testManifestPath);
  const playwrightManifestPath = fromPlaywrightTest.resolve('playwright/package.json');
  return {
    playwrightManifestPath,
    playwrightRoot: dirname(playwrightManifestPath),
    testManifestPath,
  };
}

/*
 * Chrome e2e shards pass PWTEST_SHARD_WEIGHTS, a Playwright internal env var.
 * A Playwright bump that drops it would silently fall back to even shard
 * weights or stop validating the count, so the installed package is checked
 * here where the extension closure guarantees Playwright is present.
 */
describe('playwright shard weights', () => {
  it('matches the pinned @playwright/test version', () => {
    const { playwrightManifestPath, testManifestPath } = resolveInstalledPlaywright();
    const pinned = readPinnedPlaywrightVersion();

    expect(pinned).toBeDefined();
    expect(readStringProperty(readJsonObject(testManifestPath), 'version')).toBe(pinned);
    expect(readStringProperty(readJsonObject(playwrightManifestPath), 'version')).toBe(pinned);
  });

  it('reads PWTEST_SHARD_WEIGHTS and fails closed on a weight-count mismatch', () => {
    const { playwrightRoot } = resolveInstalledPlaywright();
    const testActions = readFileSync(join(playwrightRoot, 'lib/cli/testActions.js'), 'utf8');
    const runner = readFileSync(join(playwrightRoot, 'lib/runner/index.js'), 'utf8');

    expect(testActions).toContain('process.env.PWTEST_SHARD_WEIGHTS');
    expect(testActions).toContain('shardWeights.split(":")');
    expect(runner).toContain('PWTEST_SHARD_WEIGHTS number of weights must match the shard total');
  });
});
