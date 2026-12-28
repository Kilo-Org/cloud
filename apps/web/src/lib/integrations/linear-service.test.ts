jest.mock('@/lib/slack-bot/model-allow-list', () => ({
  getDefaultAllowedModel: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/lib/config.server'),
  LINEAR_CLIENT_ID: 'fixture-client-id',
}));

const mockLinearRawRequest = jest.fn();
jest.mock('@linear/sdk', () => ({
  LinearClient: jest.fn(() => ({ client: { rawRequest: mockLinearRawRequest } })),
}));

import { afterEach, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { organizations, platform_integrations } from '@kilocode/db/schema';
import { and, eq, inArray } from 'drizzle-orm';
import type { User } from '@kilocode/db/schema';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { PLATFORM, INTEGRATION_STATUS } from '@/lib/integrations/core/constants';
import { DEFAULT_BOT_MODEL } from '@/lib/bot/constants';
import { getDefaultAllowedModel } from '@/lib/slack-bot/model-allow-list';
import {
  deleteLinearAdapterInstallation,
  exchangeLinearOAuthCode,
  fetchLinearOAuthIdentity,
  isLinearInstallationCleanupPending,
  LINEAR_RETIRE_CLEANUP_TIMEOUT_MS,
  LINEAR_RETIRE_REVOKE_TIMEOUT_MS,
  LinearWorkspaceAlreadyConnectedError,
  retirePreviousLinearWorkspace,
  type LinearCleanupContext,
  upsertLinearInstallation,
} from './linear-service';
import {
  INSTALLATION_LOCK_WAIT_MS,
  INSTALLATION_SERVER_LOCK_STATEMENT_TIMEOUT_MS,
  withWorkspaceInstallationLock,
} from '@/lib/integrations/oauth/workspace-installation-lock';

describe('fetchLinearOAuthIdentity', () => {
  beforeEach(() => {
    mockLinearRawRequest.mockReset();
  });

  test('fetches viewer and organization in a single GraphQL request', async () => {
    mockLinearRawRequest.mockResolvedValue({
      data: {
        viewer: {
          id: 'linear-viewer-1',
          displayName: 'Viewer Name',
          name: 'viewer-login',
          organization: {
            id: 'linear-org-1',
            name: 'Acme',
            urlKey: 'acme',
          },
        },
      },
    });

    await expect(fetchLinearOAuthIdentity('fixture-token')).resolves.toEqual({
      viewerId: 'linear-viewer-1',
      viewerName: 'Viewer Name',
      organizationId: 'linear-org-1',
      organizationName: 'Acme',
    });

    expect(mockLinearRawRequest).toHaveBeenCalledTimes(1);
    expect(mockLinearRawRequest.mock.calls[0]).toHaveLength(1);
    const query = mockLinearRawRequest.mock.calls[0]?.[0] as string;
    expect(query).toContain('viewer');
    expect(query).toContain('displayName');
    expect(query).toContain('organization');
    expect(query).toContain('urlKey');
  });

  test('falls back to alternate name fields when preferred names are null', async () => {
    mockLinearRawRequest.mockResolvedValue({
      data: {
        viewer: {
          id: 'linear-viewer-1',
          displayName: null,
          name: 'viewer-login',
          organization: {
            id: 'linear-org-1',
            name: null,
            urlKey: 'acme',
          },
        },
      },
    });

    await expect(fetchLinearOAuthIdentity('fixture-token')).resolves.toEqual({
      viewerId: 'linear-viewer-1',
      viewerName: 'viewer-login',
      organizationId: 'linear-org-1',
      organizationName: 'acme',
    });
  });

  test.each([
    ['rejected request', () => mockLinearRawRequest.mockRejectedValue(new Error('token=secret'))],
    ['missing data', () => mockLinearRawRequest.mockResolvedValue({ data: null })],
    ['missing viewer', () => mockLinearRawRequest.mockResolvedValue({ data: {} })],
    [
      'missing organization',
      () =>
        mockLinearRawRequest.mockResolvedValue({
          data: { viewer: { id: 'viewer-1', organization: null } },
        }),
    ],
    [
      'empty viewer id',
      () =>
        mockLinearRawRequest.mockResolvedValue({
          data: { viewer: { id: '', organization: { id: 'org-1' } } },
        }),
    ],
    [
      'non-string organization id',
      () =>
        mockLinearRawRequest.mockResolvedValue({
          data: { viewer: { id: 'viewer-1', organization: { id: 42 } } },
        }),
    ],
  ])('redacts failure details for %s', async (_label, arrange) => {
    arrange();

    const result = fetchLinearOAuthIdentity('fixture-token');
    await expect(result).rejects.toHaveProperty('message', 'Linear OAuth identity lookup failed');
    await expect(result).rejects.not.toHaveProperty('cause');
  });
});

describe('exchangeLinearOAuthCode', () => {
  beforeEach(() => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      LINEAR_CLIENT_SECRET: 'fixture-secret',
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test.each([
    ['synthetic-linear-json-marker', 'Linear token exchange returned invalid JSON'],
    ['null', 'Linear token exchange returned no access_token'],
    [
      '{"access_token":["synthetic-linear-payload-marker"]}',
      'Linear token exchange returned no access_token',
    ],
  ])('reports fixed errors for invalid token responses', async (body, message) => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body));

    const result = exchangeLinearOAuthCode('fixture-code');
    await expect(result).rejects.toHaveProperty('message', message);
    await expect(result).rejects.not.toHaveProperty('cause');
  });
});

