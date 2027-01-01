/* eslint-disable max-lines, require-await -- fakes settle without await */
// eslint-disable-next-line import/no-nodejs-modules -- test-only SHA-256 reference for the native digest
import { createHash } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type WaitingAsk } from './waiting-ask';

/**
 * The record's request binding: one control-plane read per ask identity, kept
 * while the ask is still the one the surface names.
 *
 * The two native modules the default read goes through are replaced here; the
 * store under test is the real one, with an in-memory SecureStore, because the
 * binding lives on the record the answer path reads.
 */
vi.mock('./cloud-agent-session', () => ({
  NotApprovableError: class NotApprovableError extends Error {},
  resolveCloudAgentSessionId: vi.fn(),
}));
vi.mock('./pending-permission', () => ({ resolveLeadingPendingPermissionId: vi.fn() }));

const {
  ASK_BIND_RETRY_MS,
  _resetAskBindingForTests,
  _setAskBindingForTests,
  _whenAskBindsSettledForTests,
  recordSelectedAsk,
  subscribeAskBound,
  whenAskBindingSettled,
} = await import('./ask-binding');
const {
  _flushWaitingAskMirrorForTests,
  _resetWaitingAskForTests,
  _setSecureStoreForTests,
  getWaitingAsk,
  recordWaitingAsk,
} = await import('./waiting-ask');
const keyFor = (kiloSessionId: string, permissionId: string): string =>
  createHash('sha256')
    .update(JSON.stringify([kiloSessionId, permissionId]))
    .digest('hex');
const { resolveCloudAgentSessionId } = await import('./cloud-agent-session');
const { resolveLeadingPendingPermissionId } = await import('./pending-permission');

const NOW = 1_750_000_000_000;
const STORED_AT = '2026-01-01T00:00:00.000Z';

const store = new Map<string, string>();
const secureStoreMock = {
  setItemAsync: vi.fn(async (key: string, value: string) => {
    store.set(key, value);
  }),
  getItemAsync: vi.fn(async (key: string) => store.get(key) ?? null),
  deleteItemAsync: vi.fn(async (key: string) => {
    store.delete(key);
  }),
};

function askFor(overrides: Partial<WaitingAsk> = {}): WaitingAsk {
  return {
    kiloSessionId: 'ses_1',
    status: 'permission',
    isCloudAgent: true,
    scopeKey: 'scope',
    organizationId: null,
    userId: 'u1',
    recordedAt: NOW,
    statusUpdatedAt: STORED_AT,
    boundPermissionId: null,
    ...overrides,
  };
}

function binding(permissionId: string, cloudAgentSessionId = 'agent_1') {
  return { permissionId, cloudAgentSessionId };
}

/** A read the case settles by hand, so a select can be held mid-flight. */
function deferredRead(): {
  read: () => Promise<{ permissionId: string; cloudAgentSessionId: string } | null>;
  resolve: (permissionId: string | null) => void;
} {
  const { promise, resolve } = Promise.withResolvers<{
    permissionId: string;
    cloudAgentSessionId: string;
  } | null>();
  return {
    read: async () => promise,
    resolve: permissionId => {
      resolve(permissionId === null ? null : binding(permissionId));
    },
  };
}

let clock = NOW;

beforeEach(() => {
  _resetWaitingAskForTests();
  _resetAskBindingForTests();
  _setSecureStoreForTests(secureStoreMock);
  store.clear();
  vi.clearAllMocks();
  clock = NOW;
  _setAskBindingForTests({ now: () => clock });
});

afterEach(() => {
  _resetWaitingAskForTests();
  _resetAskBindingForTests();
  store.clear();
});

