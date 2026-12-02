import { describe, expect, it, vi } from 'vitest';
import { useEventServiceTokenGetter } from './use-event-service-token';

const mocks = vi.hoisted(() => ({
  mobileAccessToken: vi.fn(async (scope: string, origin: string, epoch: number) => {
    return `${scope}|${origin}|${epoch}`;
  }),
}));

vi.mock('react', () => ({
  useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
}));
vi.mock('@/lib/auth/auth-epoch', () => ({ currentAuthEpoch: () => 7 }));
vi.mock('@/lib/auth/uts-config', () => ({ EVENT_SCOPE: 'event-service:events.subscribe' }));
vi.mock('@/lib/auth/uts-session', () => ({ mobileAccessToken: mocks.mobileAccessToken }));
vi.mock('@/lib/config', () => ({ EVENT_SERVICE_URL: 'wss://events.example.test' }));

describe('event-service authentication', () => {
  it('answers with a scoped managed token for the event-service origin', async () => {
    const getToken = useEventServiceTokenGetter();
    await expect(getToken()).resolves.toBe(
      'event-service:events.subscribe|https://events.example.test|7'
    );
    expect(mocks.mobileAccessToken).toHaveBeenCalledWith(
      'event-service:events.subscribe',
      'https://events.example.test',
      7
    );
  });

  it('propagates a refused grant instead of substituting a credential', async () => {
    mocks.mobileAccessToken.mockRejectedValueOnce(new Error('grant refused'));
    await expect(useEventServiceTokenGetter()()).rejects.toThrow('grant refused');
  });
});
