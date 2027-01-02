/* eslint-disable max-lines -- one suite: the transfer's streaming, deadline, and failure boundaries plus the share naming contract read against one fake disk */
// eslint-disable-next-line import/no-nodejs-modules -- Compare generated cache filenames against Node's independent digest.
import { createHash } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import {
  downloadRemoteFile,
  getSafeCacheFilename,
  getShareFailureKind,
  SHARE_DOWNLOAD_MAX_BYTES,
  shareLocalFile,
  shareMaterializedRemoteFile,
  shareRemoteFile,
  ShareRemoteFileError,
} from '@/lib/share-remote-file';
import { utf8ByteLength } from '@/lib/utf8-utils';
import { isAllowedArtifactUrl } from '@/lib/url-authority';

const R2_URL = `https://${['e115', 'e769', 'bcdd', '4c3d', '66af', '59d3', '332c', 'b394'].join(
  ''
)}.r2.cloudflarestorage.com`;

type FileRecord = {
  uri: string;
  exists: boolean;
  bytes: number[];
  deleted: boolean;
  aborted: boolean;
};

const fileSystem = vi.hoisted(() => {
  const records = new Map<string, FileRecord>();
  const behavior = { writeError: null as Error | null, moveError: null as Error | null };

  function recordFor(uri: string): FileRecord {
    const existing = records.get(uri);
    if (existing !== undefined) {
      return existing;
    }
    const created: FileRecord = { uri, exists: false, bytes: [], deleted: false, aborted: false };
    records.set(uri, created);
    return created;
  }

  const Directory = vi.fn(function DirectoryMock(base: string, name: string) {
    return {
      uri: `${base}/${name}`,
      create: vi.fn(),
    };
  });

  const File = vi.fn(function FileMock(base: { uri: string } | string, name?: string) {
    const uri = typeof base === 'string' ? base : `${base.uri}/${name ?? ''}`;
    const record = recordFor(uri);
    return {
      uri,
      get exists() {
        return record.exists;
      },
      create: vi.fn(() => {
        record.exists = true;
        record.bytes = [];
        record.deleted = false;
        record.aborted = false;
      }),
      writableStream: () =>
        new WritableStream<Uint8Array>({
          write(chunk) {
            if (behavior.writeError !== null) {
              throw behavior.writeError;
            }
            for (const byte of chunk) {
              record.bytes.push(byte);
            }
          },
          abort() {
            record.aborted = true;
          },
        }),
      move: (destination: { uri: string }) => {
        if (behavior.moveError !== null) {
          return Promise.reject(behavior.moveError);
        }
        const target = recordFor(destination.uri);
        target.exists = true;
        target.bytes = [...record.bytes];
        target.deleted = false;
        record.exists = false;
        record.bytes = [];
        return Promise.resolve();
      },
      delete: () => {
        record.exists = false;
        record.bytes = [];
        record.deleted = true;
      },
    };
  });

  return {
    Directory,
    File,
    Paths: { cache: 'file:///cache' },
    records,
    recordFor,
    behavior,
    reset() {
      records.clear();
      behavior.writeError = null;
      behavior.moveError = null;
    },
  };
});

const expoSharingMock = vi.hoisted(() => ({
  isAvailableAsync: vi.fn(),
  shareAsync: vi.fn(),
}));

const expoFetchMock = vi.hoisted(() => vi.fn());

const tempFileRegistryMock = vi.hoisted(() => ({
  registerTempFile: vi.fn(),
  replaceTempFile: vi.fn(),
}));

vi.mock('expo-file-system', () => ({
  Directory: fileSystem.Directory,
  File: fileSystem.File,
  FileMode: { WriteOnly: 'w' },
  Paths: fileSystem.Paths,
}));

vi.mock('expo/fetch', () => ({ fetch: expoFetchMock }));

vi.mock('expo-sharing', () => ({
  isAvailableAsync: expoSharingMock.isAvailableAsync,
  shareAsync: expoSharingMock.shareAsync,
}));

vi.mock('@/lib/temp-file-registry', () => ({
  registerTempFile: tempFileRegistryMock.registerTempFile,
  replaceTempFile: tempFileRegistryMock.replaceTempFile,
}));

function okResponse(bytes: Uint8Array<ArrayBuffer>): {
  ok: boolean;
  status: number;
  body: ReadableStream<Uint8Array>;
} {
  return { ok: true, status: 200, body: new Blob([bytes]).stream() };
}

function downloadInput(cacheFilename = 'shared-a.pdf') {
  return {
    url: 'https://example.com/a.pdf',
    cacheDirectoryName: 'invoices',
    cacheFilename,
  };
}

/** The rejection a transfer ended with. A transfer that resolves fails the case. */
async function transferFailure(run: Promise<unknown>): Promise<unknown> {
  try {
    await run;
  } catch (error) {
    return error;
  }
  throw new Error('expected the transfer to fail');
}

function survivingAttempts(): FileRecord[] {
  return [...fileSystem.records.values()].filter(
    record => record.uri.includes('.part-') && record.exists
  );
}

/** The attempt records, whether or not they still exist. */
function survivingOrDeletedAttempts(): FileRecord[] {
  return [...fileSystem.records.values()].filter(record => record.uri.includes('.part-'));
}

function shareInput() {
  return {
    url: 'https://example.com/a.pdf',
    cacheDirectoryName: 'invoices',
    cacheKey: 'in_1',
    filename: 'a.pdf',
  };
}

