import { Effect, Result } from 'effect';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  appearance,
  applyLanguagePreference,
  confirmSettingChange,
  notificationMutation,
  resetSettingsTestMocks,
} from './settings-test-helpers';
import {
  getCondenseToolCalls,
  setCondenseToolCalls,
} from '@/lib/hooks/use-condense-tool-calls-preference';
import { setLanguagePreferenceAsync } from '@/lib/hooks/use-language-preference';
import { getLiveActivityEnabled } from '@/lib/hooks/use-live-activity-preference';
import { setDefaultModelForContext } from '@/lib/hooks/use-persisted-agent-model';
import { setThemePreference } from '@/lib/hooks/use-theme-preference';
import { setTrustedHosts } from '@/lib/hooks/use-trusted-hosts';

import { i18n } from '@/i18n';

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

  it('turns an alert channel back on through the mutation', async () => {
    answer(true);

    await Effect.runPromise(settingsService().write('notifications.spendAlerts', true));

    expect(confirmSettingChange).not.toHaveBeenCalled();
    expect(notificationMutation.mutate).toHaveBeenCalledWith({ spendAlerts: true });
    expect(notificationMutation.mutate).toHaveBeenCalledTimes(1);
  });
});

describe('agent writes to model and string settings', () => {
  const read = (name: string) => Effect.runSync(settingsService().read(name));
  const writeResult = (name: string, value: unknown) =>
    Effect.runSync(Effect.result(settingsService().write(name, value)));

  it.each([
    ['defaultModel', 'anthropic/claude-sonnet-4', 'openai/gpt-4o', 'common.model'],
    ['defaultVariant', 'high', 'low', 'common.model'],
    ['transcriptionModel', 'openai/whisper-1', 'groq/whisper-large-v3', 'transcriptionModel.title'],
    [
      'toolSummaryTranslationModel',
      'openai/gpt-4o-mini',
      'google/gemini-flash',
      'preferences.toolSummaryTranslation',
    ],
  ] as const)(
    'asks before writing %s and leaves it untouched when refused',
    (...[name, first, second, key]) => {
      answer(true);
      const accepted = writeResult(name, first);

      expect(Result.isSuccess(accepted)).toBe(true);
      expect(confirmSettingChange).toHaveBeenCalledTimes(1);
      expect(confirmSettingChange.mock.calls[0]?.[0]).toBe(`${i18n.t(key)} (${name} = ${first})`);
      expect(read(name)).toBe(first);

      answer(false);
      const refused = writeResult(name, second);

      expect(Result.isFailure(refused)).toBe(true);
      if (Result.isFailure(refused)) {
        expect(String(refused.failure.cause)).toContain('did not confirm');
      }
      expect(confirmSettingChange).toHaveBeenCalledTimes(1);
      expect(read(name)).toBe(first);
    }
  );

  it.each([
    ['defaultModel', 'Claude Opus 4'],
    ['defaultModel', 'bad\nid'],
    ['defaultModel', 'a'.repeat(129)],
    ['defaultVariant', 'high effort'],
    ['defaultVariant', 'a'.repeat(65)],
    ['transcriptionModel', 'Whisper Large'],
    ['transcriptionModel', 'a'.repeat(129)],
    ['toolSummaryTranslationModel', ''],
    ['toolSummaryTranslationModel', 'gpt 4o'],
    ['toolSummaryTranslationModel', 'a'.repeat(129)],
    ['voiceInputLanguage', 'en_US'],
    ['voiceInputLanguage', 'not a tag'],
    ['voiceInputLanguage', 'en-'],
    ['voiceInputLanguage', 'a'.repeat(36)],
  ] as const)('rejects %s = %j before asking for confirmation', (name, value) => {
    answer(true);
    const refused = writeResult(name, value);

    expect(Result.isFailure(refused)).toBe(true);
    expect(confirmSettingChange).not.toHaveBeenCalled();
  });

  it.each([
    ['defaultModel', 'openai/gpt-4o'],
    ['defaultVariant', 'high'],
    ['transcriptionModel', 'openai/whisper-1'],
  ] as const)('writes %s then clears it to empty with confirmation', (name, value) => {
    answer(true);
    expect(Result.isSuccess(writeResult(name, value))).toBe(true);
    expect(Result.isSuccess(writeResult(name, ''))).toBe(true);
    expect(read(name)).toBe('');
  });

  it('accepts well-formed voice language tags without asking and clears to auto', () => {
    answer(false);
    for (const tag of ['en-US', 'zh-Hans', 'zh-Hans-CN', 'es-419']) {
      expect(Result.isSuccess(writeResult('voiceInputLanguage', tag))).toBe(true);
      expect(read('voiceInputLanguage')).toBe(tag);
    }
    expect(Result.isSuccess(writeResult('voiceInputLanguage', ''))).toBe(true);
    expect(read('voiceInputLanguage')).toBe('');
    expect(confirmSettingChange).not.toHaveBeenCalled();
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
