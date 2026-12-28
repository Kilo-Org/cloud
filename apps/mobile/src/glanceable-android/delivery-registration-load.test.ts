import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  delivery: {
    registerScopeTokens: vi.fn(),
    registerTokens: vi.fn(),
    cleanupTokens: vi.fn(),
    unregisterTokens: vi.fn(() => Promise.resolve({ ok: true, tokens: [] })),
  },
}));

// The Android headless paths load the sink without mounting the root layout;
// loading the sink module must install the real delivery rather than leave the
// no-op one in place.
vi.mock('@/lib/glanceable/delivery-registration', async () => {
  const { setGlanceableDelivery } = await import('@/lib/glanceable/sink-registry');
  setGlanceableDelivery(mocks.delivery);
  return {};
});
vi.mock('expo-localization', () => ({
  getLocales: () => [{ languageTag: 'en-US' }],
  getCalendars: () => [{ uses24hourClock: false }],
}));
vi.mock('expo', () => ({ requireOptionalNativeModule: () => null }));
vi.mock('react-native', () => ({
  Alert: { alert: vi.fn() },
  Linking: { openSettings: vi.fn() },
}));
vi.mock('react-native-android-widget', () => ({
  FlexWidget: () => null,
  ImageWidget: () => null,
  OverlapWidget: () => null,
  TextWidget: () => null,
  requestWidgetUpdate: vi.fn(),
}));
vi.mock('@/lib/notifications', () => ({
  ensureAndroidNotificationChannels: vi.fn(() => Promise.resolve(true)),
}));

describe('Android sink delivery registration', () => {
  it('installs token delivery when the sink module loads', async () => {
    const { getGlanceableDelivery } = await import('@/lib/glanceable/sink-registry');
    expect(getGlanceableDelivery()).not.toBe(mocks.delivery);

    await import('./android-sink');

    expect(getGlanceableDelivery()).toBe(mocks.delivery);
  });
});
