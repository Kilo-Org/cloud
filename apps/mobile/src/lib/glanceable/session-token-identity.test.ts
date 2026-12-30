import { beforeEach, describe, expect, it, vi } from 'vitest';

import { WIDGET_STORE_CLASS_MARKER } from '@/lib/auth/secure-store-gated';

import {
  _resetSessionTokenIdentityForTests,
  _setSessionTokenIdentityStoreForTests,
  forgetSessionTokenIdentity,
  readScopeTokenIdentitiesForAccount,
  readSessionTokenIdentities,
  readSessionTokenIdentity,
  rememberScopeTokenIdentity,
  rememberSessionTokenIdentity,
  retireScopeTokenIdentities,
  retireSessionTokenIdentities,
} from './session-token-identity';
import { SESSION_TOKEN_IDENTITY_KEY } from './widget-store';

/**
 * The tokens each followed session's row was written with. What is under test
 * is that a release can name its row after Expo rotated the device token, which
 * needs the record to outlive the process and to stay scoped to its account.
 */

const CTX = { userId: 'user-1', organizationId: 'org-1' };
const STORED_AT = 'ExponentPushToken[stored]';

const stored = new Map<string, string>();
let readsFail = false;
let writes = 0;
const store = {
  getItemAsync: async (key: string) => {
    await Promise.resolve();
    if (readsFail) {
      throw new Error('keychain unavailable');
    }
    return stored.get(key) ?? null;
  },
  setItemAsync: async (key: string, value: string) => {
    await Promise.resolve();
    writes += 1;
    stored.set(key, value);
  },
};

/** A fresh process: the module's memory is gone, the store is not. */
function restart() {
  _resetSessionTokenIdentityForTests();
  _setSessionTokenIdentityStoreForTests(store);
}

beforeEach(() => {
  stored.clear();
  stored.set(WIDGET_STORE_CLASS_MARKER.key, WIDGET_STORE_CLASS_MARKER.value);
  readsFail = false;
  writes = 0;
  _resetSessionTokenIdentityForTests();
  _setSessionTokenIdentityStoreForTests(store);
});

/** Answer once the remembered write has landed in the store. */
async function settled(token: string) {
  await vi.waitFor(() => {
    expect(stored.get(SESSION_TOKEN_IDENTITY_KEY) ?? '').toContain(token);
  });
}