describe('recordSelectedAsk', () => {
  it('uses the tray cloudAgentSessionId directly without resolving it', async () => {
    vi.mocked(resolveLeadingPendingPermissionId).mockResolvedValue('perm_1');
    _setAskBindingForTests({
      now: () => clock,
      session: { resolveCloudAgentSessionId },
      pending: { resolveLeadingPendingPermissionId },
    });

    recordSelectedAsk(askFor({ cloudAgentSessionId: 'agent_known' }));
    await whenAskBindingSettled();

    expect(resolveCloudAgentSessionId).not.toHaveBeenCalled();
    expect(resolveLeadingPendingPermissionId).toHaveBeenCalledWith({
      cloudAgentSessionId: 'agent_known',
      organizationId: null,
    });
    expect(getWaitingAsk()).toMatchObject({
      boundPermissionId: 'perm_1',
      boundApprovalKey: keyFor('ses_1', 'perm_1'),
      boundCloudAgentSessionId: 'agent_known',
    });
  });

  it('re-binds an approvable ask that carries a request id but no approval key', async () => {
    const read = vi.fn(async () => binding('perm_1'));
    _setAskBindingForTests({ read, now: () => clock });
    recordSelectedAsk(askFor());
    await whenAskBindingSettled();
    const bound = getWaitingAsk();
    expect(bound?.boundApprovalKey).toBe(keyFor('ses_1', 'perm_1'));

    // A legacy mirror can carry the permission id without the derived key.
    if (bound === null) {
      throw new Error('expected a bound ask');
    }
    recordWaitingAsk({ ...bound, boundApprovalKey: undefined });
    recordSelectedAsk(askFor());
    await whenAskBindingSettled();

    expect(read).toHaveBeenCalledTimes(2);
    expect(getWaitingAsk()).toMatchObject({
      boundPermissionId: 'perm_1',
      boundApprovalKey: keyFor('ses_1', 'perm_1'),
    });
  });

  it.each([undefined, null, '', '   '])(
    'falls back to resolving the cloudAgentSessionId when the ask carries %j',
    async cloudAgentSessionId => {
      vi.mocked(resolveCloudAgentSessionId).mockResolvedValue('agent_resolved');
      vi.mocked(resolveLeadingPendingPermissionId).mockResolvedValue('perm_1');
      _setAskBindingForTests({
        now: () => clock,
        session: { resolveCloudAgentSessionId },
        pending: { resolveLeadingPendingPermissionId },
      });

      recordSelectedAsk(askFor({ cloudAgentSessionId }));
      await whenAskBindingSettled();

      expect(resolveCloudAgentSessionId).toHaveBeenCalledWith('ses_1');
      expect(resolveLeadingPendingPermissionId).toHaveBeenCalledWith({
        cloudAgentSessionId: 'agent_resolved',
        organizationId: null,
      });
      expect(getWaitingAsk()).toMatchObject({
        boundPermissionId: 'perm_1',
        boundCloudAgentSessionId: 'agent_resolved',
      });
    }
  );

  it('records a new ask unbound, then binds it once the read lands', async () => {
    const read = deferredRead();
    _setAskBindingForTests({ read: read.read, now: () => clock });
    const bound = vi.fn<() => void>();
    subscribeAskBound(bound);

    recordSelectedAsk(askFor());
    expect(getWaitingAsk()).toMatchObject({ boundPermissionId: null });

    read.resolve('perm_1');
    await whenAskBindingSettled();

    expect(getWaitingAsk()).toMatchObject({
      kiloSessionId: 'ses_1',
      boundPermissionId: 'perm_1',
      boundCloudAgentSessionId: 'agent_1',
    });
    // The surfaces read the ask at draw time, so the bind asks for one redraw.
    expect(bound).toHaveBeenCalledTimes(1);
  });

  it('writes once for a heartbeat that reselects the same bound ask', async () => {
    const read = vi.fn(async () => binding('perm_1'));
    _setAskBindingForTests({ read, now: () => clock });
    recordSelectedAsk(askFor());
    await whenAskBindingSettled();
    await _flushWaitingAskMirrorForTests();
    const writes = secureStoreMock.setItemAsync.mock.calls.length;

    recordSelectedAsk(askFor({ recordedAt: NOW + 5000 }));
    recordSelectedAsk(askFor({ recordedAt: NOW + 10_000 }));
    await whenAskBindingSettled();
    await _flushWaitingAskMirrorForTests();

    expect(secureStoreMock.setItemAsync).toHaveBeenCalledTimes(writes);
    expect(getWaitingAsk()).toMatchObject({ boundPermissionId: 'perm_1' });
  });

  it('retries mirroring an unchanged ask after a failed SecureStore write', async () => {
    const read = deferredRead();
    _setAskBindingForTests({ read: read.read, now: () => clock });
    recordSelectedAsk(askFor());
    await _flushWaitingAskMirrorForTests();

    secureStoreMock.setItemAsync.mockRejectedValueOnce(new Error('SecureStore unavailable'));
    read.resolve('perm_1');
    await whenAskBindingSettled();
    await _flushWaitingAskMirrorForTests();
    expect(secureStoreMock.setItemAsync).toHaveBeenCalledTimes(2);
    expect(getWaitingAsk()).toMatchObject({ boundPermissionId: 'perm_1' });

    // A heartbeat re-selects the same bound ask with only `recordedAt` moved.
    // The failed write left the mirror unknown, so this record must retry it.
    clock += 1000;
    recordSelectedAsk(askFor({ recordedAt: clock }));
    await whenAskBindingSettled();
    await _flushWaitingAskMirrorForTests();

    expect(secureStoreMock.setItemAsync).toHaveBeenCalledTimes(3);
    expect(JSON.parse(store.get('glanceable-waiting-ask') ?? 'null')).toMatchObject({
      kiloSessionId: 'ses_1',
      boundPermissionId: 'perm_1',
      boundCloudAgentSessionId: 'agent_1',
    });
  });

  it('clears a stale mirror once when heartbeats keep selecting no ask', async () => {
    store.set('glanceable-waiting-ask', 'stale');

    recordSelectedAsk(null);
    await _flushWaitingAskMirrorForTests();
    expect(secureStoreMock.deleteItemAsync).toHaveBeenCalledTimes(1);
    expect(store.size).toBe(0);

    recordSelectedAsk(null);
    await _flushWaitingAskMirrorForTests();

    expect(secureStoreMock.deleteItemAsync).toHaveBeenCalledTimes(1);
  });

  it('carries the binding across a select of the same ask, with no second read', async () => {
    const read = vi.fn(async () => binding('perm_1'));
    _setAskBindingForTests({ read, now: () => clock });
    recordSelectedAsk(askFor());
    await whenAskBindingSettled();

    // The publisher re-selects on every tray heartbeat; only `recordedAt` moves.
    recordSelectedAsk(askFor({ recordedAt: NOW + 5000 }));
    await whenAskBindingSettled();

    expect(read).toHaveBeenCalledTimes(1);
    expect(getWaitingAsk()).toMatchObject({
      boundPermissionId: 'perm_1',
      boundCloudAgentSessionId: 'agent_1',
    });
  });

  it('clears both binding ids when the ask identity changes before the next read lands', async () => {
    // A different ask identity cannot inherit the previous binding's ids.
    const next = deferredRead();
    let calls = 0;
    const read = vi.fn(async () => {
      calls += 1;
      return calls === 1 ? binding('perm_1') : next.read();
    });
    _setAskBindingForTests({ read, now: () => clock });
    recordSelectedAsk(askFor({ cloudAgentSessionId: 'agent_previous' }));
    await whenAskBindingSettled();
    expect(getWaitingAsk()).toMatchObject({
      boundPermissionId: 'perm_1',
      boundCloudAgentSessionId: 'agent_1',
      cloudAgentSessionId: 'agent_previous',
    });

    recordSelectedAsk(
      askFor({
        statusUpdatedAt: '2026-01-01T00:01:00.000Z',
        boundPermissionId: 'perm_old',
        boundCloudAgentSessionId: 'agent_old',
      })
    );
    expect(getWaitingAsk()).toMatchObject({
      boundPermissionId: null,
      boundApprovalKey: null,
      boundCloudAgentSessionId: null,
    });
    expect(getWaitingAsk()).not.toHaveProperty('cloudAgentSessionId');

    next.resolve('perm_2');
    await whenAskBindingSettled();
    expect(getWaitingAsk()).toMatchObject({
      boundPermissionId: 'perm_2',
      boundCloudAgentSessionId: 'agent_1',
    });
  });

  it('reads a new binding when the session asks again', async () => {
    const read = vi.fn(async () => binding('perm_1'));
    _setAskBindingForTests({ read, now: () => clock });
    recordSelectedAsk(askFor());
    await whenAskBindingSettled();

    // A replacement request on the same session has a new status time: the
    // previous binding names a request the surface no longer shows.
    read.mockResolvedValue(binding('perm_2'));
    recordSelectedAsk(askFor({ statusUpdatedAt: '2026-01-01T00:01:00.000Z' }));
    await whenAskBindingSettled();

    expect(read).toHaveBeenCalledTimes(2);
    expect(getWaitingAsk()).toMatchObject({ boundPermissionId: 'perm_2' });
  });

  it('stays unbound after a failed read and retries only after the cooldown', async () => {
    const read = vi.fn(
      async (): Promise<{ permissionId: string; cloudAgentSessionId: string } | null> => {
        throw new Error('control plane unavailable');
      }
    );
    _setAskBindingForTests({ read, now: () => clock });
    recordSelectedAsk(askFor());
    await whenAskBindingSettled();
    expect(getWaitingAsk()).toMatchObject({ boundPermissionId: null });

    clock += ASK_BIND_RETRY_MS - 1;
    recordSelectedAsk(askFor({ recordedAt: clock }));
    await whenAskBindingSettled();
    expect(read).toHaveBeenCalledTimes(1);

    clock += 1;
    read.mockResolvedValue(binding('perm_1'));
    recordSelectedAsk(askFor({ recordedAt: clock }));
    await whenAskBindingSettled();
    expect(read).toHaveBeenCalledTimes(2);
    expect(getWaitingAsk()).toMatchObject({ boundPermissionId: 'perm_1' });
  });

  it('keeps a per-ask window when two failing asks alternate', async () => {
    const read = vi.fn(
      async (): Promise<{ permissionId: string; cloudAgentSessionId: string } | null> => {
        throw new Error('control plane unavailable');
      }
    );
    _setAskBindingForTests({ read, now: () => clock });

    recordSelectedAsk(askFor());
    await whenAskBindingSettled();
    // The refresh publisher can select a second ask between the mounted
    // publisher's heartbeats; its failure must not restart the first window.
    recordSelectedAsk(
      askFor({ kiloSessionId: 'ses_2', statusUpdatedAt: '2026-01-01T00:02:00.000Z' })
    );
    await whenAskBindingSettled();
    expect(read).toHaveBeenCalledTimes(2);

    clock += ASK_BIND_RETRY_MS - 1;
    recordSelectedAsk(askFor({ recordedAt: clock }));
    await whenAskBindingSettled();
    expect(read).toHaveBeenCalledTimes(2);
    expect(getWaitingAsk()).toMatchObject({ kiloSessionId: 'ses_1', boundPermissionId: null });

    clock += 1;
    recordSelectedAsk(askFor({ recordedAt: clock }));
    await whenAskBindingSettled();
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("does not clear another ask's window when a different bind lands", async () => {
    const read = vi.fn(
      async (): Promise<{ permissionId: string; cloudAgentSessionId: string } | null> => {
        throw new Error('control plane unavailable');
      }
    );
    _setAskBindingForTests({ read, now: () => clock });
    recordSelectedAsk(askFor());
    await whenAskBindingSettled();

    read.mockResolvedValue(binding('perm_2'));
    recordSelectedAsk(
      askFor({ kiloSessionId: 'ses_2', statusUpdatedAt: '2026-01-01T00:02:00.000Z' })
    );
    await whenAskBindingSettled();
    expect(getWaitingAsk()).toMatchObject({
      kiloSessionId: 'ses_2',
      boundPermissionId: 'perm_2',
    });

    clock += ASK_BIND_RETRY_MS - 1;
    recordSelectedAsk(askFor({ recordedAt: clock }));
    await whenAskBindingSettled();

    expect(read).toHaveBeenCalledTimes(2);
    expect(getWaitingAsk()).toMatchObject({ kiloSessionId: 'ses_1', boundPermissionId: null });
  });

  it('bounds the failed-bind windows it keeps', async () => {
    const read = vi.fn(
      async (): Promise<{ permissionId: string; cloudAgentSessionId: string } | null> => {
        throw new Error('control plane unavailable');
      }
    );
    _setAskBindingForTests({ read, now: () => clock });

    for (let i = 1; i <= 16; i += 1) {
      recordSelectedAsk(
        askFor({
          kiloSessionId: `ses_${i}`,
          statusUpdatedAt: `2026-01-01T00:${String(i).padStart(2, '0')}:00.000Z`,
        })
      );
      // eslint-disable-next-line no-await-in-loop -- each select settles its own bind
      await whenAskBindingSettled();
    }
    expect(read).toHaveBeenCalledTimes(16);

    recordSelectedAsk(
      askFor({ kiloSessionId: 'ses_17', statusUpdatedAt: '2026-01-01T00:17:00.000Z' })
    );
    await whenAskBindingSettled();
    expect(read).toHaveBeenCalledTimes(17);

    // The cap keeps a stream of distinct asks from holding windows forever, so
    // the entry a new failure evicts is the oldest window.
    recordSelectedAsk(
      askFor({ kiloSessionId: 'ses_16', statusUpdatedAt: '2026-01-01T00:16:00.000Z' })
    );
    await whenAskBindingSettled();
    expect(read).toHaveBeenCalledTimes(17);

    recordSelectedAsk(
      askFor({ kiloSessionId: 'ses_1', statusUpdatedAt: '2026-01-01T00:01:00.000Z' })
    );
    await whenAskBindingSettled();
    expect(read).toHaveBeenCalledTimes(18);
  });

  it('treats an empty projection as unbound, like a failed read', async () => {
    const read = vi.fn(async () => null);
    _setAskBindingForTests({ read, now: () => clock });
    recordSelectedAsk(askFor());
    await whenAskBindingSettled();

    expect(getWaitingAsk()).toMatchObject({ boundPermissionId: null });
  });

  it('drops a read that lands after the ask moved on', async () => {
    const first = deferredRead();
    let reads = 0;
    _setAskBindingForTests({
      read: async () => {
        reads += 1;
        const permissionBinding = reads === 1 ? await first.read() : binding('perm_next');
        return permissionBinding;
      },
      now: () => clock,
    });

    recordSelectedAsk(askFor());
    recordSelectedAsk(askFor({ kiloSessionId: 'ses_2', statusUpdatedAt: null }));
    await whenAskBindingSettled();
    expect(getWaitingAsk()).toMatchObject({
      kiloSessionId: 'ses_2',
      boundPermissionId: 'perm_next',
    });

    first.resolve('perm_stale');
    await _whenAskBindsSettledForTests();

    expect(getWaitingAsk()).toMatchObject({
      kiloSessionId: 'ses_2',
      boundPermissionId: 'perm_next',
    });
  });

  it('never resurrects a cleared ask when its read lands', async () => {
    const read = deferredRead();
    _setAskBindingForTests({ read: read.read, now: () => clock });
    recordSelectedAsk(askFor());
    recordSelectedAsk(null);

    read.resolve('perm_1');
    await whenAskBindingSettled();

    expect(getWaitingAsk()).toBeNull();
  });

  it('does not read the control plane for a question ask', async () => {
    const read = vi.fn(async () => binding('perm_1'));
    _setAskBindingForTests({ read, now: () => clock });
    recordSelectedAsk(askFor({ status: 'question', isCloudAgent: false }));
    await whenAskBindingSettled();

    expect(read).not.toHaveBeenCalled();
    expect(getWaitingAsk()).toMatchObject({ status: 'question', boundPermissionId: null });
  });
});

describe('whenAskBindingSettled', () => {
  it('resolves immediately when nothing is being read', async () => {
    await expect(whenAskBindingSettled()).resolves.toBeUndefined();
  });

  it('resolves once the read in flight landed', async () => {
    const read = deferredRead();
    _setAskBindingForTests({ read: read.read, now: () => clock });
    recordSelectedAsk(askFor());

    let settled = false;
    const waiting = (async () => {
      await whenAskBindingSettled();
      settled = true;
    })();
    await Promise.resolve();
    expect(settled).toBe(false);

    read.resolve('perm_1');
    await waiting;
    expect(getWaitingAsk()).toMatchObject({ boundPermissionId: 'perm_1' });
  });
});
