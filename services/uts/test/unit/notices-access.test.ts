import { describe, expect, it, vi } from 'vitest';
import type * as DbClient from '../../src/db/client';

const withIdentityStore = vi.hoisted(() => vi.fn());

vi.mock('../../src/db/client', async importOriginal => {
  const actual = await importOriginal<typeof DbClient>();
  return { ...actual, withIdentityStore };
});

import { type NoticesAccessOptions, noticesAccess } from '../../src/notices/store';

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

  it('forwards connect and operation deadline overrides together', async () => {
    withIdentityStore.mockReset();
    withIdentityStore.mockImplementation(
      async (_connectionString: string, _context: unknown, work: (store: unknown) => unknown) =>
        work({})
    );
    const context = { waitUntil: () => undefined };
    const options: NoticesAccessOptions = {
      connectionTimeoutMillis: 250,
      connectDeadlineMillis: 500,
      operationDeadlineMillis: 60_000,
    };
    const result = await noticesAccess('test-connection', context)(async () => 'ok', options);
    expect(result).toBe('ok');
    expect(withIdentityStore).toHaveBeenCalledWith(
      'test-connection',
      context,
      expect.any(Function),
      options
    );
  });

  it('runs the work with the notice store of the identity-store connection', async () => {
    withIdentityStore.mockReset();
    const identityStore = {};
    withIdentityStore.mockImplementation(
      async (_connectionString: string, _context: unknown, work: (store: unknown) => unknown) =>
        work(identityStore)
    );
    const context = { waitUntil: () => undefined };
    const received: unknown[] = [];
    const result = await noticesAccess(
      'test-connection',
      context
    )(async store => {
      received.push(store);
      await expect(store.claimDueNotices(101)).rejects.toMatchObject({
        failure: 'permanent',
        sqlState: '22023',
      });
      return 'ok';
    });
    expect(result).toBe('ok');
    expect(received).toHaveLength(1);
    expect(received[0]).not.toBe(identityStore);
    expect(received[0]).toMatchObject({
      claimNotice: expect.any(Function),
      claimCredentialNotice: expect.any(Function),
      claimDueNotices: expect.any(Function),
      finishNotice: expect.any(Function),
      maintainNoticeRows: expect.any(Function),
    });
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
