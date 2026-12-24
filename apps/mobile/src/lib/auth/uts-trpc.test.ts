import { type MobileRouter } from '@kilocode/trpc/mobile';
import { createTRPCClient } from '@trpc/client';
import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import { beforeEach, expect, it, vi } from 'vitest';

import { bumpAuthEpoch, currentAuthEpoch } from './auth-epoch';
import { setSignOutActive } from './sign-out-state';
import { ORGANIZATIONS_SCOPE, PROFILE_SCOPE } from './uts-config';
import { createMobileUtsTrpcLink } from './uts-trpc';

const deps = vi.hoisted(() => ({
  fetch: vi.fn(),
  mobileAccessToken: vi.fn(),
  getStoredValue: vi.fn(),
}));
vi.mock('./uts-session', () => ({ mobileAccessToken: deps.mobileAccessToken }));
vi.mock('./secure-store', () => ({ getItemAsync: deps.getStoredValue }));
vi.mock('@/lib/config', () => ({ WEB_BASE_URL: 'http://localhost:3000' }));
vi.mock('@/lib/client-metadata', () => ({ buildClientMetadataHeaders: () => ({}) }));

beforeEach(() => {
  vi.clearAllMocks();
  setSignOutActive(false);
});

it('never batches different scopes or dispatches unsupported tRPC procedures', async () => {
  const client = createTRPCClient<MobileRouter>({
    links: [createMobileUtsTrpcLink(deps.fetch, new Set())],
  });
  deps.getStoredValue.mockResolvedValue(null);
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

it('mints a personal token for an organization procedure', async () => {
  const client = createTRPCClient<MobileRouter>({
    links: [createMobileUtsTrpcLink(deps.fetch, new Set())],
  });
  deps.fetch.mockResolvedValue(Response.json([{ result: { data: {} } }]));
  deps.mobileAccessToken.mockResolvedValue('personal-credential');
  const epoch = currentAuthEpoch();

  await client.organizations.cloudAgentNext.getSession.query(
    { organizationId: 'organization-1', cloudAgentSessionId: 'session-1' },
    { context: { mobileAuthEpoch: epoch } }
  );

  expect(deps.getStoredValue).not.toHaveBeenCalled();
  expect(deps.mobileAccessToken).toHaveBeenCalledWith(
    'kilo-api:cloud-agent.sessions.read',
    'http://localhost:3000',
    epoch
  );
});

it('mints a personal token for a policy procedure in an organization router', async () => {
  const client = createTRPCClient<MobileRouter>({
    links: [createMobileUtsTrpcLink(deps.fetch, new Set())],
  });
  deps.fetch.mockResolvedValue(Response.json([{ result: { data: {} } }]));
  deps.mobileAccessToken.mockResolvedValue('personal-credential');
  deps.getStoredValue.mockResolvedValue('organization-1');
  const epoch = currentAuthEpoch();

  await client.organizations.cloudAgentNext.getSandboxStatus.query(
    { organizationId: 'organization-1', cloudAgentSessionId: 'session-1' },
    { context: { mobileAuthEpoch: epoch } }
  );

  expect(deps.getStoredValue).not.toHaveBeenCalled();
  expect(deps.mobileAccessToken).toHaveBeenCalledWith(
    'kilo-api:cloud-agent.sessions.read',
    'http://localhost:3000',
    epoch
  );
});

it('authorizes only the activity teardown procedures with a scoped provider while admission is closed', async () => {
  const client = createTRPCClient<MobileRouter>({
    links: [createMobileUtsTrpcLink(deps.fetch, new Set())],
  });
  const deliveryScope = KILO_API_UTS_SCOPES.deliveryManage;
  deps.fetch.mockResolvedValue(Response.json({ result: { data: { success: true } } }));
  deps.mobileAccessToken.mockResolvedValue('fixture-value');
  const provider = vi.fn((scope: string) => Promise.resolve(`teardown:${scope}`));
  const epoch = currentAuthEpoch();
  const teardownContext = {
    context: { mobileAuthEpoch: epoch, skipBatch: true, mobileActivityTeardown: provider },
  };
  setSignOutActive(true);
  try {
    await client.user.unregisterActivityToken.mutate(
      { registrations: [{ id: 'reg:token:', updatedAt: '1' }] },
      teardownContext
    );

    expect(provider).toHaveBeenCalledWith(deliveryScope);
    expect(deps.mobileAccessToken).not.toHaveBeenCalled();
    expect(deps.fetch).toHaveBeenCalledWith(
      expect.stringContaining('user.unregisterActivityToken'),
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: ['Bearer', ['teardown', deliveryScope].join(':')].join(' '),
        }),
      })
    );

    provider.mockClear();
    deps.fetch.mockClear();
    deps.fetch.mockResolvedValue(Response.json({ result: { data: { activity: [] } } }));
    await client.user.lookupDeliveryRegistrations.query(
      { activityTokens: ['reg:token:'] },
      teardownContext
    );
    expect(provider).toHaveBeenCalledExactlyOnceWith(deliveryScope);
    expect(deps.mobileAccessToken).not.toHaveBeenCalled();
    expect(deps.fetch).toHaveBeenCalledWith(
      expect.stringContaining('user.lookupDeliveryRegistrations'),
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: ['Bearer', ['teardown', deliveryScope].join(':')].join(' '),
        }),
      })
    );

    deps.fetch.mockClear();
    await expect(
      client.user.getMe.query(undefined, {
        context: { mobileAuthEpoch: epoch, skipBatch: true, mobileActivityTeardown: provider },
      })
    ).rejects.toThrow();
    expect(deps.fetch).not.toHaveBeenCalled();
  } finally {
    setSignOutActive(false);
  }
});

it('mints a personal token when no organization is selected', async () => {
  const client = createTRPCClient<MobileRouter>({
    links: [createMobileUtsTrpcLink(deps.fetch, new Set())],
  });
  deps.fetch.mockResolvedValue(Response.json([{ result: { data: {} } }]));
  deps.mobileAccessToken.mockResolvedValue('personal-credential');
  deps.getStoredValue.mockResolvedValue(null);
  const epoch = currentAuthEpoch();

  await client.organizations.cloudAgentNext.answerPermission.mutate(
    {
      organizationId: 'organization-1',
      sessionId: 'session-1',
      permissionId: 'p',
      response: 'once',
    },
    { context: { mobileAuthEpoch: epoch } }
  );

  expect(deps.mobileAccessToken).toHaveBeenCalledWith(
    'kilo-api:cloud-agent.sessions.write',
    'http://localhost:3000',
    epoch
  );
});
