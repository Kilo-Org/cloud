/* eslint-disable require-await, @typescript-eslint/require-await -- the in-memory KV fake settles without await */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const kvMock = vi.hoisted(() => {
  const scopes = new Map<string, Map<string, string>>();
  return {
    scopes,
    getItem: vi.fn<(scope: string, key: string) => Promise<string | null>>(
      async (scope, key) => scopes.get(scope)?.get(key) ?? null
    ),
    setItem: vi.fn(async (scope: string, key: string, value: string) => {
      let bucket = scopes.get(scope);
      if (!bucket) {
        bucket = new Map();
        scopes.set(scope, bucket);
      }
      bucket.set(key, value);
    }),
    removeItem: vi.fn(async (scope: string, key: string) => {
      scopes.get(scope)?.delete(key);
    }),
  };
});

vi.mock('@/lib/persist/encrypted-kv', () => ({
  getItem: kvMock.getItem,
  setItem: kvMock.setItem,
  removeItem: kvMock.removeItem,
}));

/* eslint-disable import/first */
import { bumpAuthEpoch, currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import { readCacheScope } from '@/lib/persist/cache-scope';
import {
  clearTerminalSessionPtyId,
  persistTerminalSessionPtyId,
  readTerminalSessionPtyId,
} from './terminal-session-store';
/* eslint-enable import/first */

const SESSION = 'workspace_00000000-0000-4000-8000-000000000001';
const ORG = '00000000-0000-4000-8000-000000000002';

function owner(userId = 'u1') {
  return { userId, authEpoch: currentAuthEpoch() };
}

beforeEach(() => {
  kvMock.scopes.clear();
  kvMock.getItem.mockClear();
  kvMock.setItem.mockClear();
  kvMock.removeItem.mockClear();
  setSignOutActive(false);
});

describe('terminal session store', () => {
  it('round-trips only the pty identity in the encrypted per-user cache', async () => {
    await persistTerminalSessionPtyId(owner(), { cloudAgentSessionId: SESSION }, 'pty_1');

    await expect(readTerminalSessionPtyId(owner(), { cloudAgentSessionId: SESSION })).resolves.toBe(
      'pty_1'
    );
    const [scope, key, value] = vi.mocked(kvMock.setItem).mock.calls[0] ?? [];
    expect(scope).toBe(readCacheScope('u1'));
    expect(key).toContain(SESSION);
    expect(JSON.parse(value ?? '')).toEqual({ ptyId: 'pty_1' });
  });

  it('isolates identities by account, organization and Cloud Agent session', async () => {
    const scope = { cloudAgentSessionId: SESSION };
    await persistTerminalSessionPtyId(owner('u1'), scope, 'pty_personal');
    await persistTerminalSessionPtyId(owner('u2'), scope, 'pty_other_user');
    await persistTerminalSessionPtyId(owner('u1'), { ...scope, organizationId: ORG }, 'pty_org');
    await persistTerminalSessionPtyId(
      owner('u1'),
      { cloudAgentSessionId: 'workspace_other' },
      'pty_other_session'
    );

    await expect(readTerminalSessionPtyId(owner('u1'), scope)).resolves.toBe('pty_personal');
    await expect(readTerminalSessionPtyId(owner('u2'), scope)).resolves.toBe('pty_other_user');
    await expect(
      readTerminalSessionPtyId(owner('u1'), { ...scope, organizationId: ORG })
    ).resolves.toBe('pty_org');
    await expect(
      readTerminalSessionPtyId(owner('u1'), { cloudAgentSessionId: 'workspace_other' })
    ).resolves.toBe('pty_other_session');
  });

  it('reads null for missing or malformed records without throwing', async () => {
    const scope = { cloudAgentSessionId: SESSION };
    await expect(readTerminalSessionPtyId(owner(), scope)).resolves.toBeNull();

    const bucket = new Map([
      [`terminal-pty:personal:${SESSION}`, 'not json'],
      [`terminal-pty:${ORG}:${SESSION}`, JSON.stringify({ ptyId: '' })],
    ]);
    kvMock.scopes.set(readCacheScope('u1'), bucket);

    await expect(readTerminalSessionPtyId(owner(), scope)).resolves.toBeNull();
    await expect(
      readTerminalSessionPtyId(owner(), { cloudAgentSessionId: SESSION, organizationId: ORG })
    ).resolves.toBeNull();
  });

  it('fences reads and writes after the auth epoch moves', async () => {
    const scope = { cloudAgentSessionId: SESSION };
    const stale = owner();
    bumpAuthEpoch();

    await persistTerminalSessionPtyId(stale, scope, 'pty_stale');
    expect(kvMock.setItem).not.toHaveBeenCalled();
    await expect(readTerminalSessionPtyId(stale, scope)).resolves.toBeNull();
  });

  it('refuses writes and clears while sign-out is active', async () => {
    const scope = { cloudAgentSessionId: SESSION };
    const current = owner();
    await persistTerminalSessionPtyId(current, scope, 'pty_1');
    kvMock.setItem.mockClear();

    setSignOutActive(true);
    await persistTerminalSessionPtyId(current, scope, 'pty_2');
    await clearTerminalSessionPtyId(current, scope, 'pty_1');
    await expect(readTerminalSessionPtyId(current, scope)).resolves.toBeNull();
    expect(kvMock.setItem).not.toHaveBeenCalled();
    expect(kvMock.removeItem).not.toHaveBeenCalled();

    setSignOutActive(false);
    await expect(readTerminalSessionPtyId(current, scope)).resolves.toBe('pty_1');
  });

  it('clears an identity only while it still matches the expected pty', async () => {
    const scope = { cloudAgentSessionId: SESSION };
    const current = owner();
    await persistTerminalSessionPtyId(current, scope, 'pty_old');
    await persistTerminalSessionPtyId(current, scope, 'pty_new');

    await clearTerminalSessionPtyId(current, scope, 'pty_old');
    await expect(readTerminalSessionPtyId(current, scope)).resolves.toBe('pty_new');

    await clearTerminalSessionPtyId(current, scope, 'pty_new');
    await expect(readTerminalSessionPtyId(current, scope)).resolves.toBeNull();
  });

  it('serializes competing updates so a late clear cannot erase a replacement', async () => {
    const scope = { cloudAgentSessionId: SESSION };
    const current = owner();
    await persistTerminalSessionPtyId(current, scope, 'pty_old');

    const replacement = persistTerminalSessionPtyId(current, scope, 'pty_new');
    const lateClear = clearTerminalSessionPtyId(current, scope, 'pty_old');
    await Promise.all([replacement, lateClear]);

    await expect(readTerminalSessionPtyId(current, scope)).resolves.toBe('pty_new');
  });

  it('waits for a pending write before reading the identity', async () => {
    const scope = { cloudAgentSessionId: SESSION };
    const current = owner();
    const pending = persistTerminalSessionPtyId(current, scope, 'pty_1');

    await expect(readTerminalSessionPtyId(current, scope)).resolves.toBe('pty_1');
    await pending;
  });
});
