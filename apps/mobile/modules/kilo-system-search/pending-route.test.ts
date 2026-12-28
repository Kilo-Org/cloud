/* eslint-disable import/no-nodejs-modules -- vitest-only guard, reads and compiles Swift sources under Node, never bundled into the app */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';

import { describe, expect, it } from 'vitest';

import { swiftToolchain, type SwiftToolchain } from '../../src/test/swift-toolchain';

const moduleSource = readFileSync(
  new URL('ios/KiloSystemSearchModule.swift', import.meta.url),
  'utf8'
);
const subscriberSource = readFileSync(
  new URL('ios/KiloSystemSearchOpenSubscriber.swift', import.meta.url),
  'utf8'
);

const toolchain = swiftToolchain();

function runSwiftChecks([command, ...compilerArgs]: SwiftToolchain): void {
  const directory = mkdtempSync(join(tmpdir(), 'system-search-pending-route-'));
  const binary = join(directory, 'pending-route-tests');
  try {
    execFileSync(command, [
      ...compilerArgs,
      '-parse-as-library',
      fileURLToPath(new URL('ios/KiloSystemSearchPendingRoute.swift', import.meta.url)),
      fileURLToPath(new URL('tests/KiloSystemSearchPendingRouteTests.swift', import.meta.url)),
      '-o',
      binary,
    ]);
    expect(execFileSync(binary, { encoding: 'utf8' })).toContain('all checks passed');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe('iOS system search pending route contract', () => {
  it('stores, consumes with expiry, and clears the pending route synchronously and on every clear exit', () => {
    expect(subscriberSource).toContain('KiloSystemSearchPendingRoute.store(identifier)');
    expect(moduleSource).toContain('KiloSystemSearchPendingRoute.consume()');
    const clearFnIndex = moduleSource.indexOf('AsyncFunction("clear")');
    const clearBlock = moduleSource.slice(clearFnIndex, clearFnIndex + 400);
    expect(clearBlock.indexOf('KiloSystemSearchPendingRoute.clear()')).toBeGreaterThan(-1);
    expect(clearBlock.indexOf('KiloSystemSearchPendingRoute.clear()')).toBeLessThan(
      clearBlock.indexOf('KiloSystemSearchStore.operationQueue.async')
    );
    expect(moduleSource).toContain('defer { KiloSystemSearchPendingRoute.clear() }');
  });

  if (toolchain === undefined) {
    it.skip('executes the native pending route expiry and clear checks');
  } else {
    it('executes the native pending route expiry and clear checks', () => {
      runSwiftChecks(toolchain);
    });
  }
});
