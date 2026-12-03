import { CONTROL_PLANE_DEADLINE_MS, RequestDeadlineError } from '@kilocode/event-service';
import { type MobileRouter } from '@kilocode/trpc/mobile';
import { createTRPCClient } from '@trpc/client';
import { afterEach, expect, it, vi } from 'vitest';

import { bumpAuthEpoch, currentAuthEpoch } from './auth-epoch';
import {
  AGENT_HISTORY_SCOPE,
  DELIVERY_SCOPE,
  ORGANIZATIONS_SCOPE,
  PROFILE_SCOPE,
  SESSION_HISTORY_HYDRATE_SCOPE,
} from './uts-config';
import { createMobileUtsTrpcLink } from './uts-trpc';

const deps = vi.hoisted(() => ({ fetch: vi.fn(), mobileAccessToken: vi.fn() }));
vi.mock('expo/fetch', () => ({ fetch: deps.fetch }));
vi.mock('./uts-session', () => ({ mobileAccessToken: deps.mobileAccessToken }));
vi.mock('@/lib/config', () => ({ WEB_BASE_URL: 'http://localhost:3000' }));
vi.mock('@/lib/client-metadata', () => ({ buildClientMetadataHeaders: () => ({}) }));

it('never batches different scopes or dispatches unsupported tRPC procedures', async () => {
  const client = createTRPCClient<MobileRouter>({ links: [createMobileUtsTrpcLink()] });
  deps.fetch.mockImplementation(async () => {
    await Promise.resolve();
    return Response.json([{ result: { data: {} } }]);
  });
  deps.mobileAccessToken.mockImplementation(async (scope: string) => {
    await Promise.resolve();
    if (scope === PROFILE_SCOPE) {
      return 'profile-credential';
    }
    if (scope === ORGANIZATIONS_SCOPE) {
      return 'organizations-credential';
    }
    throw new Error('unexpected scope');
  });
  const epoch = currentAuthEpoch();
  const context = { mobileAuthEpoch: epoch };
  const settled = await Promise.allSettled([
    client.user.getMe.query(undefined, { context }),
    client.organizations.list.query(undefined, { context }),
    client.user.getAuthProviders.query(undefined, { context }),
  ]);
  expect(settled.map(result => result.status)).toEqual(['fulfilled', 'fulfilled', 'rejected']);
  expect(deps.mobileAccessToken).toHaveBeenCalledWith(
    PROFILE_SCOPE,
    'http://localhost:3000',
    epoch
  );
  expect(deps.mobileAccessToken).toHaveBeenCalledWith(
    ORGANIZATIONS_SCOPE,
    'http://localhost:3000',
    epoch
  );
  expect(deps.fetch).toHaveBeenCalledTimes(2);
  expect(deps.fetch).toHaveBeenCalledWith(
    'http://localhost:3000/api/trpc/user.getMe?batch=1',
    expect.objectContaining({
      method: 'POST',
      credentials: 'omit',
      redirect: 'error',
      headers: expect.objectContaining({
        Authorization: ['Bearer', 'profile-credential'].join(' '),
      }),
    })
  );
  expect(deps.fetch).toHaveBeenCalledWith(
    'http://localhost:3000/api/trpc/organizations.list?batch=1',
    expect.objectContaining({
      method: 'POST',
      credentials: 'omit',
      redirect: 'error',
      headers: expect.objectContaining({
        Authorization: ['Bearer', 'organizations-credential'].join(' '),
      }),
    })
  );

  deps.fetch.mockClear();
  deps.mobileAccessToken.mockResolvedValue('old-scope');
  bumpAuthEpoch();
  await expect(client.user.getMe.query(undefined, { context })).rejects.toThrow();
  expect(deps.fetch).not.toHaveBeenCalled();
});

it('uses the personal Agent history grant without dispatching selected-org reads or writes', async () => {
  deps.fetch.mockClear();
  deps.mobileAccessToken.mockImplementation(scope => scope);
  deps.fetch.mockResolvedValue(
    Response.json([{ result: { data: { sessions: [] } } }, { result: { data: null } }])
  );
  const client = createTRPCClient<MobileRouter>({ links: [createMobileUtsTrpcLink()] });
  const context = { mobileAuthEpoch: currentAuthEpoch() };
  const settled = await Promise.allSettled([
    client.cliSessionsV2.list.query({ limit: 5 }, { context }),
    client.cliSessionsV2.get.query({ session_id: 'ses_history' }, { context }),
    client.cliSessionsV2.list.query({ organizationId: 'selected-org' }, { context }),
    client.cliSessionsV2.delete.mutate({ session_id: 'ses_history' }, { context }),
  ]);
  expect(settled.map(result => result.status)).toEqual([
    'fulfilled',
    'fulfilled',
    'rejected',
    'rejected',
  ]);
  expect(deps.fetch).toHaveBeenCalledExactlyOnceWith(
    'http://localhost:3000/api/trpc/cliSessionsV2.list,cliSessionsV2.get?batch=1',
    expect.objectContaining({
      headers: expect.objectContaining({
        Authorization: 'Bearer kilo-api:cloud-agent.sessions.read',
      }),
      body: '{"0":{"limit":5,"organizationId":null},"1":{"session_id":"ses_history"}}',
    })
  );
});

