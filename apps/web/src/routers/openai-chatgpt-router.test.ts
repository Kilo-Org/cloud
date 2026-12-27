// The store mock must be registered before the router is loaded: this suite
// runs against the mocked connection store, never against the database.
jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store', () => ({
  getOpenAiChatGptStoredConnectionFromPrimary: jest.fn(),
  hasEnabledOpenAiChatGptConnectionRow: jest.fn(),
  clearOpenAiChatGptConnection: jest.fn(),
  clearOwnOpenAiChatGptSharedServicesConnection: jest.fn(),
  readOpenAiChatGptUsageLimit: jest.fn(),
  setOpenAiChatGptConnectionEnabled: jest.fn(),
  openAiChatGptSharedServicesOwner: (organizationId: string) => ({
    organizationId,
    scope: 'shared_services',
  }),
}));

// The connector lookup reads other accounts' rows; this suite decides its
// answer per case.
jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/connector', () => ({
  openAiChatGptConnectorGone: jest.fn(),
}));

jest.mock('@kilocode/web-shared/routers/organizations/utils', () => {
  const actual = jest.requireActual('@kilocode/web-shared/routers/organizations/utils') as Record<
    string,
    unknown
  >;
  return { ...actual, ensureOrganizationAccess: jest.fn() };
});

jest.mock('@kilocode/app-shared/organizations', () => {
  const actual = jest.requireActual(
    '@kilocode/app-shared/organizations'
  ) as typeof AppSharedOrganizations;
  return { ...actual, canManageOrganization: jest.fn(actual.canManageOrganization) };
});

import { beforeEach, describe, expect, it } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import type * as AppSharedOrganizations from '@kilocode/app-shared/organizations';
import { createCallerFactory } from '@kilocode/web-shared/lib/trpc/init';
import { rootRouter } from '@/routers/root-router';
import {
  clearOpenAiChatGptConnection,
  clearOwnOpenAiChatGptSharedServicesConnection,
  getOpenAiChatGptStoredConnectionFromPrimary,
  hasEnabledOpenAiChatGptConnectionRow,
  readOpenAiChatGptUsageLimit,
  setOpenAiChatGptConnectionEnabled,
  type OpenAiChatGptOwner,
} from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store';
import { openAiChatGptConnectorGone } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/connector';
import { canManageOrganization } from '@kilocode/app-shared/organizations';
import { OPENAI_CHATGPT_SHARED_RECONNECT_MESSAGE } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/routing';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { ensureOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import type { OpenAiChatGptConnection } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/types';

const createCaller = createCallerFactory(rootRouter);

const USER_ID = 'user-1';
const ORG_ID = '00000000-0000-4000-8000-000000000001';
const USER_OWNER: OpenAiChatGptOwner = { kiloUserId: USER_ID, organizationId: null };
const ORG_OWNER: OpenAiChatGptOwner = { kiloUserId: USER_ID, organizationId: ORG_ID };
const SHARED_OWNER: OpenAiChatGptOwner = { organizationId: ORG_ID, scope: 'shared_services' };
const CONNECTED_AT = '2026-09-16T12:00:00.000Z';
const RECONNECT_MESSAGE = 'Your ChatGPT connection has expired. Reconnect to continue.';

function connectedConnection(
  overrides: Partial<OpenAiChatGptConnection> = {}
): OpenAiChatGptConnection {
  return {
    access_token: 'sensitive-access-token',
    refresh_token: 'sensitive-refresh-token',
    expires_at: 1_800_000_000,
    scope: 'openid profile email offline_access',
    token_type: 'Bearer',
    issuer: 'https://auth.openai.com',
    client_id: 'client-id',
    subject: 'subject-1',
    email: 'user@example.com',
    connected_at: CONNECTED_AT,
    status: 'connected',
    ...overrides,
  };
}

function stored(connection: OpenAiChatGptConnection, isEnabled = true) {
  return { connection, isEnabled, createdBy: 'connector-user' };
}

function callerFor(
  user: { id: string } | null,
  scope?: {
    signedOrganizationId?: string;
    utsSignedOrganizationId?: string;
    utsPersonalScopeOnly?: true;
  }
) {
  return createCaller({ user, ...scope } as never);
}

