// The store latches before its first read publishes. Without that order a view
// that renders on the published snapshot reads the store again, re-enters the
// bootstrap, and runs a second read while the first is still publishing; a device
// whose second read is refused then leaves the picker showing the model row
// beside "Could not load models", and the retry early-returns on the latch the
// first read set. This suite mounts the real section against the real store, so
// every read below is one the store itself issued.
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import '@/i18n';
import { appState, ggufFsMock } from '@/lib/chat/gguf-models.test-helpers';
import { act } from '@/test/renderer';
import { renderWithProviders, type RenderWithProvidersResult } from '@/test/render-with-providers';

// The first read is refused (the corrupt first attempt the picker reports), the
// read of the retry the person pressed answers the repaired list, and any later
// read is refused too: that later read is the one a second load issues during
// the first load's publish, and the device in this scenario refuses it.
ggufFsMock.indexText = '{ not json';
ggufFsMock.readIndex = state => {
  if (state.reads !== 2) {
    throw new Error('storage unavailable');
  }
  return state.indexText;
};

vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/form-field', () => ({ FormField: 'FormField' }));
vi.mock('@/components/ui/icons', () => ({ PackageSearch: 'PackageSearch' }));
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn(), dialog: null }),
}));
vi.mock('@/components/chat/backend-provider-choices', () => ({
  BackendProviderChoice: 'BackendProviderChoice',
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ foreground: '#000000', mutedForeground: '#666666' }),
}));

const REPAIRED = JSON.stringify([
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

let view: RenderWithProvidersResult | undefined = undefined;
afterEach(() => {
  view?.unmount();
  view = undefined;
});

function textOf(result: RenderWithProvidersResult): string[] {
  return result.renderer.root
    .findAll(node => (node.type as string) === 'Text')
    .map(node => node.props.children as string);
}

function retryButton(result: RenderWithProvidersResult) {
  const retry = result.renderer.root
    .findAll(node => (node.type as string) === 'Button')
    .find(button =>
      button
        .findAll(node => (node.type as string) === 'Text')
        .some(node => node.props.children === 'Try again')
    );
  if (!retry) {
    throw new Error('the retry control was not rendered');
  }
  return retry;
}

describe('the saved-list retry after a failed read', () => {
  it('replaces the load failure with the model row on one read', async () => {
    const { ggufModelProvider } = await import('@/lib/chat/gguf-models');
    const { GgufModelSection } = await import('./gguf-model-section');

    view = await renderWithProviders(
      createElement(GgufModelSection, { onBrowse: () => undefined })
    );

    // The corrupt first read is reported, and it spent the one read it made.
    expect(textOf(view)).toContain('Could not load models');
    expect(ggufFsMock.reads).toBe(1);

    ggufFsMock.indexText = REPAIRED;
    const retry = retryButton(view);
    await act(async () => {
      (retry.props.onPress as () => void)();
      await Promise.resolve();
    });

    // The card is gone, the saved model is drawn, and the provider answers about
    // it. A load that ran during the publish would have read again and failed
    // over the list that just arrived, so the read count is part of the verdict.
    const text = textOf(view);
    expect(ggufFsMock.reads).toBe(2);
    expect(text).not.toContain('Could not load models');
    expect(
      view.renderer.root
        .findAll(node => (node.type as string) === 'BackendProviderChoice')
        .map(node => node.props.name)
    ).toContain('Small model');
    await expect(ggufModelProvider.availability()).resolves.toMatchObject({ status: 'available' });
    expect(ggufFsMock.reads).toBe(2);
    expect(appState.addEventListener).toHaveBeenCalledTimes(1);
  });
});