it('requests only the hydrate scope for the personal transcript hydrator', async () => {
  deps.fetch.mockClear();
  deps.mobileAccessToken.mockClear().mockImplementation(scope => `token:${scope}`);
  deps.fetch.mockResolvedValue(Response.json([{ result: { data: { messages: [] } } }]));
  const client = createTRPCClient<MobileRouter>({ links: [createMobileUtsTrpcLink()] });
  const context = { mobileAuthEpoch: currentAuthEpoch() };

  await expect(
    client.cloudAgentNext.getSessionMessagesPage.query(
      { sessionId: 'workspace_00000000-0000-4000-8000-000000000000' },
      { context }
    )
  ).resolves.toEqual({ messages: [] });
  expect(deps.mobileAccessToken).toHaveBeenCalledExactlyOnceWith(
    SESSION_HISTORY_HYDRATE_SCOPE,
    'http://localhost:3000',
    context.mobileAuthEpoch
  );
  expect(deps.mobileAccessToken).not.toHaveBeenCalledWith(
    AGENT_HISTORY_SCOPE,
    expect.anything(),
    expect.anything()
  );
  expect(deps.fetch).toHaveBeenCalledExactlyOnceWith(
    'http://localhost:3000/api/trpc/cloudAgentNext.getSessionMessagesPage?batch=1',
    expect.objectContaining({
      headers: expect.objectContaining({
        Authorization: `Bearer token:${SESSION_HISTORY_HYDRATE_SCOPE}`,
      }),
    })
  );

  deps.fetch.mockClear();
  await expect(
    client.organizations.cloudAgentNext.getSessionMessagesPage.query(
      {
        sessionId: 'workspace_00000000-0000-4000-8000-000000000000',
        organizationId: '00000000-0000-4000-8000-000000000001',
      },
      { context }
    )
  ).rejects.toMatchObject({ cause: { code: 'route_not_available' } });
  expect(deps.fetch).not.toHaveBeenCalled();
});

it('keeps the passive history scope for reads and paged CLI history', async () => {
  deps.fetch.mockClear();
  deps.mobileAccessToken.mockClear().mockImplementation(scope => `token:${scope}`);
  deps.fetch.mockResolvedValue(
    Response.json([{ result: { data: { sessions: [] } } }, { result: { data: [] } }])
  );
  const client = createTRPCClient<MobileRouter>({ links: [createMobileUtsTrpcLink()] });
  const context = { mobileAuthEpoch: currentAuthEpoch() };

  const settled = await Promise.allSettled([
    client.cliSessionsV2.list.query({ limit: 5 }, { context }),
    client.cliSessionsV2.getSessionMessagesPage.query(
      { session_id: 'ses_history', limit: 5 },
      { context }
    ),
  ]);
  expect(settled.map(result => result.status)).toEqual(['fulfilled', 'fulfilled']);
  expect(deps.mobileAccessToken).toHaveBeenCalledExactlyOnceWith(
    AGENT_HISTORY_SCOPE,
    'http://localhost:3000',
    context.mobileAuthEpoch
  );
  expect(deps.fetch).toHaveBeenCalledExactlyOnceWith(
    'http://localhost:3000/api/trpc/cliSessionsV2.list,cliSessionsV2.getSessionMessagesPage?batch=1',
    expect.objectContaining({
      headers: expect.objectContaining({
        Authorization: `Bearer token:${AGENT_HISTORY_SCOPE}`,
      }),
    })
  );
});

