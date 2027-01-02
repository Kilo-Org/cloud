/* eslint-disable class-methods-use-this -- the File mock mirrors the instance-only native File surface. */
/* eslint-disable max-lines -- one owned suite covers the upload contract: the presign, the cancelled branch, and the inactivity window that bounds the transfer. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { trpcClient } from '@/lib/trpc';
import { classifyUploadFailure } from './agent-attachment-types';
import { setUploadForegroundSource } from './upload-foreground';
import { AGENT_ATTACHMENT_UPLOAD_STALL_MS, presignAttachments, uploadOne } from './upload-task';
import { classifyAttachment } from './validate';

vi.mock('@/lib/trpc', () => ({
  trpcClient: {
    cloudAgentNext: {
      getAttachmentUploadUrl: { mutate: vi.fn() },
      getAttachmentUploadUrls: { mutate: vi.fn() },
      releasePendingUploads: { mutate: vi.fn() },
    },
    organizations: {
      cloudAgentNext: {
        getAttachmentUploadUrl: { mutate: vi.fn() },
        getAttachmentUploadUrls: { mutate: vi.fn() },
        releasePendingUploads: { mutate: vi.fn() },
      },
    },
  },
}));

/** The progress shape the native task really emits: iOS sends `bigint` counts. */
type NativeUploadProgress = { bytesSent: number | bigint; totalBytes: number | bigint };
type UploadTaskOptions = { onProgress?: (progress: NativeUploadProgress) => void };

/** The fake native task a test drives: its transfer and its cancel handle. */
type FakeUploadTask = { uploadAsync: () => Promise<unknown>; cancel: () => void };

/** The native transfer each test gets; a stall test replaces it with a pending one. */
let uploadAsyncImpl: () => Promise<unknown> = () =>
  Promise.resolve({ status: 200, body: '', headers: {} });

const createUploadTaskMock = vi.fn((_url: string, _options: UploadTaskOptions): FakeUploadTask => ({
  uploadAsync: vi.fn(() => uploadAsyncImpl()),
  cancel: vi.fn<() => void>(),
}));
vi.mock('expo-file-system', () => ({
  UploadType: { BINARY_CONTENT: 'binary-content', MULTIPART: 'multipart' },
  File: class {
    createUploadTask = (url: string, options: UploadTaskOptions): FakeUploadTask =>
      createUploadTaskMock(url, options);
  },
}));

/** The single fake native task the last `uploadOne` call created. */
function createdTask(): FakeUploadTask {
  const task = createUploadTaskMock.mock.results[0]?.value;
  if (!task) {
    throw new Error('no upload task was created');
  }
  return task;
}

/** Awaits `promise` and answers its rejection, so a test never races a handler. */
async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return error;
  }
}