describe('session token identities', () => {
  it('answers the token a row was written with after a restart', async () => {
    rememberSessionTokenIdentity('session-1', CTX, STORED_AT);
    await settled(STORED_AT);

    restart();

    expect(await readSessionTokenIdentities('session-1', CTX)).toEqual([STORED_AT]);
  });

  it('keeps every token of a rotation, newest last, bounded', async () => {
    for (const token of ['one', 'two', 'three', 'four']) {
      rememberSessionTokenIdentity('session-1', CTX, token);
    }
    await settled('four');

    expect(await readSessionTokenIdentities('session-1', null)).toEqual(['two', 'three', 'four']);

    restart();

    expect(await readSessionTokenIdentities('session-1', null)).toEqual(['two', 'three', 'four']);
  });

  it('answers nothing for another account', async () => {
    rememberSessionTokenIdentity('session-1', CTX, STORED_AT);

    expect(
      await readSessionTokenIdentities('session-1', { userId: 'user-2', organizationId: 'org-1' })
    ).toEqual([]);
    expect(
      await readSessionTokenIdentities('session-1', { userId: 'user-1', organizationId: null })
    ).toEqual([]);
  });

  it('answers an empty list, never an error, when the store cannot be read', async () => {
    rememberSessionTokenIdentity('session-1', CTX, STORED_AT);
    restart();
    readsFail = true;

    expect(await readSessionTokenIdentities('session-1', CTX)).toEqual([]);
  });

  it('answers an empty list for an unparseable record', async () => {
    stored.set(SESSION_TOKEN_IDENTITY_KEY, 'not json');

    expect(await readSessionTokenIdentities('session-1', CTX)).toEqual([]);
  });

  it('drops one session, and every session on a teardown', async () => {
    rememberSessionTokenIdentity('session-1', CTX, STORED_AT);
    rememberSessionTokenIdentity('session-2', CTX, 'ExponentPushToken[second]');
    await settled('ExponentPushToken[second]');

    forgetSessionTokenIdentity('session-1');
    await vi.waitFor(() => {
      expect(stored.get(SESSION_TOKEN_IDENTITY_KEY) ?? '').not.toContain(STORED_AT);
    });
    restart();
    expect(await readSessionTokenIdentities('session-1', CTX)).toEqual([]);
    expect(await readSessionTokenIdentities('session-2', CTX)).toEqual([
      'ExponentPushToken[second]',
    ]);

    await retireSessionTokenIdentities(CTX, new Set());
    await vi.waitFor(() => {
      expect(stored.get(SESSION_TOKEN_IDENTITY_KEY) ?? '').not.toContain('ExponentPushToken');
    });
    restart();
    expect(await readSessionTokenIdentities('session-2', CTX)).toEqual([]);
  });

  it('persists the record it drops, so a restart does not merge it back', async () => {
    rememberSessionTokenIdentity('session-1', CTX, 'ExponentPushToken[released]');
    await settled('ExponentPushToken[released]');
    const read = await readSessionTokenIdentity('session-1', CTX);
    if (read === null) {
      throw new Error('the recorded identity must be readable');
    }

    forgetSessionTokenIdentity('session-1', read.version);

    await vi.waitFor(() => {
      expect(stored.get(SESSION_TOKEN_IDENTITY_KEY) ?? '').not.toContain(
        'ExponentPushToken[released]'
      );
    });
    restart();
    expect(await readSessionTokenIdentities('session-1', CTX)).toEqual([]);
  });

  it('keeps the newest sessions only', async () => {
    for (let index = 0; index < 34; index += 1) {
      rememberSessionTokenIdentity(
        `session-${String(index)}`,
        CTX,
        `ExponentPushToken[${String(index)}]`
      );
    }
    await settled('ExponentPushToken[33]');

    restart();

    expect(await readSessionTokenIdentities('session-0', CTX)).toEqual([]);
    expect(await readSessionTokenIdentities('session-1', CTX)).toEqual([]);
    expect(await readSessionTokenIdentities('session-33', CTX)).toEqual(['ExponentPushToken[33]']);
  });

  it('keeps a persisted token when the same session is registered again after a restart', async () => {
    rememberSessionTokenIdentity('session-1', CTX, 'ExponentPushToken[persisted]');
    await settled('ExponentPushToken[persisted]');

    /* A restart, then the restore re-registers the follow with the rotated
       token. The record must hold both: the row may exist under either. */
    restart();
    rememberSessionTokenIdentity('session-1', CTX, 'ExponentPushToken[rotated]');

    expect(await readSessionTokenIdentities('session-1', CTX)).toEqual([
      'ExponentPushToken[persisted]',
      'ExponentPushToken[rotated]',
    ]);

    await vi.waitFor(() => {
      expect(stored.get(SESSION_TOKEN_IDENTITY_KEY) ?? '').toContain(
        'ExponentPushToken[persisted]'
      );
    });
    restart();
    expect(await readSessionTokenIdentities('session-1', CTX)).toEqual([
      'ExponentPushToken[persisted]',
      'ExponentPushToken[rotated]',
    ]);
  });

  it('does not merge a record that belongs to another account', async () => {
    rememberSessionTokenIdentity('session-1', CTX, 'ExponentPushToken[persisted]');
    await settled('ExponentPushToken[persisted]');

    restart();
    const other = { userId: 'user-2', organizationId: null };
    rememberSessionTokenIdentity('session-1', other, 'ExponentPushToken[other]');

    expect(await readSessionTokenIdentities('session-1', other)).toEqual([
      'ExponentPushToken[other]',
    ]);
    expect(await readSessionTokenIdentities('session-1', CTX)).toEqual([]);
  });

  it('retires only the version it read, leaving a newer record in place', async () => {
    rememberSessionTokenIdentity('session-1', CTX, 'ExponentPushToken[first]');
    const read = await readSessionTokenIdentity('session-1', CTX);
    if (read === null) {
      throw new Error('the recorded identity must be readable');
    }

    // A re-follow records its own identity for the same session.
    rememberSessionTokenIdentity('session-1', CTX, 'ExponentPushToken[second]');
    await settled('ExponentPushToken[second]');
    forgetSessionTokenIdentity('session-1', read.version);

    expect(await readSessionTokenIdentities('session-1', CTX)).toEqual([
      'ExponentPushToken[first]',
      'ExponentPushToken[second]',
    ]);
    restart();
    expect(await readSessionTokenIdentities('session-1', CTX)).toContain(
      'ExponentPushToken[second]'
    );
  });

  it('persists scope activity tokens per account across restarts, merged and bounded', async () => {
    const account = { userId: 'user-1' };
    const other = { userId: 'user-2' };
    await rememberScopeTokenIdentity(account, 'scope-one');
    await rememberScopeTokenIdentity(account, 'scope-two');
    await rememberScopeTokenIdentity(account, 'scope-three');
    await rememberScopeTokenIdentity(account, 'scope-four');
    await rememberScopeTokenIdentity(other, 'other-scope');

    expect(await readScopeTokenIdentitiesForAccount(account)).toEqual([
      'scope-two',
      'scope-three',
      'scope-four',
    ]);
    expect(await readScopeTokenIdentitiesForAccount(other)).toEqual(['other-scope']);

    restart();

    expect(await readScopeTokenIdentitiesForAccount(account)).toEqual([
      'scope-two',
      'scope-three',
      'scope-four',
    ]);
    expect(await readScopeTokenIdentitiesForAccount(other)).toEqual(['other-scope']);

    await rememberScopeTokenIdentity(account, 'scope-five');
    expect(await readScopeTokenIdentitiesForAccount(account)).toEqual([
      'scope-three',
      'scope-four',
      'scope-five',
    ]);
    restart();
    expect(await readScopeTokenIdentitiesForAccount(account)).toEqual([
      'scope-three',
      'scope-four',
      'scope-five',
    ]);
  });

  it('retires only the scope tokens whose delete succeeded and keeps failures', async () => {
    const account = { userId: 'user-1' };
    await rememberScopeTokenIdentity(account, 'scope-kept');
    await rememberScopeTokenIdentity(account, 'scope-failed');

    await retireScopeTokenIdentities(account, new Set(['scope-failed']));

    expect(await readScopeTokenIdentitiesForAccount(account)).toEqual(['scope-failed']);
    restart();
    expect(await readScopeTokenIdentitiesForAccount(account)).toEqual(['scope-failed']);

    await retireScopeTokenIdentities(account, new Set());
    expect(await readScopeTokenIdentitiesForAccount(account)).toEqual([]);
    restart();
    expect(await readScopeTokenIdentitiesForAccount(account)).toEqual([]);
  });

  it('starts the next process without waiting on a write left pending by the previous one', async () => {
    const oldWriteStarted = Promise.withResolvers<undefined>();
    const releaseOldWrite = Promise.withResolvers<undefined>();
    const oldValues = new Map<string, string>([
      [WIDGET_STORE_CLASS_MARKER.key, WIDGET_STORE_CLASS_MARKER.value],
    ]);
    _setSessionTokenIdentityStoreForTests({
      getItemAsync: (key: string) => Promise.resolve(oldValues.get(key) ?? null),
      setItemAsync: async (key: string, value: string) => {
        oldWriteStarted.resolve(undefined);
        await releaseOldWrite.promise;
        oldValues.set(key, value);
      },
    });
    rememberSessionTokenIdentity('session-old', CTX, 'old-token');
    await oldWriteStarted.promise;
    rememberSessionTokenIdentity('session-queued', CTX, 'queued-token');

    const nextValues = new Map<string, string>([
      [WIDGET_STORE_CLASS_MARKER.key, WIDGET_STORE_CLASS_MARKER.value],
    ]);
    let nextWriteCount = 0;
    _resetSessionTokenIdentityForTests();
    _setSessionTokenIdentityStoreForTests({
      getItemAsync: (key: string) => Promise.resolve(nextValues.get(key) ?? null),
      setItemAsync: async (key: string, value: string) => {
        nextWriteCount += 1;
        nextValues.set(key, value);
        await Promise.resolve();
      },
    });

    const nextWrite = rememberScopeTokenIdentity({ userId: 'user-1' }, 'next-token');
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });
    expect(nextValues.get(SESSION_TOKEN_IDENTITY_KEY) ?? '').toContain('next-token');

    releaseOldWrite.resolve(undefined);
    await nextWrite;
    await oldWriteStarted.promise;
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });
    expect(nextWriteCount).toBe(1);
    expect(nextValues.get(SESSION_TOKEN_IDENTITY_KEY) ?? '').not.toContain('queued-token');
    expect(nextValues.get(SESSION_TOKEN_IDENTITY_KEY) ?? '').not.toContain('old-token');
  });

  it('coalesces a synchronous burst of mutations into one SecureStore write', async () => {
    for (let index = 0; index < 20; index += 1) {
      rememberSessionTokenIdentity(`session-${String(index)}`, CTX, `burst-${String(index)}`);
    }

    await vi.waitFor(() => {
      expect(stored.get(SESSION_TOKEN_IDENTITY_KEY) ?? '').toContain('burst-19');
    });
    expect(writes).toBe(1);

    restart();
    expect(await readSessionTokenIdentities('session-19', CTX)).toEqual(['burst-19']);
  });

  it('coalesces mutations arriving during an in-flight write into one trailing write', async () => {
    const firstWriteStarted = Promise.withResolvers<undefined>();
    const releaseFirstWrite = Promise.withResolvers<undefined>();
    const values = new Map<string, string>([
      [WIDGET_STORE_CLASS_MARKER.key, WIDGET_STORE_CLASS_MARKER.value],
    ]);
    let writeCount = 0;
    let blocking = true;
    _setSessionTokenIdentityStoreForTests({
      getItemAsync: (key: string) => Promise.resolve(values.get(key) ?? null),
      setItemAsync: async (key: string, value: string) => {
        writeCount += 1;
        values.set(key, value);
        if (blocking) {
          blocking = false;
          firstWriteStarted.resolve(undefined);
          await releaseFirstWrite.promise;
        }
      },
    });

    const account = { userId: 'user-1' };
    const first = rememberScopeTokenIdentity(account, 'scope-first');
    await firstWriteStarted.promise;
    const pending: Promise<void>[] = [];
    for (let index = 0; index < 15; index += 1) {
      pending.push(rememberScopeTokenIdentity(account, `burst-${String(index)}`));
    }
    rememberSessionTokenIdentity('session-1', CTX, 'session-burst');
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });
    expect(writeCount).toBe(1);

    releaseFirstWrite.resolve(undefined);
    await Promise.all([first, ...pending]);
    expect(writeCount).toBe(2);
    const final = values.get(SESSION_TOKEN_IDENTITY_KEY) ?? '';
    expect(final).toContain('burst-14');
    expect(final).toContain('session-burst');
  });

  it('skips a SecureStore write when the serialized payload is unchanged', async () => {
    const account = { userId: 'user-1' };
    await rememberScopeTokenIdentity(account, 'same-token');
    expect(writes).toBe(1);

    await rememberScopeTokenIdentity(account, 'same-token');
    expect(writes).toBe(1);
  });

  it('persists a mutation queued right after an unchanged payload', async () => {
    const account = { userId: 'user-1' };
    await rememberScopeTokenIdentity(account, 'keep-token');
    expect(writes).toBe(1);

    const unchanged = rememberScopeTokenIdentity(account, 'keep-token');
    const retired = retireScopeTokenIdentities(account, new Set());
    await Promise.all([unchanged, retired]);

    expect(writes).toBe(2);
    expect(stored.get(SESSION_TOKEN_IDENTITY_KEY) ?? '').not.toContain('keep-token');
    expect(await readScopeTokenIdentitiesForAccount(account)).toEqual([]);
  });

  it('retries an unchanged payload after a failed write', async () => {
    const values = new Map<string, string>([
      [WIDGET_STORE_CLASS_MARKER.key, WIDGET_STORE_CLASS_MARKER.value],
    ]);
    let writeCount = 0;
    let failNext = true;
    _setSessionTokenIdentityStoreForTests({
      getItemAsync: (key: string) => Promise.resolve(values.get(key) ?? null),
      setItemAsync: (key: string, value: string) => {
        writeCount += 1;
        if (failNext) {
          failNext = false;
          return Promise.reject(new Error('keychain locked'));
        }
        values.set(key, value);
        return Promise.resolve();
      },
    });

    const account = { userId: 'user-1' };
    await rememberScopeTokenIdentity(account, 'retry-token');
    expect(writeCount).toBe(1);
    expect(values.get(SESSION_TOKEN_IDENTITY_KEY) ?? '').not.toContain('retry-token');

    await rememberScopeTokenIdentity(account, 'retry-token');
    expect(writeCount).toBe(2);
    expect(values.get(SESSION_TOKEN_IDENTITY_KEY) ?? '').toContain('retry-token');
  });

  it('reads a version 1 record without a scopes field cleanly', async () => {
    stored.set(
      SESSION_TOKEN_IDENTITY_KEY,
      JSON.stringify({
        version: 1,
        sessions: {
          'session-1': {
            userId: 'user-1',
            organizationId: 'org-1',
            version: 1,
            tokens: [STORED_AT],
          },
        },
      })
    );

    expect(await readSessionTokenIdentities('session-1', CTX)).toEqual([STORED_AT]);
    expect(await readScopeTokenIdentitiesForAccount({ userId: 'user-1' })).toEqual([]);
  });
});
