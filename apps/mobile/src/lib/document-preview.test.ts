/* eslint-disable max-lines -- cohesive suite: the materialization, viewer, and account-fence cases share one mock harness */
// eslint-disable-next-line import/no-nodejs-modules -- Compare generated cache filenames against Node's independent digest.
import { createHash } from 'node:crypto';

import { CryptoDigestAlgorithm, digestStringAsync } from 'expo-crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  __resetFilePartCacheForTests,
  clearFilePartCache,
} from '@/components/agents/file-part-cache';
import { clearFilePartCacheStorage } from '@/components/agents/file-part-cache-storage';
import {
  evictPreviewCopy,
  findPreviewCopy,
  previewCopyCacheKey,
  storePreviewCopy,
} from '@/components/agents/file-part-preview-cache';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import * as ShareRemoteFileModule from '@/lib/share-remote-file';

import {
  __resetDocumentPreviewCacheForTests,
  clearDocumentPreviewCache,
  DOCUMENT_PREVIEW_CACHE_MAX_ENTRIES,
  DOCUMENT_PREVIEW_CACHE_TTL_MS,
  getDocumentPreviewTarget,
  previewLocalDocument,
  previewRemoteDocument,
} from './document-preview';

type FileInstance = {
  uri: string;
  exists: boolean;
  canPreview: ReturnType<typeof vi.fn>;
  preview: ReturnType<typeof vi.fn>;
  write: ReturnType<typeof vi.fn>;
  copy: ReturnType<typeof vi.fn>;
  delete: ReturnType<typeof vi.fn>;
};

const fileSystem = vi.hoisted(() => {
  const behavior = {
    canPreview: true,
    previewError: null as Error | null,
    canPreviewError: null as Error | null,
    exists: true,
  };
  const directory = { exists: false, files: new Set<string>() };
  const instances: {
    uri: string;
    exists: boolean;
    canPreview: ReturnType<typeof vi.fn>;
    preview: ReturnType<typeof vi.fn>;
    write: ReturnType<typeof vi.fn>;
    copy: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
  }[] = [];
  const directoryCreate = vi.fn(() => {
    directory.exists = true;
  });
  const directoryDelete = vi.fn(() => {
    directory.exists = false;
    directory.files.clear();
  });
  const Directory = vi.fn(function DirectoryMock() {
    return {
      create: directoryCreate,
      get exists() {
        return directory.exists;
      },
      list: () => [...directory.files],
      delete: directoryDelete,
    };
  });
  const File = vi.fn(function FileMock(directoryOrUri: unknown, filename?: string) {
    const uri =
      typeof directoryOrUri === 'string'
        ? directoryOrUri
        : `file:///cache/session-file-parts/${filename ?? ''}`;
    const instance = {
      uri,
      get exists() {
        return behavior.exists;
      },
      get extension() {
        const dot = uri.lastIndexOf('.');
        return dot === -1 ? '' : uri.slice(dot);
      },
      canPreview: vi.fn(() => {
        if (behavior.canPreviewError !== null) {
          return Promise.reject(behavior.canPreviewError);
        }
        return Promise.resolve(behavior.canPreview);
      }),
      preview: vi.fn(() =>
        behavior.previewError !== null ? Promise.reject(behavior.previewError) : Promise.resolve()
      ),
      write: vi.fn(() => {
        directory.files.add(uri);
        return Promise.resolve();
      }),
      copy: vi.fn((destination?: { uri?: string }) => {
        if (destination?.uri !== undefined) {
          directory.files.add(destination.uri);
        }
        return Promise.resolve();
      }),
      delete: vi.fn(() => {
        directory.files.delete(uri);
      }),
    };
    instances.push(instance as unknown as (typeof instances)[number]);
    return instance;
  });
  return {
    behavior,
    directory,
    Directory,
    File,
    Paths: { cache: 'file:///cache' },
    directoryCreate,
    directoryDelete,
    instances,
  };
});

vi.mock('expo-file-system', () => ({
  Directory: fileSystem.Directory,
  File: fileSystem.File,
  Paths: fileSystem.Paths,
}));

vi.mock('expo-sharing', () => ({
  isAvailableAsync: vi.fn(),
  shareAsync: vi.fn(),
}));

vi.mock('expo-crypto', () => ({
  CryptoDigestAlgorithm: { SHA256: 'SHA256' },
  digestStringAsync: vi.fn((_algorithm: string, value: string) => Promise.resolve(value)),
}));

// The share module this suite imports for real now reaches `expo/fetch`, whose
// runtime is not loadable in the node project; every transfer here is mocked.
vi.mock('expo/fetch', () => ({ fetch: vi.fn() }));

const downloadRemoteFile = vi.hoisted(() => vi.fn());

vi.mock('@/lib/share-remote-file', async importOriginal => {
  const actual = await importOriginal<typeof ShareRemoteFileModule>();
  return {
    ...actual,
    downloadRemoteFile,
  };
});

const registerTempFile = vi.hoisted(() => vi.fn());

vi.mock('@/lib/temp-file-registry', () => ({
  observeTempFileDeletion: vi.fn(() => () => undefined),
  registerTempFile,
}));

const authEpoch = vi.hoisted(() => ({ value: 0 }));

vi.mock('@/lib/auth/auth-epoch', () => ({
  currentAuthEpoch: () => authEpoch.value,
  isCurrentAuthEpoch: (epoch: number) => epoch === authEpoch.value,
  bumpAuthEpoch: () => {
    authEpoch.value += 1;
  },
}));

function filesFor(uri: string): FileInstance[] {
  return fileSystem.instances.filter(instance => instance.uri === uri) as FileInstance[];
}

function callsFor(
  uri: string,
  method: 'canPreview' | 'preview' | 'write' | 'copy' | 'delete'
): number {
  return filesFor(uri).reduce((count, instance) => count + instance[method].mock.calls.length, 0);
}

const ALLOWED_ARTIFACT_ORIGIN = 'https://e115e769bcdd4c3d66af59d3332cb394.r2.cloudflarestorage.com';

function allowedDocumentUrl(path: string): string {
  return `${ALLOWED_ARTIFACT_ORIGIN}/${path}`;
}

function cacheFilenameFor(id: string, filename: string): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([id, filename]))
    .digest('hex');
  return `${id}-${digest}-${filename}`;
}

function cacheUriFor(id: string, filename: string): string {
  return `file:///cache/session-file-parts/${cacheFilenameFor(id, filename)}`;
}

function ownedCopy(uri: string) {
  const deleteFile = vi.fn();
  return { uri, delete: deleteFile, deleteFile } as const;
}

beforeEach(() => {
  fileSystem.instances.length = 0;
  fileSystem.directoryCreate.mockClear();
  fileSystem.directoryDelete.mockClear();
  fileSystem.directory.exists = false;
  fileSystem.directory.files.clear();
  fileSystem.behavior.canPreview = true;
  fileSystem.behavior.previewError = null;
  fileSystem.behavior.canPreviewError = null;
  fileSystem.behavior.exists = true;
  downloadRemoteFile.mockReset();
  registerTempFile.mockReset();
  vi.mocked(digestStringAsync).mockClear();
  authEpoch.value = 0;
  setSignOutActive(false);
  __resetDocumentPreviewCacheForTests();
  __resetFilePartCacheForTests();
});