describe('uploadOne', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    uploadAsyncImpl = () => Promise.resolve({ status: 200, body: '', headers: {} });
    vi.mocked(trpcClient.cloudAgentNext.getAttachmentUploadUrl.mutate).mockResolvedValue({
      signedUrl: 'https://r2.example.com/signed',
      key: 'key.bin',
      expiresAt: new Date().toISOString(),
    });
    vi.mocked(trpcClient.cloudAgentNext.releasePendingUploads.mutate).mockResolvedValue({
      success: true,
    });
    vi.mocked(
      trpcClient.organizations.cloudAgentNext.releasePendingUploads.mutate
    ).mockResolvedValue({ success: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends the classified extension to the presign (invalid-suffix filename → bin)', async () => {
    const classified = classifyAttachment({ name: 'report.v-2', size: 100 });
    expect(classified.ok).toBe(true);
    if (!classified.ok) {
      return;
    }
    expect(classified.extension).toBe('bin');

    await uploadOne({
      attachmentId: 'att-1',
      path: 'path-1',
      extension: classified.extension,
      contentType: 'application/octet-stream',
      contentLength: 100,
      localUri: 'file:///cache/report.v-2.bin',
      onProgress: () => undefined,
    });

    const mutate = vi.mocked(trpcClient.cloudAgentNext.getAttachmentUploadUrl.mutate);
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(mutate).toHaveBeenCalledWith(
      expect.objectContaining({
        messageUuid: 'path-1',
        attachmentId: 'att-1',
        contentType: 'application/octet-stream',
        contentLength: 100,
        extension: 'bin',
      })
    );
  });

  it('sends extension: "bin" for a suffix longer than 16 characters', async () => {
    const classified = classifyAttachment({
      name: `archive.${'a'.repeat(32)}`,
      size: 100,
    });
    expect(classified.ok).toBe(true);
    if (!classified.ok) {
      return;
    }
    expect(classified.extension).toBe('bin');

    await uploadOne({
      attachmentId: 'att-2',
      path: 'path-2',
      extension: classified.extension,
      contentType: 'application/octet-stream',
      contentLength: 100,
      localUri: 'file:///cache/archive.bin',
      onProgress: () => undefined,
    });

    const mutate = vi.mocked(trpcClient.cloudAgentNext.getAttachmentUploadUrl.mutate);
    expect(mutate).toHaveBeenCalledWith(expect.objectContaining({ extension: 'bin' }));
  });

  it('does not create an upload task when cancelled after the presign', async () => {
    await expect(
      uploadOne({
        attachmentId: 'att-3',
        path: 'path-3',
        extension: 'pdf',
        contentType: 'application/pdf',
        contentLength: 100,
        localUri: 'file:///cache/doc.pdf',
        onProgress: () => undefined,
        isCancelled: () => true,
      })
    ).rejects.toThrow('Upload cancelled');

    expect(createUploadTaskMock).not.toHaveBeenCalled();
  });

  it('reports a numeric fraction when iOS sends the byte counts as bigint', async () => {
    const reported: (number | null)[] = [];
    await uploadOne({
      attachmentId: 'att-4',
      path: 'path-4',
      extension: 'jpg',
      contentType: 'image/jpeg',
      contentLength: 1024,
      localUri: 'file:///cache/photo.jpg',
      onProgress: progress => {
        reported.push(progress);
      },
    });

    const emit = createUploadTaskMock.mock.calls[0]?.[1].onProgress;
    emit?.({ bytesSent: 256n, totalBytes: 1024n });
    emit?.({ bytesSent: 1024n, totalBytes: 1024n });
    emit?.({ bytesSent: 10n, totalBytes: 0n });

    expect(reported).toEqual([0.25, 1, null]);
  });

  it('releases the admitted key when a cancel lands during the presign', async () => {
    await expect(
      uploadOne({
        attachmentId: 'att-5',
        path: 'path-5',
        extension: 'pdf',
        contentType: 'application/pdf',
        contentLength: 100,
        localUri: 'file:///cache/cancelled.pdf',
        onProgress: () => undefined,
        isCancelled: () => true,
      })
    ).rejects.toThrow('Upload cancelled');

    const release = vi.mocked(trpcClient.cloudAgentNext.releasePendingUploads.mutate);
    expect(release).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith({ objectKeys: ['key.bin'] });
    expect(createUploadTaskMock).not.toHaveBeenCalled();
  });

  it('releases the admitted key through the organization mutation for an organization upload', async () => {
    vi.mocked(
      trpcClient.organizations.cloudAgentNext.getAttachmentUploadUrl.mutate
    ).mockResolvedValue({
      signedUrl: 'https://r2.example.com/org-signed',
      key: 'org/2026/08/uuid/doc.pdf',
      expiresAt: new Date().toISOString(),
    });

    await expect(
      uploadOne({
        organizationId: 'org-1',
        attachmentId: 'att-6',
        path: 'path-6',
        extension: 'pdf',
        contentType: 'application/pdf',
        contentLength: 100,
        localUri: 'file:///cache/org.pdf',
        onProgress: () => undefined,
        isCancelled: () => true,
      })
    ).rejects.toThrow('Upload cancelled');

    const release = vi.mocked(trpcClient.organizations.cloudAgentNext.releasePendingUploads.mutate);
    expect(release).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith({
      organizationId: 'org-1',
      objectKeys: ['org/2026/08/uuid/doc.pdf'],
    });
    expect(trpcClient.cloudAgentNext.releasePendingUploads.mutate).not.toHaveBeenCalled();
  });

  it('still rejects with "Upload cancelled" when the release itself fails', async () => {
    vi.mocked(trpcClient.cloudAgentNext.releasePendingUploads.mutate).mockRejectedValue(
      new Error('release unavailable')
    );

    await expect(
      uploadOne({
        attachmentId: 'att-7',
        path: 'path-7',
        extension: 'pdf',
        contentType: 'application/pdf',
        contentLength: 100,
        localUri: 'file:///cache/release-fails.pdf',
        onProgress: () => undefined,
        isCancelled: () => true,
      })
    ).rejects.toThrow('Upload cancelled');
  });

  it('settles a stalled upload as "Upload stalled", cancels the native request, and stays retryable', async () => {
    vi.useFakeTimers();
    uploadAsyncImpl = () => new Promise(() => undefined);

    const pending = uploadOne({
      attachmentId: 'att-8',
      path: 'path-8',
      extension: 'pdf',
      contentType: 'application/pdf',
      contentLength: 100,
      localUri: 'file:///cache/stalled.pdf',
      onProgress: () => undefined,
    });
    const error = rejectionOf(pending);

    await vi.advanceTimersByTimeAsync(AGENT_ATTACHMENT_UPLOAD_STALL_MS);

    expect(await error).toEqual(new Error('Upload stalled'));
    expect(createdTask().cancel).toHaveBeenCalledTimes(1);
    expect(classifyUploadFailure(await error)).toEqual({
      retryable: true,
      reason: expect.any(String),
    });
  });

  it('settles a stall as retryable even when the native cancel throws', async () => {
    // `cancel()` is the last act of the window, after the promise already
    // settled as retryable. A native cancel that throws must not escape the
    // timer: nothing upstream can catch it there, and the chip is already on
    // the retry path.
    vi.useFakeTimers();
    uploadAsyncImpl = () => new Promise(() => undefined);
    createUploadTaskMock.mockImplementationOnce(() => ({
      uploadAsync: vi.fn(() => uploadAsyncImpl()),
      cancel: vi.fn(() => {
        throw new Error('native cancel failed');
      }),
    }));

    const pending = uploadOne({
      attachmentId: 'att-8b',
      path: 'path-8b',
      extension: 'pdf',
      contentType: 'application/pdf',
      contentLength: 100,
      localUri: 'file:///cache/stalled-cancel.pdf',
      onProgress: () => undefined,
    });
    const error = rejectionOf(pending);

    await vi.advanceTimersByTimeAsync(AGENT_ATTACHMENT_UPLOAD_STALL_MS);

    expect(await error).toEqual(new Error('Upload stalled'));
    expect(createdTask().cancel).toHaveBeenCalledTimes(1);
    expect(classifyUploadFailure(await error)).toEqual({
      retryable: true,
      reason: expect.any(String),
    });
  });

  it('removes the foreground listener once the transfer succeeds', async () => {
    // The subscription is the window's only handle on the foreground source, so
    // it must be released on the success path too, not only on a stall.
    vi.useFakeTimers();
    const listeners = new Set<(state: string) => void>();
    setUploadForegroundSource({
      addEventListener: (_type, handler) => {
        listeners.add(handler);
        return {
          remove: () => {
            listeners.delete(handler);
          },
        };
      },
    });
    const transfer = Promise.withResolvers<unknown>();
    uploadAsyncImpl = () => transfer.promise;

    const pending = uploadOne({
      attachmentId: 'att-8c',
      path: 'path-8c',
      extension: 'pdf',
      contentType: 'application/pdf',
      contentLength: 100,
      localUri: 'file:///cache/succeeds.pdf',
      onProgress: () => undefined,
    });

    // The window is built after the presign resolves, so let that land first.
    await vi.advanceTimersByTimeAsync(0);
    expect(listeners.size).toBe(1);

    transfer.resolve({ status: 200, body: '', headers: {} });
    await expect(pending).resolves.toEqual({ key: 'key.bin' });
    expect(listeners.size).toBe(0);
    setUploadForegroundSource({ addEventListener: () => ({ remove: () => undefined }) });
  });

  it('re-arms the stall window on every progress event', async () => {
    vi.useFakeTimers();
    uploadAsyncImpl = () => new Promise(() => undefined);

    const pending = uploadOne({
      attachmentId: 'att-9',
      path: 'path-9',
      extension: 'pdf',
      contentType: 'application/pdf',
      contentLength: 100,
      localUri: 'file:///cache/progressing.pdf',
      onProgress: () => undefined,
    });
    let settled = false;
    const outcome = (async () => {
      const error = await rejectionOf(pending);
      settled = true;
      return error;
    })();

    await vi.advanceTimersByTimeAsync(AGENT_ATTACHMENT_UPLOAD_STALL_MS - 1);
    const emit = createUploadTaskMock.mock.calls[0]?.[1].onProgress;
    emit?.({ bytesSent: 40, totalBytes: 100 });
    await vi.advanceTimersByTimeAsync(AGENT_ATTACHMENT_UPLOAD_STALL_MS - 1);

    // Both windows ran out short of the limit, so the transfer is still live.
    expect(settled).toBe(false);
    expect(createdTask().cancel).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(AGENT_ATTACHMENT_UPLOAD_STALL_MS);

    expect(await outcome).toEqual(new Error('Upload stalled'));
    expect(createdTask().cancel).toHaveBeenCalledTimes(1);
  });

  it('does not judge an upload for time the app spent in the background', async () => {
    // An iOS transfer keeps moving in a background URLSession while the app is
    // suspended, and JavaScript timers do not run there. The window must not
    // spend the suspended time against the transfer, or a returning app cancels
    // an upload that never stalled.
    vi.useFakeTimers();
    const listeners = new Set<(state: string) => void>();
    setUploadForegroundSource({
      addEventListener: (_type, handler) => {
        listeners.add(handler);
        return {
          remove: () => {
            listeners.delete(handler);
          },
        };
      },
    });
    const sendState = (state: string) => {
      for (const handler of listeners) {
        handler(state);
      }
    };
    uploadAsyncImpl = () => new Promise(() => undefined);

    const pending = uploadOne({
      attachmentId: 'att-10',
      path: 'path-10',
      extension: 'pdf',
      contentType: 'application/pdf',
      contentLength: 100,
      localUri: 'file:///cache/backgrounded.pdf',
      onProgress: () => undefined,
    });
    let settled = false;
    const outcome = (async () => {
      const error = await rejectionOf(pending);
      settled = true;
      return error;
    })();

    // The window is built after the presign resolves, so let that land first,
    // otherwise the state change reaches no listener.
    await vi.advanceTimersByTimeAsync(0);
    expect(listeners.size).toBe(1);
    sendState('background');
    await vi.advanceTimersByTimeAsync(AGENT_ATTACHMENT_UPLOAD_STALL_MS * 3);

    // Three windows of suspended time must not be held against the transfer.
    expect(settled).toBe(false);
    expect(createdTask().cancel).not.toHaveBeenCalled();

    // Back in front, it gets a whole fresh window before it counts as stalled.
    sendState('active');
    await vi.advanceTimersByTimeAsync(AGENT_ATTACHMENT_UPLOAD_STALL_MS - 1);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(await outcome).toEqual(new Error('Upload stalled'));
    setUploadForegroundSource({ addEventListener: () => ({ remove: () => undefined }) });
  });

  it('uses a pre-signed URL without issuing another single-file presign', async () => {
    await uploadOne({
      attachmentId: 'att-presigned',
      path: 'path-presigned',
      extension: 'pdf',
      contentType: 'application/pdf',
      contentLength: 100,
      localUri: 'file:///cache/presigned.pdf',
      presigned: { signedUrl: 'https://r2.example.com/batch-signed', key: 'batch-key.pdf' },
      onProgress: () => undefined,
    });

    expect(trpcClient.cloudAgentNext.getAttachmentUploadUrl.mutate).not.toHaveBeenCalled();
    expect(createUploadTaskMock).toHaveBeenCalledWith(
      'https://r2.example.com/batch-signed',
      expect.any(Object)
    );
  });

  it('releases a pre-signed admitted key when cancelled before the PUT starts', async () => {
    await expect(
      uploadOne({
        attachmentId: 'att-presigned-cancel',
        path: 'path-presigned-cancel',
        extension: 'pdf',
        contentType: 'application/pdf',
        contentLength: 100,
        localUri: 'file:///cache/presigned-cancel.pdf',
        presigned: { signedUrl: 'https://r2.example.com/batch-cancel', key: 'batch-cancel.pdf' },
        onProgress: () => undefined,
        isCancelled: () => true,
      })
    ).rejects.toThrow('Upload cancelled');

    expect(trpcClient.cloudAgentNext.getAttachmentUploadUrl.mutate).not.toHaveBeenCalled();
    expect(trpcClient.cloudAgentNext.releasePendingUploads.mutate).toHaveBeenCalledWith({
      objectKeys: ['batch-cancel.pdf'],
    });
    expect(createUploadTaskMock).not.toHaveBeenCalled();
  });

  it('registers no foreground listener when building the native task throws', async () => {
    // A cache-owned file can disappear between the cancel check and the task
    // construction, so `createUploadTask` may throw. This pins the registration
    // ORDER, not add/remove on one path: the window is built before the task but
    // `run()` — the one place that registers the listener — is called after it,
    // so a throw from `createUploadTask` happens while nothing is subscribed.
    // Reordering those two statements would leak a listener here.
    const listeners = new Set<(state: string) => void>();
    setUploadForegroundSource({
      addEventListener: (_type, handler) => {
        listeners.add(handler);
        return {
          remove: () => {
            listeners.delete(handler);
          },
        };
      },
    });
    createUploadTaskMock.mockImplementationOnce(() => {
      throw new Error('file no longer exists');
    });

    await expect(
      uploadOne({
        attachmentId: 'att-11',
        path: 'path-11',
        extension: 'pdf',
        contentType: 'application/pdf',
        contentLength: 100,
        localUri: 'file:///cache/vanished.pdf',
        onProgress: () => undefined,
      })
    ).rejects.toThrow('file no longer exists');

    expect(listeners.size).toBe(0);
    setUploadForegroundSource({ addEventListener: () => ({ remove: () => undefined }) });
  });
});

