import { createExecutionContext, env } from 'cloudflare:test';
import { signKiloToken } from '@kilocode/worker-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { NotificationsService } from '../index';

const TEST_JWT_SECRET = 'test-secret-that-is-long-enough-for-hs256';
const USER_ID = 'user-channel-routing';

type ChannelCall = { namespace: 'legacy' | 'sqlite'; userId: string };

// A recording namespace: the route only needs `idFromName`, `get` and the one
// read it performs, so the call list shows which backend served the request.
function channelNamespace(namespace: ChannelCall['namespace'], calls: ChannelCall[]) {
  return {
    idFromName: (userId: string) => {
      calls.push({ namespace, userId });
      return userId;
    },
    get: () => ({
      listNonZeroBuckets: async () => [],
    }),
  };
}

async function tokenFor(userId: string): Promise<string> {
  const { token } = await signKiloToken({
    userId,
    pepper: null,
    secret: TEST_JWT_SECRET,
    expiresInSeconds: 3600,
    env: env.WORKER_ENV,
    extra: { tokenSource: 'kilo-chat' },
  });
  return token;
}

async function listBadges(backend: string | undefined, calls: ChannelCall[]): Promise<Response> {
  const service = new NotificationsService(createExecutionContext(), {
    WORKER_ENV: 'development',
    HYPERDRIVE: { connectionString: 'postgres://test' },
    NEXTAUTH_SECRET: env.NEXTAUTH_SECRET,
    NOTIFICATION_CHANNEL_BACKEND: backend,
    NOTIFICATION_CHANNEL_DO: channelNamespace('legacy', calls),
    NOTIFICATION_CHANNEL_SQL_DO: channelNamespace('sqlite', calls),
  } as never);
  return service.fetch(
    new Request('https://example.com/v1/badges', {
      headers: { authorization: `Bearer ${await tokenFor(USER_ID)}` },
    })
  );
}

describe('channel backend routing', () => {
  beforeEach(() => {
    // The auth middleware reads NEXTAUTH_SECRET through the Secrets Store.
    vi.spyOn(env.NEXTAUTH_SECRET, 'get').mockResolvedValue(TEST_JWT_SECRET);
  });

  it('routes to the KV channel while the rollout var is unset', async () => {
    const calls: ChannelCall[] = [];
    const response = await listBadges(undefined, calls);

    expect(response.status).toBe(200);
    expect(calls).toEqual([{ namespace: 'legacy', userId: USER_ID }]);
  });

  it('routes to the KV channel when the rollout var names legacy', async () => {
    const calls: ChannelCall[] = [];
    expect((await listBadges('legacy', calls)).status).toBe(200);
    expect(calls).toEqual([{ namespace: 'legacy', userId: USER_ID }]);
  });

  it('routes to the SQLite channel after the rollout var flips', async () => {
    const calls: ChannelCall[] = [];
    const response = await listBadges('sqlite', calls);

    expect(response.status).toBe(200);
    expect(calls).toEqual([{ namespace: 'sqlite', userId: USER_ID }]);
  });

  it('stays on the KV channel when the SQLite binding is absent', async () => {
    const calls: ChannelCall[] = [];
    const service = new NotificationsService(createExecutionContext(), {
      WORKER_ENV: 'development',
      HYPERDRIVE: { connectionString: 'postgres://test' },
      NEXTAUTH_SECRET: env.NEXTAUTH_SECRET,
      NOTIFICATION_CHANNEL_BACKEND: 'sqlite',
      NOTIFICATION_CHANNEL_DO: channelNamespace('legacy', calls),
    } as never);

    const response = await service.fetch(
      new Request('https://example.com/v1/badges', {
        headers: { authorization: `Bearer ${await tokenFor(USER_ID)}` },
      })
    );
    expect(response.status).toBe(200);
    expect(calls).toEqual([{ namespace: 'legacy', userId: USER_ID }]);
  });
});
