import { beforeEach, expect, it, vi } from 'vitest';

import { type SshForward } from './forwards';
import {
  adoptForwards,
  clearAllSessionForwards,
  forwardsSnapshot,
  handleForwardError,
  resetSessionForwards,
  startForward,
  stopForward,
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

function makeForward(id: string): SshForward {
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

it('stops started and adopted listeners when handling a forward error', async () => {
  const startedStop = vi.fn().mockResolvedValue(undefined);
  native.startLocalForward.mockResolvedValueOnce({ port: 8080, stop: startedStop });
  await startForward('a', 'native-a', makeForward('started'));
  adoptForwards('a', 'native-a', [
    { forwardId: 'adopted', nativeForwardId: 'listener-a', port: 8081 },
  ]);
  adoptForwards('b', 'native-b', [
    { forwardId: 'other', nativeForwardId: 'listener-b', port: 8082 },
  ]);

  await handleForwardError('native-a');

  expect(startedStop).toHaveBeenCalledOnce();
  expect(native.stopForwardById).toHaveBeenCalledWith('listener-a');
  expect(forwardsSnapshot().get('a')?.get('started')?.kind).toBe('failed');
  expect(forwardsSnapshot().get('a')?.get('adopted')?.kind).toBe('failed');
  expect(forwardsSnapshot().get('b')?.get('other')?.kind).toBe('listening');
});

it('stops listeners for every session sharing a failed native connection', async () => {
  const firstStop = vi.fn().mockResolvedValue(undefined);
  native.startLocalForward.mockResolvedValueOnce({ port: 8080, stop: firstStop });
  await startForward('a', 'native-a', makeForward('row'));
  adoptForwards('b', 'native-a', [{ forwardId: 'row', nativeForwardId: 'listener-b', port: 8081 }]);

  await handleForwardError('native-a');

  expect(firstStop).toHaveBeenCalledOnce();
  expect(native.stopForwardById).toHaveBeenCalledWith('listener-b');
  expect(forwardsSnapshot().get('a')?.get('row')?.kind).toBe('failed');
  expect(forwardsSnapshot().get('b')?.get('row')?.kind).toBe('failed');
});

it('keeps stopping the remaining listeners when one stop rejects', async () => {
  const failingStop = vi.fn().mockRejectedValue(new Error('gone'));
  const healthyStop = vi.fn().mockResolvedValue(undefined);
  native.startLocalForward
    .mockResolvedValueOnce({ port: 8080, stop: failingStop })
    .mockResolvedValueOnce({ port: 8081, stop: healthyStop });
  await startForward('a', 'native-a', makeForward('one'));
  await startForward('a', 'native-a', makeForward('two'));

  await handleForwardError('native-a');

  expect(failingStop).toHaveBeenCalledOnce();
  expect(healthyStop).toHaveBeenCalledOnce();
  expect(forwardsSnapshot().get('a')?.get('one')?.kind).toBe('failed');
  expect(forwardsSnapshot().get('a')?.get('two')?.kind).toBe('failed');
});

it('stops a listener that resolves after a forward error arrived', async () => {
  const opening = Promise.withResolvers<{ port: number; stop: () => Promise<void> }>();
  native.startLocalForward.mockReturnValueOnce(opening.promise);
  const starting = startForward('a', 'native-a', makeForward('row'));
  await vi.waitFor(() => {
    expect(native.startLocalForward).toHaveBeenCalled();
  });

  const failing = handleForwardError('native-a');
  expect(forwardsSnapshot().get('a')?.get('row')?.kind).toBe('failed');
  const stop = vi.fn().mockResolvedValue(undefined);
  opening.resolve({ port: 8080, stop });
  await starting;
  await failing;

  expect(stop).toHaveBeenCalledOnce();
  expect(forwardsSnapshot().get('a')?.get('row')?.kind).toBe('failed');
});

it('waits for error teardown before stopping or restarting the same forward', async () => {
  const closing = Promise.withResolvers<undefined>();
  const slowStop = vi.fn(async () => {
    await closing.promise;
  });
  native.startLocalForward.mockResolvedValueOnce({ port: 8080, stop: slowStop });
  await startForward('a', 'native-a', makeForward('row'));

  const failing = handleForwardError('native-a');
  expect(slowStop).toHaveBeenCalledOnce();
  let stopSettled = false;
  let resetSettled = false;
  const stopping = (async () => {
    await stopForward('a', 'row');
    stopSettled = true;
  })();
  const resetting = (async () => {
    await resetSessionForwards('a');
    resetSettled = true;
  })();
  const reopenedStop = vi.fn().mockResolvedValue(undefined);
  native.startLocalForward.mockResolvedValueOnce({ port: 8080, stop: reopenedStop });
  const restarting = startForward('a', 'native-a', makeForward('row'));
  await new Promise<void>(resolve => {
    setTimeout(resolve, 0);
  });
  expect(stopSettled).toBe(false);
  expect(resetSettled).toBe(false);
  expect(native.startLocalForward).toHaveBeenCalledTimes(1);

  closing.resolve(undefined);
  await Promise.all([failing, stopping, resetting, restarting]);

  expect(stopSettled).toBe(true);
  expect(resetSettled).toBe(true);
  expect(native.startLocalForward).toHaveBeenCalledTimes(2);
  expect(forwardsSnapshot().get('a')?.get('row')?.kind).toBe('listening');
});

it('waits for error teardown before clearing every session forward', async () => {
  const closing = Promise.withResolvers<undefined>();
  const slowStop = vi.fn(async () => {
    await closing.promise;
  });
  native.startLocalForward.mockResolvedValueOnce({ port: 8080, stop: slowStop });
  await startForward('a', 'native-a', makeForward('row'));

  const failing = handleForwardError('native-a');
  let cleared = false;
  const clearing = (async () => {
    await clearAllSessionForwards();
    cleared = true;
  })();
  await new Promise<void>(resolve => {
    setTimeout(resolve, 0);
  });
  expect(cleared).toBe(false);

  closing.resolve(undefined);
  await Promise.all([failing, clearing]);

  expect(cleared).toBe(true);
});
