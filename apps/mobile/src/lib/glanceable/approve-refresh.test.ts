import { describe, expect, it, vi } from 'vitest';

import { defaultSleep, fetchTrayRowsOrNull } from './approve-refresh';

describe('approve refresh helpers', () => {
  it('returns the fetched tray rows', async () => {
    const rows = [{ id: 'ses_1' }];
    const fetchRows = vi.fn(() => Promise.resolve(rows));

    await expect(fetchTrayRowsOrNull(fetchRows, 'org_1')).resolves.toBe(rows);
    expect(fetchRows).toHaveBeenCalledWith('org_1');
  });

  it('turns a failed tray fetch into null', async () => {
    const fetchRows = vi.fn(() => Promise.reject(new Error('offline')));

    await expect(fetchTrayRowsOrNull(fetchRows, null)).resolves.toBeNull();
  });

  it('waits for the requested poll interval', async () => {
    vi.useFakeTimers();
    try {
      let settled = false;
      const sleep = (async () => {
        await defaultSleep(1000);
        settled = true;
      })();
      await Promise.resolve();
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await sleep;
      expect(settled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
