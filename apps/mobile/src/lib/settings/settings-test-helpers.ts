import { Effect } from 'effect';
import { vi } from 'vitest';

import type * as ConfirmModule from './confirm';

// Shared mocks for the settings registry suites. The guarded settings reach a
// native confirm dialog; its summary comes from the real
// `guardedChangeSummary`, so the copy under test is the shipped copy and only
// the answer is stubbed per test.
const confirmSettingChange = vi.hoisted(() => vi.fn<(summary: string) => Effect.Effect<boolean>>());
vi.mock('@/lib/settings/confirm', async importOriginal => {
  const actual = await importOriginal<typeof ConfirmModule>();
  return { ...actual, confirmSettingChange };
});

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
// native i18n instance, Expo's reload and the device stores. The registry
// suites prove the catalog delegates to it and reports its outcome, so the
// path is stubbed here; its own behaviour is covered by the language-picker
// suite.
const applyLanguagePreference = vi.hoisted(() =>
  vi.fn<(preference: string, resolved: string) => Promise<{ kind: string }>>()
);
vi.mock('@/i18n/apply-language', () => ({ applyLanguagePreference }));

const notificationMutation = vi.hoisted(() => {
  const defaults = {
    agentAttention: false,
    agentUpdates: true,
    sessionStatus: true,
    balanceAlerts: true,
    securityFindings: true,
    spendAlerts: true,
    agentPushEnabled: true,
    notificationPreviews: 'full',
  };
  const stored: Record<string, unknown> = { ...defaults };
  const mutate = vi.fn((patch: Record<string, unknown>) => {
    Object.assign(stored, patch);
    return Promise.resolve();
  });
  const query = vi.fn(() => Promise.resolve({ ...stored }));
  return {
    // A write lands in this record, so a read after it proves the value moved.
    // The call history goes too, so each test's calls are its own.
    reset: () => {
      Object.assign(stored, defaults);
      mutate.mockClear();
      query.mockClear();
    },
    mutate,
    query,
  };
});
vi.mock('@/lib/trpc', () => ({
  trpcClient: {
    [Symbol.for('trpc_untypedClient')]: {
      query: notificationMutation.query,
      mutate: notificationMutation.mutate,
    },
    user: {
      getNotificationPreferences: { query: notificationMutation.query },
      setNotificationPreferences: { mutate: notificationMutation.mutate },
    },
  },
}));

const queryClientMock = vi.hoisted(() => ({
  getQueryData: vi.fn(),
  query: vi.fn(
    async ({
      queryFn,
      queryKey,
    }: {
      queryFn: (context: { queryKey: unknown }) => Promise<unknown>;
      queryKey: unknown;
    }) => {
      const result = await queryFn({ queryKey });
      return result;
    }
  ),
  invalidateQueries: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/lib/query-client', () => ({ queryClient: queryClientMock }));

export { appearance, applyLanguagePreference, confirmSettingChange, notificationMutation };

export function resetSettingsTestMocks(): void {
  secureStore.getItemAsync.mockClear();
  secureStore.setItemAsync.mockClear();
  appearance.setColorScheme.mockClear();
  confirmSettingChange.mockReset();
  confirmSettingChange.mockReturnValue(Effect.succeed(true));
  notificationMutation.reset();
}
