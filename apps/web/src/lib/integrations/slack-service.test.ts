process.env.NEXTAUTH_SECRET ||= 'test-nextauth-secret';

const mockLimit = jest.fn();
const mockUpdateSet = jest.fn();
const mockUpdateWhere = jest.fn();
const mockUpdateReturning = jest.fn();
const mockDeleteWhere = jest.fn();
const mockDeleteReturning = jest.fn();
const mockInsertValues = jest.fn();
const mockInsertReturning = jest.fn();
const mockAuthRevoke = jest.fn();
const mockAuthTest = jest.fn();
const mockPostMessage = jest.fn();
const mockAddReaction = jest.fn();
const mockRemoveReaction = jest.fn();
const mockTxExecute = jest.fn();
const mockTransaction = jest.fn();

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    select: jest.fn(() => ({
      from: jest.fn(() => ({
        where: jest.fn(() => ({
          orderBy: jest.fn(() => ({ limit: mockLimit })),
          limit: mockLimit,
        })),
      })),
    })),
    delete: jest.fn(() => ({
      where: mockDeleteWhere,
    })),
    update: jest.fn(() => ({
      set: mockUpdateSet,
    })),
    insert: jest.fn(() => ({
      values: mockInsertValues,
    })),
    // Accessed lazily: jest.mock factories hoist above the const declarations.
    get transaction() {
      return mockTransaction;
    },
  },
}));

jest.mock('@slack/web-api', () => ({
  ...jest.requireActual<typeof SlackWebApi>('@slack/web-api'),
  WebClient: jest.fn(() => ({
    auth: {
      revoke: mockAuthRevoke,
      test: mockAuthTest,
    },
    chat: { postMessage: mockPostMessage },
    reactions: { add: mockAddReaction, remove: mockRemoveReaction },
  })),
}));

const mockSealSlackCredential = jest.fn();
const mockWriteSealedSlackCredential = jest.fn();
const mockGetSlackCredentialByIntegrationId = jest.fn();
const mockDecryptSlackBotToken = jest.fn();
jest.mock('@/lib/integrations/platforms/slack/credential-store', () => ({
  sealSlackCredential: (...args: unknown[]) => mockSealSlackCredential(...args),
  writeSealedSlackCredential: (...args: unknown[]) => mockWriteSealedSlackCredential(...args),
  getSlackCredentialByIntegrationId: (...args: unknown[]) =>
    mockGetSlackCredentialByIntegrationId(...args),
  decryptSlackBotToken: (...args: unknown[]) => mockDecryptSlackBotToken(...args),
}));

const mockGetDefaultAllowedModel = jest.fn();
jest.mock('@/lib/slack-bot/model-allow-list', () => ({
  getDefaultAllowedModel: (...args: unknown[]) => mockGetDefaultAllowedModel(...args),
}));

const mockCaptureException = jest.fn();
jest.mock('@sentry/nextjs', () => ({
  captureException: (...args: unknown[]) => mockCaptureException(...args),
}));

const { WebClient: MockWebClient } = jest.requireMock<{ WebClient: jest.Mock }>('@slack/web-api');

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { Owner } from '@/lib/integrations/core/types';
import type { SlackInstallation } from '@chat-adapter/slack';
import type * as SlackWebApi from '@slack/web-api';
import type { PlatformIntegration } from '@kilocode/db/schema';
import { StaleCredentialSealError } from '@/lib/gcp/kms-envelope';
import {
  SLACK_DISCONNECT_NEEDS_SUPPORT_MESSAGE,
  SLACK_DISCONNECT_UNCONFIRMED_MESSAGE,
} from '@kilocode/app-shared/integrations-errors';
import { DEFAULT_BOT_MODEL } from '@/lib/bot/constants';
import { SlackCredentialDecryptionError } from '@/lib/integrations/platforms/slack/credential-encryption';
import {
  SlackCredentialKeysetError,
  SlackCredentialKeysetReadError,
} from '@/lib/integrations/platforms/slack/credential-keyset';
import {
  INSTALLATION_LOCK_WAIT_MS,
  INSTALLATION_SERVER_LOCK_STATEMENT_TIMEOUT_MS,
} from '@/lib/integrations/oauth/workspace-installation-lock';
import {
  addSlackReactionByAccessToken,
  clearSlackBotTokenCache,
  deleteInstallationByTeamId,
  deleteSlackAdapterInstallation,
  ensureSlackAdapterInstallation,
  getMissingSlackScopes,
  getSlackBotToken,
  invalidateSlackBotTokenCache,
  postSlackMessageByAccessToken,
  readSlackBotToken,
  reconcileSlackAdapterInstallation,
  removeDbRowOnly,
  removeSlackReactionByAccessToken,
  revokeSlackToken,
  SLACK_BOT_TOKEN_CACHE_MAX_ENTRIES,
  SLACK_BOT_TOKEN_CACHE_TTL_MS,
  SlackWorkspaceAlreadyConnectedError,
  SlackWorkspaceRebindNotAllowedError,
  SLACK_SCOPES,
  SLACK_UNINSTALL_CLEANUP_TIMEOUT_MS,
  testConnection,
  uninstallApp,
  upsertSlackInstallation,
  type SlackAdapterStoredInstallation,
  type SlackCleanupContext,
} from './slack-service';

const owner = { type: 'user', id: 'user-1' } satisfies Owner;
const orgOwner = { type: 'org', id: 'org-1' } satisfies Owner;

const pgDialect = new PgDialect();

/** Rendered advisory-lock statements, including the lock keys bound as params. */
function advisoryLockTexts(): string[] {
  return mockTxExecute.mock.calls
    .map(([statement]) => pgDialect.sqlToQuery(statement as SQL))
    .filter(({ sql }) => sql.includes('pg_advisory_xact_lock'))
    .map(({ sql, params }) => `${sql} ${params.map(String).join(' ')}`);
}

// The revoke path reports failures on purpose; no test may inherit that call count.
afterEach(() => {
  mockCaptureException.mockReset();
  clearSlackBotTokenCache();
});

beforeEach(() => {
  // The locked installation writes and adapter syncs open a transaction and
  // execute the advisory-lock SET/SELECT statements before their callback.
  mockTxExecute.mockClear();
  mockTransaction.mockImplementation(
    async (fn: (tx: Record<string, unknown>) => Promise<unknown>) =>
      fn({
        execute: mockTxExecute,
        delete: () => ({ where: mockDeleteWhere }),
        update: () => ({ set: mockUpdateSet }),
        insert: () => ({ values: mockInsertValues }),
        select: () => ({
          from: () => ({
            where: () => ({
              orderBy: () => ({ limit: mockLimit }),
              limit: mockLimit,
            }),
          }),
        }),
      })
  );
});

function buildSlackIntegration(overrides: Record<string, unknown> = {}) {
  return {
    id: 'integration-1',
    integration_status: 'active',
    suspended_at: null,
    metadata: { access_token: 'xoxb-token' },
    platform_installation_id: 'T123',
    platform_account_id: 'T123',
    owned_by_user_id: owner.id,
    owned_by_organization_id: null,
    ...overrides,
  };
}

