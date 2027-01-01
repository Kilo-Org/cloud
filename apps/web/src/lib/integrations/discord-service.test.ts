jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  DISCORD_CLIENT_ID: 'client-id',
}));

const mockLimit = jest.fn();
const mockTxReadLimit = jest.fn();
const mockTxGuardLimit = jest.fn();
const mockUpdateSet = jest.fn();
const mockUpdateWhere = jest.fn();
const mockUpdateReturning = jest.fn();
const mockInsertValues = jest.fn();
const mockInsertReturning = jest.fn();
const mockDeleteWhere = jest.fn();
/** The bot-grant retirement every removal path runs inside the same transaction. */
const mockBotGrantUpdateWhere = jest.fn();
const mockTxDeleteReturning = jest.fn();
/** The unlocked delete chain, used by `removeDbRowOnly`. */
const mockDbDeleteWhere = jest.fn((_condition?: unknown) => ({ returning: mockDbDeleteReturning }));
const mockDbDeleteReturning = jest.fn();
const mockTxExecute = jest.fn();
const mockTransaction = jest.fn();
const mockSelect = jest.fn(() => ({
  from: jest.fn(() => ({
    where: jest.fn(() => ({
      orderBy: jest.fn(() => ({
        limit: mockLimit,
      })),
      limit: mockLimit,
    })),
  })),
}));
/**
 * A locked section's own reads, kept apart from `db.select()`. The row read
 * takes the ordered chain, and the single-statement ownership check takes the
 * unordered one, so each result is installed for exactly one of them.
 */
const mockTxSelect = jest.fn(() => ({
  from: jest.fn(() => ({
    where: jest.fn(() => ({
      orderBy: jest.fn(() => ({
        limit: mockTxReadLimit,
      })),
      limit: mockTxGuardLimit,
    })),
  })),
}));

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    select: () => mockSelect(),
    update: jest.fn(() => ({
      set: mockUpdateSet,
    })),
    insert: jest.fn(() => ({
      values: mockInsertValues,
    })),
    delete: jest.fn(() => ({
      where: mockDbDeleteWhere,
    })),
    // Accessed lazily: jest.mock factories hoist above the const declarations.
    get transaction() {
      return mockTransaction;
    },
  },
}));

jest.mock('@kilocode/web-shared/lib/organizations/organizations', () => ({
  getOrganizationById: jest.fn(),
}));

const mockGetDefaultAllowedModel = jest.fn();
jest.mock('@/lib/slack-bot/model-allow-list', () => ({
  getDefaultAllowedModel: (...args: unknown[]) => mockGetDefaultAllowedModel(...args),
}));

jest.mock('@kilocode/web-shared/lib/model-allow.server', () => ({
  createAllowPredicateFromRestrictions: jest.fn(),
}));

jest.mock('@/lib/organizations/model-restrictions', () => ({
  getEffectiveModelRestrictions: jest.fn(),
}));

const mockCaptureException = jest.fn();
jest.mock('@sentry/nextjs', () => ({
  captureException: (...args: unknown[]) => mockCaptureException(...args),
}));

import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import type { Owner } from '@/lib/integrations/core/types';
import type { PlatformIntegration } from '@kilocode/db/schema';
import {
  INSTALLATION_LOCK_WAIT_MS,
  INSTALLATION_SERVER_LOCK_STATEMENT_TIMEOUT_MS,
  withWorkspaceInstallationLock,
} from '@/lib/integrations/oauth/workspace-installation-lock';
import {
  addDiscordReaction,
  DISCORD_API_TIMEOUT_MS,
  DISCORD_DISCONNECT_NEEDS_SUPPORT_MESSAGE,
  DISCORD_DISCONNECT_REMOVAL_TIMEOUT_MS,
  DISCORD_DISCONNECT_UNCONFIRMED_MESSAGE,
  DISCORD_RELEASE_REMOVAL_TIMEOUT_MS,
  discardDiscordGuildRows,
  exchangeDiscordCode,
  getDiscordGuildId,
  getModel,
  postDiscordMessage,
  probeBotInGuild,
  releasePreviousDiscordGuild,
  removeBotFromGuild,
  removeDbRowOnly,
  removeDiscordReaction,
  testConnection,
  uninstallApp,
  upsertDiscordInstallation,
} from './discord-service';

const owner = { type: 'user', id: 'user-1' } satisfies Owner;

let previousEnv: NodeJS.ProcessEnv;
beforeEach(() => {
  previousEnv = process.env;
  process.env = {
    ...previousEnv,
    DISCORD_BOT_TOKEN: 'bot-token',
    DISCORD_CLIENT_SECRET: 'client-secret',
  };
});

afterEach(() => {
  process.env = previousEnv;
  jest.restoreAllMocks();
});

describe('Discord OAuth credentials', () => {
  it('forwards the selected secret unchanged without surfacing a provider error body', async () => {
    const secret = '  fixture+secret\r\n';
    const originalReader = globalThis.__kilocodeServerSecretRead;
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(secret, { status: 400 }));
    installServerSecretRead(
      Object.assign(async () => secret, {
        fromSts: (name: string) => name === 'DISCORD_CLIENT_SECRET',
      })
    );
    try {
      await expect(exchangeDiscordCode('fixture-code')).rejects.toHaveProperty(
        'message',
        'Discord OAuth error: HTTP 400'
      );
      const body = fetchSpy.mock.calls[0]?.[1]?.body;
      expect(body).toBeInstanceOf(URLSearchParams);
      expect(new URLSearchParams(String(body)).get('client_secret')).toBe(secret);
    } finally {
      globalThis.__kilocodeServerSecretRead = originalReader;
      fetchSpy.mockRestore();
    }
  });

  it.each([
    ['synthetic-oauth-marker', 'Discord OAuth returned invalid JSON'],
    ['null', 'Discord OAuth error: No access token received'],
    [
      '{"access_token":"fixture","guild":{"name":["synthetic-oauth-marker"]}}',
      'Discord OAuth returned invalid payload',
    ],
  ])('reports only fixed errors for invalid token responses', async (body, message) => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body));

    const result = exchangeDiscordCode('fixture-code');
    await expect(result).rejects.toHaveProperty('message', message);
    await expect(result).rejects.not.toHaveProperty('cause');
  });
});

describe('discord-service getDiscordGuildId', () => {
  it('reports the canonical installation guild ID when the account column is null', () => {
    expect(
      getDiscordGuildId({
        platform_installation_id: '123456789012345678',
        platform_account_id: null,
      })
    ).toBe('123456789012345678');
  });

  it('prefers the canonical installation guild ID over a diverged account guild ID', () => {
    expect(
      getDiscordGuildId({
        platform_installation_id: '123456789012345678',
        platform_account_id: '999999999999999999',
      })
    ).toBe('123456789012345678');
  });

  it('falls back to the legacy account guild ID when installation ID is null', () => {
    expect(
      getDiscordGuildId({
        platform_installation_id: null,
        platform_account_id: '123456789012345678',
      })
    ).toBe('123456789012345678');
  });
});

