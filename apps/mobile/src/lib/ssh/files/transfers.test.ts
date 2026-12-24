import { afterEach, expect, it, vi } from 'vitest';
import { clearFinishedTransfers, retryTransfer, startUpload, transfersSnapshot } from './transfers';
import { clearAllTransfers } from './transfers-state';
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
afterEach(() => {
  clearAllTransfers();
  clearFinishedTransfers();
  vi.clearAllMocks();
});
it('replays a failed transfer after its active job has ended', async () => {
  ssh.upload.mockRejectedValueOnce(new Error('offline'));
  const id = startUpload({
    sessionId: 'session',
    sftpId: 'channel',
    localUri: 'file://upload',
    remotePath: '/file',
    name: 'file',
  });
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
it('clears retry metadata of failed transfers when clearing all transfers', async () => {
  ssh.upload.mockRejectedValueOnce(new Error('offline'));
  const id = startUpload({
    sessionId: 'session',
    sftpId: 'channel',
    localUri: 'file://upload',
    remotePath: '/file',
    name: 'file',
  });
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
  const id = startUpload({
    sessionId: 'session',
    sftpId: 'channel',
    localUri: 'file://upload',
    remotePath: '/file',
    name: 'file',
  });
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