describe('openAiChatGpt.status', () => {
  const getStoredConnection = jest.mocked(getOpenAiChatGptStoredConnectionFromPrimary);
  const connectorGone = jest.mocked(openAiChatGptConnectorGone);
  const ensureOrgAccess = jest.mocked(ensureOrganizationAccess);
  const usageLimitRead = jest.mocked(readOpenAiChatGptUsageLimit);
  const hasEnabledRow = jest.mocked(hasEnabledOpenAiChatGptConnectionRow);

  beforeEach(() => {
    hasEnabledRow.mockReset();
    hasEnabledRow.mockResolvedValue(false);
    getStoredConnection.mockReset();
    connectorGone.mockReset();
    ensureOrgAccess.mockReset();
    usageLimitRead.mockReset();
    usageLimitRead.mockResolvedValue(null);
  });

  it('reports the recorded plan limit for a live connection', async () => {
    getStoredConnection.mockResolvedValue(stored(connectedConnection()));
    usageLimitRead.mockResolvedValue({
      reachedAt: '2026-09-16T13:00:00.000Z',
      resetsAt: null,
      code: null,
    });

    await expect(callerFor({ id: USER_ID }).openAiChatGpt.status({})).resolves.toMatchObject({
      state: 'connected',
      usageLimit: { reachedAt: '2026-09-16T13:00:00.000Z', resetsAt: null, code: null },
    });
  });

  it('does not read the plan limit for an errored connection', async () => {
    getStoredConnection.mockResolvedValue(
      stored(connectedConnection({ status: 'error', error_message: 'expired' }))
    );

    await expect(callerFor({ id: USER_ID }).openAiChatGpt.status({})).resolves.toMatchObject({
      state: 'error',
    });
    expect(usageLimitRead).not.toHaveBeenCalled();
  });

  it('reports disconnected for the signed-in user when no connection is stored', async () => {
    getStoredConnection.mockResolvedValue(null);

    await expect(callerFor({ id: USER_ID }).openAiChatGpt.status({})).resolves.toEqual({
      state: 'disconnected',
    });
    expect(getStoredConnection).toHaveBeenCalledWith(USER_OWNER);
  });

  it('reports an enabled row whose payload cannot be used as needing a reconnect', async () => {
    getStoredConnection.mockResolvedValue(null);
    hasEnabledRow.mockResolvedValue(true);

    await expect(callerFor({ id: USER_ID }).openAiChatGpt.status({})).resolves.toEqual({
      state: 'error',
    });
    expect(hasEnabledRow).toHaveBeenCalledWith(USER_OWNER);
  });

  it('does not look for a row when the payload opened', async () => {
    getStoredConnection.mockResolvedValue(stored(connectedConnection()));

    await callerFor({ id: USER_ID }).openAiChatGpt.status({});

    expect(hasEnabledRow).not.toHaveBeenCalled();
  });

  it('reports connected with the email, the subject and the connected date', async () => {
    getStoredConnection.mockResolvedValue(stored(connectedConnection()));

    await expect(callerFor({ id: USER_ID }).openAiChatGpt.status({})).resolves.toEqual({
      state: 'connected',
      email: 'user@example.com',
      subject: 'subject-1',
      connectedAt: CONNECTED_AT,
      enabled: true,
    });
  });

  it('reports connected without an email when the token has no email claim', async () => {
    getStoredConnection.mockResolvedValue(stored(connectedConnection({ email: undefined })));

    await expect(callerFor({ id: USER_ID }).openAiChatGpt.status({})).resolves.toEqual({
      state: 'connected',
      subject: 'subject-1',
      connectedAt: CONNECTED_AT,
      enabled: true,
    });
  });

  it('reports the error state with the stored reconnect message', async () => {
    getStoredConnection.mockResolvedValue(
      stored(connectedConnection({ status: 'error', error_message: RECONNECT_MESSAGE }))
    );

    await expect(callerFor({ id: USER_ID }).openAiChatGpt.status({})).resolves.toEqual({
      state: 'error',
      email: 'user@example.com',
      subject: 'subject-1',
      connectedAt: CONNECTED_AT,
      errorMessage: RECONNECT_MESSAGE,
    });
  });

  it('never returns the access token, the refresh token or a raw OAuth error body', async () => {
    getStoredConnection.mockResolvedValue(
      stored(connectedConnection({ status: 'error', error_message: RECONNECT_MESSAGE }))
    );

    const result = await callerFor({ id: USER_ID }).openAiChatGpt.status({});
    const serialized = JSON.stringify(result);

    expect(Object.keys(result)).not.toContain('access_token');
    expect(Object.keys(result)).not.toContain('refresh_token');
    expect(serialized).not.toContain('sensitive-access-token');
    expect(serialized).not.toContain('sensitive-refresh-token');
  });

  it('scopes the status to the organization after an access check', async () => {
    ensureOrgAccess.mockResolvedValue('owner');
    getStoredConnection.mockResolvedValue(stored(connectedConnection()));

    await expect(
      callerFor({ id: USER_ID }).openAiChatGpt.status({ organizationId: ORG_ID })
    ).resolves.toEqual({
      state: 'connected',
      email: 'user@example.com',
      subject: 'subject-1',
      connectedAt: CONNECTED_AT,
      enabled: true,
    });
    expect(ensureOrgAccess).toHaveBeenCalledWith(expect.anything(), ORG_ID);
    expect(getStoredConnection).toHaveBeenCalledWith(ORG_OWNER);
  });

  it('does not read a connection when the organization access check fails', async () => {
    ensureOrgAccess.mockRejectedValue(new Error('no access'));

    await expect(
      callerFor({ id: USER_ID }).openAiChatGpt.status({ organizationId: ORG_ID })
    ).rejects.toThrow('no access');
    expect(getStoredConnection).not.toHaveBeenCalled();
  });

  it('never checks a personal connection for a gone connector', async () => {
    getStoredConnection.mockResolvedValue(stored(connectedConnection()));

    await expect(callerFor({ id: USER_ID }).openAiChatGpt.status({})).resolves.toEqual({
      state: 'connected',
      email: 'user@example.com',
      subject: 'subject-1',
      connectedAt: CONNECTED_AT,
      enabled: true,
    });
    expect(connectorGone).not.toHaveBeenCalled();
  });

  it('never checks a member organization connection for a gone connector', async () => {
    ensureOrgAccess.mockResolvedValue('member');
    getStoredConnection.mockResolvedValue(stored(connectedConnection()));

    await expect(
      callerFor({ id: USER_ID }).openAiChatGpt.status({ organizationId: ORG_ID })
    ).resolves.toEqual({
      state: 'connected',
      email: 'user@example.com',
      subject: 'subject-1',
      connectedAt: CONNECTED_AT,
      enabled: true,
    });
    expect(connectorGone).not.toHaveBeenCalled();
  });

  it('reports a turned-off connection as connected with enabled false and skips the plan limit', async () => {
    getStoredConnection.mockResolvedValue(stored(connectedConnection(), false));

    await expect(callerFor({ id: USER_ID }).openAiChatGpt.status({})).resolves.toEqual({
      state: 'connected',
      email: 'user@example.com',
      subject: 'subject-1',
      connectedAt: CONNECTED_AT,
      enabled: false,
    });
    expect(usageLimitRead).not.toHaveBeenCalled();
  });

  it('reads the plan limit for an enabled connection', async () => {
    getStoredConnection.mockResolvedValue(stored(connectedConnection()));

    await callerFor({ id: USER_ID }).openAiChatGpt.status({});

    expect(usageLimitRead).toHaveBeenCalledWith(USER_OWNER);
  });

  it('reports a turned-off shared connection as connected with enabled false', async () => {
    ensureOrgAccess.mockResolvedValue('owner');
    getStoredConnection.mockResolvedValue(stored(connectedConnection(), false));
    connectorGone.mockResolvedValue(false);

    await expect(
      callerFor({ id: USER_ID }).openAiChatGpt.status({
        organizationId: ORG_ID,
        scope: 'shared_services',
      })
    ).resolves.toMatchObject({ state: 'connected', enabled: false });
    expect(usageLimitRead).not.toHaveBeenCalled();
  });

  it('requires a reconnect when the shared connection’s connector is gone', async () => {
    ensureOrgAccess.mockResolvedValue('owner');
    getStoredConnection.mockResolvedValue({
      connection: connectedConnection(),
      isEnabled: true,
      createdBy: 'connector-user',
    });
    connectorGone.mockResolvedValue(true);

    await expect(
      callerFor({ id: USER_ID }).openAiChatGpt.status({
        organizationId: ORG_ID,
        scope: 'shared_services',
      })
    ).resolves.toEqual({
      state: 'reconnect_required',
      email: 'user@example.com',
      subject: 'subject-1',
      connectedAt: CONNECTED_AT,
      errorMessage: OPENAI_CHATGPT_SHARED_RECONNECT_MESSAGE,
    });
    expect(getStoredConnection).toHaveBeenCalledTimes(1);
    expect(getStoredConnection).toHaveBeenCalledWith(SHARED_OWNER);
    // The connector lookup takes the primary, like the row read beside it.
    expect(connectorGone).toHaveBeenCalledTimes(1);
    expect(connectorGone.mock.calls[0]?.[0]).toMatchObject({ createdBy: 'connector-user' });
    expect(connectorGone.mock.calls[0]?.[1]).toBe(ORG_ID);
    expect(connectorGone.mock.calls[0]?.[2]).toBe(db);
    expect(usageLimitRead).not.toHaveBeenCalled();
  });

  it('reports the shared connection as connected while its connector is present', async () => {
    ensureOrgAccess.mockResolvedValue('admin');
    getStoredConnection.mockResolvedValue({
      connection: connectedConnection(),
      isEnabled: true,
      createdBy: 'connector-user',
    });
    connectorGone.mockResolvedValue(false);

    await expect(
      callerFor({ id: USER_ID }).openAiChatGpt.status({
        organizationId: ORG_ID,
        scope: 'shared_services',
      })
    ).resolves.toEqual({
      state: 'connected',
      email: 'user@example.com',
      subject: 'subject-1',
      connectedAt: CONNECTED_AT,
      enabled: true,
    });
  });

  it('keeps the stored error for an errored shared connection even when the connector is gone', async () => {
    ensureOrgAccess.mockResolvedValue('owner');
    getStoredConnection.mockResolvedValue({
      connection: connectedConnection({ status: 'error', error_message: RECONNECT_MESSAGE }),
      isEnabled: false,
      createdBy: 'connector-user',
    });
    connectorGone.mockResolvedValue(true);

    await expect(
      callerFor({ id: USER_ID }).openAiChatGpt.status({
        organizationId: ORG_ID,
        scope: 'shared_services',
      })
    ).resolves.toEqual({
      state: 'error',
      email: 'user@example.com',
      subject: 'subject-1',
      connectedAt: CONNECTED_AT,
      errorMessage: RECONNECT_MESSAGE,
    });
    expect(connectorGone).not.toHaveBeenCalled();
  });
});

