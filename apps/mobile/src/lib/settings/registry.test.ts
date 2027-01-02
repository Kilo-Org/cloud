import { hashKey } from '@tanstack/react-query';
import { Effect, Result } from 'effect';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  appearance,
  applyLanguagePreference,
  confirmSettingChange,
  notificationMutation,
  queryClientMock,
  resetSettingsTestMocks,
} from './settings-test-helpers';
import {
  getCondenseToolCalls,
  setCondenseToolCalls,
} from '@/lib/hooks/use-condense-tool-calls-preference';
import { setLanguagePreferenceAsync } from '@/lib/hooks/use-language-preference';
import { getLiveActivityEnabled } from '@/lib/hooks/use-live-activity-preference';
import { setDefaultModelForContext } from '@/lib/hooks/use-persisted-agent-model';
import { setThemePreference, THEME_PREFERENCES } from '@/lib/hooks/use-theme-preference';
import { setTrustedHosts } from '@/lib/hooks/use-trusted-hosts';

import { i18n } from '@/i18n';
import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import { AccountChangedError } from '@/lib/hooks/account-save-chain';
import {
  isLatestMutationGeneration,
  nextMutationGeneration,
} from '@/lib/hooks/mutation-generations';
import { runNotificationPreferencesWrite } from '@/lib/hooks/notification-preferences-write';

import { NOTIFICATION_PREFERENCES_QUERY_KEY, updateNotificationPreferences } from './bindings';
import { GUARDED_CHANGES, guardedChangeFor } from './confirm';
import { APP_SETTINGS, settingNamed, settingsService } from './registry';

beforeEach(resetSettingsTestMocks);

const answer = (confirmed: boolean) => {
  confirmSettingChange.mockReset();
  confirmSettingChange.mockReturnValue(Effect.succeed(confirmed));
};

describe('APP_SETTINGS', () => {
  it('describes every setting with a name, a kind and a description', () => {
    expect(APP_SETTINGS.length).toBeGreaterThan(0);
    for (const setting of APP_SETTINGS) {
      expect(setting.name).not.toBe('');
      expect(setting.description).not.toBe('');
      if (setting.kind === 'enum') {
        expect(setting.options ?? []).not.toHaveLength(0);
      }
    }
    expect(settingNamed('liveActivity')?.kind).toBe('boolean');
  });

  it('carries the destructive flag on the trusted-host list only', () => {
    const destructive = APP_SETTINGS.filter(setting => setting.destructive === true);
    expect(destructive.map(setting => setting.name)).toEqual(['trustedHosts']);
  });

  it('resolves a setting by name and nothing for an unknown one', () => {
    expect(settingNamed('theme')?.kind).toBe('enum');
    expect(settingNamed('nope')).toBeUndefined();
  });

  it('offers the theme options from the canonical preference list in order', () => {
    const theme = settingNamed('theme');
    expect(theme?.kind === 'enum' ? theme.options : undefined).toEqual(['system', 'light', 'dark']);
    expect(THEME_PREFERENCES).toEqual(['system', 'light', 'dark']);
  });
});