/** Every file the module left on disk, whether or not it is an attempt copy. */
function survivingRecords(): FileRecord[] {
  return [...fileSystem.records.values()].filter(record => record.exists);
}

beforeEach(() => {
  vi.clearAllMocks();
  fileSystem.reset();
  setSignOutActive(false);
  expoSharingMock.isAvailableAsync.mockResolvedValue(true);
  expoSharingMock.shareAsync.mockResolvedValue(undefined);
});

afterEach(() => {
  setSignOutActive(false);
});

function expectedDigest(id: string, filename: string): string {
  return createHash('sha256')
    .update(JSON.stringify([id, filename]))
    .digest('hex');
}

describe('getSafeCacheFilename', () => {
  it('bounds cache filenames and preserves the extension', () => {
    const id = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
    const filename = `${'a'.repeat(508)}.pdf`;
    const cacheFilename = getSafeCacheFilename({ id, filename });

    expect(utf8ByteLength(cacheFilename)).toBeLessThanOrEqual(255);
    expect(cacheFilename.startsWith(`${id}-${expectedDigest(id, filename)}-`)).toBe(true);
    expect(cacheFilename.endsWith('.pdf')).toBe(true);
  });

  it('replaces path punctuation and embeds the input digest', () => {
    const id = 'inv/1';
    const filename = 'a b.pdf';
    expect(getSafeCacheFilename({ id, filename })).toBe(
      `inv_1-${expectedDigest(id, filename)}-a_b.pdf`
    );
  });

  it('keeps distinct ids and filenames on distinct cache paths', () => {
    const cases: [{ id: string; filename: string }, { id: string; filename: string }][] = [
      [
        { id: 'inv/1', filename: 'a.pdf' },
        { id: 'inv:1', filename: 'a.pdf' },
      ],
      [
        { id: 'inv/1', filename: 'a.pdf' },
        { id: 'inv_1', filename: 'a.pdf' },
      ],
      [
        { id: 'ID-1', filename: 'a.pdf' },
        { id: 'id-1', filename: 'a.pdf' },
      ],
      [
        { id: 'a-b', filename: 'c.pdf' },
        { id: 'a', filename: 'b-c.pdf' },
      ],
      [
        { id: 'a', filename: 'a/b.pdf' },
        { id: 'a', filename: 'a_b.pdf' },
      ],
      [
        { id: '', filename: 'a.pdf' },
        { id: '   ', filename: 'a.pdf' },
      ],
      [
        { id: '', filename: 'a.pdf' },
        { id: 'attachment', filename: 'a.pdf' },
      ],
      [
        { id: '   ', filename: 'a.pdf' },
        { id: 'attachment', filename: 'a.pdf' },
      ],
      [
        { id: ' trimmed', filename: 'a.pdf' },
        { id: 'trimmed', filename: 'a.pdf' },
      ],
      [
        { id: '附件', filename: 'a.pdf' },
        { id: '_', filename: 'a.pdf' },
      ],
      [
        { id: `${'x'.repeat(300)}a`, filename: 'a.pdf' },
        { id: `${'x'.repeat(300)}b`, filename: 'a.pdf' },
      ],
    ];

    for (const [first, second] of cases) {
      const firstFilename = getSafeCacheFilename(first);
      const secondFilename = getSafeCacheFilename(second);
      expect(firstFilename).not.toBe(secondFilename);
      expect(firstFilename.toLowerCase()).not.toBe(secondFilename.toLowerCase());
      expect(utf8ByteLength(firstFilename)).toBeLessThanOrEqual(255);
      expect(utf8ByteLength(secondFilename)).toBeLessThanOrEqual(255);
      expect(firstFilename).toMatch(/^[a-zA-Z0-9._-]+$/);
      expect(secondFilename).toMatch(/^[a-zA-Z0-9._-]+$/);
    }
  });

  it('stays deterministic and preserves the extension for a long id', () => {
    const id = 'z'.repeat(300);
    const filename = `${'a'.repeat(300)}.pdf`;
    const first = getSafeCacheFilename({ id, filename });
    const second = getSafeCacheFilename({ id, filename });

    expect(first).toBe(second);
    expect(utf8ByteLength(first)).toBeLessThanOrEqual(255);
    expect(first.endsWith('.pdf')).toBe(true);
    expect(first).toContain(`-${expectedDigest(id, filename)}-`);
  });
});

