import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as utsSocketRevocation from '../../uts-socket-revocation.js';
import { ALARM_FAILURE_BACKOFF_MS } from '../alarm-failure-backoff.js';
import { MAINTENANCE_ALARM_AT_KEY, runSocketOnlyAlarm } from '../socket-alarm.js';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));

import { SandboxControlV2 } from './sandbox-do.js';

const ALLOCATION_ID = 'allocation-test';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(10_000);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('SandboxControlV2 status socket UTS recheck', () => {
  it('resends the current status snapshot after a live recheck verdict', async () => {
    vi.setSystemTime(100_000);
    vi.spyOn(utsSocketRevocation, 'checkUtsSocketRevocation').mockResolvedValue('live');
    type StatusUnit = {
      env: Record<string, unknown>;
      ctx: { waitUntil: (promise: Promise<unknown>) => void };
      readAllocation: () => Promise<{ kind: string; allocationId: string }>;
      sendStatusSnapshot: ReturnType<typeof vi.fn>;
      statusSocketMayReceive: (socket: WebSocket, attachment: Record<string, unknown>) => boolean;
    };
    const sandbox = Object.create(SandboxControlV2.prototype) as StatusUnit;
    const allocation = { kind: 'ready', allocationId: ALLOCATION_ID };
    sandbox.env = {};
    const waitUntil = vi.fn<(promise: Promise<unknown>) => void>();
    sandbox.ctx = { waitUntil };
    sandbox.readAllocation = async () => allocation;
    sandbox.sendStatusSnapshot = vi.fn();
    const attachment = {
      sessionId: 'session-test',
      identity: null,
      utsSid: 'abcdefab-0000-4000-8000-000000000001',
      utsSub: 'user-test',
      utsIssuedAt: 60,
      utsAuthorizedAt: 100_000,
      utsRevocationCheckedAt: 60_000,
    };
    const socket = {
      readyState: WebSocket.OPEN,
      deserializeAttachment: () => attachment,
      serializeAttachment: vi.fn(),
      close: vi.fn(),
    } as unknown as WebSocket;

    expect(sandbox.statusSocketMayReceive(socket, attachment)).toBe(false);
    expect(waitUntil).toHaveBeenCalledTimes(1);
    expect(sandbox.sendStatusSnapshot).not.toHaveBeenCalled();
    await waitUntil.mock.calls[0]?.[0];

    expect(sandbox.sendStatusSnapshot).toHaveBeenCalledWith(
      socket,
      'session-test',
      allocation,
      null
    );
  });

  it('keeps an overlapping deletion retry out of the socket-only alarm path', async () => {
    const due = Date.now() + ALARM_FAILURE_BACKOFF_MS;
    const storage = {
      kv: {
        get: vi.fn().mockReturnValue(null),
        put: vi.fn(),
      },
      getAlarm: vi.fn(async () => due),
      setAlarm: vi.fn(),
    };
    storage.kv.put.mockImplementation((_key, value: number | null) => {
      storage.kv.get.mockReturnValue(value);
    });
    const sandbox = Object.assign(Object.create(SandboxControlV2.prototype), {
      ctx: { storage },
    }) as { armWorkspaceDeletionRecovery(): Promise<number> };

    await expect(sandbox.armWorkspaceDeletionRecovery()).resolves.toBe(due);
    vi.setSystemTime(due);
    const recheck = vi.fn<() => Promise<void>>();
    await expect(
      runSocketOnlyAlarm(storage as unknown as DurableObjectStorage, () => due, recheck)
    ).resolves.toBe(false);
    expect(storage.kv.put).toHaveBeenCalledWith(MAINTENANCE_ALARM_AT_KEY, due);
    expect(storage.setAlarm).not.toHaveBeenCalled();
  });
});
