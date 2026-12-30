import { afterEach, describe, expect, test } from '@jest/globals';
import { LOCAL_FAKE_DETERMINISTIC_MODEL_ID } from '@kilocode/app-shared/local-fake-llm';
import { isFreeModel } from '@kilocode/web-shared/lib/ai-gateway/is-free-model';
// @jest-needs-db
import {
  appendLocalFakeDeterministicCatalogModels,
  getLocalFakeDeterministicCatalogEntry,
  getLocalFakeLlmProvider,
  getLocalFakeTranscriptionModelsUrl,
  getLocalFakeTranscriptionProvider,
  isLocalFakeDeterministicModel,
  isLocalFakeLlmEnabled,
  isLocalFakeTranscriptionModel,
} from '@kilocode/web-shared/lib/ai-gateway/local-fake-llm';
import type { OpenRouterCatalogModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';

function replaceEnv(overrides: {
  NODE_ENV?: NodeJS.ProcessEnv['NODE_ENV'];
  FAKE_LLM_URL?: string;
  VERCEL?: string;
}) {
  const nextEnv = { ...process.env, ...overrides };
  if (!('VERCEL' in overrides)) {
    delete nextEnv.VERCEL;
  }
  if (!('FAKE_LLM_URL' in overrides)) {
    delete nextEnv.FAKE_LLM_URL;
  }
  return jest.replaceProperty(process, 'env', nextEnv as NodeJS.ProcessEnv);
}

describe('local fake deterministic model', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('matches the bare catalog id and the kilo session id', () => {
    expect(isLocalFakeDeterministicModel(LOCAL_FAKE_DETERMINISTIC_MODEL_ID)).toBe(true);
    expect(isLocalFakeDeterministicModel('kilo/fake-deterministic')).toBe(true);
    expect(isLocalFakeDeterministicModel('kilo-auto/efficient')).toBe(false);
  });

  test('matches the fake transcription catalog ids, bare and kilo-prefixed', () => {
    expect(isLocalFakeTranscriptionModel('fake-transcribe')).toBe(true);
    expect(isLocalFakeTranscriptionModel('fake-transcribe-broken')).toBe(true);
    expect(isLocalFakeTranscriptionModel('kilo/fake-transcribe')).toBe(true);
    expect(isLocalFakeTranscriptionModel('openai/whisper-1')).toBe(false);
    expect(isLocalFakeTranscriptionModel(null)).toBe(false);
  });

  test('is enabled only in local development with an absolute FAKE_LLM_URL', () => {
    const enabled = replaceEnv({ NODE_ENV: 'development', FAKE_LLM_URL: 'http://localhost:8811' });
    expect(isLocalFakeLlmEnabled()).toBe(true);
    enabled.restore();

    const missingUrl = replaceEnv({ NODE_ENV: 'development' });
    expect(isLocalFakeLlmEnabled()).toBe(false);
    missingUrl.restore();

    const vercel = replaceEnv({
      NODE_ENV: 'development',
      FAKE_LLM_URL: 'http://localhost:8811',
      VERCEL: '1',
    });
    expect(isLocalFakeLlmEnabled()).toBe(false);
    vercel.restore();

    const production = replaceEnv({
      NODE_ENV: 'production',
      FAKE_LLM_URL: 'http://localhost:8811',
    });
    expect(isLocalFakeLlmEnabled()).toBe(false);
    production.restore();

    const relativeUrl = replaceEnv({ NODE_ENV: 'development', FAKE_LLM_URL: 'localhost:8811' });
    expect(isLocalFakeLlmEnabled()).toBe(false);
    relativeUrl.restore();
  });

  test('returns a free catalog entry only when enabled', () => {
    expect(getLocalFakeDeterministicCatalogEntry()).toBeNull();
    expect(appendLocalFakeDeterministicCatalogModels([])).toEqual([]);

    const env = replaceEnv({ NODE_ENV: 'development', FAKE_LLM_URL: 'http://localhost:8811' });
    const entry = getLocalFakeDeterministicCatalogEntry();
    expect(entry).toMatchObject({
      id: LOCAL_FAKE_DETERMINISTIC_MODEL_ID,
      isFree: true,
      context_length: 200_000,
    });
    expect(entry?.supported_parameters).toContain('tools');
    expect(entry?.pricing).toMatchObject({ prompt: '0', completion: '0' });

    const existing: OpenRouterCatalogModel[] = [
      {
        id: 'anthropic/claude-sonnet-4.5',
        name: 'Claude',
        created: 0,
        description: '',
        architecture: {
          input_modalities: ['text'],
          output_modalities: ['text'],
          tokenizer: 'test',
        },
        top_provider: { is_moderated: false },
        pricing: { prompt: '1', completion: '1' },
        context_length: 1,
      },
    ];
    expect(appendLocalFakeDeterministicCatalogModels(existing)).toEqual([...existing, entry]);
    expect(appendLocalFakeDeterministicCatalogModels([entry!])).toEqual([entry]);
    env.restore();
  });

  test('builds a custom provider pointed at FAKE_LLM_URL', () => {
    expect(getLocalFakeLlmProvider()).toBeNull();

    const env = replaceEnv({ NODE_ENV: 'development', FAKE_LLM_URL: 'http://localhost:8811/' });
    const provider = getLocalFakeLlmProvider();
    expect(provider).toMatchObject({
      type: 'custom',
      apiUrl: 'http://localhost:8811/api/openrouter',
      apiKey: 'local-fake-llm',
    });
    env.restore();
  });

  test('builds a transcription provider and models URL pointed at FAKE_LLM_URL', () => {
    expect(getLocalFakeTranscriptionProvider()).toBeNull();
    expect(getLocalFakeTranscriptionModelsUrl()).toBeNull();

    const env = replaceEnv({ NODE_ENV: 'development', FAKE_LLM_URL: 'http://localhost:8811/' });
    expect(getLocalFakeTranscriptionProvider()).toMatchObject({
      type: 'openrouter',
      apiUrl: 'http://localhost:8811/api/openrouter',
      apiKey: 'local-fake-llm',
    });
    expect(getLocalFakeTranscriptionModelsUrl()).toBe(
      'http://localhost:8811/api/openrouter/models?output_modalities=transcription'
    );
    env.restore();
  });

  test('isFreeModel is true only when the local fake LLM is enabled', async () => {
    await expect(isFreeModel(LOCAL_FAKE_DETERMINISTIC_MODEL_ID)).resolves.toBe(false);
    await expect(isFreeModel('kilo/fake-deterministic')).resolves.toBe(false);
    await expect(isFreeModel('fake-transcribe')).resolves.toBe(false);
    await expect(isFreeModel('fake-transcribe-broken')).resolves.toBe(false);

    const env = replaceEnv({ NODE_ENV: 'development', FAKE_LLM_URL: 'http://localhost:8811' });
    await expect(isFreeModel(LOCAL_FAKE_DETERMINISTIC_MODEL_ID)).resolves.toBe(true);
    await expect(isFreeModel('kilo/fake-deterministic')).resolves.toBe(true);
    await expect(isFreeModel('fake-transcribe')).resolves.toBe(true);
    await expect(isFreeModel('fake-transcribe-broken')).resolves.toBe(true);
    await expect(isFreeModel('openai/whisper-1')).resolves.toBe(false);
    await expect(isFreeModel('anthropic/claude-sonnet-4')).resolves.toBe(false);
    env.restore();
  });
});
