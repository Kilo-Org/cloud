import { afterEach, expect, it, vi } from 'vitest';
import {
  __resetTempFileRegistryForTests,
  reapTempFiles,
  registerTempFile,
} from '@/lib/temp-file-registry';
import {
  clearFinishedTransfers,
  downloadedFileUri,
  PROGRESS_COALESCE_MS,
  retryTransfer,
  sessionTransfersSnapshot,
  startDownload,
  startUpload,
  subscribeSessionTransfers,
  subscribeTransfers,
  transfersSnapshot,
} from './transfers';
import { fakeFs } from './fake-file-system.test-helpers';
import { clearAllTransfers, publishTransfers, transfers } from './transfers-state';
const ssh = vi.hoisted(() => ({
  upload: vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve()),
  download: vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve()),
}));
function putTransfer(
  id: string,
  sessionId: string,
  fields: { status?: 'active' | 'done'; bytes?: number; name?: string } = {}
): void {
  const name = fields.name ?? id;
  transfers.set(id, {
    transfer: {
      id,
      sessionId,
      kind: 'download',
      name,
      remotePath: `/${name}`,
      bytes: fields.bytes ?? 0,
      total: 100,
      status: fields.status ?? 'active',
      code: null,
    },
    target: { sftpId: 'channel', localUri: `file:///${name}` },
    controller: null,
  });
}
vi.mock('@/lib/analytics/posthog', () => ({ captureEvent: vi.fn() }));
vi.mock('../native', () => ({
  sshPackage: () => Promise.resolve(ssh),
  nativeErrorCode: () => 'Protocol',
}));
vi.mock('expo-file-system', async () => {
  const { fakeFs: fake } = await import('./fake-file-system.test-helpers');
  return { Directory: fake.Directory, File: fake.File, Paths: fake.Paths };
});
vi.mock('@/lib/share-remote-file', () => ({
  getSafeCacheFilename: ({ id, filename }: { id: string; filename: string }) => `${id}-${filename}`,
}));
function startTestDownload(fields: Partial<Parameters<typeof startDownload>[0]> = {}): {
  id: string;
  uri: string;
} {
  const name = fields.name ?? 'file';
  const id = startDownload({
    sessionId: 'session',
    sftpId: 'channel',
    remotePath: `/${name}`,
    name,
    ...fields,
  });
  return { id, uri: `file:///cache/ssh-files/${id}-${name}` };
}
function startTestUpload(fields: Partial<Parameters<typeof startUpload>[0]> = {}): string {
  return startUpload({
    sessionId: 'session',
    sftpId: 'channel',
    localUri: 'file://upload',
    remotePath: '/file',
    name: 'file',
    ...fields,
  });
}
afterEach(() => {
  clearAllTransfers();
  clearFinishedTransfers();
  __resetTempFileRegistryForTests();
  fakeFs.reset();
  vi.clearAllMocks();
});
it('replays a failed transfer after its active job has ended', async () => {
  ssh.upload.mockRejectedValueOnce(new Error('offline'));
  const id = startTestUpload();
  await vi.waitFor(() => {
    expect(transfersSnapshot().find(row => row.id === id)?.status).toBe('failed');
  });
  retryTransfer(id, 'reconnected');
  await vi.waitFor(() => {
    expect(transfersSnapshot().find(row => row.id === id)?.status).toBe('done');
  });
  expect(ssh.upload).toHaveBeenCalledTimes(2);
  expect(ssh.upload.mock.calls[1]?.slice(0, 3)).toEqual(['reconnected', 'file://upload', '/file']);
  clearFinishedTransfers();
  retryTransfer(id);
  expect(ssh.upload).toHaveBeenCalledTimes(2);
});
it('clears the active controller atomically when a transfer reaches a terminal state', async () => {
  ssh.upload.mockRejectedValueOnce(new Error('offline'));
  const id = startTestUpload();
  expect(transfers.get(id)?.controller).not.toBeNull();
  await vi.waitFor(() => {
    expect(transfersSnapshot().find(row => row.id === id)?.status).toBe('failed');
  });
  expect(transfers.get(id)?.controller).toBeNull();
});