describe('shareLocalFile', () => {
  it('throws sharing-unavailable when the platform cannot share', async () => {
    expoSharingMock.isAvailableAsync.mockResolvedValue(false);

    await expect(shareLocalFile('file:///tmp/a.pdf')).rejects.toMatchObject({
      reason: 'sharing-unavailable',
    });
    expect(expoSharingMock.shareAsync).not.toHaveBeenCalled();
  });

  it('presents the native share sheet when sharing is available', async () => {
    await shareLocalFile('file:///tmp/a.pdf');
    expect(expoSharingMock.shareAsync).toHaveBeenCalledWith('file:///tmp/a.pdf', undefined);
  });

  it('passes mimeType to shareAsync when provided', async () => {
    await shareLocalFile('file:///tmp/a.pdf', { mimeType: 'application/pdf' });
    expect(expoSharingMock.shareAsync).toHaveBeenCalledWith('file:///tmp/a.pdf', {
      mimeType: 'application/pdf',
    });
  });

  it('does not pass mimeType when omitted', async () => {
    await shareLocalFile('file:///tmp/b.png');
    expect(expoSharingMock.shareAsync).toHaveBeenCalledWith('file:///tmp/b.png', undefined);
  });

  it('does not open the share sheet and keeps a borrowed file when the auth epoch changes while checking availability', async () => {
    const available = Promise.withResolvers<boolean>();
    expoSharingMock.isAvailableAsync.mockReturnValueOnce(available.promise);
    const record = fileSystem.recordFor('file:///tmp/a.pdf');
    record.exists = true;

    const sharing = shareLocalFile('file:///tmp/a.pdf');
    bumpAuthEpoch();
    available.resolve(true);
    await expect(sharing).resolves.toBe('cancelled');

    expect(expoSharingMock.shareAsync).not.toHaveBeenCalled();
    expect(fileSystem.recordFor('file:///tmp/a.pdf').exists).toBe(true);
  });

  it('does not open the share sheet while a sign-out is pending before the epoch moves', async () => {
    const available = Promise.withResolvers<boolean>();
    expoSharingMock.isAvailableAsync.mockReturnValueOnce(available.promise);
    const record = fileSystem.recordFor('file:///tmp/a.pdf');
    record.exists = true;

    const sharing = shareLocalFile('file:///tmp/a.pdf');
    setSignOutActive(true);
    available.resolve(true);
    await expect(sharing).resolves.toBe('cancelled');

    expect(expoSharingMock.shareAsync).not.toHaveBeenCalled();
    expect(fileSystem.recordFor('file:///tmp/a.pdf').exists).toBe(true);
  });

  it('treats a share as completed once the sheet opened even if the account changes while it is open', async () => {
    expoSharingMock.shareAsync.mockImplementationOnce(() => {
      bumpAuthEpoch();
      return Promise.resolve();
    });

    await expect(shareLocalFile('file:///tmp/a.pdf')).resolves.toBeUndefined();

    expect(expoSharingMock.shareAsync).toHaveBeenCalledTimes(1);
  });

  it('treats a share as completed when a pending sign-out reverts while the sheet is open', async () => {
    expoSharingMock.shareAsync.mockImplementationOnce(() => {
      setSignOutActive(true);
      setSignOutActive(false);
      return Promise.resolve();
    });

    await expect(shareLocalFile('file:///tmp/a.pdf')).resolves.toBeUndefined();

    expect(expoSharingMock.shareAsync).toHaveBeenCalledTimes(1);
  });
});

describe('shareMaterializedRemoteFile', () => {
  it('keeps the temp file for the TTL reap after a successful share', async () => {
    const deleted: string[] = [];
    await shareMaterializedRemoteFile(
      {
        uri: 'file:///cache/org-invoices/a.pdf',
        delete: () => {
          deleted.push('file:///cache/org-invoices/a.pdf');
        },
      },
      async () => {
        await Promise.resolve();
      }
    );
    expect(deleted).toEqual([]);
    expect(tempFileRegistryMock.registerTempFile).toHaveBeenCalledWith(
      'file:///cache/org-invoices/a.pdf'
    );
  });

  it('deletes the temp file after share failures', async () => {
    const deleted: string[] = [];
    await expect(
      shareMaterializedRemoteFile(
        {
          uri: 'file:///cache/org-invoices/a.pdf',
          delete: () => {
            deleted.push('file:///cache/org-invoices/a.pdf');
          },
        },
        async () => {
          await Promise.resolve();
          throw new Error('share failed');
        }
      )
    ).rejects.toThrow('share failed');
    expect(deleted).toEqual(['file:///cache/org-invoices/a.pdf']);
    expect(tempFileRegistryMock.registerTempFile).not.toHaveBeenCalled();
  });

  it('preserves the original share error when cleanup also fails', async () => {
    const deleted: string[] = [];
    await expect(
      shareMaterializedRemoteFile(
        {
          uri: 'file:///cache/org-invoices/a.pdf',
          delete: () => {
            deleted.push('file:///cache/org-invoices/a.pdf');
            throw new Error('cleanup failed');
          },
        },
        async () => {
          await Promise.resolve();
          throw new Error('share failed');
        }
      )
    ).rejects.toThrow('share failed');
    expect(deleted).toEqual(['file:///cache/org-invoices/a.pdf']);
    expect(tempFileRegistryMock.registerTempFile).not.toHaveBeenCalled();
  });

  it('keeps the copy and registers it for the reap when the auth epoch changes during sharing', async () => {
    const share = Promise.withResolvers<undefined>();
    const deleted: string[] = [];
    const sharing = shareMaterializedRemoteFile(
      {
        uri: 'file:///cache/org-invoices/a.pdf',
        delete: () => {
          deleted.push('file:///cache/org-invoices/a.pdf');
        },
      },
      () => share.promise
    );
    bumpAuthEpoch();
    share.resolve(undefined);
    await expect(sharing).resolves.toBeUndefined();

    expect(deleted).toEqual([]);
    expect(tempFileRegistryMock.registerTempFile).toHaveBeenCalledWith(
      'file:///cache/org-invoices/a.pdf'
    );
  });

  it('keeps the copy and registers it for the reap while a sign-out is pending during sharing', async () => {
    const share = Promise.withResolvers<undefined>();
    const deleted: string[] = [];
    const sharing = shareMaterializedRemoteFile(
      {
        uri: 'file:///cache/org-invoices/a.pdf',
        delete: () => {
          deleted.push('file:///cache/org-invoices/a.pdf');
        },
      },
      () => share.promise
    );
    setSignOutActive(true);
    share.resolve(undefined);
    await expect(sharing).resolves.toBeUndefined();

    expect(deleted).toEqual([]);
    expect(tempFileRegistryMock.registerTempFile).toHaveBeenCalledWith(
      'file:///cache/org-invoices/a.pdf'
    );
  });

  it('deletes an owned copy and skips the sheet when the auth epoch changes while checking availability', async () => {
    const available = Promise.withResolvers<boolean>();
    expoSharingMock.isAvailableAsync.mockReturnValueOnce(available.promise);
    const deleted: string[] = [];
    const sharing = shareMaterializedRemoteFile({
      uri: 'file:///cache/org-invoices/a.pdf',
      delete: () => {
        deleted.push('file:///cache/org-invoices/a.pdf');
      },
    });
    bumpAuthEpoch();
    available.resolve(true);
    await expect(sharing).resolves.toBe('cancelled');

    expect(expoSharingMock.shareAsync).not.toHaveBeenCalled();
    expect(deleted).toEqual(['file:///cache/org-invoices/a.pdf']);
    expect(tempFileRegistryMock.registerTempFile).not.toHaveBeenCalled();
  });
});

