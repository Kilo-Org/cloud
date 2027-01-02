/* eslint-disable import/first -- vi.mock is hoisted above the real import */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const rootUri = 'file:///documents/artifacts';
  const manifestUri = `${rootUri}/manifest.json`;
  const partUri = `${manifestUri}.part`;
  const files = new Map<string, string>();
  const refusedDeletes = new Set<string>();
  function uriOf(parts: unknown[]): string {
    let joined = '';
    for (const part of parts) {
      const segment = typeof part === 'string' ? part : (part as { uri: string }).uri;
      if (segment !== '') {
        const trimmed = segment.replace(/^\/+/u, '');
        joined = joined === '' ? trimmed : `${joined.replace(/\/+$/u, '')}/${trimmed}`;
      }
    }
    return joined;
  }
  return {
    rootUri,
    manifestUri,
    partUri,
    files,
    refusedDeletes,
    uriOf,
    captureTelemetry: vi.fn(),
    deleteRoot: vi.fn<() => void>(),
    setArtifactsProviderFenced: vi.fn<(fenced: boolean) => void>(),
  };
});

vi.mock('@/lib/telemetry/error-sink', () => ({
  captureTelemetry: mocks.captureTelemetry,
}));
vi.mock('expo', () => ({
  requireOptionalNativeModule: () => ({
    setArtifactsProviderFenced: mocks.setArtifactsProviderFenced,
  }),
}));
// Android resolves the mirror root from the documents directory alone.
vi.mock('react-native', () => ({ Platform: { OS: 'android' } }));
vi.mock('expo-file-system', () => ({
  Directory: vi.fn(function DirectoryMock(...parts: unknown[]) {
    return {
      uri: mocks.uriOf(parts),
      exists: true,
      delete: mocks.deleteRoot,
    };
  }),
  File: vi.fn(function FileMock(...parts: unknown[]) {
    const uri = mocks.uriOf(parts);
    return {
      uri,
      get exists() {
        return mocks.files.has(uri);
      },
      delete() {
        if (mocks.refusedDeletes.has(uri)) {
          throw new Error(`refused: ${uri}`);
        }
        mocks.files.delete(uri);
      },
      writeSync(content: string) {
        mocks.files.set(uri, content);
      },
      textSync() {
        return mocks.files.get(uri) ?? '';
      },
    };
  }),
  Paths: { appleSharedContainers: {}, document: 'file:///documents' },
}));
vi.mock('@/components/agents/tool-card-image-cache', () => ({
  extensionForMime: () => 'bin',
}));

import { clearArtifactMirror } from './artifact-mirror';
import { parseArtifactMirrorManifest } from './artifact-mirror-manifest';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.files.clear();
  mocks.refusedDeletes.clear();
  mocks.files.set(
    mocks.manifestUri,
    '{"version":1,"updatedAt":"2026-01-01T00:00:00.000Z","sessions":[{"id":"s1","title":"Session","updatedAt":"2026-01-01T00:00:00.000Z","files":[]}]}'
  );
  mocks.files.set(mocks.partUri, '{"version":1}');
});

describe('clearArtifactMirror reporting', () => {
  it('reports a delete the container refused, fences the provider, and removes the manifest', () => {
    const failure = new Error('The mirror container refused the delete.');
    mocks.deleteRoot.mockImplementationOnce(() => {
      throw failure;
    });

    expect(() => {
      clearArtifactMirror();
    }).not.toThrow();

    expect(mocks.setArtifactsProviderFenced).toHaveBeenCalledExactlyOnceWith(true);
    expect(mocks.files.has(mocks.manifestUri)).toBe(false);
    expect(mocks.files.has(mocks.partUri)).toBe(false);
    expect(mocks.captureTelemetry).toHaveBeenCalledExactlyOnceWith({
      error: failure,
      level: 'warning',
      tags: { 'error.subsystem': 'artifact-mirror', 'error.operation': 'clear' },
    });
  });

  it('overwrites the manifest with an empty index when deleting it is refused', () => {
    const failure = new Error('The mirror container refused the delete.');
    mocks.deleteRoot.mockImplementationOnce(() => {
      throw failure;
    });
    mocks.refusedDeletes.add(mocks.manifestUri);

    expect(() => {
      clearArtifactMirror();
    }).not.toThrow();

    const manifest = parseArtifactMirrorManifest(mocks.files.get(mocks.manifestUri) ?? null);
    expect(manifest?.sessions).toEqual([]);
    expect(mocks.setArtifactsProviderFenced).toHaveBeenCalledExactlyOnceWith(true);
    expect(mocks.captureTelemetry).toHaveBeenCalledExactlyOnceWith({
      error: failure,
      level: 'warning',
      tags: { 'error.subsystem': 'artifact-mirror', 'error.operation': 'clear' },
    });
  });

  it('does not let a native bridge failure escape a failed clear', () => {
    const deleteFailure = new Error('The mirror container refused the delete.');
    const bridgeFailure = new Error('React context lost.');
    mocks.deleteRoot.mockImplementationOnce(() => {
      throw deleteFailure;
    });
    mocks.setArtifactsProviderFenced.mockImplementationOnce(() => {
      throw bridgeFailure;
    });

    expect(() => {
      clearArtifactMirror();
    }).not.toThrow();

    expect(mocks.files.has(mocks.manifestUri)).toBe(false);
    expect(mocks.captureTelemetry).toHaveBeenCalledExactlyOnceWith({
      error: deleteFailure,
      level: 'warning',
      tags: { 'error.subsystem': 'artifact-mirror', 'error.operation': 'clear' },
    });
  });

  it('reports nothing when the container answers and lifts the fence', () => {
    clearArtifactMirror();

    expect(mocks.deleteRoot).toHaveBeenCalledTimes(1);
    expect(mocks.setArtifactsProviderFenced).toHaveBeenCalledExactlyOnceWith(false);
    expect(mocks.captureTelemetry).not.toHaveBeenCalled();
  });

  it('does not treat a native bridge failure as a failed clear', () => {
    mocks.setArtifactsProviderFenced.mockImplementationOnce(() => {
      throw new Error('React context lost.');
    });

    expect(() => {
      clearArtifactMirror();
    }).not.toThrow();

    expect(mocks.deleteRoot).toHaveBeenCalledTimes(1);
    expect(mocks.captureTelemetry).not.toHaveBeenCalled();
  });
});
