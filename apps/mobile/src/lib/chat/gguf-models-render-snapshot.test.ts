import { describe, expect, it, vi } from 'vitest';

const fs = vi.hoisted(() => ({
  files: new Map<string, number>([
    ['models.json', 0],
    ['small.gguf', 10],
    ['orphan.gguf', 5],
  ]),
  indexText: JSON.stringify([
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
  ]),
  operations: 0,
}));

const react = vi.hoisted(() => ({
  stores: [] as {
    subscribe: (listener: () => void) => () => void;
    getSnapshot: () => unknown;
    getServerSnapshot: () => unknown;
  }[],
}));

vi.mock('react', () => ({
  useCallback: (fn: unknown) => fn,
  useRef: (value: unknown) => ({ current: value }),
  useSyncExternalStore: (
    subscribe: (listener: () => void) => () => void,
    getSnapshot: () => unknown,
    getServerSnapshot: () => unknown
  ) => {
    const snapshot = getSnapshot();
    getServerSnapshot();
    react.stores.push({ subscribe, getSnapshot, getServerSnapshot });
    return snapshot;
  },
}));

vi.mock('react-native', () => ({
  AppState: { addEventListener: vi.fn(() => ({ remove: vi.fn() })) },
  Platform: { OS: 'android' },
}));

vi.mock('expo', () => ({
  requireNativeModule: () => ({ sha256File: () => Promise.resolve('a'.repeat(64)) }),
}));

vi.mock('expo-crypto', () => ({
  CryptoDigestAlgorithm: { SHA256: 'SHA256' },
  digestStringAsync: () => Promise.resolve('digest'),
}));

vi.mock('llama.rn', () => ({ initLlama: vi.fn() }));

vi.mock('./backend-target', () => ({
  localTargetId: (prefix: string, id: string) => `${prefix}:${id}`,
}));

vi.mock('./gguf-client', () => ({
  ggufModelClient: () => ({ client: {}, release: () => Promise.resolve() }),
  projectorReadsImages: () => Promise.resolve(false),
}));

vi.mock('./gguf-template', () => ({
  contextWindowFor: () => 4096,
  templateSupportsTools: () => false,
  templateSupportsThinking: () => false,
}));

vi.mock('./effort', () => ({ THINKING_SWITCH_VARIANTS: ['off', 'on'] }));

vi.mock('expo-file-system', () => {
  function MockDirectory() {
    return {
      exists: true,
      create: () => undefined,
      list: () => {
        fs.operations += 1;
        return [...fs.files.keys()].map(name => ({ name }));
      },
    };
  }
  function MockFile(_directory: unknown, name: string) {
    return {
      get exists() {
        return fs.files.has(name);
      },
      get size() {
        return fs.files.get(name) ?? 0;
      },
      get uri() {
        return `/documents/gguf-models/${name}`;
      },
      delete: () => {
        fs.operations += 1;
        fs.files.delete(name);
      },
      moveSync: () => undefined,
      textSync: () => {
        fs.operations += 1;
        return fs.indexText;
      },
      writeSync: (text: string) => {
        fs.operations += 1;
        fs.indexText = text;
      },
    };
  }
  return {
    Directory: MockDirectory,
    File: MockFile,
    Paths: { document: '/documents', availableDiskSpace: 8_000_000_000 },
  };
});

describe('GGUF render snapshot reads', () => {
  it('does no file work while rendering and loads once when subscribed', async () => {
    const {
      useGgufFileState,
      useGgufIsDownloading,
      useGgufModelRecords,
      useGgufModelSectionState,
    } = await import('./gguf-models');

    expect(fs.operations).toBe(0);

    // Rendering every store consumer must only read the current snapshot.
    useGgufModelRecords();
    useGgufIsDownloading();
    useGgufFileState('small');
    useGgufModelSectionState();

    expect(fs.operations).toBe(0);
    expect(react.stores).toHaveLength(4);

    // Repeated render-time snapshot reads stay free of file work.
    for (const store of react.stores) {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        store.getSnapshot();
        store.getServerSnapshot();
      }
    }
    expect(fs.operations).toBe(0);

    // The passive subscribe phase performs the one load and publishes it.
    let firstListenerCalls = 0;
    react.stores[0]?.subscribe(() => {
      firstListenerCalls += 1;
    });
    expect(fs.operations).toBe(3);
    expect(firstListenerCalls).toBe(1);
    expect(fs.files.has('orphan.gguf')).toBe(false);
    expect(react.stores[0]?.getSnapshot()).toHaveLength(1);

    // A sibling subscribing after the store loaded is notified from the current
    // snapshot without issuing another load.
    let siblingListenerCalls = 0;
    react.stores[1]?.subscribe(() => {
      siblingListenerCalls += 1;
    });
    expect(siblingListenerCalls).toBe(1);
    expect(firstListenerCalls).toBe(1);
    expect(fs.operations).toBe(3);
  });
});
