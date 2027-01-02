/* eslint-disable import/no-nodejs-modules -- vitest-only guard, reads and compiles Swift sources under Node, never bundled into the app */
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';

import { describe, expect, it } from 'vitest';

import { runSwiftChecks, swiftToolchain } from '../../src/test/swift-toolchain';

const moduleSource = readFileSync(
  new URL('ios/KiloSystemSearchModule.swift', import.meta.url),
  'utf8'
);
const subscriberSource = readFileSync(
  new URL('ios/KiloSystemSearchOpenSubscriber.swift', import.meta.url),
  'utf8'
);

const toolchain = swiftToolchain();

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
      runSwiftChecks(toolchain, {
        prefix: 'system-search-pending-route-',
        binaryName: 'pending-route-tests',
        sources: [
          new URL('ios/KiloSystemSearchPendingRoute.swift', import.meta.url),
          new URL('tests/KiloSystemSearchPendingRouteTests.swift', import.meta.url),
        ],
      });
    });
  }
});