describe('settingsService one source of truth', () => {
  it('exposes the descriptors the tool lists', () => {
    expect(settingsService().settings).toBe(APP_SETTINGS);
  });

  it('reads the theme and boolean a manual setter wrote', () => {
    setThemePreference('dark');
    expect(Effect.runSync(settingsService().read('theme'))).toBe('dark');

    setThemePreference('light');
    expect(Effect.runSync(settingsService().read('theme'))).toBe('light');

    setCondenseToolCalls(true);
    expect(Effect.runSync(settingsService().read('condenseToolCalls'))).toBe(true);

    setCondenseToolCalls(false);
    expect(Effect.runSync(settingsService().read('condenseToolCalls'))).toBe(false);
  });

  it('writes the live activity toggle into the store the manual screen reads', () => {
    const report = Effect.runSync(settingsService().write('liveActivity', false));
    expect(report).toContain('liveActivity');
    expect(report).toContain('false');
    expect(getLiveActivityEnabled()).toBe(false);
    expect(Effect.runSync(settingsService().read('liveActivity'))).toBe(false);

    const on = Effect.runSync(settingsService().write('liveActivity', true));
    expect(on).toContain('liveActivity');
    expect(on).toContain('true');
    expect(getLiveActivityEnabled()).toBe(true);
    expect(Effect.runSync(settingsService().read('liveActivity'))).toBe(true);

    const refused = Effect.runSync(Effect.result(settingsService().write('liveActivity', 'yes')));
    expect(Result.isFailure(refused)).toBe(true);
  });

  it('reads the language a manual setter wrote', async () => {
    await expect(setLanguagePreferenceAsync('fr')).resolves.toBe(true);
    expect(Effect.runSync(settingsService().read('language'))).toBe('fr');
  });

  it('reads the model default of the context the service was built for', () => {
    setDefaultModelForContext('org_1', { model: 'anthropic/claude', variant: 'thinking' });

    const forOrg = settingsService('org_1');
    expect(Effect.runSync(forOrg.read('defaultModel'))).toBe('anthropic/claude');
    expect(Effect.runSync(forOrg.read('defaultVariant'))).toBe('thinking');

    // Another context is untouched: the model default is per organization.
    expect(Effect.runSync(settingsService().read('defaultModel'))).toBe('');
    expect(Effect.runSync(settingsService().read('defaultVariant'))).toBe('');
  });

  it('reads the trusted hosts a manual setter wrote', async () => {
    await setTrustedHosts(['github.com']);
    expect(Effect.runSync(settingsService().read('trustedHosts'))).toEqual(['github.com']);
  });

  it('loads notification preferences before reporting their current values', async () => {
    expect(await Effect.runPromise(settingsService().read('notifications.agentAttention'))).toBe(
      false
    );
    expect(await Effect.runPromise(settingsService().read('notifications.previews'))).toBe('full');
    expect(notificationMutation.query).toHaveBeenCalled();
  });

  it('writes through the store a manual reader then sees', () => {
    const report = Effect.runSync(settingsService().write('condenseToolCalls', true));
    expect(report).toContain('condenseToolCalls');
    expect(report).toContain('true');
    expect(getCondenseToolCalls()).toBe(true);
    expect(Effect.runSync(settingsService().read('condenseToolCalls'))).toBe(true);

    const theme = Effect.runSync(settingsService().write('theme', 'dark'));
    expect(theme).toContain('theme');
    expect(theme).toContain('dark');
    expect(appearance.setColorScheme).toHaveBeenCalledWith('dark');
    expect(Effect.runSync(settingsService().read('theme'))).toBe('dark');
  });

  it('rejects an unknown setting name on read and on write', () => {
    const read = Effect.runSync(Effect.result(settingsService().read('nope')));
    expect(Result.isFailure(read)).toBe(true);
    if (Result.isFailure(read)) {
      expect(String(read.failure.cause)).toContain('Unknown setting');
    }

    const write = Effect.runSync(Effect.result(settingsService().write('nope', 'true')));
    expect(Result.isFailure(write)).toBe(true);
  });

  it.each([
    ['theme', 'purple'],
    ['condenseToolCalls', 'yes'],
    ['trustedHosts', 'github.com'],
  ] as const)('rejects %s = %j, which does not match the setting kind', (name, value) => {
    const result = Effect.runSync(Effect.result(settingsService().write(name, value)));
    expect(Result.isFailure(result)).toBe(true);
  });

  it('reports what changed on every boolean write', () => {
    for (const name of ['hideThinking', 'keepScreenOn', 'liveActivity', 'hideBalance']) {
      const report = Effect.runSync(settingsService().write(name, false));
      expect(report).toContain(name);
      expect(report).toContain('false');
    }
  });
});