describe('slack-service uninstallApp', () => {
  beforeEach(() => {
    mockLimit.mockReset();
    mockUpdateSet.mockReset();
    mockUpdateWhere.mockReset();
    mockUpdateReturning.mockReset();
    mockDeleteWhere.mockReset();
    mockAuthRevoke.mockReset();
    mockGetSlackCredentialByIntegrationId.mockReset();
    mockDecryptSlackBotToken.mockReset();
    mockAuthRevoke.mockResolvedValue({ ok: true });
    mockGetSlackCredentialByIntegrationId.mockResolvedValue({ id: 'credential-1' });
    mockDecryptSlackBotToken.mockReturnValue('xoxb-token');
    mockUpdateSet.mockReturnValue({ where: mockUpdateWhere });
    mockUpdateWhere.mockReturnValue({ returning: mockUpdateReturning });
    mockUpdateReturning.mockResolvedValue([buildSlackIntegration()]);
    mockDeleteWhere.mockResolvedValue(undefined);
  });

  it('deletes Chat SDK Slack state before removing the platform integration row', async () => {
    mockLimit.mockResolvedValue([buildSlackIntegration()]);
    const deleteChatSdkInstallation = jest.fn(async (_teamId: string): Promise<void> => {});
    const deleteChatSdkIdentityCache = jest.fn(async (_teamId: string): Promise<void> => {});

    await expect(
      uninstallApp(owner, { deleteChatSdkInstallation, deleteChatSdkIdentityCache })
    ).resolves.toEqual({
      success: true,
    });

    expect(deleteChatSdkInstallation).toHaveBeenCalledWith('T123', expect.any(Object));
    expect(deleteChatSdkIdentityCache).toHaveBeenCalledWith('T123', expect.any(Object));
    expect(mockDeleteWhere).toHaveBeenCalledTimes(1);
    expect(deleteChatSdkInstallation.mock.invocationCallOrder[0]).toBeLessThan(
      deleteChatSdkIdentityCache.mock.invocationCallOrder[0]
    );
    expect(deleteChatSdkIdentityCache.mock.invocationCallOrder[0]).toBeLessThan(
      mockDeleteWhere.mock.invocationCallOrder[0]
    );
  });

  it('does not remove the platform integration row when Chat SDK installation cleanup fails', async () => {
    mockLimit.mockResolvedValue([buildSlackIntegration()]);
    const deleteChatSdkInstallation = jest.fn(async (_teamId: string): Promise<void> => {
      throw new Error('redis unavailable');
    });

    await expect(uninstallApp(owner, { deleteChatSdkInstallation })).rejects.toThrow(
      'redis unavailable'
    );

    expect(mockDeleteWhere).not.toHaveBeenCalled();
  });

  it('does not remove the platform integration row when Chat SDK identity cleanup fails', async () => {
    mockLimit.mockResolvedValue([buildSlackIntegration()]);
    const deleteChatSdkInstallation = jest.fn(async (_teamId: string): Promise<void> => {});
    const deleteChatSdkIdentityCache = jest.fn(async (_teamId: string): Promise<void> => {
      throw new Error('redis unavailable');
    });

    await expect(
      uninstallApp(owner, { deleteChatSdkInstallation, deleteChatSdkIdentityCache })
    ).rejects.toThrow('redis unavailable');

    expect(deleteChatSdkInstallation).toHaveBeenCalledWith('T123', expect.any(Object));
    expect(mockDeleteWhere).not.toHaveBeenCalled();
  });

  it('keeps the locked disconnect worst case below the lock wait', () => {
    // The locked section runs two statements at the server statement budget
    // (the re-read and the delete) plus the bounded external cleanup.
    expect(
      2 * INSTALLATION_SERVER_LOCK_STATEMENT_TIMEOUT_MS + SLACK_UNINSTALL_CLEANUP_TIMEOUT_MS
    ).toBeLessThan(INSTALLATION_LOCK_WAIT_MS);
  });

  it('bounds Chat SDK cleanup inside the locked disconnect section and aborts it', async () => {
    jest.useFakeTimers();
    try {
      mockLimit.mockResolvedValue([buildSlackIntegration()]);
      let cleanupStarted: () => void = () => {};
      const started = new Promise<void>(resolve => {
        cleanupStarted = resolve;
      });
      let capturedContext: SlackCleanupContext | undefined;
      const deleteChatSdkInstallation = jest.fn(
        async (_teamId: string, context?: SlackCleanupContext): Promise<void> => {
          capturedContext = context;
          cleanupStarted();
          await new Promise<void>(() => {});
        }
      );

      const pending = uninstallApp(owner, { deleteChatSdkInstallation });
      const outcome = pending.then(
        () => {
          throw new Error('expected cleanup to time out');
        },
        (error: Error) => error
      );
      await started;
      expect(capturedContext?.signal.aborted).toBe(false);
      await jest.advanceTimersByTimeAsync(SLACK_UNINSTALL_CLEANUP_TIMEOUT_MS);
      const error = await outcome;

      expect(error.message).toBe('Slack Chat SDK cleanup exceeded its time budget');
      expect(capturedContext?.signal.aborted).toBe(true);
      expect(capturedContext?.deadlineMs).toEqual(expect.any(Number));
      expect(mockDeleteWhere).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('falls back to the platform account ID for older rows without an installation ID', async () => {
    mockLimit.mockResolvedValue([
      buildSlackIntegration({ platform_installation_id: null, platform_account_id: 'T456' }),
    ]);
    const deleteChatSdkInstallation = jest.fn(async (_teamId: string): Promise<void> => {});

    await uninstallApp(owner, { deleteChatSdkInstallation });

    expect(deleteChatSdkInstallation).toHaveBeenCalledWith('T456', expect.any(Object));
    expect(mockDeleteWhere).toHaveBeenCalledTimes(1);
  });

  it('revokes the credential-store token for an active integration', async () => {
    mockLimit.mockResolvedValue([buildSlackIntegration()]);

    await expect(uninstallApp(owner)).resolves.toEqual({ success: true });

    expect(mockGetSlackCredentialByIntegrationId).toHaveBeenCalledWith('integration-1');
    expect(mockDecryptSlackBotToken).toHaveBeenCalledWith({ id: 'credential-1' }, owner);
    expect(mockAuthRevoke).toHaveBeenCalledTimes(1);
    expect(mockDeleteWhere).toHaveBeenCalledTimes(1);
  });

  it('disconnects suspended integrations without deleting shared Slack installation state', async () => {
    mockLimit.mockResolvedValue([
      buildSlackIntegration({
        integration_status: 'suspended',
        platform_installation_id: null,
        platform_account_id: 'T456',
      }),
    ]);
    const deleteChatSdkInstallation = jest.fn(async (_teamId: string): Promise<void> => {});
    const deleteChatSdkIdentityCache = jest.fn(async (_teamId: string): Promise<void> => {});

    await expect(
      uninstallApp(owner, { deleteChatSdkInstallation, deleteChatSdkIdentityCache })
    ).resolves.toEqual({ success: true });

    expect(mockAuthRevoke).not.toHaveBeenCalled();
    expect(deleteChatSdkInstallation).not.toHaveBeenCalled();
    expect(deleteChatSdkIdentityCache).not.toHaveBeenCalled();
    expect(mockGetSlackCredentialByIntegrationId).not.toHaveBeenCalled();
    expect(mockDecryptSlackBotToken).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();
    expect(mockDeleteWhere).toHaveBeenCalledTimes(1);
  });

  it('removes the platform integration row when Slack reports the token already invalid', async () => {
    mockLimit.mockResolvedValue([buildSlackIntegration()]);
    mockAuthRevoke.mockRejectedValue({
      code: 'slack_webapi_platform_error',
      data: { ok: false, error: 'invalid_auth' },
    });

    await expect(uninstallApp(owner)).resolves.toEqual({ success: true });

    expect(mockAuthRevoke).toHaveBeenCalledTimes(1);
    expect(mockDeleteWhere).toHaveBeenCalledTimes(1);
  });

  it('keeps the platform integration row when the Slack revoke request is rate limited', async () => {
    mockLimit.mockResolvedValue([buildSlackIntegration()]);
    mockAuthRevoke.mockRejectedValue({ code: 'slack_webapi_rate_limited_error', retryAfter: 30 });
    const deleteChatSdkInstallation = jest.fn(async (_teamId: string): Promise<void> => {});
    const deleteChatSdkIdentityCache = jest.fn(async (_teamId: string): Promise<void> => {});

    await expect(
      uninstallApp(owner, { deleteChatSdkInstallation, deleteChatSdkIdentityCache })
    ).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: SLACK_DISCONNECT_UNCONFIRMED_MESSAGE,
    });

    expect(mockDeleteWhere).not.toHaveBeenCalled();
    expect(deleteChatSdkInstallation).not.toHaveBeenCalled();
    expect(deleteChatSdkIdentityCache).not.toHaveBeenCalled();
  });

  it('keeps the platform integration row when a platform error is not a terminal token code', async () => {
    mockLimit.mockResolvedValue([buildSlackIntegration()]);
    mockAuthRevoke.mockRejectedValue({
      code: 'slack_webapi_platform_error',
      data: { ok: false, error: 'something_else' },
    });
    const deleteChatSdkInstallation = jest.fn(async (_teamId: string): Promise<void> => {});
    const deleteChatSdkIdentityCache = jest.fn(async (_teamId: string): Promise<void> => {});

    await expect(
      uninstallApp(owner, { deleteChatSdkInstallation, deleteChatSdkIdentityCache })
    ).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: SLACK_DISCONNECT_UNCONFIRMED_MESSAGE,
    });

    expect(mockDeleteWhere).not.toHaveBeenCalled();
    expect(deleteChatSdkInstallation).not.toHaveBeenCalled();
    expect(deleteChatSdkIdentityCache).not.toHaveBeenCalled();
  });

  it.each([
    ['unavailable', new SlackCredentialKeysetReadError(), SLACK_DISCONNECT_UNCONFIRMED_MESSAGE],
    ['unusable', new SlackCredentialKeysetError(), SLACK_DISCONNECT_NEEDS_SUPPORT_MESSAGE],
  ] as const)(
    'keeps all Slack installation state when the keyset is %s',
    async (_label, error, message) => {
      mockLimit.mockResolvedValue([buildSlackIntegration()]);
      mockDecryptSlackBotToken.mockRejectedValue(error);
      const deleteChatSdkInstallation = jest.fn(async (_teamId: string): Promise<void> => {});
      const deleteChatSdkIdentityCache = jest.fn(async (_teamId: string): Promise<void> => {});
      MockWebClient.mockClear();

      await expect(
        uninstallApp(owner, { deleteChatSdkInstallation, deleteChatSdkIdentityCache })
      ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE', message });

      expect(MockWebClient).not.toHaveBeenCalled();
      expect(mockAuthRevoke).not.toHaveBeenCalled();
      expect(mockDeleteWhere).not.toHaveBeenCalled();
      expect(deleteChatSdkInstallation).not.toHaveBeenCalled();
      expect(deleteChatSdkIdentityCache).not.toHaveBeenCalled();
    }
  );

  it('keeps the platform integration row when the stored credential cannot be read', async () => {
    mockLimit.mockResolvedValue([buildSlackIntegration()]);
    mockGetSlackCredentialByIntegrationId.mockRejectedValue(new Error('database is down'));
    const deleteChatSdkInstallation = jest.fn(async (_teamId: string): Promise<void> => {});
    const deleteChatSdkIdentityCache = jest.fn(async (_teamId: string): Promise<void> => {});

    await expect(
      uninstallApp(owner, { deleteChatSdkInstallation, deleteChatSdkIdentityCache })
    ).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: SLACK_DISCONNECT_UNCONFIRMED_MESSAGE,
    });

    expect(mockAuthRevoke).not.toHaveBeenCalled();
    expect(mockDeleteWhere).not.toHaveBeenCalled();
    expect(deleteChatSdkInstallation).not.toHaveBeenCalled();
    expect(deleteChatSdkIdentityCache).not.toHaveBeenCalled();
  });

  it('keeps the platform integration row when the stored credential cannot be decrypted', async () => {
    mockLimit.mockResolvedValue([buildSlackIntegration()]);
    mockDecryptSlackBotToken.mockImplementation(() => {
      throw new SlackCredentialDecryptionError('access');
    });
    const deleteChatSdkInstallation = jest.fn(async (_teamId: string): Promise<void> => {});
    const deleteChatSdkIdentityCache = jest.fn(async (_teamId: string): Promise<void> => {});

    await expect(
      uninstallApp(owner, { deleteChatSdkInstallation, deleteChatSdkIdentityCache })
    ).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: SLACK_DISCONNECT_NEEDS_SUPPORT_MESSAGE,
    });

    expect(mockAuthRevoke).not.toHaveBeenCalled();
    expect(mockDeleteWhere).not.toHaveBeenCalled();
    expect(deleteChatSdkInstallation).not.toHaveBeenCalled();
    expect(deleteChatSdkIdentityCache).not.toHaveBeenCalled();
  });

  it('re-acquires the lock on the workspace the row moved to before Chat SDK cleanup', async () => {
    mockLimit
      .mockResolvedValueOnce([buildSlackIntegration()])
      .mockResolvedValueOnce([
        buildSlackIntegration({ platform_installation_id: 'T456', platform_account_id: 'T456' }),
      ])
      .mockResolvedValueOnce([
        buildSlackIntegration({ platform_installation_id: 'T456', platform_account_id: 'T456' }),
      ]);
    mockTxExecute.mockClear();
    const deleteChatSdkInstallation = jest.fn(async (_teamId: string): Promise<void> => {});

    await uninstallApp(owner, { deleteChatSdkInstallation });

    expect(deleteChatSdkInstallation).toHaveBeenCalledWith('T456', expect.any(Object));
    expect(deleteChatSdkInstallation).not.toHaveBeenCalledWith('T123', expect.anything());

    const locks = advisoryLockTexts();
    expect(locks).toHaveLength(4);
    expect(locks[0]).toContain(`integration-installation-owner:slack:user:${owner.id}`);
    expect(locks[1]).toContain('integration-installation:slack:T123');
    expect(locks[2]).toContain(`integration-installation-owner:slack:user:${owner.id}`);
    expect(locks[3]).toContain('integration-installation:slack:T456');
    const t456Lock = mockTxExecute.mock.calls.findIndex(([statement]) =>
      pgDialect
        .sqlToQuery(statement as SQL)
        .params.some(param => String(param).includes('integration-installation:slack:T456'))
    );
    expect(mockTxExecute.mock.invocationCallOrder[t456Lock]).toBeLessThan(
      deleteChatSdkInstallation.mock.invocationCallOrder[0]!
    );
  });

  it('reports a retryable error when the workspace keeps moving during disconnect', async () => {
    mockLimit
      .mockResolvedValueOnce([buildSlackIntegration()])
      .mockResolvedValueOnce([
        buildSlackIntegration({ platform_installation_id: 'T456', platform_account_id: 'T456' }),
      ])
      .mockResolvedValueOnce([
        buildSlackIntegration({ platform_installation_id: 'T789', platform_account_id: 'T789' }),
      ])
      .mockResolvedValueOnce([
        buildSlackIntegration({ platform_installation_id: 'T456', platform_account_id: 'T456' }),
      ]);
    const deleteChatSdkInstallation = jest.fn(async (_teamId: string): Promise<void> => {});

    await expect(uninstallApp(owner, { deleteChatSdkInstallation })).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
    expect(deleteChatSdkInstallation).not.toHaveBeenCalled();
    expect(mockDeleteWhere).not.toHaveBeenCalled();
  });

  it('skips Chat SDK cleanup when the row re-read inside the lock is suspended', async () => {
    mockLimit
      .mockResolvedValueOnce([buildSlackIntegration()])
      .mockResolvedValueOnce([buildSlackIntegration({ suspended_at: '2026-10-20T00:00:00.000Z' })]);
    const deleteChatSdkInstallation = jest.fn(async (_teamId: string): Promise<void> => {});

    await uninstallApp(owner, { deleteChatSdkInstallation });

    expect(deleteChatSdkInstallation).not.toHaveBeenCalled();
    expect(mockDeleteWhere).toHaveBeenCalledTimes(1);
  });

  it('keeps the platform integration row when the row has no exclusive owner', async () => {
    mockLimit.mockResolvedValue([
      buildSlackIntegration({ owned_by_user_id: null, owned_by_organization_id: null }),
    ]);
    const deleteChatSdkInstallation = jest.fn(async (_teamId: string): Promise<void> => {});
    const deleteChatSdkIdentityCache = jest.fn(async (_teamId: string): Promise<void> => {});

    await expect(
      uninstallApp(owner, { deleteChatSdkInstallation, deleteChatSdkIdentityCache })
    ).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: SLACK_DISCONNECT_NEEDS_SUPPORT_MESSAGE,
    });

    expect(mockGetSlackCredentialByIntegrationId).not.toHaveBeenCalled();
    expect(mockAuthRevoke).not.toHaveBeenCalled();
    expect(mockDeleteWhere).not.toHaveBeenCalled();
    expect(deleteChatSdkInstallation).not.toHaveBeenCalled();
    expect(deleteChatSdkIdentityCache).not.toHaveBeenCalled();
  });

  it('removes the platform integration row when no credential was ever stored', async () => {
    mockLimit.mockResolvedValue([buildSlackIntegration()]);
    mockGetSlackCredentialByIntegrationId.mockResolvedValue(null);

    await expect(uninstallApp(owner)).resolves.toEqual({ success: true });

    expect(mockAuthRevoke).not.toHaveBeenCalled();
    expect(mockDeleteWhere).toHaveBeenCalledTimes(1);
  });
});

