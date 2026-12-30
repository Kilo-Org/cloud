/* eslint-disable require-await, @typescript-eslint/require-await -- the in-memory KV fake settles without await */
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The pending-send memory stores through the encrypted-kv module; the mock
// below is an in-memory per-scope store with the real map semantics, keeping
// the native SQLCipher chain out of this node suite.
const kvMock = vi.hoisted(() => {
  const scopes = new Map<string, Map<string, { v: string; updatedAt: number }>>();
  let clock = 0;
  return {
    scopes,
    getItem: vi.fn<(scope: string, k: string) => Promise<string | null>>(
      async (scope, k) => scopes.get(scope)?.get(k)?.v ?? null
    ),
    setItem: vi.fn(async (scope: string, k: string, v: string) => {
      clock += 1;
      let bucket = scopes.get(scope);
      if (!bucket) {
        bucket = new Map();
        scopes.set(scope, bucket);
      }
      bucket.set(k, { v, updatedAt: clock });
    }),
    removeItem: vi.fn(async (scope: string, k: string) => {
      scopes.get(scope)?.delete(k);
    }),
    evictOldestEntriesByPrefix: vi.fn(async (scope: string, prefix: string, maxEntries: number) => {
      const bucket = scopes.get(scope);
      if (!bucket) {
        return 0;
      }
      const owned = [...bucket.entries()]
        .filter(([k]) => k.startsWith(prefix))
        .sort(
          (a, b) => a[1].updatedAt - b[1].updatedAt || (a[0] < b[0] ? -1 : Number(a[0] > b[0]))
        );
      const excess = owned.length - maxEntries;
      if (excess <= 0) {
        return 0;
      }
      for (const [k] of owned.slice(0, excess)) {
        bucket.delete(k);
      }
      return excess;
    }),
  };
});

vi.mock('@/lib/persist/encrypted-kv', () => ({
  getItem: kvMock.getItem,
  setItem: kvMock.setItem,
  removeItem: kvMock.removeItem,
  evictOldestEntriesByPrefix: kvMock.evictOldestEntriesByPrefix,
}));

// `readCacheScope` is imported from read-cache, which loads expo-secure-store.
vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn(async () => null),
  setItemAsync: vi.fn(async () => undefined),
  deleteItemAsync: vi.fn(async () => undefined),
}));