afterEach(() => {
  setSignOutActive(false);
  vi.useRealTimers();
});

describe('getDocumentPreviewTarget', () => {
  it.each([
    ['application/pdf', 'pdf'],
    ['application/docx-impostor', undefined],
    ['application/msword', 'doc'],
    ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'docx'],
    ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'xlsx'],
    ['application/vnd.oasis.opendocument.presentation', 'odp'],
    ['application/epub+zip', 'epub'],
  ])('maps %s to %s', (mime, extension) => {
    const target = getDocumentPreviewTarget(mime);
    if (extension === undefined) {
      expect(target).toBeNull();
      return;
    }
    expect(target).toEqual({ mimeType: mime, extension });
  });

  it('normalizes case and drops MIME parameters before matching', () => {
    expect(getDocumentPreviewTarget(' Application/PDF; charset=binary ')).toEqual({
      mimeType: 'application/pdf',
      extension: 'pdf',
    });
  });

  it.each([
    'text/plain',
    'text/markdown',
    'image/png',
    'video/mp4',
    'application/octet-stream',
    'application/zip',
    '',
    undefined,
  ])('leaves %s on its text and share choices', mime => {
    expect(getDocumentPreviewTarget(mime)).toBeNull();
  });
});

describe('previewRemoteDocument', () => {
  it('writes a data URL under the canonical extension and hands the known MIME to the viewer', async () => {
    const outcome = await previewRemoteDocument({
      key: 'part-1',
      url: 'data:application/pdf;base64,QUJD',
      mimeType: 'application/pdf',
      filename: 'report',
    });

    expect(outcome).toBe('opened');
    expect(fileSystem.directoryCreate).toHaveBeenCalledWith({
      idempotent: true,
      intermediates: true,
    });
    const [written, presented] = filesFor(cacheUriFor('doc-private-part-1', 'report.pdf'));
    expect(written?.write).toHaveBeenCalledWith('QUJD', { encoding: 'base64' });
    expect(presented?.canPreview).toHaveBeenCalledWith({ mimeType: 'application/pdf' });
    expect(presented?.preview).toHaveBeenCalledWith({
      mimeType: 'application/pdf',
      title: 'report',
    });
    expect(registerTempFile).toHaveBeenCalledWith(cacheUriFor('doc-private-part-1', 'report.pdf'));
  });

  it('replaces a misleading extension on the preview copy with the MIME extension', async () => {
    await previewRemoteDocument({
      key: 'part-2',
      url: 'data:application/pdf;base64,QUJD',
      mimeType: 'application/pdf',
      filename: 'quarterly.tmp',
    });

    expect(filesFor(cacheUriFor('doc-private-part-2', 'quarterly.pdf')).length).toBeGreaterThan(0);
    expect(filesFor(cacheUriFor('doc-private-part-2', 'quarterly.tmp'))).toHaveLength(0);
  });

  it('downloads a signed URL and keeps the copy for the TTL reap', async () => {
    const copy = ownedCopy('file:///cache/session-file-parts/part-3-report.pdf');
    downloadRemoteFile.mockResolvedValue(copy);

    const outcome = await previewRemoteDocument({
      key: 'part-3',
      url: 'https://r2.example.com/report.pdf',
      mimeType: 'application/pdf',
      filename: 'report.pdf',
    });

    expect(outcome).toBe('opened');
    expect(downloadRemoteFile).toHaveBeenCalledWith({
      url: 'https://r2.example.com/report.pdf',
      cacheDirectoryName: 'session-file-parts',
      cacheFilename: cacheFilenameFor('doc-private-part-3', 'report.pdf'),
      isAllowedUrl: expect.any(Function),
    });
    expect(copy.deleteFile).not.toHaveBeenCalled();
    expect(registerTempFile).toHaveBeenCalledWith(copy.uri);
  });

  it('presents a local sandbox file without copying or registering it', async () => {
    const outcome = await previewRemoteDocument({
      key: 'part-4',
      url: 'file:///tmp/attachments/session/user/message/report.pdf',
      mimeType: 'application/pdf',
      filename: 'report.pdf',
    });

    expect(outcome).toBe('opened');
    expect(downloadRemoteFile).not.toHaveBeenCalled();
    expect(registerTempFile).not.toHaveBeenCalled();
    const [file] = filesFor('file:///tmp/attachments/session/user/message/report.pdf');
    expect(file?.preview).toHaveBeenCalledTimes(1);
  });

  it('reports unavailable, drops the copy, and never presents when no viewer handles the type', async () => {
    fileSystem.behavior.canPreview = false;
    const copy = ownedCopy('file:///cache/session-file-parts/part-5-report.pdf');
    downloadRemoteFile.mockResolvedValue(copy);

    const outcome = await previewRemoteDocument({
      key: 'part-5',
      url: 'https://r2.example.com/report.pdf',
      mimeType: 'application/pdf',
      filename: 'report.pdf',
    });

    expect(outcome).toBe('unavailable');
    expect(copy.deleteFile).toHaveBeenCalledTimes(1);
    expect(registerTempFile).not.toHaveBeenCalled();
    expect(filesFor(copy.uri)[0]?.preview).not.toHaveBeenCalled();
  });

  it('reports a failed open when the viewer rejects the presentation', async () => {
    fileSystem.behavior.previewError = new Error('File preview is already in progress');
    const copy = ownedCopy('file:///cache/session-file-parts/part-6-report.pdf');
    downloadRemoteFile.mockResolvedValue(copy);

    const outcome = await previewRemoteDocument({
      key: 'part-6',
      url: 'https://r2.example.com/report.pdf',
      mimeType: 'application/pdf',
      filename: 'report.pdf',
    });

    expect(outcome).toBe('failed');
    expect(copy.deleteFile).toHaveBeenCalledTimes(1);
    expect(registerTempFile).not.toHaveBeenCalled();
  });

  it('reports a failed open when the download fails', async () => {
    downloadRemoteFile.mockRejectedValue(new Error('download-failed'));

    const outcome = await previewRemoteDocument({
      key: 'part-7',
      url: 'https://r2.example.com/report.pdf',
      mimeType: 'application/pdf',
      filename: 'report.pdf',
    });

    expect(outcome).toBe('failed');
    expect(registerTempFile).not.toHaveBeenCalled();
  });

  it.each(['download-too-large', 'download-url-blocked'] as const)(
    'reports file-unavailable when the download cannot succeed (%s)',
    async reason => {
      downloadRemoteFile.mockRejectedValue(new ShareRemoteFileModule.ShareRemoteFileError(reason));

      const outcome = await previewRemoteDocument({
        key: 'part-8',
        url: 'https://r2.example.com/report.pdf',
        mimeType: 'application/pdf',
        filename: 'report.pdf',
      });

      expect(outcome).toBe('file-unavailable');
      expect(registerTempFile).not.toHaveBeenCalled();
    }
  );

  it('reports a failed open instead of throwing on an unreadable uri', async () => {
    fileSystem.File.mockImplementationOnce(function FileUnreadable() {
      throw new Error('invalid uri');
    });

    const outcome = await previewRemoteDocument({
      key: 'part-16',
      url: 'file:///cache/session-file-parts/broken',
      mimeType: 'application/pdf',
      filename: 'broken.pdf',
    });

    expect(outcome).toBe('failed');
    expect(registerTempFile).not.toHaveBeenCalled();
  });

  it('presents a cache copy under the canonical extension when the name has none', async () => {
    const outcome = await previewRemoteDocument({
      key: 'part-13',
      url: 'file:///cache/session-file-parts/part-13-summary',
      mimeType: 'application/pdf',
      filename: 'summary',
    });

    expect(outcome).toBe('opened');
    const source = filesFor('file:///cache/session-file-parts/part-13-summary')[0];
    const presented = filesFor(cacheUriFor('doc-private-part-13', 'summary.pdf'))[0];
    expect(source?.copy).toHaveBeenCalledWith(presented, { overwrite: true });
    expect(source?.preview).not.toHaveBeenCalled();
    expect(source?.delete).not.toHaveBeenCalled();
    expect(presented?.canPreview).toHaveBeenCalledWith({ mimeType: 'application/pdf' });
    expect(registerTempFile).toHaveBeenCalledWith(
      cacheUriFor('doc-private-part-13', 'summary.pdf')
    );
  });

  it('deletes the canonical copy and skips the viewer when the platform cannot present it', async () => {
    fileSystem.behavior.canPreview = false;

    const outcome = await previewRemoteDocument({
      key: 'part-14',
      url: 'file:///cache/session-file-parts/part-14-summary.tmp',
      mimeType: 'application/pdf',
      filename: 'summary.tmp',
    });

    expect(outcome).toBe('unavailable');
    const presented = filesFor(cacheUriFor('doc-private-part-14', 'summary.pdf'))[0];
    expect(presented?.delete).toHaveBeenCalledTimes(1);
    expect(presented?.preview).not.toHaveBeenCalled();
    expect(registerTempFile).not.toHaveBeenCalled();
  });

  it('reports a failed open when the canonical copy cannot be written', async () => {
    fileSystem.File.mockImplementationOnce(function FileCopyFails() {
      return {
        uri: 'file:///cache/session-file-parts/part-15-summary',
        exists: true,
        extension: '',
        canPreview: vi.fn(),
        preview: vi.fn(),
        write: vi.fn(),
        copy: vi.fn(() => Promise.reject(new Error('copy-failed'))),
        delete: vi.fn(),
      };
    });

    const outcome = await previewRemoteDocument({
      key: 'part-15',
      url: 'file:///cache/session-file-parts/part-15-summary',
      mimeType: 'application/pdf',
      filename: 'summary',
    });

    expect(outcome).toBe('failed');
    expect(registerTempFile).not.toHaveBeenCalled();
  });

  it('reports a failed open for a copy that does not exist', async () => {
    fileSystem.behavior.exists = false;

    const outcome = await previewRemoteDocument({
      key: 'part-8',
      url: 'file:///tmp/attachments/session/user/message/report.pdf',
      mimeType: 'application/pdf',
      filename: 'report.pdf',
    });

    expect(outcome).toBe('failed');
    expect(
      filesFor('file:///tmp/attachments/session/user/message/report.pdf')[0]?.preview
    ).not.toHaveBeenCalled();
  });

  it('never downloads an unsupported type', async () => {
    const outcome = await previewRemoteDocument({
      key: 'part-9',
      url: 'https://r2.example.com/bundle.zip',
      mimeType: 'application/zip',
      filename: 'bundle.zip',
    });

    expect(outcome).toBe('unavailable');
    expect(downloadRemoteFile).not.toHaveBeenCalled();
  });

  it('drops the copy and skips the viewer while a sign-out is pending', async () => {
    const copy = ownedCopy('file:///cache/session-file-parts/part-10b-report.pdf');
    downloadRemoteFile.mockImplementation(() => {
      setSignOutActive(true);
      return Promise.resolve(copy);
    });

    const outcome = await previewRemoteDocument({
      key: 'part-10b',
      url: 'https://r2.example.com/report.pdf',
      mimeType: 'application/pdf',
      filename: 'report.pdf',
    });

    expect(outcome).toBe('account-changed');
    expect(copy.deleteFile).toHaveBeenCalledTimes(1);
    expect(fileSystem.instances).toHaveLength(0);
    expect(registerTempFile).not.toHaveBeenCalled();
  });

  it('drops the copy and skips the viewer when the account changes during the download', async () => {
    const copy = ownedCopy('file:///cache/session-file-parts/part-10-report.pdf');
    downloadRemoteFile.mockImplementation(() => {
      authEpoch.value += 1;
      return Promise.resolve(copy);
    });

    const outcome = await previewRemoteDocument({
      key: 'part-10',
      url: 'https://r2.example.com/report.pdf',
      mimeType: 'application/pdf',
      filename: 'report.pdf',
    });

    expect(outcome).toBe('account-changed');
    expect(copy.deleteFile).toHaveBeenCalledTimes(1);
    expect(fileSystem.instances).toHaveLength(0);
    expect(registerTempFile).not.toHaveBeenCalled();
  });

  it('drops the copy and skips the viewer when the account changes during the preview check', async () => {
    const copy = ownedCopy('file:///cache/session-file-parts/part-11-report.pdf');
    downloadRemoteFile.mockResolvedValue(copy);

    fileSystem.File.mockImplementationOnce(function FileAccountChange() {
      return {
        uri: copy.uri,
        exists: true,
        extension: '.pdf',
        canPreview: vi.fn(() => {
          authEpoch.value += 1;
          return Promise.resolve(true);
        }),
        preview: vi.fn(),
        write: vi.fn(),
        copy: vi.fn(),
        delete: vi.fn(),
      };
    });

    const outcome = await previewRemoteDocument({
      key: 'part-11',
      url: 'https://r2.example.com/report.pdf',
      mimeType: 'application/pdf',
      filename: 'report.pdf',
    });

    expect(outcome).toBe('account-changed');
    expect(copy.deleteFile).toHaveBeenCalledTimes(1);
    expect(registerTempFile).not.toHaveBeenCalled();
  });

  it('keeps the presented copy when the account changes during the handoff', async () => {
    const copy = ownedCopy('file:///cache/session-file-parts/part-17-report.pdf');
    downloadRemoteFile.mockResolvedValue(copy);

    fileSystem.File.mockImplementationOnce(function FileAccountChangeOnPreview() {
      return {
        uri: copy.uri,
        exists: true,
        extension: '.pdf',
        canPreview: vi.fn(() => Promise.resolve(true)),
        preview: vi.fn(() => {
          authEpoch.value += 1;
          return Promise.resolve();
        }),
        write: vi.fn(),
        copy: vi.fn(),
        delete: vi.fn(),
      };
    });

    const outcome = await previewRemoteDocument({
      key: 'part-17',
      url: 'https://r2.example.com/report.pdf',
      mimeType: 'application/pdf',
      filename: 'report.pdf',
    });

    expect(outcome).toBe('account-changed');
    expect(copy.deleteFile).not.toHaveBeenCalled();
    expect(registerTempFile).not.toHaveBeenCalled();
  });

  it('drops a data URL copy and skips the viewer when the cache clears during the write', async () => {
    const write = Promise.withResolvers<undefined>();
    const deleteSpy = vi.fn();
    fileSystem.File.mockImplementationOnce(function FilePendingClear(
      _directory: unknown,
      filename?: string
    ) {
      const instance = {
        uri: `file:///cache/session-file-parts/${filename ?? ''}`,
        exists: true,
        get extension() {
          const dot = instance.uri.lastIndexOf('.');
          return dot === -1 ? '' : instance.uri.slice(dot);
        },
        canPreview: vi.fn(() => Promise.resolve(true)),
        preview: vi.fn(() => Promise.resolve()),
        write: vi.fn(() => write.promise),
        copy: vi.fn(() => Promise.resolve()),
        delete: deleteSpy,
      };
      fileSystem.instances.push(instance as unknown as (typeof fileSystem.instances)[number]);
      return instance;
    });

    const pending = previewRemoteDocument({
      key: 'part-clear-write',
      url: 'data:application/pdf;base64,QUJD',
      mimeType: 'application/pdf',
      filename: 'report',
    });
    await vi.waitFor(() => {
      expect(
        fileSystem.instances.some(
          instance =>
            instance.uri.includes('part-clear-write') && instance.write.mock.calls.length > 0
        )
      ).toBe(true);
    });
    clearFilePartCache();
    write.resolve(undefined);

    expect(await pending).toBe('account-changed');
    expect(deleteSpy).toHaveBeenCalled();
    expect(registerTempFile).not.toHaveBeenCalled();
    expect(fileSystem.directoryDelete).toHaveBeenCalledTimes(1);
    expect(
      fileSystem.instances.some(
        instance =>
          instance.uri.includes('part-clear-write') && instance.preview.mock.calls.length > 0
      )
    ).toBe(false);
  });

  it('drops a canonical copy and skips the viewer when the cache clears during the copy', async () => {
    const copy = Promise.withResolvers<undefined>();
    const sourceCopy = vi.fn(() => copy.promise);
    const sourceDelete = vi.fn();
    const sourceUri = 'file:///cache/session-file-parts/part-clear-copy-summary';
    fileSystem.File.mockImplementationOnce(function FileSource() {
      const instance = {
        uri: sourceUri,
        exists: true,
        extension: '',
        canPreview: vi.fn(() => Promise.resolve(true)),
        preview: vi.fn(() => Promise.resolve()),
        write: vi.fn(() => Promise.resolve()),
        copy: sourceCopy,
        delete: sourceDelete,
      };
      fileSystem.instances.push(instance as unknown as (typeof fileSystem.instances)[number]);
      return instance;
    });

    const pending = previewRemoteDocument({
      key: 'part-clear-copy',
      url: sourceUri,
      mimeType: 'application/pdf',
      filename: 'summary',
    });
    await vi.waitFor(() => {
      expect(sourceCopy).toHaveBeenCalled();
    });
    clearFilePartCache();
    copy.resolve(undefined);

    expect(await pending).toBe('account-changed');
    const destination = filesFor(cacheUriFor('doc-private-part-clear-copy', 'summary.pdf'))[0];
    expect(destination?.delete).toHaveBeenCalled();
    expect(destination?.preview).not.toHaveBeenCalled();
    expect(sourceDelete).not.toHaveBeenCalled();
    expect(registerTempFile).not.toHaveBeenCalled();
    expect(fileSystem.directoryDelete).toHaveBeenCalledTimes(1);
  });

  it('drops a downloaded copy when the cache clears during the download', async () => {
    const download = Promise.withResolvers<{ uri: string; delete: () => void }>();
    const deleteSpy = vi.fn();
    downloadRemoteFile.mockReturnValueOnce(download.promise);
    // The transfer creates the cache directory before the cache clear runs.
    fileSystem.directory.exists = true;
    fileSystem.directory.files.add(
      'file:///cache/session-file-parts/part-clear-download-report.pdf'
    );

    const pending = previewRemoteDocument({
      key: 'part-clear-download',
      url: 'https://r2.example.com/report.pdf',
      mimeType: 'application/pdf',
      filename: 'report.pdf',
    });
    clearFilePartCache();
    download.resolve({
      uri: 'file:///cache/session-file-parts/part-clear-download-report.pdf',
      delete: () => {
        deleteSpy();
      },
    });

    expect(await pending).toBe('account-changed');
    expect(deleteSpy).toHaveBeenCalledTimes(1);
    expect(registerTempFile).not.toHaveBeenCalled();
    expect(fileSystem.directoryDelete).toHaveBeenCalledTimes(1);
  });

  it('drops a data URL preview when the account changes while the payload is hashing', async () => {
    const digest = Promise.withResolvers<string>();
    vi.mocked(digestStringAsync).mockImplementationOnce(() => digest.promise);
    const pending = previewRemoteDocument({
      key: 'part-hash-fence',
      url: 'data:application/pdf;base64,QUJD',
      mimeType: 'application/pdf',
      filename: 'report',
    });
    await vi.waitFor(() => {
      expect(digestStringAsync).toHaveBeenCalledTimes(1);
    });
    clearFilePartCache();
    digest.resolve('fingerprint');

    expect(await pending).toBe('account-changed');
    expect(fileSystem.instances).toHaveLength(0);
    expect(registerTempFile).not.toHaveBeenCalled();
  });

  it('ignores a repeated tap while the first preview is materializing', async () => {
    const pending = Promise.withResolvers<{ uri: string; delete: () => void }>();
    downloadRemoteFile.mockReturnValue(pending.promise);

    const first = previewRemoteDocument({
      key: 'part-12',
      url: 'https://r2.example.com/report.pdf',
      mimeType: 'application/pdf',
      filename: 'report.pdf',
    });
    const second = await previewRemoteDocument({
      key: 'part-12',
      url: 'https://r2.example.com/report.pdf',
      mimeType: 'application/pdf',
      filename: 'report.pdf',
    });

    expect(second).toBe('busy');
    expect(downloadRemoteFile).toHaveBeenCalledTimes(1);

    const copy = ownedCopy('file:///cache/session-file-parts/part-12-report.pdf');
    pending.resolve(copy);
    expect(await first).toBe('opened');
    expect(downloadRemoteFile).toHaveBeenCalledTimes(1);
  });

  it('reuses a fresh http preview copy across repeat opens and renewed signatures', async () => {
    const copy = ownedCopy('file:///cache/session-file-parts/part-http-report.pdf');
    downloadRemoteFile.mockResolvedValue(copy);
    const open = (signature: string) =>
      previewRemoteDocument({
        key: 'part-http',
        url: `${allowedDocumentUrl('bucket/report.pdf')}?X-Amz-Signature=${signature}`,
        mimeType: 'application/pdf',
        filename: 'report.pdf',
      });

    expect(await open('first')).toBe('opened');
    expect(await open('second')).toBe('opened');

    expect(downloadRemoteFile).toHaveBeenCalledTimes(1);
    expect(registerTempFile).toHaveBeenCalledTimes(2);
    expect(registerTempFile).toHaveBeenNthCalledWith(1, copy.uri);
    expect(registerTempFile).toHaveBeenNthCalledWith(2, copy.uri);
    expect(callsFor(copy.uri, 'preview')).toBe(2);
  });

  it('reports file-unavailable for an oversized data URL preview without writing a cache file', async () => {
    const oversized = {
      length: 300 * 1024 * 1024,
      startsWith: (search: string) => 'data:application/pdf;base64,'.startsWith(search),
      endsWith: () => false,
      slice: (start: number, end?: number) =>
        start === 0 && end !== undefined ? 'data:application/pdf;base64,'.slice(start, end) : '',
    } as unknown as string;

    expect(
      await previewRemoteDocument({
        key: 'part-oversized-data',
        url: oversized,
        mimeType: 'application/pdf',
        filename: 'big.pdf',
      })
    ).toBe('file-unavailable');
    expect(fileSystem.instances).toHaveLength(0);
    expect(digestStringAsync).not.toHaveBeenCalled();
  });

  it('reuses a fresh data URL preview without rewriting the cache file', async () => {
    const uri = cacheUriFor('doc-private-part-data', 'report.pdf');
    const open = () =>
      previewRemoteDocument({
        key: 'part-data',
        url: 'data:application/pdf;base64,QUJD',
        mimeType: 'application/pdf',
        filename: 'report',
      });

    expect(await open()).toBe('opened');
    expect(await open()).toBe('opened');

    expect(callsFor(uri, 'write')).toBe(1);
    expect(callsFor(uri, 'preview')).toBe(2);
    expect(registerTempFile).toHaveBeenCalledTimes(2);
  });

  it('keys data URL previews by payload fingerprint', async () => {
    const uri = cacheUriFor('doc-private-part-fingerprint', 'report.pdf');
    const open = (payload: string) =>
      previewRemoteDocument({
        key: 'part-fingerprint',
        url: `data:application/pdf;base64,${payload}`,
        mimeType: 'application/pdf',
        filename: 'report',
      });

    expect(await open('QUJD')).toBe('opened');
    expect(await open('QUJF')).toBe('opened');
    expect(await open('QUJF')).toBe('opened');

    expect(callsFor(uri, 'write')).toBe(2);
    expect(callsFor(uri, 'preview')).toBe(3);
  });

  it('does not reuse a cached data URL for a colliding same-length payload', async () => {
    const base = 'Q'.repeat(2052);
    const colliding = `R${'Q'.repeat(1023)}O${'Q'.repeat(1023)}RQQQ`;
    expect(colliding).toHaveLength(base.length);
    const uri = cacheUriFor('doc-private-part-collision', 'report.pdf');
    const open = (payload: string) =>
      previewRemoteDocument({
        key: 'part-collision',
        url: `data:application/pdf;base64,${payload}`,
        mimeType: 'application/pdf',
        filename: 'report',
      });

    expect(await open(base)).toBe('opened');
    expect(await open(colliding)).toBe('opened');

    expect(callsFor(uri, 'write')).toBe(2);
    expect(digestStringAsync).toHaveBeenCalledWith(CryptoDigestAlgorithm.SHA256, base);
    expect(digestStringAsync).toHaveBeenCalledWith(CryptoDigestAlgorithm.SHA256, colliding);
  });

  it('writes an untrusted data URL preview under the public namespace', async () => {
    const open = (untrusted: boolean) =>
      previewRemoteDocument({
        key: 'part-public-data',
        url: 'data:application/pdf;base64,QUJD',
        mimeType: 'application/pdf',
        filename: 'report',
        untrusted,
      });
    const privateUri = cacheUriFor('doc-private-part-public-data', 'report.pdf');
    const publicUri = cacheUriFor('doc-public-part-public-data', 'report.pdf');

    expect(await open(false)).toBe('opened');
    expect(await open(true)).toBe('opened');
    expect(await open(true)).toBe('opened');

    expect(callsFor(privateUri, 'write')).toBe(1);
    expect(callsFor(publicUri, 'write')).toBe(1);
    expect(callsFor(privateUri, 'preview')).toBe(1);
    expect(callsFor(publicUri, 'preview')).toBe(2);
    expect(registerTempFile).toHaveBeenCalledWith(publicUri);
  });

  it('re-materializes a data URL preview after another payload overwrites the same file', async () => {
    const uri = cacheUriFor('doc-private-part-overwrite', 'report.pdf');
    const open = (payload: string) =>
      previewRemoteDocument({
        key: 'part-overwrite',
        url: `data:application/pdf;base64,${payload}`,
        mimeType: 'application/pdf',
        filename: 'report',
      });

    expect(await open('QUJD')).toBe('opened');
    expect(await open('QUJF')).toBe('opened');
    expect(await open('QUJD')).toBe('opened');

    expect(callsFor(uri, 'write')).toBe(3);
    expect(callsFor(uri, 'preview')).toBe(3);
  });

  it('evicts a cached copy whose file is missing and re-materializes it', async () => {
    const copy = ownedCopy('file:///cache/session-file-parts/part-missing-report.pdf');
    downloadRemoteFile.mockResolvedValue(copy);
    const open = () =>
      previewRemoteDocument({
        key: 'part-missing',
        url: allowedDocumentUrl('bucket/missing.pdf'),
        mimeType: 'application/pdf',
        filename: 'report.pdf',
      });

    expect(await open()).toBe('opened');
    fileSystem.File.mockImplementationOnce(function MissingCachedFile() {
      return {
        uri: copy.uri,
        exists: false,
        extension: '.pdf',
        canPreview: vi.fn(),
        preview: vi.fn(),
        write: vi.fn(),
        copy: vi.fn(),
        delete: vi.fn(),
      };
    });

    expect(await open()).toBe('opened');
    expect(downloadRemoteFile).toHaveBeenCalledTimes(2);
  });

  it('refreshes the inactivity TTL on a cache hit and deletes the expired file', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const copy = ownedCopy('file:///cache/session-file-parts/doc-private-part-ttl-report.pdf');
    downloadRemoteFile.mockResolvedValue(copy);
    const open = () =>
      previewRemoteDocument({
        key: 'part-ttl',
        url: allowedDocumentUrl('bucket/ttl.pdf'),
        mimeType: 'application/pdf',
        filename: 'report.pdf',
      });

    expect(await open()).toBe('opened');
    vi.advanceTimersByTime(DOCUMENT_PREVIEW_CACHE_TTL_MS - 1);
    expect(await open()).toBe('opened');
    expect(downloadRemoteFile).toHaveBeenCalledTimes(1);
    // Past the creation-time TTL but inside the refreshed inactivity window.
    vi.advanceTimersByTime(1);
    expect(await open()).toBe('opened');
    expect(downloadRemoteFile).toHaveBeenCalledTimes(1);
    expect(callsFor(copy.uri, 'delete')).toBe(0);
    vi.advanceTimersByTime(DOCUMENT_PREVIEW_CACHE_TTL_MS + 1);
    expect(await open()).toBe('opened');
    expect(downloadRemoteFile).toHaveBeenCalledTimes(2);
    expect(callsFor(copy.uri, 'delete')).toBeGreaterThan(0);
  });

  it('keeps an earlier presented copy on disk when another document opens', async () => {
    const firstUri = 'file:///cache/session-file-parts/doc-private-part-first-first.pdf';
    const secondUri = 'file:///cache/session-file-parts/doc-private-part-second-second.pdf';
    const firstCopy = ownedCopy(firstUri);
    const secondCopy = ownedCopy(secondUri);
    downloadRemoteFile.mockImplementation(({ cacheFilename }: { cacheFilename: string }) =>
      Promise.resolve(cacheFilename.includes('first') ? firstCopy : secondCopy)
    );
    const open = (key: string, path: string) =>
      previewRemoteDocument({
        key,
        url: allowedDocumentUrl(`bucket/${path}`),
        mimeType: 'application/pdf',
        filename: path,
      });

    expect(await open('part-first', 'first.pdf')).toBe('opened');
    expect(await open('part-second', 'second.pdf')).toBe('opened');
    fileSystem.behavior.canPreview = false;
    expect(await open('part-first', 'first.pdf')).toBe('unavailable');

    expect(downloadRemoteFile).toHaveBeenCalledTimes(2);
    expect(firstCopy.deleteFile).not.toHaveBeenCalled();
    expect(secondCopy.deleteFile).not.toHaveBeenCalled();
    expect(callsFor(firstUri, 'delete')).toBe(0);
    expect(callsFor(secondUri, 'delete')).toBe(0);
  });

  it('keeps a presented copy on disk when a repeat preview fails', async () => {
    const copy = ownedCopy('file:///cache/session-file-parts/doc-private-part-repeat-report.pdf');
    downloadRemoteFile.mockResolvedValue(copy);
    const open = () =>
      previewRemoteDocument({
        key: 'part-repeat',
        url: allowedDocumentUrl('bucket/repeat.pdf'),
        mimeType: 'application/pdf',
        filename: 'report.pdf',
      });

    expect(await open()).toBe('opened');
    fileSystem.behavior.previewError = new Error('File preview is already in progress');
    expect(await open()).toBe('failed');
    expect(downloadRemoteFile).toHaveBeenCalledTimes(1);
    expect(copy.deleteFile).not.toHaveBeenCalled();
    expect(callsFor(copy.uri, 'delete')).toBe(0);
  });

  it('deletes a presented copy on cache clear after a failed repeat preview evicted its entry', async () => {
    const copy = ownedCopy(
      'file:///cache/session-file-parts/doc-private-part-repeat-clear-report.pdf'
    );
    downloadRemoteFile.mockResolvedValue(copy);
    const open = () =>
      previewRemoteDocument({
        key: 'part-repeat-clear',
        url: allowedDocumentUrl('bucket/repeat-clear.pdf'),
        mimeType: 'application/pdf',
        filename: 'report.pdf',
      });

    expect(await open()).toBe('opened');
    fileSystem.behavior.previewError = new Error('File preview is already in progress');
    expect(await open()).toBe('failed');
    expect(downloadRemoteFile).toHaveBeenCalledTimes(1);
    expect(copy.deleteFile).not.toHaveBeenCalled();
    expect(callsFor(copy.uri, 'delete')).toBe(0);
    clearDocumentPreviewCache();
    expect(callsFor(copy.uri, 'delete')).toBeGreaterThan(0);
  });

  it('deletes an expired presented copy whose cache entry was already evicted', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const copy = ownedCopy(
      'file:///cache/session-file-parts/doc-private-part-repeat-expired-report.pdf'
    );
    const other = ownedCopy('file:///cache/session-file-parts/doc-private-part-other-other.pdf');
    downloadRemoteFile.mockResolvedValueOnce(copy).mockResolvedValueOnce(other);
    const open = (key: string, filename: string) =>
      previewRemoteDocument({
        key,
        url: allowedDocumentUrl(`bucket/${filename}`),
        mimeType: 'application/pdf',
        filename,
      });

    expect(await open('part-repeat-expired', 'report.pdf')).toBe('opened');
    fileSystem.behavior.previewError = new Error('File preview is already in progress');
    expect(await open('part-repeat-expired', 'report.pdf')).toBe('failed');
    expect(downloadRemoteFile).toHaveBeenCalledTimes(1);
    expect(copy.deleteFile).not.toHaveBeenCalled();
    expect(callsFor(copy.uri, 'delete')).toBe(0);
    fileSystem.behavior.previewError = null;
    vi.advanceTimersByTime(DOCUMENT_PREVIEW_CACHE_TTL_MS + 1);
    expect(await open('part-other', 'other.pdf')).toBe('opened');
    expect(callsFor(copy.uri, 'delete')).toBeGreaterThan(0);
  });

  it('deletes a presented copy whose entry was evicted when the auth fence changes', async () => {
    const first = ownedCopy('file:///cache/session-file-parts/doc-private-part-fence-first.pdf');
    const second = ownedCopy('file:///cache/session-file-parts/doc-private-part-fence-second.pdf');
    downloadRemoteFile.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    const open = () =>
      previewRemoteDocument({
        key: 'part-fence',
        url: allowedDocumentUrl('bucket/fence.pdf'),
        mimeType: 'application/pdf',
        filename: 'fence.pdf',
      });

    expect(await open()).toBe('opened');
    fileSystem.behavior.previewError = new Error('File preview is already in progress');
    expect(await open()).toBe('failed');
    fileSystem.behavior.previewError = null;
    expect(downloadRemoteFile).toHaveBeenCalledTimes(1);
    expect(first.deleteFile).not.toHaveBeenCalled();
    expect(callsFor(first.uri, 'delete')).toBe(0);
    authEpoch.value += 1;
    expect(await open()).toBe('opened');
    expect(callsFor(first.uri, 'delete')).toBeGreaterThan(0);
  });

  it('clears cached copies and their files at an account boundary', async () => {
    const copy = ownedCopy('file:///cache/session-file-parts/doc-private-part-clear-report.pdf');
    downloadRemoteFile.mockResolvedValue(copy);
    const open = () =>
      previewRemoteDocument({
        key: 'part-clear',
        url: allowedDocumentUrl('bucket/clear.pdf'),
        mimeType: 'application/pdf',
        filename: 'report.pdf',
      });

    expect(await open()).toBe('opened');
    clearDocumentPreviewCache();
    expect(callsFor(copy.uri, 'delete')).toBeGreaterThan(0);
    expect(await open()).toBe('opened');
    expect(downloadRemoteFile).toHaveBeenCalledTimes(2);
  });

  it('does not delete sibling cache files that share the attachment key', async () => {
    const docUri = 'file:///cache/session-file-parts/doc-private-part-owned-report.pdf';
    const siblingUri = 'file:///cache/session-file-parts/part-owned-report.pdf';
    fileSystem.directory.files.add(docUri);
    fileSystem.directory.files.add(siblingUri);
    downloadRemoteFile.mockResolvedValue(ownedCopy(docUri));

    expect(
      await previewRemoteDocument({
        key: 'part-owned',
        url: allowedDocumentUrl('bucket/owned.pdf'),
        mimeType: 'application/pdf',
        filename: 'report.pdf',
      })
    ).toBe('opened');
    clearDocumentPreviewCache();

    expect(callsFor(docUri, 'delete')).toBeGreaterThan(0);
    expect(fileSystem.directory.files.has(docUri)).toBe(false);
    expect(callsFor(siblingUri, 'delete')).toBe(0);
    expect(fileSystem.directory.files.has(siblingUri)).toBe(true);
  });

  it('isolates public transcript previews from trusted preview copies', async () => {
    downloadRemoteFile.mockImplementation(({ cacheFilename }: { cacheFilename: string }) => {
      const uri = `file:///cache/session-file-parts/${cacheFilename}`;
      fileSystem.directory.files.add(uri);
      return Promise.resolve(ownedCopy(uri));
    });
    const open = (untrusted: boolean) =>
      previewRemoteDocument({
        key: 'part-shared',
        url: allowedDocumentUrl('bucket/shared.pdf'),
        mimeType: 'application/pdf',
        filename: 'shared.pdf',
        untrusted,
      });

    expect(await open(false)).toBe('opened');
    expect(await open(false)).toBe('opened');
    expect(downloadRemoteFile).toHaveBeenCalledTimes(1);
    expect(await open(true)).toBe('opened');
    expect(downloadRemoteFile).toHaveBeenCalledTimes(2);
    expect(await open(false)).toBe('opened');
    expect(downloadRemoteFile).toHaveBeenCalledTimes(2);

    const filenames = downloadRemoteFile.mock.calls.map(
      call => (call[0] as { cacheFilename: string }).cacheFilename
    );
    expect(filenames[0]).toBe(cacheFilenameFor('doc-private-part-shared', 'shared.pdf'));
    expect(filenames[1]).toBe(cacheFilenameFor('doc-public-part-shared', 'shared.pdf'));
  });

  it('keeps the cache bounded and evicts the least recently used copy', async () => {
    expect(DOCUMENT_PREVIEW_CACHE_MAX_ENTRIES).toBe(64);
    downloadRemoteFile.mockImplementation(({ cacheFilename }: { cacheFilename: string }) => {
      const uri = `file:///cache/session-file-parts/${cacheFilename}`;
      fileSystem.directory.files.add(uri);
      return Promise.resolve(ownedCopy(uri));
    });
    const open = (index: number) =>
      previewRemoteDocument({
        key: `part-lru-${index}`,
        url: allowedDocumentUrl(`bucket/lru-${index}.pdf`),
        mimeType: 'application/pdf',
        filename: `file-${index}.pdf`,
      });

    const opened = await Promise.all(
      Array.from({ length: DOCUMENT_PREVIEW_CACHE_MAX_ENTRIES }, (_, index) => open(index))
    );
    expect(opened).toEqual(
      Array.from({ length: DOCUMENT_PREVIEW_CACHE_MAX_ENTRIES }, () => 'opened')
    );
    expect(downloadRemoteFile).toHaveBeenCalledTimes(64);
    expect(await open(0)).toBe('opened');
    expect(downloadRemoteFile).toHaveBeenCalledTimes(64);
    expect(await open(64)).toBe('opened');
    expect(downloadRemoteFile).toHaveBeenCalledTimes(65);
    expect(
      fileSystem.directory.files.has(cacheUriFor('doc-private-part-lru-1', 'file-1.pdf'))
    ).toBe(false);

    expect(await open(1)).toBe('opened');
    expect(downloadRemoteFile).toHaveBeenCalledTimes(66);
    expect(await open(0)).toBe('opened');
    expect(downloadRemoteFile).toHaveBeenCalledTimes(66);
  });

  it('invalidates cached preview copies when the auth epoch changes', async () => {
    const uris: string[] = [];
    downloadRemoteFile.mockImplementation(({ cacheFilename }: { cacheFilename: string }) => {
      const uri = `file:///cache/session-file-parts/${cacheFilename}`;
      uris.push(uri);
      fileSystem.directory.files.add(uri);
      return Promise.resolve(ownedCopy(uri));
    });
    const open = () =>
      previewRemoteDocument({
        key: 'part-auth',
        url: allowedDocumentUrl('bucket/auth.pdf'),
        mimeType: 'application/pdf',
        filename: 'report.pdf',
      });

    expect(await open()).toBe('opened');
    authEpoch.value += 1;
    expect(await open()).toBe('opened');

    expect(downloadRemoteFile).toHaveBeenCalledTimes(2);
    expect(uris[0]).not.toBe(uris[1]);
    expect(fileSystem.directory.files.has(uris[0] as string)).toBe(false);
  });

  it('invalidates cached preview copies when shared cache storage clears', async () => {
    downloadRemoteFile.mockImplementation(({ cacheFilename }: { cacheFilename: string }) => {
      const uri = `file:///cache/session-file-parts/${cacheFilename}`;
      fileSystem.directory.files.add(uri);
      return Promise.resolve(ownedCopy(uri));
    });
    const open = () =>
      previewRemoteDocument({
        key: 'part-gen',
        url: allowedDocumentUrl('bucket/gen.pdf'),
        mimeType: 'application/pdf',
        filename: 'report.pdf',
      });

    expect(await open()).toBe('opened');
    clearFilePartCache();
    expect(await open()).toBe('opened');

    expect(downloadRemoteFile).toHaveBeenCalledTimes(2);
    expect(downloadRemoteFile).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        cacheFilename: cacheFilenameFor('doc-private-part-gen-g1', 'report.pdf'),
      })
    );
  });

  it('keeps a shared disk copy referenced by file-part preview when document cache clears', async () => {
    const sharedUri = 'file:///cache/session-file-parts/doc-private-part-shared-report.pdf';
    fileSystem.directory.files.add(sharedUri);
    const input = {
      partId: 'part-shared',
      url: allowedDocumentUrl('bucket/shared-report.pdf'),
      epoch: 0,
      untrusted: false,
    };
    storePreviewCopy(input, sharedUri);
    downloadRemoteFile.mockResolvedValue(ownedCopy(sharedUri));

    expect(
      await previewRemoteDocument({
        key: 'part-shared',
        url: allowedDocumentUrl('bucket/shared-report.pdf'),
        mimeType: 'application/pdf',
        filename: 'report.pdf',
      })
    ).toBe('opened');

    clearDocumentPreviewCache();

    expect(callsFor(sharedUri, 'delete')).toBe(0);
    expect(fileSystem.directory.files.has(sharedUri)).toBe(true);
    expect(findPreviewCopy(input)?.file.uri).toBe(sharedUri);

    evictPreviewCopy(previewCopyCacheKey(input) as string);
    expect(callsFor(sharedUri, 'delete')).toBeGreaterThan(0);
  });

  it('drops both preview indexes and presented marks immediately when shared storage clears', async () => {
    const uri = 'file:///cache/session-file-parts/doc-private-part-storage-clear-report.pdf';
    fileSystem.directory.files.add(uri);
    const input = {
      partId: 'part-storage-clear',
      url: allowedDocumentUrl('bucket/storage-clear.pdf'),
      epoch: 0,
      untrusted: false,
    };
    storePreviewCopy(input, uri);
    downloadRemoteFile.mockResolvedValue(ownedCopy(uri));

    expect(
      await previewRemoteDocument({
        key: 'part-storage-clear',
        url: allowedDocumentUrl('bucket/storage-clear.pdf'),
        mimeType: 'application/pdf',
        filename: 'report.pdf',
      })
    ).toBe('opened');

    clearFilePartCacheStorage();

    expect(callsFor(uri, 'delete')).toBeGreaterThan(0);
    expect(fileSystem.directory.files.has(uri)).toBe(false);
    expect(findPreviewCopy(input)).toBeUndefined();
  });

  it('evicts a cached copy when the platform cannot present it', async () => {
    const copy = ownedCopy('file:///cache/session-file-parts/part-unavailable-report.pdf');
    downloadRemoteFile.mockResolvedValue(copy);
    const open = () =>
      previewRemoteDocument({
        key: 'part-unavailable',
        url: allowedDocumentUrl('bucket/unavailable.pdf'),
        mimeType: 'application/pdf',
        filename: 'report.pdf',
      });

    expect(await open()).toBe('opened');
    fileSystem.behavior.canPreview = false;
    expect(await open()).toBe('unavailable');
    expect(downloadRemoteFile).toHaveBeenCalledTimes(1);
    expect(callsFor(copy.uri, 'delete')).toBe(0);
    fileSystem.behavior.canPreview = true;
    expect(await open()).toBe('opened');
    expect(downloadRemoteFile).toHaveBeenCalledTimes(2);
  });

  it('evicts a cached copy when the viewer rejects the presentation', async () => {
    const copy = ownedCopy('file:///cache/session-file-parts/part-rejected-report.pdf');
    downloadRemoteFile.mockResolvedValue(copy);
    const open = () =>
      previewRemoteDocument({
        key: 'part-rejected',
        url: allowedDocumentUrl('bucket/rejected.pdf'),
        mimeType: 'application/pdf',
        filename: 'report.pdf',
      });

    expect(await open()).toBe('opened');
    fileSystem.behavior.previewError = new Error('viewer busy');
    expect(await open()).toBe('failed');
    expect(downloadRemoteFile).toHaveBeenCalledTimes(1);
    expect(callsFor(copy.uri, 'delete')).toBe(0);
    fileSystem.behavior.previewError = null;
    expect(await open()).toBe('opened');
    expect(downloadRemoteFile).toHaveBeenCalledTimes(2);
  });

  it('stores a preview copy only after the viewer opens it', async () => {
    const copy = ownedCopy('file:///cache/session-file-parts/part-not-stored-report.pdf');
    downloadRemoteFile.mockResolvedValue(copy);
    const open = () =>
      previewRemoteDocument({
        key: 'part-not-stored',
        url: allowedDocumentUrl('bucket/not-stored.pdf'),
        mimeType: 'application/pdf',
        filename: 'report.pdf',
      });

    fileSystem.behavior.previewError = new Error('viewer busy');
    expect(await open()).toBe('failed');
    fileSystem.behavior.previewError = null;
    expect(await open()).toBe('opened');
    expect(downloadRemoteFile).toHaveBeenCalledTimes(2);
  });

  it('keeps an open viewer copy when the account changes before handoff', async () => {
    const copy = ownedCopy('file:///cache/session-file-parts/part-before-handoff-report.pdf');
    downloadRemoteFile.mockResolvedValue(copy);
    const open = () =>
      previewRemoteDocument({
        key: 'part-before-handoff',
        url: allowedDocumentUrl('bucket/before-handoff.pdf'),
        mimeType: 'application/pdf',
        filename: 'report.pdf',
      });

    expect(await open()).toBe('opened');
    fileSystem.File.mockImplementationOnce(function CachedLookupFile() {
      return {
        uri: copy.uri,
        exists: true,
        extension: '.pdf',
        canPreview: vi.fn(),
        preview: vi.fn(),
        write: vi.fn(),
        copy: vi.fn(),
        delete: vi.fn(),
      };
    });
    fileSystem.File.mockImplementationOnce(function CachedPresentedFile() {
      return {
        uri: copy.uri,
        exists: true,
        extension: '.pdf',
        canPreview: vi.fn(() => {
          authEpoch.value += 1;
          return Promise.resolve(true);
        }),
        preview: vi.fn(),
        write: vi.fn(),
        copy: vi.fn(),
        delete: vi.fn(),
      };
    });

    expect(await open()).toBe('account-changed');
    expect(registerTempFile).toHaveBeenCalledTimes(1);
    expect(callsFor(copy.uri, 'delete')).toBe(0);
    expect(await open()).toBe('opened');
    expect(downloadRemoteFile).toHaveBeenCalledTimes(2);
  });

  it('never caches disallowed artifact URLs', async () => {
    const copy = ownedCopy('file:///cache/session-file-parts/part-denied-report.pdf');
    downloadRemoteFile.mockResolvedValue(copy);
    const open = () =>
      previewRemoteDocument({
        key: 'part-denied',
        url: 'https://r2.example.com/report.pdf',
        mimeType: 'application/pdf',
        filename: 'report.pdf',
      });

    expect(await open()).toBe('opened');
    expect(await open()).toBe('opened');
    expect(downloadRemoteFile).toHaveBeenCalledTimes(2);
  });
});