/** The text of a drizzle `sql` statement, so a test can name the statement it ran. */
function statementText(statement: unknown): string {
  if (!statement || typeof statement !== 'object' || !('queryChunks' in statement)) {
    return '';
  }
  const { queryChunks } = statement;
  if (!Array.isArray(queryChunks)) return '';

  return queryChunks
    .map(chunk => {
      if (typeof chunk === 'string') return chunk;
      if (!chunk || typeof chunk !== 'object' || !('value' in chunk)) return '';
      const value = chunk.value;
      return Array.isArray(value) ? value.join('') : String(value ?? '');
    })
    .join('');
}

/**
 * Asserts the removal retired exactly the bot grants of the integration rows it
 * deleted, so a reconnect cannot keep inference under a removed link.
 */
function expectRetiredIntegrationIds(...ids: string[]) {
  expect(mockBotGrantUpdateWhere).toHaveBeenCalledTimes(1);
  const rendered = new PgDialect().sqlToQuery(mockBotGrantUpdateWhere.mock.calls[0]?.[0] as SQL);
  expect(rendered.sql).toContain('"platform_integration_id" in');
  expect(rendered.sql).toContain('"revoked_at" is null');
  for (const id of ids) {
    expect(rendered.params).toContain(id);
  }
  expect(rendered.params).not.toContain('other-integration');
}

function buildDiscordIntegration(overrides: Record<string, unknown> = {}) {
  return {
    id: 'integration-1',
    integration_status: 'active',
    platform_account_id: '123456789012345678',
    platform_installation_id: '123456789012345678',
    owned_by_user_id: owner.id,
    owned_by_organization_id: null,
    metadata: {},
    ...overrides,
  };
}

describe('discord-service getModel installation reuse', () => {
  afterEach(() => {
    mockLimit.mockReset();
  });

  it('resolves the model from a provided installation without querying platform_integrations', async () => {
    mockSelect.mockClear();
    const integration = buildDiscordIntegration({
      metadata: { model_slug: 'test/provided-model' },
    }) as unknown as PlatformIntegration;

    await expect(getModel(owner, integration)).resolves.toBe('test/provided-model');

    expect(mockSelect).not.toHaveBeenCalled();
  });

  it('loads the installation when none is provided', async () => {
    mockSelect.mockClear();
    mockLimit.mockReset();
    mockLimit.mockResolvedValue([
      buildDiscordIntegration({ metadata: { model_slug: 'test/loaded-model' } }),
    ]);

    await expect(getModel(owner)).resolves.toBe('test/loaded-model');

    expect(mockSelect).toHaveBeenCalledTimes(1);
  });
});

describe('discord-service API URL validation', () => {
  it('does not post a message when the channel ID is malformed', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');

    await expect(postDiscordMessage('123/../456', 'hello')).resolves.toEqual({
      ok: false,
      error: 'Invalid Discord channel ID',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('does not post a reply when the message reference ID is malformed', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');

    await expect(
      postDiscordMessage('123456789012345678', 'hello', {
        messageReference: { message_id: '123?x=1' },
      })
    ).resolves.toEqual({ ok: false, error: 'Invalid Discord message reference ID' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('does not add a reaction when the message ID is malformed', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');

    await expect(addDiscordReaction('123456789012345678', 'message/1', '✅')).resolves.toEqual({
      ok: false,
      error: 'Invalid Discord message ID',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('does not remove a reaction when the channel ID is malformed', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');

    await expect(removeDiscordReaction('channel#1', '123456789012345678', '✅')).resolves.toEqual({
      ok: false,
      error: 'Invalid Discord channel ID',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('uses fixed-origin Discord API URLs for valid message posts', async () => {
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(JSON.stringify({ id: '234567890123456789' }), { status: 200 })
      );

    await expect(postDiscordMessage('123456789012345678', 'hello')).resolves.toEqual({
      ok: true,
      messageId: '234567890123456789',
    });

    expect(fetchSpy).toHaveBeenCalledWith(
      'https://discord.com/api/v10/channels/123456789012345678/messages',
      expect.objectContaining({ method: 'POST' })
    );
  });

  it.each(['synthetic-discord-message-marker', '{"id":"synthetic-discord-message-marker"}'])(
    'returns a fixed failure for a malformed successful message response',
    async body => {
      jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body));

      await expect(postDiscordMessage('123456789012345678', 'hello')).resolves.toEqual({
        ok: false,
        error: 'Discord message returned invalid payload',
      });
    }
  );

  it('does not dispatch REST requests with a malformed selected Discord bot token', async () => {
    const originalReader = globalThis.__kilocodeServerSecretRead;
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    installServerSecretRead(
      Object.assign(async () => 'fixture-bot\r\ninvalid', {
        fromSts: (name: string) => name === 'DISCORD_BOT_TOKEN',
      })
    );
    const channelId = '123456789012345678';
    const messageId = '234567890123456789';
    try {
      await expect(postDiscordMessage(channelId, 'hello')).resolves.toEqual({
        ok: false,
        error: 'Discord message request failed',
      });
      await expect(addDiscordReaction(channelId, messageId, '+1')).resolves.toEqual({
        ok: false,
        error: 'Discord add reaction request failed',
      });
      await expect(removeDiscordReaction(channelId, messageId, '+1')).resolves.toEqual({
        ok: false,
        error: 'Discord remove reaction request failed',
      });
      await expect(probeBotInGuild(channelId)).resolves.toEqual({
        status: 'unreachable',
        reason: 'network',
      });
      await expect(removeBotFromGuild(channelId)).resolves.toEqual({
        status: 'temporary_failure',
        reason: 'network',
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      globalThis.__kilocodeServerSecretRead = originalReader;
      fetchSpy.mockRestore();
    }
  });
});

describe('discord-service persisted guild ID validation', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
    mockLimit.mockReset();
    mockUpdateSet.mockReset();
    mockUpdateWhere.mockReset();
    mockUpdateReturning.mockReset();
    mockInsertValues.mockReset();
    mockInsertReturning.mockReset();
  });

  it('does not test a connection when the stored guild ID is malformed', async () => {
    mockLimit.mockResolvedValue([
      buildDiscordIntegration({
        platform_installation_id: null,
        platform_account_id: 'guild/1',
      }),
    ]);
    const fetchSpy = jest.spyOn(globalThis, 'fetch');

    await expect(testConnection(owner)).resolves.toEqual({
      success: false,
      error: 'Invalid guild ID found for this installation',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rejects malformed OAuth guild IDs before persistence', async () => {
    mockLimit.mockResolvedValue([]);

    await expect(
      upsertDiscordInstallation(owner, {
        access_token: 'access-token',
        token_type: 'Bearer',
        expires_in: 3600,
        refresh_token: 'refresh-token',
        scope: 'bot guilds',
        guild: { id: 'guild/1', name: 'Test Guild', icon: null },
      })
    ).rejects.toThrow('Invalid Discord guild ID');

    expect(mockInsertValues).not.toHaveBeenCalled();
  });

  it('tests valid stored guild IDs through the fixed Discord API origin', async () => {
    mockLimit.mockResolvedValue([buildDiscordIntegration()]);
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 200 }));

    await expect(testConnection(owner)).resolves.toEqual({ success: true });
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://discord.com/api/v10/guilds/123456789012345678',
      expect.objectContaining({
        headers: { Authorization: 'Bot bot-token' },
        signal: expect.any(AbortSignal),
      })
    );
  });

  it('tests the canonical installation guild ID instead of a stale account guild ID', async () => {
    mockLimit.mockResolvedValue([
      buildDiscordIntegration({
        platform_installation_id: '123456789012345678',
        platform_account_id: '999999999999999999',
      }),
    ]);
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 200 }));

    await expect(testConnection(owner)).resolves.toEqual({ success: true });
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://discord.com/api/v10/guilds/123456789012345678',
      expect.anything()
    );
  });

  it('tests a single-column installation guild ID with no account guild ID', async () => {
    mockLimit.mockResolvedValue([
      buildDiscordIntegration({
        platform_installation_id: '123456789012345678',
        platform_account_id: null,
      }),
    ]);
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 200 }));

    await expect(testConnection(owner)).resolves.toEqual({ success: true });
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://discord.com/api/v10/guilds/123456789012345678',
      expect.anything()
    );
  });
});