describe('presignAttachments', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('presigns multiple files with one batch mutation and no per-file mutations', async () => {
    vi.mocked(trpcClient.cloudAgentNext.getAttachmentUploadUrls.mutate).mockResolvedValue([
      {
        ok: true,
        attachmentId: 'att-1',
        signedUrl: 'https://r2.example.com/one',
        key: 'key-1.pdf',
        expiresAt: '2027-01-01T00:00:00.000Z',
      },
      {
        ok: false,
        attachmentId: 'att-2',
        error: { code: 'BAD_REQUEST', message: 'Attachment exceeds the maximum size' },
      },
    ]);

    const results = await presignAttachments({
      attachments: [
        {
          attachmentId: 'att-1',
          path: 'path-1',
          extension: 'pdf',
          contentType: 'application/pdf',
          contentLength: 100,
        },
        {
          attachmentId: 'att-2',
          path: 'path-1',
          extension: 'pdf',
          contentType: 'application/pdf',
          contentLength: 200,
        },
      ],
    });

    const batch = vi.mocked(trpcClient.cloudAgentNext.getAttachmentUploadUrls.mutate);
    expect(batch).toHaveBeenCalledTimes(1);
    expect(batch).toHaveBeenCalledWith({
      items: [
        {
          messageUuid: 'path-1',
          attachmentId: 'att-1',
          contentType: 'application/pdf',
          contentLength: 100,
          extension: 'pdf',
        },
        {
          messageUuid: 'path-1',
          attachmentId: 'att-2',
          contentType: 'application/pdf',
          contentLength: 200,
          extension: 'pdf',
        },
      ],
    });
    expect(trpcClient.cloudAgentNext.getAttachmentUploadUrl.mutate).not.toHaveBeenCalled();
    expect(results.map(result => result.attachmentId)).toEqual(['att-1', 'att-2']);
    expect(results[1]).toMatchObject({
      ok: false,
      error: { code: 'BAD_REQUEST', message: 'Attachment exceeds the maximum size' },
    });
  });

  it('routes an organization batch through the organization batch mutation', async () => {
    vi.mocked(
      trpcClient.organizations.cloudAgentNext.getAttachmentUploadUrls.mutate
    ).mockResolvedValue([]);

    await presignAttachments({
      organizationId: 'org-1',
      attachments: [
        {
          attachmentId: 'att-1',
          path: 'path-1',
          extension: 'pdf',
          contentType: 'application/pdf',
          contentLength: 100,
        },
      ],
    });

    expect(
      trpcClient.organizations.cloudAgentNext.getAttachmentUploadUrls.mutate
    ).toHaveBeenCalledWith({
      organizationId: 'org-1',
      items: [
        {
          messageUuid: 'path-1',
          attachmentId: 'att-1',
          contentType: 'application/pdf',
          contentLength: 100,
          extension: 'pdf',
        },
      ],
    });
    expect(trpcClient.cloudAgentNext.getAttachmentUploadUrls.mutate).not.toHaveBeenCalled();
  });
});
