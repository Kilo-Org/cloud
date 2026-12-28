import { describe, expect, it, vi } from 'vitest';

const { getItemAsync, setItemAsync, deleteItemAsync } = vi.hoisted(() => ({
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
  deleteItemAsync: vi.fn(),
}));
vi.mock('expo-secure-store', () => ({ getItemAsync, setItemAsync, deleteItemAsync }));

const { captureException } = vi.hoisted(() => ({ captureException: vi.fn() }));
vi.mock('@sentry/react-native', () => ({ captureException }));

const { toastError } = vi.hoisted(() => ({ toastError: vi.fn() }));
vi.mock('@/lib/a11y/announcing-toast', () => ({ announcingToast: { error: toastError } }));

describe('parseKeepScreenOn', () => {
  it('defaults to on for a missing value (fresh install and unreadable read)', async () => {
    const { parseKeepScreenOn } = await import('./use-keep-screen-on-preference');
    expect(parseKeepScreenOn(null)).toBe(true);
  });

  it("reads 'true' as on", async () => {
    const { parseKeepScreenOn } = await import('./use-keep-screen-on-preference');
    expect(parseKeepScreenOn('true')).toBe(true);
  });

  it("reads 'false' as off — the only value that turns the preference off", async () => {
    const { parseKeepScreenOn } = await import('./use-keep-screen-on-preference');
    expect(parseKeepScreenOn('false')).toBe(false);
  });

  it('treats any other stored string as on', async () => {
    const { parseKeepScreenOn } = await import('./use-keep-screen-on-preference');
    expect(parseKeepScreenOn('')).toBe(true);
    expect(parseKeepScreenOn('nonsense')).toBe(true);
  });
});
