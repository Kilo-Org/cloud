import { describe, test, expect } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import { NETWORK_SECRET_LIMITS } from '@kilocode/worker-utils/network-secrets';
import {
  MAX_PROFILE_VARS,
  applyNetworkSecretChanges,
  profileVarColumns,
  setVar,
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

describe('applyNetworkSecretChanges', () => {
  const networkSecret = (key: string) => ({
    key,
    value: 'synthetic-secret',
    allowedHosts: ['example.com'],
    locations: ['header' as const],
  });

  test('applies deletes and upserts in one transaction with a single lock and batched statements', async () => {
    const { db, state } = createLimitTestDb(3, ['ENV_KEY'], [], [], ['OLD_TOKEN', 'KEEP_TOKEN']);

    await applyNetworkSecretChanges(
      db,
      RSA_PUBLIC_KEY,
      TEST_PROFILE_ID,
      [{ key: 'OLD_TOKEN', delete: true }, networkSecret('KEEP_TOKEN'), networkSecret('NEW_TOKEN')],
      OWNER
    );

    expect(state.lockCalls).toBe(1);
    expect(state.varDeletes).toBe(1);
    expect(state.upserts).toBe(1);
    expect(state.rowCount).toBe(3);
  });

  test('replaces a network secret at the profile variable cap in one batch', async () => {
    const { db, state } = createLimitTestDb(
      MAX_PROFILE_VARS,
      storedKeys(MAX_PROFILE_VARS - 1),
      [],
      [],
      ['OLD_TOKEN']
    );

    await applyNetworkSecretChanges(
      db,
      RSA_PUBLIC_KEY,
      TEST_PROFILE_ID,
      [{ key: 'OLD_TOKEN', delete: true }, networkSecret('NEW_TOKEN')],
      OWNER
    );

    expect(state.lockCalls).toBe(1);
    expect(state.varDeletes).toBe(1);
    expect(state.upserts).toBe(1);
    expect(state.rowCount).toBe(MAX_PROFILE_VARS);
  });

  test('deletes a network secret and updates one in place on an over-cap profile', async () => {
    const deleting = createLimitTestDb(
      MAX_PROFILE_VARS + 1,
      storedKeys(MAX_PROFILE_VARS),
      [],
      [],
      ['OLD_TOKEN']
    );

    await applyNetworkSecretChanges(
      deleting.db,
      RSA_PUBLIC_KEY,
      TEST_PROFILE_ID,
      [{ key: 'OLD_TOKEN', delete: true }],
      OWNER
    );

    expect(deleting.state.varDeletes).toBe(1);
    expect(deleting.state.rowCount).toBe(MAX_PROFILE_VARS);

    const updating = createLimitTestDb(
      MAX_PROFILE_VARS + 1,
      storedKeys(MAX_PROFILE_VARS),
      [],
      [],
      ['OLD_TOKEN']
    );

    await applyNetworkSecretChanges(
      updating.db,
      RSA_PUBLIC_KEY,
      TEST_PROFILE_ID,
      [networkSecret('OLD_TOKEN')],
      OWNER
    );

    expect(updating.state.upserts).toBe(1);
    expect(updating.state.rowCount).toBe(MAX_PROFILE_VARS + 1);

    const empty = createLimitTestDb(
      MAX_PROFILE_VARS + 1,
      storedKeys(MAX_PROFILE_VARS),
      [],
      [],
      ['OLD_TOKEN']
    );
    await expect(
      applyNetworkSecretChanges(empty.db, RSA_PUBLIC_KEY, TEST_PROFILE_ID, [], OWNER)
    ).resolves.toBeUndefined();
    expect(empty.state.varDeletes).toBe(0);
    expect(empty.state.upserts).toBe(0);
    expect(empty.state.rowCount).toBe(MAX_PROFILE_VARS + 1);
  });

  test('rejects deleting an environment variable through the network secret batch', async () => {
    const { db, state } = createLimitTestDb(2, ['API_KEY'], [], [], ['OLD_TOKEN']);

    await expect(
      applyNetworkSecretChanges(
        db,
        RSA_PUBLIC_KEY,
        TEST_PROFILE_ID,
        [
          { key: 'OLD_TOKEN', delete: true },
          { key: 'API_KEY', delete: true },
        ],
        OWNER
      )
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    expect(state.varDeletes).toBe(0);
    expect(state.upserts).toBe(0);
    expect(state.rowCount).toBe(2);
  });

  test('replaces a network secret at the network-secret cap in one batch', async () => {
    const networkKeys = Array.from(
      { length: NETWORK_SECRET_LIMITS.MAX_SECRETS },
      (_, index) => `TOKEN_${String(index)}`
    );
    const { db, state } = createLimitTestDb(
      NETWORK_SECRET_LIMITS.MAX_SECRETS,
      [],
      [],
      [],
      networkKeys
    );

    await applyNetworkSecretChanges(
      db,
      RSA_PUBLIC_KEY,
      TEST_PROFILE_ID,
      [{ key: networkKeys[0]!, delete: true }, networkSecret('NEW_TOKEN')],
      OWNER
    );

    expect(state.lockCalls).toBe(1);
    expect(state.varDeletes).toBe(1);
    expect(state.upserts).toBe(1);
    expect(state.rowCount).toBe(NETWORK_SECRET_LIMITS.MAX_SECRETS);
  });

  test('rejects a delivery-mode change and a batch beyond either cap without writing', async () => {
    const crossSpace = createLimitTestDb(2, ['API_KEY'], [], [], ['OLD_TOKEN']);
    await expect(
      applyNetworkSecretChanges(
        crossSpace.db,
        RSA_PUBLIC_KEY,
        TEST_PROFILE_ID,
        [{ key: 'OLD_TOKEN', delete: true }, networkSecret('API_KEY')],
        OWNER
      )
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(crossSpace.state.varDeletes).toBe(0);
    expect(crossSpace.state.upserts).toBe(0);
    expect(crossSpace.state.rowCount).toBe(2);

    const profileCap = createLimitTestDb(
      MAX_PROFILE_VARS + 1,
      storedKeys(MAX_PROFILE_VARS),
      [],
      [],
      ['OLD_TOKEN']
    );
    await expect(
      applyNetworkSecretChanges(
        profileCap.db,
        RSA_PUBLIC_KEY,
        TEST_PROFILE_ID,
        [{ key: 'OLD_TOKEN', delete: true }, networkSecret('NEW_TOKEN')],
        OWNER
      )
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(profileCap.state.varDeletes).toBe(0);
    expect(profileCap.state.upserts).toBe(0);
    expect(profileCap.state.rowCount).toBe(MAX_PROFILE_VARS + 1);

    const networkCap = createLimitTestDb(
      NETWORK_SECRET_LIMITS.MAX_SECRETS,
      [],
      [],
      [],
      Array.from(
        { length: NETWORK_SECRET_LIMITS.MAX_SECRETS },
        (_, index) => `TOKEN_${String(index)}`
      )
    );
    await expect(
      applyNetworkSecretChanges(
        networkCap.db,
        RSA_PUBLIC_KEY,
        TEST_PROFILE_ID,
        [networkSecret('NEW_TOKEN')],
        OWNER
      )
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(networkCap.state.upserts).toBe(0);
  });

  test('verifies ownership before Cloud KMS and seals upserts concurrently outside the lock', async () => {
    const denied = createLimitTestDb(
      0,
      [],
      [{ id: TEST_PROFILE_ID, ownerType: 'user', ownerId: 'someone-else', isDefault: false }]
    );
    let deniedSeals = 0;
    const deniedSealer = {
      seal() {
        deniedSeals += 1;
        return Promise.reject(new Error('Cloud KMS must not be called'));
      },
    };
    await expect(
      applyNetworkSecretChanges(
        denied.db,
        deniedSealer,
        TEST_PROFILE_ID,
        [networkSecret('NEW_TOKEN')],
        OWNER
      )
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(deniedSeals).toBe(0);
    expect(denied.state.lockCalls).toBe(0);
    expect(denied.state.upserts).toBe(0);

    const { db, state } = createLimitTestDb(0);
    const { sealer: kms } = inMemoryKmsSealer();
    let started = 0;
    let active = 0;
    let maxActive = 0;
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const locksHeld: number[] = [];
    const sealer = {
      async seal(plaintext: string, aad: string) {
        locksHeld.push(state.lockCalls + state.advisoryLocks);
        started += 1;
        active += 1;
        maxActive = Math.max(maxActive, active);
        if (started === 2) release();
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            gate,
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error('seals did not run concurrently')), 500);
            }),
          ]);
          return await kms.seal(plaintext, aad);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
          active -= 1;
        }
      },
    };

    await applyNetworkSecretChanges(
      db,
      sealer,
      TEST_PROFILE_ID,
      [networkSecret('FIRST_TOKEN'), networkSecret('SECOND_TOKEN')],
      OWNER
    );

    expect(started).toBe(2);
    expect(maxActive).toBe(2);
    expect(locksHeld).toEqual([0, 0]);
    expect(state.lockCalls).toBe(1);
    expect(state.upserts).toBe(1);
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
