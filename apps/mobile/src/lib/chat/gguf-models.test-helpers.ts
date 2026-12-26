import { vi } from 'vitest';

export type GgufFsMock = {
  files: Map<string, number>;
  indexText: string;
  reads: number;
  readIndex: ((state: GgufFsMock) => string) | null;
};

// The document directory the store writes into, in memory. Suites configure the
// index text and read behavior before importing the store so its first read
// observes them.
export const ggufFsMock: GgufFsMock = {
  files: new Map<string, number>([
    ['models.json', 0],
    ['small.gguf', 10],
  ]),
  indexText: '',
  reads: 0,
  readIndex: null,
};

export const appState = {
  addEventListener: vi.fn(() => ({ remove: vi.fn() })),
};

vi.mock('react-native', () => ({
  View: 'View',
  AppState: { addEventListener: appState.addEventListener },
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

// `new File(...)` returns the object, so a factory function stands in for the
// class.
vi.mock('expo-file-system', () => {
  function MockDirectory() {
    return {
      exists: true,
      create: () => undefined,
      list: () => [...ggufFsMock.files.keys()].map(name => ({ name })),
    };
  }
  function MockFile(_directory: unknown, name: string) {
    return {
      get exists() {
        return ggufFsMock.files.has(name);
      },
      get size() {
        return ggufFsMock.files.get(name) ?? 0;
      },
      get uri() {
        return `/documents/gguf-models/${name}`;
      },
      delete: () => {
        ggufFsMock.files.delete(name);
      },
      moveSync: () => undefined,
      textSync: () => {
        ggufFsMock.reads += 1;
        if (ggufFsMock.readIndex) {
          return ggufFsMock.readIndex(ggufFsMock);
        }
        return ggufFsMock.indexText;
      },
      writeSync: () => undefined,
    };
  }
  return {
    Directory: MockDirectory,
    File: MockFile,
    Paths: { document: '/documents', availableDiskSpace: 8_000_000_000 },
  };
});
