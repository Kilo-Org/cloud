jest.mock('@kilocode/db/device-session-realtime-outbox', () => ({
  claimDueDeviceSessionRealtimeCloses: jest.fn(),
  purgeTerminalDeviceSessionRealtimeCloses: jest.fn(),
  reclaimStaleDeviceSessionRealtimeCloses: jest.fn(),
}));
jest.mock('./device-session-realtime', () => ({
  dispatchClaimedDeviceSessionRealtimeCloses: jest.fn(),
}));

import {
  claimDueDeviceSessionRealtimeCloses,
  purgeTerminalDeviceSessionRealtimeCloses,
  reclaimStaleDeviceSessionRealtimeCloses,
} from '@kilocode/db/device-session-realtime-outbox';
import type { DeviceSessionRealtimeCloseRow } from '@kilocode/db/schema';
import { dispatchClaimedDeviceSessionRealtimeCloses } from './device-session-realtime';
import { dispatchQueuedDeviceSessionRealtimeCloses } from './dispatch-device-session-realtime-closes';

const mockClaim = jest.mocked(claimDueDeviceSessionRealtimeCloses);
const mockPurge = jest.mocked(purgeTerminalDeviceSessionRealtimeCloses);
const mockReclaim = jest.mocked(reclaimStaleDeviceSessionRealtimeCloses);
const mockDispatch = jest.mocked(dispatchClaimedDeviceSessionRealtimeCloses);

function claimedRow(id: string): DeviceSessionRealtimeCloseRow {
  return {
    id,
    kilo_user_id: 'user-1',
    device_session_id: 'session-1',
    receiver: 'session-ingest',
    status: 'sending',
    attempts: 0,
    next_attempt_at: null,
    claimed_at: '2026-11-25T12:00:00.000Z',
    last_error: null,
    created_at: '2026-11-25T12:00:00.000Z',
    delivered_at: null,
  };
}

beforeEach(() => {
  mockClaim.mockReset().mockResolvedValue([]);
  mockPurge.mockReset().mockResolvedValue({ deliveredPurged: 2, failedPurged: 1 });
  mockReclaim.mockReset().mockResolvedValue([]);
  mockDispatch.mockReset().mockResolvedValue({ delivered: 0, retried: 0, failed: 0 });
});

it('claims in bounded sub-batches and purges terminal rows each pass', async () => {
  const rows = Array.from({ length: 25 }, (_, index) => claimedRow(`close-${index}`));
  mockClaim.mockResolvedValueOnce(rows).mockResolvedValueOnce([]);
  mockDispatch.mockResolvedValue({ delivered: 20, retried: 3, failed: 2 });

  await expect(dispatchQueuedDeviceSessionRealtimeCloses({ limit: 100 })).resolves.toEqual({
    reclaimed: 0,
    claimed: 25,
    delivered: 20,
    retried: 3,
    failed: 2,
    deliveredPurged: 2,
    failedPurged: 1,
  });
  expect(mockClaim).toHaveBeenNthCalledWith(1, expect.anything(), 25);
  expect(mockClaim).toHaveBeenNthCalledWith(2, expect.anything(), 25);
  expect(mockDispatch).toHaveBeenCalledWith(rows, expect.any(Number));
  expect(mockPurge).toHaveBeenCalledTimes(1);
});

it('claims and purges nothing once the pass budget is exhausted, so no rows strand in sending', async () => {
  await expect(dispatchQueuedDeviceSessionRealtimeCloses({ budgetMs: 0 })).resolves.toEqual({
    reclaimed: 0,
    claimed: 0,
    delivered: 0,
    retried: 0,
    failed: 0,
    deliveredPurged: 0,
    failedPurged: 0,
  });
  expect(mockClaim).not.toHaveBeenCalled();
  expect(mockDispatch).not.toHaveBeenCalled();
  expect(mockPurge).not.toHaveBeenCalled();
});

it('bounds the first sub-batch by an explicit smaller limit', async () => {
  await dispatchQueuedDeviceSessionRealtimeCloses({ limit: 10 });
  expect(mockClaim).toHaveBeenCalledWith(expect.anything(), 10);
});