describe('discord-service request timeouts', () => {
  it('bounds OAuth, connection test, message and reaction requests', async () => {
    mockLimit.mockResolvedValue([buildDiscordIntegration()]);
    const timeoutSpy = jest.spyOn(AbortSignal, 'timeout');
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            access_token: 'access-token',
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: 'refresh-token',
            scope: 'bot guilds',
          })
        )
      )
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: '234567890123456789' }), { status: 200 })
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    await expect(exchangeDiscordCode('fixture-code')).resolves.toMatchObject({
      access_token: 'access-token',
    });
    await expect(testConnection(owner)).resolves.toEqual({ success: true });
    await expect(postDiscordMessage('123456789012345678', 'hello')).resolves.toEqual({
      ok: true,
      messageId: '234567890123456789',
    });
    await expect(
      addDiscordReaction('123456789012345678', '234567890123456789', '✅')
    ).resolves.toEqual({ ok: true });
    await expect(
      removeDiscordReaction('123456789012345678', '234567890123456789', '✅')
    ).resolves.toEqual({ ok: true });

    expect(timeoutSpy).toHaveBeenCalledTimes(5);
    expect(timeoutSpy).toHaveBeenNthCalledWith(1, DISCORD_API_TIMEOUT_MS);
    expect(timeoutSpy).toHaveBeenNthCalledWith(2, DISCORD_API_TIMEOUT_MS);
    expect(timeoutSpy).toHaveBeenNthCalledWith(3, DISCORD_API_TIMEOUT_MS);
    expect(timeoutSpy).toHaveBeenNthCalledWith(4, DISCORD_API_TIMEOUT_MS);
    expect(timeoutSpy).toHaveBeenNthCalledWith(5, DISCORD_API_TIMEOUT_MS);
    expect(fetchSpy).toHaveBeenCalledTimes(5);
    for (let index = 0; index < 5; index += 1) {
      expect(fetchSpy.mock.calls[index]?.[1]?.signal).toBe(timeoutSpy.mock.results[index]?.value);
    }
  });
});

describe('discord-service organization install model', () => {
  const orgOwner = { type: 'org', id: 'org-1' } satisfies Owner;

  const oauthResponse = {
    access_token: 'access-token',
    token_type: 'Bearer',
    expires_in: 3600,
    refresh_token: 'refresh-token',
    scope: 'bot guilds',
    guild: { id: '123456789012345678', name: 'Test Guild', icon: null },
  };

  beforeEach(() => {
    mockLimit.mockReset();
    mockInsertValues.mockReset();
    mockInsertReturning.mockReset();
    mockGetDefaultAllowedModel.mockReset();
    mockLimit.mockResolvedValue([]);
    mockInsertValues.mockReturnValue({ returning: mockInsertReturning });
    mockInsertReturning.mockResolvedValue([buildDiscordIntegration()]);
  });

  it('stores no model when the organization policy allows none', async () => {
    mockGetDefaultAllowedModel.mockResolvedValue(null);

    await upsertDiscordInstallation(orgOwner, oauthResponse);

    const inserted = mockInsertValues.mock.calls[0][0] as { metadata: Record<string, unknown> };
    expect('model_slug' in inserted.metadata).toBe(false);
    expect(inserted.metadata).toMatchObject({ guild_icon: null });
  });

  it('stores the allowed model for the organization', async () => {
    mockGetDefaultAllowedModel.mockResolvedValue('test/allowed-model');

    await upsertDiscordInstallation(orgOwner, oauthResponse);

    const inserted = mockInsertValues.mock.calls[0][0] as { metadata: Record<string, unknown> };
    expect(inserted.metadata.model_slug).toBe('test/allowed-model');
  });

  it('stores the model the caller resolved', async () => {
    mockGetDefaultAllowedModel.mockResolvedValue('test/unused-model');

    await upsertDiscordInstallation(orgOwner, oauthResponse, {
      defaultModel: 'test/caller-model',
    });

    const inserted = mockInsertValues.mock.calls[0][0] as { metadata: Record<string, unknown> };
    expect(inserted.metadata.model_slug).toBe('test/caller-model');
    expect(mockGetDefaultAllowedModel).not.toHaveBeenCalled();
  });
});

