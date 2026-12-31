import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import {
  buildCloudAgentAttachments,
  calculateUploadProgress,
  classifyCloudAgentAttachmentType,
  formatUnsupportedCloudAgentAttachmentError,
  preprocessCloudAgentAttachmentFile,
  selectFilesWithinAttachmentLimit,
  shouldCancelCloudAgentAttachmentUpload,
  shouldContinueCloudAgentAttachmentUpload,
  shouldEmitUploadProgressUpdate,
  UPLOAD_PROGRESS_THROTTLE_MS,
  useCloudAgentAttachmentUpload,
  type CloudAgentAttachmentFile,
} from './useCloudAgentAttachmentUpload';
import {
  CLOUD_AGENT_ATTACHMENT_MAX_COUNT,
  CLOUD_AGENT_ATTACHMENT_MAX_SIZE_BYTES,
  CLOUD_AGENT_IMAGE_MAX_ORIGINAL_SIZE_BYTES,
} from '@/lib/cloud-agent/constants';

jest.mock('@tanstack/react-query', () => {
  const mutateAsync = jest.fn(async () => ({ success: true }));
  return {
    useMutation: () => ({ mutateAsync }),
    __mockMutateAsync: mutateAsync,
  };
});

jest.mock('@/lib/trpc/utils', () => {
  const mutation = { mutationOptions: () => ({}) };
  const cloudAgentNext = {
    getAttachmentUploadUrl: mutation,
    releasePendingUploads: mutation,
  };
  return {
    useTRPC: () => ({
      cloudAgentNext,
      organizations: { cloudAgentNext },
    }),
  };
});

function createFile(name: string, type: string, size = 32) {
  return new File([new Uint8Array(size)], name, { type });
}

describe('cloud agent attachment classification', () => {
  it('normalizes Markdown filenames only for browser text-compatible MIME values', () => {
    expect(classifyCloudAgentAttachmentType(createFile('notes.md', ''))).toBe('text/markdown');
    expect(classifyCloudAgentAttachmentType(createFile('NOTES.MD', 'text/plain'))).toBe(
      'text/markdown'
    );
    expect(classifyCloudAgentAttachmentType(createFile('notes.md', 'text/markdown'))).toBe(
      'text/markdown'
    );
    expect(
      classifyCloudAgentAttachmentType(createFile('spoofed.md', 'application/pdf'))
    ).toBeNull();
    expect(
      classifyCloudAgentAttachmentType(createFile('spoofed.md', 'application/octet-stream'))
    ).toBeNull();
  });

  it('formats unsupported attachment errors from the shared type contract', () => {
    expect(
      formatUnsupportedCloudAgentAttachmentError(createFile('archive.zip', 'application/zip'))
    ).toBe(
      'File type not supported: application/zip. Attach PNG, JPEG, WebP, GIF, PDF, TXT, MD, or CSV files.'
    );
    expect(formatUnsupportedCloudAgentAttachmentError(createFile('archive.zip', ''))).toBe(
      'File type not supported: archive.zip. Attach PNG, JPEG, WebP, GIF, PDF, TXT, MD, or CSV files.'
    );
  });

  it('accepts PDF, text, and CSV documents without accepting unsupported files', () => {
    expect(classifyCloudAgentAttachmentType(createFile('report.pdf', 'application/pdf'))).toBe(
      'application/pdf'
    );
    expect(classifyCloudAgentAttachmentType(createFile('report.pdf', ''))).toBe('application/pdf');
    expect(classifyCloudAgentAttachmentType(createFile('context.txt', 'text/plain'))).toBe(
      'text/plain'
    );
    expect(classifyCloudAgentAttachmentType(createFile('context.txt', ''))).toBe('text/plain');
    expect(classifyCloudAgentAttachmentType(createFile('records.csv', 'text/csv'))).toBe(
      'text/csv'
    );
    expect(classifyCloudAgentAttachmentType(createFile('records.csv', ''))).toBe('text/csv');
    expect(classifyCloudAgentAttachmentType(createFile('records.csv', 'text/plain'))).toBeNull();
    expect(classifyCloudAgentAttachmentType(createFile('records.txt', 'text/csv'))).toBeNull();
    expect(
      classifyCloudAgentAttachmentType(createFile('archive.zip', 'application/zip'))
    ).toBeNull();
  });
});

