import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  currentGatewayModelCatalog,
  rememberModelFacts,
  subscribeGatewayModelCatalog,
  targetSupportsImages,
  targetSupportsTools,
} from './backend-capabilities';
import { type StoredChatBackend } from './backend-store';
import { backendTargetId, localTargetId } from './backend-target';

const stored = vi.hoisted(() => ({ backends: [] as StoredChatBackend[] }));

vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
vi.mock('./backend-store', () => ({
  listChatBackends: () => stored.backends,
  useChatBackends: () => stored.backends,
}));
vi.mock('./local-models', () => ({
  localModelProvider: (provider: string) => {
    if (provider === 'gguf') {
      return { supportsTools: () => true, supportsImages: (id: string) => id === 'vision' };
    }
    return provider === 'apple'
      ? { supportsTools: () => false, supportsImages: () => false }
      : undefined;
  },
}));

const backend: StoredChatBackend = {
  id: '00000000-0000-4000-8000-000000000001',
  revision: 1,
  name: 'Custom',
  baseUrl: 'https://provider.example/v1',
  apiKind: 'chat_completions',
  apiKey: '',
  headers: {},
  models: [
    { id: 'reads', name: 'Reads', tools: false, images: true, reasoning: false },
    { id: 'text', name: 'Text', tools: true, images: false, reasoning: false },
  ],
  allowLocalHttp: false,
};

beforeEach(() => {
  stored.backends = [backend];
  rememberModelFacts([]);
});

describe('image support', () => {
  it('follows the gateway catalog for a Kilo model, and reads an unlisted one as text-only', () => {
    expect(targetSupportsImages('vendor/vision')).toBe(false);

    rememberModelFacts([
      { id: 'vendor/vision', supportsImages: true },
      { id: 'vendor/text', supportsImages: false },
    ]);

    expect(targetSupportsImages('vendor/vision')).toBe(true);
    expect(targetSupportsImages('vendor/text')).toBe(false);
    expect(targetSupportsImages('vendor/missing')).toBe(false);
    expect(targetSupportsTools('vendor/text')).toBe(true);

    rememberModelFacts([{ id: 'vendor/text' }]);
    expect(targetSupportsImages('vendor/vision')).toBe(false);
  });

  it('follows the per-model flag of a custom backend, apart from its tool flag', () => {
    expect(targetSupportsImages(backendTargetId(backend, 'reads'))).toBe(true);
    expect(targetSupportsTools(backendTargetId(backend, 'reads'))).toBe(false);
    expect(targetSupportsImages(backendTargetId(backend, 'text'))).toBe(false);
    expect(targetSupportsTools(backendTargetId(backend, 'text'))).toBe(true);
  });

  it('asks the on-device provider, and reads a provider this build lacks as text-only', () => {
    expect(targetSupportsImages(localTargetId('apple'))).toBe(false);
    expect(targetSupportsImages(localTargetId('gguf', 'vision'))).toBe(true);
    expect(targetSupportsImages(localTargetId('gguf', 'plain'))).toBe(false);
    expect(targetSupportsImages(localTargetId('android'))).toBe(false);
  });
});

describe('tool support', () => {
  it('follows the gateway catalog and defaults an unlisted model to supported', () => {
    expect(targetSupportsTools('vendor/listed')).toBe(true);

    rememberModelFacts([
      { id: 'vendor/tools', supportsTools: true },
      { id: 'vendor/no-tools', supportsTools: false },
      { id: 'vendor/unknown' },
    ]);

    expect(targetSupportsTools('vendor/tools')).toBe(true);
    expect(targetSupportsTools('vendor/no-tools')).toBe(false);
    expect(targetSupportsTools('vendor/unknown')).toBe(true);
    expect(targetSupportsTools('vendor/missing')).toBe(true);

    rememberModelFacts([{ id: 'vendor/no-tools', supportsTools: true }]);
    expect(targetSupportsTools('vendor/no-tools')).toBe(true);
  });
});

describe('the gateway capability catalog', () => {
  it('replaces image, tool, and window facts together and notifies once per change', () => {
    const notifications: {
      supportsImages: boolean;
      supportsTools: boolean;
      contextWindow?: number;
    }[] = [];
    const unsubscribe = subscribeGatewayModelCatalog(() => {
      const entry = currentGatewayModelCatalog().get('vendor/vision');
      if (entry) {
        notifications.push(entry);
      }
    });

    rememberModelFacts([
      {
        id: 'vendor/vision',
        supportsImages: true,
        supportsTools: false,
        context_length: 128_000,
      },
    ]);

    expect(notifications).toEqual([
      { supportsImages: true, supportsTools: false, contextWindow: 128_000 },
    ]);
    expect(targetSupportsImages('vendor/vision')).toBe(true);
    expect(targetSupportsTools('vendor/vision')).toBe(false);

    const unchanged = currentGatewayModelCatalog();
    rememberModelFacts([
      {
        id: 'vendor/vision',
        supportsImages: true,
        supportsTools: false,
        context_length: 128_000,
      },
    ]);
    expect(currentGatewayModelCatalog()).toBe(unchanged);
    expect(notifications).toHaveLength(1);

    rememberModelFacts([
      {
        id: 'vendor/vision',
        supportsImages: true,
        supportsTools: true,
        context_length: 128_000,
      },
    ]);
    expect(currentGatewayModelCatalog()).not.toBe(unchanged);
    expect(notifications).toHaveLength(2);
    expect(notifications[1]).toEqual({
      supportsImages: true,
      supportsTools: true,
      contextWindow: 128_000,
    });
    expect(targetSupportsTools('vendor/vision')).toBe(true);

    unsubscribe();
  });
});
