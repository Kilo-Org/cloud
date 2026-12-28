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

describe('parseHideThinking', () => {
  it('defaults to off for a missing value (fresh install and unreadable read)', async () => {
    const { parseHideThinking } = await import('./use-hide-thinking-preference');
    expect(parseHideThinking(null)).toBe(false);
  });

  it("reads 'true' as on — the only value that turns the preference on", async () => {
    const { parseHideThinking } = await import('./use-hide-thinking-preference');
    expect(parseHideThinking('true')).toBe(true);
  });

  it("reads 'false' as off", async () => {
    const { parseHideThinking } = await import('./use-hide-thinking-preference');
    expect(parseHideThinking('false')).toBe(false);
  });

  it('treats any other stored string as off', async () => {
    const { parseHideThinking } = await import('./use-hide-thinking-preference');
    expect(parseHideThinking('')).toBe(false);
    expect(parseHideThinking('nonsense')).toBe(false);
  });
});
