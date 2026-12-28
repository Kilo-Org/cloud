jest.mock('@kilocode/web-shared/lib/drizzle', () => {
  const createMockDb = () => ({
    select: jest.fn(),
    transaction: jest.fn(),
    update: jest.fn(),
  });
  return { db: createMockDb(), readDb: createMockDb() };
});

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  OPENAI_CLIENT_ID: 'test-client-id',
}));

jest.mock('@kilocode/web-shared/lib/auth/openai/config', () => ({
  OPENAI_TOKEN_ENDPOINT: 'https://auth.openai.com/api/accounts/oauth/token',
  OPENAI_RESOURCE: 'https://api.openai.com/v1',
}));

import { db, readDb } from '@kilocode/web-shared/lib/drizzle';
import type { OpenAiChatGptConnectionEnvelope } from '@kilocode/db/schema-types';
import { decryptApiKey } from '@kilocode/web-shared/lib/ai-gateway/byok/encryption';
import { OPENAI_CLIENT_ID } from '@kilocode/web-shared/lib/config.server';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import {
  fetchWithFakeByokKms,
  TEST_BYOK_DATA_KEY,
  useFakeByokKms,
} from '@kilocode/web-shared/tests/helpers/byok-kms.helper';
import { sealedOpenAiChatGptConnectionColumns } from '@kilocode/web-shared/tests/helpers/openai-chatgpt-connection.helper';
import {
  OPENAI_TOKEN_ENDPOINT,
  OPENAI_RESOURCE,
} from '@kilocode/web-shared/lib/auth/openai/config';
import {
  OPENAI_CHATGPT_RECONNECT_MESSAGE,
  OPENAI_CHATGPT_REFRESH_MAX_BACKOFF_MS,
  OPENAI_CHATGPT_REFRESH_MAX_ATTEMPTS,
  OPENAI_CHATGPT_REFRESH_REQUEST_TIMEOUT_MS,
  resolveOpenAiChatGptAccessToken,
  type OpenAiChatGptAccessTokenOutcome,
} from './refresh';
import {
  decryptOpenAiChatGptConnection,
  openAiChatGptOwnerKey,
  type OpenAiChatGptOwner,
} from './store';
import { OpenAiChatGptConnectionSchema, type OpenAiChatGptConnection } from './types';
import {
  invalidateOpenAiChatGptAccessTokenCache,
  openAiChatGptAccessTokenCacheGeneration,
  readOpenAiChatGptAccessTokenCache,
  resetOpenAiChatGptAccessTokenCacheForTest,
} from './access-token-cache';

type MockDb = {
  select: jest.Mock;
  transaction: jest.Mock;
  update: jest.Mock;
};

type StoredRow = {
  kilo_user_id: string;
  organization_id: string | null;
  is_shared_services: boolean;
  encrypted_connection_envelope: OpenAiChatGptConnectionEnvelope | null;
  is_enabled: boolean;
};

const TEST_USER_ID = 'user-1';
// The refresh reads the client secret per call, so the environment value set here is the one sent.
const OPENAI_CLIENT_SECRET = '  synthetic+client%:/=  ';
const originalClientSecret = process.env.OPENAI_CLIENT_SECRET;
beforeEach(() => {
  process.env.OPENAI_CLIENT_SECRET = OPENAI_CLIENT_SECRET;
});
afterEach(() => {
  if (originalClientSecret === undefined) delete process.env.OPENAI_CLIENT_SECRET;
  else process.env.OPENAI_CLIENT_SECRET = originalClientSecret;
});
const USER_OWNER: OpenAiChatGptOwner = { kiloUserId: TEST_USER_ID, organizationId: null };

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function buildConnection(
  overrides: Partial<OpenAiChatGptConnection> = {}
): OpenAiChatGptConnection {
  return {
    access_token: 'stored-access-token',
    refresh_token: 'stored-refresh-token',
    expires_at: nowSeconds() - 10,
    scope: 'openid profile email offline_access',
    token_type: 'Bearer',
    issuer: 'https://auth.openai.com',
    client_id: 'test-client-id',
    subject: 'subject-1',
    email: 'user@example.com',
    connected_at: '2026-09-16T00:00:00.000Z',
    status: 'connected',
    ...overrides,
  };
}

function encryptedRow(connection: OpenAiChatGptConnection): StoredRow {
  return {
    kilo_user_id: TEST_USER_ID,
    organization_id: null,
    is_shared_services: false,
    ...sealedOpenAiChatGptConnectionColumns(connection),
    is_enabled: true,
  };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    json: async () => body,
  } as unknown as Response;
}

/** The payload a write stored in its envelope. */
function decodeStored(setCall: Record<string, unknown>): OpenAiChatGptConnection {
  const envelope = setCall.encrypted_connection_envelope as OpenAiChatGptConnectionEnvelope;
  return OpenAiChatGptConnectionSchema.parse(
    JSON.parse(decryptApiKey(envelope.encrypted_data, TEST_BYOK_DATA_KEY))
  );
}

function expectedBasicAuth(): string {
  return `Basic ${Buffer.from(
    `${encodeURIComponent(OPENAI_CLIENT_ID)}:${encodeURIComponent(OPENAI_CLIENT_SECRET)}`
  ).toString('base64')}`;
}

/**
 * Records the delays passed to `setTimeout` and fires each timer immediately,
 * so a test can assert the backoff without waiting for it.
 */
function captureRetryDelays(): { values: number[]; restore: () => void } {
  const values: number[] = [];
  const spy = jest.spyOn(global, 'setTimeout').mockImplementation(((
    callback: () => void,
    delay?: number
  ) => {
    if (typeof delay === 'number') values.push(delay);
    callback();
    return 0 as unknown as ReturnType<typeof setTimeout>;
  }) as unknown as typeof setTimeout);
  return { values, restore: () => spy.mockRestore() };
}