describe('downloadRemoteFile', () => {
  it('streams the body into the final file and returns a deletable copy', async () => {
    expoFetchMock.mockResolvedValue(okResponse(new Uint8Array([1, 2, 3])));

    const result = await downloadRemoteFile(downloadInput());

    expect(result.uri).toBe('file:///cache/invoices/shared-a.pdf');
    expect(fileSystem.recordFor('file:///cache/invoices/shared-a.pdf').bytes).toEqual([1, 2, 3]);
    // The attempt copy is gone once the bytes are moved onto the final name.
    expect(survivingAttempts()).toEqual([]);

    result.delete();
    expect(fileSystem.recordFor('file:///cache/invoices/shared-a.pdf').exists).toBe(false);
  });

  it('registers the attempt copy before the transfer and re-keys it to the destination after it', async () => {
    // Snapshot the registry at the moment the request opens: the attempt's
    // registration is only observable as already done from inside the fetch,
    // not merely first in call order.
    const registeredWhenFetchStarted: string[][] = [];
    expoFetchMock.mockImplementation(() => {
      registeredWhenFetchStarted.push(
        tempFileRegistryMock.registerTempFile.mock.calls.map(([uri]) => uri as string)
      );
      return Promise.resolve(okResponse(new Uint8Array([1, 2, 3])));
    });

    const result = await downloadRemoteFile(downloadInput());

    const attemptUris = [...fileSystem.records.keys()].filter(uri => uri.includes('.part-'));
    expect(attemptUris).toHaveLength(1);
    const [attemptUri] = attemptUris;
    // A deadline reject while the writable stream still holds the attempt, or a
    // filesystem error, is cleaned up by the reap, so the uri must be known
    // before any of that can happen.
    expect(registeredWhenFetchStarted).toEqual([[attemptUri]]);

    // The completed copy was moved onto the destination name the share sheet is
    // handed, so the reap follows that uri and not the attempt's.
    expect(result.uri).toBe('file:///cache/invoices/shared-a.pdf');
    expect(tempFileRegistryMock.replaceTempFile).toHaveBeenCalledTimes(1);
    expect(tempFileRegistryMock.replaceTempFile).toHaveBeenCalledWith(attemptUri, result.uri);
    // No dead attempt entry is left behind for the reaper, and the download
    // itself never registers the destination alongside it.
    expect(tempFileRegistryMock.registerTempFile).toHaveBeenCalledTimes(1);
    expect(tempFileRegistryMock.registerTempFile).toHaveBeenCalledWith(attemptUri);

    await shareMaterializedRemoteFile(result, async () => {
      await Promise.resolve();
    });
    expect(tempFileRegistryMock.registerTempFile).toHaveBeenCalledWith(result.uri);
  });

  it.each([
    'http://example.com/a.pdf',
    'https://127.0.0.1/a.pdf',
    'https://169.254.169.254/latest/meta-data',
  ])('refuses %s when the caller names no origin', async url => {
    const failure = await transferFailure(downloadRemoteFile({ ...downloadInput(), url }));

    expect(failure).toMatchObject({ reason: 'download-url-blocked' });
    expect(expoFetchMock).not.toHaveBeenCalled();
  });

  it('refuses a redirect into the local network when the caller names no origin', async () => {
    expoFetchMock.mockResolvedValue({
      ok: false,
      status: 302,
      headers: new Headers({ location: 'https://192.168.0.1/a.pdf' }),
      body: null,
    });

    const failure = await transferFailure(downloadRemoteFile(downloadInput()));

    expect(failure).toMatchObject({ reason: 'download-url-blocked' });
    expect(expoFetchMock).toHaveBeenCalledTimes(1);
  });

  it('bounds the request with the deadline signal', async () => {
    expoFetchMock.mockResolvedValue(okResponse(new Uint8Array([1])));

    await downloadRemoteFile(downloadInput());

    const [, init] = expoFetchMock.mock.calls[0] as [string, { signal: AbortSignal }];
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('rejects a non-2xx response as download-http-status carrying the status', async () => {
    expoFetchMock.mockResolvedValue({ ok: false, status: 404, body: null });

    const failure = await transferFailure(downloadRemoteFile(downloadInput()));

    expect(failure).toBeInstanceOf(ShareRemoteFileError);
    expect(failure).toMatchObject({ reason: 'download-http-status', httpStatus: 404 });
    // A status is a fact about the response, not a wrapped failure.
    expect((failure as ShareRemoteFileError).cause).toBeUndefined();
    expect(survivingRecords()).toEqual([]);
  });
  it('keeps the HTTP status when releasing a failed response body rejects', async () => {
    const cancel = vi.fn(() => Promise.reject(new Error('stream closed')));
    expoFetchMock.mockResolvedValue({ ok: false, status: 404, body: { cancel } });

    const failure = await transferFailure(downloadRemoteFile(downloadInput()));

    expect(failure).toBeInstanceOf(ShareRemoteFileError);
    expect(failure).toMatchObject({ reason: 'download-http-status', httpStatus: 404 });
    expect((failure as ShareRemoteFileError).cause).toBeUndefined();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(survivingRecords()).toEqual([]);
  });

  it('classifies a rejected fetch as download-network and keeps the cause', async () => {
    const networkError = new Error('network down');
    expoFetchMock.mockRejectedValue(networkError);

    const failure = await transferFailure(downloadRemoteFile(downloadInput()));

    expect(failure).toMatchObject({ reason: 'download-network' });
    expect((failure as ShareRemoteFileError).cause).toBe(networkError);
    expect(survivingRecords()).toEqual([]);
  });

  it('classifies a body-stream rejection as download-network', async () => {
    const streamError = new Error('socket reset');
    expoFetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      body: new ReadableStream<Uint8Array>({
        pull() {
          throw streamError;
        },
      }),
    });

    const failure = await transferFailure(downloadRemoteFile(downloadInput()));

    expect(failure).toMatchObject({ reason: 'download-network' });
    expect((failure as ShareRemoteFileError).cause).toBe(streamError);
    expect(survivingRecords()).toEqual([]);
  });

  it('rejects a transfer that never settles as download-timeout and leaves no attempt file', async () => {
    expoFetchMock.mockReturnValue(new Promise<never>(() => undefined));

    const failure = await transferFailure(
      downloadRemoteFile({ ...downloadInput(), deadlineMs: 10 })
    );

    expect(failure).toMatchObject({ reason: 'download-timeout' });
    expect(survivingAttempts()).toEqual([]);
    expect(survivingRecords()).toEqual([]);
  });

  it('reads an expo cancel with no caller abort as download-timeout', async () => {
    const canceled = Object.assign(new Error('Fetch request has been canceled'), {
      name: 'FetchRequestCanceledException',
    });
    expoFetchMock.mockRejectedValue(canceled);

    const failure = await transferFailure(downloadRemoteFile(downloadInput()));

    expect(failure).toMatchObject({ reason: 'download-timeout' });
    expect((failure as ShareRemoteFileError).cause).toBe(canceled);
  });

  it('classifies a local write failure as download-failed with the write error as cause', async () => {
    expoFetchMock.mockResolvedValue(okResponse(new Uint8Array([1, 2, 3])));
    fileSystem.behavior.writeError = new Error('disk full');

    const failure = await transferFailure(downloadRemoteFile(downloadInput()));

    expect(failure).toMatchObject({ reason: 'download-failed' });
    expect(((failure as ShareRemoteFileError).cause as Error).message).toBe('disk full');
    expect(survivingRecords()).toEqual([]);
  });

  it('surfaces a failed move and leaves the destination holding its old bytes', async () => {
    const destination = fileSystem.recordFor('file:///cache/invoices/shared-a.pdf');
    destination.exists = true;
    destination.bytes = [9, 9, 9];
    expoFetchMock.mockResolvedValue(okResponse(new Uint8Array([1, 2, 3])));
    fileSystem.behavior.moveError = new Error('no space left on device');

    const failure = await transferFailure(downloadRemoteFile(downloadInput()));

    expect(failure).toBeInstanceOf(ShareRemoteFileError);
    // A move is local work, not the transport: the surface retries, but the
    // reason says the file could not be placed.
    expect(failure).toMatchObject({ reason: 'download-failed' });
    expect(destination.exists).toBe(true);
    expect(destination.bytes).toEqual([9, 9, 9]);
    // The half-placed attempt copy is dropped rather than left on disk.
    expect(survivingAttempts()).toEqual([]);
    // The attempt stays registered for the reaper, and the registry is not
    // re-keyed to a destination the copy never reached.
    const [attempt] = survivingOrDeletedAttempts();
    expect(attempt).toBeDefined();
    expect(tempFileRegistryMock.registerTempFile).toHaveBeenCalledWith(attempt?.uri);
    expect(tempFileRegistryMock.replaceTempFile).not.toHaveBeenCalled();
  });

  it('keeps an existing copy when the transfer fails', async () => {
    const existing = fileSystem.recordFor('file:///cache/invoices/shared-a.pdf');
    existing.exists = true;
    existing.bytes = [9, 9, 9];
    expoFetchMock.mockRejectedValue(new Error('network down'));

    await expect(downloadRemoteFile(downloadInput())).rejects.toBeInstanceOf(ShareRemoteFileError);

    expect(existing.exists).toBe(true);
    expect(existing.bytes).toEqual([9, 9, 9]);
  });

  it('propagates a caller abort unchanged and leaves no attempt file', async () => {
    const controller = new AbortController();
    const reason = new Error('the caller gave up');
    controller.abort(reason);

    const failure = await transferFailure(
      downloadRemoteFile({
        ...downloadInput(),
        signal: controller.signal,
      })
    );

    expect(failure).toBe(reason);
    expect(expoFetchMock).not.toHaveBeenCalled();
    expect(survivingAttempts()).toEqual([]);
  });

  it('keeps download-too-large when releasing an oversized body rejects', async () => {
    const cancel = vi.fn(() => Promise.reject(new Error('stream closed')));
    expoFetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({
        'content-length': String(SHARE_DOWNLOAD_MAX_BYTES + 1),
      }),
      body: { cancel },
    });

    const failure = await transferFailure(downloadRemoteFile(downloadInput()));

    expect(failure).toMatchObject({ reason: 'download-too-large' });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(survivingAttempts()).toEqual([]);
    expect(survivingRecords()).toEqual([]);
  });

  it('rejects a Content-Length above the default cap and releases the body', async () => {
    const cancel = vi.fn();
    expoFetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({
        'content-length': String(SHARE_DOWNLOAD_MAX_BYTES + 1),
      }),
      body: { cancel },
    });

    const failure = await transferFailure(downloadRemoteFile(downloadInput()));

    expect(failure).toMatchObject({ reason: 'download-too-large' });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(survivingAttempts()).toEqual([]);
    expect(survivingRecords()).toEqual([]);
  });

  it('aborts streaming once cumulative bytes exceed the cap before writing the chunk', async () => {
    let cancelled = false;
    expoFetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]));
          controller.enqueue(new Uint8Array([4, 5, 6]));
        },
        cancel() {
          cancelled = true;
        },
      }),
    });

    const failure = await transferFailure(downloadRemoteFile({ ...downloadInput(), maxBytes: 4 }));

    expect(failure).toMatchObject({ reason: 'download-too-large' });
    expect(cancelled).toBe(true);
    expect(
      [...fileSystem.records.values()].some(
        record => record.uri.includes('.part-') && record.aborted
      )
    ).toBe(true);
    expect(survivingAttempts()).toEqual([]);
    expect(survivingRecords()).toEqual([]);
  });

  it('allows an uncapped transfer when maxBytes is null', async () => {
    expoFetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({
        'content-length': String(SHARE_DOWNLOAD_MAX_BYTES + 1),
      }),
      body: new Blob([new Uint8Array([1, 2, 3])]).stream(),
    });

    const result = await downloadRemoteFile({ ...downloadInput(), maxBytes: null });

    expect(fileSystem.recordFor(result.uri).bytes).toEqual([1, 2, 3]);
  });

  it('rejects a disallowed initial URL before creating files or fetching', async () => {
    const isAllowedUrl = vi.fn(() => false);

    const failure = await transferFailure(downloadRemoteFile({ ...downloadInput(), isAllowedUrl }));

    expect(failure).toMatchObject({ reason: 'download-url-blocked' });
    expect(isAllowedUrl).toHaveBeenCalledWith('https://example.com/a.pdf');
    expect(expoFetchMock).not.toHaveBeenCalled();
    expect(survivingAttempts()).toEqual([]);
    expect(survivingRecords()).toEqual([]);
  });

  it('blocks a redirect to a disallowed origin and cancels the redirect body', async () => {
    const r2Url = `${R2_URL}/attachments/a.pdf`;
    const cancel = vi.fn();
    expoFetchMock.mockResolvedValue({
      ok: false,
      status: 302,
      headers: new Headers({ location: 'https://outside.example/steal' }),
      body: { cancel },
    });

    const failure = await transferFailure(
      downloadRemoteFile({
        ...downloadInput(),
        url: r2Url,
        isAllowedUrl: isAllowedArtifactUrl,
      })
    );

    expect(failure).toMatchObject({ reason: 'download-url-blocked' });
    expect(getShareFailureKind(failure)).toBe('file-unavailable');
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(expoFetchMock).toHaveBeenCalledTimes(1);
    const [, init] = expoFetchMock.mock.calls[0] as [string, { redirect?: string }];
    expect(init.redirect).toBe('manual');
    expect(survivingRecords()).toEqual([]);
  });

  it('blocks a redirect even when releasing its body rejects', async () => {
    const r2Url = `${R2_URL}/attachments/a.pdf`;
    const cancel = vi.fn(() => Promise.reject(new Error('stream closed')));
    expoFetchMock.mockResolvedValue({
      ok: false,
      status: 302,
      headers: new Headers({ location: 'https://outside.example/steal' }),
      body: { cancel },
    });

    const failure = await transferFailure(
      downloadRemoteFile({
        ...downloadInput(),
        url: r2Url,
        isAllowedUrl: isAllowedArtifactUrl,
      })
    );

    expect(failure).toMatchObject({ reason: 'download-url-blocked' });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(survivingRecords()).toEqual([]);
  });

  it('follows an allowed R2 redirect chain and rejects excessive hops', async () => {
    const r2Url = `${R2_URL}/attachments/a.pdf`;
    const redirect = {
      ok: false,
      status: 302,
      headers: new Headers({ location: '/attachments/b.pdf' }),
      body: new Blob([]).stream(),
    };
    expoFetchMock
      .mockResolvedValueOnce(redirect)
      .mockResolvedValueOnce(okResponse(new Uint8Array([7, 8])));

    const result = await downloadRemoteFile({
      ...downloadInput(),
      url: r2Url,
      isAllowedUrl: isAllowedArtifactUrl,
    });

    expect(expoFetchMock).toHaveBeenCalledTimes(2);
    const [secondUrl] = expoFetchMock.mock.calls[1] as [string];
    expect(secondUrl).toBe(`${R2_URL}/attachments/b.pdf`);
    expect(fileSystem.recordFor(result.uri).bytes).toEqual([7, 8]);

    fileSystem.reset();
    expoFetchMock.mockReset();
    expoFetchMock.mockResolvedValue(redirect);
    const blocked = await transferFailure(
      downloadRemoteFile({
        ...downloadInput(),
        url: r2Url,
        isAllowedUrl: isAllowedArtifactUrl,
      })
    );
    expect(blocked).toMatchObject({ reason: 'download-url-blocked' });
    expect(expoFetchMock).toHaveBeenCalledTimes(6);
    expect(survivingRecords()).toEqual([]);
  });

  it('resolves redirects through a caller-supplied allowlist instead of the R2 allowlist', async () => {
    const isAllowedUrl = (url: string) => url.startsWith('https://downloads.example/');
    expoFetchMock
      .mockResolvedValueOnce({
        ok: false,
        status: 302,
        headers: new Headers({ location: 'https://downloads.example/b.pdf' }),
        body: new Blob([]).stream(),
      })
      .mockResolvedValueOnce(okResponse(new Uint8Array([7, 8])));

    const result = await downloadRemoteFile({
      ...downloadInput(),
      url: 'https://downloads.example/a.pdf',
      isAllowedUrl,
    });

    expect(expoFetchMock).toHaveBeenCalledTimes(2);
    const [secondUrl] = expoFetchMock.mock.calls[1] as [string];
    expect(secondUrl).toBe('https://downloads.example/b.pdf');
    expect(fileSystem.recordFor(result.uri).bytes).toEqual([7, 8]);
  });
});

