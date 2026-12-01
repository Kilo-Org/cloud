import { type MobileRouter } from '@kilocode/trpc/mobile';
import { createTRPCClient } from '@trpc/client';
import { expect, it, vi } from 'vitest';

import { bumpAuthEpoch, currentAuthEpoch } from './auth-epoch';
import { ORGANIZATIONS_SCOPE, PROFILE_SCOPE } from './uts-config';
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