it('removes finished transfer records when clearing finished rows', async () => {
  const id = startTestUpload();
  await vi.waitFor(() => {
    expect(transfersSnapshot().find(row => row.id === id)?.status).toBe('done');
  });
  expect(transfers.has(id)).toBe(true);
  clearFinishedTransfers();
  expect(transfers.has(id)).toBe(false);
  expect(transfersSnapshot()).toEqual([]);
});
it('deletes a finished download cache file when clearing finished rows', async () => {
  const done = startTestDownload({ name: 'done.txt' });
  await vi.waitFor(() => {
    expect(transfersSnapshot().find(row => row.id === done.id)?.status).toBe('done');
  });
  fakeFs.files.set(done.uri, 'downloaded');

  putTransfer('active-download', 'session', { name: 'active.txt' });
  fakeFs.files.set('file:///active.txt', 'partial');

  const uploadId = startTestUpload({ localUri: 'file://upload-source' });
  await vi.waitFor(() => {
    expect(transfersSnapshot().find(row => row.id === uploadId)?.status).toBe('done');
  });
  fakeFs.files.set('file://upload-source', 'source');

  clearFinishedTransfers();
  expect(fakeFs.files.has(done.uri)).toBe(false);
  expect(fakeFs.files.has('file:///active.txt')).toBe(true);
  expect(fakeFs.files.has('file://upload-source')).toBe(true);
});

it('deletes only evicted finished download cache files when pruning', async () => {
  const downloads = Array.from({ length: 20 }, (_, index) =>
    startTestDownload({ name: `file-${index}` })
  );
  await vi.waitFor(() => {
    expect(transfersSnapshot().filter(row => row.status === 'done')).toHaveLength(20);
  });
  for (const download of downloads) {
    fakeFs.files.set(download.uri, 'downloaded');
  }
  const newest = startTestDownload({ name: 'file-newest' });
  await vi.waitFor(() => {
    expect(transfersSnapshot().find(row => row.id === newest.id)?.status).toBe('done');
  });
  fakeFs.files.set(newest.uri, 'downloaded');

  const oldest = downloads[0];
  expect(oldest).toBeDefined();
  expect(fakeFs.files.has(oldest?.uri ?? '')).toBe(false);
  for (const kept of downloads.slice(1)) {
    expect(fakeFs.files.has(kept.uri)).toBe(true);
  }
  expect(fakeFs.files.has(newest.uri)).toBe(true);
});

it('defers deleting a shared download cache file to the temp-file reaper on clear', async () => {
  const download = startTestDownload({ name: 'shared.txt' });
  await vi.waitFor(() => {
    expect(transfersSnapshot().find(row => row.id === download.id)?.status).toBe('done');
  });
  fakeFs.files.set(download.uri, 'downloaded');
  registerTempFile(download.uri);

  clearFinishedTransfers();

  expect(transfers.has(download.id)).toBe(false);
  expect(fakeFs.files.has(download.uri)).toBe(true);

  reapTempFiles({ all: true });
  expect(fakeFs.files.has(download.uri)).toBe(false);
});

it('defers deleting a shared download cache file to the temp-file reaper on prune', async () => {
  const downloads = Array.from({ length: 20 }, (_, index) =>
    startTestDownload({ name: `file-${index}` })
  );
  await vi.waitFor(() => {
    expect(transfersSnapshot().filter(row => row.status === 'done')).toHaveLength(20);
  });
  for (const download of downloads) {
    fakeFs.files.set(download.uri, 'downloaded');
  }
  const oldest = downloads[0];
  expect(oldest).toBeDefined();
  if (oldest === undefined) {
    return;
  }
  registerTempFile(oldest.uri);

  const newest = startTestDownload({ name: 'file-newest' });
  await vi.waitFor(() => {
    expect(transfersSnapshot().find(row => row.id === newest.id)?.status).toBe('done');
  });
  fakeFs.files.set(newest.uri, 'downloaded');

  expect(transfers.has(oldest.id)).toBe(false);
  expect(fakeFs.files.has(oldest.uri)).toBe(true);

  reapTempFiles({ all: true });
  expect(fakeFs.files.has(oldest.uri)).toBe(false);
});

it('deletes download cache files when clearing all transfers without touching uploads', async () => {
  const download = startTestDownload({ name: 'done.txt' });
  await vi.waitFor(() => {
    expect(transfersSnapshot().find(row => row.id === download.id)?.status).toBe('done');
  });
  fakeFs.files.set(download.uri, 'downloaded');
  fakeFs.files.set('file://upload-source', 'source');
  const uploadId = startTestUpload({ localUri: 'file://upload-source' });
  await vi.waitFor(() => {
    expect(transfersSnapshot().find(row => row.id === uploadId)?.status).toBe('done');
  });

  clearAllTransfers();
  expect(transfersSnapshot()).toEqual([]);
  expect(fakeFs.files.has(download.uri)).toBe(false);
  expect(fakeFs.files.has('file://upload-source')).toBe(true);
});

