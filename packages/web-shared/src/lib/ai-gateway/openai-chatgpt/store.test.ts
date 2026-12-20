jest.mock('@kilocode/web-shared/lib/drizzle', () => {
  const db = {
    select: jest.fn(),
    insert: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
    transaction: jest.fn(),
  };
  return { db, readDb: db };
});

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  BYOK_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
}));

import { CredentialKmsError } from '@kilocode/web-shared/lib/ai-gateway/byok/kms-credential';
import { db } from '@kilocode/web-shared/lib/drizzle';
import type { OpenAiChatGptConnectionEnvelope } from '@kilocode/db/schema-types';
import {
  testByokEnvelope,
  useFakeByokKms,
} from '@kilocode/web-shared/tests/helpers/byok-kms.helper';
import { sealedOpenAiChatGptConnectionColumns } from '@kilocode/web-shared/tests/helpers/openai-chatgpt-connection.helper';
import {
  clearOpenAiChatGptConnection,
  createOpenAiChatGptConnectionSealingKey,
  getOpenAiChatGptConnection,
  getOpenAiChatGptStoredConnection,
  markOpenAiChatGptConnectionErrored,
  markOpenAiChatGptNotEligible,
  OpenAiChatGptAuthorizationError,
  openAiChatGptOwnerKey,
  openAiChatGptPersonalOwner,
  readOpenAiChatGptStoredConnection,
  saveOpenAiChatGptConnection,
  setOpenAiChatGptConnectionEnabled,
  writeOpenAiChatGptConnection,
  type OpenAiChatGptOwner,
} from './store';
import type { OpenAiChatGptConnection } from './types';
import {
  getOpenAiChatGptCatalogEligibility,
  invalidateOpenAiChatGptCatalogEligibility,
} from './catalog-eligibility-cache';
import {
  afterDrizzleTransactionCommit,
  completeDrizzleTransaction,
  installDrizzleTransactionCommitHooks,
  registerDrizzleTransaction,
} from '@kilocode/web-shared/lib/drizzle-transaction-hooks';

type MockDb = {
  select: jest.Mock;
  insert: jest.Mock;
  update: jest.Mock;
  delete: jest.Mock;
  transaction: jest.Mock;
};

type StoredRow = {
  kilo_user_id: string;
  organization_id: string | null;
  is_shared_services: boolean;
  encrypted_connection_envelope: OpenAiChatGptConnectionEnvelope | null;
  is_enabled: boolean;
  created_by: string;
};

const TEST_USER_ID = 'user-1';
const TEST_ORG_ID = '00000000-0000-4000-8000-000000000001';
const USER_OWNER: OpenAiChatGptOwner = { kiloUserId: TEST_USER_ID, organizationId: null };
const ORG_OWNER: OpenAiChatGptOwner = { kiloUserId: TEST_USER_ID, organizationId: TEST_ORG_ID };

function buildConnection(
  overrides: Partial<OpenAiChatGptConnection> = {}
): OpenAiChatGptConnection {
  return {
    access_token: 'access-token-1',
    refresh_token: 'refresh-token-1',
    expires_at: 1_800_000_000,
    scope: 'openid profile email offline_access',
    token_type: 'Bearer',
    issuer: 'https://auth.openai.com',
    client_id: 'client-id',
    subject: 'subject-1',
    email: 'user@example.com',
    connected_at: '2026-09-16T00:00:00.000Z',
    status: 'connected',
    ...overrides,
  };
}

/** A stored row the way the writers produce it. */
function storedRow(
  connection: OpenAiChatGptConnection,
  overrides: Partial<StoredRow> = {}
): StoredRow {
  return {
    kilo_user_id: TEST_USER_ID,
    organization_id: null,
    is_shared_services: false,
    ...sealedOpenAiChatGptConnectionColumns(connection),
    is_enabled: true,
    created_by: TEST_USER_ID,
    ...overrides,
  };
}

/** A row whose envelope holds `plaintext`, which need not be a connection. */
function storedRowWithPlaintext(plaintext: string): StoredRow {
  return {
    ...storedRow(buildConnection()),
    encrypted_connection_envelope: {
      ...testByokEnvelope(plaintext),
      key_id: crypto.randomUUID(),
    },
  };
}

