import { beforeEach, describe, expect, it, vi } from 'vitest';

import { download, upload } from './src/sftp';

const native = vi.hoisted(() => ({
  downloadIds: [] as string[],
  uploadIds: [] as string[],
  sftpDownload: vi.fn(),
  sftpUpload: vi.fn(),
  cancelTransfer: vi.fn(),
  addListener: vi.fn(),
}));

let nextUuid = 0;

vi.mock('expo-crypto', () => ({
  randomUUID: () => `00000000-0000-4000-8000-${String((nextUuid += 1)).padStart(12, '0')}`,
}));

vi.mock('expo', () => ({
  // oxlint-disable-next-line typescript/no-extraneous-class -- the expo mock needs a base class for the module's declared native class
  NativeModule: class {},
  requireNativeModule: () => native,
}));

function startedId(ids: string[]): string {
  const [id] = ids;
  if (!id) {
    throw new Error('the transfer never reached the native module');
  }
  return id;
}

beforeEach(() => {
  vi.resetAllMocks();
  native.downloadIds.length = 0;
  native.uploadIds.length = 0;
  native.sftpDownload.mockImplementation((...args: [string, string, string, string]) => {
    native.downloadIds.push(args[3]);
    return Promise.resolve(42);
  });
  native.sftpUpload.mockImplementation((...args: [string, string, string, string]) => {
    native.uploadIds.push(args[3]);
    return Promise.resolve(7);
  });
  native.addListener.mockReturnValue({ remove: vi.fn() });
});

describe('sftp transfers', () => {
  it('rejects an already-aborted signal without starting the transfer', async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      download('sftp-1', '/remote/a.txt', 'file:///a.txt', { signal: controller.signal })
    ).rejects.toMatchObject({ name: 'SshError', code: 'Cancelled' });
    await expect(
      upload('sftp-1', 'file:///a.txt', '/remote/a.txt', { signal: controller.signal })
    ).rejects.toMatchObject({ name: 'SshError', code: 'Cancelled' });

    expect(native.downloadIds).toHaveLength(0);
    expect(native.uploadIds).toHaveLength(0);
    expect(native.cancelTransfer).not.toHaveBeenCalled();
  });

  it('rejects a signal aborted while the listener is attached, before the native call', async () => {
    let aborted = false;
    const listeners = new Set<() => void>();
    const signal = {
      get aborted() {
        return aborted;
      },
      addEventListener: (_type: 'abort', listener: () => void) => {
        listeners.add(listener);
        aborted = true;
      },
      removeEventListener: (_type: 'abort', listener: () => void) => {
        listeners.delete(listener);
      },
    } as unknown as AbortSignal;

    await expect(
      download('sftp-1', '/remote/a.txt', 'file:///a.txt', { signal })
    ).rejects.toMatchObject({ code: 'Cancelled' });
    expect(native.downloadIds).toHaveLength(0);
    expect(listeners.size).toBe(0);
  });

  it('resolves the byte count and drops the abort listener once the transfer settles', async () => {
    const controller = new AbortController();

    await expect(
      download('sftp-1', '/remote/a.txt', 'file:///a.txt', { signal: controller.signal })
    ).resolves.toBe(42);
    expect(startedId(native.downloadIds)).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
    );

    controller.abort();
    expect(native.cancelTransfer).not.toHaveBeenCalled();
  });

  it('cancels the running transfer when the signal aborts mid-flight', async () => {
    const controller = new AbortController();
    const pending = Promise.withResolvers<number>();
    native.sftpDownload.mockImplementation((...args: [string, string, string, string]) => {
      native.downloadIds.push(args[3]);
      return pending.promise;
    });

    const transfer = download('sftp-1', '/remote/a.txt', 'file:///a.txt', {
      signal: controller.signal,
    });

    controller.abort();
    expect(native.cancelTransfer).toHaveBeenCalledWith(startedId(native.downloadIds));

    pending.resolve(0);
    await expect(transfer).resolves.toBe(0);
    expect(native.cancelTransfer).toHaveBeenCalledTimes(1);
  });

  it('delivers progress for its own transfer only and removes the listener', async () => {
    const onProgress = vi.fn<(progress: { transferred: number; total: number | null }) => void>();
    const listeners: ((event: {
      transferId: string;
      transferred: number;
      total: number | null;
    }) => void)[] = [];
    const remove = vi.fn();
    native.addListener.mockImplementation(
      (_event: string, listener: (typeof listeners)[number]) => {
        listeners.push(listener);
        return { remove };
      }
    );

    await upload('sftp-1', 'file:///a.txt', '/remote/a.txt', { onProgress });
    const transferId = startedId(native.uploadIds);

    const [emit] = listeners;
    if (!emit) {
      throw new Error('the progress listener was never attached');
    }
    emit({ transferId: 'transfer-other', transferred: 1, total: 2 });
    emit({ transferId, transferred: 3, total: 4 });
    expect(onProgress).toHaveBeenCalledTimes(1);
    expect(onProgress).toHaveBeenCalledWith({ transferred: 3, total: 4 });
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('issues a distinct transfer id after a JS reload while a transfer is pending', async () => {
    const first = Promise.withResolvers<number>();
    const second = Promise.withResolvers<number>();
    native.sftpDownload.mockImplementation((...args: [string, string, string, string]) => {
      native.downloadIds.push(args[3]);
      return native.downloadIds.length === 1 ? first.promise : second.promise;
    });
    const listeners: ((event: {
      transferId: string;
      transferred: number;
      total: number | null;
    }) => void)[] = [];
    const remove = vi.fn();
    native.addListener.mockImplementation(
      (_event: string, listener: (typeof listeners)[number]) => {
        listeners.push(listener);
        return { remove };
      }
    );

    const firstTransfer = download('sftp-1', '/remote/a.txt', 'file:///a.txt');
    const firstId = startedId(native.downloadIds);

    vi.resetModules();
    const reloaded = await import('./src/sftp');
    const onProgress = vi.fn<(progress: { transferred: number; total: number | null }) => void>();
    const secondTransfer = reloaded.download('sftp-2', '/remote/b.txt', 'file:///b.txt', {
      onProgress,
    });
    const secondId = native.downloadIds[1];

    expect(secondId).toBeDefined();
    expect(secondId).not.toBe(firstId);

    const [emit] = listeners;
    if (!emit) {
      throw new Error('the progress listener was never attached');
    }
    emit({ transferId: firstId, transferred: 5, total: 10 });
    expect(onProgress).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();

    first.resolve(0);
    second.resolve(9);
    await expect(firstTransfer).resolves.toBe(0);
    await expect(secondTransfer).resolves.toBe(9);
    expect(remove).toHaveBeenCalledTimes(1);
  });
});
