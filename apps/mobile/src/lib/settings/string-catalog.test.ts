import { Effect, Result } from 'effect';
import { beforeEach, describe, expect, it } from 'vitest';

import { confirmSettingChange, resetSettingsTestMocks } from './settings-test-helpers';
import { i18n } from '@/i18n';

import { APP_SETTINGS, settingsService } from './registry';

beforeEach(resetSettingsTestMocks);

const answer = (confirmed: boolean) => {
  confirmSettingChange.mockReset();
  confirmSettingChange.mockReturnValue(Effect.succeed(confirmed));
};

describe('agent writes to model and string settings', () => {
  const read = (name: string) => Effect.runSync(settingsService().read(name));
  const writeResult = (name: string, value: unknown) =>
    Effect.runSync(Effect.result(settingsService().write(name, value)));

  it('lists the model and string settings between notification previews and trusted hosts', () => {
    const names = APP_SETTINGS.map(setting => setting.name);
    const previews = names.indexOf('notifications.previews');
    const trustedHosts = names.indexOf('trustedHosts');

    for (const name of [
      'defaultModel',
      'defaultVariant',
      'transcriptionModel',
      'toolSummaryTranslationModel',
      'voiceInputLanguage',
    ]) {
      expect(names.indexOf(name)).toBeGreaterThan(previews);
      expect(names.indexOf(name)).toBeLessThan(trustedHosts);
    }
  });

  it.each([
    ['defaultModel', 'anthropic/claude-sonnet-4', 'openai/gpt-4o', 'common.model'],
    ['defaultModel', '~deepseek/deepseek-flash-latest', 'openai/gpt-4o', 'common.model'],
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
    ['voiceInputLanguage', 'not a tag'],
    ['voiceInputLanguage', 'en-12'],
    ['voiceInputLanguage', 'en-AB-abc'],
    ['voiceInputLanguage', 'en-u-ca-U-nu'],
    ['voiceInputLanguage', 'en-u'],
    ['voiceInputLanguage', 'en-u-a'],
    ['voiceInputLanguage', 'en-u-abcdefghi'],
    ['voiceInputLanguage', 'en-x'],
    ['voiceInputLanguage', 'en-x-123456789'],
    ['voiceInputLanguage', 'abcd-efg'],
    ['voiceInputLanguage', 'en-US-u-ca-gregory-nu-latn-t-fonipa-abc'],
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
    for (const tag of [
      'en-US',
      'zh-Hans',
      'zh-Hans-CN',
      'es-419',
      'en_US',
      'zh-cmn-Hans',
      'de-CH-1901',
      'sl-rozaj-biske',
      'en-US-u-ca-gregory',
      'en-U-ca-gregory',
      'en-X-private',
      'en-x-private',
      'en-US-u-ca-gregory-nu-latn-t-fonipa',
    ]) {
      expect(Result.isSuccess(writeResult('voiceInputLanguage', tag))).toBe(true);
      expect(read('voiceInputLanguage')).toBe(tag);
    }
    expect(Result.isSuccess(writeResult('voiceInputLanguage', ''))).toBe(true);
    expect(read('voiceInputLanguage')).toBe('');
    expect(confirmSettingChange).not.toHaveBeenCalled();
  });
});