it('splits a mixed batch instead of sharing the hydrate credential', async () => {
  deps.fetch.mockClear();
  deps.mobileAccessToken.mockClear().mockImplementation(scope => `token:${scope}`);
  deps.fetch.mockImplementation(async () => {
    await Promise.resolve();
    return Response.json([{ result: { data: {} } }]);
  });
  const client = createTRPCClient<MobileRouter>({ links: [createMobileUtsTrpcLink()] });
  const context = { mobileAuthEpoch: currentAuthEpoch() };

  const settled = await Promise.allSettled([
    client.cloudAgentNext.getSessionMessagesPage.query(
      { sessionId: 'workspace_00000000-0000-4000-8000-000000000000' },
      { context }
    ),
    client.cliSessionsV2.list.query({ limit: 5 }, { context }),
  ]);
  expect(settled.map(result => result.status)).toEqual(['fulfilled', 'fulfilled']);
  expect(deps.fetch).toHaveBeenCalledTimes(2);
  expect(deps.fetch).toHaveBeenCalledWith(
    'http://localhost:3000/api/trpc/cloudAgentNext.getSessionMessagesPage?batch=1',
    expect.objectContaining({
      headers: expect.objectContaining({
        Authorization: `Bearer token:${SESSION_HISTORY_HYDRATE_SCOPE}`,
      }),
    })
  );
  expect(deps.fetch).toHaveBeenCalledWith(
    'http://localhost:3000/api/trpc/cliSessionsV2.list?batch=1',
    expect.objectContaining({
      headers: expect.objectContaining({
        Authorization: `Bearer token:${AGENT_HISTORY_SCOPE}`,
      }),
    })
  );
});

it('sends activity retirement only with the live delivery scope', async () => {
  const client = createTRPCClient<MobileRouter>({ links: [createMobileUtsTrpcLink()] });
  deps.fetch.mockClear().mockImplementation(async () => {
    await Promise.resolve();
    return Response.json([{ result: { data: { success: true } } }]);
  });
  deps.mobileAccessToken.mockClear().mockResolvedValue('delivery-scope');
  const epoch = currentAuthEpoch();
  await expect(
    client.user.unregisterActivityToken.mutate(
      { token: 'device-activity' },
      { context: { mobileAuthEpoch: epoch } }
    )
  ).resolves.toEqual({ success: true });
  expect(deps.mobileAccessToken).toHaveBeenCalledExactlyOnceWith(
    DELIVERY_SCOPE,
    'http://localhost:3000',
    epoch
  );
  expect(deps.fetch).toHaveBeenCalledExactlyOnceWith(
    'http://localhost:3000/api/trpc/user.unregisterActivityToken?batch=1',
    expect.objectContaining({
      headers: expect.objectContaining({ Authorization: 'Bearer delivery-scope' }),
      credentials: 'omit',
    })
  );
});

afterEach(() => {
  vi.useRealTimers();
});

/**
 * A request that only settles when its transport signal aborts. Resolves with
 * that transport signal once the request has been reached.
 */
function stallUntilAborted(): Promise<AbortSignal> {
  let resolveSignal: (signal: AbortSignal) => void = () => undefined;
  const reached = new Promise<AbortSignal>(resolve => {
    resolveSignal = resolve;
  });
  deps.fetch.mockImplementation((_input: unknown, init: { signal: AbortSignal }) => {
    resolveSignal(init.signal);
    return new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        const reason =
          init.signal.reason instanceof Error ? init.signal.reason : new Error('transport aborted');
        reject(reason);
      });
    });
  });
  return reached;
}

it('ends a stalled hosted read at the control-plane deadline', async () => {
  vi.useFakeTimers();
  const client = createTRPCClient<MobileRouter>({ links: [createMobileUtsTrpcLink()] });
  deps.mobileAccessToken.mockResolvedValue('profile-credential');
  const context = { mobileAuthEpoch: currentAuthEpoch() };

  const reached = stallUntilAborted();
  const outcome = expect(client.user.getMe.query(undefined, { context })).rejects.toMatchObject({
    cause: expect.any(RequestDeadlineError),
  });
  // The client schedules the request on a timer; fire it without spending the
  // deadline so the stalled transport is still the only thing in flight.
  await vi.advanceTimersByTimeAsync(1);
  const transportSignal = await reached;
  expect(transportSignal.aborted).toBe(false);

  await vi.advanceTimersByTimeAsync(CONTROL_PLANE_DEADLINE_MS + 1);

  await outcome;
  expect(transportSignal.aborted).toBe(true);
});

it('keeps the caller cancellation on a hosted read', async () => {
  const client = createTRPCClient<MobileRouter>({ links: [createMobileUtsTrpcLink()] });
  deps.mobileAccessToken.mockResolvedValue('profile-credential');
  const context = { mobileAuthEpoch: currentAuthEpoch() };
  const controller = new AbortController();

  const reached = stallUntilAborted();
  const outcome = expect(
    client.user.getMe.query(undefined, { context, signal: controller.signal })
  ).rejects.toThrow();
  const transportSignal = await reached;
  controller.abort(new Error('caller stopped waiting'));

  await outcome;
  expect(transportSignal.aborted).toBe(true);
});
