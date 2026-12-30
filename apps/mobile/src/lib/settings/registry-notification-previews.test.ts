import { NOTIFICATION_PREVIEW_MODES } from '@kilocode/notifications';
import { type MobileRouter } from '@kilocode/trpc/mobile';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { Effect, Result } from 'effect';
import { beforeEach, expect, it, vi } from 'vitest';

import { queryClient } from '@/lib/query-client';
import { trpcClient } from '@/lib/trpc';

import type * as ConfirmModule from './confirm';
import { settingsService } from './registry';

const { confirmSettingChange, stored, notificationQuery, notificationMutate } = vi.hoisted(() => {
  const state = {
    agentAttention: true,
    agentUpdates: true,
    sessionStatus: true,
    balanceAlerts: true,
    securityFindings: true,
    spendAlerts: true,
    agentPushEnabled: true,
    notificationPreviews: 'full' as string,
    capabilities: { pushEnabled: true, liveActivity: true },
  };
  return {
    confirmSettingChange: vi.fn<(summary: string) => Effect.Effect<boolean>>(),
    stored: state,
    notificationQuery: vi.fn(() => Promise.resolve({ ...state })),
    notificationMutate: vi.fn((patch: Partial<typeof state>) => {
      Object.assign(state, patch);
      // The mutation returns the full preference row, without capabilities.
      const { capabilities: _capabilities, ...row } = state;
      return Promise.resolve({ ...row });
    }),
  };
});

const queryClientMock = vi.hoisted(() => {
  const cache = new Map<string, unknown>();
  const keyOf = (key: unknown) => JSON.stringify(key);
  const getQueryData = vi.fn((key: unknown) => cache.get(keyOf(key)));
  const setQueryData = vi.fn((key: unknown, updater: unknown) => {
    const previous = cache.get(keyOf(key));
    const next =
      typeof updater === 'function' ? (updater as (value: unknown) => unknown)(previous) : updater;
    cache.set(keyOf(key), next);
    return next;
  });
  const query = vi.fn(
    async ({
      queryFn,
      queryKey,
    }: {
      queryFn: (context: { queryKey: unknown }) => Promise<unknown>;
      queryKey: unknown;
    }) => {
      const key = keyOf(queryKey);
      if (cache.has(key)) {
        return cache.get(key);
      }
      const result = await queryFn({ queryKey });
      cache.set(key, result);
      return result;
    }
  );
  const invalidateQueries = vi.fn().mockResolvedValue(undefined);
  return { cache, getQueryData, query, invalidateQueries, setQueryData };
});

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

beforeEach(() => {
  stored.notificationPreviews = 'full';
  confirmSettingChange.mockReset();
  confirmSettingChange.mockReturnValue(Effect.succeed(true));
  notificationQuery.mockClear();
  notificationMutate.mockClear();
  queryClientMock.cache.clear();
  queryClientMock.getQueryData.mockClear();
  queryClientMock.setQueryData.mockClear();
  queryClientMock.query.mockClear();
  queryClientMock.invalidateQueries.mockClear();
});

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

it('reads through the generated notification-preferences query options', async () => {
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
});

it('updates the cached previews from the mutation response without refetching', async () => {
  const generatedOptions = createTRPCOptionsProxy<MobileRouter>({
    client: trpcClient,
    queryClient,
  }).user.getNotificationPreferences.queryOptions();
  stored.notificationPreviews = 'full';
  confirmSettingChange.mockReturnValue(Effect.succeed(true));
  await expect(read()).resolves.toBe('full');
  notificationQuery.mockClear();
  notificationMutate.mockClear();
  queryClientMock.invalidateQueries.mockClear();

  await expect(Effect.runPromise(write('generic'))).resolves.toBe(
    'notifications.previews set to generic'
  );

  expect(notificationMutate).toHaveBeenCalledWith({ notificationPreviews: 'generic' });
  expect(queryClientMock.invalidateQueries).not.toHaveBeenCalled();
  expect(queryClientMock.setQueryData).toHaveBeenCalledWith(
    generatedOptions.queryKey,
    expect.objectContaining({
      notificationPreviews: 'generic',
      capabilities: { pushEnabled: true, liveActivity: true },
    })
  );
  await expect(read()).resolves.toBe('generic');
  expect(notificationQuery).not.toHaveBeenCalled();
});

it('invalidates when previews are written with no cached preferences', async () => {
  const generatedOptions = createTRPCOptionsProxy<MobileRouter>({
    client: trpcClient,
    queryClient,
  }).user.getNotificationPreferences.queryOptions();
  stored.notificationPreviews = 'full';
  confirmSettingChange.mockReturnValue(Effect.succeed(true));
  queryClientMock.invalidateQueries.mockClear();
  queryClientMock.setQueryData.mockClear();

  await Effect.runPromise(write('generic'));

  expect(queryClientMock.setQueryData).not.toHaveBeenCalled();
  expect(queryClientMock.invalidateQueries).toHaveBeenCalledWith({
    queryKey: generatedOptions.queryKey,
  });
});
