/* eslint-disable import/first -- vi.mock is hoisted above the real import */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  captureTelemetry: vi.fn(),
  deleteRoot: vi.fn<() => void>(),
  setArtifactsProviderFenced: vi.fn<(fenced: boolean) => void>(),
  isArtifactsProviderFenced: vi.fn<() => boolean>(),
  paths: { document: 'file:///documents-a' },
}));

vi.mock('@/lib/telemetry/error-sink', () => ({
  captureTelemetry: mocks.captureTelemetry,
}));
vi.mock('@/lib/artifacts/artifact-provider-native', () => ({
  setArtifactsProviderFenced: mocks.setArtifactsProviderFenced,
  isArtifactsProviderFenced: mocks.isArtifactsProviderFenced,
}));
// Android resolves the mirror root from the documents directory alone.
vi.mock('react-native', () => ({ Platform: { OS: 'android' } }));
vi.mock('expo-file-system', () => ({
  Directory: vi.fn(function DirectoryMock(...parts: unknown[]) {
    return {
      uri: parts.map(String).join('/'),
      exists: true,
      delete: mocks.deleteRoot,
    };
  }),
  File: vi.fn(),
  Paths: {
    appleSharedContainers: {},
    get document() {
      return mocks.paths.document;
    },
  },
}));
vi.mock('@/components/agents/tool-card-image-cache', () => ({
  extensionForMime: () => 'bin',
}));

import { clearArtifactMirror } from './artifact-mirror';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.isArtifactsProviderFenced.mockReturnValue(false);
  mocks.paths.document = 'file:///documents-a';
});

describe('clearArtifactMirror reporting', () => {
  it('reports a delete the container refused', () => {
    const failure = new Error('The mirror container refused the delete.');
    mocks.deleteRoot.mockImplementationOnce(() => {
      throw failure;
    });

    expect(() => {
      clearArtifactMirror();
    }).not.toThrow();

    expect(mocks.captureTelemetry).toHaveBeenCalledExactlyOnceWith({
      error: failure,
      level: 'warning',
      tags: { 'error.subsystem': 'artifact-mirror', 'error.operation': 'clear' },
    });
    expect(mocks.setArtifactsProviderFenced).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('reports nothing when the container answers', () => {
    clearArtifactMirror();

    expect(mocks.deleteRoot).toHaveBeenCalledTimes(1);
    expect(mocks.captureTelemetry).not.toHaveBeenCalled();
    expect(mocks.setArtifactsProviderFenced).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('keeps the shared provider fence while another mirror root remains fenced', () => {
    const failure = new Error('refused');
    mocks.deleteRoot.mockImplementationOnce(() => {
      throw failure;
    });
    clearArtifactMirror();

    mocks.paths.document = 'file:///documents-b';
    mocks.deleteRoot.mockImplementationOnce(() => {
      throw failure;
    });
    clearArtifactMirror();

    // Clearing one root while the other is still fenced must not lift the
    // shared native fence or reset the unknown-root fence with it.
    mocks.paths.document = 'file:///documents-a';
    clearArtifactMirror();
    expect(mocks.setArtifactsProviderFenced.mock.calls).toEqual([[true], [true]]);

    mocks.paths.document = 'file:///documents-b';
    clearArtifactMirror();
    expect(mocks.setArtifactsProviderFenced.mock.calls).toEqual([[true], [true], [false]]);
  });
});
