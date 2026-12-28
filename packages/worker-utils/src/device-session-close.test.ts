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
