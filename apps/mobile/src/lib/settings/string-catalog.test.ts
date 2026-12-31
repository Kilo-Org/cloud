import { Effect, Result } from 'effect';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  confirmSettingChange,
  modelPreferenceMutation,
  queryClientMock,
  resetSettingsTestMocks,
} from './settings-test-helpers';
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
    Effect.runPromise(Effect.result(settingsService().write(name, value)));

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
    async (...[name, first, second, key]) => {
      answer(true);
      const accepted = await writeResult(name, first);

      expect(Result.isSuccess(accepted)).toBe(true);
      expect(confirmSettingChange).toHaveBeenCalledTimes(1);
      expect(confirmSettingChange.mock.calls[0]?.[0]).toBe(`${i18n.t(key)} (${name} = ${first})`);
      expect(read(name)).toBe(first);

      answer(false);
      const refused = await writeResult(name, second);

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
  ] as const)('rejects %s = %j before asking for confirmation', async (name, value) => {
    answer(true);
    const refused = await writeResult(name, value);

    expect(Result.isFailure(refused)).toBe(true);
    expect(confirmSettingChange).not.toHaveBeenCalled();
    expect(modelPreferenceMutation.setLastSelected).not.toHaveBeenCalled();
    expect(modelPreferenceMutation.clearLastSelected).not.toHaveBeenCalled();
  });

  it.each([
    ['defaultModel', 'openai/gpt-4o'],
    ['defaultVariant', 'high'],
    ['transcriptionModel', 'openai/whisper-1'],
  ] as const)('writes %s then clears it to empty with confirmation', async (name, value) => {
    answer(true);
    expect(Result.isSuccess(await writeResult(name, value))).toBe(true);
    expect(Result.isSuccess(await writeResult(name, ''))).toBe(true);
    expect(read(name)).toBe('');
  });

  it('persists defaultModel through the canonical server preference and invalidates cached reads', async () => {
    answer(true);
    const accepted = await writeResult('defaultModel', 'anthropic/claude-sonnet-4');

    expect(Result.isSuccess(accepted)).toBe(true);
    expect(modelPreferenceMutation.setLastSelected).toHaveBeenCalledWith({
      model: 'anthropic/claude-sonnet-4',
    });
    expect(modelPreferenceMutation.clearLastSelected).not.toHaveBeenCalled();
    expect(queryClientMock.invalidateQueries).toHaveBeenCalled();
    expect(read('defaultModel')).toBe('anthropic/claude-sonnet-4');
  });

  it('clears the canonical server preference when defaultModel is cleared', async () => {
    answer(true);
    await writeResult('defaultModel', 'openai/gpt-4o');
    modelPreferenceMutation.setLastSelected.mockClear();
    queryClientMock.invalidateQueries.mockClear();

    const cleared = await writeResult('defaultModel', '');

    expect(Result.isSuccess(cleared)).toBe(true);
    expect(modelPreferenceMutation.clearLastSelected).toHaveBeenCalledTimes(1);
    expect(modelPreferenceMutation.setLastSelected).not.toHaveBeenCalled();
    expect(queryClientMock.invalidateQueries).toHaveBeenCalled();
    expect(read('defaultModel')).toBe('');
  });

  it('writes a variant with its model through the canonical server preference', async () => {
    answer(true);
    await writeResult('defaultModel', 'anthropic/claude-sonnet-4');
    modelPreferenceMutation.setLastSelected.mockClear();

    const accepted = await writeResult('defaultVariant', 'high');

    expect(Result.isSuccess(accepted)).toBe(true);
    expect(modelPreferenceMutation.setLastSelected).toHaveBeenCalledWith({
      model: 'anthropic/claude-sonnet-4',
      variant: 'high',
    });
    expect(read('defaultVariant')).toBe('high');
  });

  it('keeps a variant-only write local when no model is set', async () => {
    answer(true);
    await writeResult('defaultModel', '');
    await writeResult('defaultVariant', '');
    modelPreferenceMutation.setLastSelected.mockClear();
    modelPreferenceMutation.clearLastSelected.mockClear();
    queryClientMock.invalidateQueries.mockClear();

    const accepted = await writeResult('defaultVariant', 'high');

    expect(Result.isSuccess(accepted)).toBe(true);
    expect(modelPreferenceMutation.setLastSelected).not.toHaveBeenCalled();
    expect(modelPreferenceMutation.clearLastSelected).not.toHaveBeenCalled();
    expect(queryClientMock.invalidateQueries).not.toHaveBeenCalled();
    expect(read('defaultVariant')).toBe('high');
  });

  it('fails the setting write without changing the local default when the server refuses', async () => {
    answer(true);
    modelPreferenceMutation.setLastSelected.mockRejectedValueOnce(new Error('offline'));

    const failed = await writeResult('defaultModel', 'openai/gpt-4o');

    expect(Result.isFailure(failed)).toBe(true);
    if (Result.isFailure(failed)) {
      expect(String(failed.failure.cause)).toContain('offline');
    }
    expect(read('defaultModel')).not.toBe('openai/gpt-4o');
    expect(queryClientMock.invalidateQueries).not.toHaveBeenCalled();
  });

  it('accepts well-formed voice language tags without asking and clears to auto', async () => {
    answer(false);
    const tags = [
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
    ];
    const writeNextTag = async (index: number): Promise<void> => {
      const tag = tags[index];
      if (tag === undefined) {
        return;
      }
      expect(Result.isSuccess(await writeResult('voiceInputLanguage', tag))).toBe(true);
      expect(read('voiceInputLanguage')).toBe(tag);
      await writeNextTag(index + 1);
    };
    await writeNextTag(0);
    expect(Result.isSuccess(await writeResult('voiceInputLanguage', ''))).toBe(true);
    expect(read('voiceInputLanguage')).toBe('');
    expect(confirmSettingChange).not.toHaveBeenCalled();
  });
});
