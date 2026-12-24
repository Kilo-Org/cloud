import { Effect, Result } from 'effect';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { setLanguagePreferenceAsync } from '@/lib/hooks/use-language-preference';

import { settingsService } from './registry';

const secureStore = vi.hoisted(() => ({
  getItemAsync: vi.fn().mockResolvedValue(null),
  setItemAsync: vi.fn().mockResolvedValue(undefined),
  deleteItemAsync: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('expo-secure-store', () => secureStore);

vi.mock('@sentry/react-native', () => ({ captureException: vi.fn() }));
vi.mock('sonner-native', () => ({ toast: { error: vi.fn() } }));

const appearance = vi.hoisted(() => ({ setColorScheme: vi.fn() }));
vi.mock('react-native', () => ({ Appearance: appearance }));

vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-US' }] }));

// The language write runs the manual picker's apply path, which touches the
// native i18n instance, Expo's reload and the device stores. This suite proves
// the catalog delegates to it and reports its outcome, so the path is stubbed
// here and its own behaviour is covered by the language-picker suite.
const applyLanguagePreference = vi.hoisted(() =>
  vi.fn<(preference: string, resolved: string) => Promise<{ kind: string }>>()
);
vi.mock('@/i18n/apply-language', () => ({ applyLanguagePreference }));

vi.mock('@/lib/trpc', () => ({
  trpcClient: {
    user: {
      getNotificationPreferences: { query: vi.fn(() => Promise.resolve({})) },
      setNotificationPreferences: { mutate: vi.fn(() => Promise.resolve()) },
    },
  },
}));

const queryClientMock = vi.hoisted(() => ({
  getQueryData: vi.fn(),
  query: vi.fn(({ queryFn }: { queryFn: () => Promise<unknown> }) => queryFn()),
  invalidateQueries: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/lib/query-client', () => ({ queryClient: queryClientMock }));

beforeEach(() => {
  secureStore.getItemAsync.mockClear();
  secureStore.setItemAsync.mockClear();
  appearance.setColorScheme.mockClear();
});

describe('language settings', () => {
  it('reads the language a manual setter wrote', async () => {
    await expect(setLanguagePreferenceAsync('fr')).resolves.toBe(true);
    expect(Effect.runSync(settingsService().read('language'))).toBe('fr');
  });
});

describe('the language write applies the change', () => {
  beforeEach(() => {
    applyLanguagePreference.mockReset();
    applyLanguagePreference.mockResolvedValue({ kind: 'applied-ltr' });
  });

  it('applies an LTR language through the manual picker path and reports it', async () => {
    const report = await Effect.runPromise(settingsService().write('language', 'es'));

    expect(applyLanguagePreference).toHaveBeenCalledWith('es', 'es');
    expect(report).toBe('language set to es');
  });

  it('resolves "device" to the device language before applying it', async () => {
    const report = await Effect.runPromise(settingsService().write('language', 'device'));

    expect(applyLanguagePreference).toHaveBeenCalledWith('device', 'en');
    expect(report).toBe('language set to device');
  });

  it('reports a direction change that restarts the app as applied', async () => {
    applyLanguagePreference.mockResolvedValue({ kind: 'restarting-rtl' });

    await expect(Effect.runPromise(settingsService().write('language', 'ar'))).resolves.toBe(
      'language set to ar'
    );
  });

  it.each([
    ['persist-failed', 'could not be saved'],
    ['reload-failed', 'could not restart'],
    ['restart-skipped', 'could not prepare the restart'],
    ['catalog-failed', 'catalog could not be loaded'],
  ])('refuses to claim success when the apply fails (%s)', async (kind, fragment) => {
    applyLanguagePreference.mockResolvedValue({ kind });

    const refused = await Effect.runPromise(
      Effect.result(settingsService().write('language', 'es'))
    );

    expect(Result.isFailure(refused)).toBe(true);
    if (Result.isFailure(refused)) {
      expect(String(refused.failure.cause)).toContain(fragment);
    }
  });
});
