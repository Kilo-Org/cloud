import { beforeEach, expect, it, vi } from 'vitest';

import {
  SSH_FORWARD_FAILED_EVENT,
  SSH_FORWARD_STARTED_EVENT,
} from '@kilocode/app-shared/analytics';

import { type SshForward } from './forwards';
import {
  adoptForwards,
  autoStartForwards,
  clearAllSessionForwards,
  forwardsSnapshot,
  handleForwardError,
  resetSessionForwards,
  startForward,
  stopForwardEverywhere,
} from './forwards-runtime';

const captureEvent = vi.hoisted(() => vi.fn());
vi.mock('@/lib/analytics/posthog', () => ({ captureEvent }));

const native = vi.hoisted(() => ({
  stopForwardById: vi.fn(),
  startLocalForward: vi.fn(),
  startRemoteForward: vi.fn(),
}));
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

function autoLocalForwards(): SshForward[] {
  return [{ ...localForward('row'), autoStart: true }];
}

function waitForLocalStart(): Promise<void> {
  return vi.waitFor(() => {
    expect(native.startLocalForward).toHaveBeenCalled();
  });
}

it('stops the previous native listener when adopting a different listener over it', async () => {
  adoptForwards('a', 'native-a', [
    { forwardId: 'row', nativeForwardId: 'listener-old', port: 8080 },
  ]);
  adoptForwards('a', 'native-a', [
    { forwardId: 'row', nativeForwardId: 'listener-new', port: 8081 },
  ]);

  await vi.waitFor(() => {
    expect(native.stopForwardById).toHaveBeenCalledWith('listener-old');
  });
  expect(native.stopForwardById).not.toHaveBeenCalledWith('listener-new');
  expect(forwardsSnapshot().get('a')?.get('row')).toEqual({ kind: 'listening', port: 8081 });
});

it('keeps a locally started listener running when adopting the same listener', async () => {
  const stop = vi.fn().mockResolvedValue(undefined);
  native.startLocalForward.mockResolvedValueOnce({
    forwardId: 'listener-a',
    port: 8080,
    stop,
  });
  await startForward('a', 'native-a', localForward('row'));

  adoptForwards('a', 'native-a', [{ forwardId: 'row', nativeForwardId: 'listener-a', port: 8080 }]);

  expect(stop).not.toHaveBeenCalled();
  expect(native.stopForwardById).not.toHaveBeenCalled();
  expect(forwardsSnapshot().get('a')?.get('row')).toEqual({ kind: 'listening', port: 8080 });
});

