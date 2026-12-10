import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { STS_ISSUERS } from '@kilocode/sts-contracts';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DispatchPushInput } from '@kilocode/notifications';
import * as dbClient from '@kilocode/db/client';

import { NotificationsService } from '../index';
import { okBundle, stsBinding } from './sts-bundle';
import {
  serviceClaims,
  signToken,
  testSigner,
  type TestSigner,
} from '@kilocode/sts-contracts/testing';

const TEST_INTERNAL_SECRET = 'test-internal-api-secret';
const DB_REQUESTED = 'database client requested';
const PRODUCTION_DATABASE = { HYPERDRIVE: { connectionString: 'postgres://test' } };
const PERMISSION = 'notifications:internal.call';
const ORIGIN = 'https://example.com';
const JWKS_URL = `${STS_ISSUERS.production}/.well-known/jwks.json`;

const CLOUD_AGENT_PUSH = {
  userId: 'user-a',
  cliSessionId: 'ses_1',
  executionId: 'exec_1',
  status: 'completed' as const,
  body: 'Done',
};
const AGENT_PUSH = {
  userId: 'user-a',
  cliSessionId: 'ses_1',
  notificationId: 'note_1',
  message: 'Please look',
};
const LOW_BALANCE = {
  kind: 'low_balance',
  recipientUserIds: ['user-a', 'user-b', 'user-a'],
  organizationId: 'org_1',
  organizationName: 'Org',
  minimumBalanceUsd: 5,
};

// The staging env has no database binding, so any use of one throws. The user
// DO is a recorder, so these tests observe only what the entrypoints do.
function setupService(workerEnv: 'staging' | 'production', vars: Record<string, unknown> = {}) {
  const dispatched: DispatchPushInput[] = [];
  const refreshed: unknown[] = [];
  const serviceEnv = {
    WORKER_ENV: workerEnv,
    // Production keeps its binding so the open path reaches the client factory, and reads the
    // internal secret from the STS bundle; staging reads the Secrets Store binding.
    ...(workerEnv === 'production'
      ? {
          ...PRODUCTION_DATABASE,
          STS: stsBinding(okBundle({ INTERNAL_API_SECRET: TEST_INTERNAL_SECRET })).binding,
        }
      : {}),
    INTERNAL_API_SECRET: { get: async () => TEST_INTERNAL_SECRET },
    ...vars,
    NOTIFICATION_CHANNEL_DO: {
      idFromName: (userId: string) => userId,
      get: () => ({
        dispatchPush: async (input: DispatchPushInput) => {
          dispatched.push(input);
          return { kind: 'no_tokens' };
        },
        refreshGlanceableSnapshot: async (scope: unknown) => {
          refreshed.push(scope);
        },
      }),
    },
  };
  const ctx = createExecutionContext();
  const service = new NotificationsService(ctx, serviceEnv as never);
  const postDispatch = (body: unknown) =>
    service.fetch(
      new Request('https://example.com/internal/v1/dispatch', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'X-Internal-Secret': TEST_INTERNAL_SECRET,
        },
        body: JSON.stringify(body),
      })
    );
  return { service, ctx, postDispatch, dispatched, refreshed };
}

