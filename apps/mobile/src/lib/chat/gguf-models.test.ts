import { describe, expect, it } from 'vitest';

import { appState, ggufFsMock } from './gguf-models.test-helpers';

// The index read throws until the retry the picker offers.
let readIndexFails = true;

ggufFsMock.indexText = JSON.stringify([
  {
    fileId: 'small',
    name: 'Small model',
    url: 'https://example.com/small.gguf',
    sizeBytes: 10,
    contextWindow: 4096,
    tools: false,
    vision: false,
    thinking: false,
  },
]);
ggufFsMock.readIndex = () => {
  if (readIndexFails) {
    throw new Error('storage unavailable');
  }
  return ggufFsMock.indexText;
};

const { ggufModelLocator, ggufModelOptions } = await import('./gguf-models');

describe('the GGUF store bootstrap', () => {
  it('installs the background listener and retries the read only on retryLoad', async () => {
    // The module reads the index as it loads, so the test imports it after its own
    // mocks are in place and drives the one instance this file owns.
    const { ggufDownloadActions, ggufModelProvider } = await import('./gguf-models');

    await expect(ggufModelProvider.availability()).resolves.toMatchObject({
      status: 'unavailable',
      // The saved list could not be read, so an empty `models` is not an empty
      // library and the reason does not claim a model is missing.
      reason: 'models_unreadable',
    });
    expect(ggufFsMock.reads).toBe(1);
    expect(appState.addEventListener).not.toHaveBeenCalled();

    // The rendering read path never re-attempts a failure it already reported.
    await expect(ggufModelProvider.availability()).resolves.toMatchObject({
      status: 'unavailable',
    });
    expect(ggufFsMock.reads).toBe(1);

    readIndexFails = false;
    ggufDownloadActions.retryLoad();

    await expect(ggufModelProvider.availability()).resolves.toMatchObject({ status: 'available' });
    expect(appState.addEventListener).toHaveBeenCalledTimes(1);
    expect(ggufModelProvider.facts('small')).toMatchObject({ contextWindow: 4096 });
  });
});

describe('the GGUF model locator', () => {
  it('names the repository of a Hugging Face resolve link', () => {
    expect(
      ggufModelLocator(
        'https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF/resolve/main/qwen2.5-0.5b-instruct-q8_0.gguf'
      )
    ).toBe('Qwen/Qwen2.5-0.5B-Instruct-GGUF');
  });

  it('names the host when a Hugging Face link names no repository file', () => {
    expect(
      ggufModelLocator('https://huggingface.co/datasets/acme/speech-gguf/resolve/main/tiny.gguf')
    ).toBe('huggingface.co');
    expect(ggufModelLocator('https://huggingface.co/spaces/acme/space/raw/main/tiny.gguf')).toBe(
      'huggingface.co'
    );
    expect(
      ggufModelLocator(
        'https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF/blob/main/qwen2.5-0.5b-instruct-q2_k.gguf'
      )
    ).toBe('huggingface.co');
    expect(ggufModelLocator('https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF')).toBe(
      'huggingface.co'
    );
  });

  it('names the host when a Hugging Face link has no repository', () => {
    expect(ggufModelLocator('https://huggingface.co/models')).toBe('huggingface.co');
    expect(ggufModelLocator('https://huggingface.co')).toBe('huggingface.co');
  });

  it('names the host of any other link', () => {
    expect(ggufModelLocator('https://example.com/models/tiny.gguf')).toBe('example.com');
  });

  it('names nothing for a value that is not a URL', () => {
    expect(ggufModelLocator('not a url')).toBe('');
  });

  it('decodes a percent-encoded segment and keeps a segment it cannot decode', () => {
    expect(
      ggufModelLocator('https://huggingface.co/Qwen%20AI/model-GGUF/resolve/main/x.gguf')
    ).toBe('Qwen AI/model-GGUF');
    expect(ggufModelLocator('https://huggingface.co/Qwen%2/model-GGUF/resolve/main/x.gguf')).toBe(
      'Qwen%2/model-GGUF'
    );
  });
});

describe('GGUF model options', () => {
  it('subtitles each model with its source and keys it by its file id', () => {
    const options = ggufModelOptions([
      {
        fileId: 'hf-0123456789abcdef',
        name: 'Qwen2.5 0.5B Instruct',
        url: 'https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF/resolve/main/qwen.gguf',
        sizeBytes: 10,
        contextWindow: 4096,
        tools: false,
        vision: false,
        thinking: false,
      },
      {
        fileId: 'url-fedcba9876543210',
        name: 'Tiny model',
        url: 'https://example.com/models/tiny.gguf',
        sizeBytes: 10,
        contextWindow: 2048,
        tools: false,
        vision: false,
        thinking: false,
      },
    ]);

    expect(options.map(option => option.displayId)).toStrictEqual([
      'Qwen/Qwen2.5-0.5B-Instruct-GGUF',
      'example.com',
    ]);
    expect(options.map(option => option.id)).toStrictEqual([
      'local:gguf:hf-0123456789abcdef',
      'local:gguf:url-fedcba9876543210',
    ]);
  });
});