it('clears a finished download row even when deleting its cache file is refused', async () => {
  const download = startTestDownload({ name: 'locked.txt' });
  await vi.waitFor(() => {
    expect(transfersSnapshot().find(row => row.id === download.id)?.status).toBe('done');
  });
  fakeFs.files.set(download.uri, 'downloaded');
  fakeFs.refusedDeletes.add(download.uri);

  expect(() => {
    clearFinishedTransfers();
  }).not.toThrow();
  expect(transfers.has(download.id)).toBe(false);
  expect(transfersSnapshot()).toEqual([]);
  expect(fakeFs.files.has(download.uri)).toBe(true);
});

it('prunes oldest finished transfer records from the single map beyond the review bound', async () => {
  const ids = Array.from({ length: 21 }, (_, index) =>
    startTestUpload({
      localUri: `file://upload-${index}`,
      remotePath: `/file-${index}`,
      name: `file-${index}`,
    })
  );
  const newestId = ids.at(-1);
  await vi.waitFor(() => {
    expect(transfersSnapshot().some(row => row.id === newestId && row.status === 'done')).toBe(
      true
    );
  });
  expect(transfers.size).toBe(20);
  expect(transfersSnapshot().filter(row => row.status === 'done')).toHaveLength(20);
  expect(transfers.has(ids[0] ?? 'missing')).toBe(false);
  expect(transfers.has(newestId ?? 'missing')).toBe(true);
});
it('prunes by completion order so a slow transfer started first keeps its terminal row', async () => {
  let rejectSlow: (error: Error) => void = () => {
    throw new Error('slow upload did not start');
  };
  ssh.upload.mockImplementationOnce(
    () =>
      new Promise<void>((_resolve, reject) => {
        rejectSlow = reject;
      })
  );
  const slowId = startTestUpload({
    localUri: 'file://upload-slow',
    remotePath: '/file-slow',
    name: 'file-slow',
  });
  const fastIds = Array.from({ length: 20 }, (_, index) =>
    startTestUpload({
      localUri: `file://upload-${index}`,
      remotePath: `/file-${index}`,
      name: `file-${index}`,
    })
  );
  await vi.waitFor(() => {
    expect(transfersSnapshot().filter(row => row.status === 'done')).toHaveLength(20);
  });
  rejectSlow(new Error('offline'));
  await vi.waitFor(() => {
    expect(transfersSnapshot().find(row => row.id === slowId)?.status).toBe('failed');
  });
  expect(transfers.size).toBe(20);
  expect(transfers.has(slowId)).toBe(true);
  expect(transfers.has(fastIds[0] ?? 'missing')).toBe(false);
  expect(transfers.has(fastIds.at(-1) ?? 'missing')).toBe(true);
});
function captureUploadProgress() {
  let onProgress: ((progress: { transferred: number; total: number | null }) => void) | undefined =
    undefined;
  let finish: (() => void) | undefined = undefined;
  ssh.upload.mockImplementationOnce((...args: unknown[]) => {
    const options = args[3] as {
      onProgress: (progress: { transferred: number; total: number | null }) => void;
    };
    onProgress = options.onProgress;
    return new Promise<void>(resolve => {
      finish = resolve;
    });
  });
  return {
    progress: (transferred: number, total: number) => {
      onProgress?.({ transferred, total });
    },
    finish: () => {
      finish?.();
    },
  };
}

function waitPastCoalesceWindow(): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, PROGRESS_COALESCE_MS + 20);
  });
}

function transferBytes(id: string): number | undefined {
  return transfersSnapshot().find(row => row.id === id)?.bytes;
}

it('coalesces rapid progress ticks into a leading and trailing update', async () => {
  const upload = captureUploadProgress();
  const id = startTestUpload();
  await vi.waitFor(() => {
    expect(ssh.upload).toHaveBeenCalledTimes(1);
  });
  const publishes: number[] = [];
  const unsubscribe = subscribeTransfers(() => {
    publishes.push(transferBytes(id) ?? -1);
  });

  upload.progress(10, 100);
  upload.progress(20, 100);
  upload.progress(30, 100);

  expect(transferBytes(id)).toBe(10);
  expect(publishes).toEqual([10]);

  await waitPastCoalesceWindow();
  expect(transferBytes(id)).toBe(30);
  expect(publishes).toEqual([10, 30]);

  unsubscribe();
  upload.finish();
  await vi.waitFor(() => {
    expect(transfersSnapshot().find(row => row.id === id)?.status).toBe('done');
  });
});

