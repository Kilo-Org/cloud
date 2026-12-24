import { beforeEach, expect, it, vi } from 'vitest';

import { setSignOutActive } from '@/lib/auth/sign-out-state';

import { type SshHost } from '../hosts';
import type * as Biometric from './biometric';
import { attempt } from './attempt';
import { createLiveSession } from './attempt.test-helpers';
import { live } from './live';
import { patchSession, sessionById, writeSession } from './session-store';

vi.mock('@/lib/analytics/posthog', () => ({ captureEvent: vi.fn() }));

const state = vi.hoisted(() => ({
  remove: vi.fn<() => void>(),
  app: {
    currentState: 'active',
    addEventListener:
      vi.fn<(event: string, listener: (value: string) => void) => { remove: () => void }>(),
  },
  disconnect: vi.fn(),
  closeShell: vi.fn(),
  connect: vi.fn(),
  connectVia: vi.fn(),
  getHost: vi.fn<(db: unknown, id: string) => SshHost | null>(),
  openShell: vi.fn(),
  access: vi.fn(),
  host: {
    id: 'host',
    hostname: 'host.test',
    port: 22,
    username: 'user',
    label: 'host',
    authMethod: 'key',
    keyId: 'key',
    jumpHostId: null,
    tmuxAttach: false,
    password: null,
    tmuxSessionName: null,
    sortOrder: 0,
    createdAt: 0,
    updatedAt: 0,
    lastConnectedAt: null,
  } satisfies SshHost,
}));

vi.mock('@/i18n', () => ({ i18n: { t: () => 'Unlock' } }));
vi.mock('./idle-notify', () => ({ forgetIdleNotify: vi.fn() }));
vi.mock('../known-hosts', () => ({ findKnownHosts: vi.fn(), trustHostKey: vi.fn() }));
vi.mock('../id', () => ({ newId: vi.fn(() => crypto.randomUUID()) }));
vi.mock('../store', () => ({
  sshDatabase: () => Promise.resolve({}),
  clearSshStore: () => Promise.resolve(),
}));
vi.mock('../hosts', () => ({ getHost: state.getHost, updateHost: vi.fn() }));
vi.mock('../keys', () => ({ getKey: () => ({ privateKeyOpenssh: 'key', passphrase: null }) }));
vi.mock('../forwards', () => ({ listForwardsForHost: () => [] }));
vi.mock('../forwards-runtime', () => ({
  autoStartForwards: vi.fn(),
  resetSessionForwards: vi.fn(),
}));
vi.mock('react-native', () => ({ AppState: state.app }));
vi.mock('./biometric', async importOriginal => {
  const original = await importOriginal<typeof Biometric>();
  return { ...original, requireKeyAccess: state.access };
});
vi.mock('../native', () => ({
  nativeErrorCode: () => 'ChannelClosed',
  sshPackage: () =>
    Promise.resolve({
      disconnect: state.disconnect,
      closeShell: state.closeShell,
      connect: state.connect,
      connectVia: state.connectVia,
      openShell: state.openShell,
      parsePrivateKey: vi.fn(),
    }),
}));

beforeEach(() => {
  vi.clearAllMocks();
  setSignOutActive(false);
  state.app.currentState = 'active';
  state.app.addEventListener.mockImplementation(() => ({ remove: state.remove }));
  live.clear();
  const entry = createLiveSession(state.host);
  entry.nativeSessionId = null;
  entry.jumpSessionIds = [];
  live.set(entry.id, entry);
  writeSession({
    id: 'app',
    hostId: 'host',
    label: 'host',
    target: 'user@host:22',
    startedAt: 0,
    nativeSessionId: null,
    shellId: null,
    pendingCommand: null,
    phase: { kind: 'connecting', attempt: 1 },
  });
  state.getHost.mockReturnValue(state.host);
  state.access.mockResolvedValue(true);
  state.disconnect.mockResolvedValue(undefined);
  state.connect.mockResolvedValue('new-target');
  state.openShell.mockResolvedValue('new-shell');
});

it('fails a session whose key unlock is interrupted even when sign-out clears before the next turn', async () => {
  const entry = live.get('app');
  if (entry === undefined) {
    throw new Error('live fixture missing');
  }
  const accessGate = Promise.withResolvers<boolean>();
  state.access.mockReturnValueOnce(accessGate.promise);
  const pending = attempt(entry);
  await vi.waitFor(() => {
    expect(state.access).toHaveBeenCalledTimes(1);
  });
  setSignOutActive(true);
  accessGate.resolve(true);
  queueMicrotask(() => {
    setSignOutActive(false);
  });
  await pending;
  expect(entry.connecting).toBe(false);
  expect(sessionById('app')?.phase).toEqual({
    kind: 'closed',
    reason: 'disconnected',
    retryable: true,
  });
});

it('transitions an in-flight connecting session to a retryable closed phase when sign-out interrupts it', async () => {
  const entry = live.get('app');
  if (entry === undefined) {
    throw new Error('live fixture missing');
  }
  patchSession('app', { phase: { kind: 'connecting', attempt: 1 } });
  const gate = Promise.withResolvers<string>();
  state.connect.mockReturnValueOnce(gate.promise);
  const pending = attempt(entry);
  await vi.waitFor(() => {
    expect(state.connect).toHaveBeenCalledTimes(1);
  });
  setSignOutActive(true);
  gate.resolve('late-target');
  await pending;
  expect(entry.nativeSessionId).toBeNull();
  expect(entry.jumpSessionIds).toEqual([]);
  expect(state.disconnect).toHaveBeenCalledWith('late-target');
  expect(sessionById('app')?.phase).toEqual({
    kind: 'closed',
    reason: 'disconnected',
    retryable: true,
  });
});