function createCleanupState() {
  let nextToken = 0;
  const locks = new Map<string, { threadId: string; token: string; expiresAt: number }>();
  const state = {
    acquireLock: jest.fn(async (threadId: string, ttlMs: number) => {
      const existing = locks.get(threadId);
      if (existing && existing.expiresAt > Date.now()) return null;
      const lock = { threadId, token: `lock-${++nextToken}`, expiresAt: Date.now() + ttlMs };
      locks.set(threadId, lock);
      return lock;
    }),
    extendLock: jest.fn(
      async (lock: { threadId: string; token: string; expiresAt: number }, ttlMs: number) => {
        const existing = locks.get(lock.threadId);
        if (!existing || existing.token !== lock.token || existing.expiresAt <= Date.now()) {
          return false;
        }
        existing.expiresAt = Date.now() + ttlMs;
        return true;
      }
    ),
    releaseLock: jest.fn(async (lock: { threadId: string; token: string }) => {
      const existing = locks.get(lock.threadId);
      if (existing && existing.token === lock.token) locks.delete(lock.threadId);
    }),
    get: jest.fn(async () => null),
    set: jest.fn(async () => undefined),
    delete: jest.fn(async () => undefined),
  };
  return { state, locks };
}

describe('Linear installation cleanup ordering', () => {
  test('skips the adapter deletion when cleanup is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const deleteInstallation = jest.fn(async () => undefined);

    await deleteLinearAdapterInstallation(
      `workspace-aborted-${crypto.randomUUID()}`,
      { deleteInstallation },
      {
        context: { signal: controller.signal, deadlineMs: Date.now() },
      }
    );

    expect(deleteInstallation).not.toHaveBeenCalled();
  });

  test('cleanup remains pending until an aborted installation deletion settles', async () => {
    const organizationId = `workspace-settling-${crypto.randomUUID()}`;
    const { state } = createCleanupState();
    const deleting = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const deleteInstallation = jest.fn(async () => {
      started.resolve();
      await deleting.promise;
    });
    const controller = new AbortController();

    const cleanup = deleteLinearAdapterInstallation(
      organizationId,
      { deleteInstallation },
      {
        state: state as never,
        context: { signal: controller.signal, deadlineMs: Date.now() + 1_000 },
      }
    );
    await started.promise;
    controller.abort();

    await expect(isLinearInstallationCleanupPending(state as never, organizationId)).resolves.toBe(
      true
    );

    deleting.resolve();
    await cleanup;
    expect(deleteInstallation).toHaveBeenCalledTimes(1);
    expect(state.releaseLock).toHaveBeenCalledTimes(1);

    await expect(isLinearInstallationCleanupPending(state as never, organizationId)).resolves.toBe(
      false
    );
  });

  test('does not delete when the shared cleanup lease cannot be acquired', async () => {
    const organizationId = `workspace-lease-error-${crypto.randomUUID()}`;
    const { state } = createCleanupState();
    state.acquireLock.mockRejectedValueOnce(new Error('state store unavailable'));
    const deleteInstallation = jest.fn(async () => undefined);

    await expect(
      deleteLinearAdapterInstallation(
        organizationId,
        { deleteInstallation },
        {
          state: state as never,
          context: { signal: new AbortController().signal, deadlineMs: Date.now() + 1_000 },
        }
      )
    ).rejects.toThrow('state store unavailable');

    expect(deleteInstallation).not.toHaveBeenCalled();
  });

  test('cleanup pending check propagates lease store failures', async () => {
    const organizationId = `workspace-pending-error-${crypto.randomUUID()}`;
    const { state } = createCleanupState();
    state.acquireLock.mockRejectedValueOnce(new Error('state store unavailable'));

    await expect(
      isLinearInstallationCleanupPending(state as never, organizationId)
    ).rejects.toThrow('state store unavailable');
  });

  test('rejects a second cleanup while one holds the workspace lease', async () => {
    const organizationId = `workspace-overlap-${crypto.randomUUID()}`;
    const { state } = createCleanupState();
    const deleting = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const firstDelete = jest.fn(async () => {
      started.resolve();
      await deleting.promise;
    });
    const secondDelete = jest.fn(async () => undefined);

    const first = deleteLinearAdapterInstallation(
      organizationId,
      { deleteInstallation: firstDelete },
      {
        state: state as never,
        context: { signal: new AbortController().signal, deadlineMs: Date.now() + 1_000 },
      }
    );
    await started.promise;

    await expect(
      deleteLinearAdapterInstallation(
        organizationId,
        { deleteInstallation: secondDelete },
        {
          state: state as never,
          context: { signal: new AbortController().signal, deadlineMs: Date.now() + 1_000 },
        }
      )
    ).rejects.toThrow('Linear workspace cleanup is already in progress');
    expect(secondDelete).not.toHaveBeenCalled();

    deleting.resolve();
    await first;
  });

  test('renews the workspace lease while an installation deletion is still in flight', async () => {
    jest.useFakeTimers();
    try {
      const organizationId = `workspace-renew-${crypto.randomUUID()}`;
      const { state, locks } = createCleanupState();
      const deleting = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      const deleteInstallation = jest.fn(async () => {
        started.resolve();
        await deleting.promise;
      });

      const cleanup = deleteLinearAdapterInstallation(
        organizationId,
        { deleteInstallation },
        {
          state: state as never,
          context: { signal: new AbortController().signal, deadlineMs: Date.now() + 1_000 },
        }
      );
      await started.promise;

      await jest.advanceTimersByTimeAsync(35_000);
      expect(state.extendLock).toHaveBeenCalled();
      expect(locks.size).toBe(1);

      deleting.resolve();
      await cleanup;
      expect(locks.size).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('upsertLinearInstallation', () => {
  let user: User;
  let otherUser: User;
  const originalFetch = globalThis.fetch;
  const createdOrganizationIds: string[] = [];

  beforeAll(async () => {
    user = await insertTestUser({
      google_user_email: 'linear-upsert@example.com',
      google_user_name: 'Linear Upsert',
    });
    otherUser = await insertTestUser({
      google_user_email: 'linear-upsert-other@example.com',
      google_user_name: 'Linear Other',
    });
  });

  beforeEach(() => {
    // Stub revoke endpoint so revokeLinearToken doesn't hit the network.
    globalThis.fetch = (async () => new Response(null, { status: 200 })) as typeof fetch;
    jest.mocked(getDefaultAllowedModel).mockReset();
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    await db
      .delete(platform_integrations)
      .where(
        and(
          eq(platform_integrations.platform, PLATFORM.LINEAR),
          eq(platform_integrations.owned_by_user_id, user.id)
        )
      );
    await db
      .delete(platform_integrations)
      .where(
        and(
          eq(platform_integrations.platform, PLATFORM.LINEAR),
          eq(platform_integrations.owned_by_user_id, otherUser.id)
        )
      );
    if (createdOrganizationIds.length > 0) {
      await db
        .delete(platform_integrations)
        .where(
          and(
            eq(platform_integrations.platform, PLATFORM.LINEAR),
            inArray(platform_integrations.owned_by_organization_id, createdOrganizationIds)
          )
        );
      await db.delete(organizations).where(inArray(organizations.id, createdOrganizationIds));
      createdOrganizationIds.length = 0;
    }
  });

  test('inserts a new row when no existing installation', async () => {
    const { integration: result, previousWorkspace } = await upsertLinearInstallation({
      owner: { type: 'user', id: user.id },
      organizationId: 'workspace-a',
      organizationName: 'Workspace A',
      botUserId: 'bot-1',
    });

    expect(previousWorkspace).toBeNull();
    expect(result.platform_installation_id).toBe('workspace-a');
    expect(result.platform_account_login).toBe('Workspace A');
    expect(result.integration_status).toBe(INTEGRATION_STATUS.ACTIVE);
    expect(result.metadata).toEqual(
      expect.objectContaining({
        model_slug: DEFAULT_BOT_MODEL,
      })
    );
  });

  test('stores no model when the caller supplies null for the model', async () => {
    const { integration } = await upsertLinearInstallation(
      {
        owner: { type: 'user', id: user.id },
        organizationId: 'workspace-unsupplied-model',
        organizationName: 'Unsupplied Model Workspace',
        botUserId: 'bot-1',
      },
      { defaultModel: null }
    );

    expect(integration.metadata).not.toHaveProperty('model_slug');
  });

  test('uses the supplied transaction for installation ownership and updates', async () => {
    const rollback = new Error('Rollback test transaction');
    await expect(
      db.transaction(async tx => {
        const { integration: result } = await upsertLinearInstallation(
          {
            owner: { type: 'user', id: user.id },
            organizationId: 'workspace-transaction',
            organizationName: 'Transaction Workspace',
            botUserId: 'bot-1',
          },
          { defaultModel: 'test/default-model' },
          tx
        );
        const { integration: updated } = await upsertLinearInstallation(
          {
            owner: { type: 'user', id: user.id },
            organizationId: 'workspace-transaction',
            organizationName: 'Updated Transaction Workspace',
            botUserId: 'bot-2',
          },
          { defaultModel: 'test/replacement-model' },
          tx
        );
        expect(updated.id).toBe(result.id);
        expect(updated.metadata).toEqual(
          expect.objectContaining({ model_slug: 'test/default-model', bot_user_id: 'bot-2' })
        );
        await expect(
          upsertLinearInstallation(
            {
              owner: { type: 'user', id: otherUser.id },
              organizationId: 'workspace-transaction',
              organizationName: 'Transaction Workspace',
              botUserId: 'bot-3',
            },
            {},
            tx
          )
        ).rejects.toBeInstanceOf(LinearWorkspaceAlreadyConnectedError);
        throw rollback;
      })
    ).rejects.toBe(rollback);

    const integrations = await db
      .select()
      .from(platform_integrations)
      .where(
        and(
          eq(platform_integrations.platform, PLATFORM.LINEAR),
          eq(platform_integrations.owned_by_user_id, user.id)
        )
      );
    expect(integrations).toEqual([]);
  });

  test('maps a wrapped unique-constraint violation to the workspace conflict error', async () => {
    const database = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [],
          }),
        }),
      }),
      insert: () => ({
        values: () => ({
          returning: async () => {
            throw new Error('Failed query', {
              cause: {
                code: '23505',
                constraint: 'UQ_platform_integrations_linear_platform_inst',
              },
            });
          },
        }),
      }),
    } as unknown as typeof db;

    await expect(
      upsertLinearInstallation(
        {
          owner: { type: 'user', id: user.id },
          organizationId: 'workspace-wrapped-conflict',
          organizationName: 'Wrapped Workspace',
          botUserId: 'bot-1',
        },
        {},
        database
      )
    ).rejects.toBeInstanceOf(LinearWorkspaceAlreadyConnectedError);
  });

  test('rejects when another owner already holds the same Linear workspace', async () => {
    await upsertLinearInstallation({
      owner: { type: 'user', id: user.id },
      organizationId: 'workspace-shared',
      organizationName: 'Shared Workspace',
      botUserId: 'bot-1',
    });

    await expect(
      upsertLinearInstallation({
        owner: { type: 'user', id: otherUser.id },
        organizationId: 'workspace-shared',
        organizationName: 'Shared Workspace',
        botUserId: 'bot-2',
      })
    ).rejects.toBeInstanceOf(LinearWorkspaceAlreadyConnectedError);
  });

  test('reports the replaced workspace for the caller to retire after commit', async () => {
    await upsertLinearInstallation({
      owner: { type: 'user', id: user.id },
      organizationId: 'workspace-a',
      organizationName: 'Workspace A',
      botUserId: 'bot-1',
    });

    const accessTokenCalls: string[] = [];
    const deleteInstallationCalls: string[] = [];
    const deleteIdentityCacheCalls: string[] = [];

    const { previousWorkspace } = await upsertLinearInstallation(
      {
        owner: { type: 'user', id: user.id },
        organizationId: 'workspace-b',
        organizationName: 'Workspace B',
        botUserId: 'bot-2',
      },
      {
        getChatSdkAccessToken: async (orgId: string) => {
          accessTokenCalls.push(orgId);
          return 'old-token';
        },
      }
    );

    // The write itself performs no retirement: the caller decides when.
    expect(accessTokenCalls).toEqual(['workspace-a']);
    expect(deleteInstallationCalls).toEqual([]);
    expect(deleteIdentityCacheCalls).toEqual([]);

    expect(previousWorkspace).toEqual({ organizationId: 'workspace-a', accessToken: 'old-token' });
    if (!previousWorkspace) throw new Error('expected a replaced workspace');

    await retirePreviousLinearWorkspace(previousWorkspace, {
      deleteChatSdkInstallation: async (orgId: string) => {
        deleteInstallationCalls.push(orgId);
      },
      deleteChatSdkIdentityCache: async (orgId: string) => {
        deleteIdentityCacheCalls.push(orgId);
      },
    });

    expect(deleteInstallationCalls).toEqual(['workspace-a']);
    expect(deleteIdentityCacheCalls).toEqual(['workspace-a']);

    const [row] = await db
      .select()
      .from(platform_integrations)
      .where(
        and(
          eq(platform_integrations.platform, PLATFORM.LINEAR),
          eq(platform_integrations.owned_by_user_id, user.id)
        )
      );
    expect(row.platform_installation_id).toBe('workspace-b');
    expect(row.platform_account_login).toBe('Workspace B');
  });

  test('retiring the replaced workspace survives a failed cleanup callback', async () => {
    await retirePreviousLinearWorkspace(
      { organizationId: 'workspace-gone', accessToken: null },
      {
        deleteChatSdkInstallation: async () => {
          throw new Error('store unreachable');
        },
        deleteChatSdkIdentityCache: async () => undefined,
      }
    );
  });

  test('retirement leaves a workspace that another owner records alone', async () => {
    await upsertLinearInstallation({
      owner: { type: 'user', id: user.id },
      organizationId: 'workspace-left-by-owner',
      organizationName: 'Workspace Left By Owner',
      botUserId: 'bot-1',
    });

    const { previousWorkspace } = await upsertLinearInstallation(
      {
        owner: { type: 'user', id: user.id },
        organizationId: 'workspace-new-owner-target',
        organizationName: 'Workspace New Owner Target',
        botUserId: 'bot-1',
      },
      { getChatSdkAccessToken: async () => 'old-token' }
    );
    if (!previousWorkspace) throw new Error('expected a replaced workspace');

    await upsertLinearInstallation({
      owner: { type: 'user', id: otherUser.id },
      organizationId: 'workspace-left-by-owner',
      organizationName: 'Workspace Left By Owner',
      botUserId: 'bot-2',
    });

    const fetchSpy = jest.fn(async () => new Response(null, { status: 200 }));
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    const deletedInstallations: string[] = [];
    const deletedIdentityCaches: string[] = [];

    await retirePreviousLinearWorkspace(previousWorkspace, {
      deleteChatSdkInstallation: async id => {
        deletedInstallations.push(id);
      },
      deleteChatSdkIdentityCache: async id => {
        deletedIdentityCaches.push(id);
      },
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(deletedInstallations).toEqual([]);
    expect(deletedIdentityCaches).toEqual([]);
    const [row] = await db
      .select()
      .from(platform_integrations)
      .where(
        and(
          eq(platform_integrations.platform, PLATFORM.LINEAR),
          eq(platform_integrations.owned_by_user_id, otherUser.id)
        )
      );
    expect(row?.platform_installation_id).toBe('workspace-left-by-owner');
    expect(row?.integration_status).toBe(INTEGRATION_STATUS.ACTIVE);
  });

  test('retirement leaves a workspace that its previous owner reconnected alone', async () => {
    await upsertLinearInstallation({
      owner: { type: 'user', id: user.id },
      organizationId: 'workspace-reconnected',
      organizationName: 'Workspace Reconnected',
      botUserId: 'bot-1',
    });

    const { previousWorkspace } = await upsertLinearInstallation(
      {
        owner: { type: 'user', id: user.id },
        organizationId: 'workspace-temporary',
        organizationName: 'Workspace Temporary',
        botUserId: 'bot-1',
      },
      { getChatSdkAccessToken: async () => 'old-token' }
    );
    if (!previousWorkspace) throw new Error('expected a replaced workspace');

    await upsertLinearInstallation({
      owner: { type: 'user', id: user.id },
      organizationId: 'workspace-reconnected',
      organizationName: 'Workspace Reconnected',
      botUserId: 'bot-1',
    });

    const fetchSpy = jest.fn(async () => new Response(null, { status: 200 }));
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    const deletedInstallations: string[] = [];

    await retirePreviousLinearWorkspace(previousWorkspace, {
      deleteChatSdkInstallation: async id => {
        deletedInstallations.push(id);
      },
      deleteChatSdkIdentityCache: async () => undefined,
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(deletedInstallations).toEqual([]);
  });

  test('retirement holds the workspace lock until cleanup finishes', async () => {
    const workspaceId = `workspace-lock-${crypto.randomUUID()}`;
    let signalCleanupEntered!: () => void;
    const cleanupEntered = new Promise<void>(resolve => {
      signalCleanupEntered = resolve;
    });
    let releaseCleanup!: () => void;
    const cleanupGate = new Promise<void>(resolve => {
      releaseCleanup = resolve;
    });

    const retirement = retirePreviousLinearWorkspace(
      { organizationId: workspaceId, accessToken: null },
      {
        deleteChatSdkInstallation: async () => {
          signalCleanupEntered();
          await cleanupGate;
        },
        deleteChatSdkIdentityCache: async () => undefined,
      }
    );

    await cleanupEntered;

    let connectEntered = false;
    const connect = withWorkspaceInstallationLock(
      PLATFORM.LINEAR,
      { type: 'user', id: otherUser.id },
      workspaceId,
      async tx => {
        connectEntered = true;
        return await upsertLinearInstallation(
          {
            owner: { type: 'user', id: otherUser.id },
            organizationId: workspaceId,
            organizationName: 'Workspace Locked',
            botUserId: 'bot-2',
          },
          {},
          tx
        );
      }
    );

    await new Promise(resolve => setTimeout(resolve, 100));
    const enteredWhileLocked = connectEntered;

    releaseCleanup();
    await retirement;
    const { integration } = await connect;

    expect(enteredWhileLocked).toBe(false);
    expect(connectEntered).toBe(true);
    expect(integration.platform_installation_id).toBe(workspaceId);
    expect(integration.integration_status).toBe(INTEGRATION_STATUS.ACTIVE);
  });

  test('retirement bounds token revocation and cleanup below the workspace lock wait', async () => {
    const timeoutSpy = jest.spyOn(AbortSignal, 'timeout');
    const fetchSpy = jest.fn(
      async (_input: string | URL | Request, _init?: RequestInit): Promise<Response> =>
        new Response(null, { status: 200 })
    );
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    await retirePreviousLinearWorkspace({
      organizationId: `workspace-revoke-${crypto.randomUUID()}`,
      accessToken: 'old-token',
    });

    expect(timeoutSpy).toHaveBeenCalledWith(LINEAR_RETIRE_REVOKE_TIMEOUT_MS);
    expect(fetchSpy.mock.calls[0]?.[1]?.signal).toBe(timeoutSpy.mock.results[0]?.value);
    expect(LINEAR_RETIRE_REVOKE_TIMEOUT_MS).toBeLessThanOrEqual(LINEAR_RETIRE_CLEANUP_TIMEOUT_MS);
    expect(
      INSTALLATION_SERVER_LOCK_STATEMENT_TIMEOUT_MS + LINEAR_RETIRE_CLEANUP_TIMEOUT_MS
    ).toBeLessThan(INSTALLATION_LOCK_WAIT_MS);
    timeoutSpy.mockRestore();
  });

  test('retirement stops Chat SDK cleanup at its deadline and skips later cleanup steps', async () => {
    jest.useFakeTimers();
    try {
      let cleanupStarted: () => void = () => {};
      const started = new Promise<void>(resolve => {
        cleanupStarted = resolve;
      });
      let capturedContext: LinearCleanupContext | undefined;
      const deleteChatSdkIdentityCache = jest.fn(async () => undefined);

      const retirement = retirePreviousLinearWorkspace(
        { organizationId: `workspace-cleanup-${crypto.randomUUID()}`, accessToken: null },
        {
          deleteChatSdkInstallation: async (_organizationId, context) => {
            capturedContext = context;
            cleanupStarted();
            await new Promise<void>(() => {});
          },
          deleteChatSdkIdentityCache,
        }
      );

      await started;
      expect(capturedContext?.signal.aborted).toBe(false);
      expect(capturedContext?.deadlineMs).toEqual(expect.any(Number));

      await jest.advanceTimersByTimeAsync(LINEAR_RETIRE_CLEANUP_TIMEOUT_MS);
      await retirement;

      expect(capturedContext?.signal.aborted).toBe(true);
      expect(deleteChatSdkIdentityCache).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  test('retirement bounds identity cache cleanup at the same deadline', async () => {
    jest.useFakeTimers();
    try {
      let cleanupStarted: () => void = () => {};
      const started = new Promise<void>(resolve => {
        cleanupStarted = resolve;
      });
      let capturedContext: LinearCleanupContext | undefined;
      const deleteChatSdkInstallation = jest.fn(async () => undefined);

      const retirement = retirePreviousLinearWorkspace(
        { organizationId: `workspace-identity-cleanup-${crypto.randomUUID()}`, accessToken: null },
        {
          deleteChatSdkInstallation,
          deleteChatSdkIdentityCache: async (_organizationId, context) => {
            capturedContext = context;
            cleanupStarted();
            await new Promise<void>(() => {});
          },
        }
      );

      await started;
      expect(deleteChatSdkInstallation).toHaveBeenCalledTimes(1);
      expect(capturedContext?.signal.aborted).toBe(false);

      await jest.advanceTimersByTimeAsync(LINEAR_RETIRE_CLEANUP_TIMEOUT_MS);
      await retirement;

      expect(capturedContext?.signal.aborted).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  test('reinstalling onto the same workspace reports no replaced workspace', async () => {
    await upsertLinearInstallation({
      owner: { type: 'user', id: user.id },
      organizationId: 'workspace-a',
      organizationName: 'Workspace A',
      botUserId: 'bot-1',
    });

    const calls: string[] = [];

    const { previousWorkspace } = await upsertLinearInstallation(
      {
        owner: { type: 'user', id: user.id },
        organizationId: 'workspace-a',
        organizationName: 'Workspace A Renamed',
        botUserId: 'bot-1',
      },
      {
        getChatSdkAccessToken: async (orgId: string) => {
          calls.push(orgId);
          return null;
        },
      }
    );

    expect(calls).toEqual([]);
    expect(previousWorkspace).toBeNull();
  });
  test('clears the lifecycle marker when the owner re-authorizes a workspace', async () => {
    const [suspended] = await db
      .insert(platform_integrations)
      .values({
        owned_by_user_id: user.id,
        platform: PLATFORM.LINEAR,
        integration_type: 'oauth',
        platform_installation_id: null,
        platform_account_id: 'workspace-recover',
        platform_account_login: 'Recovery Workspace',
        scopes: [],
        integration_status: INTEGRATION_STATUS.SUSPENDED,
        suspended_at: new Date().toISOString(),
        suspended_by: 'workspace_detach',
      })
      .returning();

    const { integration: result } = await upsertLinearInstallation({
      owner: { type: 'user', id: user.id },
      organizationId: 'workspace-recover',
      organizationName: 'Recovery Workspace',
      botUserId: 'bot-recovered',
    });

    expect(result.id).toBe(suspended.id);
    expect(result).toMatchObject({
      integration_status: INTEGRATION_STATUS.ACTIVE,
      suspended_at: null,
      suspended_by: null,
      platform_installation_id: 'workspace-recover',
    });
  });

  test('stores no model for an organization installation when the resolver returns no model', async () => {
    const [organization] = await db
      .insert(organizations)
      .values({ name: `Linear Model Org ${crypto.randomUUID()}` })
      .returning();
    createdOrganizationIds.push(organization.id);

    jest.mocked(getDefaultAllowedModel).mockResolvedValue(null);

    const { integration: result } = await upsertLinearInstallation({
      owner: { type: 'org', id: organization.id },
      organizationId: `workspace-org-blocked-${crypto.randomUUID()}`,
      organizationName: 'Workspace Org',
      botUserId: 'bot-1',
    });

    expect(result.metadata).not.toHaveProperty('model_slug');
  });

  test('stores the allowed model for an organization installation', async () => {
    const [organization] = await db
      .insert(organizations)
      .values({ name: `Linear Model Org ${crypto.randomUUID()}` })
      .returning();
    createdOrganizationIds.push(organization.id);

    jest.mocked(getDefaultAllowedModel).mockResolvedValue('test/allowed-model');

    const { integration: result } = await upsertLinearInstallation({
      owner: { type: 'org', id: organization.id },
      organizationId: `workspace-org-allowed-${crypto.randomUUID()}`,
      organizationName: 'Workspace Org',
      botUserId: 'bot-1',
    });

    expect(result.metadata).toMatchObject({ model_slug: 'test/allowed-model' });
  });
});
