import { NOTIFICATION_PREVIEW_MODES } from '@kilocode/notifications';
import { Effect, Result } from 'effect';
import { expect, it, vi } from 'vitest';

import type * as ConfirmModule from './confirm';
import { settingsService } from './registry';

const { confirmSettingChange, stored } = vi.hoisted(() => ({
  confirmSettingChange: vi.fn<(summary: string) => Effect.Effect<boolean>>(),
  stored: { notificationPreviews: 'full' },
}));

vi.mock('@/lib/settings/confirm', async importOriginal => ({
  ...(await importOriginal<typeof ConfirmModule>()),
  confirmSettingChange,
}));
vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn().mockResolvedValue(null),
  setItemAsync: vi.fn().mockResolvedValue(undefined),
  deleteItemAsync: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@sentry/react-native', () => ({ captureException: vi.fn() }));
vi.mock('sonner-native', () => ({ toast: { error: vi.fn() } }));
vi.mock('react-native', () => ({ Appearance: { setColorScheme: vi.fn() } }));
vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-US' }] }));
vi.mock('@/i18n/apply-language', () => ({ applyLanguagePreference: vi.fn() }));
// A write lands in `stored`, so a read after it proves the value moved.
vi.mock('@/lib/trpc', () => ({
  trpcClient: {
    user: {
      getNotificationPreferences: { query: () => Promise.resolve({ ...stored }) },
      setNotificationPreferences: {
        mutate: (patch: Partial<typeof stored>) => {
          Object.assign(stored, patch);
          return Promise.resolve();
        },
      },
    },
  },
}));
vi.mock('@/lib/query-client', () => ({
  queryClient: {
    getQueryData: vi.fn(),
    query: async ({ queryFn }: { queryFn: () => Promise<unknown> }) => {
      const result = await queryFn();
      return result;
    },
    invalidateQueries: vi.fn().mockResolvedValue(undefined),
  },
}));

const NAME = 'notifications.previews';
const read = () => Effect.runPromise(settingsService().read(NAME));
const write = (value: string) => settingsService().write(NAME, value);

it('asks before it shows full notification previews, and never before it hides them', async () => {
  confirmSettingChange.mockReturnValue(Effect.succeed(false));
  const hidden = NOTIFICATION_PREVIEW_MODES.find(mode => mode !== 'full') ?? '';
  await Effect.runPromise(write(hidden));
  expect(confirmSettingChange).not.toHaveBeenCalled();
  await expect(read()).resolves.toBe(hidden);

  const refused = await Effect.runPromise(Effect.result(write('full')));
  expect(Result.isFailure(refused)).toBe(true);
  expect(confirmSettingChange).toHaveBeenCalledTimes(1);
  await expect(read()).resolves.toBe(hidden);

  confirmSettingChange.mockReturnValue(Effect.succeed(true));
  await Effect.runPromise(write('full'));
  await expect(read()).resolves.toBe('full');
});
