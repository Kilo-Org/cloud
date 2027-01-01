import { describe, test, expect } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import {
  MAX_PROFILE_VARS,
  listVars,
  profileVarColumns,
  setVar,
  setVars,
} from './profile-vars-service';
import { createLimitTestDb, TEST_PROFILE_ID } from './profile-limit-test-db';
import type { ProfileOwner } from './types';
import {
  buildAgentProfileNetworkSecretAad,
  buildAgentProfileVarAad,
  GcpKmsTransientError,
  parseGcpKmsEnvelope,
} from '@kilocode/encryption';
import { inMemoryKmsSealer } from './kms-test-double';
import { createProfileWithContent } from './profile-create-service';
import type { WorkerDb } from '@kilocode/db';
import { agent_environment_profile_vars, agent_environment_profiles } from '@kilocode/db/schema';
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

const OWNER: ProfileOwner = { type: 'user', id: 'user_test' };
const PUBLIC_KEY = '';

const { publicKey: rsaPublicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const RSA_PUBLIC_KEY = Buffer.from(rsaPublicKey.export({ type: 'spki', format: 'pem' })).toString(
  'base64'
);

function storedKeys(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `VAR_${String(index)}`);
}

describe('setVar limits', () => {
  test('stores a new variable below the cap', async () => {
    const { db, state } = createLimitTestDb(MAX_PROFILE_VARS - 1, storedKeys(MAX_PROFILE_VARS - 1));

    await expect(
      setVar(db, PUBLIC_KEY, TEST_PROFILE_ID, 'API_KEY', 'value', false, OWNER)
    ).resolves.toBeUndefined();

    expect(state.upserts).toBe(1);
    expect(state.rowCount).toBe(MAX_PROFILE_VARS);
    expect(state.lockCalls).toBe(1);
  });

  test('refuses a variable beyond the cap and writes nothing', async () => {
    const { db, state } = createLimitTestDb(MAX_PROFILE_VARS, storedKeys(MAX_PROFILE_VARS));

    await expect(
      setVar(db, PUBLIC_KEY, TEST_PROFILE_ID, 'API_KEY', 'value', false, OWNER)
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

    expect(state.upserts).toBe(0);
    expect(state.rowCount).toBe(MAX_PROFILE_VARS);
    expect(state.lockCalls).toBe(1);
  });

  test('sets a stored variable at the cap', async () => {
    const { db, state } = createLimitTestDb(MAX_PROFILE_VARS, [
      ...storedKeys(MAX_PROFILE_VARS - 1),
      'API_KEY',
    ]);

    await expect(
      setVar(db, PUBLIC_KEY, TEST_PROFILE_ID, 'API_KEY', 'rotated', false, OWNER)
    ).resolves.toBeUndefined();

    expect(state.upserts).toBe(1);
    expect(state.rowCount).toBe(MAX_PROFILE_VARS);
    expect(state.lockCalls).toBe(1);
  });

  test('keeps concurrent writes within the cap', async () => {
    const { db, state } = createLimitTestDb(MAX_PROFILE_VARS - 1, storedKeys(MAX_PROFILE_VARS - 1));

    const results = await Promise.allSettled([
      setVar(db, PUBLIC_KEY, TEST_PROFILE_ID, 'FIRST', 'a', false, OWNER),
      setVar(db, PUBLIC_KEY, TEST_PROFILE_ID, 'SECOND', 'b', false, OWNER),
    ]);

    expect(results.map(result => result.status)).toEqual(['fulfilled', 'rejected']);
    expect(state.rowCount).toBe(MAX_PROFILE_VARS);
    expect(state.lockCalls).toBe(2);
  });

  test('applies the key rules to a new key', async () => {
    const { db, state } = createLimitTestDb(0);

    await expect(
      setVar(db, PUBLIC_KEY, TEST_PROFILE_ID, 'api key', 'value', false, OWNER)
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    expect(state.upserts).toBe(0);
    expect(state.lockCalls).toBe(1);
  });

  test('applies the reserved-name rule to a new key', async () => {
    const { db, state } = createLimitTestDb(0);

    await expect(
      setVar(db, PUBLIC_KEY, TEST_PROFILE_ID, 'KILO_PROFILE', 'value', false, OWNER)
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    expect(state.upserts).toBe(0);
    expect(state.lockCalls).toBe(1);
  });
});

describe('profileVarColumns', () => {
  test('stores a plain variable as env delivery with no policy', async () => {
    await expect(
      profileVarColumns(RSA_PUBLIC_KEY, TEST_PROFILE_ID, {
        key: 'PLAIN_VAR',
        value: 'plain-value',
        isSecret: false,
      })
    ).resolves.toEqual({
      key: 'PLAIN_VAR',
      value: 'plain-value',
      is_secret: false,
      delivery: 'env',
      allowed_hosts: null,
      injection_locations: null,
    });
  });

  test('encrypts a secret variable and keeps env delivery', async () => {
    const columns = await profileVarColumns(RSA_PUBLIC_KEY, TEST_PROFILE_ID, {
      key: 'SECRET_VAR',
      value: 'the-plaintext',
      isSecret: true,
    });

    expect(columns).toMatchObject({
      key: 'SECRET_VAR',
      is_secret: true,
      delivery: 'env',
      allowed_hosts: null,
      injection_locations: null,
    });
    expect(columns.value).not.toBe('the-plaintext');
    expect(JSON.parse(columns.value)).toMatchObject({
      algorithm: 'rsa-aes-256-gcm',
      encryptedData: expect.any(String),
      encryptedDEK: expect.any(String),
    });
  });

  test('stores a policy-carrying variable as network delivery with its policy', async () => {
    const columns = await profileVarColumns(RSA_PUBLIC_KEY, TEST_PROFILE_ID, {
      key: 'SERVICE_TOKEN',
      value: 'the-network-plaintext',
      isSecret: true,
      networkSecret: { allowedHosts: ['registry.example.com'], locations: ['header'] },
    });

    expect(columns).toMatchObject({
      key: 'SERVICE_TOKEN',
      is_secret: true,
      delivery: 'network',
      allowed_hosts: ['registry.example.com'],
      injection_locations: ['header'],
    });
    expect(columns.value).not.toBe('the-network-plaintext');
    // A network value carries its own envelope shape, not the env-secret one.
    expect(JSON.parse(columns.value)).toMatchObject({
      network: {
        algorithm: 'rsa-aes-256-gcm',
        encryptedData: expect.any(String),
        encryptedDEK: expect.any(String),
      },
    });
  });

  test('refuses a policy-carrying variable whose policy is invalid', async () => {
    await expect(
      profileVarColumns(RSA_PUBLIC_KEY, TEST_PROFILE_ID, {
        key: 'SERVICE_TOKEN',
        value: 'value',
        isSecret: true,
        networkSecret: { allowedHosts: [], locations: ['header'] },
      })
    ).rejects.toThrow();
  });

  test('seals with Cloud KMS under the profile AADs its reader derives', async () => {
    const { sealer, decrypter } = inMemoryKmsSealer();

    const env = await profileVarColumns(sealer, TEST_PROFILE_ID, {
      key: 'SECRET_VAR',
      value: 'the-plaintext',
      isSecret: true,
    });
    const network = await profileVarColumns(sealer, TEST_PROFILE_ID, {
      key: 'SERVICE_TOKEN',
      value: 'the-network-plaintext',
      isSecret: true,
      networkSecret: { allowedHosts: ['registry.example.com'], locations: ['header'] },
    });

    await expect(
      decrypter.decrypt(
        parseGcpKmsEnvelope(env.value),
        buildAgentProfileVarAad(TEST_PROFILE_ID, 'SECRET_VAR')
      )
    ).resolves.toBe('the-plaintext');
    const { network: networkEnvelope } = JSON.parse(network.value) as { network: unknown };
    await expect(
      decrypter.decrypt(
        parseGcpKmsEnvelope(networkEnvelope),
        buildAgentProfileNetworkSecretAad(TEST_PROFILE_ID, 'SERVICE_TOKEN')
      )
    ).resolves.toBe('the-network-plaintext');
  });

  test('a profile create seals under its own profile id before taking the creation lock', async () => {
    const { db, state } = createLimitTestDb(0);
    const { sealer: kms, decrypter } = inMemoryKmsSealer();
    const sealed: Array<{ aad: string; locksHeld: number; envelope: unknown }> = [];
    const sealer = {
      async seal(plaintext: string, aad: string) {
        const locksHeld = state.advisoryLocks + state.lockCalls;
        const envelope = await kms.seal(plaintext, aad);
        sealed.push({ aad, locksHeld, envelope });
        return envelope;
      },
    };

    const { id } = await createProfileWithContent(db, sealer, OWNER, OWNER.id, {
      name: 'KMS',
      vars: [{ key: 'SECRET_VAR', value: 'the-plaintext', isSecret: true }],
    });

    expect(sealed).toHaveLength(1);
    expect(sealed[0]?.locksHeld).toBe(0);
    expect(state.advisoryLocks).toBe(1);
    await expect(
      decrypter.decrypt(
        parseGcpKmsEnvelope(sealed[0]?.envelope),
        buildAgentProfileVarAad(id, 'SECRET_VAR')
      )
    ).resolves.toBe('the-plaintext');
  });

  test('a secret write to a profile the caller does not hold makes no Cloud KMS call', async () => {
    const { db, state } = createLimitTestDb(
      0,
      [],
      [{ id: TEST_PROFILE_ID, ownerType: 'user', ownerId: 'someone-else', isDefault: false }]
    );
    let seals = 0;
    const sealer = {
      seal() {
        seals += 1;
        return Promise.reject(new Error('Cloud KMS must not be called'));
      },
    };

    await expect(
      setVar(db, sealer, TEST_PROFILE_ID, 'SECRET_VAR', 'the-plaintext', true, OWNER)
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(seals).toBe(0);
    expect(state.upserts).toBe(0);
  });

  test('a Cloud KMS failure rejects with no RSA fallback', async () => {
    const failing = { seal: () => Promise.reject(new GcpKmsTransientError('unavailable')) };

    await expect(
      profileVarColumns(failing, TEST_PROFILE_ID, {
        key: 'SECRET_VAR',
        value: 'the-plaintext',
        isSecret: true,
      })
    ).rejects.toBeInstanceOf(GcpKmsTransientError);
  });
});

describe('setVars batch writes', () => {
  test('writes a batch in one transaction and one multi-row upsert', async () => {
    const { db, state } = createLimitTestDb(0);

    await setVars(
      db,
      PUBLIC_KEY,
      TEST_PROFILE_ID,
      [
        { key: 'FIRST', value: 'one', isSecret: false },
        { key: 'SECOND', value: 'two', isSecret: false },
        { key: 'THIRD', value: 'three', isSecret: false },
      ],
      OWNER
    );

    expect(state.upserts).toBe(1);
    expect(state.lockCalls).toBe(1);
    expect(state.rowCount).toBe(3);
  });

  test('updates existing keys at the cap without counting them as new', async () => {
    const keys = storedKeys(MAX_PROFILE_VARS);
    const { db, state } = createLimitTestDb(MAX_PROFILE_VARS, keys);

    await setVars(
      db,
      PUBLIC_KEY,
      TEST_PROFILE_ID,
      [
        { key: keys[0]!, value: 'rotated-a', isSecret: false },
        { key: keys[1]!, value: 'rotated-b', isSecret: false },
      ],
      OWNER
    );

    expect(state.upserts).toBe(1);
    expect(state.lockCalls).toBe(1);
    expect(state.rowCount).toBe(MAX_PROFILE_VARS);
  });

  test('rejects a batch whose net-new keys exceed the cap and writes nothing', async () => {
    const keys = storedKeys(MAX_PROFILE_VARS - 1);
    const { db, state } = createLimitTestDb(MAX_PROFILE_VARS - 1, keys);

    await expect(
      setVars(
        db,
        PUBLIC_KEY,
        TEST_PROFILE_ID,
        [
          { key: keys[0]!, value: 'rotated', isSecret: false },
          { key: 'NEW_ONE', value: 'one', isSecret: false },
          { key: 'NEW_TWO', value: 'two', isSecret: false },
        ],
        OWNER
      )
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

    expect(state.upserts).toBe(0);
    expect(state.lockCalls).toBe(1);
    expect(state.rowCount).toBe(MAX_PROFILE_VARS - 1);
  });

  test('rejects duplicate keys before touching Postgres', async () => {
    const { db, state } = createLimitTestDb(0);

    await expect(
      setVars(
        db,
        PUBLIC_KEY,
        TEST_PROFILE_ID,
        [
          { key: 'DUPLICATE', value: 'one', isSecret: false },
          { key: 'DUPLICATE', value: 'two', isSecret: false },
        ],
        OWNER
      )
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    expect(state.upserts).toBe(0);
    expect(state.lockCalls).toBe(0);
    expect(state.advisoryLocks).toBe(0);
    expect(state.rowCount).toBe(0);
  });

  test('validates every new key before writing any row', async () => {
    const { db, state } = createLimitTestDb(0);

    await expect(
      setVars(
        db,
        PUBLIC_KEY,
        TEST_PROFILE_ID,
        [
          { key: 'VALID_KEY', value: 'one', isSecret: false },
          { key: 'api key', value: 'two', isSecret: false },
        ],
        OWNER
      )
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    expect(state.upserts).toBe(0);
    expect(state.lockCalls).toBe(1);
    expect(state.rowCount).toBe(0);
  });

  test('refuses delivery-mode changes for existing keys', async () => {
    const { db, state } = createLimitTestDb(1, ['API_KEY']);

    await expect(
      setVars(
        db,
        RSA_PUBLIC_KEY,
        TEST_PROFILE_ID,
        [
          {
            key: 'API_KEY',
            value: 'secret',
            isSecret: true,
            networkSecret: { allowedHosts: ['registry.example.com'], locations: ['header'] },
          },
        ],
        OWNER
      )
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    expect(state.upserts).toBe(0);
    expect(state.rowCount).toBe(1);
  });

  test('seals every secret before opening the transaction', async () => {
    const { db, state } = createLimitTestDb(0);
    const { sealer: kms } = inMemoryKmsSealer();
    const locksHeld: number[] = [];
    const sealer = {
      async seal(plaintext: string, aad: string) {
        locksHeld.push(state.advisoryLocks + state.lockCalls);
        return kms.seal(plaintext, aad);
      },
    };

    await setVars(
      db,
      sealer,
      TEST_PROFILE_ID,
      [
        { key: 'SECRET_ONE', value: 'one', isSecret: true },
        { key: 'SECRET_TWO', value: 'two', isSecret: true },
      ],
      OWNER
    );

    expect(locksHeld).toEqual([0, 0]);
    expect(state.lockCalls).toBe(1);
    expect(state.upserts).toBe(1);
    expect(state.rowCount).toBe(2);
  });
});

describe('listVars ownership and query shape', () => {
  const DIALECT = new PgDialect();
  type VarsQuery = {
    selection: Record<string, unknown>;
    table?: unknown;
    joinTable?: unknown;
    joinCondition?: unknown;
    where?: unknown;
    orderBy?: unknown;
  };

  function createListVarsDb(rows: unknown[]) {
    const queries: VarsQuery[] = [];
    const db = {
      select(selection: Record<string, unknown>) {
        const entry = { selection } as VarsQuery;
        const query = {
          from(table: unknown) {
            entry.table = table;
            queries.push(entry);
            return query;
          },
          leftJoin(table: unknown, condition: unknown) {
            entry.joinTable = table;
            entry.joinCondition = condition;
            return query;
          },
          where(condition: unknown) {
            entry.where = condition;
            return query;
          },
          orderBy(column: unknown) {
            entry.orderBy = column;
            return Promise.resolve(rows);
          },
        };
        return query;
      },
    } as unknown as WorkerDb;
    return { db, queries };
  }

  const storedRow = {
    profileId: TEST_PROFILE_ID,
    key: 'SAMPLE_VAR',
    value: '***',
    isSecret: true,
    delivery: 'env' as const,
    allowedHosts: null,
    locations: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
  };

  test('resolves an owned profile and its variables in one LEFT JOIN query', async () => {
    const { db, queries } = createListVarsDb([storedRow]);

    const vars = await listVars(db, TEST_PROFILE_ID, OWNER);

    expect(vars).toEqual([
      {
        key: 'SAMPLE_VAR',
        value: '***',
        isSecret: true,
        delivery: 'env',
        allowedHosts: null,
        locations: null,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
      },
    ]);
    expect(queries).toHaveLength(1);
    expect(queries[0].table).toBe(agent_environment_profiles);
    expect(queries[0].joinTable).toBe(agent_environment_profile_vars);
    const joinSql = DIALECT.sqlToQuery(queries[0].joinCondition as SQL).sql.toLowerCase();
    expect(joinSql).toContain('"agent_environment_profile_vars"."profile_id"');
    expect(joinSql).toContain('"agent_environment_profiles"."id"');
    const where = DIALECT.sqlToQuery(queries[0].where as SQL);
    expect(where.sql.toLowerCase()).toContain('"id" =');
    expect(where.sql.toLowerCase()).toContain('"owned_by_user_id" =');
    expect(where.params).toEqual(expect.arrayContaining([TEST_PROFILE_ID, OWNER.id]));
    expect(DIALECT.sqlToQuery(sql`${queries[0].orderBy as SQL}`).sql.toLowerCase()).toContain(
      '"key"'
    );
    const valueSelection = queries[0].selection.value as SQL | { sql: SQL };
    const valueSql = DIALECT.sqlToQuery(
      'sql' in valueSelection ? valueSelection.sql : valueSelection
    ).sql.toLowerCase();
    expect(valueSql).toContain('case');
    expect(valueSql).toContain('is_secret');
    expect(valueSql).toContain('network');
  });

  test('returns an empty list for an accessible profile with no variables', async () => {
    const { db, queries } = createListVarsDb([
      { ...storedRow, key: null, value: null, isSecret: null, delivery: null },
    ]);

    await expect(listVars(db, TEST_PROFILE_ID, OWNER)).resolves.toEqual([]);
    expect(queries).toHaveLength(1);
  });

  test('throws NOT_FOUND when the profile is absent or unowned', async () => {
    const { db, queries } = createListVarsDb([]);

    await expect(listVars(db, TEST_PROFILE_ID, OWNER)).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'Profile not found',
    });
    expect(queries).toHaveLength(1);
  });
});
