import { NOTIFICATION_PREVIEW_MODES } from '@kilocode/notifications';
import { type MobileRouter } from '@kilocode/trpc/mobile';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { Effect, Result } from 'effect';
import { beforeEach, expect, it } from 'vitest';

import {
  confirmSettingChange,
  notificationMutation,
  queryClientMock,
  resetSettingsTestMocks,
} from './settings-test-helpers';

import { queryClient } from '@/lib/query-client';
import { trpcClient } from '@/lib/trpc';

import { settingsService } from './registry';

const NAME = 'notifications.previews';
const read = () => Effect.runPromise(settingsService().read(NAME));
const write = (value: string) => settingsService().write(NAME, value);

beforeEach(resetSettingsTestMocks);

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
  confirmSettingChange.mockReturnValue(Effect.succeed(true));
  await expect(read()).resolves.toBe('full');
  notificationMutation.query.mockClear();
  notificationMutation.mutate.mockClear();
  queryClientMock.invalidateQueries.mockClear();

  await expect(Effect.runPromise(write('generic'))).resolves.toBe(
    'notifications.previews set to generic'
  );

  expect(notificationMutation.mutate).toHaveBeenCalledWith({ notificationPreviews: 'generic' });
  expect(queryClientMock.invalidateQueries).not.toHaveBeenCalled();
  expect(queryClientMock.setQueryData).toHaveBeenCalledWith(
    generatedOptions.queryKey,
    expect.objectContaining({
      notificationPreviews: 'generic',
      capabilities: { pushEnabled: true, liveActivity: true },
    })
  );
  await expect(read()).resolves.toBe('generic');
  expect(notificationMutation.query).not.toHaveBeenCalled();
});

it('invalidates when previews are written with no cached preferences', async () => {
  const generatedOptions = createTRPCOptionsProxy<MobileRouter>({
    client: trpcClient,
    queryClient,
  }).user.getNotificationPreferences.queryOptions();
  confirmSettingChange.mockReturnValue(Effect.succeed(true));
  queryClientMock.invalidateQueries.mockClear();
  queryClientMock.setQueryData.mockClear();

  await Effect.runPromise(write('generic'));

  expect(queryClientMock.setQueryData).not.toHaveBeenCalled();
  expect(queryClientMock.invalidateQueries).toHaveBeenCalledWith({
    queryKey: generatedOptions.queryKey,
  });
});
