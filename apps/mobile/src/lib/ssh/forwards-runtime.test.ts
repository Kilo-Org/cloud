import { beforeEach, expect, it, vi } from 'vitest';

import { captureEvent } from '@/lib/analytics/posthog';

import { type SshForward } from './forwards';
import {
  adoptForwards,
  autoStartForwards,
  clearAllSessionForwards,
  forwardsSnapshot,
  resetSessionForwards,
  startForward,
  stopForwardEverywhere,
} from './forwards-runtime';

vi.mock('@/lib/analytics/posthog', () => ({ captureEvent: vi.fn() }));

const native = vi.hoisted(() => ({
  stopForwardById: vi.fn(),
  startLocalForward: vi.fn(),
  startRemoteForward: vi.fn(),
}));
vi.mock('./native', () => ({
  sshPackage: () => Promise.resolve(native),
  nativeErrorCode: () => null,
}));

type NativeHandle = { port: number; stop: () => Promise<void> };

function makeForward(overrides: Partial<SshForward> = {}): SshForward {
  return {
    id: 'row',
    hostId: 'host',
    direction: 'local',
    bindHost: '127.0.0.1',
    bindPort: 8080,
    destinationHost: 'localhost',
    destinationPort: 80,
    autoStart: false,
    label: null,
    ...overrides,
  };
}

beforeEach(async () => {
  await Promise.all([...forwardsSnapshot().keys()].map(id => resetSessionForwards(id)));
  vi.clearAllMocks();
});

it('stops a deleted forward on every live session for its host', async () => {
  adoptForwards('a', 'native-a', [{ forwardId: 'row', nativeForwardId: 'listener-a', port: 8080 }]);
  adoptForwards('b', 'native-b', [{ forwardId: 'row', nativeForwardId: 'listener-b', port: 8081 }]);
  await stopForwardEverywhere('row');
  expect(native.stopForwardById.mock.calls).toEqual([['listener-a'], ['listener-b']]);
  expect(forwardsSnapshot().get('a')?.get('row')?.kind).toBe('stopped');
  expect(forwardsSnapshot().get('b')?.get('row')?.kind).toBe('stopped');
});

it('stops a listener that finishes starting after its row was deleted', async () => {
  const opening = Promise.withResolvers<{ port: number; stop: () => Promise<void> }>();
  native.startLocalForward.mockReturnValueOnce(opening.promise);
  const forward: SshForward = {
    id: 'row',
    hostId: 'host',
    direction: 'local',
    bindHost: '127.0.0.1',
    bindPort: 8080,
    destinationHost: 'localhost',
    destinationPort: 80,
    autoStart: false,
    label: null,
  };
  const started = startForward('a', 'native-a', forward);
  await vi.waitFor(() => {
    expect(native.startLocalForward).toHaveBeenCalled();
  });
  await stopForwardEverywhere('row');
  const stop = vi.fn().mockResolvedValue(undefined);
  opening.resolve({ port: 8080, stop });
  await started;
  expect(stop).toHaveBeenCalledOnce();
  expect(forwardsSnapshot().get('a')?.get('row')?.kind).toBe('stopped');
});

it('stops a late forward handle when a full clear lands during start', async () => {
  const opening = Promise.withResolvers<NativeHandle>();
  native.startLocalForward.mockReturnValueOnce(opening.promise);
  const started = startForward('a', 'native-a', makeForward());
  await vi.waitFor(() => {
    expect(native.startLocalForward).toHaveBeenCalledOnce();
  });
  await clearAllSessionForwards();
  const stop = vi.fn().mockResolvedValue(undefined);
  opening.resolve({ port: 8080, stop });
  await started;
  expect(stop).toHaveBeenCalledOnce();
  expect(forwardsSnapshot().size).toBe(0);
  expect(captureEvent).not.toHaveBeenCalled();
});

it('ignores a late forward start failure after a full clear', async () => {
  const opening = Promise.withResolvers<NativeHandle>();
  native.startLocalForward.mockReturnValueOnce(opening.promise);
  const started = startForward('a', 'native-a', makeForward());
  await vi.waitFor(() => {
    expect(native.startLocalForward).toHaveBeenCalledOnce();
  });
  await clearAllSessionForwards();
  opening.reject(new Error('start failed'));
  await started;
  expect(forwardsSnapshot().size).toBe(0);
  expect(captureEvent).not.toHaveBeenCalled();
});

it('does not auto-start forwards cleared while reset has no listeners to stop', async () => {
  const starting = autoStartForwards('a', 'native-a', [
    makeForward({ id: 'auto-local', autoStart: true }),
    makeForward({ id: 'auto-remote', direction: 'remote', autoStart: true }),
  ]);
  await clearAllSessionForwards();
  await starting;
  expect(native.startLocalForward).not.toHaveBeenCalled();
  expect(native.startRemoteForward).not.toHaveBeenCalled();
  expect(forwardsSnapshot().size).toBe(0);
  expect(captureEvent).not.toHaveBeenCalled();
});

