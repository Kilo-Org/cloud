import { beforeEach, describe, expect, it, vi } from 'vitest';

import { MAINTENANCE_DISMISSED_KEY_PREFIX } from '@/lib/storage-keys';

import {
  isMaintenanceWindowUpcoming,
  maintenanceDismissedKey,
  maintenanceWindowSetKey,
  readMaintenanceDismissedSignature,
  recordMaintenanceDismissed,
  shouldOpenMaintenanceNotice,
} from './maintenance-windows';

const { getItemAsync, setAccountMetadata } = vi.hoisted(() => ({
  getItemAsync: vi.fn(),
  setAccountMetadata: vi.fn(),
}));

vi.mock('@/lib/auth/secure-store', () => ({ getItemAsync }));
vi.mock('@/lib/auth/account-metadata-write', () => ({ setAccountMetadata }));

describe('maintenance window notice', () => {
  beforeEach(() => {
    getItemAsync.mockReset();
    setAccountMetadata.mockReset();
  });

  it('keys the active window set independently of query order', () => {
    const first = maintenanceWindowSetKey([{ id: 'window-a' }, { id: 'window-b' }]);
    const reordered = maintenanceWindowSetKey([{ id: 'window-b' }, { id: 'window-a' }]);
    const changed = maintenanceWindowSetKey([{ id: 'window-a' }, { id: 'window-c' }]);

    expect(first).toBe(reordered);
    expect(changed).not.toBe(first);
  });

  it('classifies upcoming windows from the parsed backend timestamp', () => {
    const now = Date.UTC(2026, 11, 29, 12, 0, 0);
    expect(isMaintenanceWindowUpcoming({ starts_at: '2026-12-29 13:00:00+00' }, now)).toBe(true);
    expect(isMaintenanceWindowUpcoming({ starts_at: '2026-12-29 11:00:00+00' }, now)).toBe(false);
  });

  it('keeps the notice closed only for the dismissed window set', () => {
    const signature = maintenanceWindowSetKey([{ id: 'window-a' }]);

    expect(shouldOpenMaintenanceNotice(signature, null)).toBe(true);
    expect(
      shouldOpenMaintenanceNotice(signature, maintenanceWindowSetKey([{ id: 'window-b' }]))
    ).toBe(true);
    expect(shouldOpenMaintenanceNotice(signature, signature)).toBe(false);
  });

  it('builds a distinct per-user storage key', () => {
    expect(maintenanceDismissedKey('user-1').startsWith(MAINTENANCE_DISMISSED_KEY_PREFIX)).toBe(
      true
    );
    expect(maintenanceDismissedKey('user-1')).not.toBe(maintenanceDismissedKey('user-2'));
  });

  it('records and reads the dismissed signature through the per-user key', async () => {
    const store = new Map<string, string>();
    getItemAsync.mockImplementation((key: string) => Promise.resolve(store.get(key) ?? null));
    setAccountMetadata.mockImplementation((key: string, value: string) => {
      store.set(key, value);
      return Promise.resolve();
    });

    await recordMaintenanceDismissed('user-1', 'window-a');
    expect(await readMaintenanceDismissedSignature('user-1')).toBe('window-a');
    expect(await readMaintenanceDismissedSignature('user-2')).toBeNull();
    expect(setAccountMetadata).toHaveBeenCalledWith(maintenanceDismissedKey('user-1'), 'window-a');
  });

  it('treats an unreadable dismissal record as not dismissed', async () => {
    getItemAsync.mockRejectedValueOnce(new Error('keychain locked'));
    await expect(readMaintenanceDismissedSignature('user-1')).resolves.toBeNull();
  });
});