describe('cloud agent attachment preprocessing', () => {
  it('uses existing image preprocessing semantics for images', async () => {
    const file = createFile('diagram.png', 'image/png');
    const resized = createFile('diagram.png', 'image/png', 16);
    const processImage = jest.fn().mockResolvedValue(resized);

    await expect(preprocessCloudAgentAttachmentFile(file, processImage)).resolves.toEqual({
      file: resized,
      contentType: 'image/png',
      kind: 'image',
    });
    expect(processImage).toHaveBeenCalledWith(file, {
      allowedTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
      maxOriginalFileSizeBytes: CLOUD_AGENT_IMAGE_MAX_ORIGINAL_SIZE_BYTES,
      maxFileSizeBytes: CLOUD_AGENT_ATTACHMENT_MAX_SIZE_BYTES,
      resizeImages: { maxDimensionPx: 1536 },
    });
  });

  it('rejects unsupported files with the shared error copy', async () => {
    await expect(
      preprocessCloudAgentAttachmentFile(createFile('archive.zip', 'application/zip'))
    ).rejects.toThrow(
      'File type not supported: application/zip. Attach PNG, JPEG, WebP, GIF, PDF, TXT, MD, or CSV files.'
    );
  });

  it('does not transform documents and enforces the final upload size limit', async () => {
    const file = createFile('notes.md', 'text/plain');
    const processImage = jest.fn();

    await expect(preprocessCloudAgentAttachmentFile(file, processImage)).resolves.toEqual({
      file,
      contentType: 'text/markdown',
      kind: 'document',
    });
    expect(processImage).not.toHaveBeenCalled();

    const oversized = createFile(
      'report.pdf',
      'application/pdf',
      CLOUD_AGENT_ATTACHMENT_MAX_SIZE_BYTES + 1
    );
    await expect(preprocessCloudAgentAttachmentFile(oversized, processImage)).rejects.toThrow(
      'Final file too large'
    );
  });
});

describe('cloud agent attachment upload continuation', () => {
  it('stops upload continuation for cancelled attachments', () => {
    expect(shouldContinueCloudAgentAttachmentUpload(true, true)).toBe(false);
  });

  it('stops upload continuation after unmount', () => {
    expect(shouldContinueCloudAgentAttachmentUpload(false, false)).toBe(false);
  });

  it('allows upload continuation while mounted and not cancelled', () => {
    expect(shouldContinueCloudAgentAttachmentUpload(true, false)).toBe(true);
  });
});

describe('cloud agent attachment cancellation markers', () => {
  it('requires cancellation markers for each in-flight state', () => {
    expect(shouldCancelCloudAgentAttachmentUpload('processing')).toBe(true);
    expect(shouldCancelCloudAgentAttachmentUpload('pending')).toBe(true);
    expect(shouldCancelCloudAgentAttachmentUpload('uploading')).toBe(true);
  });

  it('does not require cancellation markers for terminal states', () => {
    expect(shouldCancelCloudAgentAttachmentUpload('error')).toBe(false);
    expect(shouldCancelCloudAgentAttachmentUpload('complete')).toBe(false);
  });
});

