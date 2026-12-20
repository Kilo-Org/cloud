import { describe, expect, it, vi } from 'vitest';
import type * as DbClient from '../../src/db/client';

const withIdentityStore = vi.hoisted(() => vi.fn());

vi.mock('../../src/db/client', async importOriginal => {
  const actual = await importOriginal<typeof DbClient>();
  return { ...actual, withIdentityStore };
});

import { noticesAccess } from '../../src/notices/store';

describe('noticesAccess', () => {
  it('forwards an operation deadline override to the identity-store connection', async () => {
    withIdentityStore.mockReset();
    withIdentityStore.mockImplementation(
      async (_connectionString: string, _context: unknown, work: (store: unknown) => unknown) =>
        work({})
    );
    const context = { waitUntil: () => undefined };
    const result = await noticesAccess('test-connection', context)(async () => 'ok', {
      operationDeadlineMillis: 60_000,
    });
    expect(result).toBe('ok');
    expect(withIdentityStore).toHaveBeenCalledWith(
      'test-connection',
      context,
      expect.any(Function),
      { operationDeadlineMillis: 60_000 }
    );
  });

  it('keeps the original three-argument call when no options are passed', async () => {
    withIdentityStore.mockReset();
    withIdentityStore.mockImplementation(
      async (_connectionString: string, _context: unknown, work: (store: unknown) => unknown) =>
        work({})
    );
    const context = { waitUntil: () => undefined };
    const result = await noticesAccess('test-connection', context)(async () => 'ok');
    expect(result).toBe('ok');
    expect(withIdentityStore).toHaveBeenCalledWith(
      'test-connection',
      context,
      expect.any(Function)
    );
    expect(withIdentityStore.mock.calls[0]).toHaveLength(3);
  });
});