describe('discord-service rebind result', () => {
  const oauthResponse = {
    access_token: 'access-token',
    token_type: 'Bearer',
    expires_in: 3600,
    refresh_token: 'refresh-token',
    scope: 'bot guilds',
    guild: { id: '222222222222222222', name: 'New Server', icon: null },
  };

  beforeEach(() => {
    jest.restoreAllMocks();
    mockLimit.mockReset();
    mockUpdateSet.mockReset();
    mockUpdateWhere.mockReset();
    mockUpdateReturning.mockReset();
    mockUpdateSet.mockReturnValue({ where: mockUpdateWhere });
    mockUpdateWhere.mockReturnValue({ returning: mockUpdateReturning });
    mockUpdateReturning.mockResolvedValue([
      buildDiscordIntegration({
        platform_installation_id: oauthResponse.guild.id,
        platform_account_id: oauthResponse.guild.id,
      }),
    ]);
  });

  it('reports the server a re-authorization moved the connection away from', async () => {
    mockLimit
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        buildDiscordIntegration({
          platform_installation_id: '111111111111111111',
          platform_account_id: '111111111111111111',
        }),
      ]);

    const result = await upsertDiscordInstallation(owner, oauthResponse);

    expect(result.integration.id).toBe('integration-1');
    expect(result.previousGuildId).toBe('111111111111111111');
  });

  it('reports the server a row records only in the account column', async () => {
    mockLimit
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        buildDiscordIntegration({
          platform_installation_id: null,
          platform_account_id: '111111111111111111',
        }),
      ]);

    const result = await upsertDiscordInstallation(owner, oauthResponse);

    expect(result.previousGuildId).toBe('111111111111111111');
  });

  it('reports no previous server when the owner re-authorizes the same one', async () => {
    mockLimit
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        buildDiscordIntegration({
          platform_installation_id: oauthResponse.guild.id,
          platform_account_id: oauthResponse.guild.id,
        }),
      ]);

    const result = await upsertDiscordInstallation(owner, oauthResponse);

    expect(result.previousGuildId).toBeNull();
  });

  it('writes the guild ID only to the canonical installation column on update', async () => {
    mockLimit
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        buildDiscordIntegration({
          platform_installation_id: '111111111111111111',
          platform_account_id: '111111111111111111',
        }),
      ]);

    await upsertDiscordInstallation(owner, oauthResponse);

    expect(mockUpdateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        platform_installation_id: oauthResponse.guild.id,
        platform_account_id: null,
      })
    );
  });

  it('writes the guild ID only to the canonical installation column on insert', async () => {
    mockLimit.mockResolvedValue([]);
    mockInsertValues.mockReturnValue({ returning: mockInsertReturning });
    mockInsertReturning.mockResolvedValue([buildDiscordIntegration()]);

    await upsertDiscordInstallation(owner, oauthResponse);

    expect(mockInsertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        platform_installation_id: oauthResponse.guild.id,
        platform_account_id: null,
      })
    );
  });

  it('reports no previous server for a first connection', async () => {
    mockLimit.mockResolvedValue([]);
    mockInsertValues.mockReturnValue({ returning: mockInsertReturning });
    mockInsertReturning.mockResolvedValue([buildDiscordIntegration()]);

    const result = await upsertDiscordInstallation(owner, oauthResponse);

    expect(result.previousGuildId).toBeNull();
    expect(result.integration.id).toBe('integration-1');
  });
});

describe('discord-service previous guild release', () => {
  const guildId = '111111111111111111';
  const lockState = { depth: 0 };

  beforeEach(() => {
    jest.restoreAllMocks();
    mockCaptureException.mockReset();
    mockLimit.mockReset();
    mockLimit.mockResolvedValue([]);
    mockTxExecute.mockReset();
    mockTxExecute.mockResolvedValue([]);
    mockTransaction.mockReset();
    lockState.depth = 0;
    mockTransaction.mockImplementation(async (operation: (tx: unknown) => Promise<unknown>) => {
      lockState.depth += 1;
      try {
        return await operation({ execute: mockTxExecute, select: mockSelect });
      } finally {
        lockState.depth -= 1;
      }
    });
  });

  it('leaves a server that any connection still records alone', async () => {
    mockLimit.mockResolvedValueOnce([{ id: 'integration-recorded' }]);
    const fetchSpy = jest.spyOn(globalThis, 'fetch');

    await expect(releasePreviousDiscordGuild(owner, guildId)).resolves.toBeUndefined();

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('holds only the server lock, not the owner lock', async () => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));

    await releasePreviousDiscordGuild(owner, guildId);

    const lockStatements = mockTxExecute.mock.calls
      .map(([statement]) => statementText(statement))
      .filter(text => text.includes('pg_advisory_xact_lock'));
    expect(lockStatements).toHaveLength(1);
    expect(lockStatements[0]).toContain(`integration-installation:discord:${guildId}`);
    expect(lockStatements[0]).not.toContain('integration-installation-owner');
  });

  it('bounds the release section at its worst case below the lock wait', async () => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));

    await releasePreviousDiscordGuild(owner, guildId);

    const statements = mockTxExecute.mock.calls.map(([statement]) => statementText(statement));
    const statementBudgets = statements.filter(text => text.includes('statement_timeout'));
    expect(statementBudgets).toHaveLength(1);
    expect(statementBudgets[0]).toContain(`'${INSTALLATION_SERVER_LOCK_STATEMENT_TIMEOUT_MS}ms'`);
    expect(statements.some(text => text.includes("statement_timeout = '30s'"))).toBe(false);
    expect(
      statements.some(text => text.includes(`lock_timeout = '${INSTALLATION_LOCK_WAIT_MS}ms'`))
    ).toBe(true);
    // The locked section runs one recorded-guild lookup and the bounded
    // Discord removal request.
    expect(
      INSTALLATION_SERVER_LOCK_STATEMENT_TIMEOUT_MS + DISCORD_RELEASE_REMOVAL_TIMEOUT_MS
    ).toBeLessThan(INSTALLATION_LOCK_WAIT_MS);
  });

  it('takes the server lock before lowering the statement budget', async () => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));

    await releasePreviousDiscordGuild(owner, guildId);

    const statements = mockTxExecute.mock.calls.map(([statement]) => statementText(statement));
    const lockIndex = statements.findIndex(text => text.includes('pg_advisory_xact_lock'));
    const budgetIndex = statements.findIndex(text => text.includes('statement_timeout'));
    expect(lockIndex).toBeGreaterThanOrEqual(0);
    expect(budgetIndex).toBeGreaterThan(lockIndex);
  });

  it('renders the connect lock wait from the shared constant', async () => {
    await withWorkspaceInstallationLock('discord', owner, guildId, async () => undefined);

    const statements = mockTxExecute.mock.calls.map(([statement]) => statementText(statement));
    expect(
      statements.some(text => text.includes(`lock_timeout = '${INSTALLATION_LOCK_WAIT_MS}ms'`))
    ).toBe(true);
    expect(statements.some(text => text.includes("lock_timeout = '5s'"))).toBe(false);
  });

  it('serializes the recorded-guild lookup and Discord removal under the server lock', async () => {
    const events: string[] = [];
    mockLimit.mockImplementation(async () => {
      events.push(`lookup:${lockState.depth}`);
      return [];
    });
    jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      events.push(`fetch:${lockState.depth}`);
      return new Response(null, { status: 204 });
    });

    await expect(releasePreviousDiscordGuild(owner, guildId)).resolves.toBeUndefined();

    // Both the recorded-guild lookup and the Discord removal hold the
    // per-server lock so no concurrent connect can claim the guild in between.
    expect(events).toEqual(['lookup:1', 'fetch:1']);
  });

  it.each([204, 404])('leaves the server without reporting a %i answer', async status => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      expect(lockState.depth).toBe(1);
      return new Response(null, { status });
    });

    await expect(releasePreviousDiscordGuild(owner, guildId)).resolves.toBeUndefined();

    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith(
      `https://discord.com/api/v10/users/%40me/guilds/${guildId}`,
      expect.objectContaining({
        method: 'DELETE',
        headers: { Authorization: 'Bot bot-token' },
      })
    );
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('bounds the release removal below the lock wait', async () => {
    const timeoutSpy = jest.spyOn(AbortSignal, 'timeout');
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 204 }));

    await releasePreviousDiscordGuild(owner, guildId);

    expect(timeoutSpy).toHaveBeenCalledWith(DISCORD_RELEASE_REMOVAL_TIMEOUT_MS);
    expect(fetchSpy.mock.calls[0]?.[1]?.signal).toBe(timeoutSpy.mock.results[0]?.value);
  });

  it.each([
    [500, 'response_error'],
    [429, 'rate_limited'],
  ] as const)('reports a %i answer without throwing', async (status, reason) => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status }));

    await expect(releasePreviousDiscordGuild(owner, guildId)).resolves.toBeUndefined();

    expect(mockCaptureException).toHaveBeenCalledWith(expect.any(Error), {
      tags: { source: 'discord_oauth', op: 'release_previous_guild' },
      extra: { guildId, status: 'temporary_failure', reason },
    });
  });

  it('reports an unusable bot token without throwing', async () => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 401 }));

    await expect(releasePreviousDiscordGuild(owner, guildId)).resolves.toBeUndefined();

    expect(mockCaptureException).toHaveBeenCalledWith(expect.any(Error), {
      tags: { source: 'discord_oauth', op: 'release_previous_guild' },
      extra: { guildId, status: 'unavailable', reason: 'rejected_token' },
    });
  });

  it('reports a failed lookup without rejecting', async () => {
    const lookupError = new Error('connection terminated');
    mockLimit.mockRejectedValueOnce(lookupError);
    const fetchSpy = jest.spyOn(globalThis, 'fetch');

    await expect(releasePreviousDiscordGuild(owner, guildId)).resolves.toBeUndefined();

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mockCaptureException).toHaveBeenCalledWith(lookupError, {
      tags: { source: 'discord_oauth', op: 'release_previous_guild' },
      extra: { guildId, outcome: 'lookup_failed' },
    });
  });
});

