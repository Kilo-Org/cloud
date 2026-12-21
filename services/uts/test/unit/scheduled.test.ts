import { describe, expect, it, vi } from 'vitest';
import type * as DbClient from '../../src/db/client';
import { OPERATION_DEADLINE_MS, withIdentityStore } from '../../src/db/client';
import { KEY_SET_SHARD_COUNT } from '../../src/dos/stubs';
import {
  MAINTENANCE_DEADLINE_MS,
  parkedKeySetShardForMinute,
  runScheduledMaintenance,
} from '../../src/scheduled';
import { KEY_SET_ACTIVE_SHARD_COUNT } from '../../src/signer-keys';

vi.mock('../../src/db/client', async importOriginal => {
  const actual = await importOriginal<typeof DbClient>();
  return {
    ...actual,
    withIdentityStore: vi.fn(async () => undefined as never),
  };
});

describe('runScheduledMaintenance', () => {
  it('gives the minute cron maintenance a deadline longer than the request default', async () => {
    const context = { waitUntil: () => undefined };
    await runScheduledMaintenance('postgres://unused', context);
    expect(withIdentityStore).toHaveBeenCalledWith(
      'postgres://unused',
      context,
      expect.any(Function),
      { operationDeadlineMillis: MAINTENANCE_DEADLINE_MS }
    );
    expect(MAINTENANCE_DEADLINE_MS).toBeGreaterThan(OPERATION_DEADLINE_MS);
  });
});

describe('parkedKeySetShardForMinute', () => {
  // A top of hour aligned to a whole 6-hour epoch cycle, so shard 2 is due first.
  const cycleTop = Math.floor(Date.UTC(2026, 0, 1) / (6 * 3_600_000)) * 6 * 3_600_000;

  it('returns null outside the top of an hour', () => {
    const top = cycleTop;
    expect(parkedKeySetShardForMinute(top + 60_000)).toBeNull();
    expect(parkedKeySetShardForMinute(top + 59 * 60_000)).toBeNull();
    expect(parkedKeySetShardForMinute(top + 3_600_000 + 90_000)).toBeNull();
  });

  it('rotates one parked shard per hour over shards 2..7 in a 6-hour cycle', () => {
    const top = cycleTop;
    const parked = KEY_SET_SHARD_COUNT - KEY_SET_ACTIVE_SHARD_COUNT;
    expect(parked).toBe(6);
    const shards = Array.from({ length: parked }, (_, hour) =>
      parkedKeySetShardForMinute(top + hour * 3_600_000)
    );
    expect(shards).toEqual([2, 3, 4, 5, 6, 7]);
    // The cycle repeats: hour 6 lands on the first parked shard again.
    expect(parkedKeySetShardForMinute(top + 6 * 3_600_000)).toBe(2);
    expect(parkedKeySetShardForMinute(top + 7 * 3_600_000)).toBe(3);
    // Any second inside the top minute still counts as the top of the hour.
    expect(parkedKeySetShardForMinute(top + 45_000)).toBe(2);
  });
});
