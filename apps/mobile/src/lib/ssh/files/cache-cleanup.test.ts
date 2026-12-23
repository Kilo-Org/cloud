import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  clearSshFileCaches,
  livePreviewUris,
  SSH_FILE_PREVIEWS_CACHE_DIRECTORY,
  SSH_FILES_CACHE_DIRECTORY,
} from './cache-cleanup';
import { fakeFs } from './fake-file-system.test-helpers';

const state = vi.hoisted(() => ({
  throwOnUri: null as string | null,
}));

vi.mock('expo-file-system', async () => {
  const { fakeFs: fake } = await import('./fake-file-system.test-helpers');
  class MockDirectory {
    readonly uri: string;
    private readonly inner: {
      readonly uri: string;
      readonly exists: boolean;
      readonly delete: () => void;
    };
    constructor(base: string | { uri: string }, ...names: string[]) {
      const createDirectory = fake.Directory;
      this.inner = createDirectory(base, ...names);
      this.uri = this.inner.uri;
    }
    get exists(): boolean {
      return this.inner.exists;
    }
    delete(): void {
      if (state.throwOnUri === this.uri) {
        throw new Error('delete refused');
      }
      this.inner.delete();
    }
  }
  return {
    Directory: MockDirectory,
    File: fake.File,
    Paths: fake.Paths,
  };
});

const FILES_DIR = `file:///cache/${SSH_FILES_CACHE_DIRECTORY}`;
const PREVIEWS_DIR = `file:///cache/${SSH_FILE_PREVIEWS_CACHE_DIRECTORY}`;

beforeEach(() => {
  fakeFs.reset();
  livePreviewUris.clear();
  state.throwOnUri = null;
});

describe('clearSshFileCaches', () => {
  it('deletes downloaded SFTP files and preview cache directories and clears live preview tracking', () => {
    fakeFs.directories.add(FILES_DIR);
    fakeFs.directories.add(PREVIEWS_DIR);
    livePreviewUris.add(`${PREVIEWS_DIR}/preview-1.png`);

    clearSshFileCaches();

    expect(livePreviewUris.size).toBe(0);
    expect(fakeFs.directories.has(FILES_DIR)).toBe(false);
    expect(fakeFs.directories.has(PREVIEWS_DIR)).toBe(false);
  });

  it('continues deleting the preview cache when deleting ssh-files throws', () => {
    fakeFs.directories.add(FILES_DIR);
    fakeFs.directories.add(PREVIEWS_DIR);
    livePreviewUris.add(`${PREVIEWS_DIR}/preview-1.png`);
    state.throwOnUri = FILES_DIR;

    expect(() => {
      clearSshFileCaches();
    }).not.toThrow();

    expect(livePreviewUris.size).toBe(0);
    expect(fakeFs.directories.has(PREVIEWS_DIR)).toBe(false);
  });
});
