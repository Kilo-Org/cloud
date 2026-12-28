import { describe, expect, it } from 'vitest';
import {
  LOCAL_AGENT_PAIRING_NOTICE_STORAGE_KEY,
  loadPairingNotice,
  savePairingNotice,
} from './pairing-notice';
import { localAgentRedeemFailureSchema } from './redeem';
import type { LocalAgentStorageArea, LocalAgentStorageKey } from './storage';

const createStorage = () => {
  const items = new Map<LocalAgentStorageKey, unknown>();
  const storage: LocalAgentStorageArea = {
    getItem: key => items.get(key),
    removeItem: key => {
      items.delete(key);
    },
    setItem: (key, value) => {
      items.set(key, value);
    },
  };

  return { items, storage };
};

describe('pairing notice persistence', () => {
  it('round-trips every pairing failure reason', async () => {
    await Promise.all(
      localAgentRedeemFailureSchema.options.map(async reason => {
        const { items, storage } = createStorage();

        await savePairingNotice(storage, reason);

        await expect(loadPairingNotice(storage)).resolves.toBe(reason);
        expect(items.get(LOCAL_AGENT_PAIRING_NOTICE_STORAGE_KEY)).toStrictEqual({ notice: reason });
      })
    );
  });

  it('round-trips the pairing permission notice', async () => {
    const { items, storage } = createStorage();

    await savePairingNotice(storage, 'permission_required');

    await expect(loadPairingNotice(storage)).resolves.toBe('permission_required');
    expect(items.get(LOCAL_AGENT_PAIRING_NOTICE_STORAGE_KEY)).toStrictEqual({
      notice: 'permission_required',
    });
  });

  it('loads null by default and for unknown stored values', async () => {
    const { items, storage } = createStorage();

    await expect(loadPairingNotice(storage)).resolves.toBeNull();
    items.set(LOCAL_AGENT_PAIRING_NOTICE_STORAGE_KEY, { notice: 'unknown' });
    await expect(loadPairingNotice(storage)).resolves.toBeNull();
    items.set(LOCAL_AGENT_PAIRING_NOTICE_STORAGE_KEY, 'malformed');
    await expect(loadPairingNotice(storage)).resolves.toBeNull();
  });
});