/* eslint-disable import/first */
import { currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import { readCacheScope } from '@/lib/persist/read-cache';
import {
  clearPendingSendConfirmation,
  PENDING_SEND_MAX_IDS,
  persistPendingSendConfirmation,
  readPendingSendConfirmations,
} from './pending-send-confirmations';
/* eslint-enable import/first */

const USER_ID = 'u1';
const SESSION_ID = 'ses-1';
const OWNER = { userId: USER_ID, authEpoch: currentAuthEpoch() };
const KEY = `pending-send:${SESSION_ID}`;

describe('pending send confirmations', () => {
  beforeEach(() => {
    kvMock.scopes.clear();
    kvMock.getItem.mockClear();
    kvMock.setItem.mockClear();
    kvMock.removeItem.mockClear();
    kvMock.evictOldestEntriesByPrefix.mockClear();
    setSignOutActive(false);
  });

  it('reads an empty list for a session with no pending send', async () => {
    await expect(readPendingSendConfirmations(USER_ID, SESSION_ID)).resolves.toEqual([]);
  });

  it('round-trips a pending send in the read-cache scope', async () => {
    await persistPendingSendConfirmation({
      owner: OWNER,
      sessionId: SESSION_ID,
      messageId: 'msg-1',
      text: 'hello',
    });

    await expect(readPendingSendConfirmations(USER_ID, SESSION_ID)).resolves.toEqual([
      { messageId: 'msg-1', text: 'hello' },
    ]);
    const [scope, key] = vi.mocked(kvMock.setItem).mock.calls[0] ?? [];
    expect(scope).toBe(readCacheScope(USER_ID));
    expect(key).toBe(KEY);
  });

  it('retires an entry once the confirmation arrived', async () => {
    await persistPendingSendConfirmation({
      owner: OWNER,
      sessionId: SESSION_ID,
      messageId: 'msg-1',
      text: 'hello',
    });
    await persistPendingSendConfirmation({
      owner: OWNER,
      sessionId: SESSION_ID,
      messageId: 'msg-2',
      text: 'world',
    });

    await clearPendingSendConfirmation({ owner: OWNER, sessionId: SESSION_ID, messageId: 'msg-1' });

    await expect(readPendingSendConfirmations(USER_ID, SESSION_ID)).resolves.toEqual([
      { messageId: 'msg-2', text: 'world' },
    ]);
  });

  it('removes the entry entirely when the last pending send settles', async () => {
    await persistPendingSendConfirmation({
      owner: OWNER,
      sessionId: SESSION_ID,
      messageId: 'msg-1',
      text: 'hello',
    });
    await clearPendingSendConfirmation({ owner: OWNER, sessionId: SESSION_ID, messageId: 'msg-1' });

    await expect(readPendingSendConfirmations(USER_ID, SESSION_ID)).resolves.toEqual([]);
    expect(kvMock.scopes.get(readCacheScope(USER_ID))?.has(KEY)).toBe(false);
  });

  it('keeps one entry per id and bounds the list', async () => {
    await persistPendingSendConfirmation({
      owner: OWNER,
      sessionId: SESSION_ID,
      messageId: 'msg-1',
      text: 'hello',
    });
    await persistPendingSendConfirmation({
      owner: OWNER,
      sessionId: SESSION_ID,
      messageId: 'msg-1',
      text: 'hello',
    });
    await expect(readPendingSendConfirmations(USER_ID, SESSION_ID)).resolves.toEqual([
      { messageId: 'msg-1', text: 'hello' },
    ]);

    for (let index = 0; index < PENDING_SEND_MAX_IDS + 3; index += 1) {
      // eslint-disable-next-line no-await-in-loop -- cap order depends on write order.
      await persistPendingSendConfirmation({
        owner: OWNER,
        sessionId: SESSION_ID,
        messageId: `msg-late-${index}`,
        text: `late ${index}`,
      });
    }

    const ids = await readPendingSendConfirmations(USER_ID, SESSION_ID);
    expect(ids).toHaveLength(PENDING_SEND_MAX_IDS);
    expect(ids.map(entry => entry.messageId)).not.toContain('msg-1');
  });

  it('evicts only pending-send entries beyond the session cap', async () => {
    const scope = readCacheScope(USER_ID);
    kvMock.scopes.set(
      scope,
      new Map([
        ['read-cache', { v: '{"blob":true}', updatedAt: 0 }],
        ['transcript:ses-1', { v: '{"page":true}', updatedAt: 0 }],
        ['resolved-delivery:ses-1', { v: '["msg-1"]', updatedAt: 0 }],
      ])
    );

    for (let index = 0; index <= 20; index += 1) {
      // eslint-disable-next-line no-await-in-loop -- eviction order depends on write order.
      await persistPendingSendConfirmation({
        owner: OWNER,
        sessionId: `ses-${index}`,
        messageId: 'msg-1',
        text: 'hello',
      });
    }

    const keys = [...(kvMock.scopes.get(scope)?.keys() ?? [])];
    expect(keys).toContain('read-cache');
    expect(keys).toContain('transcript:ses-1');
    expect(keys).toContain('resolved-delivery:ses-1');
    const pending = [...keys].filter(key => key.startsWith('pending-send:'));
    expect(pending).toHaveLength(20);
    expect(pending).not.toContain('pending-send:ses-0');
    expect(pending).toContain('pending-send:ses-20');
    expect(kvMock.evictOldestEntriesByPrefix).toHaveBeenCalledWith(
      scope,
      'pending-send:',
      expect.any(Number)
    );
  });

  it('keeps the other entries readable when a send carried only attachments', async () => {
    await persistPendingSendConfirmation({
      owner: OWNER,
      sessionId: SESSION_ID,
      messageId: 'msg-text',
      text: 'hello',
    });
    // An attachment-only send carries no text; it is not recorded, and it must
    // not make the stored list unreadable either.
    await persistPendingSendConfirmation({
      owner: OWNER,
      sessionId: SESSION_ID,
      messageId: 'msg-files',
      text: '',
    });

    await expect(readPendingSendConfirmations(USER_ID, SESSION_ID)).resolves.toEqual([
      { messageId: 'msg-text', text: 'hello' },
    ]);
  });

  it('reads a stored list whose entry carries empty text', async () => {
    const scope = readCacheScope(USER_ID);
    kvMock.scopes.set(
      scope,
      new Map([
        [
          KEY,
          {
            v: JSON.stringify([{ messageId: 'msg-files', text: '' }]),
            updatedAt: 1,
          },
        ],
      ])
    );

    await expect(readPendingSendConfirmations(USER_ID, SESSION_ID)).resolves.toEqual([
      { messageId: 'msg-files', text: '' },
    ]);
  });

  it('never leaks one account pending send to another account', async () => {
    await persistPendingSendConfirmation({
      owner: OWNER,
      sessionId: SESSION_ID,
      messageId: 'msg-1',
      text: 'hello',
    });

    await expect(readPendingSendConfirmations('u2', SESSION_ID)).resolves.toEqual([]);
  });

  it('refuses writes after sign-out starts', async () => {
    setSignOutActive(true);

    await persistPendingSendConfirmation({
      owner: OWNER,
      sessionId: SESSION_ID,
      messageId: 'msg-1',
      text: 'hello',
    });

    await expect(readPendingSendConfirmations(USER_ID, SESSION_ID)).resolves.toEqual([]);
    expect(kvMock.setItem).not.toHaveBeenCalled();
  });

  it('is a no-op for an empty owner, session id, or message id', async () => {
    await persistPendingSendConfirmation({
      owner: { userId: '', authEpoch: OWNER.authEpoch },
      sessionId: SESSION_ID,
      messageId: 'm',
      text: 'hello',
    });
    await persistPendingSendConfirmation({
      owner: OWNER,
      sessionId: '',
      messageId: 'm',
      text: 'hello',
    });
    await persistPendingSendConfirmation({
      owner: OWNER,
      sessionId: SESSION_ID,
      messageId: '',
      text: 'hello',
    });

    expect(kvMock.setItem).not.toHaveBeenCalled();
  });

  it('treats a corrupt entry as a miss', async () => {
    const scope = readCacheScope(USER_ID);
    kvMock.scopes.set(scope, new Map([[KEY, { v: 'not-json', updatedAt: 1 }]]));
    await expect(readPendingSendConfirmations(USER_ID, SESSION_ID)).resolves.toEqual([]);
  });
});