describe('discord-service bot removal', () => {
  const guildId = '123456789012345678';

  beforeEach(() => {
    jest.restoreAllMocks();
    mockDeleteWhere.mockReset();
  });

  it('removes the bot from the recorded server with the bot token', async () => {
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 204 }));

    await expect(removeBotFromGuild(guildId)).resolves.toEqual({ status: 'left' });

    expect(fetchSpy).toHaveBeenCalledWith(
      `https://discord.com/api/v10/users/%40me/guilds/${guildId}`,
      expect.objectContaining({
        method: 'DELETE',
        headers: { Authorization: 'Bot bot-token' },
      })
    );
  });

  it('treats a 404 answer as a membership that is already gone', async () => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 404 }));

    await expect(removeBotFromGuild(guildId)).resolves.toEqual({ status: 'already_absent' });
  });

  it('reports a 403 answer as a step that needs support', async () => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 403 }));

    await expect(removeBotFromGuild(guildId)).resolves.toEqual({
      status: 'unavailable',
      reason: 'forbidden',
    });
  });

  it.each([
    [429, 'rate_limited'],
    [500, 'response_error'],
    [503, 'response_error'],
  ] as const)('reports a %i answer as a temporary failure', async (status, reason) => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status }));

    await expect(removeBotFromGuild(guildId)).resolves.toEqual({
      status: 'temporary_failure',
      reason,
    });
  });

  it('reports a rejected bot token as unavailable', async () => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 401 }));

    await expect(removeBotFromGuild(guildId)).resolves.toEqual({
      status: 'unavailable',
      reason: 'rejected_token',
    });
  });

  it('reports a transport failure as a temporary failure', async () => {
    jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('socket hang up'));

    await expect(removeBotFromGuild(guildId)).resolves.toEqual({
      status: 'temporary_failure',
      reason: 'network',
    });
  });

  it.each([[null], ['']])('reports a connection without a server id as unavailable', async id => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');

    await expect(removeBotFromGuild(id)).resolves.toEqual({
      status: 'unavailable',
      reason: 'invalid_guild_id',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('reports a malformed server id as unavailable', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');

    await expect(removeBotFromGuild('guild/1')).resolves.toEqual({
      status: 'unavailable',
      reason: 'invalid_guild_id',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('discord-service uninstall', () => {
  const guildId = '123456789012345678';
  const movedGuildId = '223456789012345678';
  const stillMovingGuildId = '323456789012345678';
  const lockState = { depth: 0 };

  beforeEach(() => {
    jest.restoreAllMocks();
    mockCaptureException.mockReset();
    mockLimit.mockReset();
    mockTxReadLimit.mockReset();
    mockTxGuardLimit.mockReset();
    mockDeleteWhere.mockReset();
    mockBotGrantUpdateWhere.mockReset();
    mockTxDeleteReturning.mockReset();
    mockTxExecute.mockReset();
    mockTxExecute.mockResolvedValue([]);
    mockTransaction.mockReset();
    mockTxGuardLimit.mockResolvedValue([]);
    mockTxDeleteReturning.mockResolvedValue([{ id: 'integration-1' }]);
    lockState.depth = 0;
    mockTransaction.mockImplementation(async (operation: (tx: unknown) => Promise<unknown>) => {
      lockState.depth += 1;
      try {
        return await operation({
          execute: mockTxExecute,
          select: mockTxSelect,
          delete: () => ({
            where: (condition: unknown) => {
              mockDeleteWhere(condition);
              return { returning: mockTxDeleteReturning };
            },
          }),
          update: () => ({ set: () => ({ where: mockBotGrantUpdateWhere }) }),
        });
      } finally {
        lockState.depth -= 1;
      }
    });
  });

  it.each([204, 404])(
    'removes the bot and deletes the association on a %i answer',
    async status => {
      mockLimit.mockResolvedValue([buildDiscordIntegration()]);
      mockTxReadLimit.mockResolvedValue([buildDiscordIntegration()]);
      const timeoutSpy = jest.spyOn(AbortSignal, 'timeout');
      const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        expect(lockState.depth).toBe(0);
        return new Response(null, { status });
      });
      const deleteDepths: number[] = [];
      mockDeleteWhere.mockImplementation(async () => {
        deleteDepths.push(lockState.depth);
      });

      await expect(uninstallApp(owner)).resolves.toEqual({ success: true });

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(fetchSpy).toHaveBeenCalledWith(
        `https://discord.com/api/v10/users/%40me/guilds/${guildId}`,
        expect.objectContaining({ method: 'DELETE' })
      );
      expect(timeoutSpy).toHaveBeenCalledWith(DISCORD_DISCONNECT_REMOVAL_TIMEOUT_MS);
      expect(mockDeleteWhere).toHaveBeenCalledTimes(1);
      expect(deleteDepths).toEqual([1]);
      expectRetiredIntegrationIds('integration-1');
      expect(mockCaptureException).not.toHaveBeenCalled();
    }
  );

  it('keeps the association when Discord does not confirm the removal', async () => {
    mockLimit.mockResolvedValue([buildDiscordIntegration()]);
    mockTxReadLimit.mockResolvedValue([buildDiscordIntegration()]);
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 500 }));

    await expect(uninstallApp(owner)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: DISCORD_DISCONNECT_UNCONFIRMED_MESSAGE,
    });
    expect(mockDeleteWhere).not.toHaveBeenCalled();
    expect(mockBotGrantUpdateWhere).not.toHaveBeenCalled();
  });

  it('keeps the association and records the removal reason on a 401 answer', async () => {
    mockLimit.mockResolvedValue([buildDiscordIntegration()]);
    mockTxReadLimit.mockResolvedValue([buildDiscordIntegration()]);
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 401 }));

    await expect(uninstallApp(owner)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: DISCORD_DISCONNECT_NEEDS_SUPPORT_MESSAGE,
    });
    expect(mockDeleteWhere).not.toHaveBeenCalled();
    // The owner's message names no cause, so the event carries the server and
    // the reason for the support step.
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    expect(mockCaptureException).toHaveBeenCalledWith(expect.any(Error), {
      tags: { source: 'discord_disconnect', op: 'guild_removal_unavailable' },
      extra: { guildId, reason: 'rejected_token' },
    });
  });

  it('keeps the association and records the removal reason on a 403 answer', async () => {
    mockLimit.mockResolvedValue([buildDiscordIntegration()]);
    mockTxReadLimit.mockResolvedValue([buildDiscordIntegration()]);
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 403 }));

    await expect(uninstallApp(owner)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: DISCORD_DISCONNECT_NEEDS_SUPPORT_MESSAGE,
    });
    expect(mockDeleteWhere).not.toHaveBeenCalled();
    expect(mockCaptureException).toHaveBeenCalledWith(expect.any(Error), {
      tags: { source: 'discord_disconnect', op: 'guild_removal_unavailable' },
      extra: { guildId, reason: 'forbidden' },
    });
  });

  it('keeps the association when the server cannot be identified', async () => {
    mockLimit.mockResolvedValue([
      buildDiscordIntegration({ platform_installation_id: null, platform_account_id: null }),
    ]);
    const fetchSpy = jest.spyOn(globalThis, 'fetch');

    await expect(uninstallApp(owner)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: DISCORD_DISCONNECT_NEEDS_SUPPORT_MESSAGE,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mockDeleteWhere).not.toHaveBeenCalled();
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it('reports a missing association without calling Discord', async () => {
    mockLimit.mockResolvedValue([]);
    const fetchSpy = jest.spyOn(globalThis, 'fetch');

    await expect(uninstallApp(owner)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it('reports a row that disappears while the lock is held as missing', async () => {
    mockLimit.mockResolvedValue([buildDiscordIntegration()]);
    mockTxReadLimit.mockResolvedValue([]);
    const fetchSpy = jest.spyOn(globalThis, 'fetch');

    await expect(uninstallApp(owner)).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'Discord installation not found',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mockDeleteWhere).not.toHaveBeenCalled();
  });

  it('keeps the row and the membership for a server that is not exclusively its own', async () => {
    mockLimit.mockResolvedValue([buildDiscordIntegration()]);
    mockTxReadLimit.mockResolvedValue([buildDiscordIntegration()]);
    mockTxGuardLimit.mockResolvedValue([{ id: 'other-integration' }]);
    const fetchSpy = jest.spyOn(globalThis, 'fetch');

    await expect(uninstallApp(owner)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: DISCORD_DISCONNECT_NEEDS_SUPPORT_MESSAGE,
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mockDeleteWhere).not.toHaveBeenCalled();
    expect(mockCaptureException).toHaveBeenCalledWith(expect.any(Error), {
      tags: { source: 'discord_disconnect', op: 'shared_server' },
      extra: { guildId },
    });
  });

  it('calls Discord outside the locks and deletes the row under a fresh lock', async () => {
    mockLimit.mockResolvedValue([buildDiscordIntegration()]);
    mockTxReadLimit.mockResolvedValue([buildDiscordIntegration()]);
    const events: string[] = [];
    jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      events.push(`fetch:${lockState.depth}`);
      return new Response(null, { status: 204 });
    });
    mockDeleteWhere.mockImplementation(async () => {
      events.push(`delete:${lockState.depth}`);
    });

    await expect(uninstallApp(owner)).resolves.toEqual({ success: true });

    expect(events).toEqual(['fetch:0', 'delete:1']);
    expect(mockTransaction).toHaveBeenCalledTimes(2);
  });

  it('keeps the row and the bot grants when the row is re-authorized during removal', async () => {
    mockLimit.mockResolvedValue([buildDiscordIntegration({ updated_at: 'before' })]);
    mockTxReadLimit
      .mockResolvedValueOnce([buildDiscordIntegration({ updated_at: 'before' })])
      .mockResolvedValueOnce([buildDiscordIntegration({ updated_at: 'after' })]);
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));

    await expect(uninstallApp(owner)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: DISCORD_DISCONNECT_UNCONFIRMED_MESSAGE,
    });

    expect(mockTransaction).toHaveBeenCalledTimes(2);
    expect(mockDeleteWhere).not.toHaveBeenCalled();
    expect(mockBotGrantUpdateWhere).not.toHaveBeenCalled();
  });

  it('names the owner and the server in the guarded delete', async () => {
    mockLimit.mockResolvedValue([buildDiscordIntegration()]);
    mockTxReadLimit.mockResolvedValue([buildDiscordIntegration()]);
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));

    await expect(uninstallApp(owner)).resolves.toEqual({ success: true });

    const predicate = mockDeleteWhere.mock.calls[0][0];
    const rendered = new PgDialect().sqlToQuery(predicate as SQL);
    // The server id appears twice: once per identifier column the predicate
    // covers.
    expect(rendered.params.filter(param => param === guildId)).toHaveLength(2);
    expect(rendered.params).toContain(owner.id);
    expect(rendered.sql).toContain('"platform_installation_id"');
    expect(rendered.sql).toContain('"platform_account_id"');
  });

  it('follows the row to the server it moved to before removing anything', async () => {
    mockLimit.mockResolvedValue([buildDiscordIntegration()]);
    mockTxReadLimit.mockResolvedValue([
      buildDiscordIntegration({ platform_installation_id: movedGuildId }),
    ]);
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 204 }));

    await expect(uninstallApp(owner)).resolves.toEqual({ success: true });

    expect(mockTransaction).toHaveBeenCalledTimes(3);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith(
      `https://discord.com/api/v10/users/%40me/guilds/${movedGuildId}`,
      expect.objectContaining({ method: 'DELETE' })
    );
    expect(mockDeleteWhere).toHaveBeenCalledTimes(1);

    const rendered = new PgDialect().sqlToQuery(mockDeleteWhere.mock.calls[0][0] as SQL);
    expect(rendered.params).toContain(movedGuildId);
    expect(rendered.params).not.toContain(guildId);
    expectRetiredIntegrationIds('integration-1');

    // The second check names the server the row recorded, not the one the
    // pre-read saw, and the delete follows in a fresh section for that server.
    const serverLocks = mockTxExecute.mock.calls
      .map(([statement]) => statementText(statement))
      .filter(
        text =>
          text.includes('pg_advisory_xact_lock') && !text.includes('integration-installation-owner')
      );
    expect(serverLocks).toHaveLength(3);
    expect(serverLocks[0]).toContain(`integration-installation:discord:${guildId}`);
    expect(serverLocks[1]).toContain(`integration-installation:discord:${movedGuildId}`);
    expect(serverLocks[2]).toContain(`integration-installation:discord:${movedGuildId}`);
  });

  it('stops following a row that is still moving and reports the retryable answer', async () => {
    mockLimit.mockResolvedValue([buildDiscordIntegration()]);
    mockTxReadLimit
      .mockResolvedValueOnce([buildDiscordIntegration({ platform_installation_id: movedGuildId })])
      .mockResolvedValueOnce([
        buildDiscordIntegration({ platform_installation_id: stillMovingGuildId }),
      ]);
    const fetchSpy = jest.spyOn(globalThis, 'fetch');

    await expect(uninstallApp(owner)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: DISCORD_DISCONNECT_UNCONFIRMED_MESSAGE,
    });

    expect(mockTransaction).toHaveBeenCalledTimes(2);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mockDeleteWhere).not.toHaveBeenCalled();
  });

  it('takes the owner lock and the server lock before lowering the statement budget', async () => {
    mockLimit.mockResolvedValue([buildDiscordIntegration()]);
    mockTxReadLimit.mockResolvedValue([buildDiscordIntegration()]);
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));

    await expect(uninstallApp(owner)).resolves.toEqual({ success: true });

    const ran = mockTxExecute.mock.calls.map(([statement]) => statementText(statement));
    const lockIndexes = ran
      .map((text, index) => (text.includes('pg_advisory_xact_lock') ? index : -1))
      .filter(index => index >= 0);
    expect(lockIndexes).toHaveLength(4);
    for (const pair of [0, 2]) {
      expect(ran[lockIndexes[pair]]).toContain(
        `integration-installation-owner:discord:user:${owner.id}`
      );
      expect(ran[lockIndexes[pair + 1]]).toContain(`integration-installation:discord:${guildId}`);

      const budgetIndex = ran.findIndex(
        (text, index) => index > lockIndexes[pair + 1] && text.includes('statement_timeout')
      );
      expect(budgetIndex).toBeGreaterThan(lockIndexes[pair + 1]);
      expect(ran[budgetIndex]).toContain(`'${INSTALLATION_SERVER_LOCK_STATEMENT_TIMEOUT_MS}ms'`);
    }
    expect(ran.some(text => text.includes(`lock_timeout = '${INSTALLATION_LOCK_WAIT_MS}ms'`))).toBe(
      true
    );
  });

  it('budgets each locked section below the lock wait', () => {
    // Each locked section runs at most two statements: row read + ownership
    // check, then row read + delete. The Discord request runs outside both.
    expect(2 * INSTALLATION_SERVER_LOCK_STATEMENT_TIMEOUT_MS).toBeLessThan(
      INSTALLATION_LOCK_WAIT_MS
    );
  });
});