it('re-arms the coalesce window after a trailing publish', async () => {
  const upload = captureUploadProgress();
  const id = startTestUpload();
  await vi.waitFor(() => {
    expect(ssh.upload).toHaveBeenCalledTimes(1);
  });
  const publishes: number[] = [];
  const unsubscribe = subscribeTransfers(() => {
    publishes.push(transferBytes(id) ?? -1);
  });
  vi.useFakeTimers();
  try {
    upload.progress(10, 100);
    upload.progress(20, 100);
    expect(publishes).toEqual([10]);

    vi.advanceTimersByTime(PROGRESS_COALESCE_MS);
    expect(publishes).toEqual([10, 20]);
    expect(transferBytes(id)).toBe(20);

    // A tick at the boundary pends inside the re-armed window instead of
    // publishing a second time at the same instant.
    upload.progress(30, 100);
    expect(publishes).toEqual([10, 20]);
    expect(transferBytes(id)).toBe(20);
    vi.advanceTimersByTime(PROGRESS_COALESCE_MS - 1);
    expect(publishes).toEqual([10, 20]);
    vi.advanceTimersByTime(1);
    expect(publishes).toEqual([10, 20, 30]);
    expect(transferBytes(id)).toBe(30);

    // An unchanged tick pends without publishing and lets the window expire
    // without re-arming.
    upload.progress(30, 100);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(PROGRESS_COALESCE_MS);
    expect(publishes).toEqual([10, 20, 30]);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
    unsubscribe();
  }
  upload.finish();
  await vi.waitFor(() => {
    expect(transfersSnapshot().find(row => row.id === id)?.status).toBe('done');
  });
});

it('flushes pending progress immediately on a terminal transition', async () => {
  const upload = captureUploadProgress();
  const id = startTestUpload();
  await vi.waitFor(() => {
    expect(ssh.upload).toHaveBeenCalledTimes(1);
  });

  upload.progress(10, 100);
  upload.progress(40, 100);
  upload.finish();

  await vi.waitFor(() => {
    expect(transfersSnapshot().find(row => row.id === id)?.status).toBe('done');
  });
  expect(transfersSnapshot().find(row => row.id === id)?.bytes).toBe(100);
});

it('suppresses duplicate progress values without publishing', async () => {
  const upload = captureUploadProgress();
  const id = startTestUpload();
  await vi.waitFor(() => {
    expect(ssh.upload).toHaveBeenCalledTimes(1);
  });
  let publishes = 0;
  const unsubscribe = subscribeTransfers(() => {
    publishes += 1;
  });

  upload.progress(10, 100);
  upload.progress(10, 100);
  await waitPastCoalesceWindow();

  expect(publishes).toBe(1);
  expect(transferBytes(id)).toBe(10);

  unsubscribe();
  upload.finish();
  await vi.waitFor(() => {
    expect(transfersSnapshot().find(row => row.id === id)?.status).toBe('done');
  });
});

it('cancels pending progress timers when clearing all transfers', async () => {
  const upload = captureUploadProgress();
  startTestUpload();
  await vi.waitFor(() => {
    expect(ssh.upload).toHaveBeenCalledTimes(1);
  });
  let publishes = 0;
  const unsubscribe = subscribeTransfers(() => {
    publishes += 1;
  });
  vi.useFakeTimers();
  try {
    upload.progress(10, 100);
    upload.progress(20, 100);
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    clearAllTransfers();
    expect(vi.getTimerCount()).toBe(0);

    const afterClear = publishes;
    vi.advanceTimersByTime(PROGRESS_COALESCE_MS);
    expect(publishes).toBe(afterClear);
    expect(transfersSnapshot()).toEqual([]);
  } finally {
    vi.useRealTimers();
    unsubscribe();
  }
  upload.finish();
});
it('shares a finished download at its stored target URI without preparing the cache directory', () => {
  putTransfer('stored', 'session-a', { status: 'done', name: 'report.pdf' });
  const stored = transfers.get('stored');
  if (!stored) {
    throw new Error('expected stored transfer');
  }
  const transfer = stored.transfer;

  expect(downloadedFileUri(transfer)).toBe('file:///report.pdf');
  expect(fakeFs.directories.has('file:///cache/ssh-files')).toBe(false);
  expect(downloadedFileUri({ ...transfer, kind: 'upload' })).toBeNull();
  expect(downloadedFileUri({ ...transfer, status: 'active' })).toBeNull();
  transfers.delete('stored');
  expect(downloadedFileUri(transfer)).toBeNull();
});

