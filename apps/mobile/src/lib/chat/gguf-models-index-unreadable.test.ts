// A saved list that exists but cannot be read is not an empty library. The
// provider's answer has to say the check failed, and the retry has to clear it.
// The store latches after its first successful load, so this file owns its own
// module instance instead of borrowing the one `gguf-models.test.ts` loaded.
import { describe, expect, it } from 'vitest';

import { appState, ggufFsMock } from './gguf-models.test-helpers';

ggufFsMock.indexText = '{ not json';

describe('a saved model list that cannot be read', () => {
  it('answers models_unreadable and clears it on the picker retry', async () => {
    const { ggufDownloadActions, ggufModelProvider } = await import('./gguf-models');

    // The empty list a failed read publishes is not an empty library, so the
    // reason names the failed check rather than a missing model.
    await expect(ggufModelProvider.availability()).resolves.toEqual({
      status: 'unavailable',
      reason: 'models_unreadable',
      modelId: '',
      contextWindow: 0,
      maxOutputTokens: 0,
      systemInstructions: true,
    });
    // A failed read installs neither the latch nor the listener.
    expect(appState.addEventListener).not.toHaveBeenCalled();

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
    ggufDownloadActions.retryLoad();

    await expect(ggufModelProvider.availability()).resolves.toMatchObject({ status: 'available' });
    expect(appState.addEventListener).toHaveBeenCalledTimes(1);
  });
});