describe('cloud agent attachment upload progress', () => {
  it('computes clamped progress percentages and rejects invalid totals', () => {
    expect(calculateUploadProgress(50, 100)).toBe(50);
    expect(calculateUploadProgress(200, 100)).toBe(100);
    expect(calculateUploadProgress(-10, 100)).toBe(0);
    expect(calculateUploadProgress(10, 0)).toBeNull();
    expect(calculateUploadProgress(Number.NaN, 100)).toBeNull();
    expect(calculateUploadProgress(10, Number.POSITIVE_INFINITY)).toBeNull();
  });

  it('emits leading and completion updates immediately while throttling and deduplicating the rest', () => {
    const now = 1000;
    expect(shouldEmitUploadProgressUpdate(0, now, { lastProgress: 0, lastEmittedAt: null })).toBe(
      false
    );
    expect(shouldEmitUploadProgressUpdate(1, now, { lastProgress: 0, lastEmittedAt: null })).toBe(
      true
    );
    expect(
      shouldEmitUploadProgressUpdate(1, now + 200, { lastProgress: 1, lastEmittedAt: now })
    ).toBe(false);

    const state = { lastProgress: 1, lastEmittedAt: now };
    expect(shouldEmitUploadProgressUpdate(20, now + UPLOAD_PROGRESS_THROTTLE_MS - 1, state)).toBe(
      false
    );
    expect(shouldEmitUploadProgressUpdate(20, now + UPLOAD_PROGRESS_THROTTLE_MS, state)).toBe(true);
    expect(
      shouldEmitUploadProgressUpdate(100, now + UPLOAD_PROGRESS_THROTTLE_MS + 1, {
        lastProgress: 20,
        lastEmittedAt: now + UPLOAD_PROGRESS_THROTTLE_MS,
      })
    ).toBe(true);
    expect(shouldEmitUploadProgressUpdate(null, now + 1000, state)).toBe(false);
    expect(shouldEmitUploadProgressUpdate(Number.NaN, now + 1000, state)).toBe(false);
  });

  it('bounds re-renders during high-frequency progress bursts and completes accurately', async () => {
    const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
    const previous = {
      window: globalThis.window,
      document: globalThis.document,
      XMLHttpRequest: globalThis.XMLHttpRequest,
      IS_REACT_ACT_ENVIRONMENT: (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
        .IS_REACT_ACT_ENVIRONMENT,
    };
    class FakeXMLHttpRequest {
      static instances: FakeXMLHttpRequest[] = [];
      upload: {
        onprogress?: (event: { lengthComputable: boolean; loaded: number; total: number }) => void;
      } = {};
      status = 200;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      open = jest.fn();
      setRequestHeader = jest.fn();
      send = jest.fn();
      abort = jest.fn(() => {
        this.onabort?.();
      });

      constructor() {
        FakeXMLHttpRequest.instances.push(this);
      }
    }

    let now = 1000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    const getUploadUrl = jest.fn(async (input: { attachmentId: string }) => ({
      key: `uploads/${input.attachmentId}`,
      signedUrl: 'https://upload.example/object',
      expiresAt: '2099-01-01T00:00:00.000Z',
    }));
    Object.assign(globalThis, {
      window,
      document: window.document,
      XMLHttpRequest: FakeXMLHttpRequest,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    const container = window.document.getElementById('root');
    if (!container) throw new Error('Missing test root');
    const root = createRoot(container);
    let renders = 0;
    let api: ReturnType<typeof useCloudAgentAttachmentUpload> | undefined;
    function Harness() {
      renders += 1;
      api = useCloudAgentAttachmentUpload({
        messageUuid: 'message-1',
        getUploadUrl: { personal: getUploadUrl, organization: getUploadUrl },
      });
      return null;
    }
    const flush = async () => {
      for (let index = 0; index < 5; index += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
    };

    try {
      act(() => root.render(createElement(Harness)));
      act(() => api?.addFiles([createFile('notes.txt', 'text/plain')]));
      await flush();

      expect(getUploadUrl).toHaveBeenCalledTimes(1);
      expect(api?.attachments[0]?.status).toBe('uploading');
      const xhr = FakeXMLHttpRequest.instances[0];
      if (!xhr) throw new Error('Upload XHR was not created');

      const rendersBeforeBurst = renders;
      for (let index = 1; index <= 60; index += 1) {
        now = 1000 + index;
        act(() => {
          xhr.upload.onprogress?.({
            lengthComputable: true,
            loaded: index,
            total: 100,
          });
        });
      }
      expect(renders - rendersBeforeBurst).toBeLessThanOrEqual(2);
      expect(api?.attachments[0]?.progress).toBe(1);

      now = 2000;
      act(() => {
        xhr.upload.onprogress?.({ lengthComputable: true, loaded: 100, total: 100 });
      });
      expect(api?.attachments[0]?.progress).toBe(100);

      act(() => xhr.onload?.());
      await flush();
      expect(api?.attachments[0]).toMatchObject({ status: 'complete', progress: 100 });
    } finally {
      await act(async () => root.unmount());
      nowSpy.mockRestore();
      Object.assign(globalThis, previous);
    }
  });
});

describe('cloud agent attachment batch upload', () => {
  it('presigns added files once per batch and releases keys cancelled in flight once', async () => {
    const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
    let resolvePresign:
      | ((
          results: {
            attachmentId: string;
            ok: true;
            signedUrl: string;
            key: string;
          }[]
        ) => void)
      | undefined;
    const getUploadUrls = jest.fn(
      (input: { messageUuid: string; items: { attachmentId: string }[] }) =>
        new Promise<
          {
            attachmentId: string;
            ok: true;
            signedUrl: string;
            key: string;
          }[]
        >(resolve => {
          resolvePresign = results => {
            resolve(
              input.items.map(item => ({
                ...results.find(result => result.attachmentId === item.attachmentId)!,
              }))
            );
          };
        })
    );
    class FakeXMLHttpRequest {
      upload: Record<string, unknown> = {};
      status = 200;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      open = jest.fn();
      setRequestHeader = jest.fn();
      send = jest.fn();
      abort = jest.fn(() => this.onabort?.());
    }
    const previous = {
      window: globalThis.window,
      document: globalThis.document,
      XMLHttpRequest: globalThis.XMLHttpRequest,
      IS_REACT_ACT_ENVIRONMENT: (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
        .IS_REACT_ACT_ENVIRONMENT,
    };
    Object.assign(globalThis, {
      window,
      document: window.document,
      XMLHttpRequest: FakeXMLHttpRequest,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    const container = window.document.getElementById('root');
    if (!container) throw new Error('Missing test root');
    const root = createRoot(container);
    const mutateAsync = (
      jest.requireMock('@tanstack/react-query') as { __mockMutateAsync: jest.Mock }
    ).__mockMutateAsync;
    mutateAsync.mockClear();
    let api: ReturnType<typeof useCloudAgentAttachmentUpload> | undefined;
    function Harness() {
      api = useCloudAgentAttachmentUpload({
        messageUuid: 'message-batch',
        getUploadUrls: { personal: getUploadUrls, organization: getUploadUrls },
      });
      return null;
    }
    const flush = async () => {
      for (let index = 0; index < 8; index += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
    };

    try {
      act(() => root.render(createElement(Harness)));
      act(() =>
        api?.addFiles([
          createFile('notes.txt', 'text/plain'),
          createFile('report.pdf', 'application/pdf'),
        ])
      );
      await flush();

      expect(getUploadUrls).toHaveBeenCalledTimes(1);
      const request = getUploadUrls.mock.calls[0]?.[0];
      expect(request?.messageUuid).toBe('message-batch');
      expect(request?.items).toHaveLength(2);
      const first = request?.items[0];
      const second = request?.items[1];
      if (!first || !second) throw new Error('Missing batch items');

      act(() => api?.removeAttachment(first.attachmentId));
      resolvePresign?.([
        {
          attachmentId: first.attachmentId,
          ok: true,
          signedUrl: 'https://upload.example/one',
          key: 'user/cloud-agent/message-batch/one.txt',
        },
        {
          attachmentId: second.attachmentId,
          ok: true,
          signedUrl: 'https://upload.example/two',
          key: 'user/cloud-agent/message-batch/two.pdf',
        },
      ]);
      await flush();

      expect(mutateAsync).toHaveBeenCalledTimes(1);
      expect(mutateAsync).toHaveBeenCalledWith({
        objectKeys: ['user/cloud-agent/message-batch/one.txt'],
      });
    } finally {
      await act(async () => root.unmount());
      Object.assign(globalThis, previous);
    }
  });
});

describe('cloud agent attachment descriptors and limits', () => {
  it('builds canonical attachments from completed uploads in display order', () => {
    const attachments: CloudAgentAttachmentFile[] = [
      {
        id: 'one',
        file: createFile('notes.md', 'text/markdown'),
        contentType: 'text/markdown',
        kind: 'document',
        status: 'complete',
        progress: 100,
        r2Key: 'user/cloud-agent/message/one.md',
      },
      {
        id: 'two',
        file: createFile('still-pending.pdf', 'application/pdf'),
        contentType: 'application/pdf',
        kind: 'document',
        status: 'uploading',
        progress: 25,
      },
      {
        id: 'three',
        file: createFile('image.png', 'image/png'),
        contentType: 'image/png',
        kind: 'image',
        status: 'complete',
        progress: 100,
        r2Key: 'user/cloud-agent/message/three.png',
      },
    ];

    expect(buildCloudAgentAttachments('message-uuid', attachments)).toEqual({
      path: 'message-uuid',
      files: ['one.md', 'three.png'],
    });
  });

  it('keeps no more than five files per prompt', () => {
    const selected = selectFilesWithinAttachmentLimit(
      [createFile('four.txt', 'text/plain'), createFile('five.pdf', 'application/pdf')],
      CLOUD_AGENT_ATTACHMENT_MAX_COUNT - 1
    );

    expect(selected.acceptedFiles).toHaveLength(1);
    expect(selected.rejectedCount).toBe(1);
    expect(selectFilesWithinAttachmentLimit([createFile('six.txt', 'text/plain')], 5)).toEqual({
      acceptedFiles: [],
      rejectedCount: 1,
    });
  });
});