it('does not auto-start forwards cleared while an adopted listener is still stopping', async () => {
  const stopPending = Promise.withResolvers<undefined>();
  native.stopForwardById.mockReturnValueOnce(stopPending.promise);
  adoptForwards('a', 'native-old', [
    { forwardId: 'row', nativeForwardId: 'listener-a', port: 8080 },
  ]);
  const starting = autoStartForwards('a', 'native-new', [
    makeForward({ id: 'auto', autoStart: true }),
  ]);
  await vi.waitFor(() => {
    expect(native.stopForwardById).toHaveBeenCalledWith('listener-a');
  });
  await clearAllSessionForwards();
  stopPending.resolve(undefined);
  await starting;
  expect(native.startLocalForward).not.toHaveBeenCalled();
  expect(native.startRemoteForward).not.toHaveBeenCalled();
  expect(forwardsSnapshot().size).toBe(0);
  expect(captureEvent).not.toHaveBeenCalled();
});

it('stops every late auto-start handle when a full clear lands during startup', async () => {
  const localOpening = Promise.withResolvers<NativeHandle>();
  const remoteOpening = Promise.withResolvers<NativeHandle>();
  native.startLocalForward.mockReturnValueOnce(localOpening.promise);
  native.startRemoteForward.mockReturnValueOnce(remoteOpening.promise);
  const starting = autoStartForwards('a', 'native-a', [
    makeForward({ id: 'auto-local', autoStart: true }),
    makeForward({ id: 'auto-remote', direction: 'remote', autoStart: true }),
  ]);
  await vi.waitFor(() => {
    expect(native.startLocalForward).toHaveBeenCalledOnce();
    expect(native.startRemoteForward).toHaveBeenCalledOnce();
  });
  await clearAllSessionForwards();
  const localStop = vi.fn().mockResolvedValue(undefined);
  const remoteStop = vi.fn().mockResolvedValue(undefined);
  localOpening.resolve({ port: 8080, stop: localStop });
  remoteOpening.resolve({ port: 8081, stop: remoteStop });
  await starting;
  expect(localStop).toHaveBeenCalledOnce();
  expect(remoteStop).toHaveBeenCalledOnce();
  expect(forwardsSnapshot().size).toBe(0);
  expect(captureEvent).not.toHaveBeenCalled();
});

it('stops a pre-clear forward that resolves after the same session restarted', async () => {
  const oldOpening = Promise.withResolvers<NativeHandle>();
  const newOpening = Promise.withResolvers<NativeHandle>();
  native.startLocalForward
    .mockReturnValueOnce(oldOpening.promise)
    .mockReturnValueOnce(newOpening.promise);
  const oldStart = startForward('a', 'native-old', makeForward());
  await vi.waitFor(() => {
    expect(native.startLocalForward).toHaveBeenCalledOnce();
  });
  await clearAllSessionForwards();
  const newStart = startForward('a', 'native-new', makeForward());
  await vi.waitFor(() => {
    expect(native.startLocalForward).toHaveBeenCalledTimes(2);
  });
  newOpening.resolve({ port: 9090, stop: vi.fn().mockResolvedValue(undefined) });
  await newStart;
  expect(forwardsSnapshot().get('a')?.get('row')).toEqual({ kind: 'listening', port: 9090 });
  expect(captureEvent).toHaveBeenCalledOnce();

  const oldStop = vi.fn().mockResolvedValue(undefined);
  oldOpening.resolve({ port: 8080, stop: oldStop });
  await oldStart;
  expect(oldStop).toHaveBeenCalledOnce();
  expect(forwardsSnapshot().get('a')?.get('row')).toEqual({ kind: 'listening', port: 9090 });
  expect(captureEvent).toHaveBeenCalledOnce();
});

it('ignores a pre-clear forward failure after the same session restarted', async () => {
  const oldOpening = Promise.withResolvers<NativeHandle>();
  const newOpening = Promise.withResolvers<NativeHandle>();
  native.startLocalForward
    .mockReturnValueOnce(oldOpening.promise)
    .mockReturnValueOnce(newOpening.promise);
  const oldStart = startForward('a', 'native-old', makeForward());
  await vi.waitFor(() => {
    expect(native.startLocalForward).toHaveBeenCalledOnce();
  });
  await clearAllSessionForwards();
  const newStart = startForward('a', 'native-new', makeForward());
  await vi.waitFor(() => {
    expect(native.startLocalForward).toHaveBeenCalledTimes(2);
  });
  oldOpening.reject(new Error('stale start failed'));
  await oldStart;
  expect(forwardsSnapshot().get('a')?.get('row')).toEqual({ kind: 'starting' });
  expect(captureEvent).not.toHaveBeenCalled();

  newOpening.resolve({ port: 9090, stop: vi.fn().mockResolvedValue(undefined) });
  await newStart;
  expect(forwardsSnapshot().get('a')?.get('row')).toEqual({ kind: 'listening', port: 9090 });
  expect(captureEvent).toHaveBeenCalledOnce();
});
