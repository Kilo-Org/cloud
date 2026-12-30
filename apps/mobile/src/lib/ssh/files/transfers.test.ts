import { afterEach, expect, it, vi } from 'vitest';
import {
  clearFinishedTransfers,
  PROGRESS_COALESCE_MS,
  retryTransfer,
  sessionTransfersSnapshot,
  startUpload,
  subscribeSessionTransfers,
  subscribeTransfers,
  transfersSnapshot,
} from './transfers';
import { clearAllTransfers, publishTransfers, transfers } from './transfers-state';
const ssh = vi.hoisted(() => ({
  upload: vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve()),
}));
vi.mock('@/lib/analytics/posthog', () => ({ captureEvent: vi.fn() }));
vi.mock('../native', () => ({
  sshPackage: () => Promise.resolve(ssh),
  nativeErrorCode: () => 'Protocol',
}));
vi.mock('expo-file-system', () => ({ Directory: vi.fn(), File: vi.fn(), Paths: {} }));
vi.mock('@/lib/share-remote-file', () => ({ getSafeCacheFilename: () => 'file' }));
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

function setTestTransfer({
  id,
  sessionId,
  status,
  bytes,
}: Readonly<{
  id: string;
  sessionId: string;
  status: 'active' | 'done';
  bytes: number;
}>): void {
  transfers.set(id, {
    transfer: {
      id,
      sessionId,
      kind: 'download',
      name: `${id}.bin`,
      remotePath: `/home/user/${id}.bin`,
      bytes,
      total: 100,
      status,
      code: null,
    },
    target: { sftpId: 'channel', localUri: `file:///${id}` },
    controller: null,
  });
}

it('keeps per-session snapshots and listeners isolated across transfer publishes', () => {
  setTestTransfer({ id: 'a-1', sessionId: 'session-a', status: 'active', bytes: 10 });
  setTestTransfer({ id: 'b-1', sessionId: 'session-b', status: 'done', bytes: 20 });
  publishTransfers();

  const aBefore = sessionTransfersSnapshot('session-a');
  const bBefore = sessionTransfersSnapshot('session-b');
  const aListener = vi.fn<() => void>();
  const bListener = vi.fn<() => void>();
  const globalListener = vi.fn<() => void>();
  const unsubscribeA = subscribeSessionTransfers('session-a', aListener);
  const unsubscribeB = subscribeSessionTransfers('session-b', bListener);
  const unsubscribeGlobal = subscribeTransfers(globalListener);

  const aRecord = transfers.get('a-1');
  if (aRecord === undefined) {
    throw new Error('expected session-a transfer');
  }
  transfers.set('a-1', { ...aRecord, transfer: { ...aRecord.transfer, bytes: 40 } });
  publishTransfers('session-a');

  expect(aListener).toHaveBeenCalledTimes(1);
  expect(bListener).not.toHaveBeenCalled();
  expect(globalListener).toHaveBeenCalledTimes(1);
  const aAfterScoped = sessionTransfersSnapshot('session-a');
  expect(aAfterScoped).not.toBe(aBefore);
  expect(aAfterScoped[0]?.bytes).toBe(40);
  expect(sessionTransfersSnapshot('session-b')).toBe(bBefore);

  const bRecord = transfers.get('b-1');
  if (bRecord === undefined) {
    throw new Error('expected session-b transfer');
  }
  transfers.set('b-1', { ...bRecord, transfer: { ...bRecord.transfer, bytes: 50 } });
  publishTransfers();

  expect(aListener).toHaveBeenCalledTimes(1);
  expect(bListener).toHaveBeenCalledTimes(1);
  expect(sessionTransfersSnapshot('session-a')).toBe(aAfterScoped);
  expect(sessionTransfersSnapshot('session-b')[0]?.bytes).toBe(50);

  const aStable = sessionTransfersSnapshot('session-a');
  clearAllTransfers();

  expect(aListener).toHaveBeenCalledTimes(2);
  expect(bListener).toHaveBeenCalledTimes(2);
  expect(sessionTransfersSnapshot('session-a')).toBe(sessionTransfersSnapshot('never-used'));
  expect(sessionTransfersSnapshot('session-b')).toBe(sessionTransfersSnapshot('never-used'));
  expect(aStable).not.toBe(sessionTransfersSnapshot('session-a'));

  unsubscribeA();
  unsubscribeB();
  unsubscribeGlobal();
});

it('updates per-session snapshots when finished rows are cleared', () => {
  setTestTransfer({ id: 'a-done', sessionId: 'session-a', status: 'done', bytes: 10 });
  setTestTransfer({ id: 'b-active', sessionId: 'session-b', status: 'active', bytes: 20 });
  publishTransfers();

  const aBefore = sessionTransfersSnapshot('session-a');
  const bBefore = sessionTransfersSnapshot('session-b');
  const aListener = vi.fn<() => void>();
  const bListener = vi.fn<() => void>();
  const unsubscribeA = subscribeSessionTransfers('session-a', aListener);
  const unsubscribeB = subscribeSessionTransfers('session-b', bListener);

  clearFinishedTransfers();

  expect(aListener).toHaveBeenCalledTimes(1);
  expect(bListener).not.toHaveBeenCalled();
  expect(sessionTransfersSnapshot('session-a')).toEqual([]);
  expect(sessionTransfersSnapshot('session-a')).not.toBe(aBefore);
  expect(sessionTransfersSnapshot('session-b')).toBe(bBefore);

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
