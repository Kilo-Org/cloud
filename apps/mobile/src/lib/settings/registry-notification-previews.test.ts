import { NOTIFICATION_PREVIEW_MODES } from '@kilocode/notifications';
import { type MobileRouter } from '@kilocode/trpc/mobile';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { Effect, Result } from 'effect';
import { expect, it, vi } from 'vitest';

import { queryClient } from '@/lib/query-client';
import { trpcClient } from '@/lib/trpc';

import type * as ConfirmModule from './confirm';
import { settingsService } from './registry';

const { confirmSettingChange, stored, notificationQuery, notificationMutate } = vi.hoisted(() => {
  const state = { notificationPreviews: 'full' };
  return {
    confirmSettingChange: vi.fn<(summary: string) => Effect.Effect<boolean>>(),
    stored: state,
    notificationQuery: vi.fn(() => Promise.resolve({ ...state })),
    notificationMutate: vi.fn((patch: Partial<typeof state>) => {
      Object.assign(state, patch);
      return Promise.resolve();
    }),
  };
});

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
    [Symbol.for('trpc_untypedClient')]: {
      query: notificationQuery,
      mutate: notificationMutate,
    },
    user: {
      getNotificationPreferences: { query: notificationQuery },
      setNotificationPreferences: { mutate: notificationMutate },
    },
  },
}));
vi.mock('@/lib/query-client', () => ({
  queryClient: queryClientMock,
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

it('reads and invalidates through the generated notification-preferences query options', async () => {
  const generatedOptions = createTRPCOptionsProxy<MobileRouter>({
    client: trpcClient,
    queryClient,
  }).user.getNotificationPreferences.queryOptions();
  const { queryFn: _generatedQueryFn, ...generatedReadOptions } = generatedOptions;
  stored.notificationPreviews = 'full';
  confirmSettingChange.mockReturnValue(Effect.succeed(true));
  queryClientMock.query.mockClear();
  queryClientMock.invalidateQueries.mockClear();

  await expect(read()).resolves.toBe('full');
  expect(queryClientMock.query).toHaveBeenCalledWith({
    ...generatedReadOptions,
    queryFn: expect.any(Function),
    staleTime: 'static',
  });

  await Effect.runPromise(write('full'));
  expect(queryClientMock.invalidateQueries).toHaveBeenCalledWith({
    queryKey: generatedOptions.queryKey,
  });
});
