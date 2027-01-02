/* eslint-disable import/no-nodejs-modules, jest/no-hooks, jest/require-top-level-describe -- Node's webcrypto backs SubtleCrypto in jsdom tests; global RTL cleanup must run afterEach because vitest globals are off. */
import { webcrypto } from 'node:crypto';
import { afterEach } from 'vitest';

// The jsdom Crypto can omit or stub SubtleCrypto, so always use Node's webcrypto in tests.
Object.defineProperty(globalThis, 'crypto', {
  configurable: true,
  value: webcrypto,
  writable: true,
});

// With globals disabled, @testing-library/react cannot register its own cleanup. Renders would accumulate across tests.
afterEach(async () => {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- environment probe: detects whether this test file runs in a DOM environment
  if (typeof document !== 'undefined') {
    const { cleanup } = await import('@testing-library/react');
    cleanup();
  }
});