it('keeps an adopted native listener running when the same listener is adopted again', () => {
  adoptForwards('a', 'native-a', [{ forwardId: 'row', nativeForwardId: 'listener-a', port: 8080 }]);
  adoptForwards('a', 'native-a', [{ forwardId: 'row', nativeForwardId: 'listener-a', port: 8080 }]);

  expect(native.stopForwardById).not.toHaveBeenCalled();
  expect(forwardsSnapshot().get('a')?.get('row')).toEqual({ kind: 'listening', port: 8080 });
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
  const started = startForward('a', 'native-a', localForward('row'));
  await waitForLocalStart();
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
  await waitForLocalStart();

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

it('abandons auto-start when the account clears during the session reset', async () => {
  adoptForwards('a', 'native-a', [{ forwardId: 'old', nativeForwardId: 'listener-a', port: 8080 }]);
  const stopping = Promise.withResolvers<undefined>();
  native.stopForwardById.mockReturnValueOnce(stopping.promise);
  const autoStarted = autoStartForwards('a', 'native-a', autoLocalForwards());
  await vi.waitFor(() => {
    expect(native.stopForwardById).toHaveBeenCalledWith('listener-a');
  });

  const clearing = clearAllSessionForwards();
  stopping.resolve(undefined);
  await Promise.all([autoStarted, clearing]);

  expect(native.startLocalForward).not.toHaveBeenCalled();
  expect(native.startRemoteForward).not.toHaveBeenCalled();
  expect(forwardsSnapshot().size).toBe(0);
  expect(forwardsSnapshot().get('a')).toBeUndefined();
});

it('does not record a forward that rejects after account teardown', async () => {
  const opening = Promise.withResolvers<{ port: number; stop: () => Promise<void> }>();
  native.startLocalForward.mockReturnValueOnce(opening.promise);
  const started = startForward('a', 'native-a', localForward('row'));
  await waitForLocalStart();

  await clearAllSessionForwards();
  opening.reject(new Error('denied'));
  await started;

  expect(forwardsSnapshot().size).toBe(0);
  expect(forwardsSnapshot().get('a')).toBeUndefined();
  expect(captureEvent).not.toHaveBeenCalled();
});

it('does not record an auto-started forward that rejects after account teardown', async () => {
  const opening = Promise.withResolvers<{ port: number; stop: () => Promise<void> }>();
  native.startLocalForward.mockReturnValueOnce(opening.promise);
  const autoStarted = autoStartForwards('a', 'native-a', autoLocalForwards());
  await waitForLocalStart();

  await clearAllSessionForwards();
  opening.reject(new Error('denied'));
  await autoStarted;

  expect(forwardsSnapshot().size).toBe(0);
  expect(forwardsSnapshot().get('a')).toBeUndefined();
  expect(captureEvent).not.toHaveBeenCalled();
});

it('stops a directly started listener that resolves after account teardown', async () => {
  const opening = Promise.withResolvers<{ port: number; stop: () => Promise<void> }>();
  native.startLocalForward.mockReturnValueOnce(opening.promise);
  const started = startForward('a', 'native-a', localForward('row'));
  await waitForLocalStart();

  await clearAllSessionForwards();
  const stop = vi.fn().mockResolvedValue(undefined);
  opening.resolve({ port: 8080, stop });
  await started;

  expect(stop).toHaveBeenCalledOnce();
  expect(forwardsSnapshot().size).toBe(0);
  expect(forwardsSnapshot().get('a')).toBeUndefined();
  expect(captureEvent).not.toHaveBeenCalled();
});

async function startFreshOverStale() {
  const staleOpening = Promise.withResolvers<{ port: number; stop: () => Promise<void> }>();
  const freshOpening = Promise.withResolvers<{ port: number; stop: () => Promise<void> }>();
  native.startLocalForward
    .mockReturnValueOnce(staleOpening.promise)
    .mockReturnValueOnce(freshOpening.promise);
  const staleStarted = startForward('a', 'native-a', localForward('row'));
  await vi.waitFor(() => {
    expect(native.startLocalForward).toHaveBeenCalledTimes(1);
  });

  await clearAllSessionForwards();
  const freshStarted = startForward('a', 'native-a', localForward('row'));
  await vi.waitFor(() => {
    expect(native.startLocalForward).toHaveBeenCalledTimes(2);
  });
  const freshStop = vi.fn().mockResolvedValue(undefined);
  freshOpening.resolve({ port: 8081, stop: freshStop });
  await freshStarted;

  return { staleOpening, staleStarted, freshStop };
}

it('keeps a reused session forward listening when a pre-clear start resolves late', async () => {
  const { staleOpening, staleStarted, freshStop } = await startFreshOverStale();

  const staleStop = vi.fn().mockResolvedValue(undefined);
  staleOpening.resolve({ port: 8080, stop: staleStop });
  await staleStarted;

  expect(staleStop).toHaveBeenCalledOnce();
  expect(freshStop).not.toHaveBeenCalled();
  expect(forwardsSnapshot().get('a')?.get('row')).toEqual({ kind: 'listening', port: 8081 });
  expect(captureEvent.mock.calls).toEqual([
    [SSH_FORWARD_STARTED_EVENT, { direction: 'local', category: 'none' }],
  ]);
});

it('keeps a reused session forward listening when a pre-clear start rejects late', async () => {
  const { staleOpening, staleStarted, freshStop } = await startFreshOverStale();

  staleOpening.reject(new Error('denied'));
  await staleStarted;

  expect(freshStop).not.toHaveBeenCalled();
  expect(forwardsSnapshot().get('a')?.get('row')).toEqual({ kind: 'listening', port: 8081 });
  expect(captureEvent.mock.calls).not.toContainEqual([SSH_FORWARD_FAILED_EVENT, expect.anything()]);
});

it('abandons auto-start when the account clears before the reset completes', async () => {
  const autoStarted = autoStartForwards('a', 'native-a', autoLocalForwards());

  await clearAllSessionForwards();
  await autoStarted;

  expect(native.startLocalForward).not.toHaveBeenCalled();
  expect(native.startRemoteForward).not.toHaveBeenCalled();
  expect(forwardsSnapshot().size).toBe(0);
  expect(forwardsSnapshot().get('a')).toBeUndefined();
  expect(captureEvent).not.toHaveBeenCalled();
});

it('stops an auto-started listener that resolves after account teardown', async () => {
  const opening = Promise.withResolvers<{ port: number; stop: () => Promise<void> }>();
  native.startLocalForward.mockReturnValueOnce(opening.promise);
  const autoStarted = autoStartForwards('a', 'native-a', autoLocalForwards());
  await waitForLocalStart();

  await clearAllSessionForwards();
  expect(forwardsSnapshot().size).toBe(0);
  const stop = vi.fn().mockResolvedValue(undefined);
  opening.resolve({ port: 8080, stop });
  await autoStarted;

  expect(stop).toHaveBeenCalledOnce();
  expect(forwardsSnapshot().size).toBe(0);
  expect(forwardsSnapshot().get('a')).toBeUndefined();
});
