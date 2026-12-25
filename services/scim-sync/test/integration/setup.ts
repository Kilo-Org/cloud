import { reset } from 'cloudflare:test';
import { afterEach, beforeEach, vi } from 'vitest';

// Each test starts from an empty Durable Object: the loop's whole behaviour is
// about accumulated cursor and failure state.
beforeEach(async () => {
  await reset();
});

// The harness stubs `fetch`, and a leaked stub would serve another test's
// pages. Restore spies first so a spy wrapping the stubbed global unwinds to
// the stub before `unstubAllGlobals` restores the real runtime implementation.
// `restoreAllMocks` also puts `Date.now` back for the tests that drive the
// drain budget off an injected clock.
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