describe('resolveOpenAiChatGptAccessToken', () => {
  const mockDb = db as unknown as MockDb;
  const mockReadDb = readDb as unknown as MockDb;
  const fetchMock = jest.fn();
  const kms = useFakeByokKms();

  let storedRow: StoredRow | null = null;
  // Set to make the replica read in the fast path differ from the primary read of `storedRow`.
  let replicaOverride: StoredRow | null | undefined;
  const txUpdateSetCalls: Array<Record<string, unknown>> = [];
  const markUpdateSetCalls: Array<Record<string, unknown>> = [];

  const replicaSelectChain = () => ({
    from: jest.fn(() => ({
      where: jest.fn(() => ({
        limit: jest.fn(() => {
          const row = replicaOverride === undefined ? storedRow : replicaOverride;
          return Promise.resolve(row ? [row] : []);
        }),
      })),
    })),
  });

  const primarySelectChain = () => ({
    from: jest.fn(() => ({
      where: jest.fn(() => ({
        limit: jest.fn(() => Promise.resolve(storedRow ? [storedRow] : [])),
      })),
    })),
  });

  const txSelectChain = () => ({
    from: jest.fn(() => ({
      where: jest.fn(() => ({
        for: jest.fn(() => ({
          limit: jest.fn(() => Promise.resolve(storedRow ? [storedRow] : [])),
        })),
      })),
    })),
  });

  beforeEach(() => {
    storedRow = null;
    replicaOverride = undefined;
    txUpdateSetCalls.length = 0;
    markUpdateSetCalls.length = 0;
    resetOpenAiChatGptAccessTokenCacheForTest();
    fetchMock.mockReset();
    global.fetch = fetchWithFakeByokKms(
      OPENAI_TOKEN_ENDPOINT,
      fetchMock as unknown as typeof fetch
    );

    mockDb.select.mockReset();
    mockDb.select.mockImplementation(primarySelectChain);

    mockReadDb.select.mockReset();
    mockReadDb.select.mockImplementation(replicaSelectChain);

    mockDb.update.mockReset();
    mockDb.update.mockImplementation(() => ({
      set: jest.fn((values: Record<string, unknown>) => {
        markUpdateSetCalls.push(values);
        return { where: jest.fn(() => Promise.resolve(undefined)) };
      }),
    }));

    mockDb.transaction.mockReset();
    mockDb.transaction.mockImplementation(async (callback: (tx: unknown) => unknown) =>
      callback({
        select: jest.fn(txSelectChain),
        update: jest.fn(() => ({
          set: jest.fn((values: Record<string, unknown>) => {
            txUpdateSetCalls.push(values);
            return { where: jest.fn(() => Promise.resolve(undefined)) };
          }),
        })),
      })
    );
  });

  afterEach(() => jest.restoreAllMocks());

  it('does not refresh or take the lock when the selected client secret is denied', async () => {
    storedRow = encryptedRow(buildConnection());
    const previousReader = globalThis.__kilocodeServerSecretRead;
    const name = 'OPENAI_CLIENT_SECRET';
    const read = jest.fn(async (requestedName: string, fallback: string) => {
      if (requestedName === name) throw new Error('synthetic-denied-marker');
      return fallback;
    });
    installServerSecretRead(Object.assign(read, { fromSts: (key: string) => key === name }));
    try {
      await expect(resolveOpenAiChatGptAccessToken(USER_OWNER)).resolves.toEqual({
        kind: 'failed',
      });
      expect(read).toHaveBeenCalledWith(name, '');
      expect(fetchMock).not.toHaveBeenCalled();
      expect(mockDb.transaction).not.toHaveBeenCalled();
    } finally {
      globalThis.__kilocodeServerSecretRead = previousReader;
    }
  });

  it('returns a fresh access token without any network call', async () => {
    storedRow = encryptedRow(buildConnection({ expires_at: nowSeconds() + 3600 }));

    await expect(resolveOpenAiChatGptAccessToken(USER_OWNER)).resolves.toEqual({
      kind: 'access_token',
      accessToken: 'stored-access-token',
      credentialKeyId: storedRow.encrypted_connection_envelope?.key_id,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockDb.transaction).not.toHaveBeenCalled();
  });

  it('reuses a valid access token across sequential resolutions without another read or decrypt', async () => {
    storedRow = encryptedRow(buildConnection({ expires_at: nowSeconds() + 3600 }));

    const first = await resolveOpenAiChatGptAccessToken(USER_OWNER);
    expect(mockReadDb.select).toHaveBeenCalledTimes(1);
    expect(kms.requests.filter(request => request.path === '/decrypt')).toHaveLength(1);

    mockReadDb.select.mockClear();
    kms.requests.length = 0;
    fetchMock.mockClear();

    await expect(resolveOpenAiChatGptAccessToken(USER_OWNER)).resolves.toEqual(first);
    expect(mockDb.select).not.toHaveBeenCalled();
    expect(mockReadDb.select).not.toHaveBeenCalled();
    expect(kms.requests.filter(request => request.path === '/decrypt')).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not serve a cached token past its refresh-free usability deadline', async () => {
    const baseNow = Date.now();
    const baseSeconds = Math.floor(baseNow / 1000);
    storedRow = encryptedRow(
      buildConnection({
        access_token: 'short-lived-access-token',
        expires_at: baseSeconds + 20,
        earliest_refresh_at: baseSeconds + 100,
      })
    );

    await expect(resolveOpenAiChatGptAccessToken(USER_OWNER)).resolves.toEqual({
      kind: 'access_token',
      accessToken: 'short-lived-access-token',
      credentialKeyId: expect.any(String),
    });

    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(baseNow + 25_000);
    try {
      fetchMock.mockResolvedValue(
        jsonResponse({ access_token: 'refreshed-access-token', expires_in: 3600 })
      );
      await expect(resolveOpenAiChatGptAccessToken(USER_OWNER)).resolves.toEqual({
        kind: 'access_token',
        accessToken: 'refreshed-access-token',
        credentialKeyId: expect.any(String),
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('reuses a prefetched connection without a replica read or KMS decrypt', async () => {
    const connection = buildConnection({ expires_at: nowSeconds() + 3600 });
    const prefetched = {
      connection,
      isEnabled: true,
      createdBy: TEST_USER_ID,
      credentialKeyId: 'prefetched-credential-key-id',
    };

    await expect(resolveOpenAiChatGptAccessToken(USER_OWNER, prefetched)).resolves.toEqual({
      kind: 'access_token',
      accessToken: 'stored-access-token',
      credentialKeyId: 'prefetched-credential-key-id',
    });
    expect(mockDb.select).not.toHaveBeenCalled();
    expect(mockDb.transaction).not.toHaveBeenCalled();
    expect(kms.requests).toEqual([]);
  });

  it('rejects a prefetched connection invalidated before resolution and never caches it', async () => {
    const prefetched = {
      connection: buildConnection({
        access_token: 'stale-access-token',
        expires_at: nowSeconds() + 3600,
      }),
      isEnabled: true,
      createdBy: TEST_USER_ID,
      credentialKeyId: 'prefetched-credential-key-id',
    };
    const prefetchedGeneration = openAiChatGptAccessTokenCacheGeneration();
    invalidateOpenAiChatGptAccessTokenCache(openAiChatGptOwnerKey(USER_OWNER));
    storedRow = encryptedRow(
      buildConnection({
        access_token: 'fresh-access-token',
        expires_at: nowSeconds() + 3600,
      })
    );

    await expect(
      resolveOpenAiChatGptAccessToken(USER_OWNER, prefetched, prefetchedGeneration)
    ).resolves.toEqual({
      kind: 'access_token',
      accessToken: 'fresh-access-token',
      credentialKeyId: storedRow.encrypted_connection_envelope?.key_id,
    });
    expect(mockDb.select).toHaveBeenCalledTimes(1);

    mockDb.select.mockClear();
    await expect(resolveOpenAiChatGptAccessToken(USER_OWNER)).resolves.toEqual({
      kind: 'access_token',
      accessToken: 'fresh-access-token',
      credentialKeyId: storedRow.encrypted_connection_envelope?.key_id,
    });
    expect(mockDb.select).not.toHaveBeenCalled();
    expect(readOpenAiChatGptAccessTokenCache(openAiChatGptOwnerKey(USER_OWNER))?.accessToken).toBe(
      'fresh-access-token'
    );
  });

  it('ignores a prefetched disabled connection and reads the replica row', async () => {
    storedRow = encryptedRow(
      buildConnection({
        access_token: 'replica-access-token',
        expires_at: nowSeconds() + 3600,
      })
    );
    const prefetched = {
      connection: buildConnection({
        access_token: 'prefetched-access-token',
        expires_at: nowSeconds() + 3600,
      }),
      isEnabled: false,
      createdBy: TEST_USER_ID,
      credentialKeyId: 'prefetched-credential-key-id',
    };

    await expect(resolveOpenAiChatGptAccessToken(USER_OWNER, prefetched)).resolves.toEqual({
      kind: 'access_token',
      accessToken: 'replica-access-token',
      credentialKeyId: storedRow.encrypted_connection_envelope?.key_id,
    });
    expect(mockReadDb.select).toHaveBeenCalled();
    expect(kms.requests.filter(request => request.path === '/decrypt')).toHaveLength(1);
    expect(mockDb.transaction).not.toHaveBeenCalled();
  });

  it('reads and decrypts the replica row when the prefetched connection has no credential key id', async () => {
    storedRow = encryptedRow(
      buildConnection({
        access_token: 'replica-access-token',
        expires_at: nowSeconds() + 3600,
      })
    );
    const prefetched = {
      connection: buildConnection({
        access_token: 'prefetched-access-token',
        expires_at: nowSeconds() + 3600,
      }),
      isEnabled: true,
      createdBy: TEST_USER_ID,
    };

    await expect(resolveOpenAiChatGptAccessToken(USER_OWNER, prefetched)).resolves.toEqual({
      kind: 'access_token',
      accessToken: 'replica-access-token',
      credentialKeyId: storedRow.encrypted_connection_envelope?.key_id,
    });
    expect(mockReadDb.select).toHaveBeenCalled();
    expect(kms.requests.filter(request => request.path === '/decrypt')).toHaveLength(1);
    expect(mockDb.transaction).not.toHaveBeenCalled();
  });

  it('serves a still-valid token without refreshing before earliest_refresh_at', async () => {
    storedRow = encryptedRow(
      buildConnection({
        expires_at: nowSeconds() + 30,
        earliest_refresh_at: nowSeconds() + 300,
      })
    );

    await expect(resolveOpenAiChatGptAccessToken(USER_OWNER)).resolves.toEqual({
      kind: 'access_token',
      accessToken: 'stored-access-token',
      credentialKeyId: expect.any(String),
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refreshes an expired token even when earliest_refresh_at is still ahead', async () => {
    storedRow = encryptedRow(buildConnection({ earliest_refresh_at: nowSeconds() + 300 }));
    fetchMock.mockResolvedValue(
      jsonResponse({ access_token: 'new-access-token', expires_in: 3600 })
    );

    await expect(resolveOpenAiChatGptAccessToken(USER_OWNER)).resolves.toEqual({
      kind: 'access_token',
      accessToken: 'new-access-token',
      credentialKeyId: expect.any(String),
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('stores earliest_refresh_at returned by the refresh response', async () => {
    storedRow = encryptedRow(buildConnection());
    const earliestRefreshAt = nowSeconds() + 600;
    fetchMock.mockResolvedValue(
      jsonResponse({
        access_token: 'new-access-token',
        expires_in: 3600,
        earliest_refresh_at: earliestRefreshAt,
      })
    );

    await resolveOpenAiChatGptAccessToken(USER_OWNER);

    expect(decodeStored(txUpdateSetCalls[0]).earliest_refresh_at).toBe(earliestRefreshAt);
  });

  it('clears a stored earliest_refresh_at when the refresh response omits it', async () => {
    storedRow = encryptedRow(buildConnection({ earliest_refresh_at: nowSeconds() - 1 }));
    fetchMock.mockResolvedValue(
      jsonResponse({ access_token: 'new-access-token', expires_in: 3600 })
    );

    await resolveOpenAiChatGptAccessToken(USER_OWNER);

    expect(decodeStored(txUpdateSetCalls[0]).earliest_refresh_at).toBeUndefined();
  });

  it('reports no connection when no row is stored', async () => {
    storedRow = null;

    await expect(resolveOpenAiChatGptAccessToken(USER_OWNER)).resolves.toEqual({
      kind: 'no_connection',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('performs the token request outside the commit transaction while it is in flight', async () => {
    storedRow = encryptedRow(buildConnection());
    const events: string[] = [];
    mockDb.transaction.mockImplementation(async (callback: (tx: unknown) => unknown) => {
      events.push('transaction:start');
      try {
        return await callback({
          select: jest.fn(txSelectChain),
          update: jest.fn(() => ({
            set: jest.fn((values: Record<string, unknown>) => {
              events.push('transaction:write');
              txUpdateSetCalls.push(values);
              return { where: jest.fn(() => Promise.resolve(undefined)) };
            }),
          })),
        });
      } finally {
        events.push('transaction:end');
      }
    });
    const fetchStarted = Promise.withResolvers<void>();
    const fetchResponse = Promise.withResolvers<Response>();
    fetchMock.mockImplementation(async () => {
      events.push('fetch:start');
      fetchStarted.resolve();
      const response = await fetchResponse.promise;
      events.push('fetch:end');
      return response;
    });

    const refresh = resolveOpenAiChatGptAccessToken(USER_OWNER);
    await fetchStarted.promise;
    // The token request is parked mid-flight: no transaction may start until it answers.
    expect(events).toEqual(['fetch:start']);
    expect(mockDb.transaction).not.toHaveBeenCalled();

    fetchResponse.resolve(jsonResponse({ access_token: 'new-access-token', expires_in: 3600 }));

    await expect(refresh).resolves.toEqual({
      kind: 'access_token',
      accessToken: 'new-access-token',
      credentialKeyId: expect.any(String),
    });

    // The external OAuth exchange runs before any transaction starts; the short
    // commit transaction only locks the row and writes the rotated tokens.
    expect(events).toEqual([
      'fetch:start',
      'fetch:end',
      'transaction:start',
      'transaction:write',
      'transaction:end',
    ]);
  });

  it('writes nothing and caches nothing when the row is deleted while a successful token rotation is in flight', async () => {
    storedRow = encryptedRow(buildConnection());
    fetchMock.mockImplementation(async () => {
      // The connection is deleted after the primary read but while the token
      // request is in flight; the commit must not write or cache the rotated pair.
      storedRow = null;
      return jsonResponse({ access_token: 'rotated-access-token', expires_in: 3600 });
    });

    await expect(resolveOpenAiChatGptAccessToken(USER_OWNER)).resolves.toEqual({
      kind: 'no_connection',
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(txUpdateSetCalls).toHaveLength(0);
    expect(markUpdateSetCalls).toHaveLength(0);
    expect(readOpenAiChatGptAccessTokenCache(openAiChatGptOwnerKey(USER_OWNER))).toBeNull();
  });

  it('returns no connection without writing when the row is deleted before the rotation commit lock', async () => {
    storedRow = encryptedRow(buildConnection());
    fetchMock.mockResolvedValue(
      jsonResponse({ access_token: 'rotated-access-token', expires_in: 3600 })
    );
    mockDb.transaction.mockImplementation(async (callback: (tx: unknown) => unknown) => {
      // The OAuth response has arrived, but the row is deleted before the
      // commit transaction acquires the FOR UPDATE row lock.
      storedRow = null;
      return await callback({
        select: jest.fn(txSelectChain),
        update: jest.fn(() => ({
          set: jest.fn((values: Record<string, unknown>) => {
            txUpdateSetCalls.push(values);
            return { where: jest.fn(() => Promise.resolve(undefined)) };
          }),
        })),
      });
    });

    await expect(resolveOpenAiChatGptAccessToken(USER_OWNER)).resolves.toEqual({
      kind: 'no_connection',
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(txUpdateSetCalls).toHaveLength(0);
    expect(markUpdateSetCalls).toHaveLength(0);
    expect(readOpenAiChatGptAccessTokenCache(openAiChatGptOwnerKey(USER_OWNER))).toBeNull();
  });

  it('writes nothing when the row is deleted while a terminal refresh failure is in flight', async () => {
    storedRow = encryptedRow(buildConnection());
    fetchMock.mockImplementation(async () => {
      storedRow = null;
      return jsonResponse({ error: 'invalid_grant' }, 400);
    });

    await expect(resolveOpenAiChatGptAccessToken(USER_OWNER)).resolves.toEqual({
      kind: 'no_connection',
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(txUpdateSetCalls).toHaveLength(0);
    expect(markUpdateSetCalls).toHaveLength(0);
  });

  it('does not overwrite a credential replaced while the token request is in flight', async () => {
    storedRow = encryptedRow(buildConnection());
    let replacementKeyId: string | undefined;
    fetchMock.mockImplementation(async () => {
      // A reconnect or sibling rotation replaces the credential while this
      // request is in flight.
      storedRow = encryptedRow(
        buildConnection({
          access_token: 'reconnected-access-token',
          refresh_token: 'reconnected-refresh-token',
          expires_at: nowSeconds() + 3600,
        })
      );
      replacementKeyId = storedRow.encrypted_connection_envelope?.key_id;
      return jsonResponse({ access_token: 'stale-rotated-token', expires_in: 3600 });
    });

    const outcome = await resolveOpenAiChatGptAccessToken(USER_OWNER);

    expect(outcome).toEqual({
      kind: 'access_token',
      accessToken: 'reconnected-access-token',
      credentialKeyId: replacementKeyId,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(txUpdateSetCalls).toHaveLength(0);
    expect(markUpdateSetCalls).toHaveLength(0);
  });

  it('caches and reuses a replacement credential adopted after a concurrent invalidation', async () => {
    storedRow = encryptedRow(buildConnection());
    let replacementKeyId: string | undefined;
    fetchMock.mockImplementation(async () => {
      // A reconnect or sibling rotation replaces the credential and invalidates
      // the access-token cache while this token request is in flight.
      storedRow = encryptedRow(
        buildConnection({
          access_token: 'replacement-access-token',
          refresh_token: 'replacement-refresh-token',
          expires_at: nowSeconds() + 3600,
        })
      );
      replacementKeyId = storedRow.encrypted_connection_envelope?.key_id;
      invalidateOpenAiChatGptAccessTokenCache(openAiChatGptOwnerKey(USER_OWNER));
      return jsonResponse({ access_token: 'stale-rotated-token', expires_in: 3600 });
    });

    const outcome = await resolveOpenAiChatGptAccessToken(USER_OWNER);

    expect(outcome).toEqual({
      kind: 'access_token',
      accessToken: 'replacement-access-token',
      credentialKeyId: replacementKeyId,
    });
    expect(replacementKeyId).toEqual(expect.any(String));
    expect(txUpdateSetCalls).toHaveLength(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(readOpenAiChatGptAccessTokenCache(openAiChatGptOwnerKey(USER_OWNER))).toMatchObject({
      accessToken: 'replacement-access-token',
      credentialKeyId: replacementKeyId,
    });

    mockReadDb.select.mockClear();
    mockDb.select.mockClear();
    kms.requests.length = 0;
    fetchMock.mockClear();

    await expect(resolveOpenAiChatGptAccessToken(USER_OWNER)).resolves.toEqual(outcome);
    expect(mockDb.select).not.toHaveBeenCalled();
    expect(mockReadDb.select).not.toHaveBeenCalled();
    expect(kms.requests.filter(request => request.path === '/decrypt')).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not cache a replacement invalidated while it is read from the primary', async () => {
    storedRow = encryptedRow(buildConnection());
    let replacementKeyId: string | undefined;
    fetchMock.mockImplementation(async () => {
      // A concurrent reconnect replaces the credential and invalidates the cache
      // while this token request is in flight.
      storedRow = encryptedRow(
        buildConnection({
          access_token: 'replacement-access-token',
          refresh_token: 'replacement-refresh-token',
          expires_at: nowSeconds() + 3600,
        })
      );
      replacementKeyId = storedRow.encrypted_connection_envelope?.key_id;
      invalidateOpenAiChatGptAccessTokenCache(openAiChatGptOwnerKey(USER_OWNER));
      return jsonResponse({ access_token: 'stale-rotated-token', expires_in: 3600 });
    });

    let primarySelects = 0;
    mockDb.select.mockImplementation(() => {
      primarySelects += 1;
      if (primarySelects === 2) {
        // A second mutation invalidates the cache while the post-conflict
        // resolution is reading the replacement row from the primary.
        invalidateOpenAiChatGptAccessTokenCache(openAiChatGptOwnerKey(USER_OWNER));
      }
      return primarySelectChain();
    });

    const outcome = await resolveOpenAiChatGptAccessToken(USER_OWNER);

    expect(primarySelects).toBe(2);
    expect(outcome).toEqual({
      kind: 'access_token',
      accessToken: 'replacement-access-token',
      credentialKeyId: replacementKeyId,
    });
    expect(replacementKeyId).toEqual(expect.any(String));
    expect(txUpdateSetCalls).toHaveLength(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(readOpenAiChatGptAccessTokenCache(openAiChatGptOwnerKey(USER_OWNER))).toBeNull();
  });

  it('does not clear a credential replaced while a terminal refresh failure is in flight', async () => {
    storedRow = encryptedRow(buildConnection());
    let replacementKeyId: string | undefined;
    fetchMock.mockImplementation(async () => {
      storedRow = encryptedRow(
        buildConnection({
          access_token: 'reconnected-access-token',
          refresh_token: 'reconnected-refresh-token',
          expires_at: nowSeconds() + 3600,
        })
      );
      replacementKeyId = storedRow.encrypted_connection_envelope?.key_id;
      return jsonResponse({ error: 'invalid_grant' }, 400);
    });

    const outcome = await resolveOpenAiChatGptAccessToken(USER_OWNER);

    expect(outcome).toEqual({
      kind: 'access_token',
      accessToken: 'reconnected-access-token',
      credentialKeyId: replacementKeyId,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(txUpdateSetCalls).toHaveLength(0);
    expect(markUpdateSetCalls).toHaveLength(0);
  });

  it('supersedes a terminal failure of the same credential committed while a successful rotation is in flight', async () => {
    storedRow = encryptedRow(buildConnection());
    const sourceKeyId = storedRow.encrypted_connection_envelope?.key_id;
    if (!sourceKeyId) throw new Error('expected a stored credential key id');
    fetchMock.mockImplementation(async () => {
      // A sibling using the same credential got a terminal error and committed
      // first, replacing the row with an errored envelope before this response.
      const errored = encryptedRow(
        buildConnection({
          access_token: '',
          refresh_token: undefined,
          expires_at: 0,
          status: 'error',
          error_message: OPENAI_CHATGPT_RECONNECT_MESSAGE,
        })
      );
      const siblingEnvelope = errored.encrypted_connection_envelope;
      if (!siblingEnvelope) throw new Error('expected a sibling envelope');
      storedRow = {
        ...errored,
        encrypted_connection_envelope: {
          ...siblingEnvelope,
          terminal_failure_for_key_id: sourceKeyId,
        },
      };
      return jsonResponse({
        access_token: 'winner-access-token',
        refresh_token: 'winner-refresh-token',
        expires_in: 3600,
      });
    });

    await expect(resolveOpenAiChatGptAccessToken(USER_OWNER)).resolves.toEqual({
      kind: 'access_token',
      accessToken: 'winner-access-token',
      credentialKeyId: expect.any(String),
    });

    expect(txUpdateSetCalls).toHaveLength(1);
    expect(decodeStored(txUpdateSetCalls[0])).toMatchObject({
      status: 'connected',
      access_token: 'winner-access-token',
      refresh_token: 'winner-refresh-token',
    });
    const envelope = txUpdateSetCalls[0]
      .encrypted_connection_envelope as OpenAiChatGptConnectionEnvelope;
    expect(envelope).not.toHaveProperty('terminal_failure_for_key_id');
  });

  it('does not overwrite a terminal failure of a different credential committed while a rotation is in flight', async () => {
    storedRow = encryptedRow(buildConnection());
    fetchMock.mockImplementation(async () => {
      const errored = encryptedRow(
        buildConnection({
          access_token: '',
          refresh_token: undefined,
          expires_at: 0,
          status: 'error',
          error_message: OPENAI_CHATGPT_RECONNECT_MESSAGE,
        })
      );
      const siblingEnvelope = errored.encrypted_connection_envelope;
      if (!siblingEnvelope) throw new Error('expected a sibling envelope');
      storedRow = {
        ...errored,
        encrypted_connection_envelope: {
          ...siblingEnvelope,
          terminal_failure_for_key_id: 'another-credential-key-id',
        },
      };
      return jsonResponse({ access_token: 'stale-rotated-token', expires_in: 3600 });
    });

    await expect(resolveOpenAiChatGptAccessToken(USER_OWNER)).resolves.toEqual({
      kind: 'no_connection',
    });

    expect(txUpdateSetCalls).toHaveLength(0);
  });

  it('does not re-enable a row disabled while the token request is in flight', async () => {
    storedRow = encryptedRow(buildConnection());
    const current = storedRow;
    if (!current) throw new Error('expected a stored row');
    fetchMock.mockImplementation(async () => {
      storedRow = { ...current, is_enabled: false };
      return jsonResponse({ access_token: 'rotated-access-token', expires_in: 3600 });
    });

    await expect(resolveOpenAiChatGptAccessToken(USER_OWNER)).resolves.toEqual({
      kind: 'no_connection',
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    // The rotated credential is still persisted, without turning the row back on.
    expect(txUpdateSetCalls).toHaveLength(1);
    expect(txUpdateSetCalls[0].is_enabled).toBe(false);
    expect(decodeStored(txUpdateSetCalls[0]).access_token).toBe('rotated-access-token');
  });

  it('clears a credential whose terminal failure commits while the row is disabled', async () => {
    storedRow = encryptedRow(buildConnection());
    const current = storedRow;
    if (!current) throw new Error('expected a stored row');
    fetchMock.mockImplementation(async () => {
      storedRow = { ...current, is_enabled: false };
      return jsonResponse({ error: 'invalid_grant' }, 400);
    });

    await expect(resolveOpenAiChatGptAccessToken(USER_OWNER)).resolves.toEqual({
      kind: 'no_connection',
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(txUpdateSetCalls).toHaveLength(1);
    expect(txUpdateSetCalls[0]).not.toHaveProperty('is_enabled');
    const persisted = decodeStored(txUpdateSetCalls[0]);
    expect(persisted).toMatchObject({
      status: 'error',
      access_token: '',
      error_message: OPENAI_CHATGPT_RECONNECT_MESSAGE,
    });
    expect(persisted.refresh_token).toBeUndefined();
    const envelope = txUpdateSetCalls[0]
      .encrypted_connection_envelope as OpenAiChatGptConnectionEnvelope;
    expect(envelope.terminal_failure_for_key_id).toBe(
      current.encrypted_connection_envelope?.key_id
    );
  });

  it('refreshes an expired token, rotates the pair and persists it', async () => {
    storedRow = encryptedRow(buildConnection());
    fetchMock.mockResolvedValue(
      jsonResponse({
        access_token: 'new-access-token',
        refresh_token: 'new-refresh-token',
        expires_in: 3600,
        scope: 'openid',
        token_type: 'Bearer',
      })
    );

    await expect(resolveOpenAiChatGptAccessToken(USER_OWNER)).resolves.toEqual({
      kind: 'access_token',
      accessToken: 'new-access-token',
      credentialKeyId: expect.any(String),
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(OPENAI_TOKEN_ENDPOINT);
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['Content-Type']).toBe(
      'application/x-www-form-urlencoded'
    );
    expect((init.headers as Record<string, string>).Authorization).toBe(expectedBasicAuth());

    const body = new URLSearchParams(init.body as string);
    expect(body.get('grant_type')).toBe('refresh_token');
    expect(body.get('refresh_token')).toBe('stored-refresh-token');
    expect(body.get('client_id')).toBe(OPENAI_CLIENT_ID);
    expect(body.get('resource')).toBe(OPENAI_RESOURCE);

    expect(txUpdateSetCalls).toHaveLength(1);
    const persisted = decodeStored(txUpdateSetCalls[0]);
    expect(persisted.access_token).toBe('new-access-token');
    expect(persisted.refresh_token).toBe('new-refresh-token');
    expect(persisted.status).toBe('connected');
    expect(persisted.expires_at).toBeGreaterThan(nowSeconds() + 3000);
    expect(txUpdateSetCalls[0].is_enabled).toBe(true);
  });

  it('does not access the legacy client secret when selected by STS', async () => {
    const readEnv = jest.fn(() => OPENAI_CLIENT_SECRET);
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      get OPENAI_CLIENT_SECRET() {
        return readEnv();
      },
    });
    const read = jest.fn(async (name: string, fallback: string) =>
      name === 'OPENAI_CLIENT_SECRET' ? 'synthetic-sts-client' : fallback
    );
    installServerSecretRead(
      Object.assign(read, { fromSts: (name: string) => name === 'OPENAI_CLIENT_SECRET' })
    );
    try {
      expect(await resolveOpenAiChatGptAccessToken(USER_OWNER)).toEqual({ kind: 'no_connection' });
      expect(read).toHaveBeenCalledWith('OPENAI_CLIENT_SECRET', '');
      expect(readEnv).not.toHaveBeenCalled();
    } finally {
      globalThis.__kilocodeServerSecretRead = undefined;
      env.restore();
    }
  });

  it('keeps the previous refresh token when the response does not rotate it', async () => {
    storedRow = encryptedRow(buildConnection());
    fetchMock.mockResolvedValue(jsonResponse({ access_token: 'new-access-token', expires_in: 60 }));

    await resolveOpenAiChatGptAccessToken(USER_OWNER);

    const persisted = decodeStored(txUpdateSetCalls[0]);
    expect(persisted.refresh_token).toBe('stored-refresh-token');
  });

  it('retries a refresh_token_conflict and succeeds', async () => {
    storedRow = encryptedRow(buildConnection());
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ error: 'refresh_token_conflict' }, 409))
      .mockResolvedValueOnce(jsonResponse({ access_token: 'new-access-token', expires_in: 3600 }));

    await expect(resolveOpenAiChatGptAccessToken(USER_OWNER)).resolves.toEqual({
      kind: 'access_token',
      accessToken: 'new-access-token',
      credentialKeyId: expect.any(String),
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(txUpdateSetCalls).toHaveLength(1);
  });

  it('waits for Retry-After before retrying a throttled refresh', async () => {
    storedRow = encryptedRow(buildConnection());
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ error: 'rate_limited' }, 429, { 'retry-after': '7' }))
      .mockResolvedValueOnce(jsonResponse({ access_token: 'new-access-token', expires_in: 3600 }));

    const delays = captureRetryDelays();
    try {
      await expect(resolveOpenAiChatGptAccessToken(USER_OWNER)).resolves.toEqual({
        kind: 'access_token',
        accessToken: 'new-access-token',
        credentialKeyId: expect.any(String),
      });
    } finally {
      delays.restore();
    }

    expect(delays.values).toContain(7000);
  });

  it('caps a Retry-After longer than the retry budget', async () => {
    storedRow = encryptedRow(buildConnection());
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ error: 'rate_limited' }, 429, { 'retry-after': '600' }))
      .mockResolvedValueOnce(jsonResponse({ access_token: 'new-access-token', expires_in: 3600 }));

    const delays = captureRetryDelays();
    try {
      await resolveOpenAiChatGptAccessToken(USER_OWNER);
    } finally {
      delays.restore();
    }

    expect(delays.values).toContain(OPENAI_CHATGPT_REFRESH_MAX_BACKOFF_MS);
  });

  it('fails the request without clearing the tokens after the retries are exhausted', async () => {
    storedRow = encryptedRow(buildConnection());
    fetchMock.mockResolvedValue(jsonResponse({ error: 'refresh_token_conflict' }, 409));

    await expect(resolveOpenAiChatGptAccessToken(USER_OWNER)).resolves.toEqual({
      kind: 'failed',
    });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(txUpdateSetCalls).toHaveLength(0);
    expect(markUpdateSetCalls).toHaveLength(0);
  });

  it('opens no transaction for retryable failures', async () => {
    storedRow = encryptedRow(buildConnection());
    const events: string[] = [];
    mockDb.transaction.mockImplementation(async (callback: (tx: unknown) => unknown) => {
      events.push('transaction');
      return await callback({
        select: jest.fn(txSelectChain),
        update: jest.fn(() => ({
          set: jest.fn((values: Record<string, unknown>) => {
            txUpdateSetCalls.push(values);
            return { where: jest.fn(() => Promise.resolve(undefined)) };
          }),
        })),
      });
    });
    fetchMock.mockImplementation(async () => {
      events.push('fetch');
      return jsonResponse({ error: 'refresh_token_conflict' }, 409);
    });

    await expect(resolveOpenAiChatGptAccessToken(USER_OWNER)).resolves.toEqual({
      kind: 'failed',
    });

    // Every retry, and the backoff between them, happens outside any transaction:
    // a retryable failure leaves the stored credential untouched.
    expect(events).toEqual(['fetch', 'fetch', 'fetch']);
    expect(mockDb.transaction).not.toHaveBeenCalled();
  });

  it('adopts a token a concurrent refresh stored instead of retrying', async () => {
    storedRow = encryptedRow(buildConnection());
    fetchMock.mockImplementation(async () => {
      // A sibling instance rotated the pair and stored it while this attempt
      // was in flight; the next primary read must adopt that credential.
      storedRow = encryptedRow(
        buildConnection({
          access_token: 'sibling-access-token',
          refresh_token: 'sibling-refresh-token',
          expires_at: nowSeconds() + 3600,
        })
      );
      return jsonResponse({ error: 'refresh_token_conflict' }, 409);
    });

    await expect(resolveOpenAiChatGptAccessToken(USER_OWNER)).resolves.toEqual({
      kind: 'access_token',
      accessToken: 'sibling-access-token',
      credentialKeyId: expect.any(String),
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(txUpdateSetCalls).toHaveLength(0);
  });

  it('marks the connection errored with the reconnect message on invalid_grant and leaves it enabled', async () => {
    storedRow = encryptedRow(buildConnection());
    fetchMock.mockResolvedValue(jsonResponse({ error: 'invalid_grant' }, 400));

    await expect(resolveOpenAiChatGptAccessToken(USER_OWNER)).resolves.toEqual({
      kind: 'terminal',
    });

    // One attempt only: a terminal error is not retried.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(markUpdateSetCalls).toHaveLength(0);
    // The terminal write goes through the locked transaction, not a bare update.
    expect(txUpdateSetCalls).toHaveLength(1);
    expect(txUpdateSetCalls[0]).not.toHaveProperty('is_enabled');
    const persisted = decodeStored(txUpdateSetCalls[0]);
    expect(persisted.status).toBe('error');
    expect(persisted.error_message).toBe(OPENAI_CHATGPT_RECONNECT_MESSAGE);
    // The dead credential is cleared, never kept at rest.
    expect(persisted.access_token).toBe('');
    expect(persisted.refresh_token).toBeUndefined();
    expect(persisted.expires_at).toBe(0);
  });

  it('treats the token_expired refresh failure as terminal', async () => {
    storedRow = encryptedRow(buildConnection());
    fetchMock.mockResolvedValue(jsonResponse({ error: 'token_expired' }, 400));

    await expect(resolveOpenAiChatGptAccessToken(USER_OWNER)).resolves.toEqual({
      kind: 'terminal',
    });

    // One attempt only: the code names an unusable refresh token, so the person
    // is told to reconnect instead of the request moving to another billing path.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('writes the terminal state inside the row lock so a concurrent reconnect survives', async () => {
    storedRow = encryptedRow(buildConnection());
    fetchMock.mockResolvedValue(jsonResponse({ error: 'invalid_grant' }, 400));

    const events: string[] = [];
    mockDb.transaction.mockImplementation(async (callback: (tx: unknown) => unknown) => {
      events.push('lock:acquire');
      try {
        return await callback({
          select: jest.fn(txSelectChain),
          update: jest.fn(() => ({
            set: jest.fn((values: Record<string, unknown>) => {
              events.push('terminal:write');
              txUpdateSetCalls.push(values);
              return { where: jest.fn(() => Promise.resolve(undefined)) };
            }),
          })),
        });
      } finally {
        events.push('lock:release');
      }
    });

    await expect(resolveOpenAiChatGptAccessToken(USER_OWNER)).resolves.toEqual({
      kind: 'terminal',
    });

    // The write happens before the lock is released, so a reconnect that saves a
    // new row cannot be overwritten by this stale failure.
    expect(events).toEqual(['lock:acquire', 'terminal:write', 'lock:release']);
    expect(markUpdateSetCalls).toHaveLength(0);
  });

  it('treats a disabled row as no connection and does not call OpenAI', async () => {
    storedRow = {
      ...encryptedRow(buildConnection({ expires_at: nowSeconds() + 3600 })),
      is_enabled: false,
    };

    await expect(resolveOpenAiChatGptAccessToken(USER_OWNER)).resolves.toEqual({
      kind: 'no_connection',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not call OpenAI when the stored connection has no refresh token', async () => {
    storedRow = encryptedRow(
      buildConnection({
        access_token: '',
        refresh_token: undefined,
        expires_at: 0,
      })
    );

    await expect(resolveOpenAiChatGptAccessToken(USER_OWNER)).resolves.toEqual({
      kind: 'terminal',
    });

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('commits the terminal failure inside the row lock when the stored connection has no refresh token', async () => {
    storedRow = encryptedRow(
      buildConnection({
        access_token: '',
        refresh_token: undefined,
        expires_at: 0,
      })
    );
    const current = storedRow;
    if (!current) throw new Error('expected a stored row');
    const sourceKeyId = current.encrypted_connection_envelope?.key_id;
    if (!sourceKeyId) throw new Error('expected a stored credential key id');

    await expect(resolveOpenAiChatGptAccessToken(USER_OWNER)).resolves.toEqual({
      kind: 'terminal',
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(markUpdateSetCalls).toHaveLength(0);
    expect(txUpdateSetCalls).toHaveLength(1);
    expect(txUpdateSetCalls[0]).not.toHaveProperty('is_enabled');
    const persisted = decodeStored(txUpdateSetCalls[0]);
    expect(persisted).toMatchObject({
      status: 'error',
      access_token: '',
      expires_at: 0,
      error_message: OPENAI_CHATGPT_RECONNECT_MESSAGE,
    });
    expect(persisted.refresh_token).toBeUndefined();
    const envelope = txUpdateSetCalls[0]
      .encrypted_connection_envelope as OpenAiChatGptConnectionEnvelope;
    expect(envelope.terminal_failure_for_key_id).toBe(sourceKeyId);
  });

  it('persists the terminal failure without re-enabling a row disabled before the missing-refresh-token commit lock', async () => {
    storedRow = encryptedRow(
      buildConnection({
        access_token: '',
        refresh_token: undefined,
        expires_at: 0,
      })
    );
    const current = storedRow;
    if (!current) throw new Error('expected a stored row');
    const sourceKeyId = current.encrypted_connection_envelope?.key_id;
    if (!sourceKeyId) throw new Error('expected a stored credential key id');
    mockDb.transaction.mockImplementation(async (callback: (tx: unknown) => unknown) => {
      // A concurrent disable lands after the primary read but before the lock.
      storedRow = { ...current, is_enabled: false };
      return await callback({
        select: jest.fn(txSelectChain),
        update: jest.fn(() => ({
          set: jest.fn((values: Record<string, unknown>) => {
            txUpdateSetCalls.push(values);
            return { where: jest.fn(() => Promise.resolve(undefined)) };
          }),
        })),
      });
    });

    await expect(resolveOpenAiChatGptAccessToken(USER_OWNER)).resolves.toEqual({
      kind: 'no_connection',
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(markUpdateSetCalls).toHaveLength(0);
    expect(txUpdateSetCalls).toHaveLength(1);
    expect(txUpdateSetCalls[0]).not.toHaveProperty('is_enabled');
    const persisted = decodeStored(txUpdateSetCalls[0]);
    expect(persisted).toMatchObject({
      status: 'error',
      access_token: '',
      expires_at: 0,
      error_message: OPENAI_CHATGPT_RECONNECT_MESSAGE,
    });
    expect(persisted.refresh_token).toBeUndefined();
    const envelope = txUpdateSetCalls[0]
      .encrypted_connection_envelope as OpenAiChatGptConnectionEnvelope;
    expect(envelope.terminal_failure_for_key_id).toBe(sourceKeyId);
  });

  it('adopts a replacement reconnect instead of writing when the row is replaced before the missing-refresh-token commit lock', async () => {
    storedRow = encryptedRow(
      buildConnection({
        access_token: '',
        refresh_token: undefined,
        expires_at: 0,
      })
    );
    let replacementKeyId: string | undefined;
    mockDb.transaction.mockImplementation(async (callback: (tx: unknown) => unknown) => {
      // A reconnect replaces the credential after the primary read but before the lock.
      const replacement = encryptedRow(
        buildConnection({
          access_token: 'reconnected-access-token',
          refresh_token: 'reconnected-refresh-token',
          expires_at: nowSeconds() + 3600,
        })
      );
      storedRow = replacement;
      replacementKeyId = replacement.encrypted_connection_envelope?.key_id;
      return await callback({
        select: jest.fn(txSelectChain),
        update: jest.fn(() => ({
          set: jest.fn((values: Record<string, unknown>) => {
            txUpdateSetCalls.push(values);
            return { where: jest.fn(() => Promise.resolve(undefined)) };
          }),
        })),
      });
    });

    const outcome = await resolveOpenAiChatGptAccessToken(USER_OWNER);

    expect(outcome).toEqual({
      kind: 'access_token',
      accessToken: 'reconnected-access-token',
      credentialKeyId: replacementKeyId,
    });
    expect(replacementKeyId).toEqual(expect.any(String));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(txUpdateSetCalls).toHaveLength(0);
    expect(markUpdateSetCalls).toHaveLength(0);
  });

  it('returns no connection without writing when the row is deleted before the missing-refresh-token commit lock', async () => {
    storedRow = encryptedRow(
      buildConnection({
        access_token: '',
        refresh_token: undefined,
        expires_at: 0,
      })
    );
    mockDb.transaction.mockImplementation(async (callback: (tx: unknown) => unknown) => {
      // A delete lands after the primary read but before the lock.
      storedRow = null;
      return await callback({
        select: jest.fn(txSelectChain),
        update: jest.fn(() => ({
          set: jest.fn((values: Record<string, unknown>) => {
            txUpdateSetCalls.push(values);
            return { where: jest.fn(() => Promise.resolve(undefined)) };
          }),
        })),
      });
    });

    await expect(resolveOpenAiChatGptAccessToken(USER_OWNER)).resolves.toEqual({
      kind: 'no_connection',
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(txUpdateSetCalls).toHaveLength(0);
    expect(markUpdateSetCalls).toHaveLength(0);
  });

  const erroredConnection = () =>
    buildConnection({
      access_token: '',
      refresh_token: undefined,
      expires_at: 0,
      status: 'error',
      error_message: OPENAI_CHATGPT_RECONNECT_MESSAGE,
    });

  it('reports an enabled errored row as no connection without calling OpenAI or rewriting it', async () => {
    storedRow = encryptedRow(erroredConnection());

    await expect(resolveOpenAiChatGptAccessToken(USER_OWNER)).resolves.toEqual({
      kind: 'no_connection',
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(txUpdateSetCalls).toHaveLength(0);
  });

  it('reports a row a sibling errored after the replica read as no connection, so a later candidate is tried', async () => {
    replicaOverride = encryptedRow(buildConnection());
    storedRow = encryptedRow(erroredConnection());

    await expect(resolveOpenAiChatGptAccessToken(USER_OWNER)).resolves.toEqual({
      kind: 'no_connection',
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(txUpdateSetCalls).toHaveLength(0);
  });

  it('issues exactly one fetch for two concurrent calls', async () => {
    storedRow = encryptedRow(buildConnection());
    let resolveFetch: (response: Response) => void = () => {};
    const deferred = new Promise<Response>(resolve => {
      resolveFetch = resolve;
    });
    fetchMock.mockImplementation(() => deferred);

    const first = resolveOpenAiChatGptAccessToken(USER_OWNER);
    const second = resolveOpenAiChatGptAccessToken(USER_OWNER);
    expect(second).toBe(first);

    resolveFetch(jsonResponse({ access_token: 'new-access-token', expires_in: 3600 }));

    await expect(first).resolves.toEqual({
      kind: 'access_token',
      accessToken: 'new-access-token',
      credentialKeyId: expect.any(String),
    });
    await expect(second).resolves.toEqual({
      kind: 'access_token',
      accessToken: 'new-access-token',
      credentialKeyId: expect.any(String),
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sends the token request under the exported request budget', async () => {
    storedRow = encryptedRow(buildConnection());
    fetchMock.mockResolvedValue(
      jsonResponse({ access_token: 'new-access-token', expires_in: 3600 })
    );
    const timeouts = jest.spyOn(AbortSignal, 'timeout');

    try {
      await expect(resolveOpenAiChatGptAccessToken(USER_OWNER)).resolves.toEqual({
        kind: 'access_token',
        accessToken: 'new-access-token',
        credentialKeyId: expect.any(String),
      });
      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(init.signal).toBeInstanceOf(AbortSignal);
      // The KMS client also creates timeout signals, so find the one the token request carries.
      const budgetIndex = timeouts.mock.results.findIndex(result => result.value === init.signal);
      expect(timeouts.mock.calls[budgetIndex]?.[0]).toBe(OPENAI_CHATGPT_REFRESH_REQUEST_TIMEOUT_MS);
    } finally {
      timeouts.mockRestore();
    }
  });

  it('retries each attempt its budget cuts off without opening a transaction', async () => {
    storedRow = encryptedRow(buildConnection());
    const events: string[] = [];
    mockDb.transaction.mockImplementation(async (callback: (tx: unknown) => unknown) => {
      events.push('lock:acquire');
      try {
        return await callback({
          select: jest.fn(txSelectChain),
          update: jest.fn(() => ({
            set: jest.fn((values: Record<string, unknown>) => {
              txUpdateSetCalls.push(values);
              return { where: jest.fn(() => Promise.resolve(undefined)) };
            }),
          })),
        });
      } finally {
        events.push('lock:release');
      }
    });

    // The endpoint accepts the connection and never answers, so the only thing
    // that can end a request is its own budget aborting it.
    const controllers = new Map<AbortSignal | null | undefined, AbortController>();
    const timeouts = jest.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
      const controller = new AbortController();
      controllers.set(controller.signal, controller);
      return controller.signal;
    });
    fetchMock.mockImplementation((_url: string, init: RequestInit) => {
      events.push('fetch');
      controllers.get(init.signal)?.abort();
      return Promise.reject(new DOMException('The request was aborted.', 'TimeoutError'));
    });

    const delays = captureRetryDelays();
    let outcome: OpenAiChatGptAccessTokenOutcome;
    try {
      outcome = await resolveOpenAiChatGptAccessToken(USER_OWNER);
    } finally {
      delays.restore();
      timeouts.mockRestore();
    }

    expect(outcome).toEqual({ kind: 'failed' });
    // Every attempt was issued with its own budget, and the stall consumed all
    // of them before the outcome failed.
    const signals = fetchMock.mock.calls.map(([, init]) => (init as RequestInit).signal);
    expect(signals).toHaveLength(OPENAI_CHATGPT_REFRESH_MAX_ATTEMPTS);
    expect(new Set(signals).size).toBe(OPENAI_CHATGPT_REFRESH_MAX_ATTEMPTS);
    expect(signals.every(signal => signal?.aborted)).toBe(true);
    // No row lock or pool connection is taken for a stalled attempt, so a stalled
    // endpoint cannot hold either across the retries.
    expect(events).toEqual(['fetch', 'fetch', 'fetch']);
    expect(mockDb.transaction).not.toHaveBeenCalled();
    // The KMS data key cache's Redis client also schedules timers; only the backoff delays are positive.
    expect(delays.values.filter(delay => delay > 0)).toHaveLength(
      OPENAI_CHATGPT_REFRESH_MAX_ATTEMPTS - 1
    );
    // A budget that runs out is transient: the stored credential stays as it is.
    expect(txUpdateSetCalls).toHaveLength(0);
    expect(markUpdateSetCalls).toHaveLength(0);
  });

  it('treats a body that outlives the request budget as a stall', async () => {
    storedRow = encryptedRow(buildConnection());
    const timeouts = jest.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
      const controller = new AbortController();
      // The budget ran out while the body was still arriving: the read yields
      // nothing, which must not be read as an OAuth answer.
      controller.abort();
      return controller.signal;
    });
    fetchMock.mockImplementation(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: () => Promise.reject(new DOMException('The request was aborted.', 'AbortError')),
      } as unknown as Response)
    );

    const delays = captureRetryDelays();
    let outcome: OpenAiChatGptAccessTokenOutcome;
    try {
      outcome = await resolveOpenAiChatGptAccessToken(USER_OWNER);
    } finally {
      delays.restore();
      timeouts.mockRestore();
    }

    expect(outcome).toEqual({ kind: 'failed' });
    expect(fetchMock).toHaveBeenCalledTimes(OPENAI_CHATGPT_REFRESH_MAX_ATTEMPTS);
    expect(txUpdateSetCalls).toHaveLength(0);
  });

  it('never logs the client secret, the access token or the refresh token', async () => {
    storedRow = encryptedRow(buildConnection({ access_token: 'sensitive-access-token' }));
    fetchMock.mockResolvedValue(jsonResponse({ error: 'invalid_grant' }, 400));
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    let logged: string;

    try {
      await expect(resolveOpenAiChatGptAccessToken(USER_OWNER)).resolves.toEqual({
        kind: 'terminal',
      });
      logged = JSON.stringify(errorSpy.mock.calls);
    } finally {
      errorSpy.mockRestore();
    }

    expect(logged).not.toContain(OPENAI_CLIENT_SECRET);
    expect(logged).not.toContain('sensitive-access-token');
    expect(logged).not.toContain('stored-refresh-token');
  });

  describe('with KMS envelopes', () => {
    const connectionOf = (row: StoredRow) => decryptOpenAiChatGptConnection(row);

    /** Resolves a refresh that needs the unavailable KMS service and returns what it logged to `console.error`. */
    async function resolveKmsUnavailableAndCaptureLogs(): Promise<string> {
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        await expect(resolveOpenAiChatGptAccessToken(USER_OWNER)).resolves.toEqual({
          kind: 'kms_unavailable',
        });
        return JSON.stringify(errorSpy.mock.calls);
      } finally {
        errorSpy.mockRestore();
      }
    }

    it('stores a rotated token set in the envelope and reads the new refresh token from the envelope', async () => {
      storedRow = encryptedRow(buildConnection());
      fetchMock.mockResolvedValue(
        jsonResponse({
          access_token: 'new-access-token',
          refresh_token: 'new-refresh-token',
          expires_in: 3600,
        })
      );

      await resolveOpenAiChatGptAccessToken(USER_OWNER);

      const [written] = txUpdateSetCalls;
      expect(decodeStored(written).refresh_token).toBe('new-refresh-token');
      expect(JSON.stringify(written)).not.toContain('new-refresh-token');
      const envelope = written.encrypted_connection_envelope as OpenAiChatGptConnectionEnvelope;
      expect(envelope.key_id).toEqual(expect.any(String));
      kms.requests.length = 0;
      await expect(
        connectionOf({ ...(storedRow as StoredRow), ...written } as StoredRow)
      ).resolves.toMatchObject({
        access_token: 'new-access-token',
        refresh_token: 'new-refresh-token',
      });
      expect(kms.requests).toEqual([
        {
          path: '/decrypt',
          body: expect.objectContaining({
            key_id: envelope.key_id,
            owner_type: 'user',
            owner_id: TEST_USER_ID,
            provider_id: 'openai-chatgpt-oauth:personal',
          }),
        },
      ]);
    });

    it('creates one data key for the refresh actor before the token request and row lock, whatever the attempts', async () => {
      storedRow = encryptedRow(buildConnection());
      const events: string[] = [];
      const dataKeysSeenAtFetch: number[] = [];
      const dataKeyRequestCount = () =>
        kms.requests.filter(request => request.path === '/data-key').length;
      mockDb.transaction.mockImplementation(async (callback: (tx: unknown) => unknown) => {
        events.push(`lock:acquire after ${kms.requests.map(request => request.path).join(',')}`);
        return callback({
          select: jest.fn(txSelectChain),
          update: jest.fn(() => ({
            set: jest.fn((values: Record<string, unknown>) => {
              txUpdateSetCalls.push(values);
              return { where: jest.fn(() => Promise.resolve(undefined)) };
            }),
          })),
        });
      });
      fetchMock
        .mockImplementationOnce(async () => {
          dataKeysSeenAtFetch.push(dataKeyRequestCount());
          return jsonResponse({ error: 'refresh_token_conflict' }, 409);
        })
        .mockImplementationOnce(async () => {
          dataKeysSeenAtFetch.push(dataKeyRequestCount());
          return jsonResponse({ access_token: 'new-access-token', expires_in: 3600 });
        });
      const delays = captureRetryDelays();

      try {
        await resolveOpenAiChatGptAccessToken(USER_OWNER);
      } finally {
        delays.restore();
      }

      const dataKeyRequests = kms.requests.filter(request => request.path === '/data-key');
      expect(dataKeyRequests).toHaveLength(1);
      expect(dataKeyRequests[0].body).toMatchObject({
        owner_type: 'user',
        owner_id: TEST_USER_ID,
        provider_id: 'openai-chatgpt-oauth:personal',
        actor_user_id: 'system:openai-chatgpt-refresh',
      });
      expect(dataKeysSeenAtFetch).toEqual([1, 1]);
      expect(events[0]).toContain('/data-key');
      expect(
        (txUpdateSetCalls[0].encrypted_connection_envelope as OpenAiChatGptConnectionEnvelope)
          .key_id
      ).toBe(dataKeyRequests[0].body.key_id);
    });

    it('writes the terminal error state into the envelope', async () => {
      storedRow = encryptedRow(buildConnection());
      fetchMock.mockResolvedValue(jsonResponse({ error: 'invalid_grant' }, 400));

      await resolveOpenAiChatGptAccessToken(USER_OWNER);

      const [written] = txUpdateSetCalls;
      expect(decodeStored(written)).toMatchObject({
        status: 'error',
        access_token: '',
        error_message: OPENAI_CHATGPT_RECONNECT_MESSAGE,
      });
      expect(JSON.stringify(written)).not.toContain('stored-refresh-token');
      expect(written).not.toHaveProperty('is_enabled');
    });

    it('refreshes with the envelope refresh token', async () => {
      storedRow = encryptedRow(
        buildConnection({ access_token: 'envelope-access', refresh_token: 'envelope-refresh' })
      );
      fetchMock.mockResolvedValue(
        jsonResponse({ access_token: 'new-access-token', expires_in: 60 })
      );

      await expect(resolveOpenAiChatGptAccessToken(USER_OWNER)).resolves.toEqual({
        kind: 'access_token',
        accessToken: 'new-access-token',
        credentialKeyId: expect.any(String),
      });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(new URLSearchParams(init.body as string).get('refresh_token')).toBe(
        'envelope-refresh'
      );
      expect(decodeStored(txUpdateSetCalls[0]).refresh_token).toBe('envelope-refresh');
    });

    it('serves the access token of the envelope', async () => {
      storedRow = encryptedRow(
        buildConnection({ access_token: 'envelope-access', expires_at: nowSeconds() + 3600 })
      );

      await expect(resolveOpenAiChatGptAccessToken(USER_OWNER)).resolves.toEqual({
        kind: 'access_token',
        accessToken: 'envelope-access',
        credentialKeyId: expect.any(String),
      });
    });

    it('reports no connection for a row without an envelope', async () => {
      storedRow = {
        ...encryptedRow(buildConnection({ expires_at: nowSeconds() + 3600 })),
        encrypted_connection_envelope: null,
      };

      await expect(resolveOpenAiChatGptAccessToken(USER_OWNER)).resolves.toEqual({
        kind: 'no_connection',
      });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(txUpdateSetCalls).toHaveLength(0);
    });

    it('fails without calling OpenAI or writing when the KMS service cannot create a data key', async () => {
      storedRow = encryptedRow(buildConnection());
      kms.fail('/data-key');
      const logged = await resolveKmsUnavailableAndCaptureLogs();

      expect(fetchMock).not.toHaveBeenCalled();
      expect(mockDb.transaction).not.toHaveBeenCalled();
      expect(txUpdateSetCalls).toHaveLength(0);
      expect(markUpdateSetCalls).toHaveLength(0);
      expect(logged).toContain('kms_unavailable');
      expect(logged).not.toContain('stored-refresh-token');
    });

    it('fails without calling OpenAI when the KMS service issues a data key that cannot encrypt', async () => {
      storedRow = encryptedRow(buildConnection());
      // Non-empty, so the KMS client accepts it, but not a 32-byte AES key.
      kms.issueDataKey(Buffer.alloc(8, 1).toString('base64'));
      const logged = await resolveKmsUnavailableAndCaptureLogs();

      expect(fetchMock).not.toHaveBeenCalled();
      expect(txUpdateSetCalls).toHaveLength(0);
      expect(markUpdateSetCalls).toHaveLength(0);
      expect(logged).toContain('kms_unavailable');
    });

    it('fails without calling OpenAI when the data key is first needed for the primary row and the KMS service refuses it', async () => {
      storedRow = encryptedRow(buildConnection());
      // The replica has not shown the row yet, so the primary read needs the data key.
      replicaOverride = null;
      kms.fail('/data-key');
      const logged = await resolveKmsUnavailableAndCaptureLogs();

      expect(mockDb.transaction).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(txUpdateSetCalls).toHaveLength(0);
      expect(logged).toContain('kms_unavailable');
    });

    it('creates the data key before the token request when only the primary shows the row', async () => {
      storedRow = encryptedRow(buildConnection());
      replicaOverride = null;
      fetchMock.mockResolvedValue(
        jsonResponse({ access_token: 'new-access-token', expires_in: 60 })
      );

      await expect(resolveOpenAiChatGptAccessToken(USER_OWNER)).resolves.toEqual({
        kind: 'access_token',
        accessToken: 'new-access-token',
        credentialKeyId: expect.any(String),
      });

      expect(kms.requests.filter(request => request.path === '/data-key')).toHaveLength(1);
      expect(decodeStored(txUpdateSetCalls[0]).access_token).toBe('new-access-token');
    });

    it('fails without calling OpenAI or writing when the KMS service refuses to decrypt the stored payload', async () => {
      storedRow = encryptedRow(buildConnection());
      kms.fail('/decrypt');
      const logged = await resolveKmsUnavailableAndCaptureLogs();

      expect(fetchMock).not.toHaveBeenCalled();
      expect(txUpdateSetCalls).toHaveLength(0);
      expect(markUpdateSetCalls).toHaveLength(0);
      expect(logged).not.toContain('stored-refresh-token');
    });

    it('fails without calling OpenAI when only the primary read needs the KMS service to decrypt and it refuses', async () => {
      storedRow = encryptedRow(buildConnection());
      replicaOverride = null;
      kms.fail('/decrypt');
      await resolveKmsUnavailableAndCaptureLogs();

      expect(fetchMock).not.toHaveBeenCalled();
      expect(txUpdateSetCalls).toHaveLength(0);
    });
  });
});