it('clears retry metadata of failed transfers when clearing all transfers', async () => {
  ssh.upload.mockRejectedValueOnce(new Error('offline'));
  const id = startTestUpload();
  await vi.waitFor(() => {
    expect(transfersSnapshot().find(row => row.id === id)?.status).toBe('failed');
  });
  clearAllTransfers();
  expect(transfersSnapshot()).toEqual([]);
  retryTransfer(id, 'reconnected');
  retryTransfer(id);
  expect(ssh.upload).toHaveBeenCalledTimes(1);
  expect(transfersSnapshot()).toEqual([]);
});
it('keeps per-session snapshots isolated and stable when another session progresses', () => {
  putTransfer('a-1', 'session-a');
  putTransfer('a-2', 'session-a');
  putTransfer('b-1', 'session-b');
  publishTransfers();

  expect(transfersSnapshot().map(row => row.id)).toEqual(['b-1', 'a-2', 'a-1']);
  expect(sessionTransfersSnapshot('session-a').map(row => row.id)).toEqual(['a-2', 'a-1']);
  expect(sessionTransfersSnapshot('session-b').map(row => row.id)).toEqual(['b-1']);

  const aBefore = sessionTransfersSnapshot('session-a');
  const bBefore = sessionTransfersSnapshot('session-b');
  const aListener = vi.fn<() => void>();
  const bListener = vi.fn<() => void>();
  const unsubscribeA = subscribeSessionTransfers('session-a', aListener);
  const unsubscribeB = subscribeSessionTransfers('session-b', bListener);

  putTransfer('a-1', 'session-a', { bytes: 25 });
  publishTransfers();

  expect(aListener).toHaveBeenCalledTimes(1);
  expect(bListener).not.toHaveBeenCalled();
  expect(sessionTransfersSnapshot('session-a')).not.toBe(aBefore);
  expect(sessionTransfersSnapshot('session-a')[1]?.bytes).toBe(25);
  expect(sessionTransfersSnapshot('session-b')).toBe(bBefore);

  unsubscribeA();
  unsubscribeB();
});

it('notifies the affected session when clearing finished rows or clearing all rows', () => {
  putTransfer('a-done', 'session-a', { status: 'done' });
  putTransfer('a-active', 'session-a');
  putTransfer('b-done', 'session-b', { status: 'done' });
  publishTransfers();
  const aListener = vi.fn<() => void>();
  const bListener = vi.fn<() => void>();
  const unsubscribeA = subscribeSessionTransfers('session-a', aListener);
  const unsubscribeB = subscribeSessionTransfers('session-b', bListener);

  for (let index = 0; index < 20; index += 1) {
    putTransfer(`b-done-${index}`, 'session-b', { status: 'done' });
  }
  publishTransfers();
  expect(bListener).toHaveBeenCalledTimes(1);
  expect(aListener).not.toHaveBeenCalled();

  clearFinishedTransfers();
  expect(sessionTransfersSnapshot('session-b')).toEqual([]);
  expect(sessionTransfersSnapshot('session-a').map(row => row.id)).toEqual(['a-active']);
  expect(aListener).toHaveBeenCalledTimes(1);
  expect(bListener).toHaveBeenCalledTimes(2);

  clearAllTransfers();
  expect(sessionTransfersSnapshot('session-a')).toEqual([]);
  expect(sessionTransfersSnapshot('session-b')).toEqual([]);
  expect(aListener).toHaveBeenCalledTimes(2);
  expect(bListener).toHaveBeenCalledTimes(2);

  unsubscribeA();
  unsubscribeB();
});

it('clears retry metadata of aborted active transfers when clearing all transfers', async () => {
  const uploadOptions: { signal?: AbortSignal } = {};
  ssh.upload.mockImplementationOnce((...args: unknown[]) => {
    const options = args[3] as { signal: AbortSignal };
    uploadOptions.signal = options.signal;
    return new Promise<void>((_resolve, reject) => {
      options.signal.addEventListener('abort', () => {
        reject(new Error('cancelled'));
      });
    });
  });
  const id = startTestUpload();
  await vi.waitFor(() => {
    expect(uploadOptions.signal).toBeDefined();
  });
  clearAllTransfers();
  expect(uploadOptions.signal?.aborted).toBe(true);
  retryTransfer(id, 'reconnected');
  retryTransfer(id);
  await Promise.resolve();
  expect(ssh.upload).toHaveBeenCalledTimes(1);
  expect(transfersSnapshot()).toEqual([]);
});
