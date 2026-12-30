import { describe, expect, it, vi } from 'vitest';
import {
  closeDeviceSessionsBatch,
  DEVICE_CLOSE_PATH,
  deviceCloseEventServiceBody,
  deviceCloseSessionIngestBody,
  deviceCloseSingleBody,
} from './device-session-close';

const ids = Array.from({ length: 100 }, (_, index) => `user-${index}`);

describe('device-session close protocol', () => {
  it('keeps the revoke path and per-receiver single-close fields aligned', () => {
    expect(DEVICE_CLOSE_PATH).toBe('/internal/device-session/revoke');
    const input = { kiloUserId: 'user-1', deviceSessionId: '123e4567-e89b-12d3-a456-426614174000' };
    expect(deviceCloseSingleBody('session-ingest', input)).toEqual(input);
    expect(deviceCloseSingleBody('event-service', input)).toEqual({
      userId: 'user-1',
      deviceSessionId: input.deviceSessionId,
    });
    expect(deviceCloseSessionIngestBody.safeParse(input).success).toBe(true);
    expect(deviceCloseEventServiceBody.safeParse(input).success).toBe(false);
    expect(
      deviceCloseEventServiceBody.safeParse({
        userId: 'user-1',
        deviceSessionId: input.deviceSessionId,
      }).success
    ).toBe(true);
    const batch = { userIds: ['user-1', 'user-2'] };
    expect(deviceCloseSessionIngestBody.safeParse(batch).success).toBe(true);
    expect(deviceCloseEventServiceBody.safeParse(batch).success).toBe(true);
  });
});

describe('closeDeviceSessionsBatch', () => {
  it('confirms a full batch at 400ms per RPC with up to 16 concurrent calls', async () => {
    vi.useFakeTimers();
    try {
      let inFlight = 0;
      let peak = 0;
      const close = vi.fn(async () => {
        peak = Math.max(peak, ++inFlight);
        await new Promise(resolve => setTimeout(resolve, 400));
        inFlight--;
        return 0;
      });
      const delivery = closeDeviceSessionsBatch('event-service', ids, close);
      await vi.advanceTimersByTimeAsync(2_800);
      expect(await delivery).toEqual({ confirmed: 100, failed: 0, timedOut: 0, unattempted: 0 });
      expect(peak).toBe(16);
    } finally {
      vi.useRealTimers();
    }
  });

  it('logs bounded error attribution for rejected closes without raw messages', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const close = vi.fn(async (userId: string) => {
        const index = Number(userId.slice('user-'.length));
        const error = new Error(`secret-message-${index}`) as Error & {
          code?: string;
          cause?: unknown;
        };
        error.name = 'RpcError';
        error.code = index === 0 ? 'E0'.padEnd(100, 'X') : `E${index}`;
        if (index === 0) {
          error.cause = Object.assign(new Error('secret-cause-message'), {
            name: 'CauseClass',
            code: 'CAUSE_CODE',
          });
        }
        throw error;
      });
      const batchIds = Array.from({ length: 12 }, (_, index) => `user-${index}`);
      await expect(closeDeviceSessionsBatch('session-ingest', batchIds, close)).resolves.toEqual({
        confirmed: 0,
        failed: 12,
        timedOut: 0,
        unattempted: 0,
      });
      expect(log).toHaveBeenCalledTimes(1);
      const raw = log.mock.calls[0][0] as string;
      expect(raw).not.toContain('secret-');
      const entry = JSON.parse(raw);
      expect(entry).toMatchObject({
        event: 'device_session_close_batch_unconfirmed',
        receiver: 'session-ingest',
        reason: 'rpc_failed',
        count: 12,
        overflow: 4,
      });
      expect(entry.errors).toHaveLength(8);
      expect(entry.errors[0]).toEqual({
        errorClass: 'RpcError',
        errorCode: 'E0'.padEnd(100, 'X').slice(0, 64),
        causeClass: 'CauseClass',
        causeCode: 'CAUSE_CODE',
        count: 1,
      });
      expect(entry.errors.map((item: { errorCode: string }) => item.errorCode)).toEqual([
        'E0'.padEnd(100, 'X').slice(0, 64),
        'E1',
        'E2',
        'E3',
        'E4',
        'E5',
        'E6',
        'E7',
      ]);
    } finally {
      log.mockRestore();
    }
  });

  it('counts stalled and unattempted accounts and does not launch more after the deadline', async () => {
    vi.useFakeTimers();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const stalled = Promise.withResolvers<number>();
      const close = vi.fn(() => stalled.promise);
      const delivery = closeDeviceSessionsBatch('session-ingest', ids, close);
      await vi.advanceTimersByTimeAsync(3_500);
      expect(await delivery).toEqual({ confirmed: 0, failed: 0, timedOut: 16, unattempted: 84 });
      expect(log.mock.calls).toEqual([
        [
          JSON.stringify({
            event: 'device_session_close_batch_unconfirmed',
            receiver: 'session-ingest',
            reason: 'rpc_timeout',
            count: 16,
          }),
        ],
        [
          JSON.stringify({
            event: 'device_session_close_batch_unconfirmed',
            receiver: 'session-ingest',
            reason: 'rpc_unattempted',
            count: 84,
          }),
        ],
      ]);
      stalled.resolve(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(close).toHaveBeenCalledTimes(16);
    } finally {
      vi.useRealTimers();
      log.mockRestore();
    }
  });
});
