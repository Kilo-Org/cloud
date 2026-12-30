import { type MobileRouter } from '@kilocode/trpc/mobile';
import { createTRPCClient } from '@trpc/client';
import { expect, it, vi } from 'vitest';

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

it('lets delivery cleanup procedures use the leaving grant during sign-out', async () => {
  const client = createTRPCClient<MobileRouter>({
    links: [createMobileUtsTrpcLink(deps.fetch, new Set())],
  });
  deps.fetch.mockImplementation(async () => {
    await Promise.resolve();
    return Response.json([{ result: { data: { success: true } } }]);
  });
  deps.mobileAccessToken.mockResolvedValue('leaving-credential');
  const epoch = currentAuthEpoch();
  setSignOutActive(true);
  try {
    await client.user.unregisterActivityToken.mutate(
      { registrations: [{ id: 'row-1', updatedAt: '1' }] },
      { context: { mobileAuthEpoch: epoch } }
    );
    expect(deps.mobileAccessToken).toHaveBeenCalledWith(
      'kilo-api:delivery.manage',
      expect.any(String),
      epoch,
      { allowSignOutTeardown: true }
    );
    expect(deps.fetch).toHaveBeenCalledTimes(1);

    deps.fetch.mockClear();
    await expect(
      client.user.getMe.query(undefined, { context: { mobileAuthEpoch: epoch } })
    ).rejects.toThrow();
    expect(deps.fetch).not.toHaveBeenCalled();
  } finally {
    setSignOutActive(false);
  }
});

it('uses the request organization for session reads and writes, not the stored selection', async () => {
  const client = createTRPCClient<MobileRouter>({
    links: [createMobileUtsTrpcLink(deps.fetch, new Set())],
  });
  deps.fetch.mockImplementation(() => Promise.resolve(Response.json({ result: { data: {} } })));
  deps.mobileAccessToken.mockClear().mockResolvedValue('org-credential');
  deps.getStoredValue.mockResolvedValue('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
  const organizationId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const epoch = currentAuthEpoch();
  const options = { context: { mobileAuthEpoch: epoch } };
  const input = { organizationId, cloudAgentSessionId: 'session-1' };

  await client.organizations.cloudAgentNext.getSession.query(input, options);
  await client.organizations.cloudAgentNext.getSandboxStatus.query(input, options);
  deps.getStoredValue.mockResolvedValue(null);
  await client.organizations.cloudAgentNext.answerPermission.mutate(
    { organizationId, sessionId: 'session-1', permissionId: 'p', response: 'once' },
    options
  );
  await client.organizations.cloudAgentNext.prepareSession.mutate(
    { organizationId, githubRepo: 'org/repo', mode: 'code', model: 'model', prompt: 'Start' },
    options
  );

  expect(deps.getStoredValue).not.toHaveBeenCalled();
  expect(deps.mobileAccessToken.mock.calls).toEqual(
    ['read', 'read', 'write', 'write'].map(action => [
      `kilo-api:cloud-agent.sessions.${action}`,
      'http://localhost:3000',
      epoch,
      { organizationId },
    ])
  );
  expect(deps.fetch).toHaveBeenCalledWith(
    'http://localhost:3000/api/trpc/organizations.cloudAgentNext.prepareSession',
    expect.objectContaining({
      method: 'POST',
      headers: expect.objectContaining({ Authorization: 'Bearer org-credential' }),
    })
  );
});
