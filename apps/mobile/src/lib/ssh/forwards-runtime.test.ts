import { beforeEach, expect, it, vi } from 'vitest';

import { type SshForward } from './forwards';
import {
  adoptForwards,
  clearAllSessionForwards,
  forwardsSnapshot,
  handleForwardError,
  resetSessionForwards,
  startForward,
  stopForwardEverywhere,
} from './forwards-runtime';

vi.mock('@/lib/analytics/posthog', () => ({ captureEvent: vi.fn() }));

const native = vi.hoisted(() => ({ stopForwardById: vi.fn(), startLocalForward: vi.fn() }));
vi.mock('./native', () => ({
  sshPackage: () => Promise.resolve(native),
  nativeErrorCode: () => null,
}));

beforeEach(async () => {
  await Promise.all([...forwardsSnapshot().keys()].map(id => resetSessionForwards(id)));
  await clearAllSessionForwards();
  vi.clearAllMocks();
});

function localForward(id: string): SshForward {
  return {
    id,
    hostId: 'host',
    direction: 'local',
    bindHost: '127.0.0.1',
    bindPort: 8080,
    destinationHost: 'localhost',
    destinationPort: 80,
    autoStart: false,
    label: null,
  };
}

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

it('stops started and adopted forwards when handling a forward error', async () => {
  const stopStarted = vi.fn().mockResolvedValue(undefined);
  native.startLocalForward.mockResolvedValueOnce({ port: 8080, stop: stopStarted });
  await startForward('a', 'native-a', localForward('started'));
  adoptForwards('a', 'native-a', [
    { forwardId: 'adopted', nativeForwardId: 'listener-a', port: 8081 },
  ]);

  await handleForwardError('native-a');

  expect(stopStarted).toHaveBeenCalledOnce();
  expect(native.stopForwardById.mock.calls).toEqual([['listener-a']]);
  expect(forwardsSnapshot().get('a')?.get('started')).toEqual({
    kind: 'failed',
    code: 'Forwarding',
  });
  expect(forwardsSnapshot().get('a')?.get('adopted')).toEqual({
    kind: 'failed',
    code: 'Forwarding',
  });
});

it('keeps stopping remaining handles when one stop rejects', async () => {
  const stopOne = vi.fn().mockRejectedValue(new Error('gone'));
  const stopTwo = vi.fn().mockResolvedValue(undefined);
  native.startLocalForward
    .mockResolvedValueOnce({ port: 8080, stop: stopOne })
    .mockResolvedValueOnce({ port: 8081, stop: stopTwo });
  await startForward('a', 'native-a', localForward('one'));
  await startForward('a', 'native-a', localForward('two'));

  await expect(handleForwardError('native-a')).resolves.toBeUndefined();

  expect(stopOne).toHaveBeenCalledOnce();
  expect(stopTwo).toHaveBeenCalledOnce();
  expect(forwardsSnapshot().get('a')?.get('one')?.kind).toBe('failed');
  expect(forwardsSnapshot().get('a')?.get('two')?.kind).toBe('failed');
});

it('stops a starting forward when its native listener resolves after a forward error', async () => {
  const opening = Promise.withResolvers<{ port: number; stop: () => Promise<void> }>();
  native.startLocalForward.mockReturnValueOnce(opening.promise);
  const started = startForward('a', 'native-a', localForward('row'));
  await vi.waitFor(() => {
    expect(native.startLocalForward).toHaveBeenCalled();
  });

  await handleForwardError('native-a');
  expect(forwardsSnapshot().get('a')?.get('row')).toEqual({ kind: 'failed', code: 'Forwarding' });
  const stop = vi.fn().mockResolvedValue(undefined);
  opening.resolve({ port: 8080, stop });
  await started;

  expect(stop).toHaveBeenCalledOnce();
  expect(forwardsSnapshot().get('a')?.get('row')).toEqual({ kind: 'failed', code: 'Forwarding' });
});

it('leaves forwards on other native sessions untouched', async () => {
  adoptForwards('a', 'native-a', [{ forwardId: 'row', nativeForwardId: 'listener-a', port: 8080 }]);
  adoptForwards('b', 'native-b', [{ forwardId: 'row', nativeForwardId: 'listener-b', port: 8081 }]);

  await handleForwardError('native-a');

  expect(native.stopForwardById.mock.calls).toEqual([['listener-a']]);
  expect(forwardsSnapshot().get('a')?.get('row')?.kind).toBe('failed');
  expect(forwardsSnapshot().get('b')?.get('row')).toEqual({ kind: 'listening', port: 8081 });
});

it('preserves stopped forwards when handling a forward error', async () => {
  adoptForwards('a', 'native-a', [{ forwardId: 'row', nativeForwardId: 'listener-a', port: 8080 }]);
  await stopForwardEverywhere('row');

  await handleForwardError('native-a');

  expect(forwardsSnapshot().get('a')?.get('row')).toEqual({ kind: 'stopped' });
});

it('waits for in-flight stops started by a forward error during account teardown', async () => {
  const stop = Promise.withResolvers<undefined>();
  native.startLocalForward.mockResolvedValueOnce({ port: 8080, stop: () => stop.promise });
  await startForward('a', 'native-a', localForward('row'));

  const failed = handleForwardError('native-a');
  let cleared = false;
  const clearing = (async () => {
    await clearAllSessionForwards();
    cleared = true;
  })();
  await Promise.resolve();
  await Promise.resolve();
  expect(cleared).toBe(false);

  stop.resolve(undefined);
  await Promise.all([failed, clearing]);
  expect(cleared).toBe(true);
});
