jest.mock('@kilocode/db/device-session-realtime-outbox', () => ({
  purgeTerminalDeviceSessionRealtimeCloses: jest.fn(),
  reclaimStaleDeviceSessionRealtimeCloses: jest.fn(),
}));
jest.mock('./device-session-realtime', () => ({
  claimAndDispatchDeviceSessionRealtimeCloses: jest.fn(),
}));

import {
  purgeTerminalDeviceSessionRealtimeCloses,
  reclaimStaleDeviceSessionRealtimeCloses,
} from '@kilocode/db/device-session-realtime-outbox';
import { claimAndDispatchDeviceSessionRealtimeCloses } from './device-session-realtime';
import { dispatchQueuedDeviceSessionRealtimeCloses } from './dispatch-device-session-realtime-closes';

const mockPurge = jest.mocked(purgeTerminalDeviceSessionRealtimeCloses);
const mockReclaim = jest.mocked(reclaimStaleDeviceSessionRealtimeCloses);
const mockClaimAndDispatch = jest.mocked(claimAndDispatchDeviceSessionRealtimeCloses);

beforeEach(() => {
  mockPurge.mockReset().mockResolvedValue({ deliveredPurged: 2, failedPurged: 1 });
  mockReclaim.mockReset().mockResolvedValue([]);
  mockClaimAndDispatch
    .mockReset()
    .mockResolvedValue({ claimed: 0, delivered: 0, retried: 0, failed: 0 });
});

it('drains through the shared claim-and-dispatch helper and purges terminal rows each pass', async () => {
  mockClaimAndDispatch.mockResolvedValue({ claimed: 25, delivered: 20, retried: 3, failed: 2 });

  await expect(dispatchQueuedDeviceSessionRealtimeCloses({ limit: 100 })).resolves.toEqual({
    reclaimed: 0,
    claimed: 25,
    delivered: 20,
    retried: 3,
    failed: 2,
    deliveredPurged: 2,
    failedPurged: 1,
  });
  expect(mockClaimAndDispatch).toHaveBeenCalledWith(100, expect.any(Number));
  expect(mockPurge).toHaveBeenCalledTimes(1);
});

it('purges nothing once the pass budget is exhausted, so no rows strand in sending', async () => {
  await expect(dispatchQueuedDeviceSessionRealtimeCloses({ budgetMs: 0 })).resolves.toEqual({
    reclaimed: 0,
    claimed: 0,
    delivered: 0,
    retried: 0,
    failed: 0,
    deliveredPurged: 0,
    failedPurged: 0,
  });
  expect(mockClaimAndDispatch).toHaveBeenCalledWith(100, expect.any(Number));
  expect(mockPurge).not.toHaveBeenCalled();
});

it('passes an explicit smaller limit to the shared drain helper', async () => {
  await dispatchQueuedDeviceSessionRealtimeCloses({ limit: 10 });
  expect(mockClaimAndDispatch).toHaveBeenCalledWith(10, expect.any(Number));
});