describe('discord-service guild membership probe', () => {
  const guildId = '123456789012345678';

  beforeEach(() => {
    jest.restoreAllMocks();
  });

  it.each([200, 204])('reports presence on a %i answer', async status => {
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(status === 204 ? null : '{}', { status }));

    await expect(probeBotInGuild(guildId)).resolves.toEqual({ status: 'present' });

    expect(fetchSpy).toHaveBeenCalledWith(`https://discord.com/api/v10/guilds/${guildId}`, {
      headers: { Authorization: 'Bot bot-token' },
      signal: expect.anything(),
    });
  });

  it.each([403, 404])('reports absence on a %i answer', async status => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status }));

    await expect(probeBotInGuild(guildId)).resolves.toEqual({ status: 'absent' });
  });

  it('reports a rejected token as unreachable', async () => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 401 }));

    await expect(probeBotInGuild(guildId)).resolves.toEqual({
      status: 'unreachable',
      reason: 'rejected_token',
    });
  });

  it.each([429, 500, 503])('reports a %i answer as unreachable', async status => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status }));

    await expect(probeBotInGuild(guildId)).resolves.toEqual({
      status: 'unreachable',
      reason: 'response_error',
    });
  });

  it('reports a transport failure as unreachable', async () => {
    jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('socket hang up'));

    await expect(probeBotInGuild(guildId)).resolves.toEqual({
      status: 'unreachable',
      reason: 'network',
    });
  });

  it('reports a malformed server id as absent without a request', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');

    await expect(probeBotInGuild('guild/1')).resolves.toEqual({ status: 'absent' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('bounds the request with the timeout it is given', async () => {
    const timeoutSpy = jest.spyOn(AbortSignal, 'timeout');
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }));

    await probeBotInGuild(guildId, 1_234);

    expect(timeoutSpy).toHaveBeenCalledWith(1_234);
    expect(fetchSpy.mock.calls[0]?.[1]?.signal).toBe(timeoutSpy.mock.results[0]?.value);
  });
});