describe('shareRemoteFile', () => {
  it('downloads then shares a remote file', async () => {
    expoFetchMock.mockResolvedValue(okResponse(new Uint8Array([1, 2, 3])));

    await shareRemoteFile(shareInput());

    expect(expoSharingMock.shareAsync).toHaveBeenCalledTimes(1);
    const [sharedUri] = expoSharingMock.shareAsync.mock.calls[0] as [string, unknown];
    expect(
      sharedUri.startsWith(`file:///cache/invoices/in_1-${expectedDigest('in_1', 'a.pdf')}-a`)
    ).toBe(true);
    expect(sharedUri.endsWith('.pdf')).toBe(true);
    expect(tempFileRegistryMock.registerTempFile).toHaveBeenCalledWith(sharedUri);
  });

  it('deletes the materialized copy without sharing when the auth epoch changes during download', async () => {
    expoFetchMock.mockImplementationOnce(() => {
      bumpAuthEpoch();
      return Promise.resolve(okResponse(new Uint8Array([1, 2, 3])));
    });

    await expect(shareRemoteFile(shareInput())).resolves.toBe('cancelled');

    expect(expoSharingMock.shareAsync).not.toHaveBeenCalled();
    expect(survivingRecords()).toEqual([]);
  });

  it('deletes the materialized copy without sharing while a sign-out is pending', async () => {
    expoFetchMock.mockImplementationOnce(() => {
      setSignOutActive(true);
      return Promise.resolve(okResponse(new Uint8Array([1, 2, 3])));
    });

    await expect(shareRemoteFile(shareInput())).resolves.toBe('cancelled');

    expect(expoSharingMock.shareAsync).not.toHaveBeenCalled();
    expect(survivingRecords()).toEqual([]);
  });

  it('does not start a transfer while a sign-out is already pending', async () => {
    setSignOutActive(true);

    await expect(shareRemoteFile(shareInput())).resolves.toBe('cancelled');

    expect(expoFetchMock).not.toHaveBeenCalled();
    expect(expoSharingMock.shareAsync).not.toHaveBeenCalled();
    expect(survivingRecords()).toEqual([]);
    expect(tempFileRegistryMock.registerTempFile).not.toHaveBeenCalled();
  });

  it('gives two shares of one key distinct copies, and keeps both when a third fails', async () => {
    expoFetchMock.mockResolvedValueOnce(okResponse(new Uint8Array([1, 2, 3])));
    await shareRemoteFile(shareInput());
    const [firstUri] = expoSharingMock.shareAsync.mock.calls[0] as [string, unknown];

    expoFetchMock.mockResolvedValueOnce(okResponse(new Uint8Array([4, 5, 6])));
    await shareRemoteFile(shareInput());
    const [secondUri] = expoSharingMock.shareAsync.mock.calls[1] as [string, unknown];

    // A second share must not land on the file the first one already handed over.
    expect(secondUri).not.toBe(firstUri);
    expect(fileSystem.recordFor(firstUri).bytes).toEqual([1, 2, 3]);
    expect(fileSystem.recordFor(secondUri).bytes).toEqual([4, 5, 6]);

    expoFetchMock.mockRejectedValueOnce(new Error('network down'));
    await expect(shareRemoteFile(shareInput())).rejects.toBeInstanceOf(ShareRemoteFileError);

    expect(expoSharingMock.shareAsync).toHaveBeenCalledTimes(2);
    expect(fileSystem.recordFor(firstUri).bytes).toEqual([1, 2, 3]);
    expect(fileSystem.recordFor(secondUri).bytes).toEqual([4, 5, 6]);
    // The failed attempt leaves nothing of its own behind.
    expect(survivingAttempts()).toEqual([]);
  });

  it('deletes only its own copy when the share step fails after a successful share', async () => {
    expoFetchMock.mockResolvedValueOnce(okResponse(new Uint8Array([1, 2, 3])));
    await shareRemoteFile(shareInput());
    const [firstUri] = expoSharingMock.shareAsync.mock.calls[0] as [string, unknown];

    expoFetchMock.mockResolvedValueOnce(okResponse(new Uint8Array([4, 5, 6])));
    expoSharingMock.shareAsync.mockRejectedValueOnce(new Error('chooser died'));

    await expect(shareRemoteFile(shareInput())).rejects.toThrow('chooser died');

    // The copy the first share handed to a receiving app is untouched.
    expect(fileSystem.recordFor(firstUri).exists).toBe(true);
    expect(fileSystem.recordFor(firstUri).bytes).toEqual([1, 2, 3]);
    // Nothing of the failed attempt survives.
    expect(survivingAttempts()).toEqual([]);
    expect(survivingRecords().map(record => record.uri)).toEqual([firstUri]);
  });

  it('registers a distinct attempt and destination copy for each share of one key', async () => {
    expoFetchMock.mockResolvedValueOnce(okResponse(new Uint8Array([1, 2, 3])));
    await shareRemoteFile(shareInput());
    expoFetchMock.mockResolvedValueOnce(okResponse(new Uint8Array([4, 5, 6])));
    await shareRemoteFile(shareInput());

    const registered = tempFileRegistryMock.registerTempFile.mock.calls.map(
      ([uri]) => uri as string
    );
    const attemptUris = registered.filter(uri => uri.includes('.part-'));
    const destinationUris = registered.filter(uri => !uri.includes('.part-'));

    // The reap forgets a uri once it fires, so a shared attempt name would let
    // the second share's reap drop the copy the first share already handed to a
    // receiving app.
    expect(attemptUris).toHaveLength(2);
    expect(new Set(attemptUris).size).toBe(2);
    // Each completed copy is registered under the uri the sheet was handed.
    expect(new Set(destinationUris)).toEqual(
      new Set(expoSharingMock.shareAsync.mock.calls.map(([uri]) => uri as string))
    );
    expect(new Set(destinationUris).size).toBe(2);
  });

  it('forwards a caller deadline to the transfer', async () => {
    expoFetchMock.mockReturnValue(new Promise<never>(() => undefined));

    const failure = await transferFailure(shareRemoteFile({ ...shareInput(), deadlineMs: 10 }));

    // Only the caller's 10 ms can expire this fast: the module's own budget is
    // 30 s, which would not settle inside the case.
    expect(failure).toMatchObject({ reason: 'download-timeout' });
    expect(expoSharingMock.shareAsync).not.toHaveBeenCalled();
    expect(survivingAttempts()).toEqual([]);
    expect(survivingRecords()).toEqual([]);
  });

  it('rejects an over-cap transfer without opening the share sheet', async () => {
    expoFetchMock.mockResolvedValue(okResponse(new Uint8Array([1, 2, 3, 4, 5])));

    const failure = await transferFailure(shareRemoteFile({ ...shareInput(), maxBytes: 4 }));

    expect(failure).toMatchObject({ reason: 'download-too-large' });
    expect(expoSharingMock.shareAsync).not.toHaveBeenCalled();
    expect(survivingRecords()).toEqual([]);
  });

  it('bounds the share filename and keeps the extension', async () => {
    expoFetchMock.mockResolvedValue(okResponse(new Uint8Array([1])));

    await shareRemoteFile({ ...shareInput(), filename: `${'a'.repeat(400)}.pdf` });

    const [sharedUri] = expoSharingMock.shareAsync.mock.calls[0] as [string, unknown];
    const name = sharedUri.slice('file:///cache/invoices/'.length);
    expect(utf8ByteLength(name)).toBeLessThanOrEqual(255);
    expect(name.endsWith('.pdf')).toBe(true);
  });
});