/** Every case comes from the guarded table, so a name added there is covered here too. */
describe('guarded settings ask the person first', () => {
  const guarded = (name: string) => {
    const found = guardedChangeFor(name);
    if (found === undefined) {
      throw new Error(`${name} is not a guarded setting`);
    }
    return found;
  };
  const read = (name: string) => Effect.runPromise(settingsService().read(name));

  it.each(GUARDED_CHANGES.map(change => [change.name, change.direction === 'on'] as const))(
    'asks before writing the guarded direction of %s, and honours the answer',
    async (name, guardedValue) => {
      // The unguarded direction writes at once, without asking.
      answer(true);
      const flipped = await Effect.runPromise(settingsService().write(name, !guardedValue));

      expect(confirmSettingChange).not.toHaveBeenCalled();
      expect(flipped).toContain(String(!guardedValue));
      expect(await read(name)).toBe(!guardedValue);

      // The guarded direction asks, and the confirmed answer writes it.
      const report = await Effect.runPromise(settingsService().write(name, guardedValue));

      expect(confirmSettingChange).toHaveBeenCalledTimes(1);
      expect(confirmSettingChange.mock.calls[0]?.[0]).toBe(
        `${i18n.t(guarded(name).summaryKey)} (${name} = ${String(guardedValue)})`
      );
      expect(report).toContain(name);
      expect(await read(name)).toBe(guardedValue);

      // Back to the unguarded value so a refused write would show in the read.
      await Effect.runPromise(settingsService().write(name, !guardedValue));

      expect(await read(name)).toBe(!guardedValue);

      // A refused answer leaves the setting where it was.
      answer(false);
      notificationMutation.mutate.mockClear();

      const refused = await Effect.runPromise(
        Effect.result(settingsService().write(name, guardedValue))
      );

      expect(Result.isFailure(refused)).toBe(true);
      if (Result.isFailure(refused)) {
        expect(String(refused.failure.cause)).toContain('did not confirm');
      }
      expect(await read(name)).toBe(!guardedValue);
      if (name.startsWith('notifications.')) {
        expect(notificationMutation.mutate).not.toHaveBeenCalled();
      }
    }
  );

  it.each([
    ['gatewayTranscription', 'preferences.gatewayTranscriptionSubtitle'],
    ['toolSummaryTranslation', 'preferences.toolSummaryTranslationSubtitle'],
  ] as const)(
    'requires confirmation to enable %s and writes disabling without prompting',
    async (name, summaryKey) => {
      answer(true);
      await Effect.runPromise(settingsService().write(name, false));
      expect(confirmSettingChange).not.toHaveBeenCalled();
      expect(await read(name)).toBe(false);

      // Enabling asks first; declining leaves the opt-in off.
      answer(false);
      const refused = await Effect.runPromise(Effect.result(settingsService().write(name, true)));
      expect(Result.isFailure(refused)).toBe(true);
      expect(confirmSettingChange).toHaveBeenCalledTimes(1);
      expect(confirmSettingChange.mock.calls[0]?.[0]).toBe(
        `${i18n.t(summaryKey)} (${name} = true)`
      );
      expect(await read(name)).toBe(false);

      // Confirming enables the preference.
      answer(true);
      const report = await Effect.runPromise(settingsService().write(name, true));
      expect(confirmSettingChange).toHaveBeenCalledTimes(1);
      expect(confirmSettingChange.mock.calls[0]?.[0]).toBe(
        `${i18n.t(summaryKey)} (${name} = true)`
      );
      expect(report).toContain(name);
      expect(await read(name)).toBe(true);

      // Disabling writes at once and restores the default-off state.
      await Effect.runPromise(settingsService().write(name, false));
      expect(confirmSettingChange).toHaveBeenCalledTimes(1);
      expect(await read(name)).toBe(false);
    }
  );

  it('turns an alert channel back on through the mutation', async () => {
    answer(true);

    await Effect.runPromise(settingsService().write('notifications.spendAlerts', true));

    expect(confirmSettingChange).not.toHaveBeenCalled();
    expect(notificationMutation.mutate).toHaveBeenCalledWith({ spendAlerts: true });
    expect(notificationMutation.mutate).toHaveBeenCalledTimes(1);
  });
});

