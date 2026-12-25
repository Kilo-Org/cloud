import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { QueryClient } from '@tanstack/react-query';

const mockListSignedInDevicesForRender =
  jest.fn<(options: { signal?: AbortSignal }) => Promise<{ status: 'empty' } | null>>();

jest.mock('@kilocode/web-shared/lib/uts-bff/credential-management', () => ({
  listSignedInDevicesForRender: mockListSignedInDevicesForRender,
}));

describe('prefetchSignedInDevices', () => {
  afterEach(() => {
    jest.clearAllMocks();
    jest.useRealTimers();
  });

  it('aborts the losing prefetch and never seeds it after the timeout', async () => {
    jest.useFakeTimers();
    const { prefetchSignedInDevices } = await import('./signed-in-devices-prefetch');
    const queryClient = new QueryClient();
    const pending = Promise.withResolvers<{ status: 'empty' }>();
    let receivedSignal: AbortSignal | undefined;
    mockListSignedInDevicesForRender.mockImplementation(({ signal }) => {
      receivedSignal = signal;
      return pending.promise;
    });

    const prefetch = prefetchSignedInDevices(queryClient, {
      userId: 'user-1',
      auth: { user: { id: 'user-1' } },
      sessionRef: 'session-reference',
      cookieHeader: null,
      timeoutMs: 1500,
    });
    await jest.advanceTimersByTimeAsync(1500);
    await prefetch;

    expect(receivedSignal).toBeInstanceOf(AbortSignal);
    expect(receivedSignal?.aborted).toBe(true);
    expect(
      queryClient.getQueryData(['uts-signed-in-devices', 'session-reference'])
    ).toBeUndefined();

    pending.resolve({ status: 'empty' });
    await pending.promise;
    expect(
      queryClient.getQueryData(['uts-signed-in-devices', 'session-reference'])
    ).toBeUndefined();
  });

  it('does not seed the query cache when the device list resolves to null', async () => {
    jest.useFakeTimers();
    const { prefetchSignedInDevices } = await import('./signed-in-devices-prefetch');
    const queryClient = new QueryClient();
    let receivedSignal: AbortSignal | undefined;
    mockListSignedInDevicesForRender.mockImplementation(({ signal }) => {
      receivedSignal = signal;
      return Promise.resolve(null);
    });

    await prefetchSignedInDevices(queryClient, {
      userId: 'user-1',
      auth: { user: { id: 'user-1' } },
      sessionRef: 'session-reference',
      cookieHeader: null,
      timeoutMs: 1500,
    });

    const queryKey = ['uts-signed-in-devices', 'session-reference'];
    expect(queryClient.getQueryData(queryKey)).toBeUndefined();
    expect(queryClient.getQueryCache().find({ queryKey })).toBeUndefined();

    await jest.advanceTimersByTimeAsync(1500);
    expect(receivedSignal?.aborted).toBe(false);
    expect(queryClient.getQueryData(queryKey)).toBeUndefined();
  });

  it('resolves and cleans up the timeout when the device list rejects', async () => {
    jest.useFakeTimers();
    const { prefetchSignedInDevices } = await import('./signed-in-devices-prefetch');
    const queryClient = new QueryClient();
    let receivedSignal: AbortSignal | undefined;
    mockListSignedInDevicesForRender.mockImplementation(({ signal }) => {
      receivedSignal = signal;
      return Promise.reject(new Error('device list unavailable'));
    });

    await expect(
      prefetchSignedInDevices(queryClient, {
        userId: 'user-1',
        auth: { user: { id: 'user-1' } },
        sessionRef: 'session-reference',
        cookieHeader: null,
        timeoutMs: 1500,
      })
    ).resolves.toBeUndefined();

    const queryKey = ['uts-signed-in-devices', 'session-reference'];
    expect(queryClient.getQueryData(queryKey)).toBeUndefined();
    expect(queryClient.getQueryCache().find({ queryKey })).toBeUndefined();

    await jest.advanceTimersByTimeAsync(1500);
    expect(receivedSignal?.aborted).toBe(false);
    expect(queryClient.getQueryData(queryKey)).toBeUndefined();
  });
});