describe('openAiChatGpt.disconnect', () => {
  const getStoredConnection = jest.mocked(getOpenAiChatGptStoredConnectionFromPrimary);
  const clearConnection = jest.mocked(clearOpenAiChatGptConnection);
  const clearOwn = jest.mocked(clearOwnOpenAiChatGptSharedServicesConnection);
  const ensureOrgAccess = jest.mocked(ensureOrganizationAccess);
  const hasEnabledRow = jest.mocked(hasEnabledOpenAiChatGptConnectionRow);
  const OTHER_ORG_ID = '00000000-0000-4000-8000-000000000002';

  beforeEach(() => {
    getStoredConnection.mockReset();
    clearConnection.mockReset();
    clearOwn.mockReset();
    ensureOrgAccess.mockReset();
    hasEnabledRow.mockReset();
    hasEnabledRow.mockResolvedValue(false);
    jest.mocked(readOpenAiChatGptUsageLimit).mockReset();
    jest.mocked(readOpenAiChatGptUsageLimit).mockResolvedValue(null);
    jest.mocked(openAiChatGptConnectorGone).mockReset();
  });

  it('clears the connection in one call and returns the new status', async () => {
    let current: ReturnType<typeof stored> | null = stored(connectedConnection());
    jest
      .mocked(getOpenAiChatGptStoredConnectionFromPrimary)
      .mockImplementation(async () => current);
    jest.mocked(clearOpenAiChatGptConnection).mockImplementation(async () => {
      current = null;
    });

    await expect(callerFor({ id: USER_ID }).openAiChatGpt.disconnect({})).resolves.toEqual({
      state: 'disconnected',
    });
    expect(clearOpenAiChatGptConnection).toHaveBeenCalledWith(USER_OWNER);
  });

  it('clears the organization connection after an access check', async () => {
    jest.mocked(ensureOrganizationAccess).mockResolvedValue('owner');
    jest.mocked(clearOpenAiChatGptConnection).mockResolvedValue(undefined);

    await callerFor({ id: USER_ID }).openAiChatGpt.disconnect({ organizationId: ORG_ID });

    expect(clearOpenAiChatGptConnection).toHaveBeenCalledWith(ORG_OWNER);
  });

  it('clears the shared-services connection for an owner or admin and reads the status back', async () => {
    ensureOrgAccess.mockResolvedValue('admin');
    clearConnection.mockResolvedValue(undefined);
    getStoredConnection.mockResolvedValue(null);

    await expect(
      callerFor({ id: USER_ID }).openAiChatGpt.disconnect({
        organizationId: ORG_ID,
        scope: 'shared_services',
      })
    ).resolves.toEqual({ state: 'disconnected' });
    expect(clearConnection).toHaveBeenCalledWith(SHARED_OWNER);
    expect(clearOwn).not.toHaveBeenCalled();
    expect(getStoredConnection).toHaveBeenCalledWith(SHARED_OWNER);
  });

  it.each(['member', 'billing_manager'] as const)(
    'lets a demoted %s disconnect only their own shared-services row without reading the row back',
    async role => {
      ensureOrgAccess.mockResolvedValue(role);
      clearOwn.mockResolvedValue(true);

      await expect(
        callerFor({ id: USER_ID }).openAiChatGpt.disconnect({
          organizationId: ORG_ID,
          scope: 'shared_services',
        })
      ).resolves.toEqual({ state: 'disconnected' });
      expect(clearOwn).toHaveBeenCalledWith(ORG_ID, USER_ID);
      expect(clearConnection).not.toHaveBeenCalled();
      expect(getStoredConnection).not.toHaveBeenCalled();
    }
  );

  it('refuses a demoted member whose own shared-services row cannot be cleared', async () => {
    ensureOrgAccess.mockResolvedValue('member');
    clearOwn.mockResolvedValue(false);

    await expect(
      callerFor({ id: USER_ID }).openAiChatGpt.disconnect({
        organizationId: ORG_ID,
        scope: 'shared_services',
      })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Only an organization owner or admin can manage the shared-services connection.',
    });
    expect(clearOwn).toHaveBeenCalledWith(ORG_ID, USER_ID);
    expect(clearConnection).not.toHaveBeenCalled();
    expect(getStoredConnection).not.toHaveBeenCalled();
  });

  it.each(['UNAUTHORIZED', 'FORBIDDEN', 'NOT_FOUND'] as const)(
    'lets a removed user disconnect their own shared-services row despite %s',
    async code => {
      const denial = new TRPCError({ code, message: 'removed' });
      ensureOrgAccess.mockRejectedValue(denial);
      clearOwn.mockResolvedValue(true);

      await expect(
        callerFor({ id: USER_ID }).openAiChatGpt.disconnect({
          organizationId: ORG_ID,
          scope: 'shared_services',
        })
      ).resolves.toEqual({ state: 'disconnected' });
      expect(clearOwn).toHaveBeenCalledWith(ORG_ID, USER_ID);
      expect(clearConnection).not.toHaveBeenCalled();
      expect(getStoredConnection).not.toHaveBeenCalled();
    }
  );

  it('rethrows the original access error when a removed user has no own row to clear', async () => {
    const denial = new TRPCError({ code: 'NOT_FOUND', message: 'removed' });
    ensureOrgAccess.mockRejectedValue(denial);
    clearOwn.mockResolvedValue(false);

    await expect(
      callerFor({ id: USER_ID }).openAiChatGpt.disconnect({
        organizationId: ORG_ID,
        scope: 'shared_services',
      })
    ).rejects.toBe(denial);
    expect(clearConnection).not.toHaveBeenCalled();
    expect(getStoredConnection).not.toHaveBeenCalled();
  });

  it('refuses an unauthenticated shared-services disconnect before touching the store', async () => {
    await expect(
      callerFor(null).openAiChatGpt.disconnect({
        organizationId: ORG_ID,
        scope: 'shared_services',
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(ensureOrgAccess).not.toHaveBeenCalled();
    expect(clearOwn).not.toHaveBeenCalled();
    expect(clearConnection).not.toHaveBeenCalled();
  });

  it('requires an organization for a shared-services disconnect', async () => {
    await expect(
      callerFor({ id: USER_ID }).openAiChatGpt.disconnect({ scope: 'shared_services' })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(ensureOrgAccess).not.toHaveBeenCalled();
    expect(clearOwn).not.toHaveBeenCalled();
    expect(clearConnection).not.toHaveBeenCalled();
  });

  it('enforces the signed organization scope before a shared-services disconnect', async () => {
    const caller = callerFor({ id: USER_ID }, { signedOrganizationId: ORG_ID });

    await expect(
      caller.openAiChatGpt.disconnect({
        organizationId: OTHER_ORG_ID,
        scope: 'shared_services',
      })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    });
    expect(ensureOrgAccess).not.toHaveBeenCalled();
    expect(clearOwn).not.toHaveBeenCalled();
    expect(clearConnection).not.toHaveBeenCalled();
  });
});

describe('openAiChatGpt.setEnabled', () => {
  const getStoredConnection = jest.mocked(getOpenAiChatGptStoredConnectionFromPrimary);
  const setEnabled = jest.mocked(setOpenAiChatGptConnectionEnabled);
  const ensureOrgAccess = jest.mocked(ensureOrganizationAccess);
  const connectorGone = jest.mocked(openAiChatGptConnectorGone);

  beforeEach(() => {
    getStoredConnection.mockReset();
    setEnabled.mockReset();
    ensureOrgAccess.mockReset();
    connectorGone.mockReset();
    jest.mocked(readOpenAiChatGptUsageLimit).mockReset();
    jest.mocked(readOpenAiChatGptUsageLimit).mockResolvedValue(null);
  });

  it('turns the connection off and returns the status read afterwards', async () => {
    setEnabled.mockResolvedValue('updated');
    getStoredConnection.mockResolvedValue(stored(connectedConnection(), false));

    await expect(
      callerFor({ id: USER_ID }).openAiChatGpt.setEnabled({ enabled: false })
    ).resolves.toMatchObject({ state: 'connected', enabled: false });
    expect(setEnabled).toHaveBeenCalledWith(USER_OWNER, false);
  });

  it('turns the connection on and returns the status read afterwards', async () => {
    setEnabled.mockResolvedValue('updated');
    getStoredConnection.mockResolvedValue(stored(connectedConnection(), true));

    await expect(
      callerFor({ id: USER_ID }).openAiChatGpt.setEnabled({ enabled: true })
    ).resolves.toMatchObject({ state: 'connected', enabled: true });
    expect(setEnabled).toHaveBeenCalledWith(USER_OWNER, true);
  });

  it('scopes an organization connection after an access check', async () => {
    ensureOrgAccess.mockResolvedValue('member');
    setEnabled.mockResolvedValue('updated');
    getStoredConnection.mockResolvedValue(stored(connectedConnection(), false));

    await callerFor({ id: USER_ID }).openAiChatGpt.setEnabled({
      organizationId: ORG_ID,
      enabled: false,
    });

    expect(ensureOrgAccess).toHaveBeenCalledWith(expect.anything(), ORG_ID);
    expect(setEnabled).toHaveBeenCalledWith(ORG_OWNER, false);
  });

  it('reports NOT_FOUND when there is no connection', async () => {
    setEnabled.mockResolvedValue('no_connection');

    await expect(
      callerFor({ id: USER_ID }).openAiChatGpt.setEnabled({ enabled: true })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(getStoredConnection).not.toHaveBeenCalled();
  });

  it('reports BAD_REQUEST when the connection needs a reconnect', async () => {
    setEnabled.mockResolvedValue('not_connected');

    await expect(
      callerFor({ id: USER_ID }).openAiChatGpt.setEnabled({ enabled: true })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(getStoredConnection).not.toHaveBeenCalled();
  });

  it('lets an organization owner or admin turn the shared connection off', async () => {
    for (const role of ['owner', 'admin'] as const) {
      setEnabled.mockReset();
      setEnabled.mockResolvedValue('updated');
      ensureOrgAccess.mockResolvedValue(role);
      getStoredConnection.mockResolvedValue(stored(connectedConnection(), false));
      connectorGone.mockResolvedValue(false);

      await expect(
        callerFor({ id: USER_ID }).openAiChatGpt.setEnabled({
          organizationId: ORG_ID,
          scope: 'shared_services',
          enabled: false,
        })
      ).resolves.toMatchObject({ state: 'connected', enabled: false });
      expect(setEnabled).toHaveBeenCalledWith(SHARED_OWNER, false);
    }
  });

  it.each(['member', 'billing_manager'] as const)(
    'refuses an organization %s on the shared connection without calling the store',
    async role => {
      ensureOrgAccess.mockResolvedValue(role);

      await expect(
        callerFor({ id: USER_ID }).openAiChatGpt.setEnabled({
          organizationId: ORG_ID,
          scope: 'shared_services',
          enabled: false,
        })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Only an organization owner or admin can manage the shared-services connection.',
      });
      expect(setEnabled).not.toHaveBeenCalled();
    }
  );

  it('refuses a shared connection without an organization', async () => {
    await expect(
      callerFor({ id: USER_ID }).openAiChatGpt.setEnabled({
        scope: 'shared_services',
        enabled: false,
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(setEnabled).not.toHaveBeenCalled();
  });

  it('follows the canonical organization-management role rule when it changes', async () => {
    const canManage = jest.mocked(canManageOrganization);
    ensureOrgAccess.mockResolvedValue('member');
    canManage.mockReturnValueOnce(true);
    setEnabled.mockResolvedValue('updated');
    getStoredConnection.mockResolvedValue(stored(connectedConnection(), false));
    connectorGone.mockResolvedValue(false);

    await expect(
      callerFor({ id: USER_ID }).openAiChatGpt.setEnabled({
        organizationId: ORG_ID,
        scope: 'shared_services',
        enabled: false,
      })
    ).resolves.toMatchObject({ state: 'connected', enabled: false });
    expect(canManage).toHaveBeenCalledWith('member');
    expect(setEnabled).toHaveBeenCalledWith(SHARED_OWNER, false);
  });
});

describe('openAiChatGpt authentication', () => {
  beforeEach(() => {
    jest.mocked(getOpenAiChatGptStoredConnectionFromPrimary).mockReset();
    jest.mocked(clearOpenAiChatGptConnection).mockReset();
    jest.mocked(setOpenAiChatGptConnectionEnabled).mockReset();
  });

  it('refuses an unauthenticated caller on status without reading the store', async () => {
    await expect(callerFor(null).openAiChatGpt.status({})).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    expect(getOpenAiChatGptStoredConnectionFromPrimary).not.toHaveBeenCalled();
  });

  it('refuses an unauthenticated caller on setEnabled without touching the store', async () => {
    await expect(
      callerFor(null).openAiChatGpt.setEnabled({ enabled: false })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(setOpenAiChatGptConnectionEnabled).not.toHaveBeenCalled();
  });

  it('refuses an unauthenticated caller on disconnect without clearing anything', async () => {
    await expect(callerFor(null).openAiChatGpt.disconnect({})).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    expect(clearOpenAiChatGptConnection).not.toHaveBeenCalled();
  });
});

describe('openAiChatGpt organization scope enforcement', () => {
  const OTHER_ORG_ID = '00000000-0000-4000-8000-000000000002';
  const getStoredConnection = jest.mocked(getOpenAiChatGptStoredConnectionFromPrimary);
  const clearConnection = jest.mocked(clearOpenAiChatGptConnection);
  const setEnabled = jest.mocked(setOpenAiChatGptConnectionEnabled);
  const ensureOrgAccess = jest.mocked(ensureOrganizationAccess);
  const usageLimitRead = jest.mocked(readOpenAiChatGptUsageLimit);
  const hasEnabledRow = jest.mocked(hasEnabledOpenAiChatGptConnectionRow);

  beforeEach(() => {
    getStoredConnection.mockReset();
    clearConnection.mockReset();
    setEnabled.mockReset();
    ensureOrgAccess.mockReset();
    usageLimitRead.mockReset();
    usageLimitRead.mockResolvedValue(null);
    hasEnabledRow.mockReset();
    hasEnabledRow.mockResolvedValue(false);
  });

  it.each(['signedOrganizationId', 'utsSignedOrganizationId'] as const)(
    'rejects personal status, disconnect, and setEnabled for an organization-bound credential (%s)',
    async scopeField => {
      const caller = callerFor(
        { id: USER_ID },
        scopeField === 'signedOrganizationId'
          ? { signedOrganizationId: ORG_ID }
          : { utsSignedOrganizationId: ORG_ID }
      );
      const forbidden = {
        code: 'FORBIDDEN',
        message: 'Organization does not match the credential',
      };

      await expect(caller.openAiChatGpt.status({})).rejects.toMatchObject(forbidden);
      await expect(caller.openAiChatGpt.disconnect({})).rejects.toMatchObject(forbidden);
      await expect(caller.openAiChatGpt.setEnabled({ enabled: false })).rejects.toMatchObject(
        forbidden
      );
      expect(getStoredConnection).not.toHaveBeenCalled();
      expect(clearConnection).not.toHaveBeenCalled();
      expect(setEnabled).not.toHaveBeenCalled();
      expect(ensureOrgAccess).not.toHaveBeenCalled();
    }
  );

  it('rejects status, disconnect, and setEnabled targeting a different organization than the signed scope', async () => {
    const caller = callerFor({ id: USER_ID }, { signedOrganizationId: ORG_ID });
    const forbidden = {
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    };

    await expect(
      caller.openAiChatGpt.status({ organizationId: OTHER_ORG_ID })
    ).rejects.toMatchObject(forbidden);
    await expect(
      caller.openAiChatGpt.disconnect({ organizationId: OTHER_ORG_ID })
    ).rejects.toMatchObject(forbidden);
    await expect(
      caller.openAiChatGpt.setEnabled({ organizationId: OTHER_ORG_ID, enabled: false })
    ).rejects.toMatchObject(forbidden);
    expect(ensureOrgAccess).not.toHaveBeenCalled();
    expect(getStoredConnection).not.toHaveBeenCalled();
    expect(clearConnection).not.toHaveBeenCalled();
    expect(setEnabled).not.toHaveBeenCalled();
  });

  it('allows an organization-bound credential to read its own signed organization', async () => {
    ensureOrgAccess.mockResolvedValue('member');
    getStoredConnection.mockResolvedValue(stored(connectedConnection()));

    const caller = callerFor({ id: USER_ID }, { signedOrganizationId: ORG_ID });
    await expect(caller.openAiChatGpt.status({ organizationId: ORG_ID })).resolves.toMatchObject({
      state: 'connected',
    });
    expect(ensureOrgAccess).toHaveBeenCalledWith(expect.anything(), ORG_ID);
    expect(getStoredConnection).toHaveBeenCalledWith(ORG_OWNER);
  });

  it('rejects organization scope for a personal-only credential while keeping personal access', async () => {
    getStoredConnection.mockResolvedValue(stored(connectedConnection()));

    const caller = callerFor({ id: USER_ID }, { utsPersonalScopeOnly: true });
    await expect(caller.openAiChatGpt.status({ organizationId: ORG_ID })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    });
    expect(ensureOrgAccess).not.toHaveBeenCalled();

    await expect(caller.openAiChatGpt.status({})).resolves.toMatchObject({ state: 'connected' });
    expect(getStoredConnection).toHaveBeenCalledWith(USER_OWNER);
  });
});