describe('discord-service guild row discard', () => {
  const guildId = '123456789012345678';
  const otherOwner = { type: 'user', id: 'user-2' } satisfies Owner;
  const updatedAt = '2026-11-22T10:00:00.000Z';
  const row = { id: 'integration-1', updatedAt };
  const lockState = { depth: 0 };
  const mockDiscardReturning = jest.fn();

  beforeEach(() => {
    jest.restoreAllMocks();
    mockDeleteWhere.mockReset();
    mockBotGrantUpdateWhere.mockReset();
    mockTxExecute.mockReset();
    mockTxExecute.mockResolvedValue([]);
    mockTransaction.mockReset();
    mockDiscardReturning.mockReset();
    lockState.depth = 0;
    mockTransaction.mockImplementation(async (operation: (tx: unknown) => Promise<unknown>) => {
      lockState.depth += 1;
      try {
        return await operation({
          execute: mockTxExecute,
          select: mockTxSelect,
          delete: () => ({
            where: (condition: unknown) => {
              mockDeleteWhere(condition);
              return { returning: mockDiscardReturning };
            },
          }),
          update: () => ({ set: () => ({ where: mockBotGrantUpdateWhere }) }),
        });
      } finally {
        lockState.depth -= 1;
      }
    });
  });

  it('names the owner, the server, the row, and its write in the delete', async () => {
    mockDiscardReturning.mockResolvedValue([{ id: 'integration-1' }]);

    await expect(discardDiscordGuildRows(owner, guildId, row)).resolves.toBe(1);

    const predicate = mockDeleteWhere.mock.calls[0]?.[0];
    const rendered = new PgDialect().sqlToQuery(predicate as SQL);
    // The server id appears once per identifier column the condition covers.
    expect(rendered.params.filter(param => param === guildId)).toHaveLength(2);
    expect(rendered.params).toContain(owner.id);
    expect(rendered.params).not.toContain(otherOwner.id);
    expect(rendered.params).toContain('integration-1');
    expect(rendered.params).toContain(updatedAt);
    expect(rendered.sql).toContain('"platform_installation_id"');
    expect(rendered.sql).toContain('"platform_account_id"');
    expect(rendered.sql).toContain('"owned_by_user_id"');
    expect(rendered.sql).toContain('"owned_by_organization_id"');
    // Only the write the caller observed, so a connect that commits during the
    // probe keeps the row it wrote, even when a re-authorization keeps the id.
    expect(rendered.sql).toContain('"id" =');
    expect(rendered.sql).toContain('"updated_at" =');
  });

  it('takes the connect owner and server locks before the delete', async () => {
    const deleteDepths: number[] = [];
    mockDeleteWhere.mockImplementation(() => {
      deleteDepths.push(lockState.depth);
    });
    mockDiscardReturning.mockResolvedValue([{ id: 'integration-1' }]);

    await discardDiscordGuildRows(owner, guildId, row);

    const statements = mockTxExecute.mock.calls.map(([statement]) => statementText(statement));
    const ownerLock = `integration-installation-owner:discord:user:${owner.id}`;
    expect(statements.some(text => text.includes(ownerLock))).toBe(true);
    expect(statements.some(text => text.includes(`:discord:${guildId}`))).toBe(true);
    expect(deleteDepths).toEqual([1]);
  });

  it('reports the row it removed and retires its bot grants', async () => {
    mockDiscardReturning.mockResolvedValue([{ id: 'integration-1' }]);

    await expect(discardDiscordGuildRows(owner, guildId, row)).resolves.toBe(1);
    expectRetiredIntegrationIds('integration-1');
  });

  it('reports no removal when the owner records no such row', async () => {
    mockDiscardReturning.mockResolvedValue([]);

    await expect(discardDiscordGuildRows(owner, guildId, row)).resolves.toBe(0);
    expect(mockBotGrantUpdateWhere).not.toHaveBeenCalled();
  });

  it('deletes nothing and takes no lock when the row names no id', async () => {
    await expect(discardDiscordGuildRows(owner, guildId, { id: '', updatedAt })).resolves.toBe(0);

    expect(mockTransaction).not.toHaveBeenCalled();
    expect(mockDeleteWhere).not.toHaveBeenCalled();
    expect(mockBotGrantUpdateWhere).not.toHaveBeenCalled();
  });
});