describe('notification preference cache writes', () => {
  it('updates the shared cache from the mutation response without refetching', async () => {
    await expect(
      Effect.runPromise(settingsService().read('notifications.agentAttention'))
    ).resolves.toBe(false);
    notificationMutation.query.mockClear();
    queryClientMock.invalidateQueries.mockClear();
    notificationMutation.mutate.mockClear();

    const report = await Effect.runPromise(
      settingsService().write('notifications.sessionStatus', false)
    );

    expect(report).toBe('notifications.sessionStatus set to false');
    expect(notificationMutation.mutate).toHaveBeenCalledWith({ sessionStatus: false });
    expect(queryClientMock.invalidateQueries).not.toHaveBeenCalled();
    expect(notificationMutation.query).not.toHaveBeenCalled();

    expect(queryClientMock.getQueryData(NOTIFICATION_PREFERENCES_QUERY_KEY)).toMatchObject({
      sessionStatus: false,
      // Capabilities come only from the query, so the mutation response keeps them.
      capabilities: { pushEnabled: true, liveActivity: true },
    });

    await expect(
      Effect.runPromise(settingsService().read('notifications.sessionStatus'))
    ).resolves.toBe(false);
    expect(notificationMutation.query).not.toHaveBeenCalled();
  });

  it('merges every field from the returned preference row, not only the sent patch', async () => {
    await Effect.runPromise(settingsService().read('notifications.agentAttention'));
    notificationMutation.mutate.mockResolvedValueOnce({
      agentAttention: false,
      agentUpdates: true,
      sessionStatus: true,
      balanceAlerts: false,
      securityFindings: true,
      spendAlerts: true,
      agentPushEnabled: true,
      notificationPreviews: 'generic',
    });

    await Effect.runPromise(settingsService().write('notifications.sessionStatus', true));

    expect(queryClientMock.getQueryData(NOTIFICATION_PREFERENCES_QUERY_KEY)).toMatchObject({
      sessionStatus: true,
      balanceAlerts: false,
      notificationPreviews: 'generic',
      capabilities: { pushEnabled: true, liveActivity: true },
    });
  });

  it('invalidates instead of writing when no notification preferences are cached', async () => {
    queryClientMock.invalidateQueries.mockClear();

    await Effect.runPromise(settingsService().write('notifications.agentAttention', false));

    expect(queryClientMock.getQueryData(NOTIFICATION_PREFERENCES_QUERY_KEY)).toBeUndefined();
    expect(queryClientMock.setQueryData).not.toHaveBeenCalled();
    expect(queryClientMock.invalidateQueries).toHaveBeenCalledWith({
      queryKey: NOTIFICATION_PREFERENCES_QUERY_KEY,
    });
  });

  it('does not publish a mutation response after the auth epoch changes', async () => {
    await Effect.runPromise(settingsService().read('notifications.sessionStatus'));
    queryClientMock.setQueryData.mockClear();
    queryClientMock.invalidateQueries.mockClear();
    const deferred = Promise.withResolvers<Record<string, unknown>>();
    notificationMutation.mutate.mockImplementationOnce(() => deferred.promise);

    const pending = Effect.runPromise(
      settingsService().write('notifications.sessionStatus', false)
    );
    await vi.waitFor(() => {
      expect(notificationMutation.mutate).toHaveBeenCalled();
    });
    bumpAuthEpoch();
    deferred.resolve({ ...(await notificationMutation.query()), sessionStatus: false });
    await pending;

    expect(queryClientMock.getQueryData(NOTIFICATION_PREFERENCES_QUERY_KEY)).toMatchObject({
      sessionStatus: true,
    });
    expect(queryClientMock.setQueryData).not.toHaveBeenCalled();
    expect(queryClientMock.invalidateQueries).not.toHaveBeenCalled();
  });

  it('does not publish a mutation response while sign-out is active', async () => {
    await Effect.runPromise(settingsService().read('notifications.sessionStatus'));
    queryClientMock.setQueryData.mockClear();
    queryClientMock.invalidateQueries.mockClear();
    const deferred = Promise.withResolvers<Record<string, unknown>>();
    notificationMutation.mutate.mockImplementationOnce(() => deferred.promise);

    const pending = Effect.runPromise(
      settingsService().write('notifications.sessionStatus', false)
    );
    await vi.waitFor(() => {
      expect(notificationMutation.mutate).toHaveBeenCalled();
    });
    setSignOutActive(true);
    try {
      deferred.resolve({ ...(await notificationMutation.query()), sessionStatus: false });
      await pending;
    } finally {
      setSignOutActive(false);
    }

    expect(queryClientMock.getQueryData(NOTIFICATION_PREFERENCES_QUERY_KEY)).toMatchObject({
      sessionStatus: true,
    });
    expect(queryClientMock.setQueryData).not.toHaveBeenCalled();
    expect(queryClientMock.invalidateQueries).not.toHaveBeenCalled();
  });

  it('serializes concurrent writes so a later mutation waits for the in-flight one', async () => {
    await Effect.runPromise(settingsService().read('notifications.agentAttention'));
    const deferred = Promise.withResolvers<Record<string, unknown>>();
    notificationMutation.mutate.mockImplementationOnce(() => deferred.promise);

    const first = Effect.runPromise(settingsService().write('notifications.previews', 'full'));
    await vi.waitFor(() => {
      expect(notificationMutation.mutate).toHaveBeenCalledTimes(1);
    });
    const second = Effect.runPromise(settingsService().write('notifications.previews', 'generic'));
    await Promise.resolve();
    expect(notificationMutation.mutate).toHaveBeenCalledTimes(1);

    deferred.resolve({
      agentAttention: false,
      agentUpdates: true,
      sessionStatus: true,
      balanceAlerts: true,
      securityFindings: true,
      spendAlerts: true,
      agentPushEnabled: true,
      notificationPreviews: 'full',
    });
    await first;
    await second;

    expect(notificationMutation.mutate).toHaveBeenCalledTimes(2);
    expect(notificationMutation.mutate).toHaveBeenNthCalledWith(1, {
      notificationPreviews: 'full',
    });
    expect(notificationMutation.mutate).toHaveBeenNthCalledWith(2, {
      notificationPreviews: 'generic',
    });
    expect(queryClientMock.getQueryData(NOTIFICATION_PREFERENCES_QUERY_KEY)).toMatchObject({
      notificationPreviews: 'generic',
    });
  });

  it('serializes a screen-style write behind a settings write on the shared queue', async () => {
    await Effect.runPromise(settingsService().read('notifications.agentAttention'));
    const deferred = Promise.withResolvers<Record<string, unknown>>();
    notificationMutation.mutate.mockImplementationOnce(() => deferred.promise);

    const settingsWrite = updateNotificationPreferences({ notificationPreviews: 'full' });
    await vi.waitFor(() => {
      expect(notificationMutation.mutate).toHaveBeenCalledTimes(1);
    });
    let screenGeneration = 0;
    const screenWrite = runNotificationPreferencesWrite(
      NOTIFICATION_PREFERENCES_QUERY_KEY,
      stamp => {
        screenGeneration = stamp.generation;
        return notificationMutation.mutate({ notificationPreviews: 'generic' });
      }
    );
    await Promise.resolve();
    expect(notificationMutation.mutate).toHaveBeenCalledTimes(1);

    deferred.resolve({
      agentAttention: false,
      agentUpdates: true,
      sessionStatus: true,
      balanceAlerts: true,
      securityFindings: true,
      spendAlerts: true,
      agentPushEnabled: true,
      notificationPreviews: 'full',
    });
    await Promise.all([settingsWrite, screenWrite]);

    expect(notificationMutation.mutate).toHaveBeenNthCalledWith(2, {
      notificationPreviews: 'generic',
    });
    expect(
      isLatestMutationGeneration(hashKey(NOTIFICATION_PREFERENCES_QUERY_KEY), screenGeneration)
    ).toBe(true);
  });

  it('invalidates when another writer advances the generation while a write is in flight', async () => {
    await Effect.runPromise(settingsService().read('notifications.agentAttention'));
    const deferred = Promise.withResolvers<Record<string, unknown>>();
    notificationMutation.mutate.mockImplementationOnce(() => deferred.promise);

    const pending = Effect.runPromise(settingsService().write('notifications.previews', 'full'));
    await vi.waitFor(() => {
      expect(notificationMutation.mutate).toHaveBeenCalledTimes(1);
    });
    nextMutationGeneration(hashKey(NOTIFICATION_PREFERENCES_QUERY_KEY));
    queryClientMock.invalidateQueries.mockClear();
    queryClientMock.setQueryData.mockClear();

    deferred.resolve({
      agentAttention: false,
      agentUpdates: true,
      sessionStatus: true,
      balanceAlerts: true,
      securityFindings: true,
      spendAlerts: true,
      agentPushEnabled: true,
      notificationPreviews: 'full',
    });
    await pending;

    expect(queryClientMock.invalidateQueries).toHaveBeenCalledWith({
      queryKey: NOTIFICATION_PREFERENCES_QUERY_KEY,
    });
    expect(queryClientMock.setQueryData).not.toHaveBeenCalled();
  });

  it('keeps queued writes running after an earlier write fails', async () => {
    await Effect.runPromise(settingsService().read('notifications.agentAttention'));
    notificationMutation.mutate.mockRejectedValueOnce(new Error('network unreachable'));

    const first = Effect.runPromise(
      Effect.result(settingsService().write('notifications.sessionStatus', false))
    );
    const second = Effect.runPromise(settingsService().write('notifications.previews', 'generic'));

    const [firstResult] = await Promise.all([first, second]);

    expect(Result.isFailure(firstResult)).toBe(true);
    expect(notificationMutation.mutate).toHaveBeenCalledTimes(2);
    expect(queryClientMock.getQueryData(NOTIFICATION_PREFERENCES_QUERY_KEY)).toMatchObject({
      notificationPreviews: 'generic',
    });
  });

  it('rejects a queued write without sending it after the auth epoch changes', async () => {
    await Effect.runPromise(settingsService().read('notifications.agentAttention'));
    const deferred = Promise.withResolvers<Record<string, unknown>>();
    notificationMutation.mutate.mockImplementationOnce(() => deferred.promise);

    const pending = Effect.runPromise(
      settingsService().write('notifications.sessionStatus', false)
    );
    await vi.waitFor(() => {
      expect(notificationMutation.mutate).toHaveBeenCalledTimes(1);
    });
    const queued = updateNotificationPreferences({ notificationPreviews: 'generic' });
    bumpAuthEpoch();
    deferred.resolve({
      agentAttention: false,
      agentUpdates: true,
      sessionStatus: false,
      balanceAlerts: true,
      securityFindings: true,
      spendAlerts: true,
      agentPushEnabled: true,
      notificationPreviews: 'full',
    });

    await pending;
    await expect(queued).rejects.toBeInstanceOf(AccountChangedError);
    expect(notificationMutation.mutate).toHaveBeenCalledTimes(1);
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