describe('openai-chatgpt connection store', () => {
  const mockDb = db as unknown as MockDb;
  const kms = useFakeByokKms();
  let rows: StoredRow[] = [];
  let activeOwner: OpenAiChatGptOwner = USER_OWNER;

  function beginMockTransaction() {
    registerDrizzleTransaction(mockDb);
    return {
      commit: () => completeDrizzleTransaction(mockDb, true),
      rollback: () => completeDrizzleTransaction(mockDb, false),
    };
  }

  function matchesActiveOwner(row: StoredRow): boolean {
    return (
      row.kilo_user_id === activeOwner.kiloUserId &&
      (activeOwner.organizationId === null
        ? row.organization_id === null
        : row.organization_id === activeOwner.organizationId)
    );
  }

  beforeEach(() => {
    rows = [];
    activeOwner = USER_OWNER;
    invalidateOpenAiChatGptCatalogEligibility();

    mockDb.select.mockReset();
    mockDb.select.mockImplementation(() => ({
      from: jest.fn(() => ({
        where: jest.fn(() => {
          const limit = jest.fn(() => Promise.resolve(rows.filter(matchesActiveOwner)));
          return { limit, for: jest.fn(() => ({ limit })) };
        }),
      })),
    }));

    mockDb.insert.mockReset();
    mockDb.insert.mockImplementation(() => ({
      values: jest.fn((values: StoredRow) => ({
        onConflictDoUpdate: jest.fn(({ set }: { set: Partial<StoredRow> }) => {
          const index = rows.findIndex(
            row =>
              row.kilo_user_id === values.kilo_user_id &&
              row.organization_id === values.organization_id
          );
          if (index >= 0) {
            rows[index] = { ...rows[index], ...set };
          } else {
            rows.push({ ...values });
          }
          return Promise.resolve(undefined);
        }),
      })),
    }));

    mockDb.update.mockReset();
    mockDb.update.mockImplementation(() => ({
      set: jest.fn((set: Partial<StoredRow>) => ({
        where: jest.fn(() => {
          const matched = rows.filter(matchesActiveOwner);
          rows = rows.map(row => (matchesActiveOwner(row) ? { ...row, ...set } : row));
          // Awaiting the update directly resolves to nothing; `.returning()` yields the matched rows.
          return Object.assign(Promise.resolve(undefined), {
            returning: jest.fn(() => Promise.resolve(matched.map(() => ({ id: 'row-id' })))),
          });
        }),
      })),
    }));

    mockDb.transaction.mockReset();
    mockDb.transaction.mockImplementation(async (callback: (tx: MockDb) => Promise<unknown>) => {
      const transaction = beginMockTransaction();
      try {
        const result = await callback(mockDb);
        transaction.commit();
        return result;
      } catch (error) {
        transaction.rollback();
        throw error;
      }
    });

    mockDb.delete.mockReset();
    mockDb.delete.mockImplementation(() => ({
      where: jest.fn(() => {
        rows = rows.filter(row => !matchesActiveOwner(row));
        return Promise.resolve(undefined);
      }),
    }));
  });

  it('round-trips an encrypted personal connection', async () => {
    const connection = buildConnection();

    await saveOpenAiChatGptConnection(USER_OWNER, connection, TEST_USER_ID);

    expect(rows).toHaveLength(1);
    expect(rows[0].kilo_user_id).toBe(TEST_USER_ID);
    expect(rows[0].organization_id).toBeNull();
    expect(rows[0].is_enabled).toBe(true);
    // The stored blob is ciphertext, never the plaintext token.
    expect(JSON.stringify(rows[0].encrypted_connection_envelope)).not.toContain('access-token-1');

    await expect(getOpenAiChatGptConnection(USER_OWNER)).resolves.toEqual(connection);
  });

  it('rolls back without writing a credential when authorization is revoked at the write boundary', async () => {
    activeOwner = ORG_OWNER;
    const assertAuthorized = jest.fn(async (_tx: unknown) => false);

    await expect(
      saveOpenAiChatGptConnection(ORG_OWNER, buildConnection(), TEST_USER_ID, {
        assertAuthorized,
      })
    ).rejects.toBeInstanceOf(OpenAiChatGptAuthorizationError);

    // The recheck ran on the transaction executor, before any upsert.
    expect(assertAuthorized).toHaveBeenCalledTimes(1);
    expect(assertAuthorized.mock.calls[0]?.[0]).toBe(mockDb);
    expect(rows).toEqual([]);
  });

  it('writes the credential when the in-transaction authorization recheck passes', async () => {
    activeOwner = ORG_OWNER;

    await saveOpenAiChatGptConnection(ORG_OWNER, buildConnection(), TEST_USER_ID, {
      assertAuthorized: async tx => {
        expect(tx).toBe(mockDb);
        return true;
      },
    });

    expect(rows).toHaveLength(1);
    await expect(getOpenAiChatGptConnection(ORG_OWNER)).resolves.toEqual(buildConnection());
  });

  it('stores an organization connection for the member who connected it', async () => {
    activeOwner = ORG_OWNER;

    await saveOpenAiChatGptConnection(ORG_OWNER, buildConnection(), TEST_USER_ID);

    expect(rows).toHaveLength(1);
    expect(rows[0].organization_id).toBe(TEST_ORG_ID);
    // The connection is personal, so the member stays the owner.
    expect(rows[0].kilo_user_id).toBe(TEST_USER_ID);
    await expect(getOpenAiChatGptConnection(ORG_OWNER)).resolves.toEqual(buildConnection());
  });

  it('keeps one connection per account, so personal and organization rows coexist', async () => {
    await saveOpenAiChatGptConnection(USER_OWNER, buildConnection(), TEST_USER_ID);
    await saveOpenAiChatGptConnection(
      ORG_OWNER,
      buildConnection({ access_token: 'org-access-token' }),
      TEST_USER_ID
    );

    expect(rows).toHaveLength(2);
    activeOwner = USER_OWNER;
    await expect(getOpenAiChatGptConnection(USER_OWNER)).resolves.toMatchObject({
      access_token: 'access-token-1',
    });
    activeOwner = ORG_OWNER;
    await expect(getOpenAiChatGptConnection(ORG_OWNER)).resolves.toMatchObject({
      access_token: 'org-access-token',
    });
  });

  it('reports the row enabled flag alongside the stored connection', async () => {
    await saveOpenAiChatGptConnection(USER_OWNER, buildConnection(), TEST_USER_ID);

    await expect(getOpenAiChatGptStoredConnection(USER_OWNER)).resolves.toEqual({
      connection: buildConnection(),
      isEnabled: true,
      createdBy: TEST_USER_ID,
      credentialKeyId: expect.any(String),
    });
  });

  it('reports isEnabled false when the row is disabled while the payload still says connected', async () => {
    await saveOpenAiChatGptConnection(USER_OWNER, buildConnection(), TEST_USER_ID);
    // Mimics the connection card's switch, which only flips the row flag.
    rows = rows.map(row => ({ ...row, is_enabled: false }));

    const stored = await getOpenAiChatGptStoredConnection(USER_OWNER);

    expect(stored?.isEnabled).toBe(false);
    expect(stored?.connection.status).toBe('connected');
  });

  describe('readOpenAiChatGptStoredConnection', () => {
    it('reads an enabled row with its connection', async () => {
      await saveOpenAiChatGptConnection(USER_OWNER, buildConnection(), TEST_USER_ID);

      await expect(readOpenAiChatGptStoredConnection(USER_OWNER)).resolves.toEqual({
        connection: buildConnection(),
        isEnabled: true,
        createdBy: TEST_USER_ID,
        credentialKeyId: expect.any(String),
      });
    });

    it('reports a disabled row without asking the KMS service to decrypt it', async () => {
      await saveOpenAiChatGptConnection(USER_OWNER, buildConnection(), TEST_USER_ID);
      rows = rows.map(row => ({ ...row, is_enabled: false }));
      kms.requests.length = 0;

      await expect(readOpenAiChatGptStoredConnection(USER_OWNER)).resolves.toEqual({
        kind: 'disabled',
      });
      expect(kms.requests).toEqual([]);
    });

    it('reads a missing row as null', async () => {
      await expect(readOpenAiChatGptStoredConnection(USER_OWNER)).resolves.toBeNull();
    });

    it('reads an enabled row without an envelope as invalid, not as no connection', async () => {
      rows.push(storedRow(buildConnection(), { encrypted_connection_envelope: null }));

      await expect(readOpenAiChatGptStoredConnection(USER_OWNER)).resolves.toEqual({
        kind: 'invalid',
      });
    });

    it.each([
      ['is not JSON', 'not json'],
      ['is not the expected shape', JSON.stringify({ unexpected: true })],
    ])('reads an enabled row whose payload %s as invalid', async (_label, plaintext) => {
      rows.push(storedRowWithPlaintext(plaintext));

      await expect(readOpenAiChatGptStoredConnection(USER_OWNER)).resolves.toEqual({
        kind: 'invalid',
      });
    });

    it('still reads a disabled row without a payload as disabled', async () => {
      rows.push(
        storedRow(buildConnection(), { encrypted_connection_envelope: null, is_enabled: false })
      );

      await expect(readOpenAiChatGptStoredConnection(USER_OWNER)).resolves.toEqual({
        kind: 'disabled',
      });
    });

    it('leaves the display read of the same rows as null', async () => {
      rows.push(storedRow(buildConnection(), { encrypted_connection_envelope: null }));

      await expect(getOpenAiChatGptStoredConnection(USER_OWNER)).resolves.toBeNull();
    });
  });

  it('replaces the existing row on save instead of inserting a second', async () => {
    await saveOpenAiChatGptConnection(USER_OWNER, buildConnection(), TEST_USER_ID);
    await saveOpenAiChatGptConnection(
      USER_OWNER,
      buildConnection({ access_token: 'access-token-2', refresh_token: 'refresh-token-2' }),
      TEST_USER_ID
    );

    expect(rows).toHaveLength(1);
    const stored = await getOpenAiChatGptConnection(USER_OWNER);
    expect(stored?.access_token).toBe('access-token-2');
    expect(stored?.refresh_token).toBe('refresh-token-2');
  });

  it('returns null for a row without an envelope', async () => {
    rows.push(storedRow(buildConnection(), { encrypted_connection_envelope: null }));

    await expect(getOpenAiChatGptConnection(USER_OWNER)).resolves.toBeNull();
    await expect(getOpenAiChatGptStoredConnection(USER_OWNER)).resolves.toBeNull();
    expect(kms.requests).toEqual([]);
  });

  it('returns null when the decrypted payload is not JSON', async () => {
    rows.push(storedRowWithPlaintext('not json'));

    await expect(getOpenAiChatGptConnection(USER_OWNER)).resolves.toBeNull();
  });

  it('returns null when the decrypted payload is not the expected shape', async () => {
    rows.push(storedRowWithPlaintext(JSON.stringify({ unexpected: true })));

    await expect(getOpenAiChatGptConnection(USER_OWNER)).resolves.toBeNull();
  });

  it('returns null when no row exists', async () => {
    await expect(getOpenAiChatGptConnection(USER_OWNER)).resolves.toBeNull();
  });

  it('clears a previous error state when the connection is saved again', async () => {
    const errored = {
      ...buildConnection(),
      access_token: '',
      expires_at: 0,
      status: 'error' as const,
      error_message: 'expired',
      error_at: new Date().toISOString(),
    };
    rows.push(storedRow(errored, { is_enabled: false }));

    await saveOpenAiChatGptConnection(USER_OWNER, buildConnection(), TEST_USER_ID);

    const stored = await getOpenAiChatGptConnection(USER_OWNER);
    expect(stored?.status).toBe('connected');
    expect(stored?.error_message).toBeUndefined();
    expect(stored?.error_at).toBeUndefined();
    expect(rows[0].is_enabled).toBe(true);
  });

  it('invalidates cached catalog eligibility on connection mutations', async () => {
    const ownerKey = openAiChatGptOwnerKey(USER_OWNER);
    const load = jest.fn(async () => true);
    const eligibility = () => getOpenAiChatGptCatalogEligibility(ownerKey, load);

    await expect(eligibility()).resolves.toBe(true);
    await expect(eligibility()).resolves.toBe(true);
    expect(load).toHaveBeenCalledTimes(1);

    await saveOpenAiChatGptConnection(USER_OWNER, buildConnection(), TEST_USER_ID);
    await expect(eligibility()).resolves.toBe(true);
    expect(load).toHaveBeenCalledTimes(2);

    await setOpenAiChatGptConnectionEnabled(USER_OWNER, false);
    await expect(eligibility()).resolves.toBe(true);
    expect(load).toHaveBeenCalledTimes(3);

    await setOpenAiChatGptConnectionEnabled(USER_OWNER, true);
    await expect(eligibility()).resolves.toBe(true);
    expect(load).toHaveBeenCalledTimes(4);

    await clearOpenAiChatGptConnection(USER_OWNER);
    await expect(eligibility()).resolves.toBe(true);
    expect(load).toHaveBeenCalledTimes(5);
  });

  it('keeps cached catalog eligibility when an enable toggle changes nothing', async () => {
    const ownerKey = openAiChatGptOwnerKey(USER_OWNER);
    const load = jest.fn(async () => true);
    const eligibility = () => getOpenAiChatGptCatalogEligibility(ownerKey, load);

    await expect(eligibility()).resolves.toBe(true);
    expect(load).toHaveBeenCalledTimes(1);

    await expect(setOpenAiChatGptConnectionEnabled(USER_OWNER, false)).resolves.toBe(
      'no_connection'
    );
    await expect(setOpenAiChatGptConnectionEnabled(USER_OWNER, true)).resolves.toBe(
      'no_connection'
    );
    await expect(eligibility()).resolves.toBe(true);
    expect(load).toHaveBeenCalledTimes(1);

    rows.push(
      storedRow(buildConnection({ status: 'error', error_message: 'expired' }), {
        is_enabled: false,
      })
    );
    await expect(setOpenAiChatGptConnectionEnabled(USER_OWNER, true)).resolves.toBe(
      'not_connected'
    );
    await expect(eligibility()).resolves.toBe(true);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('invalidates cached catalog eligibility on direct payload writes', async () => {
    const ownerKey = openAiChatGptOwnerKey(USER_OWNER);
    const load = jest.fn(async () => true);
    const eligibility = () => getOpenAiChatGptCatalogEligibility(ownerKey, load);

    await expect(eligibility()).resolves.toBe(true);
    expect(load).toHaveBeenCalledTimes(1);

    const sealingKey = await createOpenAiChatGptConnectionSealingKey(USER_OWNER, TEST_USER_ID);
    await writeOpenAiChatGptConnection(
      db,
      USER_OWNER,
      buildConnection({ access_token: 'rotated-token' }),
      sealingKey
    );
    await expect(eligibility()).resolves.toBe(true);
    expect(load).toHaveBeenCalledTimes(2);

    await markOpenAiChatGptConnectionErrored(
      db,
      USER_OWNER,
      buildConnection({ access_token: 'rotated-token' }),
      'expired',
      sealingKey
    );
    await expect(eligibility()).resolves.toBe(true);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('invalidates cached catalog eligibility on a sealed refusal', async () => {
    await saveOpenAiChatGptConnection(USER_OWNER, buildConnection(), TEST_USER_ID);
    const credentialKeyId = rows[0].encrypted_connection_envelope?.key_id ?? null;
    const ownerKey = openAiChatGptOwnerKey(USER_OWNER);
    const load = jest.fn(async () => true);
    const eligibility = () => getOpenAiChatGptCatalogEligibility(ownerKey, load);

    await expect(eligibility()).resolves.toBe(true);
    expect(load).toHaveBeenCalledTimes(1);

    await markOpenAiChatGptNotEligible(USER_OWNER, {
      accessToken: 'access-token-1',
      credentialKeyId,
      message: 'not eligible',
    });

    await expect(eligibility()).resolves.toBe(true);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('invalidates cached catalog eligibility when a refusal clears the credential', async () => {
    await saveOpenAiChatGptConnection(USER_OWNER, buildConnection(), TEST_USER_ID);
    const credentialKeyId = rows[0].encrypted_connection_envelope?.key_id ?? null;
    kms.fail('/data-key');
    const ownerKey = openAiChatGptOwnerKey(USER_OWNER);
    const load = jest.fn(async () => true);
    const eligibility = () => getOpenAiChatGptCatalogEligibility(ownerKey, load);

    await expect(eligibility()).resolves.toBe(true);
    expect(load).toHaveBeenCalledTimes(1);

    await markOpenAiChatGptNotEligible(USER_OWNER, {
      accessToken: 'access-token-1',
      credentialKeyId,
      message: 'not eligible',
    });

    expect(rows[0].encrypted_connection_envelope).toBeNull();
    await expect(eligibility()).resolves.toBe(true);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('waits for the refusal transaction to commit before invalidating cache', async () => {
    await saveOpenAiChatGptConnection(USER_OWNER, buildConnection(), TEST_USER_ID);
    const credentialKeyId = rows[0].encrypted_connection_envelope?.key_id ?? null;
    const ownerKey = openAiChatGptOwnerKey(USER_OWNER);
    const load = jest.fn(async () => true);
    const eligibility = () => getOpenAiChatGptCatalogEligibility(ownerKey, load);

    await expect(eligibility()).resolves.toBe(true);
    let releaseCommit!: () => void;
    const commitGate = new Promise<void>(resolve => {
      releaseCommit = resolve;
    });
    let transactionReachedCommit!: () => void;
    const atCommit = new Promise<void>(resolve => {
      transactionReachedCommit = resolve;
    });
    mockDb.transaction.mockImplementationOnce(
      async (callback: (tx: MockDb) => Promise<unknown>) => {
        const transaction = beginMockTransaction();
        try {
          const result = await callback(mockDb);
          transactionReachedCommit();
          await commitGate;
          transaction.commit();
          return result;
        } catch (error) {
          transaction.rollback();
          throw error;
        }
      }
    );

    const refusal = markOpenAiChatGptNotEligible(USER_OWNER, {
      accessToken: 'access-token-1',
      credentialKeyId,
      message: 'not eligible',
    });
    await atCommit;

    await expect(eligibility()).resolves.toBe(true);
    expect(load).toHaveBeenCalledTimes(1);

    releaseCommit();
    await refusal;
    await expect(eligibility()).resolves.toBe(true);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('keeps cached catalog eligibility when the refusal transaction rolls back', async () => {
    await saveOpenAiChatGptConnection(USER_OWNER, buildConnection(), TEST_USER_ID);
    const credentialKeyId = rows[0].encrypted_connection_envelope?.key_id ?? null;
    const ownerKey = openAiChatGptOwnerKey(USER_OWNER);
    const load = jest.fn(async () => true);
    const eligibility = () => getOpenAiChatGptCatalogEligibility(ownerKey, load);

    await expect(eligibility()).resolves.toBe(true);
    mockDb.transaction.mockImplementationOnce(
      async (callback: (tx: MockDb) => Promise<unknown>) => {
        const transaction = beginMockTransaction();
        try {
          await callback(mockDb);
          throw new Error('transaction rolled back');
        } catch (error) {
          transaction.rollback();
          throw error;
        }
      }
    );

    await expect(
      markOpenAiChatGptNotEligible(USER_OWNER, {
        accessToken: 'access-token-1',
        credentialKeyId,
        message: 'not eligible',
      })
    ).rejects.toThrow('transaction rolled back');

    await expect(eligibility()).resolves.toBe(true);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('waits for a transactional clear to commit before invalidating cache', async () => {
    await saveOpenAiChatGptConnection(USER_OWNER, buildConnection(), TEST_USER_ID);
    const ownerKey = openAiChatGptOwnerKey(USER_OWNER);
    const load = jest.fn(async () => true);
    const eligibility = () => getOpenAiChatGptCatalogEligibility(ownerKey, load);

    await expect(eligibility()).resolves.toBe(true);
    expect(load).toHaveBeenCalledTimes(1);

    let releaseCommit!: () => void;
    const commitGate = new Promise<void>(resolve => {
      releaseCommit = resolve;
    });
    let transactionReachedCommit!: () => void;
    const atCommit = new Promise<void>(resolve => {
      transactionReachedCommit = resolve;
    });
    mockDb.transaction.mockImplementationOnce(
      async (callback: (tx: MockDb) => Promise<unknown>) => {
        const transaction = beginMockTransaction();
        try {
          const result = await callback(mockDb);
          transactionReachedCommit();
          await commitGate;
          transaction.commit();
          return result;
        } catch (error) {
          transaction.rollback();
          throw error;
        }
      }
    );

    const clearing = db.transaction(async tx => {
      await clearOpenAiChatGptConnection(USER_OWNER, tx);
    });
    await atCommit;

    await expect(eligibility()).resolves.toBe(true);
    expect(load).toHaveBeenCalledTimes(1);

    releaseCommit();
    await clearing;
    await expect(eligibility()).resolves.toBe(true);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('keeps cached positive eligibility when a transactional clear rolls back', async () => {
    await saveOpenAiChatGptConnection(USER_OWNER, buildConnection(), TEST_USER_ID);
    const ownerKey = openAiChatGptOwnerKey(USER_OWNER);
    const load = jest.fn(async () => true);
    const eligibility = () => getOpenAiChatGptCatalogEligibility(ownerKey, load);

    await expect(eligibility()).resolves.toBe(true);
    mockDb.transaction.mockImplementationOnce(
      async (callback: (tx: MockDb) => Promise<unknown>) => {
        const transaction = beginMockTransaction();
        try {
          await callback(mockDb);
          throw new Error('transaction rolled back');
        } catch (error) {
          transaction.rollback();
          throw error;
        }
      }
    );

    await expect(
      db.transaction(async tx => {
        await clearOpenAiChatGptConnection(USER_OWNER, tx);
      })
    ).rejects.toThrow('transaction rolled back');

    await expect(eligibility()).resolves.toBe(true);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('defers each transactional mutation invalidation until its own transaction commits', async () => {
    type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
    const ownerKey = openAiChatGptOwnerKey(USER_OWNER);
    const load = jest.fn(async () => false);
    const eligibility = () => getOpenAiChatGptCatalogEligibility(ownerKey, load);

    await expect(eligibility()).resolves.toBe(false);
    let expectedLoads = 1;

    const connection = buildConnection();
    const sealingKey = await createOpenAiChatGptConnectionSealingKey(USER_OWNER, TEST_USER_ID);
    const mutations: Array<(tx: Tx) => Promise<void>> = [
      async tx => {
        await saveOpenAiChatGptConnection(USER_OWNER, connection, TEST_USER_ID, {
          executor: tx,
          sealingKey,
        });
      },
      tx => writeOpenAiChatGptConnection(tx, USER_OWNER, connection, sealingKey),
      tx => markOpenAiChatGptConnectionErrored(tx, USER_OWNER, connection, 'expired', sealingKey),
    ];

    for (const mutate of mutations) {
      let releaseCommit!: () => void;
      const commitGate = new Promise<void>(resolve => {
        releaseCommit = resolve;
      });
      let transactionReachedCommit!: () => void;
      const atCommit = new Promise<void>(resolve => {
        transactionReachedCommit = resolve;
      });
      mockDb.transaction.mockImplementationOnce(
        async (callback: (tx: MockDb) => Promise<unknown>) => {
          const transaction = beginMockTransaction();
          try {
            const result = await callback(mockDb);
            transactionReachedCommit();
            await commitGate;
            transaction.commit();
            return result;
          } catch (error) {
            transaction.rollback();
            throw error;
          }
        }
      );

      const writing = db.transaction(mutate);
      await atCommit;

      await expect(eligibility()).resolves.toBe(false);
      expect(load).toHaveBeenCalledTimes(expectedLoads);

      releaseCommit();
      await writing;
      expectedLoads += 1;
      await expect(eligibility()).resolves.toBe(false);
      expect(load).toHaveBeenCalledTimes(expectedLoads);
    }
  });

  it('keeps cached negative eligibility when a transactional save rolls back', async () => {
    const ownerKey = openAiChatGptOwnerKey(USER_OWNER);
    const load = jest.fn(async () => false);
    const eligibility = () => getOpenAiChatGptCatalogEligibility(ownerKey, load);
    const sealingKey = await createOpenAiChatGptConnectionSealingKey(USER_OWNER, TEST_USER_ID);

    await expect(eligibility()).resolves.toBe(false);
    mockDb.transaction.mockImplementationOnce(
      async (callback: (tx: MockDb) => Promise<unknown>) => {
        const transaction = beginMockTransaction();
        try {
          await callback(mockDb);
          throw new Error('transaction rolled back');
        } catch (error) {
          transaction.rollback();
          throw error;
        }
      }
    );

    await expect(
      db.transaction(async tx => {
        await saveOpenAiChatGptConnection(USER_OWNER, buildConnection(), TEST_USER_ID, {
          executor: tx,
          sealingKey,
        });
      })
    ).rejects.toThrow('transaction rolled back');

    await expect(eligibility()).resolves.toBe(false);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('runs transaction hooks after commit and drops them on rollback', async () => {
    const events: string[] = [];
    const connection = installDrizzleTransactionCommitHooks({
      transaction: async (callback: (transaction: object) => Promise<unknown>) => {
        const result = await callback({ rollback: () => {} });
        events.push('commit');
        return result;
      },
    });
    await connection.transaction(async transaction => {
      afterDrizzleTransactionCommit(transaction, () => events.push('hook'));
    });
    expect(events).toEqual(['commit', 'hook']);

    const rolledBack = installDrizzleTransactionCommitHooks({
      transaction: async (callback: (transaction: object) => Promise<unknown>) => {
        await callback({ rollback: () => {} });
        throw new Error('transaction rolled back');
      },
    });
    await expect(
      rolledBack.transaction(async transaction => {
        afterDrizzleTransactionCommit(transaction, () => events.push('stale-hook'));
      })
    ).rejects.toThrow('transaction rolled back');
    expect(events).toEqual(['commit', 'hook']);
  });

  it('drops hooks registered in a rolled-back nested transaction', async () => {
    type FakeTransaction = {
      transaction: (callback: (nestedTransaction: object) => Promise<unknown>) => Promise<unknown>;
    };
    const events: string[] = [];
    const connection = installDrizzleTransactionCommitHooks({
      transaction: async (callback: (transaction: FakeTransaction) => Promise<unknown>) => {
        const transaction: FakeTransaction = {
          transaction: async (nestedCallback: (nestedTransaction: object) => Promise<unknown>) => {
            try {
              return await nestedCallback({});
            } catch (error) {
              events.push('nested-rollback');
              throw error;
            }
          },
        };
        const result = await callback(transaction);
        events.push('commit');
        return result;
      },
    });

    await connection.transaction(async transaction => {
      afterDrizzleTransactionCommit(transaction, () => events.push('root-hook'));
      await transaction.transaction(async nestedTransaction => {
        afterDrizzleTransactionCommit(nestedTransaction, () => events.push('nested-hook'));
      });
      await expect(
        transaction.transaction(async nestedTransaction => {
          afterDrizzleTransactionCommit(nestedTransaction, () => events.push('rolled-back-hook'));
          throw new Error('nested rolled back');
        })
      ).rejects.toThrow('nested rolled back');
    });

    expect(events).toEqual(['nested-rollback', 'commit', 'root-hook', 'nested-hook']);
  });

  it('clearOpenAiChatGptConnection deletes only the account row', async () => {
    await saveOpenAiChatGptConnection(USER_OWNER, buildConnection(), TEST_USER_ID);
    await saveOpenAiChatGptConnection(ORG_OWNER, buildConnection(), TEST_USER_ID);

    await clearOpenAiChatGptConnection(USER_OWNER);

    expect(rows).toHaveLength(1);
    expect(rows[0].organization_id).toBe(TEST_ORG_ID);
    await expect(getOpenAiChatGptConnection(USER_OWNER)).resolves.toBeNull();
  });

  describe('setOpenAiChatGptConnectionEnabled', () => {
    it('turns a connected row off without touching its payload or asking the KMS', async () => {
      rows.push(storedRow(buildConnection()));
      const envelope = rows[0].encrypted_connection_envelope;

      await expect(setOpenAiChatGptConnectionEnabled(USER_OWNER, false)).resolves.toBe('updated');

      expect(rows[0].is_enabled).toBe(false);
      expect(rows[0].encrypted_connection_envelope).toEqual(envelope);
      expect(kms.requests).toEqual([]);
      expect(mockDb.transaction).not.toHaveBeenCalled();
    });

    it('turns a row off even when its payload is in the error state', async () => {
      rows.push(
        storedRow(buildConnection({ status: 'error', error_message: 'expired' }), {
          is_enabled: true,
        })
      );

      await expect(setOpenAiChatGptConnectionEnabled(USER_OWNER, false)).resolves.toBe('updated');

      expect(rows[0].is_enabled).toBe(false);
    });

    it('turns a connected row back on under a row lock', async () => {
      rows.push(storedRow(buildConnection(), { is_enabled: false }));

      await expect(setOpenAiChatGptConnectionEnabled(USER_OWNER, true)).resolves.toBe('updated');

      expect(rows[0].is_enabled).toBe(true);
      expect(mockDb.transaction).toHaveBeenCalledTimes(1);
      await expect(getOpenAiChatGptStoredConnection(USER_OWNER)).resolves.toMatchObject({
        isEnabled: true,
        connection: { status: 'connected' },
      });
    });

    it('refuses to turn on an errored row and leaves it off', async () => {
      rows.push(
        storedRow(buildConnection({ status: 'error', error_message: 'expired' }), {
          is_enabled: false,
        })
      );

      await expect(setOpenAiChatGptConnectionEnabled(USER_OWNER, true)).resolves.toBe(
        'not_connected'
      );

      expect(rows[0].is_enabled).toBe(false);
    });

    it('refuses to turn on a row whose payload does not decrypt', async () => {
      rows.push({ ...storedRowWithPlaintext('not json'), is_enabled: false });

      await expect(setOpenAiChatGptConnectionEnabled(USER_OWNER, true)).resolves.toBe(
        'not_connected'
      );

      expect(rows[0].is_enabled).toBe(false);
    });

    it('reports no_connection when the row is missing', async () => {
      await expect(setOpenAiChatGptConnectionEnabled(USER_OWNER, false)).resolves.toBe(
        'no_connection'
      );
      await expect(setOpenAiChatGptConnectionEnabled(USER_OWNER, true)).resolves.toBe(
        'no_connection'
      );
    });

    it('changes only the account row', async () => {
      rows.push(storedRow(buildConnection()));
      rows.push(storedRow(buildConnection(), { organization_id: TEST_ORG_ID }));

      await expect(setOpenAiChatGptConnectionEnabled(USER_OWNER, false)).resolves.toBe('updated');

      expect(rows.map(row => row.is_enabled)).toEqual([false, true]);
    });
  });

  describe('KMS envelopes', () => {
    it('writes the payload only into the envelope', async () => {
      await saveOpenAiChatGptConnection(USER_OWNER, buildConnection(), 'connecting-user');

      const [row] = rows;
      const serialized = JSON.stringify(row.encrypted_connection_envelope);
      expect(serialized).not.toContain('access-token-1');
      expect(serialized).not.toContain('refresh-token-1');
      expect(row.encrypted_connection_envelope).toMatchObject({
        envelope_version: 1,
      });
      expect(row.encrypted_connection_envelope?.key_id).toEqual(expect.any(String));
    });

    it('creates the data key for the connecting user before the write', async () => {
      await saveOpenAiChatGptConnection(ORG_OWNER, buildConnection(), 'connecting-user');

      expect(kms.requests).toHaveLength(1);
      expect(kms.requests[0]).toEqual({
        path: '/data-key',
        body: {
          key_id: rows[0].encrypted_connection_envelope?.key_id,
          owner_type: 'user',
          owner_id: TEST_USER_ID,
          provider_id: `openai-chatgpt-oauth:organization:${TEST_ORG_ID}`,
          actor_user_id: 'connecting-user',
        },
      });
    });

    it('replaces the envelope and the key id when the connection is saved again', async () => {
      await saveOpenAiChatGptConnection(USER_OWNER, buildConnection(), TEST_USER_ID);
      const first = rows[0];

      await saveOpenAiChatGptConnection(
        USER_OWNER,
        buildConnection({ access_token: 'access-token-2', refresh_token: 'refresh-token-2' }),
        TEST_USER_ID
      );

      const [second] = rows;
      expect(second.encrypted_connection_envelope).not.toEqual(first.encrypted_connection_envelope);
      expect(second.encrypted_connection_envelope?.key_id).not.toBe(
        first.encrypted_connection_envelope?.key_id
      );
      await expect(getOpenAiChatGptConnection(USER_OWNER)).resolves.toMatchObject({
        access_token: 'access-token-2',
        refresh_token: 'refresh-token-2',
      });
    });

    it('reads the envelope with the owner, provider and key id as the decrypt context', async () => {
      await saveOpenAiChatGptConnection(USER_OWNER, buildConnection(), TEST_USER_ID);
      kms.requests.length = 0;

      await expect(getOpenAiChatGptConnection(USER_OWNER)).resolves.toEqual(buildConnection());

      expect(kms.requests.map(request => request.path)).toEqual(['/decrypt']);
      expect(kms.requests[0].body).toMatchObject({
        key_id: rows[0].encrypted_connection_envelope?.key_id,
        owner_type: 'user',
        owner_id: TEST_USER_ID,
        provider_id: 'openai-chatgpt-oauth:personal',
      });
    });

    it('throws when the KMS service refuses the decrypt', async () => {
      await saveOpenAiChatGptConnection(USER_OWNER, buildConnection(), TEST_USER_ID);
      kms.fail('/decrypt');

      await expect(getOpenAiChatGptConnection(USER_OWNER)).rejects.toBeInstanceOf(
        CredentialKmsError
      );
    });

    it('does not create a data key when the KMS service fails, and stores nothing', async () => {
      kms.fail('/data-key');

      await expect(
        saveOpenAiChatGptConnection(USER_OWNER, buildConnection(), TEST_USER_ID)
      ).rejects.toThrow('/data-key');
      expect(rows).toEqual([]);
    });

    it('reads an envelope sealed through the helper that the writers share', async () => {
      rows.push(storedRow(buildConnection()));

      await expect(getOpenAiChatGptConnection(USER_OWNER)).resolves.toEqual(buildConnection());
      expect(kms.requests.map(request => request.path)).toEqual(['/decrypt']);
    });

    it('derives the personal owner ordinary sign-in writes', () => {
      expect(openAiChatGptPersonalOwner(TEST_USER_ID)).toEqual({
        kiloUserId: TEST_USER_ID,
        organizationId: null,
      });
      expect(openAiChatGptOwnerKey(openAiChatGptPersonalOwner(TEST_USER_ID))).toBe(
        `${TEST_USER_ID}:personal`
      );
    });
  });
});