describe('discord-service database-only removal', () => {
  const lockState = { depth: 0 };

  beforeEach(() => {
    jest.restoreAllMocks();
    mockLimit.mockReset();
    mockDeleteWhere.mockReset();
    mockBotGrantUpdateWhere.mockReset();
    mockTxDeleteReturning.mockReset();
    mockTransaction.mockReset();
    mockTxDeleteReturning.mockResolvedValue([{ id: 'integration-1' }]);
    lockState.depth = 0;
    mockTransaction.mockImplementation(async (operation: (tx: unknown) => Promise<unknown>) => {
      lockState.depth += 1;
      try {
        return await operation({
          delete: () => ({
            where: (condition: unknown) => {
              mockDeleteWhere(condition);
              return { returning: mockTxDeleteReturning };
            },
          }),
          update: () => ({ set: () => ({ where: mockBotGrantUpdateWhere }) }),
        });
      } finally {
        lockState.depth -= 1;
      }
    });
  });

  it('retires the bot grants of the row it removes without the bot', async () => {
    mockLimit.mockResolvedValue([buildDiscordIntegration()]);
    const fetchSpy = jest.spyOn(globalThis, 'fetch');

    await expect(removeDbRowOnly(owner)).resolves.toEqual({ success: true });

    expect(fetchSpy).not.toHaveBeenCalled();
    expectRetiredIntegrationIds('integration-1');
  });

  it('reports a missing association without removing anything', async () => {
    mockLimit.mockResolvedValue([]);

    await expect(removeDbRowOnly(owner)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mockTransaction).not.toHaveBeenCalled();
    expect(mockBotGrantUpdateWhere).not.toHaveBeenCalled();
  });
});

describe('discord-service guild membership probe without a token', () => {
  const guildId = '123456789012345678';

  it('reports an unconfigured bot token as unreachable without a request', async () => {
    delete process.env.DISCORD_BOT_TOKEN;
    const fetchSpy = jest.spyOn(globalThis, 'fetch');

    await expect(probeBotInGuild(guildId)).resolves.toEqual({
      status: 'unreachable',
      reason: 'not_configured',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