describe('slack-service deleteSlackAdapterInstallation', () => {
  const createAdapter = (stored: SlackAdapterStoredInstallation | null = null) => ({
    getInstallation: jest.fn(async (_installationId: string) => stored),
    setInstallation: jest.fn(async (_installationId: string, _installation: unknown) => {}),
    deleteInstallation: jest.fn(async (_installationId: string) => {}),
  });

  beforeEach(() => {
    clearSlackBotTokenCache();
    mockLimit.mockReset();
    mockTransaction.mockClear();
    mockGetSlackCredentialByIntegrationId.mockReset();
    mockDecryptSlackBotToken.mockReset();
    mockGetSlackCredentialByIntegrationId.mockResolvedValue({
      id: 'credential-1',
      credential_version: 1,
      bot_user_id: 'U_BOT',
      slack_enterprise_id: null,
      is_enterprise_install: false,
    });
    mockDecryptSlackBotToken.mockReturnValue('test-bot-token');
  });

  it('skips the adapter deletion when cleanup is already aborted', async () => {
    const adapter = createAdapter();
    const controller = new AbortController();
    controller.abort();

    await deleteSlackAdapterInstallation('T123', adapter, { signal: controller.signal });

    expect(adapter.deleteInstallation).not.toHaveBeenCalled();
    expect(adapter.getInstallation).not.toHaveBeenCalled();
    expect(adapter.setInstallation).not.toHaveBeenCalled();
  });

  it('reconciles against the current row when an aborted deletion settles', async () => {
    mockLimit.mockResolvedValue([
      buildSlackIntegration({
        platform_account_login: 'Kilo Team',
        metadata: { bot_user_id: 'U_BOT' },
      }),
    ]);
    const deletePending = Promise.withResolvers<void>();
    let stored: SlackAdapterStoredInstallation | null = { botToken: 'test-bot-token' };
    const adapter = createAdapter();
    adapter.getInstallation.mockImplementation(async () => stored);
    adapter.setInstallation.mockImplementation(async (_installationId, installation) => {
      stored = installation as SlackAdapterStoredInstallation;
    });
    adapter.deleteInstallation.mockImplementation(async () => {
      await deletePending.promise;
      stored = null;
    });
    const controller = new AbortController();

    const cleanup = deleteSlackAdapterInstallation('T123', adapter, { signal: controller.signal });
    controller.abort();
    deletePending.resolve();
    await cleanup;

    expect(adapter.deleteInstallation).toHaveBeenCalledTimes(1);
    expect(adapter.setInstallation).toHaveBeenCalledWith('T123', {
      botToken: 'test-bot-token',
      botUserId: 'U_BOT',
      teamName: 'Kilo Team',
    });
    expect(stored).toMatchObject({ botToken: 'test-bot-token', botUserId: 'U_BOT' });
  });

  it('does not reconcile when the adapter deletion finishes within the budget', async () => {
    const adapter = createAdapter();

    await deleteSlackAdapterInstallation('T123', adapter, { signal: new AbortController().signal });

    expect(adapter.deleteInstallation).toHaveBeenCalledWith('T123');
    expect(adapter.getInstallation).not.toHaveBeenCalled();
    expect(adapter.setInstallation).not.toHaveBeenCalled();
    expect(mockTransaction).not.toHaveBeenCalled();
  });
});

