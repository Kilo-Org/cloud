import { Effect, Result } from 'effect';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  confirmSettingChange,
  modelPreferenceMutation,
  queryClientMock,
  resetSettingsTestMocks,
} from './settings-test-helpers';
import { i18n } from '@/i18n';
import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import { saveLastSelectedPreference } from '@/lib/hooks/model-preference-sync';
import { isLatestMutationGeneration } from '@/lib/hooks/mutation-generations';
import { setDefaultModelForContext } from '@/lib/hooks/use-persisted-agent-model';

import { modelPreferenceGenerationKey, nextModelPreferenceGeneration } from './model-preference';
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

  it('uses the canonical server model when the local mirror is empty', async () => {
    answer(true);
    await writeResult('defaultModel', '');
    modelPreferenceMutation.setLastSelected.mockClear();
    modelPreferenceMutation.getQuery.mockResolvedValueOnce({
      favorites: [],
      lastSelected: { model: 'server/model', variant: 'low' },
    });

    const accepted = await writeResult('defaultVariant', 'high');

    expect(Result.isSuccess(accepted)).toBe(true);
    expect(modelPreferenceMutation.setLastSelected).toHaveBeenCalledWith({
      model: 'server/model',
      variant: 'high',
    });
    expect(read('defaultModel')).toBe('server/model');
    expect(read('defaultVariant')).toBe('high');
  });

  it('uses the canonical server model instead of a stale local model', async () => {
    answer(true);
    await writeResult('defaultModel', 'stale/model');
    modelPreferenceMutation.setLastSelected.mockClear();
    modelPreferenceMutation.getQuery.mockResolvedValueOnce({
      favorites: [],
      lastSelected: { model: 'canonical/model' },
    });

    const accepted = await writeResult('defaultVariant', 'high');

    expect(Result.isSuccess(accepted)).toBe(true);
    expect(modelPreferenceMutation.setLastSelected).toHaveBeenCalledWith({
      model: 'canonical/model',
      variant: 'high',
    });
    expect(read('defaultModel')).toBe('canonical/model');
  });

  it('does not carry the previous model variant onto a different model', async () => {
    answer(true);
    await writeResult('defaultModel', 'anthropic/claude-sonnet-4');
    await writeResult('defaultVariant', 'high');
    modelPreferenceMutation.setLastSelected.mockClear();

    const accepted = await writeResult('defaultModel', 'openai/gpt-4o');

    expect(Result.isSuccess(accepted)).toBe(true);
    expect(modelPreferenceMutation.setLastSelected).toHaveBeenCalledWith({
      model: 'openai/gpt-4o',
    });
    expect(read('defaultVariant')).toBe('');
  });

  it('preserves the canonical variant when the default model is unchanged and the local mirror is empty', async () => {
    answer(true);
    modelPreferenceMutation.getQuery.mockResolvedValueOnce({
      favorites: [],
      lastSelected: { model: 'anthropic/claude-sonnet-4', variant: 'low' },
    });

    const accepted = await writeResult('defaultModel', 'anthropic/claude-sonnet-4');

    expect(Result.isSuccess(accepted)).toBe(true);
    expect(modelPreferenceMutation.setLastSelected).toHaveBeenCalledWith({
      model: 'anthropic/claude-sonnet-4',
      variant: 'low',
    });
    expect(read('defaultVariant')).toBe('low');
  });

  it('does not carry a stale local variant when the canonical model differs', async () => {
    answer(true);
    await writeResult('defaultModel', 'requested/model');
    await writeResult('defaultVariant', 'high');
    modelPreferenceMutation.getQuery.mockResolvedValueOnce({
      favorites: [],
      lastSelected: { model: 'different/model', variant: 'low' },
    });
    modelPreferenceMutation.setLastSelected.mockClear();

    const accepted = await writeResult('defaultModel', 'requested/model');

    expect(Result.isSuccess(accepted)).toBe(true);
    expect(modelPreferenceMutation.setLastSelected).toHaveBeenCalledWith({
      model: 'requested/model',
    });
    expect(read('defaultVariant')).toBe('');
  });

  it('keeps a variant-only write local and preserves the local fallback model when the canonical preference is empty', async () => {
    answer(true);
    await writeResult('defaultModel', 'stale/local-model');
    modelPreferenceMutation.getQuery.mockResolvedValueOnce({
      favorites: [],
      lastSelected: null,
    });
    modelPreferenceMutation.setLastSelected.mockClear();
    modelPreferenceMutation.clearLastSelected.mockClear();
    queryClientMock.invalidateQueries.mockClear();

    const accepted = await writeResult('defaultVariant', 'high');

    expect(Result.isSuccess(accepted)).toBe(true);
    expect(modelPreferenceMutation.setLastSelected).not.toHaveBeenCalled();
    expect(modelPreferenceMutation.clearLastSelected).not.toHaveBeenCalled();
    expect(queryClientMock.invalidateQueries).not.toHaveBeenCalled();
    expect(read('defaultModel')).toBe('stale/local-model');
    expect(read('defaultVariant')).toBe('high');
  });

  it('does not publish a variant response when a newer write starts while reading the server preference', async () => {
    answer(true);
    await writeResult('defaultModel', 'baseline/model');
    modelPreferenceMutation.getQuery.mockClear();
    modelPreferenceMutation.setLastSelected.mockClear();
    queryClientMock.setQueryData.mockClear();
    queryClientMock.invalidateQueries.mockClear();
    const deferred = Promise.withResolvers<{
      favorites: string[];
      lastSelected: { model: string; variant?: string } | null;
    }>();
    modelPreferenceMutation.getQuery.mockImplementationOnce(() => deferred.promise);

    const older = writeResult('defaultVariant', 'high');
    await vi.waitFor(() => {
      expect(modelPreferenceMutation.getQuery).toHaveBeenCalled();
    });
    nextModelPreferenceGeneration(undefined);
    deferred.resolve({ favorites: [], lastSelected: { model: 'baseline/model' } });
    await older;

    expect(modelPreferenceMutation.setLastSelected).not.toHaveBeenCalled();
    expect(queryClientMock.setQueryData).not.toHaveBeenCalled();
    expect(queryClientMock.invalidateQueries).not.toHaveBeenCalled();
    expect(read('defaultModel')).toBe('baseline/model');
    expect(read('defaultVariant')).toBe('');
  });

  it('serializes a variant write behind an in-flight model write and publishes both', async () => {
    answer(true);
    const modelSaved = Promise.withResolvers<{ success: boolean }>();
    const variantSaved = Promise.withResolvers<{ success: boolean }>();
    modelPreferenceMutation.setLastSelected
      .mockImplementationOnce(() => modelSaved.promise)
      .mockImplementationOnce(() => variantSaved.promise);
    modelPreferenceMutation.getQuery.mockResolvedValueOnce({
      favorites: [],
      lastSelected: null,
    });

    const modelWrite = writeResult('defaultModel', 'older/model');
    await vi.waitFor(() => {
      expect(modelPreferenceMutation.setLastSelected).toHaveBeenCalledTimes(1);
    });
    const variantWrite = writeResult('defaultVariant', 'high');
    modelPreferenceMutation.getQuery.mockResolvedValueOnce({
      favorites: [],
      lastSelected: { model: 'older/model' },
    });
    expect(modelPreferenceMutation.getQuery).toHaveBeenCalledTimes(1);

    modelSaved.resolve({ success: true });
    await vi.waitFor(() => {
      expect(modelPreferenceMutation.setLastSelected).toHaveBeenCalledTimes(2);
    });

    expect(modelPreferenceMutation.setLastSelected).toHaveBeenNthCalledWith(1, {
      model: 'older/model',
    });
    expect(modelPreferenceMutation.setLastSelected).toHaveBeenNthCalledWith(2, {
      model: 'older/model',
      variant: 'high',
    });
    expect(read('defaultModel')).toBe('older/model');
    expect(queryClientMock.setQueryData).toHaveBeenCalledTimes(1);
    expect(queryClientMock.invalidateQueries).toHaveBeenCalledTimes(1);

    variantSaved.resolve({ success: true });
    await Promise.all([modelWrite, variantWrite]);

    expect(read('defaultVariant')).toBe('high');
    expect(queryClientMock.setQueryData).toHaveBeenCalledTimes(2);
    expect(queryClientMock.invalidateQueries).toHaveBeenCalledTimes(2);
  });

  it('orders a picker save queued behind an agent write after the agent write generation', async () => {
    answer(true);
    setDefaultModelForContext(undefined, { model: 'prior/model', variant: 'medium' });
    const generationKey = modelPreferenceGenerationKey(undefined);
    const deferred = Promise.withResolvers<{
      favorites: string[];
      lastSelected: { model: string; variant?: string } | null;
    }>();
    modelPreferenceMutation.getQuery.mockImplementationOnce(() => deferred.promise);

    const settingsWrite = writeResult('defaultVariant', 'high');
    await vi.waitFor(() => {
      expect(modelPreferenceMutation.getQuery).toHaveBeenCalledTimes(1);
    });
    const pickerSave = saveLastSelectedPreference(
      { model: 'picked/model', variant: 'low' },
      generationKey
    );
    deferred.resolve({ favorites: [], lastSelected: null });
    await settingsWrite;
    const pickerResult = await pickerSave;

    expect(isLatestMutationGeneration(generationKey, pickerResult.generation)).toBe(true);
    expect(modelPreferenceMutation.setLastSelected).toHaveBeenCalledTimes(1);
    expect(modelPreferenceMutation.setLastSelected).toHaveBeenCalledWith({
      model: 'picked/model',
      variant: 'low',
    });
    expect(read('defaultModel')).toBe('prior/model');
    expect(read('defaultVariant')).toBe('high');
  });

  it('fences an in-flight agent write from publishing over a newer optimistic picker save', async () => {
    answer(true);
    setDefaultModelForContext(undefined, { model: 'prior/model', variant: 'medium' });
    const generationKey = modelPreferenceGenerationKey(undefined);
    const deferred = Promise.withResolvers<{
      favorites: string[];
      lastSelected: { model: string; variant?: string } | null;
    }>();
    modelPreferenceMutation.getQuery.mockImplementationOnce(() => deferred.promise);

    const settingsWrite = writeResult('defaultVariant', 'high');
    await vi.waitFor(() => {
      expect(modelPreferenceMutation.getQuery).toHaveBeenCalledTimes(1);
    });
    // The picker has already optimistically persisted its pick locally and
    // advanced the generation before its save waits behind the settings write.
    setDefaultModelForContext(undefined, { model: 'picked/model', variant: 'low' });
    nextModelPreferenceGeneration(undefined);
    const pickerSave = saveLastSelectedPreference(
      { model: 'picked/model', variant: 'low' },
      generationKey
    );
    deferred.resolve({ favorites: [], lastSelected: null });
    await settingsWrite;
    const pickerResult = await pickerSave;

    expect(isLatestMutationGeneration(generationKey, pickerResult.generation)).toBe(true);
    expect(modelPreferenceMutation.setLastSelected).toHaveBeenCalledTimes(1);
    expect(modelPreferenceMutation.setLastSelected).toHaveBeenCalledWith({
      model: 'picked/model',
      variant: 'low',
    });
    expect(read('defaultModel')).toBe('picked/model');
    expect(read('defaultVariant')).toBe('low');
    expect(queryClientMock.setQueryData).not.toHaveBeenCalled();
  });

  it('serializes a variant write behind an in-flight clear and uses the cleared server state', async () => {
    answer(true);
    await writeResult('defaultModel', 'baseline/model');
    await writeResult('defaultVariant', 'low');
    modelPreferenceMutation.getQuery.mockClear();
    modelPreferenceMutation.setLastSelected.mockClear();
    modelPreferenceMutation.clearLastSelected.mockClear();
    queryClientMock.setQueryData.mockClear();
    queryClientMock.invalidateQueries.mockClear();
    const cleared = Promise.withResolvers<{ success: boolean }>();
    modelPreferenceMutation.clearLastSelected.mockImplementationOnce(() => cleared.promise);

    const clearWrite = writeResult('defaultModel', '');
    await vi.waitFor(() => {
      expect(modelPreferenceMutation.clearLastSelected).toHaveBeenCalledTimes(1);
    });
    const variantWrite = writeResult('defaultVariant', 'high');
    modelPreferenceMutation.getQuery.mockResolvedValueOnce({
      favorites: [],
      lastSelected: null,
    });
    expect(modelPreferenceMutation.getQuery).toHaveBeenCalledTimes(1);

    cleared.resolve({ success: true });
    await Promise.all([clearWrite, variantWrite]);

    expect(modelPreferenceMutation.setLastSelected).not.toHaveBeenCalled();
    expect(read('defaultModel')).toBe('');
    expect(read('defaultVariant')).toBe('high');
    expect(queryClientMock.setQueryData).toHaveBeenCalledTimes(1);
    expect(queryClientMock.invalidateQueries).toHaveBeenCalledTimes(1);
  });

  it('keeps a prior in-flight model write published when a queued variant read fails', async () => {
    answer(true);
    const modelSaved = Promise.withResolvers<{ success: boolean }>();
    modelPreferenceMutation.setLastSelected.mockImplementationOnce(() => modelSaved.promise);
    modelPreferenceMutation.getQuery
      .mockResolvedValueOnce({ favorites: [], lastSelected: null })
      .mockRejectedValueOnce(new Error('offline'));

    const modelWrite = writeResult('defaultModel', 'in-flight/model');
    await vi.waitFor(() => {
      expect(modelPreferenceMutation.setLastSelected).toHaveBeenCalledTimes(1);
    });
    const variantWrite = writeResult('defaultVariant', 'high');
    modelSaved.resolve({ success: true });
    const [modelResult, variantResult] = await Promise.all([modelWrite, variantWrite]);

    expect(Result.isSuccess(modelResult)).toBe(true);
    expect(Result.isFailure(variantResult)).toBe(true);
    expect(read('defaultModel')).toBe('in-flight/model');
    expect(read('defaultVariant')).toBe('');
    expect(modelPreferenceMutation.setLastSelected).toHaveBeenCalledTimes(1);
    expect(queryClientMock.setQueryData).toHaveBeenCalledTimes(1);
    expect(queryClientMock.invalidateQueries).toHaveBeenCalledTimes(1);
  });

  it.each(['auth-epoch', 'sign-out'] as const)(
    'does not publish a variant response when %s changes during the server read',
    async fence => {
      answer(true);
      await writeResult('defaultModel', 'baseline/model');
      modelPreferenceMutation.getQuery.mockClear();
      modelPreferenceMutation.setLastSelected.mockClear();
      queryClientMock.setQueryData.mockClear();
      queryClientMock.invalidateQueries.mockClear();
      const deferred = Promise.withResolvers<{
        favorites: string[];
        lastSelected: { model: string; variant?: string } | null;
      }>();
      modelPreferenceMutation.getQuery.mockImplementationOnce(() => deferred.promise);

      const pending = writeResult('defaultVariant', 'high');
      await vi.waitFor(() => {
        expect(modelPreferenceMutation.getQuery).toHaveBeenCalled();
      });
      if (fence === 'auth-epoch') {
        bumpAuthEpoch();
      } else {
        setSignOutActive(true);
      }
      try {
        deferred.resolve({ favorites: [], lastSelected: { model: 'baseline/model' } });
        await pending;
      } finally {
        if (fence === 'sign-out') {
          setSignOutActive(false);
        }
      }

      expect(modelPreferenceMutation.setLastSelected).not.toHaveBeenCalled();
      expect(queryClientMock.setQueryData).not.toHaveBeenCalled();
      expect(queryClientMock.invalidateQueries).not.toHaveBeenCalled();
      expect(read('defaultVariant')).toBe('');
    }
  );

  it('does not publish a model response after the auth epoch changes', async () => {
    answer(true);
    await writeResult('defaultModel', 'baseline/auth-model');
    modelPreferenceMutation.setLastSelected.mockClear();
    queryClientMock.setQueryData.mockClear();
    queryClientMock.invalidateQueries.mockClear();
    const deferred = Promise.withResolvers<{ success: boolean }>();
    modelPreferenceMutation.setLastSelected.mockImplementationOnce(() => deferred.promise);

    const pending = writeResult('defaultModel', 'fenced/auth-model');
    await vi.waitFor(() => {
      expect(modelPreferenceMutation.setLastSelected).toHaveBeenCalled();
    });
    bumpAuthEpoch();
    deferred.resolve({ success: true });
    await pending;

    expect(read('defaultModel')).toBe('baseline/auth-model');
    expect(queryClientMock.setQueryData).not.toHaveBeenCalled();
    expect(queryClientMock.invalidateQueries).not.toHaveBeenCalled();
  });

  it('does not publish a model response while sign-out is active', async () => {
    answer(true);
    await writeResult('defaultModel', 'baseline/signout-model');
    modelPreferenceMutation.setLastSelected.mockClear();
    queryClientMock.setQueryData.mockClear();
    queryClientMock.invalidateQueries.mockClear();
    const deferred = Promise.withResolvers<{ success: boolean }>();
    modelPreferenceMutation.setLastSelected.mockImplementationOnce(() => deferred.promise);

    const pending = writeResult('defaultModel', 'fenced/signout-model');
    await vi.waitFor(() => {
      expect(modelPreferenceMutation.setLastSelected).toHaveBeenCalled();
    });
    setSignOutActive(true);
    try {
      deferred.resolve({ success: true });
      await pending;
    } finally {
      setSignOutActive(false);
    }

    expect(read('defaultModel')).toBe('baseline/signout-model');
    expect(queryClientMock.setQueryData).not.toHaveBeenCalled();
    expect(queryClientMock.invalidateQueries).not.toHaveBeenCalled();
  });

  it('serializes newer model writes behind an older in-flight model write', async () => {
    answer(true);
    await writeResult('defaultModel', 'baseline/current-model');
    modelPreferenceMutation.setLastSelected.mockClear();
    queryClientMock.setQueryData.mockClear();
    queryClientMock.invalidateQueries.mockClear();
    const first = Promise.withResolvers<{ success: boolean }>();
    const second = Promise.withResolvers<{ success: boolean }>();
    modelPreferenceMutation.setLastSelected
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);
    modelPreferenceMutation.getQuery.mockResolvedValueOnce({
      favorites: [],
      lastSelected: { model: 'baseline/current-model' },
    });

    const older = writeResult('defaultModel', 'older/model');
    await vi.waitFor(() => {
      expect(modelPreferenceMutation.setLastSelected).toHaveBeenCalledTimes(1);
    });
    const newer = writeResult('defaultModel', 'newer/model');
    first.resolve({ success: true });
    await vi.waitFor(() => {
      expect(modelPreferenceMutation.setLastSelected).toHaveBeenCalledTimes(2);
    });

    expect(read('defaultModel')).toBe('older/model');
    expect(queryClientMock.setQueryData).toHaveBeenCalledTimes(1);
    expect(queryClientMock.invalidateQueries).toHaveBeenCalledTimes(1);

    second.resolve({ success: true });
    await Promise.all([older, newer]);

    expect(read('defaultModel')).toBe('newer/model');
    expect(queryClientMock.setQueryData).toHaveBeenCalledTimes(2);
    expect(queryClientMock.invalidateQueries).toHaveBeenCalledTimes(2);
  });

  it.each(['auth-epoch', 'sign-out', 'generation'] as const)(
    'does not publish a clear response when %s changes during the clear',
    async fence => {
      answer(true);
      await writeResult('defaultModel', 'baseline/clear-model');
      await writeResult('defaultVariant', 'high');
      modelPreferenceMutation.getQuery.mockClear();
      modelPreferenceMutation.clearLastSelected.mockClear();
      queryClientMock.setQueryData.mockClear();
      queryClientMock.invalidateQueries.mockClear();
      const deferred = Promise.withResolvers<{ success: boolean }>();
      modelPreferenceMutation.clearLastSelected.mockImplementationOnce(() => deferred.promise);

      const pending = writeResult('defaultModel', '');
      await vi.waitFor(() => {
        expect(modelPreferenceMutation.clearLastSelected).toHaveBeenCalledTimes(1);
      });
      if (fence === 'auth-epoch') {
        bumpAuthEpoch();
      } else if (fence === 'sign-out') {
        setSignOutActive(true);
      } else {
        nextModelPreferenceGeneration(undefined);
      }
      try {
        deferred.resolve({ success: true });
        await pending;
      } finally {
        if (fence === 'sign-out') {
          setSignOutActive(false);
        }
      }

      expect(read('defaultModel')).toBe('baseline/clear-model');
      expect(read('defaultVariant')).toBe('high');
      expect(queryClientMock.setQueryData).not.toHaveBeenCalled();
      expect(queryClientMock.invalidateQueries).not.toHaveBeenCalled();
    }
  );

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