describe('push entrypoints under the staging push gate', () => {
  let dbSpy: ReturnType<typeof vi.spyOn>;
  let signer: TestSigner;

  beforeAll(async () => {
    signer = await testSigner();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    dbSpy = vi.spyOn(dbClient, 'getWorkerDb').mockImplementation(() => {
      throw new Error(DB_REQUESTED);
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('answers the session send RPCs with no delivery and no database read', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { service, dispatched } = setupService('staging');

    const cloudAgent = await service.sendCloudAgentSessionNotification(CLOUD_AGENT_PUSH);
    const sessionReady = await service.sendSessionReadyNotification({
      userId: 'user-a',
      cliSessionId: 'ses_1',
    });
    const agent = await service.sendAgentSessionNotification(AGENT_PUSH);

    expect(cloudAgent).toEqual({ dispatched: false });
    expect(sessionReady).toEqual({ dispatched: false });
    expect(agent).toEqual({ dispatched: false, reason: 'no_tokens' });
    expect(log).toHaveBeenCalledWith({
      event: 'agent_push_outcome',
      cliSessionId: 'ses_1',
      notificationId: 'note_1',
      outcome: 'no_tokens',
    });
    expect(log).toHaveBeenCalledWith('notifications_push_disabled', {
      surface: 'push_entrypoint',
    });
    expect(dbSpy).not.toHaveBeenCalled();
    expect(dispatched).toEqual([]);
  });

  it('still rejects malformed send input while the gate is closed', async () => {
    const { service } = setupService('staging');

    await expect(
      service.sendCloudAgentSessionNotification({ ...CLOUD_AGENT_PUSH, userId: '' })
    ).rejects.toThrow();
    expect(dbSpy).not.toHaveBeenCalled();
  });

  it('refreshes no glanceable scope and reads no session row', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { service, refreshed } = setupService('staging');

    await service.refreshGlanceableSessions({
      userId: 'user-a',
      cliSessionIds: ['ses_1'],
      cardFollowSessionIds: ['ses_1'],
    });

    expect(refreshed).toEqual([]);
    expect(dbSpy).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith('notifications_push_disabled', {
      surface: 'glanceable_refresh',
    });
  });

  it('opens no STS bundle from the push RPCs, even with the binding present', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const getBundle = vi.fn(async () => {
      throw new Error('a gated RPC must not open the STS bundle');
    });
    const { service, dispatched, refreshed } = setupService('staging', {
      STS: { getBundle },
    });

    await service.sendCloudAgentSessionNotification(CLOUD_AGENT_PUSH);
    await service.sendSessionReadyNotification({ userId: 'user-a', cliSessionId: 'ses_1' });
    await service.sendAgentSessionNotification(AGENT_PUSH);
    await service.refreshGlanceableSessions({ userId: 'user-a', cliSessionIds: ['ses_1'] });

    expect(getBundle).not.toHaveBeenCalled();
    expect(dbSpy).not.toHaveBeenCalled();
    expect(dispatched).toEqual([]);
    expect(refreshed).toEqual([]);
  });

  it('answers internal dispatch per unique recipient through the user DO with no database', async () => {
    const { postDispatch, dispatched } = setupService('staging');

    const res = await postDispatch(LOW_BALANCE);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      perRecipient: [
        { userId: 'user-a', outcome: 'no_tokens' },
        { userId: 'user-b', outcome: 'no_tokens' },
      ],
    });
    expect(dispatched.map(input => input.userId)).toEqual(['user-a', 'user-b']);
    expect(dbSpy).not.toHaveBeenCalled();
  });

  it('keeps the database path for every entrypoint in production', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input);
        return url === JWKS_URL
          ? Response.json(signer.jwks)
          : new Response('unexpected', { status: 599 });
      })
    );
    const { service, ctx, postDispatch, dispatched, refreshed } = setupService('production', {
      STS_ENVIRONMENT: 'production',
      STS_RESOURCE_ORIGIN: ORIGIN,
    });

    await expect(service.sendCloudAgentSessionNotification(CLOUD_AGENT_PUSH)).rejects.toThrow(
      DB_REQUESTED
    );
    await expect(
      service.sendSessionReadyNotification({ userId: 'user-a', cliSessionId: 'ses_1' })
    ).rejects.toThrow(DB_REQUESTED);
    await expect(service.sendAgentSessionNotification(AGENT_PUSH)).rejects.toThrow(DB_REQUESTED);
    await expect(
      service.refreshGlanceableSessions({ userId: 'user-a', cliSessionIds: ['ses_1'] })
    ).rejects.toThrow(DB_REQUESTED);

    // No policy grants the shared secret, so the production profile admits only an STS token:
    // the legacy header fails closed before any dispatch work.
    expect((await postDispatch(LOW_BALANCE)).status).toBe(401);
    expect(dbSpy).toHaveBeenCalledTimes(4);

    // A scoped web token opens the dispatch path, which reads the database as before.
    const bearer = await signToken(
      signer,
      serviceClaims({
        issuer: STS_ISSUERS.production,
        workload: 'web',
        audience: 'notifications',
        scope: PERMISSION,
      })
    );
    const res = await service.fetch(
      new Request(`${ORIGIN}/internal/v1/dispatch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` },
        body: JSON.stringify(LOW_BALANCE),
      })
    );
    await waitOnExecutionContext(ctx);

    expect(res.status).toBe(500);
    expect(dbSpy).toHaveBeenCalledTimes(5);
    expect(dispatched).toEqual([]);
    expect(refreshed).toEqual([]);
  });
});