describe('slack-service readSlackBotToken', () => {
  beforeEach(() => {
    mockGetSlackCredentialByIntegrationId.mockReset();
    mockDecryptSlackBotToken.mockReset();
    mockGetSlackCredentialByIntegrationId.mockResolvedValue({ id: 'credential-1' });
    mockDecryptSlackBotToken.mockReturnValue('xoxb-token');
  });

  it('returns the token when the stored credential decrypts', async () => {
    const read = await readSlackBotToken(buildSlackIntegration() as PlatformIntegration);

    expect(read).toEqual({ status: 'available', token: 'xoxb-token' });
    expect(mockDecryptSlackBotToken).toHaveBeenCalledWith({ id: 'credential-1' }, owner);
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('reports absent when no credential row exists', async () => {
    mockGetSlackCredentialByIntegrationId.mockResolvedValue(null);

    const read = await readSlackBotToken(buildSlackIntegration() as PlatformIntegration);

    expect(read).toEqual({ status: 'absent' });
    expect(mockDecryptSlackBotToken).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('reports absent when the stored credential row is already revoked', async () => {
    mockDecryptSlackBotToken.mockReturnValue(null);

    const read = await readSlackBotToken(buildSlackIntegration() as PlatformIntegration);

    expect(read).toEqual({ status: 'absent' });
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('reports a read failure when the credential row cannot be loaded', async () => {
    const failure = new Error('database is down');
    mockGetSlackCredentialByIntegrationId.mockRejectedValue(failure);

    const read = await readSlackBotToken(buildSlackIntegration() as PlatformIntegration);

    expect(read).toEqual({ status: 'unavailable', reason: 'read_failed' });
    expect(mockCaptureException).toHaveBeenCalledWith(failure, expect.anything());
  });

  it('reports a decrypt failure when the stored credential cannot be decrypted', async () => {
    const failure = new SlackCredentialDecryptionError('access');
    mockDecryptSlackBotToken.mockImplementation(() => {
      throw failure;
    });

    const read = await readSlackBotToken(buildSlackIntegration() as PlatformIntegration);

    expect(read).toEqual({ status: 'unavailable', reason: 'decrypt_failed' });
    expect(mockCaptureException).toHaveBeenCalledWith(failure, expect.anything());
  });

  it('rejects a selected keyset read failure instead of treating the credential as absent', async () => {
    mockDecryptSlackBotToken.mockRejectedValue(new SlackCredentialKeysetReadError());

    await expect(readSlackBotToken(buildSlackIntegration() as PlatformIntegration)).rejects.toThrow(
      SlackCredentialKeysetReadError
    );
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('reports a missing owner when the row has no exclusive owner', async () => {
    const read = await readSlackBotToken(
      buildSlackIntegration({
        owned_by_user_id: null,
        owned_by_organization_id: null,
      }) as PlatformIntegration
    );

    expect(read).toEqual({ status: 'unavailable', reason: 'owner_missing' });
    expect(mockGetSlackCredentialByIntegrationId).not.toHaveBeenCalled();
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
  });
});

describe('slack-service Slack bot token cache', () => {
  const cachedValue = ['fixture', 'stored', 'value'].join('-');
  const rotatedValue = ['fixture', 'rotated', 'value'].join('-');

  beforeEach(() => {
    clearSlackBotTokenCache();
    mockGetSlackCredentialByIntegrationId.mockReset();
    mockDecryptSlackBotToken.mockReset();
    mockGetSlackCredentialByIntegrationId.mockResolvedValue({ id: 'credential-1' });
    mockDecryptSlackBotToken.mockReturnValue(cachedValue);
  });

  afterEach(() => {
    clearSlackBotTokenCache();
  });

  it('reuses a cached token without repeating DB reads or KMS decryptions', async () => {
    const integration = buildSlackIntegration() as PlatformIntegration;

    const first = await readSlackBotToken(integration);
    const second = await readSlackBotToken(integration);
    const viaWrapper = await getSlackBotToken(integration);

    expect(first).toEqual({ status: 'available', token: cachedValue });
    expect(second).toEqual({ status: 'available', token: cachedValue });
    expect(viaWrapper).toBe(cachedValue);
    expect(mockGetSlackCredentialByIntegrationId).toHaveBeenCalledTimes(1);
    expect(mockDecryptSlackBotToken).toHaveBeenCalledTimes(1);
  });

  it('expires cached tokens after the TTL', async () => {
    let now = 1_000_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    const integration = buildSlackIntegration() as PlatformIntegration;

    try {
      await readSlackBotToken(integration);
      await readSlackBotToken(integration);
      expect(mockGetSlackCredentialByIntegrationId).toHaveBeenCalledTimes(1);

      now += SLACK_BOT_TOKEN_CACHE_TTL_MS;
      await readSlackBotToken(integration);
      expect(mockGetSlackCredentialByIntegrationId).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('evicts the least recently used token at capacity', async () => {
    await readSlackBotToken(buildSlackIntegration({ id: 'integration-0' }) as PlatformIntegration);
    for (let i = 1; i < SLACK_BOT_TOKEN_CACHE_MAX_ENTRIES; i++) {
      await readSlackBotToken(
        buildSlackIntegration({ id: `integration-${i}` }) as PlatformIntegration
      );
    }
    expect(mockGetSlackCredentialByIntegrationId).toHaveBeenCalledTimes(
      SLACK_BOT_TOKEN_CACHE_MAX_ENTRIES
    );

    // Promote integration-0 to most-recently used.
    await readSlackBotToken(buildSlackIntegration({ id: 'integration-0' }) as PlatformIntegration);
    expect(mockGetSlackCredentialByIntegrationId).toHaveBeenCalledTimes(
      SLACK_BOT_TOKEN_CACHE_MAX_ENTRIES
    );

    // Inserting one more evicts integration-1 (the LRU), not integration-0.
    await readSlackBotToken(
      buildSlackIntegration({
        id: `integration-${SLACK_BOT_TOKEN_CACHE_MAX_ENTRIES}`,
      }) as PlatformIntegration
    );
    expect(mockGetSlackCredentialByIntegrationId).toHaveBeenCalledTimes(
      SLACK_BOT_TOKEN_CACHE_MAX_ENTRIES + 1
    );

    await readSlackBotToken(buildSlackIntegration({ id: 'integration-0' }) as PlatformIntegration);
    expect(mockGetSlackCredentialByIntegrationId).toHaveBeenCalledTimes(
      SLACK_BOT_TOKEN_CACHE_MAX_ENTRIES + 1
    );

    await readSlackBotToken(buildSlackIntegration({ id: 'integration-1' }) as PlatformIntegration);
    expect(mockGetSlackCredentialByIntegrationId).toHaveBeenCalledTimes(
      SLACK_BOT_TOKEN_CACHE_MAX_ENTRIES + 2
    );
  });

  it('binds cached entries to the exclusive owner', async () => {
    await readSlackBotToken(buildSlackIntegration() as PlatformIntegration);
    const sameIdOrgOwned = buildSlackIntegration({
      owned_by_user_id: null,
      owned_by_organization_id: 'org-1',
    }) as PlatformIntegration;

    const read = await readSlackBotToken(sameIdOrgOwned);

    expect(read).toEqual({ status: 'available', token: cachedValue });
    expect(mockGetSlackCredentialByIntegrationId).toHaveBeenCalledTimes(2);
    expect(mockDecryptSlackBotToken).toHaveBeenLastCalledWith({ id: 'credential-1' }, orgOwner);
  });

  it('never caches absent, failed, or ownerless outcomes', async () => {
    const integration = buildSlackIntegration() as PlatformIntegration;

    mockGetSlackCredentialByIntegrationId.mockResolvedValue(null);
    await readSlackBotToken(integration);
    await readSlackBotToken(integration);
    expect(mockGetSlackCredentialByIntegrationId).toHaveBeenCalledTimes(2);

    mockGetSlackCredentialByIntegrationId.mockResolvedValue({ id: 'credential-1' });
    mockDecryptSlackBotToken.mockImplementation(() => {
      throw new SlackCredentialDecryptionError('access');
    });
    await readSlackBotToken(integration);
    await readSlackBotToken(integration);
    expect(mockGetSlackCredentialByIntegrationId).toHaveBeenCalledTimes(4);

    mockDecryptSlackBotToken.mockRejectedValue(new SlackCredentialKeysetReadError());
    await expect(readSlackBotToken(integration)).rejects.toThrow(SlackCredentialKeysetReadError);
    await expect(readSlackBotToken(integration)).rejects.toThrow(SlackCredentialKeysetReadError);
    expect(mockGetSlackCredentialByIntegrationId).toHaveBeenCalledTimes(6);

    mockCaptureException.mockReset();
    const ownerless = buildSlackIntegration({
      owned_by_user_id: null,
      owned_by_organization_id: null,
    }) as PlatformIntegration;
    await readSlackBotToken(ownerless);
    await readSlackBotToken(ownerless);
    expect(mockCaptureException).toHaveBeenCalledTimes(2);
  });

  it('prevents an in-flight read from repopulating the cache after invalidation', async () => {
    const integration = buildSlackIntegration() as PlatformIntegration;
    const credential = Promise.withResolvers<{ id: string }>();
    mockGetSlackCredentialByIntegrationId.mockReturnValueOnce(credential.promise);

    const pending = readSlackBotToken(integration);
    await Promise.resolve();
    await Promise.resolve();
    invalidateSlackBotTokenCache(integration.id);
    credential.resolve({ id: 'credential-1' });

    await expect(pending).resolves.toEqual({ status: 'available', token: cachedValue });

    await readSlackBotToken(integration);
    expect(mockGetSlackCredentialByIntegrationId).toHaveBeenCalledTimes(2);
  });

  it('does not invalidate the cache inside a caller-owned transaction', async () => {
    const integration = buildSlackIntegration() as PlatformIntegration;
    await readSlackBotToken(integration);
    expect(mockGetSlackCredentialByIntegrationId).toHaveBeenCalledTimes(1);

    mockLimit.mockReset();
    mockLimit.mockResolvedValue([integration]);
    mockSealSlackCredential.mockReset();
    mockWriteSealedSlackCredential.mockReset();
    mockSealSlackCredential.mockImplementation(async (input: unknown) => ({ input }));
    mockWriteSealedSlackCredential.mockResolvedValue({ id: 'credential-1' });
    mockUpdateSet.mockReset();
    mockUpdateWhere.mockReset();
    mockUpdateReturning.mockReset();
    mockUpdateSet.mockReturnValue({ where: mockUpdateWhere });
    mockUpdateWhere.mockReturnValue({ returning: mockUpdateReturning });
    mockUpdateReturning.mockResolvedValue([integration]);
    mockTransaction.mockReset();
    mockTransaction.mockImplementation(
      async (fn: (tx: Record<string, unknown>) => Promise<unknown>) =>
        fn({ update: () => ({ set: mockUpdateSet }) })
    );
    const callerTx = {
      select: () => ({
        from: () => ({
          where: () => ({
            orderBy: () => ({ limit: mockLimit }),
            limit: mockLimit,
          }),
        }),
      }),
      transaction: mockTransaction,
    };

    await upsertSlackInstallation(
      {
        owner,
        teamId: 'T123',
        installation: {
          botToken: rotatedValue,
          botUserId: 'U_NEW_BOT',
          teamName: 'Kilo Team',
        } satisfies SlackInstallation,
      },
      callerTx as never
    );

    await readSlackBotToken(integration);
    expect(mockGetSlackCredentialByIntegrationId).toHaveBeenCalledTimes(1);

    invalidateSlackBotTokenCache(integration.id);
    await readSlackBotToken(integration);
    expect(mockGetSlackCredentialByIntegrationId).toHaveBeenCalledTimes(2);
  });

  it('invalidates the cached token when an installation is updated', async () => {
    await readSlackBotToken(buildSlackIntegration() as PlatformIntegration);
    expect(mockGetSlackCredentialByIntegrationId).toHaveBeenCalledTimes(1);

    mockLimit.mockReset();
    mockLimit.mockResolvedValue([buildSlackIntegration()]);
    mockSealSlackCredential.mockReset();
    mockWriteSealedSlackCredential.mockReset();
    mockSealSlackCredential.mockImplementation(async (input: unknown) => ({ input }));
    mockWriteSealedSlackCredential.mockResolvedValue({ id: 'credential-1' });
    mockUpdateSet.mockReset();
    mockUpdateWhere.mockReset();
    mockUpdateReturning.mockReset();
    mockUpdateSet.mockReturnValue({ where: mockUpdateWhere });
    mockUpdateWhere.mockReturnValue({ returning: mockUpdateReturning });
    mockUpdateReturning.mockResolvedValue([buildSlackIntegration()]);
    mockTransaction.mockReset();
    mockTransaction.mockImplementation(
      async (fn: (tx: Record<string, unknown>) => Promise<unknown>) =>
        fn({ update: () => ({ set: mockUpdateSet }) })
    );

    await upsertSlackInstallation({
      owner,
      teamId: 'T123',
      installation: {
        botToken: rotatedValue,
        botUserId: 'U_NEW_BOT',
        teamName: 'Kilo Team',
      } satisfies SlackInstallation,
    });

    await readSlackBotToken(buildSlackIntegration() as PlatformIntegration);
    expect(mockGetSlackCredentialByIntegrationId).toHaveBeenCalledTimes(2);
  });

  it('invalidates the cached token when an installation is uninstalled', async () => {
    await readSlackBotToken(buildSlackIntegration() as PlatformIntegration);
    expect(mockGetSlackCredentialByIntegrationId).toHaveBeenCalledTimes(1);

    mockLimit.mockReset();
    mockLimit.mockResolvedValue([buildSlackIntegration({ integration_status: 'suspended' })]);
    mockDeleteWhere.mockReset();
    mockDeleteWhere.mockResolvedValue(undefined);

    await uninstallApp(owner);

    await readSlackBotToken(buildSlackIntegration() as PlatformIntegration);
    expect(mockGetSlackCredentialByIntegrationId).toHaveBeenCalledTimes(2);
  });

  it('invalidates cached tokens when a workspace is deleted by team ID', async () => {
    await readSlackBotToken(buildSlackIntegration() as PlatformIntegration);
    expect(mockGetSlackCredentialByIntegrationId).toHaveBeenCalledTimes(1);

    mockDeleteReturning.mockReset();
    mockDeleteReturning.mockResolvedValue([{ id: 'integration-1' }]);
    mockDeleteWhere.mockReset();
    mockDeleteWhere.mockReturnValue({ returning: mockDeleteReturning });

    await deleteInstallationByTeamId('T123');

    await readSlackBotToken(buildSlackIntegration() as PlatformIntegration);
    expect(mockGetSlackCredentialByIntegrationId).toHaveBeenCalledTimes(2);
  });

  it('invalidates cached tokens only after the team deletion commits', async () => {
    const integration = buildSlackIntegration() as PlatformIntegration;
    await readSlackBotToken(integration);
    expect(mockGetSlackCredentialByIntegrationId).toHaveBeenCalledTimes(1);

    mockDeleteReturning.mockReset();
    mockDeleteReturning.mockResolvedValue([{ id: integration.id }]);
    mockDeleteWhere.mockReset();
    mockDeleteWhere.mockReturnValue({ returning: mockDeleteReturning });

    let readBeforeCommit: Awaited<ReturnType<typeof readSlackBotToken>> | null = null;
    mockTransaction.mockImplementation(
      async (fn: (tx: Record<string, unknown>) => Promise<unknown>) => {
        const result = await fn({
          execute: mockTxExecute,
          delete: () => ({ where: () => ({ returning: mockDeleteReturning }) }),
        });
        // The lock section has returned but the transaction has not resolved.
        readBeforeCommit = await readSlackBotToken(integration);
        return result;
      }
    );

    await deleteInstallationByTeamId('T123');

    expect(readBeforeCommit).toEqual({ status: 'available', token: cachedValue });
    expect(mockGetSlackCredentialByIntegrationId).toHaveBeenCalledTimes(1);

    await readSlackBotToken(integration);
    expect(mockGetSlackCredentialByIntegrationId).toHaveBeenCalledTimes(2);
  });

  it('invalidates the cached token when only the database row is removed', async () => {
    await readSlackBotToken(buildSlackIntegration() as PlatformIntegration);
    expect(mockGetSlackCredentialByIntegrationId).toHaveBeenCalledTimes(1);

    mockLimit.mockReset();
    mockLimit.mockResolvedValue([buildSlackIntegration()]);
    mockDeleteWhere.mockReset();
    mockDeleteWhere.mockResolvedValue(undefined);

    await removeDbRowOnly(owner);

    await readSlackBotToken(buildSlackIntegration() as PlatformIntegration);
    expect(mockGetSlackCredentialByIntegrationId).toHaveBeenCalledTimes(2);
  });

  it('removes the chat SDK installation before deleting the database row', async () => {
    mockLimit.mockReset();
    mockLimit.mockResolvedValue([buildSlackIntegration()]);
    mockDeleteWhere.mockReset();
    mockDeleteWhere.mockResolvedValue(undefined);
    const deleteChatSdkInstallation = jest.fn(async (_teamId: string): Promise<void> => {});

    await removeDbRowOnly(owner, { deleteChatSdkInstallation });

    expect(deleteChatSdkInstallation).toHaveBeenCalledWith('T123', expect.any(Object));
    expect(deleteChatSdkInstallation.mock.invocationCallOrder[0]).toBeLessThan(
      mockDeleteWhere.mock.invocationCallOrder[0]!
    );
  });

  it('keeps the shared chat SDK installation when removing a detached duplicate row', async () => {
    mockLimit.mockReset();
    mockLimit.mockResolvedValue([
      buildSlackIntegration({
        platform_installation_id: null,
        platform_account_id: 'T123',
        metadata: { duplicate_slack_platform_installation_id: 'T123' },
      }),
    ]);
    mockDeleteWhere.mockReset();
    mockDeleteWhere.mockResolvedValue(undefined);
    const deleteChatSdkInstallation = jest.fn(async (_teamId: string): Promise<void> => {});

    await removeDbRowOnly(owner, { deleteChatSdkInstallation });

    expect(deleteChatSdkInstallation).not.toHaveBeenCalled();
    expect(mockDeleteWhere).toHaveBeenCalledTimes(1);
  });

  it('keeps the shared chat SDK installation when removing a suspended row', async () => {
    mockLimit.mockReset();
    mockLimit.mockResolvedValue([
      buildSlackIntegration({
        integration_status: 'suspended',
        platform_installation_id: null,
        platform_account_id: 'T123',
      }),
    ]);
    mockDeleteWhere.mockReset();
    mockDeleteWhere.mockResolvedValue(undefined);
    const deleteChatSdkInstallation = jest.fn(async (_teamId: string): Promise<void> => {});

    await removeDbRowOnly(owner, { deleteChatSdkInstallation });

    expect(deleteChatSdkInstallation).not.toHaveBeenCalled();
    expect(mockDeleteWhere).toHaveBeenCalledTimes(1);
  });

  it('keeps the shared chat SDK installation when removing a row with suspended_at set', async () => {
    mockLimit.mockReset();
    mockLimit.mockResolvedValue([
      buildSlackIntegration({
        integration_status: 'active',
        suspended_at: '2026-10-20T00:00:00.000Z',
      }),
    ]);
    mockDeleteWhere.mockReset();
    mockDeleteWhere.mockResolvedValue(undefined);
    const deleteChatSdkInstallation = jest.fn(async (_teamId: string): Promise<void> => {});

    await removeDbRowOnly(owner, { deleteChatSdkInstallation });

    expect(deleteChatSdkInstallation).not.toHaveBeenCalled();
    expect(mockDeleteWhere).toHaveBeenCalledTimes(1);
  });

  it('uses the owner lock and re-acquires the moved workspace lock when removing a database row', async () => {
    mockLimit.mockReset();
    mockLimit
      .mockResolvedValueOnce([buildSlackIntegration()])
      .mockResolvedValueOnce([
        buildSlackIntegration({ platform_installation_id: 'T456', platform_account_id: 'T456' }),
      ])
      .mockResolvedValueOnce([
        buildSlackIntegration({ platform_installation_id: 'T456', platform_account_id: 'T456' }),
      ]);
    mockDeleteWhere.mockReset();
    mockDeleteWhere.mockResolvedValue(undefined);
    mockTxExecute.mockClear();
    const deleteChatSdkInstallation = jest.fn(async (_teamId: string): Promise<void> => {});

    await removeDbRowOnly(owner, { deleteChatSdkInstallation });

    expect(deleteChatSdkInstallation).toHaveBeenCalledWith('T456', expect.any(Object));
    expect(deleteChatSdkInstallation).not.toHaveBeenCalledWith('T123', expect.anything());

    const locks = advisoryLockTexts();
    expect(locks).toHaveLength(4);
    expect(locks[0]).toContain(`integration-installation-owner:slack:user:${owner.id}`);
    expect(locks[1]).toContain('integration-installation:slack:T123');
    expect(locks[2]).toContain(`integration-installation-owner:slack:user:${owner.id}`);
    expect(locks[3]).toContain('integration-installation:slack:T456');
  });

  it.each(['revoked', 'already_invalid'] as const)(
    'invalidates the cached token when Slack reports it %s',
    async outcome => {
      await readSlackBotToken(buildSlackIntegration() as PlatformIntegration);
      expect(mockGetSlackCredentialByIntegrationId).toHaveBeenCalledTimes(1);

      if (outcome === 'revoked') {
        mockAuthRevoke.mockReset();
        mockAuthRevoke.mockResolvedValue({ ok: true });
      } else {
        mockAuthRevoke.mockReset();
        mockAuthRevoke.mockRejectedValue({
          code: 'slack_webapi_platform_error',
          data: { ok: false, error: 'invalid_auth' },
        });
      }

      await revokeSlackToken(cachedValue);

      await readSlackBotToken(buildSlackIntegration() as PlatformIntegration);
      expect(mockGetSlackCredentialByIntegrationId).toHaveBeenCalledTimes(2);
    }
  );

  it('invalidates the cached token when testConnection reports it already invalid', async () => {
    await readSlackBotToken(buildSlackIntegration() as PlatformIntegration);
    expect(mockGetSlackCredentialByIntegrationId).toHaveBeenCalledTimes(1);

    mockLimit.mockReset();
    mockLimit.mockResolvedValue([buildSlackIntegration()]);
    mockAuthTest.mockReset();
    mockAuthTest.mockResolvedValue({ ok: false, error: 'invalid_auth' });

    await expect(testConnection(owner)).resolves.toEqual({
      success: false,
      error: 'invalid_auth',
    });

    await readSlackBotToken(buildSlackIntegration() as PlatformIntegration);
    expect(mockGetSlackCredentialByIntegrationId).toHaveBeenCalledTimes(2);
  });
});

describe('slack-service revokeSlackToken', () => {
  beforeEach(() => {
    mockAuthRevoke.mockReset();
    mockCaptureException.mockReset();
    MockWebClient.mockClear();
  });

  it('bounds the SDK retry policy so the disconnect cannot outlast the request timeout', async () => {
    mockAuthRevoke.mockResolvedValue({ ok: true });

    await revokeSlackToken('xoxb-token');

    expect(MockWebClient).toHaveBeenCalledTimes(1);
    const [token, options] = MockWebClient.mock.calls[0] as [
      string,
      { retryConfig: { retries: number }; rejectRateLimitedCalls: boolean },
    ];
    expect(token).toBe('xoxb-token');
    expect(options.retryConfig.retries).toBe(1);
    expect(options.rejectRateLimitedCalls).toBe(true);
  });

  it('reports revoked when Slack accepts the revoke', async () => {
    mockAuthRevoke.mockResolvedValue({ ok: true });

    await expect(revokeSlackToken('xoxb-token')).resolves.toEqual({ status: 'revoked' });
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it.each(['token_revoked', 'invalid_auth', 'not_authed', 'account_inactive', 'token_expired'])(
    'reports already_invalid when Slack rejects the token with %s',
    async slackError => {
      mockAuthRevoke.mockRejectedValue({
        code: 'slack_webapi_platform_error',
        data: { ok: false, error: slackError },
      });

      await expect(revokeSlackToken('xoxb-token')).resolves.toEqual({
        status: 'already_invalid',
        slackError,
      });
      expect(mockCaptureException).not.toHaveBeenCalled();
    }
  );

  it('reports a temporary failure when the revoke is rate limited', async () => {
    mockAuthRevoke.mockRejectedValue({ code: 'slack_webapi_rate_limited_error', retryAfter: 30 });

    await expect(revokeSlackToken('xoxb-token')).resolves.toEqual({
      status: 'temporary_failure',
      reason: 'rate_limited',
    });
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
  });

  it('answers at once when the real SDK meets a 429 with a retry-after', async () => {
    const { WebClient: ActualWebClient } = jest.requireActual<{
      WebClient: new (token: string, options: SlackWebApi.WebClientOptions) => unknown;
    }>('@slack/web-api');
    // The mock stands in for the SDK, so only the real client shows that a 429
    // turns into an immediate coded error instead of a sleep inside the attempt.
    const arrivals: number[] = [];
    const server = createServer((_request, response) => {
      arrivals.push(Date.now());
      response.writeHead(429, { 'retry-after': '5', 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: false, error: 'ratelimited' }));
    });
    const listening = Promise.withResolvers<void>();
    server.listen(0, '127.0.0.1', () => listening.resolve());
    await listening.promise;
    const { port } = server.address() as AddressInfo;
    const originalImplementation = MockWebClient.getMockImplementation();
    MockWebClient.mockImplementation(
      (token: string, options: SlackWebApi.WebClientOptions) =>
        new ActualWebClient(token, { ...options, slackApiUrl: `http://127.0.0.1:${port}/` })
    );

    try {
      const startedAt = Date.now();
      const result = await revokeSlackToken('xoxb-token');
      const elapsedMs = Date.now() - startedAt;

      // The bound is the defect: without the option the SDK sleeps out the
      // retry-after on every attempt, so the call takes about 10 s, not 3 s.
      expect(elapsedMs).toBeLessThan(3_000);
      expect(arrivals).toHaveLength(1);
      expect(result).toEqual({ status: 'temporary_failure', reason: 'rate_limited' });
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
    } finally {
      MockWebClient.mockImplementation(originalImplementation);
      const closed = Promise.withResolvers<void>();
      server.close(() => closed.resolve());
      await closed.promise;
    }
  }, 20_000);

  it('reports a temporary failure when Slack answers with an HTTP error', async () => {
    mockAuthRevoke.mockRejectedValue({ code: 'slack_webapi_http_error', statusCode: 503 });

    await expect(revokeSlackToken('xoxb-token')).resolves.toEqual({
      status: 'temporary_failure',
      reason: 'http_error',
    });
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
  });

  it('reports a temporary failure when the request fails in transport', async () => {
    mockAuthRevoke.mockRejectedValue({
      code: 'slack_webapi_request_error',
      original: new Error('socket hang up'),
    });

    await expect(revokeSlackToken('xoxb-token')).resolves.toEqual({
      status: 'temporary_failure',
      reason: 'network',
    });
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
  });

  it('reports a temporary failure when a platform error is not a terminal token code', async () => {
    mockAuthRevoke.mockRejectedValue({
      code: 'slack_webapi_platform_error',
      data: { ok: false, error: 'something_else' },
    });

    await expect(revokeSlackToken('xoxb-token')).resolves.toEqual({
      status: 'temporary_failure',
      reason: 'unknown',
    });
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mockCaptureException.mock.calls[0])).not.toContain('xoxb-token');
  });
});

describe('slack-service deleteInstallationByTeamId', () => {
  beforeEach(() => {
    mockDeleteWhere.mockReset();
    mockDeleteReturning.mockReset();
    mockDeleteWhere.mockReturnValue({ returning: mockDeleteReturning });
  });

  it('reports a deleted workspace when rows are removed', async () => {
    mockDeleteReturning.mockResolvedValue([{ id: 'integration-1' }]);

    await expect(deleteInstallationByTeamId('T123')).resolves.toEqual({
      success: true,
      deleted: true,
    });

    expect(mockDeleteWhere).toHaveBeenCalledTimes(1);
  });

  it('removes the Chat SDK installation inside the advisory-locked cleanup section', async () => {
    mockDeleteReturning.mockResolvedValue([]);
    let lockDepth = 0;
    const cleanupDepths: number[] = [];
    mockTransaction.mockImplementation(
      async (fn: (tx: Record<string, unknown>) => Promise<unknown>) => {
        lockDepth += 1;
        try {
          return await fn({
            execute: mockTxExecute,
            delete: () => ({ where: mockDeleteWhere }),
          });
        } finally {
          lockDepth -= 1;
        }
      }
    );
    const deleteChatSdkInstallation = jest.fn(async (_teamId: string): Promise<void> => {
      cleanupDepths.push(lockDepth);
    });

    await expect(
      deleteInstallationByTeamId('T123', { deleteChatSdkInstallation })
    ).resolves.toEqual({
      success: true,
      deleted: false,
    });

    expect(advisoryLockTexts()).toHaveLength(1);
    expect(deleteChatSdkInstallation).toHaveBeenCalledWith('T123', expect.any(Object));
    expect(cleanupDepths).toEqual([1]);
    expect(lockDepth).toBe(0);
    expect(Math.max(...mockTxExecute.mock.invocationCallOrder)).toBeLessThan(
      deleteChatSdkInstallation.mock.invocationCallOrder[0]!
    );
    expect(deleteChatSdkInstallation.mock.invocationCallOrder[0]).toBeLessThan(
      mockDeleteWhere.mock.invocationCallOrder[0]!
    );
  });
});

describe('slack-service Chat SDK installation reconciliation', () => {
  const createAdapter = (stored: SlackAdapterStoredInstallation | null = null) => ({
    getInstallation: jest.fn(async (_installationId: string) => stored),
    setInstallation: jest.fn(async (_installationId: string, _installation: unknown) => {}),
    deleteInstallation: jest.fn(async (_installationId: string) => {}),
  });

  beforeEach(() => {
    clearSlackBotTokenCache();
    mockLimit.mockReset();
    mockGetSlackCredentialByIntegrationId.mockReset();
    mockDecryptSlackBotToken.mockReset();
    mockGetSlackCredentialByIntegrationId.mockResolvedValue({
      id: 'credential-1',
      bot_user_id: 'U_BOT',
      slack_enterprise_id: null,
      is_enterprise_install: false,
    });
    mockDecryptSlackBotToken.mockReturnValue('test-bot-token');
    mockTransaction.mockClear();
  });

  it('writes the committed credential-store installation into the adapter store', async () => {
    mockLimit.mockResolvedValue([
      buildSlackIntegration({
        platform_account_login: 'Kilo Team',
        metadata: { bot_user_id: 'U_BOT' },
      }),
    ]);
    const adapter = createAdapter();

    await expect(reconcileSlackAdapterInstallation('T123', adapter)).resolves.toBe('synced');

    expect(adapter.setInstallation).toHaveBeenCalledWith('T123', {
      botToken: 'test-bot-token',
      botUserId: 'U_BOT',
      teamName: 'Kilo Team',
    });
    expect(adapter.deleteInstallation).not.toHaveBeenCalled();
  });

  it('removes an orphaned adapter installation when no active row records the workspace', async () => {
    mockLimit.mockResolvedValue([]);
    const adapter = createAdapter({ botToken: 'test-old-token' });

    await expect(reconcileSlackAdapterInstallation('T123', adapter)).resolves.toBe('removed');

    expect(adapter.deleteInstallation).toHaveBeenCalledWith('T123');
    expect(adapter.setInstallation).not.toHaveBeenCalled();
  });

  it('preserves enterprise identity when the credential predates the columns', async () => {
    mockLimit.mockResolvedValue([
      buildSlackIntegration({
        platform_account_login: 'Kilo Team',
        metadata: { bot_user_id: 'U_BOT' },
      }),
    ]);
    const adapter = createAdapter({
      botToken: 'test-bot-token',
      botUserId: 'U_BOT',
      teamName: 'Kilo Team',
      enterpriseId: 'E123',
      isEnterpriseInstall: true,
    });

    await expect(ensureSlackAdapterInstallation('E123', adapter)).resolves.toBe('unchanged');
    await expect(reconcileSlackAdapterInstallation('E123', adapter)).resolves.toBe('unchanged');

    expect(adapter.setInstallation).not.toHaveBeenCalled();
    expect(adapter.deleteInstallation).not.toHaveBeenCalled();
  });

  it('keeps stored enterprise identity when repairing a stale adapter installation', async () => {
    mockLimit.mockResolvedValue([
      buildSlackIntegration({
        platform_account_login: 'Kilo Team',
        metadata: { bot_user_id: 'U_BOT' },
      }),
    ]);
    const adapter = createAdapter({
      botToken: 'test-stale-token',
      botUserId: 'U_BOT',
      teamName: 'Kilo Team',
      enterpriseId: 'E123',
      isEnterpriseInstall: true,
    });

    await expect(ensureSlackAdapterInstallation('E123', adapter)).resolves.toBe('synced');

    expect(adapter.setInstallation).toHaveBeenCalledWith('E123', {
      botToken: 'test-bot-token',
      botUserId: 'U_BOT',
      teamName: 'Kilo Team',
      enterpriseId: 'E123',
      isEnterpriseInstall: true,
    });
  });

  it('uses the credential enterprise identity when the credential records one', async () => {
    mockLimit.mockResolvedValue([
      buildSlackIntegration({
        platform_account_login: 'Kilo Team',
        metadata: { bot_user_id: 'U_BOT' },
      }),
    ]);
    mockGetSlackCredentialByIntegrationId.mockResolvedValue({
      id: 'credential-1',
      credential_version: 1,
      bot_user_id: 'U_BOT',
      slack_enterprise_id: 'E_NEW',
      is_enterprise_install: true,
    });
    const adapter = createAdapter({
      botToken: 'test-bot-token',
      botUserId: 'U_BOT',
      teamName: 'Kilo Team',
      enterpriseId: 'E_OLD',
      isEnterpriseInstall: false,
    });

    await expect(ensureSlackAdapterInstallation('E_NEW', adapter)).resolves.toBe('synced');

    expect(adapter.setInstallation).toHaveBeenCalledWith('E_NEW', {
      botToken: 'test-bot-token',
      botUserId: 'U_BOT',
      teamName: 'Kilo Team',
      enterpriseId: 'E_NEW',
      isEnterpriseInstall: true,
    });
  });

  it('skips the lock when the adapter store already serves the current token', async () => {
    mockLimit.mockResolvedValue([
      buildSlackIntegration({
        platform_account_login: 'Kilo Team',
        metadata: { bot_user_id: 'U_BOT' },
      }),
    ]);
    const adapter = createAdapter({
      botToken: 'test-bot-token',
      botUserId: 'U_BOT',
      teamName: 'Kilo Team',
    });

    await expect(ensureSlackAdapterInstallation('T123', adapter)).resolves.toBe('unchanged');

    expect(adapter.setInstallation).not.toHaveBeenCalled();
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it('repairs a missing adapter installation through the locked reconciliation', async () => {
    mockLimit.mockResolvedValue([
      buildSlackIntegration({
        platform_account_login: 'Kilo Team',
        metadata: { bot_user_id: 'U_BOT' },
      }),
    ]);
    const adapter = createAdapter(null);

    await expect(ensureSlackAdapterInstallation('T123', adapter)).resolves.toBe('synced');

    expect(adapter.setInstallation).toHaveBeenCalledWith('T123', {
      botToken: 'test-bot-token',
      botUserId: 'U_BOT',
      teamName: 'Kilo Team',
    });
    // One short locked snapshot read and one short locked post-write verification.
    expect(mockTransaction).toHaveBeenCalledTimes(2);
  });

  it('repairs a stale adapter token through the locked reconciliation', async () => {
    mockLimit.mockResolvedValue([
      buildSlackIntegration({
        platform_account_login: 'Kilo Team',
        metadata: { bot_user_id: 'U_BOT' },
      }),
    ]);
    const adapter = createAdapter({ botToken: 'test-stale-token' });

    await expect(ensureSlackAdapterInstallation('T123', adapter)).resolves.toBe('synced');

    expect(adapter.setInstallation).toHaveBeenCalledWith('T123', {
      botToken: 'test-bot-token',
      botUserId: 'U_BOT',
      teamName: 'Kilo Team',
    });
    expect(mockTransaction).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['a revoked credential', { revoked_at: '2026-10-20T00:00:00.000Z' }],
    ['an empty decrypted token', {}],
  ])(
    'skips the lock when an active row has %s and the adapter store is empty',
    async (_label, credentialOverrides) => {
      mockLimit.mockResolvedValue([buildSlackIntegration()]);
      mockGetSlackCredentialByIntegrationId.mockResolvedValue({
        id: 'credential-1',
        credential_version: 1,
        bot_user_id: 'U_BOT',
        slack_enterprise_id: null,
        is_enterprise_install: false,
        ...credentialOverrides,
      });
      mockDecryptSlackBotToken.mockResolvedValue(null);
      const adapter = createAdapter(null);

      await expect(ensureSlackAdapterInstallation('T123', adapter)).resolves.toBe('unchanged');

      expect(adapter.getInstallation).toHaveBeenCalledWith('T123');
      expect(adapter.setInstallation).not.toHaveBeenCalled();
      expect(adapter.deleteInstallation).not.toHaveBeenCalled();
      expect(mockTransaction).not.toHaveBeenCalled();
    }
  );

  it('repairs drift in adapter fields even when the bot token matches', async () => {
    mockLimit.mockResolvedValue([
      buildSlackIntegration({
        platform_account_login: 'Kilo Team',
        metadata: { bot_user_id: 'U_BOT' },
      }),
    ]);
    const adapter = createAdapter({
      botToken: 'test-bot-token',
      botUserId: 'U_STALE',
      teamName: 'Kilo Team',
    });

    await expect(ensureSlackAdapterInstallation('T123', adapter)).resolves.toBe('synced');

    expect(adapter.setInstallation).toHaveBeenCalledWith('T123', {
      botToken: 'test-bot-token',
      botUserId: 'U_BOT',
      teamName: 'Kilo Team',
    });
  });

  it('repairs a token cached from an older credential version', async () => {
    const integration = buildSlackIntegration({
      platform_account_login: 'Kilo Team',
      metadata: { bot_user_id: 'U_BOT' },
    });
    const baseCredential = {
      id: 'credential-1',
      bot_user_id: 'U_BOT',
      slack_enterprise_id: null,
      is_enterprise_install: false,
      revoked_at: null,
    };
    mockGetSlackCredentialByIntegrationId.mockResolvedValueOnce({
      ...baseCredential,
      credential_version: 1,
    });
    mockDecryptSlackBotToken.mockReturnValueOnce('old-token');
    await readSlackBotToken(integration as PlatformIntegration);

    mockLimit.mockResolvedValue([integration]);
    mockGetSlackCredentialByIntegrationId.mockResolvedValue({
      ...baseCredential,
      credential_version: 2,
    });
    mockDecryptSlackBotToken.mockReturnValue('new-token');
    const adapter = createAdapter({
      botToken: 'old-token',
      botUserId: 'U_BOT',
      teamName: 'Kilo Team',
    });

    await expect(ensureSlackAdapterInstallation('T123', adapter)).resolves.toBe('synced');

    expect(mockDecryptSlackBotToken).toHaveBeenCalledTimes(2);
    expect(adapter.setInstallation).toHaveBeenCalledWith('T123', {
      botToken: 'new-token',
      botUserId: 'U_BOT',
      teamName: 'Kilo Team',
    });
  });

  it('reuses a cached token for an unchanged credential version without decrypting again', async () => {
    const integration = buildSlackIntegration({
      platform_account_login: 'Kilo Team',
      metadata: { bot_user_id: 'U_BOT' },
    });
    mockGetSlackCredentialByIntegrationId.mockResolvedValue({
      id: 'credential-1',
      credential_version: 1,
      bot_user_id: 'U_BOT',
      slack_enterprise_id: null,
      is_enterprise_install: false,
      revoked_at: null,
    });
    mockLimit.mockResolvedValue([integration]);
    const adapter = createAdapter({
      botToken: 'test-bot-token',
      botUserId: 'U_BOT',
      teamName: 'Kilo Team',
    });

    await expect(ensureSlackAdapterInstallation('T123', adapter)).resolves.toBe('unchanged');
    await expect(ensureSlackAdapterInstallation('T123', adapter)).resolves.toBe('unchanged');

    expect(mockDecryptSlackBotToken).toHaveBeenCalledTimes(1);
    expect(adapter.setInstallation).not.toHaveBeenCalled();
  });

  it('performs adapter-store I/O outside the installation lock sections', async () => {
    mockLimit.mockResolvedValue([
      buildSlackIntegration({
        platform_account_login: 'Kilo Team',
        metadata: { bot_user_id: 'U_BOT' },
      }),
    ]);
    const events: string[] = [];
    let lockDepth = 0;
    const lockedTransaction = async (
      fn: (tx: Record<string, unknown>) => Promise<unknown>
    ): Promise<unknown> => {
      lockDepth += 1;
      events.push('lock');
      try {
        return await fn({
          execute: mockTxExecute,
          select: () => ({
            from: () => ({
              where: () => ({
                orderBy: () => ({ limit: mockLimit }),
                limit: mockLimit,
              }),
            }),
          }),
        });
      } finally {
        lockDepth -= 1;
        events.push('unlock');
      }
    };
    mockTransaction
      .mockImplementationOnce(lockedTransaction)
      .mockImplementationOnce(lockedTransaction);
    const adapter = createAdapter(null);
    adapter.getInstallation.mockImplementation(async () => {
      events.push(`getInstallation:${lockDepth}`);
      return null;
    });
    adapter.setInstallation.mockImplementation(async () => {
      events.push(`setInstallation:${lockDepth}`);
    });

    await expect(reconcileSlackAdapterInstallation('T123', adapter)).resolves.toBe('synced');

    expect(events).toEqual([
      'lock',
      'unlock',
      'getInstallation:0',
      'setInstallation:0',
      'lock',
      'unlock',
    ]);
  });

  it('stops reconciling after the supplied deadline', async () => {
    jest.useFakeTimers();
    try {
      mockLimit.mockResolvedValue([
        buildSlackIntegration({
          platform_account_login: 'Kilo Team',
          metadata: { bot_user_id: 'U_BOT' },
        }),
      ]);
      const adapter = createAdapter(null);
      adapter.getInstallation.mockImplementation(async () => {
        jest.advanceTimersByTime(1_000);
        return null;
      });
      mockTxExecute.mockClear();

      await expect(
        reconcileSlackAdapterInstallation('T123', adapter, { deadline: Date.now() + 50 })
      ).rejects.toThrow('Slack adapter installation sync exceeded its deadline');

      expect(adapter.setInstallation).not.toHaveBeenCalled();
      const rendered = mockTxExecute.mock.calls.map(([statement]) =>
        pgDialect.sqlToQuery(statement as SQL)
      );
      expect(rendered.some(({ sql }) => sql === "SET LOCAL lock_timeout = '50ms'")).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it('retries against a newer credential when Postgres changes during the adapter write', async () => {
    const integration = buildSlackIntegration({
      platform_account_login: 'Kilo Team',
      metadata: { bot_user_id: 'U_BOT' },
    });
    mockLimit.mockResolvedValue([integration]);
    const v1 = {
      id: 'credential-1',
      credential_version: 1,
      bot_user_id: 'U_BOT',
      slack_enterprise_id: null,
      is_enterprise_install: false,
      revoked_at: null,
    };
    const v2 = { ...v1, credential_version: 2 };
    mockGetSlackCredentialByIntegrationId
      .mockResolvedValueOnce(v1)
      .mockResolvedValueOnce(v2)
      .mockResolvedValueOnce(v2)
      .mockResolvedValueOnce(v2);
    mockDecryptSlackBotToken.mockResolvedValueOnce('token-v1').mockResolvedValueOnce('token-v2');
    const adapter = createAdapter(null);

    await expect(reconcileSlackAdapterInstallation('T123', adapter)).resolves.toBe('synced');

    expect(adapter.setInstallation).toHaveBeenCalledTimes(2);
    expect(adapter.setInstallation).toHaveBeenNthCalledWith(1, 'T123', {
      botToken: 'token-v1',
      botUserId: 'U_BOT',
      teamName: 'Kilo Team',
    });
    expect(adapter.setInstallation).toHaveBeenNthCalledWith(2, 'T123', {
      botToken: 'token-v2',
      botUserId: 'U_BOT',
      teamName: 'Kilo Team',
    });
    expect(mockTransaction).toHaveBeenCalledTimes(4);
  });

  it('leaves an adapter installation intact when the active row has no exclusive owner', async () => {
    mockLimit.mockResolvedValue([
      buildSlackIntegration({
        owned_by_user_id: null,
        owned_by_organization_id: null,
      }),
    ]);
    const adapter = createAdapter({ botToken: 'test-old-token' });

    await expect(ensureSlackAdapterInstallation('T123', adapter)).resolves.toBe('unchanged');
    await expect(reconcileSlackAdapterInstallation('T123', adapter)).resolves.toBe('unchanged');

    expect(mockGetSlackCredentialByIntegrationId).not.toHaveBeenCalled();
    expect(adapter.deleteInstallation).not.toHaveBeenCalled();
    expect(adapter.setInstallation).not.toHaveBeenCalled();
  });
});

describe('slack-service testConnection', () => {
  beforeEach(() => {
    mockLimit.mockReset();
    mockAuthTest.mockReset();
    mockGetSlackCredentialByIntegrationId.mockReset();
    mockDecryptSlackBotToken.mockReset();
    mockGetSlackCredentialByIntegrationId.mockResolvedValue({ id: 'credential-1' });
    mockDecryptSlackBotToken.mockReturnValue('xoxb-token');
  });

  it('returns success when auth.test succeeds', async () => {
    mockLimit.mockResolvedValue([buildSlackIntegration()]);
    mockAuthTest.mockResolvedValue({ ok: true });

    await expect(testConnection(owner)).resolves.toEqual({ success: true });
    expect(mockAuthTest).toHaveBeenCalledTimes(1);
  });

  it('returns failure when there is no Slack installation', async () => {
    mockLimit.mockResolvedValue([]);

    await expect(testConnection(owner)).resolves.toEqual({
      success: false,
      error: 'No Slack installation found',
    });
    expect(mockAuthTest).not.toHaveBeenCalled();
  });

  it('reads the token from the encrypted credential store', async () => {
    mockLimit.mockResolvedValue([buildSlackIntegration({ metadata: {} })]);
    mockAuthTest.mockResolvedValue({ ok: true });

    await expect(testConnection(owner)).resolves.toEqual({ success: true });
    expect(mockGetSlackCredentialByIntegrationId).toHaveBeenCalledWith('integration-1');
    expect(mockDecryptSlackBotToken).toHaveBeenCalledWith({ id: 'credential-1' }, owner);
  });

  it('returns failure when no credential row exists', async () => {
    mockLimit.mockResolvedValue([buildSlackIntegration({ metadata: {} })]);
    mockGetSlackCredentialByIntegrationId.mockResolvedValue(null);

    await expect(testConnection(owner)).resolves.toEqual({
      success: false,
      error: 'No access token found',
    });
    expect(mockAuthTest).not.toHaveBeenCalled();
  });

  it('returns failure when the credential cannot be decrypted', async () => {
    mockLimit.mockResolvedValue([buildSlackIntegration({ metadata: {} })]);
    mockDecryptSlackBotToken.mockImplementation(() => {
      throw new SlackCredentialDecryptionError('access');
    });

    await expect(testConnection(owner)).resolves.toEqual({
      success: false,
      error: 'No access token found',
    });
    expect(mockAuthTest).not.toHaveBeenCalled();
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mockCaptureException.mock.calls[0])).not.toContain('xoxb-token');
  });

  it('returns the Slack error when auth.test rejects the token', async () => {
    mockLimit.mockResolvedValue([buildSlackIntegration()]);
    mockAuthTest.mockResolvedValue({ ok: false, error: 'invalid_auth' });

    await expect(testConnection(owner)).resolves.toEqual({
      success: false,
      error: 'invalid_auth',
    });
  });

  it('does not return an SDK error that contains request details', async () => {
    mockLimit.mockResolvedValue([buildSlackIntegration()]);
    mockAuthTest.mockRejectedValue(new Error('provider failure with fixture credential'));

    await expect(testConnection(owner)).resolves.toEqual({
      success: false,
      error: 'Slack connection check failed',
    });
  });
});

describe('Slack message and reaction diagnostics', () => {
  const message = { channel: 'fixture-channel', text: 'fixture-content' };
  const reaction = { channel: 'fixture-channel', timestamp: '1.2', name: 'wave' };

  it.each([
    [
      () => postSlackMessageByAccessToken('fixture-token', message),
      mockPostMessage,
      'Slack message post failed',
    ],
    [
      () => addSlackReactionByAccessToken('fixture-token', reaction),
      mockAddReaction,
      'Slack add reaction failed',
    ],
    [
      () => removeSlackReactionByAccessToken('fixture-token', reaction),
      mockRemoveReaction,
      'Slack remove reaction failed',
    ],
  ] as const)(
    'uses fixed diagnostics for resolved refusals and SDK exceptions',
    async (action, mock, error) => {
      const marker = 'synthetic-slack-response-marker';
      mock.mockResolvedValueOnce({ ok: false, error: marker });
      mock.mockRejectedValueOnce(
        Object.assign(new Error(marker), { code: 'slack_webapi_http_error', statusCode: 502 })
      );

      await expect(action()).resolves.toEqual({ ok: false, error });
      await expect(action()).resolves.toEqual({ ok: false, error: `${error}: HTTP 502` });
    }
  );
});

describe('getMissingSlackScopes', () => {
  it('returns scopes required by the app but missing from the installation', () => {
    const [missingScope, ...installedScopes] = SLACK_SCOPES;

    expect(getMissingSlackScopes(installedScopes)).toEqual([missingScope]);
  });

  it('returns an empty list when all required scopes are installed', () => {
    expect(getMissingSlackScopes([...SLACK_SCOPES])).toEqual([]);
  });
});

describe('upsertSlackInstallation', () => {
  beforeEach(() => {
    mockLimit.mockReset();
    // A workspace lookup the test does not script finds no row.
    mockLimit.mockResolvedValue([]);
    mockUpdateSet.mockReset();
    mockUpdateWhere.mockReset();
    mockUpdateReturning.mockReset();
    mockUpdateSet.mockReturnValue({ where: mockUpdateWhere });
    mockUpdateWhere.mockReturnValue({ returning: mockUpdateReturning });
    mockUpdateReturning.mockResolvedValue([buildSlackIntegration()]);
    mockInsertValues.mockReset();
    mockInsertReturning.mockReset();
    mockInsertValues.mockReturnValue({ returning: mockInsertReturning });
    mockInsertReturning.mockResolvedValue([buildSlackIntegration()]);
    mockSealSlackCredential.mockReset();
    mockWriteSealedSlackCredential.mockReset();
    mockGetSlackCredentialByIntegrationId.mockReset();
    mockDecryptSlackBotToken.mockReset();
    mockSealSlackCredential.mockImplementation(async (input: unknown) => ({ input }));
    mockWriteSealedSlackCredential.mockResolvedValue({ id: 'credential-1' });
    mockCaptureException.mockReset();
    // The upsert wraps both writes in one transaction and awaits its callback.
    mockTransaction.mockReset();
    mockTransaction.mockImplementation(
      async (fn: (tx: Record<string, unknown>) => Promise<unknown>) =>
        fn({
          update: () => ({ set: mockUpdateSet }),
          insert: () => ({ values: mockInsertValues }),
        })
    );
    mockGetDefaultAllowedModel.mockReset();
  });

  it('preserves the selected model when refreshing an existing installation', async () => {
    mockLimit.mockResolvedValue([
      buildSlackIntegration({
        metadata: {
          access_token: 'xoxb-old-token',
          bot_user_id: 'U_OLD_BOT',
          incoming_webhook: { channel: '#general', channelId: 'C123', url: 'https://example.com' },
          model_slug: 'anthropic/claude-sonnet-4.5',
        },
      }),
    ]);

    const installation = {
      botToken: 'xoxb-new-token',
      botUserId: 'U_NEW_BOT',
      teamName: 'Kilo Team',
    } satisfies SlackInstallation;

    await upsertSlackInstallation({ owner, teamId: 'T123', installation });

    expect(mockUpdateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: {
          bot_user_id: 'U_NEW_BOT',
          incoming_webhook: { channel: '#general', channelId: 'C123', url: 'https://example.com' },
          model_slug: 'anthropic/claude-sonnet-4.5',
        },
        platform_installation_id: 'T123',
      })
    );
  });

  it('uses the bot default model for new personal installations', async () => {
    mockLimit.mockResolvedValueOnce([]).mockResolvedValueOnce([]);

    const installation = {
      botToken: 'xoxb-new-token',
      botUserId: 'U_NEW_BOT',
      teamName: 'Kilo Team',
    } satisfies SlackInstallation;

    await upsertSlackInstallation({ owner, teamId: 'T123', installation });

    expect(mockInsertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          bot_user_id: 'U_NEW_BOT',
          model_slug: DEFAULT_BOT_MODEL,
        }),
      })
    );
    const insertedMetadata = mockInsertValues.mock.calls[0][0].metadata as Record<string, unknown>;
    expect(insertedMetadata).not.toHaveProperty('access_token');
  });

  it('stores no model for a new organization installation when the policy allows none', async () => {
    mockLimit.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    mockGetDefaultAllowedModel.mockResolvedValue(null);

    const installation = {
      botToken: 'xoxb-new-token',
      botUserId: 'U_NEW_BOT',
      teamName: 'Kilo Team',
    } satisfies SlackInstallation;

    await upsertSlackInstallation({ owner: orgOwner, teamId: 'T123', installation });

    expect(mockGetDefaultAllowedModel).toHaveBeenCalledWith(orgOwner.id, DEFAULT_BOT_MODEL);
    const inserted = mockInsertValues.mock.calls[0][0] as { metadata: Record<string, unknown> };
    expect('model_slug' in inserted.metadata).toBe(false);
    expect(inserted.metadata).toEqual({ bot_user_id: 'U_NEW_BOT' });
  });

  it('stores the allowed model for a new organization installation', async () => {
    mockLimit.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    mockGetDefaultAllowedModel.mockResolvedValue('test/allowed-model');

    const installation = {
      botToken: 'xoxb-new-token',
      botUserId: 'U_NEW_BOT',
      teamName: 'Kilo Team',
    } satisfies SlackInstallation;

    await upsertSlackInstallation({ owner: orgOwner, teamId: 'T123', installation });

    const inserted = mockInsertValues.mock.calls[0][0] as { metadata: Record<string, unknown> };
    expect(inserted.metadata.model_slug).toBe('test/allowed-model');
  });

  it('drops a non-string stored model value on reinstall', async () => {
    mockLimit.mockResolvedValue([
      buildSlackIntegration({
        owned_by_user_id: null,
        owned_by_organization_id: orgOwner.id,
        metadata: { access_token: 'xoxb-old-token', model_slug: 42 },
      }),
    ]);
    mockGetDefaultAllowedModel.mockResolvedValue(null);

    const installation = {
      botToken: 'xoxb-new-token',
      botUserId: 'U_NEW_BOT',
      teamName: 'Kilo Team',
    } satisfies SlackInstallation;

    await upsertSlackInstallation({ owner: orgOwner, teamId: 'T123', installation });

    const updated = mockUpdateSet.mock.calls[0][0] as { metadata: Record<string, unknown> };
    expect('model_slug' in updated.metadata).toBe(false);
    expect('access_token' in updated.metadata).toBe(false);
  });

  it('preserves the selected model on reinstall', async () => {
    mockLimit.mockResolvedValue([
      buildSlackIntegration({
        owned_by_user_id: null,
        owned_by_organization_id: orgOwner.id,
        metadata: { access_token: 'xoxb-old-token', model_slug: 'anthropic/claude-sonnet-4.5' },
      }),
    ]);
    mockGetDefaultAllowedModel.mockResolvedValue(null);

    const installation = {
      botToken: 'xoxb-new-token',
      botUserId: 'U_NEW_BOT',
      teamName: 'Kilo Team',
    } satisfies SlackInstallation;

    await upsertSlackInstallation({ owner: orgOwner, teamId: 'T123', installation });

    const updated = mockUpdateSet.mock.calls[0][0] as { metadata: Record<string, unknown> };
    expect(updated.metadata.model_slug).toBe('anthropic/claude-sonnet-4.5');
  });

  it('rejects installing a Slack workspace connected to another owner', async () => {
    mockLimit
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([buildSlackIntegration({ owned_by_user_id: 'user-2' })]);

    const installation = {
      botToken: 'xoxb-new-token',
      botUserId: 'U_NEW_BOT',
      teamName: 'Kilo Team',
    } satisfies SlackInstallation;

    await expect(upsertSlackInstallation({ owner, teamId: 'T123', installation })).rejects.toThrow(
      SlackWorkspaceAlreadyConnectedError
    );

    expect(mockInsertValues).not.toHaveBeenCalled();
    expect(mockUpdateSet).not.toHaveBeenCalled();
  });

  it('maps Slack workspace unique violations to a helpful install error', async () => {
    mockLimit.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    mockInsertReturning.mockRejectedValue({
      code: '23505',
      constraint: 'UQ_platform_integrations_slack_platform_inst',
    });

    const installation = {
      botToken: 'xoxb-new-token',
      botUserId: 'U_NEW_BOT',
      teamName: 'Kilo Team',
    } satisfies SlackInstallation;

    await expect(upsertSlackInstallation({ owner, teamId: 'T123', installation })).rejects.toThrow(
      'Kilo Team is already connected to another Kilo account or organization'
    );
  });

  it('maps a wrapped Slack workspace unique violation to a helpful install error', async () => {
    mockLimit.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    mockInsertReturning.mockRejectedValue(
      new Error('Failed query', {
        cause: {
          code: '23505',
          constraint: 'UQ_platform_integrations_slack_platform_inst',
        },
      })
    );

    const installation = {
      botToken: 'test-bot-token',
      botUserId: 'U_NEW_BOT',
      teamName: 'Kilo Team',
    } satisfies SlackInstallation;

    await expect(upsertSlackInstallation({ owner, teamId: 'T123', installation })).rejects.toThrow(
      'Kilo Team is already connected to another Kilo account or organization'
    );
  });

  it('maps a wrapped unique-violation message when the driver omits the constraint field', async () => {
    mockLimit.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    mockInsertReturning.mockRejectedValue(
      new Error('Failed query', {
        cause: {
          code: '23505',
          message:
            'duplicate key value violates unique constraint "UQ_platform_integrations_slack_platform_inst"',
        },
      })
    );

    const installation = {
      botToken: 'test-bot-token',
      botUserId: 'U_NEW_BOT',
      teamName: 'Kilo Team',
    } satisfies SlackInstallation;

    await expect(upsertSlackInstallation({ owner, teamId: 'T123', installation })).rejects.toThrow(
      'Kilo Team is already connected to another Kilo account or organization'
    );
  });

  it('does not map index-name messages without SQLSTATE 23505', async () => {
    mockLimit.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    const original = new Error(
      'duplicate key value violates unique constraint "UQ_platform_integrations_slack_platform_inst"'
    );
    mockInsertReturning.mockRejectedValue(original);

    const installation = {
      botToken: 'test-bot-token',
      botUserId: 'U_NEW_BOT',
      teamName: 'Kilo Team',
    } satisfies SlackInstallation;

    await expect(upsertSlackInstallation({ owner, teamId: 'T123', installation })).rejects.toBe(
      original
    );
  });

  it('writes the bot token into the encrypted credential store on a new install', async () => {
    mockLimit.mockResolvedValueOnce([]).mockResolvedValueOnce([]);

    const installation = {
      botToken: 'xoxb-new-token',
      botUserId: 'U_NEW_BOT',
      teamName: 'Kilo Team',
    } satisfies SlackInstallation;

    await upsertSlackInstallation({ owner, teamId: 'T123', installation });

    // The credential is sealed before the transaction, for the id the insert then uses.
    const sealedInput = {
      integrationId: expect.any(String),
      slackTeamId: 'T123',
      owner,
      botToken: 'xoxb-new-token',
      botUserId: 'U_NEW_BOT',
    };
    expect(mockSealSlackCredential).toHaveBeenCalledWith(sealedInput, expect.anything());
    const insertedId = (mockInsertValues.mock.calls[0][0] as { id: string }).id;
    expect(mockSealSlackCredential.mock.calls[0][0]).toMatchObject({ integrationId: insertedId });
    expect(mockTransaction.mock.invocationCallOrder[0]).toBeGreaterThan(
      mockSealSlackCredential.mock.invocationCallOrder[0]
    );
    expect(mockWriteSealedSlackCredential).toHaveBeenCalledWith(
      { input: sealedInput },
      expect.objectContaining({ insert: expect.any(Function) })
    );
  });

  it('writes the bot token into the credential store when refreshing an existing install', async () => {
    mockLimit.mockResolvedValue([buildSlackIntegration()]);

    const installation = {
      botToken: 'xoxb-rotated-token',
      botUserId: 'U_NEW_BOT',
      teamName: 'Kilo Team',
    } satisfies SlackInstallation;

    await upsertSlackInstallation({ owner, teamId: 'T123', installation });

    expect(mockSealSlackCredential).toHaveBeenCalledWith(
      expect.objectContaining({
        integrationId: 'integration-1',
        botToken: 'xoxb-rotated-token',
        slackTeamId: 'T123',
      }),
      expect.anything()
    );
    expect(mockWriteSealedSlackCredential).toHaveBeenCalledWith(
      { input: expect.objectContaining({ slackTeamId: 'T123' }) },
      expect.objectContaining({ update: expect.any(Function) })
    );
  });

  // A failed credential write fails the install.
  it('fails the install when the credential store write fails', async () => {
    mockLimit.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    mockSealSlackCredential.mockRejectedValue(new Error('encryption not configured'));

    const installation = {
      botToken: 'xoxb-new-token',
      botUserId: 'U_NEW_BOT',
      teamName: 'Kilo Team',
    } satisfies SlackInstallation;

    await expect(upsertSlackInstallation({ owner, teamId: 'T123', installation })).rejects.toThrow(
      'encryption not configured'
    );
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it('refuses a credential sealed for another installation row without opening a transaction', async () => {
    mockLimit.mockResolvedValue([buildSlackIntegration()]);
    const installation = {
      botToken: 'xoxb-new-token',
      botUserId: 'U_NEW_BOT',
      teamName: 'Kilo Team',
    } satisfies SlackInstallation;

    await expect(
      upsertSlackInstallation({
        owner,
        teamId: 'T123',
        installation,
        prepared: {
          integrationId: 'integration-2',
          integrationExisted: false,
          credential: { input: { slackTeamId: 'T123' } } as never,
        },
      })
    ).rejects.toBeInstanceOf(StaleCredentialSealError);
    expect(mockSealSlackCredential).not.toHaveBeenCalled();
    expect(mockTransaction).not.toHaveBeenCalled();
  });
});

describe('upsertSlackInstallation organization workspace binding', () => {
  const organizationOwner = { type: 'org', id: 'org-1' } satisfies Owner;
  const installation = {
    botToken: 'xoxb-new-token',
    botUserId: 'U_NEW_BOT',
    teamName: 'Kilo Team',
  } satisfies SlackInstallation;

  function organizationIntegration(
    platformInstallationId: string | null,
    platformAccountId: string | null = platformInstallationId
  ) {
    return buildSlackIntegration({
      owned_by_user_id: null,
      owned_by_organization_id: organizationOwner.id,
      platform_installation_id: platformInstallationId,
      platform_account_id: platformAccountId,
    });
  }

  beforeEach(() => {
    mockLimit.mockReset();
    // A workspace lookup the test does not script finds no row.
    mockLimit.mockResolvedValue([]);
    mockUpdateSet.mockReset();
    mockUpdateWhere.mockReset();
    mockUpdateReturning.mockReset();
    mockUpdateSet.mockReturnValue({ where: mockUpdateWhere });
    mockUpdateWhere.mockReturnValue({ returning: mockUpdateReturning });
    mockUpdateReturning.mockResolvedValue([buildSlackIntegration()]);
    mockSealSlackCredential.mockReset();
    mockWriteSealedSlackCredential.mockReset();
    mockSealSlackCredential.mockImplementation(async (input: unknown) => ({ input }));
    mockWriteSealedSlackCredential.mockResolvedValue({ id: 'credential-1' });
    mockGetDefaultAllowedModel.mockReset();
    mockGetDefaultAllowedModel.mockResolvedValue(DEFAULT_BOT_MODEL);
  });

  it('uses the supplied default model without resolving organization policy again', async () => {
    mockLimit.mockResolvedValueOnce([organizationIntegration('T123')]).mockResolvedValueOnce([]);

    await upsertSlackInstallation({
      owner: organizationOwner,
      teamId: 'T123',
      installation,
      defaultModel: 'test/default-model',
    });

    expect(mockGetDefaultAllowedModel).not.toHaveBeenCalled();
    expect(mockUpdateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({ model_slug: 'test/default-model' }),
      })
    );
  });

  it('stores no model when the supplied model is null', async () => {
    mockLimit.mockResolvedValueOnce([organizationIntegration('T123')]).mockResolvedValueOnce([]);

    await upsertSlackInstallation({
      owner: organizationOwner,
      teamId: 'T123',
      installation,
      defaultModel: null,
    });

    expect(mockGetDefaultAllowedModel).not.toHaveBeenCalled();
    expect(mockUpdateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.not.objectContaining({ model_slug: expect.anything() }),
      })
    );
  });

  it('refuses to move an organization connection without caller authorization', async () => {
    mockLimit.mockResolvedValueOnce([organizationIntegration('T_OLD')]).mockResolvedValueOnce([]);

    await expect(
      upsertSlackInstallation({ owner: organizationOwner, teamId: 'T_NEW', installation })
    ).rejects.toThrow(SlackWorkspaceRebindNotAllowedError);

    expect(mockUpdateSet).not.toHaveBeenCalled();
  });

  it('moves an organization connection when the caller authorized the change', async () => {
    mockLimit.mockResolvedValueOnce([organizationIntegration('T_OLD')]).mockResolvedValueOnce([]);

    await upsertSlackInstallation({
      owner: organizationOwner,
      teamId: 'T_NEW',
      installation,
      allowWorkspaceRebind: true,
    });

    expect(mockUpdateSet).toHaveBeenCalledWith(
      expect.objectContaining({ platform_installation_id: 'T_NEW' })
    );
  });

  it('refreshes an organization connection bound to the same workspace', async () => {
    mockLimit.mockResolvedValueOnce([organizationIntegration('T123')]).mockResolvedValueOnce([]);

    await upsertSlackInstallation({ owner: organizationOwner, teamId: 'T123', installation });

    expect(mockUpdateSet).toHaveBeenCalledWith(
      expect.objectContaining({ platform_installation_id: 'T123' })
    );
  });

  it('binds an organization row that has no workspace yet', async () => {
    mockLimit
      .mockResolvedValueOnce([organizationIntegration(null, null)])
      .mockResolvedValueOnce([]);

    await upsertSlackInstallation({ owner: organizationOwner, teamId: 'T123', installation });

    expect(mockUpdateSet).toHaveBeenCalledWith(
      expect.objectContaining({ platform_installation_id: 'T123' })
    );
  });

  it('refuses a legacy organization row bound only by its account id', async () => {
    mockLimit
      .mockResolvedValueOnce([organizationIntegration(null, 'T_OLD')])
      .mockResolvedValueOnce([]);

    await expect(
      upsertSlackInstallation({ owner: organizationOwner, teamId: 'T_NEW', installation })
    ).rejects.toThrow(SlackWorkspaceRebindNotAllowedError);

    expect(mockUpdateSet).not.toHaveBeenCalled();
  });

  it('keeps personal workspace changes allowed', async () => {
    mockLimit
      .mockResolvedValueOnce([buildSlackIntegration({ platform_installation_id: 'T_OLD' })])
      .mockResolvedValueOnce([]);

    await upsertSlackInstallation({ owner, teamId: 'T_NEW', installation });

    expect(mockUpdateSet).toHaveBeenCalledWith(
      expect.objectContaining({ platform_installation_id: 'T_NEW' })
    );
  });
});