describe('getShareFailureKind', () => {
  it('reports a device that cannot share at all', () => {
    expect(getShareFailureKind(new ShareRemoteFileError('sharing-unavailable'))).toBe(
      'sharing-unavailable'
    );
  });

  it('reports a definitive 4xx as file-unavailable', () => {
    for (const httpStatus of [400, 404, 405, 409, 410, 418, 451]) {
      expect(
        getShareFailureKind(new ShareRemoteFileError('download-http-status', { httpStatus }))
      ).toBe('file-unavailable');
    }
  });

  it('reports a re-signed or transient status as retry', () => {
    // 401/403 are a presigned link a later tap re-signs; 408/429/5xx are the
    // origin's own bad moment.
    for (const httpStatus of [401, 403, 408, 429, 500, 503, 504, 200, 302]) {
      expect(
        getShareFailureKind(new ShareRemoteFileError('download-http-status', { httpStatus }))
      ).toBe('retry');
    }
  });

  it('reports a status-carrying failure with no number as retry', () => {
    expect(getShareFailureKind(new ShareRemoteFileError('download-http-status'))).toBe('retry');
  });

  it('reports a transport, deadline, or local failure as retry', () => {
    for (const reason of ['download-timeout', 'download-network', 'download-failed'] as const) {
      expect(getShareFailureKind(new ShareRemoteFileError(reason))).toBe('retry');
    }
  });

  it('reports a too-large or URL-blocked transfer as file-unavailable', () => {
    for (const reason of ['download-too-large', 'download-url-blocked'] as const) {
      expect(getShareFailureKind(new ShareRemoteFileError(reason))).toBe('file-unavailable');
    }
  });

  it('reports an untyped error as general', () => {
    expect(getShareFailureKind(new Error('boom'))).toBe('general');
  });
});
