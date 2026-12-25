import { describe, test, expect } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import { MAX_PROFILE_VARS, profileVarColumns, setVar, setVars } from './profile-vars-service';
import { createLimitTestDb, TEST_PROFILE_ID } from './profile-limit-test-db';
import type { ProfileOwner } from './types';
import {
  buildAgentProfileNetworkSecretAad,
  buildAgentProfileVarAad,
  GcpKmsTransientError,
  parseGcpKmsEnvelope,
} from '@kilocode/encryption';
import { NETWORK_SECRET_LIMITS } from '@kilocode/worker-utils/network-secrets';
import { inMemoryKmsSealer } from './kms-test-double';
import { createProfileWithContent } from './profile-create-service';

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

  test('applies combined deletes and upserts in one transaction and lock', async () => {
    const { db, state } = createLimitTestDb(2, ['OLD_ONE', 'OLD_TWO']);

    await setVars(
      db,
      PUBLIC_KEY,
      TEST_PROFILE_ID,
      [{ key: 'NEW_ONE', value: 'one', isSecret: false }],
      OWNER,
      ['OLD_ONE', 'OLD_TWO']
    );

    expect(state.lockCalls).toBe(1);
    expect(state.varDeletes).toBe(1);
    expect(state.deletedKeys).toEqual(['OLD_ONE', 'OLD_TWO']);
    expect(state.upserts).toBe(1);
    expect(state.rowCount).toBe(1);
    expect(state.varKeys).toEqual(['NEW_ONE']);
  });

  test('deletes a batch without issuing an upsert', async () => {
    const { db, state } = createLimitTestDb(2, ['OLD_ONE', 'OLD_TWO']);

    await setVars(db, PUBLIC_KEY, TEST_PROFILE_ID, [], OWNER, ['OLD_ONE']);

    expect(state.lockCalls).toBe(1);
    expect(state.varDeletes).toBe(1);
    expect(state.upserts).toBe(0);
    expect(state.rowCount).toBe(1);
    expect(state.varKeys).toEqual(['OLD_TWO']);
  });

  test('frees cap slots with the delete phase before checking the profile cap', async () => {
    const keys = storedKeys(MAX_PROFILE_VARS);
    const { db, state } = createLimitTestDb(MAX_PROFILE_VARS, keys);

    await setVars(
      db,
      PUBLIC_KEY,
      TEST_PROFILE_ID,
      [{ key: 'NEW_VAR', value: 'value', isSecret: false }],
      OWNER,
      [keys[0]!]
    );

    expect(state.varDeletes).toBe(1);
    expect(state.upserts).toBe(1);
    expect(state.rowCount).toBe(MAX_PROFILE_VARS);
    expect(state.varKeys).toContain('NEW_VAR');
    expect(state.varKeys).not.toContain(keys[0]);
  });

  test('frees a network-secret slot with the delete phase before checking the secret cap', async () => {
    const networkVars = Array.from({ length: NETWORK_SECRET_LIMITS.MAX_SECRETS }, (_, index) => ({
      key: `NET_${String(index)}`,
      delivery: 'network' as const,
    }));
    const { db, state } = createLimitTestDb(NETWORK_SECRET_LIMITS.MAX_SECRETS, networkVars);

    await setVars(
      db,
      RSA_PUBLIC_KEY,
      TEST_PROFILE_ID,
      [
        {
          key: 'NEW_NET',
          value: 'synthetic-value',
          isSecret: true,
          networkSecret: { allowedHosts: ['registry.example.com'], locations: ['header'] },
        },
      ],
      OWNER,
      [networkVars[0]!.key]
    );

    expect(state.varDeletes).toBe(1);
    expect(state.upserts).toBe(1);
    expect(state.rowCount).toBe(NETWORK_SECRET_LIMITS.MAX_SECRETS);
    expect(state.varKeys).toContain('NEW_NET');
    expect(state.varKeys).not.toContain(networkVars[0]!.key);
  });

  test('rolls back the delete when the batched upsert exceeds the cap', async () => {
    const keys = storedKeys(MAX_PROFILE_VARS);
    const { db, state } = createLimitTestDb(MAX_PROFILE_VARS, keys);

    await expect(
      setVars(
        db,
        PUBLIC_KEY,
        TEST_PROFILE_ID,
        [
          { key: 'NEW_ONE', value: 'one', isSecret: false },
          { key: 'NEW_TWO', value: 'two', isSecret: false },
        ],
        OWNER,
        [keys[0]!]
      )
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

    expect(state.varDeletes).toBe(1);
    expect(state.upserts).toBe(0);
    expect(state.rowCount).toBe(MAX_PROFILE_VARS);
    expect(state.deletedKeys).toEqual([]);
    expect(state.varKeys).toEqual(keys);
  });

  test('rejects a key that both upserts and deletes before KMS or Postgres', async () => {
    const { db, state } = createLimitTestDb(0);
    let seals = 0;
    const sealer = {
      seal() {
        seals += 1;
        return Promise.reject(new Error('Cloud KMS must not be called'));
      },
    };

    await expect(
      setVars(
        db,
        sealer,
        TEST_PROFILE_ID,
        [{ key: 'OVERLAP', value: 'secret', isSecret: true }],
        OWNER,
        ['OVERLAP']
      )
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    expect(seals).toBe(0);
    expect(state.lockCalls).toBe(0);
    expect(state.advisoryLocks).toBe(0);
    expect(state.varDeletes).toBe(0);
    expect(state.upserts).toBe(0);
  });

  test('rejects duplicate delete keys before touching Postgres', async () => {
    const { db, state } = createLimitTestDb(0);

    await expect(
      setVars(db, PUBLIC_KEY, TEST_PROFILE_ID, [], OWNER, ['DUP', 'DUP'])
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    expect(state.lockCalls).toBe(0);
    expect(state.advisoryLocks).toBe(0);
    expect(state.varDeletes).toBe(0);
  });

  test('refuses a batched delete for a profile the caller does not hold', async () => {
    const { db, state } = createLimitTestDb(
      1,
      ['OLD_KEY'],
      [{ id: TEST_PROFILE_ID, ownerType: 'user', ownerId: 'someone-else', isDefault: false }]
    );

    await expect(
      setVars(db, PUBLIC_KEY, TEST_PROFILE_ID, [], OWNER, ['OLD_KEY'])
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    expect(state.varDeletes).toBe(0);
    expect(state.varKeys).toEqual(['OLD_KEY']);
  });
});
