import { createElement, Fragment, type ReactElement } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { act, TestRenderer } from '@/test/renderer';

import { adoptForwards, clearAllSessionForwards, type ForwardStatus } from './forwards-runtime';
import { useForwardStatuses } from './use-forwards';

const native = vi.hoisted(() => ({
  stopForwardById: vi.fn().mockResolvedValue(undefined),
  startLocalForward: vi.fn(),
  startRemoteForward: vi.fn(),
}));

vi.mock('@/lib/analytics/posthog', () => ({ captureEvent: vi.fn() }));
vi.mock('./native', () => ({
  sshPackage: () => Promise.resolve(native),
  nativeErrorCode: () => null,
}));
vi.mock('sonner-native', () => ({ toast: { error: vi.fn() } }));
vi.mock('@tanstack/react-query', () => ({ useMutation: vi.fn(), useQuery: vi.fn() }));
vi.mock('./store', () => ({ sshDatabase: vi.fn() }));
vi.mock('./use-ssh', () => ({
  SSH_KEY: ['ssh'],
  useSshAccountScope: () => ({ accountId: 'account', enabled: false }),
  useSshInvalidation: () => vi.fn(),
}));
vi.mock('./forwards', () => ({
  createForward: vi.fn(),
  deleteForward: vi.fn(),
  listForwardsForHost: vi.fn(),
  SshForwardConflictError: class SshForwardConflictError extends Error {},
  updateForward: vi.fn(),
}));

const renders = [0, 0];
const snapshots: ReadonlyMap<string, ForwardStatus>[] = [];

function Probe({ index, sessionId }: Readonly<{ index: number; sessionId: string }>): null {
  renders[index] = (renders[index] ?? 0) + 1;
  snapshots[index] = useForwardStatuses(sessionId);
  return null;
}

function pair(sessionA: string, sessionB: string): ReactElement {
  return createElement(
    Fragment,
    null,
    createElement(Probe, { index: 0, sessionId: sessionA }),
    createElement(Probe, { index: 1, sessionId: sessionB })
  );
}

let mounted: TestRenderer.ReactTestRenderer | undefined = undefined;

beforeEach(async () => {
  await clearAllSessionForwards();
  renders.fill(0);
  snapshots.length = 0;
  native.stopForwardById.mockClear();
});

afterEach(async () => {
  await act(() => {
    mounted?.unmount();
  });
  mounted = undefined;
  await clearAllSessionForwards();
});

it('updates only the mounted session that changed and follows a session switch', async () => {
  adoptForwards('a', 'native-a', [{ forwardId: 'row', nativeForwardId: 'listener-a', port: 8080 }]);
  adoptForwards('b', 'native-b', [{ forwardId: 'row', nativeForwardId: 'listener-b', port: 8081 }]);

  await act(() => {
    mounted = TestRenderer.create(pair('a', 'b'));
  });
  expect(renders).toEqual([1, 1]);
  expect(snapshots[0]?.get('row')).toEqual({ kind: 'listening', port: 8080 });
  expect(snapshots[1]?.get('row')).toEqual({ kind: 'listening', port: 8081 });
  const bSnapshot = snapshots[1];

  renders.fill(0);
  await act(() => {
    adoptForwards('a', 'native-a', [
      { forwardId: 'row', nativeForwardId: 'listener-a2', port: 8082 },
    ]);
  });
  expect(renders).toEqual([1, 0]);
  expect(snapshots[0]?.get('row')).toEqual({ kind: 'listening', port: 8082 });
  expect(snapshots[1]).toBe(bSnapshot);

  renders.fill(0);
  await act(() => {
    mounted?.update(pair('b', 'b'));
  });
  renders.fill(0);
  await act(() => {
    adoptForwards('a', 'native-a', [
      { forwardId: 'row', nativeForwardId: 'listener-a3', port: 8083 },
    ]);
  });
  expect(renders).toEqual([0, 0]);

  await act(() => {
    adoptForwards('b', 'native-b', [
      { forwardId: 'row', nativeForwardId: 'listener-b2', port: 8084 },
    ]);
  });
  expect(renders).toEqual([1, 1]);
  expect(snapshots[0]?.get('row')).toEqual({ kind: 'listening', port: 8084 });
  expect(snapshots[1]?.get('row')).toEqual({ kind: 'listening', port: 8084 });
});