describe('previewLocalDocument', () => {
  it('presents the composer copy and never deletes it', async () => {
    const outcome = await previewLocalDocument({
      key: 'chip-1',
      uri: 'file:///cache/local-picker/chip-1-report.pdf',
      mimeType: 'application/pdf',
      filename: 'report.pdf',
    });

    expect(outcome).toBe('opened');
    const [file] = filesFor('file:///cache/local-picker/chip-1-report.pdf');
    expect(file?.canPreview).toHaveBeenCalledWith({ mimeType: 'application/pdf' });
    expect(file?.preview).toHaveBeenCalledWith({
      mimeType: 'application/pdf',
      title: 'report.pdf',
    });
    expect(file?.delete).not.toHaveBeenCalled();
    expect(registerTempFile).not.toHaveBeenCalled();
  });

  it('reports unavailable and keeps the chip file when the device has no viewer', async () => {
    fileSystem.behavior.canPreview = false;

    const outcome = await previewLocalDocument({
      key: 'chip-2',
      uri: 'file:///cache/local-picker/chip-2-report.pdf',
      mimeType: 'application/pdf',
      filename: 'report.pdf',
    });

    expect(outcome).toBe('unavailable');
    expect(
      filesFor('file:///cache/local-picker/chip-2-report.pdf')[0]?.delete
    ).not.toHaveBeenCalled();
  });

  it('reports unavailable for a text attachment without touching the file', async () => {
    const outcome = await previewLocalDocument({
      key: 'chip-3',
      uri: 'file:///cache/local-picker/chip-3-notes.txt',
      mimeType: 'text/plain',
      filename: 'notes.txt',
    });

    expect(outcome).toBe('unavailable');
    expect(filesFor('file:///cache/local-picker/chip-3-notes.txt')).toHaveLength(0);
  });

  it('keeps a repeat local canonical copy on disk after the presentation TTL expires', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const sourceUri = 'file:///cache/local-picker/chip-summary';
    const destinationUri = cacheUriFor('doc-private-chip-summary', 'summary.pdf');
    const preview = () =>
      previewLocalDocument({
        key: 'chip-summary',
        uri: sourceUri,
        mimeType: 'application/pdf',
        filename: 'summary',
      });

    expect(await preview()).toBe('opened');
    vi.advanceTimersByTime(DOCUMENT_PREVIEW_CACHE_TTL_MS + 1);
    expect(await preview()).toBe('opened');

    expect(callsFor(destinationUri, 'preview')).toBe(2);
    expect(callsFor(destinationUri, 'delete')).toBe(0);
    expect(registerTempFile).toHaveBeenCalledTimes(2);
  });
});
