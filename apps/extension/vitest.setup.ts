/* eslint-disable jest/no-hooks, jest/require-top-level-describe -- Global RTL cleanup must run afterEach; vitest globals are off so RTL cannot self-register. */
import { webcrypto } from 'node:crypto';
import { afterEach } from 'vitest';

// jsdom's Crypto omits SubtleCrypto, so keep the Node implementation available to tests that hash.
if (globalThis.crypto?.subtle === undefined) {
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: webcrypto });
}

// With globals disabled, @testing-library/react cannot register its own cleanup. Renders would accumulate across tests.
afterEach(async () => {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- environment probe: detects whether this test file runs in a DOM environment
  if (typeof document !== 'undefined') {
    const { cleanup } = await import('@testing-library/react');
    cleanup();
  }
});
