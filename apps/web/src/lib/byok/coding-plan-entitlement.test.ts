/* eslint-disable drizzle/enforce-delete-with-where */
import {
  byokOwner,
  enabledStoredByokKeys,
  getStoredByokKeys,
} from '@kilocode/web-shared/lib/ai-gateway/byok';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  testByokEnvelope,
  useFakeByokKms,
} from '@kilocode/web-shared/tests/helpers/byok-kms.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { byok_api_keys, kilocode_users } from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';

useFakeByokKms();

async function seedMiniMaxKey(managementSource: 'user' | 'coding_plan', isEnabled = true) {
  const user = await insertTestUser();
  await db.insert(byok_api_keys).values({
    kilo_user_id: user.id,
    provider_id: 'minimax',
    encrypted_api_key_envelope: testByokEnvelope(`minimax-${crypto.randomUUID()}`),
    management_source: managementSource,
    is_enabled: isEnabled,
    created_by: user.id,
  });
  return user;
}

async function seedBytePlusKey(managementSource: 'user' | 'coding_plan', isEnabled = true) {
  const user = await insertTestUser();
  await db.insert(byok_api_keys).values({
    kilo_user_id: user.id,
    provider_id: 'byteplus-coding',
    encrypted_api_key_envelope: testByokEnvelope(`byteplus-${crypto.randomUUID()}`),
    management_source: managementSource,
    is_enabled: isEnabled,
    created_by: user.id,
  });
  return user;
}

// The routing path reads the owner's keys once with `getStoredByokKeys`, routes among the enabled
// ones and decrypts the key it picks, whatever its `management_source`.
async function routableKeys(userId: string) {
  const stored = await getStoredByokKeys(db, byokOwner(userId, null));
  const decrypted = await Promise.all(
    enabledStoredByokKeys(stored).map(({ providerId }) => stored.decrypt(providerId))
  );
  return decrypted.map(result => {
    if (result.kind !== 'decrypted') throw new Error('BYOK key did not decrypt');
    return result.credential;
  });
}

afterEach(async () => {
  await db.delete(byok_api_keys);
  await db.delete(kilocode_users);
});

describe('Coding Plan MiniMax BYOK routing', () => {
  it('loads a MiniMax Coding Plan-installed key through ordinary MiniMax routing', async () => {
    const user = await seedMiniMaxKey('coding_plan');

    const byok = await routableKeys(user.id);

    expect(byok).toHaveLength(1);
    expect(byok[0].providerId).toBe('minimax');
  });

  it('uses a subscriber replacement as ordinary MiniMax BYOK', async () => {
    const user = await seedMiniMaxKey('user');

    const byok = await routableKeys(user.id);

    expect(byok).toHaveLength(1);
    expect(byok[0].providerId).toBe('minimax');
  });

  it('does not route a disabled MiniMax BYOK key', async () => {
    const user = await seedMiniMaxKey('coding_plan', false);

    expect(await routableKeys(user.id)).toEqual([]);
  });

  it('does not route after the configured MiniMax key is deleted', async () => {
    const user = await seedMiniMaxKey('coding_plan');
    await db.delete(byok_api_keys).where(eq(byok_api_keys.kilo_user_id, user.id));

    expect(await routableKeys(user.id)).toEqual([]);
  });
});

describe('Coding Plan BytePlus BYOK routing', () => {
  it('loads a BytePlus Coding Plan-installed key through ordinary direct BYOK routing', async () => {
    const user = await seedBytePlusKey('coding_plan');

    const byok = await routableKeys(user.id);

    expect(byok).toHaveLength(1);
    expect(byok[0].providerId).toBe('byteplus-coding');
  });
});
