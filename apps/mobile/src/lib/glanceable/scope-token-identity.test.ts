import { beforeEach, describe, expect, it } from 'vitest';

import { WIDGET_STORE_CLASS_MARKER } from '@/lib/auth/secure-store-gated';

import {
  _resetScopeTokenIdentityForTests,
  _setScopeTokenIdentityStoreForTests,
  readScopeTokenIdentitiesForScope,
  rememberScopeTokenIdentity,
  retireScopeTokenIdentities,
} from './scope-token-identity';
import { SCOPE_TOKEN_IDENTITY_KEY } from './widget-store';

/**
 * The scope activity tokens (`ios_push_to_start` and `android_ongoing`) each
 * account's row was written with. The record has to outlive the process so a
 * teardown after a restart can still name the rows it must delete.
 */

const ACCOUNT = { userId: 'user-1' };
const TOKEN = 'ExponentPushToken[scope]';

const stored = new Map<string, string>();
let readsFail = false;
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
    stored.set(key, value);
  },
};

/** A fresh process: the module's memory is gone, the store is not. */
function restart() {
  _resetScopeTokenIdentityForTests();
  _setScopeTokenIdentityStoreForTests(store);
}

beforeEach(() => {
  stored.clear();
  stored.set(WIDGET_STORE_CLASS_MARKER.key, WIDGET_STORE_CLASS_MARKER.value);
  readsFail = false;
  _resetScopeTokenIdentityForTests();
  _setScopeTokenIdentityStoreForTests(store);
});

describe('scope token identities', () => {
  it('answers the scope tokens a row was written with after a restart', async () => {
    await rememberScopeTokenIdentity(ACCOUNT, TOKEN);

    restart();

    expect(await readScopeTokenIdentitiesForScope(ACCOUNT)).toEqual([TOKEN]);
  });

  it('persists the token before remembering it resolves', async () => {
    await rememberScopeTokenIdentity(ACCOUNT, TOKEN);

    expect(stored.get(SCOPE_TOKEN_IDENTITY_KEY) ?? '').toContain(TOKEN);
  });

  it('keeps every token of a rotation, newest last, bounded', async () => {
    for (const token of ['one', 'two', 'three', 'four']) {
      // eslint-disable-next-line no-await-in-loop -- one write per rotation
      await rememberScopeTokenIdentity(ACCOUNT, token);
    }

    expect(await readScopeTokenIdentitiesForScope(ACCOUNT)).toEqual(['two', 'three', 'four']);
    restart();
    expect(await readScopeTokenIdentitiesForScope(ACCOUNT)).toEqual(['two', 'three', 'four']);
  });

  it('answers nothing for another account', async () => {
    await rememberScopeTokenIdentity(ACCOUNT, TOKEN);

    expect(await readScopeTokenIdentitiesForScope({ userId: 'user-2' })).toEqual([]);
  });

  it('merges a persisted token with one remembered after a restart', async () => {
    await rememberScopeTokenIdentity(ACCOUNT, 'ExponentPushToken[persisted]');

    restart();
    await rememberScopeTokenIdentity(ACCOUNT, 'ExponentPushToken[rotated]');

    expect(await readScopeTokenIdentitiesForScope(ACCOUNT)).toEqual([
      'ExponentPushToken[persisted]',
      'ExponentPushToken[rotated]',
    ]);
    restart();
    expect(await readScopeTokenIdentitiesForScope(ACCOUNT)).toEqual([
      'ExponentPushToken[persisted]',
      'ExponentPushToken[rotated]',
    ]);
  });

  it('never overwrites an unreadable store', async () => {
    await rememberScopeTokenIdentity(ACCOUNT, 'ExponentPushToken[persisted]');
    const before = stored.get(SCOPE_TOKEN_IDENTITY_KEY);

    restart();
    readsFail = true;
    await rememberScopeTokenIdentity(ACCOUNT, 'ExponentPushToken[new]');
    expect(await readScopeTokenIdentitiesForScope(ACCOUNT)).toEqual(['ExponentPushToken[new]']);
    expect(stored.get(SCOPE_TOKEN_IDENTITY_KEY)).toBe(before);

    readsFail = false;
    expect(await readScopeTokenIdentitiesForScope(ACCOUNT)).toEqual([
      'ExponentPushToken[persisted]',
      'ExponentPushToken[new]',
    ]);
  });

  it('answers an empty list for an unparseable record', async () => {
    stored.set(SCOPE_TOKEN_IDENTITY_KEY, 'not json');

    expect(await readScopeTokenIdentitiesForScope(ACCOUNT)).toEqual([]);
  });

  it('retires only the exact tokens that were deleted, keeping failed tokens and other accounts', async () => {
    await rememberScopeTokenIdentity(ACCOUNT, 'ExponentPushToken[deleted]');
    await rememberScopeTokenIdentity(ACCOUNT, 'ExponentPushToken[failed]');
    await rememberScopeTokenIdentity({ userId: 'user-2' }, 'ExponentPushToken[other]');

    await retireScopeTokenIdentities(ACCOUNT, new Set(['ExponentPushToken[deleted]']));

    expect(await readScopeTokenIdentitiesForScope(ACCOUNT)).toEqual(['ExponentPushToken[failed]']);
    expect(await readScopeTokenIdentitiesForScope({ userId: 'user-2' })).toEqual([
      'ExponentPushToken[other]',
    ]);
    restart();
    expect(await readScopeTokenIdentitiesForScope(ACCOUNT)).toEqual(['ExponentPushToken[failed]']);
  });

  it('keeps the newest accounts only', async () => {
    for (let index = 0; index < 34; index += 1) {
      // eslint-disable-next-line no-await-in-loop -- one write per account
      await rememberScopeTokenIdentity(
        { userId: `user-${String(index)}` },
        `ExponentPushToken[${String(index)}]`
      );
    }

    restart();

    expect(await readScopeTokenIdentitiesForScope({ userId: 'user-0' })).toEqual([]);
    expect(await readScopeTokenIdentitiesForScope({ userId: 'user-1' })).toEqual([]);
    expect(await readScopeTokenIdentitiesForScope({ userId: 'user-33' })).toEqual([
      'ExponentPushToken[33]',
    ]);
  });

  it('keeps the account bound when a remember loads a full store', async () => {
    const accounts: Record<string, { version: number; tokens: string[] }> = {};
    for (let index = 0; index < 32; index += 1) {
      accounts[`user-${String(index)}`] = {
        version: index + 1,
        tokens: [`ExponentPushToken[stored-${String(index)}]`],
      };
    }
    stored.set(SCOPE_TOKEN_IDENTITY_KEY, JSON.stringify({ version: 1, accounts }));
    restart();

    await rememberScopeTokenIdentity({ userId: 'user-new' }, TOKEN);

    expect(await readScopeTokenIdentitiesForScope({ userId: 'user-0' })).toEqual([]);
    expect(await readScopeTokenIdentitiesForScope({ userId: 'user-new' })).toEqual([TOKEN]);
  });
});
