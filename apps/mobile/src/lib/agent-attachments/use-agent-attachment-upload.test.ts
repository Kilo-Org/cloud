/* eslint-disable max-lines -- the Row 3.3 hook FSM suite shares this single owned test file with the pure upload-contract helpers */
import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type ImageResult } from 'expo-image-manipulator';

import { i18n } from '@/i18n';
import { AGENT_ATTACHMENT_MAX_BYTES } from './constants';
import {
  type AgentAttachment,
  type AgentAttachmentSubmissionPayload,
  type AgentAttachmentWire,
  buildSubmissionPayload,
  buildWirePayload,
  classifyUploadFailure,
  hasAnyFailedAttachment,
  isAnyAttachmentUploading,
} from './agent-attachment-types';
import type * as LocalImageModule from './local-image';
import { LocalImageError } from './local-image';
import { createAttachmentProgressStore } from './attachment-progress';
import {
  type AgentAttachmentCandidate,
  type UploadPendingResult,
  useAgentAttachmentUpload,
} from './use-agent-attachment-upload';
// Tests import pure helpers from their owning module (not the hook barrel).

// ---- Row 3.3 hook-test mocks ----
//
// The hook tests below drive the upload FSM through `useAgentAttachmentUpload`
// with `uploadOne` as a manually-resolved promise. `uploadOne` is mocked so
// the upload-task module and the tRPC client never load in the node env.

/** The bounded decode the strip asks for: never a full-resolution photo. */
type DecodeOptions = { maxWidth?: number; maxHeight?: number };

/** The context `ImageManipulator.manipulate` hands back before `renderAsync`. */
type StubImageContext = { renderAsync: () => Promise<StubImageRef> };

/** The decoded image ref the mocked `renderAsync` resolves to. */
type StubImageRef = {
  width: number;
  height: number;
  release: () => void;
  saveAsync: (options?: unknown) => Promise<ImageResult>;
};

type UploadOneArgs = {
  organizationId?: string;
  attachmentId: string;
  path: string;
  extension: string;
  contentType: string;
  contentLength: number;
  localUri: string;
  presigned?: { signedUrl: string; key: string };
  onProgress: (progress: number | null) => void;
  onTask?: (task: { cancel: () => void }) => void;
  onAdmitted?: (key: string) => void;
  isCancelled?: () => boolean;
};

const hoisted = vi.hoisted(() => {
  let idCounter = 0;
  return {
    randomUUID: vi.fn(() => `uuid-${(idCounter += 1)}`),
    uploadOne: vi.fn<(args: UploadOneArgs) => Promise<{ key: string }>>(),
    presignAttachments: vi.fn<
      (args: { organizationId?: string; attachments: { attachmentId: string }[] }) => Promise<
        (
          | {
              ok: true;
              attachmentId: string;
              signedUrl: string;
              key: string;
              expiresAt: string;
            }
          | {
              ok: false;
              attachmentId: string;
              error: { code: string; message: string };
            }
        )[]
      >
    >(args =>
      Promise.resolve(
        args.attachments.map(attachment => ({
          ok: true as const,
          attachmentId: attachment.attachmentId,
          signedUrl: `https://r2.example.com/${attachment.attachmentId}`,
          key: `${attachment.attachmentId}.pdf`,
          expiresAt: new Date().toISOString(),
        }))
      )
    ),
    releasePendingUploads: vi.fn<
      (args: { organizationId?: string; objectKeys: string[] }) => Promise<void> | undefined
    >(() => undefined),
    announceForA11y: vi.fn(),
    announcingToastError: vi.fn(),
    announcingToastWarning: vi.fn(),
    measureLocalSize: vi.fn(),
    // Contextual image API: `manipulate` records the decode request and hands
    // back the context whose `renderAsync` resolves `rendered`; every rendered
    // ref saves through the shared `saveAsync`.
    manipulate: vi.fn<(source: string, options?: DecodeOptions) => StubImageContext>(),
    rendered: vi.fn<() => Promise<StubImageRef>>(),
    saveAsync: vi.fn<(options?: unknown) => Promise<ImageResult>>(),
    cancel: vi.fn<() => void>(),
    fileDelete: vi.fn(),
    captureException: vi.fn(),
    deletedUris: new Set<string>(),
    encodeLocalImage: vi.fn<(uri: string) => Promise<{ media: string; data: string }>>(),
  };
});

vi.mock('expo-crypto', () => ({ randomUUID: hoisted.randomUUID }));
vi.mock('@sentry/react-native', () => ({ captureException: hoisted.captureException }));
vi.mock('expo-image-manipulator', () => ({
  SaveFormat: { PNG: 'png', WEBP: 'webp', JPEG: 'jpeg' },
  ImageManipulator: {
    manipulate: hoisted.manipulate,
  },
}));
vi.mock('@/lib/agent-attachments/local-image', async importOriginal => ({
  ...(await importOriginal<typeof LocalImageModule>()),
  encodeLocalImage: hoisted.encodeLocalImage,
}));
vi.mock('sonner-native', () => ({
  toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() },
}));
vi.mock('@/lib/a11y/announce', () => ({ announceForA11y: hoisted.announceForA11y }));
vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: {
    error: hoisted.announcingToastError,
    success: vi.fn(),
    warning: hoisted.announcingToastWarning,
  },
}));
vi.mock('@/lib/agent-attachments/upload-task', () => ({
  normalizeFilename: (name: string) => name,
  measureLocalSize: hoisted.measureLocalSize,
  describeTerminalReason: () => "This file can't be uploaded.",
  presignAttachments: hoisted.presignAttachments,
  uploadOne: hoisted.uploadOne,
  releasePendingUploads: hoisted.releasePendingUploads,
}));
vi.mock('expo-file-system', () => {
  class FileMock {
    uri: string;
    constructor(uri: string) {
      this.uri = uri;
    }
    get exists() {
      return !hoisted.deletedUris.has(this.uri);
    }
    delete() {
      if (hoisted.deletedUris.has(this.uri)) {
        // already deleted — idempotent, matching production
        return;
      }
      hoisted.deletedUris.add(this.uri);
      hoisted.fileDelete(this.uri);
    }
  }
  return {
    File: FileMock,
    Paths: { cache: { uri: 'file:///cache' } },
  };
});

/**
 * Arms the metadata strip's contextual image API: the bounded decode renders at
 * once and every rendered ref saves through the shared `saveAsync` mock, which
 * a test overrides with a pending or failing promise.
 */
function armStrip(): void {
  hoisted.manipulate.mockReset();
  hoisted.rendered.mockReset();
  hoisted.saveAsync.mockReset();
  hoisted.manipulate.mockReturnValue({ renderAsync: hoisted.rendered });
  hoisted.rendered.mockResolvedValue({
    width: 100,
    height: 100,
    release: vi.fn<() => void>(),
    saveAsync: hoisted.saveAsync,
  });
  hoisted.saveAsync.mockResolvedValue({
    uri: 'file:///cache/stripped.jpg',
    width: 100,
    height: 100,
  });
}

function makeAttachment(overrides: Partial<AgentAttachment>): AgentAttachment {
  return {
    id: 'a1',
    filename: 'doc.pdf',
    kind: 'document',
    extension: 'pdf',
    mimeType: 'application/pdf',
    size: 1024,
    localUri: 'file:///cache/doc.pdf',
    status: 'uploaded',
    progress: 1,
    remoteFilename: 'org/2026/07/uuid/doc.pdf',
    ...overrides,
  };
}

describe('classifyUploadFailure — terminal (presign policy rejections)', () => {
  it('marks BAD_REQUEST as terminal', () => {
    expect(
      classifyUploadFailure({ data: { code: 'BAD_REQUEST', message: 'extension not allowed' } })
    ).toEqual({ retryable: false, reason: 'extension not allowed' });
  });

  it('marks FORBIDDEN as terminal', () => {
    expect(classifyUploadFailure({ data: { code: 'FORBIDDEN', message: 'org policy' } })).toEqual({
      retryable: false,
      reason: 'org policy',
    });
  });

  it('marks UNPROCESSABLE_CONTENT as terminal', () => {
    expect(
      classifyUploadFailure({ data: { code: 'UNPROCESSABLE_CONTENT', message: 'bad extension' } })
    ).toEqual({ retryable: false, reason: 'bad extension' });
  });

  it('marks UNAUTHORIZED as terminal', () => {
    expect(classifyUploadFailure({ data: { code: 'UNAUTHORIZED', message: 'expired' } })).toEqual({
      retryable: false,
      reason: 'expired',
    });
  });

  it('marks NOT_FOUND as terminal', () => {
    expect(classifyUploadFailure({ data: { code: 'NOT_FOUND', message: 'gone' } })).toEqual({
      retryable: false,
      reason: 'gone',
    });
  });

  it('marks CONFLICT as terminal', () => {
    expect(classifyUploadFailure({ data: { code: 'CONFLICT', message: 'name taken' } })).toEqual({
      retryable: false,
      reason: 'name taken',
    });
  });

  it('reads shaped envelopes and falls back to the generic reason without a message', () => {
    expect(
      classifyUploadFailure({ shape: { data: { code: 'BAD_REQUEST', message: 'too large' } } })
    ).toEqual({ retryable: false, reason: 'too large' });
    expect(classifyUploadFailure({ shape: { data: { code: 'CONFLICT' } } })).toEqual({
      retryable: false,
      reason: i18n.t('chat.attachment.cantUpload'),
    });
  });
});

describe('classifyUploadFailure — retryable (network/timeout/408/429/5xx/PUT)', () => {
  it('marks a TypeError as retryable (network failure)', () => {
    expect(classifyUploadFailure(new TypeError('Network request failed'))).toEqual({
      retryable: true,
      reason: 'Network error',
    });
  });

  it('marks a non-terminal tRPC code as retryable', () => {
    expect(
      classifyUploadFailure({ data: { code: 'TOO_MANY_REQUESTS', message: 'slow down' } })
    ).toEqual({ retryable: true, reason: 'Upload failed' });
  });

  it('treats a bare top-level terminal code outside a tRPC envelope as retryable', () => {
    expect(classifyUploadFailure({ code: 'NOT_FOUND', message: 'file missing' })).toEqual({
      retryable: true,
      reason: 'Upload failed',
    });
    const nativeError = Object.assign(new Error('file missing'), { code: 'CONFLICT' });
    expect(classifyUploadFailure(nativeError)).toEqual({
      retryable: true,
      reason: 'Upload failed',
    });
  });

  it('marks an abort/cancel/expiry message as retryable', () => {
    expect(classifyUploadFailure(new Error('request aborted'))).toEqual({
      retryable: true,
      reason: 'Upload failed',
    });
    expect(classifyUploadFailure(new Error('Upload was canceled'))).toEqual({
      retryable: true,
      reason: 'Upload failed',
    });
    expect(classifyUploadFailure(new Error('URL expired'))).toEqual({
      retryable: true,
      reason: 'Upload failed',
    });
  });

  it('marks HTTP 408 / 429 / 5xx PUT failures as retryable', () => {
    expect(classifyUploadFailure(new Error('Upload failed with status 408'))).toEqual({
      retryable: true,
      reason: 'Upload failed',
    });
    expect(classifyUploadFailure(new Error('Upload failed with status 429'))).toEqual({
      retryable: true,
      reason: 'Upload failed',
    });
    expect(classifyUploadFailure(new Error('Upload failed with status 500'))).toEqual({
      retryable: true,
      reason: 'Upload failed',
    });
    expect(classifyUploadFailure(new Error('Upload failed with status 503'))).toEqual({
      retryable: true,
      reason: 'Upload failed',
    });
  });

  it('marks any other HTTP error as retryable (the plan pins PUT failures as retryable)', () => {
    expect(classifyUploadFailure(new Error('Upload failed with status 418'))).toEqual({
      retryable: true,
      reason: 'Upload failed',
    });
  });

  it('marks an unknown thrown value as retryable with a generic reason', () => {
    expect(classifyUploadFailure('something weird')).toEqual({
      retryable: true,
      reason: 'Upload failed',
    });
    expect(classifyUploadFailure(undefined)).toEqual({
      retryable: true,
      reason: 'Upload failed',
    });
  });

  it('never collapses retryable and terminal into a single bucket', () => {
    const retryable = classifyUploadFailure(new TypeError('Network request failed'));
    const terminal = classifyUploadFailure({ data: { code: 'BAD_REQUEST', message: 'x' } });
    expect(retryable.retryable).toBe(true);
    expect(terminal.retryable).toBe(false);
  });
});

describe('buildWirePayload', () => {
  it('returns undefined when no chips are uploaded', () => {
    expect(buildWirePayload([], 'path-1')).toBeUndefined();
  });

  it('returns undefined when chips are still uploading', () => {
    const list = [
      makeAttachment({ status: 'uploading', progress: 0.5 }),
      makeAttachment({ status: 'pending', progress: 0 }),
    ];
    expect(buildWirePayload(list, 'path-1')).toBeUndefined();
  });

  it('returns {path, files} for uploaded chips only', () => {
    const list = [
      makeAttachment({ id: 'a', remoteFilename: 'org/uuid/a.pdf' }),
      makeAttachment({ id: 'b', status: 'uploading', progress: 0.2 }),
      makeAttachment({ id: 'c', status: 'error', terminal: false }),
    ];
    const payload: AgentAttachmentWire | undefined = buildWirePayload(list, 'path-1');
    expect(payload).toEqual({ path: 'path-1', files: ['org/uuid/a.pdf'] });
  });
});

describe('buildSubmissionPayload', () => {
  it('returns undefined when no chips are uploaded', () => {
    expect(buildSubmissionPayload([], 'path-1', 'uuid-1')).toBeUndefined();
  });

  it('builds the S2 contract: wire + messageUuid + per-file descriptor with NO mime field', () => {
    const list = [
      makeAttachment({
        id: 'a',
        filename: 'a.pdf',
        size: 1024,
        remoteFilename: 'org/uuid/a.pdf',
      }),
    ];
    const payload: AgentAttachmentSubmissionPayload | undefined = buildSubmissionPayload(
      list,
      'path-1',
      'uuid-1'
    );
    expect(payload).toEqual({
      wire: { path: 'path-1', files: ['org/uuid/a.pdf'] },
      messageUuid: 'uuid-1',
      files: [
        {
          remoteName: 'org/uuid/a.pdf',
          originalName: 'a.pdf',
          size: 1024,
        },
      ],
    });
    // No `mime` field on the descriptor — every consumer derives MIME from
    // the validated `remoteName` extension.
    expect(payload).toBeDefined();
    const firstFile = payload?.files[0];
    expect(firstFile).toBeDefined();
    expect(Object.keys(firstFile ?? {})).toEqual(['remoteName', 'originalName', 'size']);
  });

  it('omits in-flight and failed chips from the payload', () => {
    const list = [
      makeAttachment({ id: 'a', remoteFilename: 'org/uuid/a.pdf' }),
      makeAttachment({ id: 'b', status: 'uploading', progress: 0.5 }),
      makeAttachment({ id: 'c', status: 'error', terminal: false }),
    ];
    const payload = buildSubmissionPayload(list, 'path-1', 'uuid-1');
    expect(payload?.files).toHaveLength(1);
    expect(payload?.files[0]?.remoteName).toBe('org/uuid/a.pdf');
  });
});

describe('isAnyAttachmentUploading / hasAnyFailedAttachment (send-admission signals)', () => {
  it('reports uploading=true while a chip is in flight', () => {
    const list = [makeAttachment({ status: 'uploading', progress: 0.5 })];
    expect(isAnyAttachmentUploading(list)).toBe(true);
    expect(hasAnyFailedAttachment(list)).toBe(false);
  });

  it('reports uploading=false for a pending chip (not yet started)', () => {
    const list = [makeAttachment({ status: 'pending', progress: 0 })];
    expect(isAnyAttachmentUploading(list)).toBe(false);
  });

  it('reports hasFailed=true after a chip errors (retryable OR terminal)', () => {
    const retryable = [makeAttachment({ status: 'error', terminal: false, progress: null })];
    const terminal = [makeAttachment({ status: 'error', terminal: true, progress: null })];
    expect(hasAnyFailedAttachment(retryable)).toBe(true);
    expect(hasAnyFailedAttachment(terminal)).toBe(true);
  });

  it('reports both signals false once every chip is uploaded', () => {
    const list = [makeAttachment({ status: 'uploaded', progress: 1 })];
    expect(isAnyAttachmentUploading(list)).toBe(false);
    expect(hasAnyFailedAttachment(list)).toBe(false);
  });

  it('reports both signals false on an empty list (send can proceed)', () => {
    expect(isAnyAttachmentUploading([])).toBe(false);
    expect(hasAnyFailedAttachment([])).toBe(false);
  });
});

describe('feature-state matrix — send-admission behavior', () => {
  it('blocks send while ANY chip is uploading OR failed', () => {
    const cases: { list: AgentAttachment[]; shouldBlock: boolean }[] = [
      { list: [], shouldBlock: false },
      { list: [makeAttachment({ status: 'uploaded', progress: 1 })], shouldBlock: false },
      { list: [makeAttachment({ status: 'uploading', progress: 0.5 })], shouldBlock: true },
      { list: [makeAttachment({ status: 'pending', progress: 0 })], shouldBlock: false },
      {
        list: [makeAttachment({ status: 'error', terminal: false, progress: null })],
        shouldBlock: true,
      },
      {
        list: [makeAttachment({ status: 'error', terminal: true, progress: null })],
        shouldBlock: true,
      },
      // Mixed: one uploaded + one uploading still blocks.
      {
        list: [
          makeAttachment({ id: 'a', status: 'uploaded', progress: 1 }),
          makeAttachment({ id: 'b', status: 'uploading', progress: 0.3 }),
        ],
        shouldBlock: true,
      },
      // Mixed: one uploaded + one terminal still blocks until the terminal chip is removed.
      {
        list: [
          makeAttachment({ id: 'a', status: 'uploaded', progress: 1 }),
          makeAttachment({ id: 'b', status: 'error', terminal: true, progress: null }),
        ],
        shouldBlock: true,
      },
    ];
    for (const { list, shouldBlock } of cases) {
      const blocked = isAnyAttachmentUploading(list) || hasAnyFailedAttachment(list);
      expect(blocked, `unexpected admission for ${JSON.stringify(list.map(a => a.status))}`).toBe(
        shouldBlock
      );
    }
  });
});

describe('size limits (20 MB / 5 files) — decimal cap', () => {
  it('holds the composer to the decimal 20 MB the refusal copy states', () => {
    expect(AGENT_ATTACHMENT_MAX_BYTES).toBe(20_000_000);
  });
});

// ---- Row 3.3: announcement ownership + stale-outcome guard ----
//
// These tests drive the hook FSM through a controlled `uploadOne` promise and
// assert that success/failure announcements belong ONLY to the current
// attachment in the current generation: a removed or reset upload must not
// update state or announce. `measureLocalSize` resolves 1024 so a `doc.pdf`
// candidate always classifies as a valid document chip.

let resolveUpload: ((value: { key: string }) => void) | undefined = undefined;
let rejectUpload: ((reason?: unknown) => void) | undefined = undefined;

type HookApi = ReturnType<typeof useAgentAttachmentUpload>;

const hookRef: { current: HookApi | undefined } = { current: undefined };
let mountedOptions: Parameters<typeof useAgentAttachmentUpload>[0] = undefined;

function Harness() {
  hookRef.current = useAgentAttachmentUpload(mountedOptions);
  return null;
}

function hookApi(): HookApi {
  const current = hookRef.current;
  if (!current) {
    throw new Error('hook was not mounted');
  }
  return current;
}

async function mountHook(
  options?: Parameters<typeof useAgentAttachmentUpload>[0]
): Promise<TestRenderer.ReactTestRenderer> {
  mountedOptions = options;
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    await Promise.resolve();
    ref.current = TestRenderer.create(createElement(Harness));
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

async function addDocument(): Promise<void> {
  await act(async () => {
    await hookApi().addCandidates([{ name: 'doc.pdf', uri: 'file:///cache/doc.pdf' }]);
  });
}

async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

/** Document candidates for a capacity test, named `<prefix><index>.pdf`. */
function documentCandidates(count: number, prefix: string): AgentAttachmentCandidate[] {
  return Array.from({ length: count }, (_, index) => ({
    name: `${prefix}${index}.pdf`,
    uri: `file:///cache/${prefix}${index}.pdf`,
  }));
}

/** Runs `uploadPending` inside `act` and returns the settled, non-undefined result. */
async function uploadPendingResult(): Promise<Awaited<ReturnType<HookApi['uploadPending']>>> {
  let result: Awaited<ReturnType<HookApi['uploadPending']>> | undefined = undefined;
  await act(async () => {
    result = await hookApi().uploadPending();
  });
  return result as unknown as Awaited<ReturnType<HookApi['uploadPending']>>;
}

describe('addCandidates uploads documents at selection (Step 2)', () => {
  beforeEach(() => {
    hoisted.uploadOne.mockReset();
    hoisted.releasePendingUploads.mockClear();
    hoisted.measureLocalSize.mockReset();
    hoisted.measureLocalSize.mockResolvedValue(1024);
    resolveUpload = undefined;
    rejectUpload = undefined;
    const controlled = new Promise<{ key: string }>((resolve, reject) => {
      resolveUpload = resolve;
      rejectUpload = reject;
    });
    hoisted.uploadOne.mockReturnValue(controlled);
  });

  it('starts the upload for a document at selection time and flips the chip to uploading', async () => {
    const renderer = await mountHook();
    await addDocument();
    expect(hoisted.uploadOne).toHaveBeenCalledTimes(1);
    expect(hookApi().attachments[0]?.status).toBe('uploading');
    renderer.unmount();
  });

  it('never uploads a strip-failed image and marks it a terminal chip', async () => {
    armStrip();
    // Every decode fails, so both strip attempts reject, the strip result is
    // not ok, and the hook reads metadataStripFailed.
    hoisted.rendered.mockRejectedValue(new Error('re-encode failed'));
    const renderer = await mountHook();
    await act(async () => {
      await hookApi().addCandidates([
        { name: 'IMG_0001.HEIC', uri: 'file:///cache/IMG_0001.HEIC' },
      ]);
    });
    const chip = hookApi().attachments[0];
    expect(chip?.status).toBe('error');
    expect(chip?.terminal).toBe(true);
    expect(chip?.metadataStripFailed).toBe(true);
    expect(hoisted.uploadOne).not.toHaveBeenCalled();
    renderer.unmount();
  });

  it('renders the limit warning with the plural noun for the total it names', async () => {
    const renderer = await mountHook();
    // Four chips already fill the composer (max 5), so a two-file selection
    // admits one and the warning fires. English carries the plural noun in
    // every category, so the sentence reads "1 of 2 files" — never "1 of 2
    // file".
    await act(async () => {
      hookApi().restoreFileParts(
        Array.from({ length: 4 }, (_, index) => ({
          filename: `existing-${index}.pdf`,
          mime: 'application/pdf',
          url: `https://r2.example.com/attachments/user-1/cloud-agent/msg-uuid-1/existing-${index}.pdf`,
        }))
      );
      await settle();
    });
    hoisted.announcingToastWarning.mockClear();
    const translate = vi.spyOn(i18n, 't');
    await act(async () => {
      await hookApi().addCandidates([
        { name: 'a.pdf', uri: 'file:///cache/a.pdf' },
        { name: 'b.pdf', uri: 'file:///cache/b.pdf' },
      ]);
    });
    // The admitted count selects the plural category: it is the numeral a
    // catalog's own grammar inflects the warning's noun on ("1 fichier"),
    // while the total the user selected only fills the interpolation. Picking
    // the category from the selected total would render a plural noun beside
    // the singular numeral in those catalogs.
    expect(translate).toHaveBeenCalledWith(
      'agentChat.attachmentPicker.onlyAddingFiles',
      expect.objectContaining({ count: 1 })
    );
    expect(hoisted.announcingToastWarning).toHaveBeenCalledWith('Only adding 1 of 2 files (max 5)');
    translate.mockRestore();
    renderer.unmount();
  });
});

describe('addCandidates — capacity and stored names', () => {
  beforeEach(() => {
    hoisted.uploadOne.mockReset();
    hoisted.releasePendingUploads.mockClear();
    hoisted.announceForA11y.mockReset();
    hoisted.announcingToastError.mockReset();
    hoisted.announcingToastWarning.mockReset();
    hoisted.measureLocalSize.mockReset();
    hoisted.measureLocalSize.mockResolvedValue(1024);
    hoisted.cancel.mockReset();
    hoisted.fileDelete.mockReset();
    hoisted.deletedUris.clear();
    resolveUpload = undefined;
    rejectUpload = undefined;
    const controlled = new Promise<{ key: string }>((resolve, reject) => {
      resolveUpload = resolve;
      rejectUpload = reject;
    });
    hoisted.uploadOne.mockReturnValue(controlled);
  });

  it('holds the cap when two selections overlap before either commits', async () => {
    const firstMeasure = Promise.withResolvers<number>();
    hoisted.measureLocalSize.mockReturnValueOnce(firstMeasure.promise);
    const renderer = await mountHook();

    let firstAdd: Promise<void> | undefined = undefined;
    await act(async () => {
      firstAdd = hookApi().addCandidates(documentCandidates(3, 'a'));
      await Promise.resolve();
    });

    // The second selection starts while the first is still measuring, so it
    // can only see the slots the first one claimed — not the chips.
    await act(async () => {
      await hookApi().addCandidates(documentCandidates(3, 'b'));
    });
    expect(hookApi().attachments).toHaveLength(2);
    expect(hoisted.announcingToastWarning).toHaveBeenCalledWith('Only adding 2 of 3 files (max 5)');

    await act(async () => {
      firstMeasure.resolve(1024);
      await firstAdd;
      await settle();
    });

    expect(hookApi().attachments).toHaveLength(5);
    expect(
      hookApi()
        .attachments.map(chip => chip.filename)
        .toSorted()
    ).toEqual(['a0.pdf', 'a1.pdf', 'a2.pdf', 'b0.pdf', 'b1.pdf']);
    expect(hoisted.uploadOne).toHaveBeenCalledTimes(5);

    // A third selection against the settled composer is refused outright.
    await act(async () => {
      await hookApi().addCandidates(documentCandidates(1, 'c'));
    });
    expect(hookApi().attachments).toHaveLength(5);
    expect(hoisted.uploadOne).toHaveBeenCalledTimes(5);
    renderer.unmount();
  });

  it('keeps only the room left and uploads only those chips when another path filled the strip', async () => {
    const measure = Promise.withResolvers<number>();
    hoisted.measureLocalSize.mockReturnValueOnce(measure.promise);
    const renderer = await mountHook();

    let add: Promise<void> | undefined = undefined;
    await act(async () => {
      add = hookApi().addCandidates(documentCandidates(2, 'a'));
      await Promise.resolve();
    });

    // Four restored chips land while the selection is still measuring: only
    // one slot is left when it commits.
    await act(async () => {
      hookApi().restoreChips(
        Array.from({ length: 4 }, (_, index) =>
          makeAttachment({ id: `r${index}`, filename: `r${index}.pdf` })
        )
      );
      await settle();
    });
    expect(hookApi().attachments).toHaveLength(4);

    await act(async () => {
      measure.resolve(1024);
      await add;
      await settle();
    });

    expect(hookApi().attachments.map(chip => chip.filename)).toEqual([
      'r0.pdf',
      'r1.pdf',
      'r2.pdf',
      'r3.pdf',
      'a0.pdf',
    ]);
    expect(hoisted.uploadOne).toHaveBeenCalledTimes(1);
    // The chip that never reached the strip releases its copied file, and the
    // user is told how many of the selection fit.
    expect(hoisted.fileDelete).toHaveBeenCalledWith('file:///cache/a1.pdf');
    expect(hoisted.announcingToastWarning).toHaveBeenCalledWith('Only adding 1 of 2 files (max 5)');
    renderer.unmount();
  });

  it('reports a selection that no longer fits at all instead of dropping it silently', async () => {
    const measure = Promise.withResolvers<number>();
    hoisted.measureLocalSize.mockReturnValueOnce(measure.promise);
    const renderer = await mountHook();

    let add: Promise<void> | undefined = undefined;
    await act(async () => {
      add = hookApi().addCandidates(documentCandidates(2, 'a'));
      await Promise.resolve();
    });

    // The strip reaches its limit while the selection is still measuring.
    await act(async () => {
      hookApi().restoreChips(
        Array.from({ length: 5 }, (_, index) =>
          makeAttachment({ id: `r${index}`, filename: `r${index}.pdf` })
        )
      );
      await settle();
    });

    await act(async () => {
      measure.resolve(1024);
      await add;
      await settle();
    });

    expect(hookApi().attachments.map(chip => chip.filename)).toEqual([
      'r0.pdf',
      'r1.pdf',
      'r2.pdf',
      'r3.pdf',
      'r4.pdf',
    ]);
    expect(hoisted.uploadOne).not.toHaveBeenCalled();
    expect(hoisted.fileDelete).toHaveBeenCalledWith('file:///cache/a0.pdf');
    expect(hoisted.fileDelete).toHaveBeenCalledWith('file:///cache/a1.pdf');
    expect(hoisted.announcingToastError).toHaveBeenCalledWith('Maximum 5 files allowed');
    renderer.unmount();
  });

  it('gives the claimed capacity back when a reset retires the selection', async () => {
    const measure = Promise.withResolvers<number>();
    hoisted.measureLocalSize.mockReturnValueOnce(measure.promise);
    const renderer = await mountHook();

    let add: Promise<void> | undefined = undefined;
    await act(async () => {
      add = hookApi().addCandidates(documentCandidates(5, 'a'));
      await Promise.resolve();
    });
    await act(async () => {
      hookApi().reset();
      await settle();
    });
    await act(async () => {
      measure.resolve(1024);
      await add;
      await settle();
    });
    expect(hookApi().attachments).toHaveLength(0);

    // The retired selection must not keep holding its slots.
    await act(async () => {
      await hookApi().addCandidates(documentCandidates(5, 'b'));
    });
    expect(hookApi().attachments).toHaveLength(5);
    expect(hoisted.announcingToastWarning).not.toHaveBeenCalled();
    renderer.unmount();
  });

  it('stores one safe segment per picker name and sends it as the original name', async () => {
    const renderer = await mountHook();
    await act(async () => {
      await hookApi().addCandidates([
        { name: '../../etc/notes.pdf', uri: 'file:///cache/n1.pdf' },
        { name: String.raw`C:\Users\me\report.pdf`, uri: 'file:///cache/n2.pdf' },
        { name: 'dir/..', uri: 'file:///cache/n3.bin' },
        { name: 'pay\u0000load.pdf', uri: 'file:///cache/n4.pdf' },
      ]);
    });

    expect(hookApi().attachments.map(chip => chip.filename)).toEqual([
      'notes.pdf',
      'report.pdf',
      'file.bin',
      'payload.pdf',
    ]);

    await act(async () => {
      resolveUpload?.({ key: 'org/2026/08/uuid/notes.pdf' });
      await settle();
    });
    const result = await uploadPendingResult();
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.submission?.files.map(file => file.originalName)).toEqual([
        'notes.pdf',
        'report.pdf',
        'file.bin',
        'payload.pdf',
      ]);
    }
    renderer.unmount();
  });

  it.each(['.', '..', 'a/..'])('maps the bare dot name %s to the safe fallback', async name => {
    const renderer = await mountHook();
    await act(async () => {
      await hookApi().addCandidates([{ name, uri: 'file:///cache/dot' }]);
    });
    expect(hookApi().attachments.map(chip => chip.filename)).toEqual(['file.bin']);
    renderer.unmount();
  });

  it('keeps an over-long stored name inside the sanitizer budget', async () => {
    const renderer = await mountHook();
    await act(async () => {
      await hookApi().addCandidates([
        { name: `${'x'.repeat(300)}.pdf`, uri: 'file:///cache/long.pdf' },
      ]);
    });
    const filename = hookApi().attachments[0]?.filename ?? '';
    expect(filename.endsWith('.pdf')).toBe(true);
    expect(new TextEncoder().encode(filename).length).toBeLessThanOrEqual(255);
    renderer.unmount();
  });

  it('sanitizes restored part names and derives one safe segment for the remote name', async () => {
    const renderer = await mountHook();
    await act(async () => {
      hookApi().restoreFileParts([
        {
          filename: '../../etc/notes.md',
          mime: 'text/markdown',
          url: 'https://r2.example.com/bucket/..',
        },
      ]);
      await settle();
    });
    const chip = hookApi().attachments[0];
    expect(chip?.filename).toBe('notes.md');
    expect(chip?.remoteFilename).toBe('file.bin');
    renderer.unmount();
  });

  it('keeps restoreChips within the cap', async () => {
    const renderer = await mountHook();
    await act(async () => {
      hookApi().restoreChips(
        Array.from({ length: 7 }, (_, index) =>
          makeAttachment({ id: `r${index}`, filename: `r${index}.pdf` })
        )
      );
      await settle();
    });
    expect(hookApi().attachments.map(chip => chip.filename)).toEqual([
      'r0.pdf',
      'r1.pdf',
      'r2.pdf',
      'r3.pdf',
      'r4.pdf',
    ]);
    renderer.unmount();
  });
});

describe('uploadPending', () => {
  beforeEach(() => {
    hoisted.uploadOne.mockReset();
    hoisted.releasePendingUploads.mockClear();
    hoisted.announceForA11y.mockReset();
    hoisted.announcingToastError.mockReset();
    hoisted.measureLocalSize.mockReset();
    hoisted.measureLocalSize.mockResolvedValue(1024);
    resolveUpload = undefined;
    rejectUpload = undefined;
    const controlled = new Promise<{ key: string }>((resolve, reject) => {
      resolveUpload = resolve;
      rejectUpload = reject;
    });
    hoisted.uploadOne.mockReturnValue(controlled);
  });

  it('resolves { ok: false } while a selection-time upload is still in flight', async () => {
    const renderer = await mountHook();
    // Starts the upload; the chip is 'uploading'.
    await addDocument();

    let result: Awaited<ReturnType<HookApi['uploadPending']>> | undefined = undefined;
    await act(async () => {
      result = await hookApi().uploadPending();
    });
    expect(result).toEqual({ ok: false });
    // The in-flight upload is not re-triggered by uploadPending.
    expect(hoisted.uploadOne).toHaveBeenCalledTimes(1);
    renderer.unmount();
  });

  it('resolves { ok: false } after a terminal upload failure and short-circuits a later call', async () => {
    const renderer = await mountHook();
    await addDocument();

    await act(async () => {
      rejectUpload?.({ data: { code: 'BAD_REQUEST', message: 'extension not allowed' } });
      await settle();
    });
    expect(hookApi().attachments[0]?.terminal).toBe(true);

    await act(async () => {
      const result = await hookApi().uploadPending();
      expect(result).toEqual({ ok: false });
    });
    expect(hoisted.uploadOne).toHaveBeenCalledTimes(1);
    renderer.unmount();
  });

  it('resolves { ok: true, wire, submission } once the select-time upload settles', async () => {
    const renderer = await mountHook();
    await addDocument();

    await act(async () => {
      resolveUpload?.({ key: 'org/2026/08/uuid/doc.pdf' });
      await settle();
    });

    let result: Awaited<ReturnType<HookApi['uploadPending']>> | undefined = undefined;
    await act(async () => {
      result = await hookApi().uploadPending();
    });

    expect(result).toEqual({
      ok: true,
      wire: { path: expect.any(String), files: ['doc.pdf'] },
      submission: {
        wire: { path: expect.any(String), files: ['doc.pdf'] },
        messageUuid: expect.any(String),
        files: [{ remoteName: 'doc.pdf', originalName: 'doc.pdf', size: 1024 }],
      },
    });
    renderer.unmount();
  });

  it('retries restored chips under the original upload path after a failed optimistic send', async () => {
    const renderer = await mountHook();
    await addDocument();
    await act(async () => {
      resolveUpload?.({ key: 'org/2026/08/uuid/doc.pdf' });
      await settle();
    });
    expect(hookApi().attachments[0]?.status).toBe('uploaded');

    const original = await uploadPendingResult();
    expect(original).toEqual(expect.objectContaining({ ok: true }));
    expect(original.ok).toBe(true);
    if (!original.ok) {
      throw new Error('expected upload to succeed');
    }
    const originalPath = original.wire?.path;
    expect(originalPath).toBeDefined();

    // The optimistic clear must keep the path; a transport failure then
    // restores the same chips so the retry reuses the original upload path.
    const chips = hookApi().attachments;
    await act(async () => {
      hookApi().clearOptimistic();
      await settle();
    });
    expect(hookApi().attachments).toHaveLength(0);
    await act(async () => {
      hookApi().restoreChips(chips);
      await settle();
    });

    const retry = await uploadPendingResult();
    expect(retry).toEqual(expect.objectContaining({ ok: true }));
    expect(retry.ok).toBe(true);
    if (!retry.ok) {
      throw new Error('expected retry upload to succeed');
    }
    expect(retry.wire?.path).toBe(originalPath);
    expect(retry.wire?.files).toEqual(['doc.pdf']);
    renderer.unmount();
  });

  it('retries a restored failed attachment instead of discarding it as stale', async () => {
    const renderer = await mountHook();
    const restored = makeAttachment({
      id: 'restored-failed',
      status: 'error',
      terminal: false,
      progress: null,
    });
    await act(async () => {
      hookApi().restoreChips([restored]);
      await settle();
    });

    await act(async () => {
      hookApi().retryAttachment(restored.id);
      await settle();
    });
    expect(hoisted.uploadOne).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveUpload?.({ key: 'org/2026/08/uuid/doc.pdf' });
      await settle();
    });
    expect(hookApi().attachments[0]?.status).toBe('uploaded');
    expect(hoisted.announceForA11y).toHaveBeenCalledTimes(1);
    renderer.unmount();
  });

  it('rotates the upload path and submission messageUuid after commitSent', async () => {
    const renderer = await mountHook();
    await addDocument();
    await act(async () => {
      resolveUpload?.({ key: 'org/2026/08/uuid/doc.pdf' });
      await settle();
    });
    expect(hookApi().attachments[0]?.status).toBe('uploaded');

    const first = await uploadPendingResult();
    expect(first).toEqual(expect.objectContaining({ ok: true }));
    expect(first.ok).toBe(true);
    if (!first.ok) {
      throw new Error('expected first upload to succeed');
    }
    const firstPath = first.wire?.path;
    const firstUuid = first.submission?.messageUuid;
    expect(firstPath).toBeDefined();
    expect(firstUuid).toBeDefined();

    // A successful send rotates both refs: the next message must presign and
    // submit under fresh UUIDs instead of reusing the previous message's.
    await act(async () => {
      hookApi().commitSent();
      await settle();
    });

    const second = await uploadPendingResult();
    expect(second).toEqual(expect.objectContaining({ ok: true }));
    expect(second.ok).toBe(true);
    if (!second.ok) {
      throw new Error('expected second upload to succeed');
    }
    expect(second.wire?.path).toBeDefined();
    expect(second.wire?.path).not.toBe(firstPath);
    expect(second.submission?.messageUuid).not.toBe(firstUuid);
    renderer.unmount();
  });
});

describe('restoreFileParts — cancel/restore re-send admission', () => {
  beforeEach(() => {
    hoisted.uploadOne.mockReset();
    hoisted.releasePendingUploads.mockClear();
    hoisted.announceForA11y.mockReset();
    hoisted.announcingToastError.mockReset();
    hoisted.measureLocalSize.mockReset();
    hoisted.measureLocalSize.mockResolvedValue(1024);
    resolveUpload = undefined;
    rejectUpload = undefined;
  });

  it('re-admits a restored file chip on the next send with its remote key', async () => {
    const renderer = await mountHook();
    const remoteName = '8f14e45f-ceea-4b2a-8c6d-1a2b3c4d5e6f.pdf';
    await act(async () => {
      hookApi().restoreFileParts([
        {
          filename: remoteName,
          mime: 'application/pdf',
          url: `file:///tmp/attachments/session-1/user-1/msg-uuid-1/${remoteName}`,
        },
      ]);
      await settle();
    });

    const chip = hookApi().attachments[0];
    expect(chip?.status).toBe('uploaded');
    expect(chip?.remoteKey).toBe(`user-1/cloud-agent/msg-uuid-1/${remoteName}`);
    expect(chip?.remoteFilename).toBe(remoteName);

    const result = await uploadPendingResult();

    // The restored chip must appear in the wire and submission, not be
    // silently dropped as a "ready" chip that sends nothing.
    expect(result).toEqual(expect.objectContaining({ ok: true }));
    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error('expected restored-chip upload to succeed');
    }
    expect(result.wire?.files).toEqual([remoteName]);
    // The restored chip's objects live under the canceled message's UUID, so
    // the wire path must be that UUID, not the rotated current path.
    expect(result.wire?.path).toBe('msg-uuid-1');
    expect(result.submission?.files.map(file => file.remoteName)).toEqual([remoteName]);
    renderer.unmount();
  });

  it('re-admits an optimistic cloud-agent file part on the next send', async () => {
    const renderer = await mountHook();
    const remoteName = '87654321-4321-4321-8321-cba987654321.md';
    await act(async () => {
      hookApi().restoreFileParts([
        {
          filename: remoteName,
          mime: '',
          url: `cloud-agent://12345678-1234-4234-9234-123456789abc/${remoteName}`,
        },
      ]);
      await settle();
    });

    const chip = hookApi().attachments[0];
    expect(chip?.status).toBe('uploaded');
    expect(chip?.remoteFilename).toBe(remoteName);

    const result = await uploadPendingResult();
    expect(result).toEqual(expect.objectContaining({ ok: true }));
    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error('expected restored-chip upload to succeed');
    }
    expect(result.wire?.files).toEqual([remoteName]);
    // The wire path is the original upload messageUuid the optimistic part encoded.
    expect(result.wire?.path).toBe('12345678-1234-4234-9234-123456789abc');
    expect(result.submission?.files.map(file => file.remoteName)).toEqual([remoteName]);
    renderer.unmount();
  });

  it('recovers messageUuid and remoteKey from a presigned https URL', async () => {
    const renderer = await mountHook();
    const remoteName = '87654321-4321-4321-8321-cba987654321.md';
    const messageUuid = '12345678-1234-4234-9234-123456789abc';
    await act(async () => {
      hookApi().restoreFileParts([
        {
          filename: 'notes.md',
          mime: 'text/markdown',
          url: `https://r2.example.com/attachments/user-1/cloud-agent/${messageUuid}/${remoteName}?X-Amz-Expires=3600&X-Amz-Signature=deadbeef`,
        },
      ]);
      await settle();
    });

    const chip = hookApi().attachments[0];
    expect(chip?.status).toBe('uploaded');
    // The remote filename comes from the key path, not the picker filename.
    expect(chip?.remoteFilename).toBe(remoteName);
    // The admission marker is the credential-free key, not the signed URL.
    expect(chip?.remoteKey).toBe(`cloud-agent/${messageUuid}/${remoteName}`);

    const result = await uploadPendingResult();
    expect(result).toEqual(expect.objectContaining({ ok: true }));
    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error('expected restored-chip upload to succeed');
    }
    expect(result.wire?.files).toEqual([remoteName]);
    // The re-send must reuse the canceled message's path, not the rotated one.
    expect(result.wire?.path).toBe(messageUuid);
    expect(result.submission?.files.map(file => file.remoteName)).toEqual([remoteName]);
    renderer.unmount();
  });

  it('derives restored chip kinds from the filename extension instead of the part MIME', async () => {
    const renderer = await mountHook();
    await act(async () => {
      hookApi().restoreFileParts([
        {
          filename: 'photo.png',
          mime: '',
          url: 'cloud-agent://00000000-0000-4000-8000-000000000001/photo.png',
        },
        {
          filename: 'doc.pdf',
          mime: 'image/png',
          url: 'cloud-agent://00000000-0000-4000-8000-000000000001/doc.pdf',
        },
      ]);
      await settle();
    });

    expect(hookApi().attachments.map(chip => chip.kind)).toEqual(['image', 'document']);
    renderer.unmount();
  });

  it('skips a part with no URL (not recoverable)', async () => {
    const renderer = await mountHook();
    await act(async () => {
      hookApi().restoreFileParts([{ filename: 'ghost.pdf', mime: 'application/pdf', url: '' }]);
      await settle();
    });
    expect(hookApi().attachments).toHaveLength(0);
    renderer.unmount();
  });

  it('replaces occupied-composer chips with the restored set instead of merging', async () => {
    const renderer = await mountHook();
    // Seed an occupied composer with an existing chip.
    await act(async () => {
      hookApi().restoreChips([makeAttachment({ id: 'existing', filename: 'existing.pdf' })]);
      await settle();
    });
    expect(hookApi().attachments.map(item => item.filename)).toEqual(['existing.pdf']);

    const restoredName = '8f14e45f-ceea-4b2a-8c6d-1a2b3c4d5e6f.pdf';
    await act(async () => {
      hookApi().restoreFileParts([
        {
          filename: restoredName,
          mime: 'application/pdf',
          url: `file:///tmp/attachments/session-1/user-1/msg-uuid-1/${restoredName}`,
        },
      ]);
      await settle();
    });

    // The restored set replaces the seeded chip: no merge, no cap overrun.
    expect(hookApi().attachments.map(item => item.filename)).toEqual([restoredName]);
    expect(hookApi().attachments[0]?.id).not.toBe('existing');
    renderer.unmount();
  });
});

describe('restoreFileParts — releasing displaced admitted uploads', () => {
  type UploadCall = {
    resolve: (value: { key: string }) => void;
    reject: (reason?: unknown) => void;
  };

  function armAdmittedUploads(keys: readonly string[]): UploadCall[] {
    const calls: UploadCall[] = [];
    hoisted.uploadOne.mockImplementation(
      (args: {
        onAdmitted?: (key: string) => void;
        onTask?: (task: { cancel: () => void }) => void;
      }) => {
        const key = keys[calls.length];
        if (key !== undefined) {
          args.onAdmitted?.(key);
        }
        args.onTask?.({ cancel: hoisted.cancel });
        const { promise, resolve, reject } = Promise.withResolvers<{ key: string }>();
        calls.push({ resolve, reject });
        return promise;
      }
    );
    return calls;
  }

  beforeEach(() => {
    hoisted.uploadOne.mockReset();
    hoisted.releasePendingUploads.mockReset();
    hoisted.releasePendingUploads.mockReturnValue(undefined);
    hoisted.announceForA11y.mockReset();
    hoisted.announcingToastError.mockReset();
    hoisted.announcingToastWarning.mockReset();
    hoisted.measureLocalSize.mockReset();
    hoisted.measureLocalSize.mockResolvedValue(1024);
    hoisted.cancel.mockReset();
    hoisted.fileDelete.mockReset();
    hoisted.deletedUris.clear();
    resolveUpload = undefined;
    rejectUpload = undefined;
  });

  it('releases displaced uploaded, failed, and in-flight admitted keys in one batch', async () => {
    const keys = [
      'user-1/cloud-agent/msg-up/up.pdf',
      'user-1/cloud-agent/msg-fail/fail.pdf',
      'user-1/cloud-agent/msg-wait/wait.pdf',
    ];
    const [upKey, failKey, waitKey] = keys;
    if (upKey === undefined || failKey === undefined || waitKey === undefined) {
      throw new Error('expected admitted keys missing');
    }
    const calls = armAdmittedUploads(keys);
    const renderer = await mountHook();
    await act(async () => {
      await hookApi().addCandidates([
        { name: 'up.pdf', uri: 'file:///cache/up.pdf' },
        { name: 'fail.pdf', uri: 'file:///cache/fail.pdf' },
        { name: 'wait.pdf', uri: 'file:///cache/wait.pdf' },
      ]);
    });
    expect(hookApi().attachments.map(chip => chip.status)).toEqual([
      'uploading',
      'uploading',
      'uploading',
    ]);

    await act(async () => {
      calls[0]?.resolve({ key: upKey });
      calls[1]?.reject(new TypeError('Network request failed'));
      await settle();
    });
    expect(hookApi().attachments.map(chip => chip.status)).toEqual([
      'uploaded',
      'error',
      'uploading',
    ]);
    expect(hookApi().attachments.map(chip => chip.remoteKey)).toEqual(keys);

    hoisted.announceForA11y.mockClear();
    hoisted.announcingToastError.mockClear();
    await act(async () => {
      hookApi().restoreFileParts([
        {
          filename: 'restored.pdf',
          mime: 'application/pdf',
          url: 'cloud-agent://msg-restored/restored.pdf',
        },
      ]);
      await settle();
    });

    expect(hookApi().attachments.map(chip => chip.filename)).toEqual(['restored.pdf']);
    expect(hoisted.releasePendingUploads).toHaveBeenCalledTimes(1);
    expect(hoisted.releasePendingUploads).toHaveBeenCalledWith({
      organizationId: undefined,
      objectKeys: keys,
    });

    // A stale completion of the cancelled in-flight upload must not announce
    // or write its chip back into the restored composer.
    await act(async () => {
      calls[2]?.resolve({ key: waitKey });
      await settle();
    });
    expect(hoisted.announceForA11y).not.toHaveBeenCalled();
    expect(hoisted.announcingToastError).not.toHaveBeenCalled();
    expect(hookApi().attachments.map(chip => chip.filename)).toEqual(['restored.pdf']);
    renderer.unmount();
  });

  it('uses the current organizationId for the release batch', async () => {
    const key = 'user-1/cloud-agent/msg-org/org.pdf';
    armAdmittedUploads([key]);
    const renderer = await mountHook({ organizationId: 'org-123' });
    await act(async () => {
      await hookApi().addCandidates([{ name: 'org.pdf', uri: 'file:///cache/org.pdf' }]);
    });

    await act(async () => {
      hookApi().restoreFileParts([
        {
          filename: 'restored.pdf',
          mime: 'application/pdf',
          url: 'cloud-agent://msg-restored/restored.pdf',
        },
      ]);
      await settle();
    });

    expect(hoisted.releasePendingUploads).toHaveBeenCalledTimes(1);
    expect(hoisted.releasePendingUploads).toHaveBeenCalledWith({
      organizationId: 'org-123',
      objectKeys: [key],
    });
    renderer.unmount();
  });

  it('does not issue an empty release for in-flight chips without an admitted key', async () => {
    armAdmittedUploads([]);
    const renderer = await mountHook();
    await act(async () => {
      await hookApi().addCandidates([{ name: 'early.pdf', uri: 'file:///cache/early.pdf' }]);
    });
    expect(hookApi().attachments[0]?.remoteKey).toBeUndefined();

    await act(async () => {
      hookApi().restoreFileParts([
        {
          filename: 'restored.pdf',
          mime: 'application/pdf',
          url: 'cloud-agent://msg-restored/restored.pdf',
        },
      ]);
      await settle();
    });

    expect(hookApi().attachments.map(chip => chip.filename)).toEqual(['restored.pdf']);
    expect(hoisted.releasePendingUploads).not.toHaveBeenCalled();
    renderer.unmount();
  });

  it('leaves the composer and admitted keys untouched when every part is unrecoverable', async () => {
    const key = 'user-1/cloud-agent/msg-existing/existing.pdf';
    armAdmittedUploads([key]);
    const renderer = await mountHook();
    await act(async () => {
      await hookApi().addCandidates([{ name: 'existing.pdf', uri: 'file:///cache/existing.pdf' }]);
    });
    const existingId = hookApi().attachments[0]?.id;

    await act(async () => {
      hookApi().restoreFileParts([{ filename: 'ghost.pdf', mime: 'application/pdf', url: '' }]);
      await settle();
    });

    expect(hookApi().attachments.map(chip => chip.id)).toEqual([existingId]);
    expect(hookApi().attachments[0]?.remoteKey).toBe(key);
    expect(hoisted.releasePendingUploads).not.toHaveBeenCalled();
    renderer.unmount();
  });

  it('does not release objects still referenced by restored parts in any URL form', async () => {
    const sandboxKey = 'user-1/cloud-agent/msg-sandbox/shared.pdf';
    const signedKey = 'user-2/cloud-agent/msg-signed/shared.md';
    const optimisticKey = 'user-3/cloud-agent/msg-optimistic/shared2.md';
    const discardedKey = 'user-4/cloud-agent/msg-keep/keep.pdf';
    armAdmittedUploads([sandboxKey, signedKey, optimisticKey, discardedKey]);
    const renderer = await mountHook();
    await act(async () => {
      await hookApi().addCandidates([
        { name: 'shared.pdf', uri: 'file:///cache/shared.pdf' },
        { name: 'shared.md', uri: 'file:///cache/shared.md' },
        { name: 'shared2.md', uri: 'file:///cache/shared2.md' },
        { name: 'keep.pdf', uri: 'file:///cache/keep.pdf' },
      ]);
    });

    await act(async () => {
      hookApi().restoreFileParts([
        {
          filename: 'shared.pdf',
          mime: 'application/pdf',
          url: 'file:///tmp/attachments/session-1/user-1/msg-sandbox/shared.pdf',
        },
        {
          filename: 'shared.md',
          mime: 'text/markdown',
          url: 'https://r2.example.com/attachments/user-2/cloud-agent/msg-signed/shared.md?expires=3600&opaque=fixture',
        },
        {
          filename: 'shared2.md',
          mime: 'text/markdown',
          url: 'cloud-agent://msg-optimistic/shared2.md',
        },
      ]);
      await settle();
    });

    expect(hookApi().attachments.map(chip => chip.filename)).toEqual([
      'shared.pdf',
      'shared.md',
      'shared2.md',
    ]);
    expect(hoisted.releasePendingUploads).toHaveBeenCalledTimes(1);
    expect(hoisted.releasePendingUploads).toHaveBeenCalledWith({
      organizationId: undefined,
      objectKeys: [discardedKey],
    });
    renderer.unmount();
  });

  it('does not release displaced non-key references in any URL form', async () => {
    armAdmittedUploads([
      'https://r2.example.com/bucket/signed.pdf?expires=3600&opaque=fixture',
      'cloud-agent://msg-optimistic/optimistic.pdf',
      'file:///tmp/attachments/session-1/user-1/msg-sandbox/sandbox.pdf',
    ]);
    const renderer = await mountHook();
    await act(async () => {
      await hookApi().addCandidates([
        { name: 'signed.pdf', uri: 'file:///cache/signed.pdf' },
        { name: 'optimistic.pdf', uri: 'file:///cache/optimistic.pdf' },
        { name: 'sandbox.pdf', uri: 'file:///cache/sandbox.pdf' },
      ]);
    });

    await act(async () => {
      hookApi().restoreFileParts([
        {
          filename: 'restored.pdf',
          mime: 'application/pdf',
          url: 'cloud-agent://msg-restored/restored.pdf',
        },
      ]);
      await settle();
    });

    expect(hoisted.releasePendingUploads).not.toHaveBeenCalled();
    renderer.unmount();
  });

  it('does not release restored markers, data URIs, or relative paths', async () => {
    armAdmittedUploads([
      'cloud-agent/msg-marker/marker.pdf',
      `data:text/plain;base64,${'A'.repeat(1100)}`,
      'relative/dir/relative.pdf',
    ]);
    const renderer = await mountHook();
    await act(async () => {
      await hookApi().addCandidates([
        { name: 'marker.pdf', uri: 'file:///cache/marker.pdf' },
        { name: 'data.pdf', uri: 'file:///cache/data.pdf' },
        { name: 'relative.pdf', uri: 'file:///cache/relative.pdf' },
      ]);
    });

    await act(async () => {
      hookApi().restoreFileParts([
        {
          filename: 'restored.pdf',
          mime: 'application/pdf',
          url: 'cloud-agent://msg-restored/restored.pdf',
        },
      ]);
      await settle();
    });

    expect(hoisted.releasePendingUploads).not.toHaveBeenCalled();
    renderer.unmount();
  });

  it('releases only the credential-free key from a canonical signed URL', async () => {
    armAdmittedUploads([
      'https://r2.example.com/bucket/user-2/cloud-agent/msg-signed/signed.pdf?expires=3600&opaque=fixture',
    ]);
    const renderer = await mountHook();
    await act(async () => {
      await hookApi().addCandidates([{ name: 'signed.pdf', uri: 'file:///cache/signed.pdf' }]);
    });

    await act(async () => {
      hookApi().restoreFileParts([
        {
          filename: 'restored.pdf',
          mime: 'application/pdf',
          url: 'cloud-agent://msg-restored/restored.pdf',
        },
      ]);
      await settle();
    });

    expect(hoisted.releasePendingUploads).toHaveBeenCalledTimes(1);
    expect(hoisted.releasePendingUploads).toHaveBeenCalledWith({
      organizationId: undefined,
      objectKeys: ['user-2/cloud-agent/msg-signed/signed.pdf'],
    });
    renderer.unmount();
  });

  it('keeps the restore usable when the release rejects', async () => {
    const key = 'user-1/cloud-agent/msg-reject/reject.pdf';
    armAdmittedUploads([key]);
    hoisted.releasePendingUploads.mockImplementationOnce(() =>
      Promise.reject(new Error('relay down'))
    );
    const renderer = await mountHook();
    await act(async () => {
      await hookApi().addCandidates([{ name: 'reject.pdf', uri: 'file:///cache/reject.pdf' }]);
    });

    await act(async () => {
      hookApi().restoreFileParts([
        {
          filename: 'restored.pdf',
          mime: 'application/pdf',
          url: 'cloud-agent://msg-restored/restored.pdf',
        },
      ]);
      await settle();
    });

    expect(hookApi().attachments.map(chip => chip.filename)).toEqual(['restored.pdf']);
    const result = await uploadPendingResult();
    expect(result).toEqual(expect.objectContaining({ ok: true }));
    if (!result.ok) {
      throw new Error('expected restored upload to succeed');
    }
    expect(result.wire?.path).toBe('msg-restored');
    expect(result.wire?.files).toEqual(['restored.pdf']);
    renderer.unmount();
  });
});

describe('useAgentAttachmentUpload — attachment reorder (attachment reorder)', () => {
  beforeEach(() => {
    hoisted.uploadOne.mockReset();
    hoisted.releasePendingUploads.mockClear();
    hoisted.announceForA11y.mockReset();
    hoisted.announcingToastError.mockReset();
    hoisted.measureLocalSize.mockReset();
    hoisted.measureLocalSize.mockResolvedValue(1024);
    resolveUpload = undefined;
    rejectUpload = undefined;
    const controlled = new Promise<{ key: string }>((resolve, reject) => {
      resolveUpload = resolve;
      rejectUpload = reject;
    });
    hoisted.uploadOne.mockReturnValue(controlled);
  });

  async function addThreeDocuments(): Promise<void> {
    await act(async () => {
      await hookApi().addCandidates([
        { name: 'a.pdf', uri: 'file:///cache/a.pdf' },
        { name: 'b.pdf', uri: 'file:///cache/b.pdf' },
        { name: 'c.pdf', uri: 'file:///cache/c.pdf' },
      ]);
    });
    await act(async () => {
      resolveUpload?.({ key: 'org/2026/08/uuid/doc.pdf' });
      await settle();
    });
  }

  async function pendingResult(): Promise<Awaited<ReturnType<HookApi['uploadPending']>>> {
    const resultRef: { current: Awaited<ReturnType<HookApi['uploadPending']>> | undefined } = {
      current: undefined,
    };
    await act(async () => {
      resultRef.current = await hookApi().uploadPending();
    });
    const result = resultRef.current;
    if (result === undefined) {
      throw new Error('uploadPending did not resolve');
    }
    return result;
  }

  it('moves a chip one slot and keeps submission order in sync', async () => {
    const renderer = await mountHook();
    await addThreeDocuments();

    const b = hookApi().attachments[1];
    if (!b) {
      throw new Error('attachment missing');
    }
    // Move b left: [a, b, c] -> [b, a, c].
    await act(async () => {
      hookApi().moveAttachment(b.id, 'left');
      await settle();
    });
    expect(hookApi().attachments.map(item => item.filename)).toEqual(['b.pdf', 'a.pdf', 'c.pdf']);

    const result = await pendingResult();
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.submission?.files.map(file => file.originalName)).toEqual([
        'b.pdf',
        'a.pdf',
        'c.pdf',
      ]);
    }
    renderer.unmount();
  });

  it('clamps moveAttachment at both strip edges', async () => {
    const renderer = await mountHook();
    await addThreeDocuments();

    const a = hookApi().attachments[0];
    const c = hookApi().attachments[2];
    if (!a || !c) {
      throw new Error('attachment missing');
    }
    await act(async () => {
      hookApi().moveAttachment(a.id, 'left');
      hookApi().moveAttachment(c.id, 'right');
      await settle();
    });
    expect(hookApi().attachments.map(item => item.filename)).toEqual(['a.pdf', 'b.pdf', 'c.pdf']);
    renderer.unmount();
  });

  it('reorders by index and keeps wire/submission order in sync', async () => {
    const renderer = await mountHook();
    await addThreeDocuments();

    // Move the last chip to the front: [a, b, c] -> [c, a, b].
    await act(async () => {
      hookApi().reorderAttachments(2, 0);
      await settle();
    });
    expect(hookApi().attachments.map(item => item.filename)).toEqual(['c.pdf', 'a.pdf', 'b.pdf']);

    const result = await pendingResult();
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.submission?.files.map(file => file.originalName)).toEqual([
        'c.pdf',
        'a.pdf',
        'b.pdf',
      ]);
      // The wire path carries the same slot order as the submission files.
      expect(result.wire?.files).toHaveLength(3);
    }
    renderer.unmount();
  });

  it('no-ops an out-of-range reorder', async () => {
    const renderer = await mountHook();
    await addThreeDocuments();

    await act(async () => {
      hookApi().reorderAttachments(0, 3);
      hookApi().reorderAttachments(-1, 0);
      hookApi().reorderAttachments(1, 1);
      await settle();
    });
    expect(hookApi().attachments.map(item => item.filename)).toEqual(['a.pdf', 'b.pdf', 'c.pdf']);
    renderer.unmount();
  });
});

describe('selection-time image upload (Step 2)', () => {
  beforeEach(() => {
    hoisted.uploadOne.mockReset();
    hoisted.announceForA11y.mockReset();
    hoisted.announcingToastError.mockReset();
    hoisted.measureLocalSize.mockReset();
    hoisted.measureLocalSize.mockResolvedValue(1024);
    armStrip();
    resolveUpload = undefined;
    rejectUpload = undefined;
    const controlled = new Promise<{ key: string }>((resolve, reject) => {
      resolveUpload = resolve;
      rejectUpload = reject;
    });
    hoisted.uploadOne.mockReturnValue(controlled);
  });

  it('starts the upload for an image at selection time and flips the chip to uploaded', async () => {
    const renderer = await mountHook();
    await act(async () => {
      await hookApi().addCandidates([
        { name: 'IMG_0001.HEIC', uri: 'file:///cache/IMG_0001.HEIC' },
      ]);
    });

    expect(hoisted.uploadOne).toHaveBeenCalledTimes(1);
    const chip = hookApi().attachments[0];
    expect(chip?.status).toBe('uploading');
    // The strip mock re-encodes HEIC to JPEG, proving the Step 1 pipeline.
    expect(chip?.extension).toBe('jpg');
    expect(chip?.mimeType).toBe('image/jpeg');

    await act(async () => {
      resolveUpload?.({ key: 'org/2026/08/uuid/img.jpg' });
      await settle();
    });

    const uploaded = hookApi().attachments[0];
    expect(uploaded?.status).toBe('uploaded');
    expect(uploaded?.progress).toBe(1);
    expect(uploaded?.remoteFilename).toBe('img.jpg');
    renderer.unmount();
  });

  it('marks a selection-time upload rejection as a retryable error', async () => {
    const renderer = await mountHook();
    await act(async () => {
      await hookApi().addCandidates([
        { name: 'IMG_0001.HEIC', uri: 'file:///cache/IMG_0001.HEIC' },
      ]);
    });

    await act(async () => {
      rejectUpload?.(new TypeError('Network request failed'));
      await settle();
    });

    const chip = hookApi().attachments[0];
    expect(chip?.status).toBe('error');
    expect(chip?.terminal).toBe(false);
    renderer.unmount();
  });

  it('returns ok from uploadPending after the image pre-uploaded without a second uploadOne call', async () => {
    const renderer = await mountHook();
    await act(async () => {
      await hookApi().addCandidates([
        { name: 'IMG_0001.HEIC', uri: 'file:///cache/IMG_0001.HEIC' },
      ]);
    });
    await act(async () => {
      resolveUpload?.({ key: 'org/2026/08/uuid/img.jpg' });
      await settle();
    });
    expect(hoisted.uploadOne).toHaveBeenCalledTimes(1);

    let result: Awaited<ReturnType<HookApi['uploadPending']>> | undefined = undefined;
    await act(async () => {
      result = await hookApi().uploadPending();
    });

    expect(result).toEqual(expect.objectContaining({ ok: true }));
    expect(hoisted.uploadOne).toHaveBeenCalledTimes(1);
    renderer.unmount();
  });
});

describe('useAgentAttachmentUpload — announcement ownership (Row 3.3)', () => {
  beforeEach(() => {
    hoisted.uploadOne.mockReset();
    hoisted.releasePendingUploads.mockClear();
    hoisted.announceForA11y.mockReset();
    hoisted.announcingToastError.mockReset();
    hoisted.measureLocalSize.mockReset();
    hoisted.cancel.mockReset();
    hoisted.fileDelete.mockReset();
    hoisted.captureException.mockReset();
    hoisted.deletedUris.clear();
    hoisted.measureLocalSize.mockResolvedValue(1024);
    resolveUpload = undefined;
    rejectUpload = undefined;
    // Every test controls a fresh pending `uploadOne` promise and settles it
    // explicitly, so remove/reset can run while the upload is still in flight.
    const controlled = new Promise<{ key: string }>((resolve, reject) => {
      resolveUpload = resolve;
      rejectUpload = reject;
    });
    // The mock mirrors `uploadOne`'s real contract: it admits the key through
    // `onAdmitted` and hands the created task's `cancel` back through
    // `onTask` before the upload settles.
    hoisted.uploadOne.mockImplementation(
      async (args: {
        onTask?: (task: { cancel: () => void }) => void;
        onAdmitted?: (key: string) => void;
      }) => {
        args.onAdmitted?.('org/2026/08/uuid/doc.pdf');
        args.onTask?.({ cancel: hoisted.cancel });
        const result = await controlled;
        return result;
      }
    );
  });

  it('announces success exactly once when the upload resolves', async () => {
    const renderer = await mountHook();
    await addDocument();
    expect(hookApi().attachments[0]?.status).toBe('uploading');

    await act(async () => {
      resolveUpload?.({ key: 'org/2026/08/uuid/doc.pdf' });
      await settle();
    });

    expect(hoisted.announceForA11y).toHaveBeenCalledTimes(1);
    const attachment = hookApi().attachments[0];
    expect(attachment?.status).toBe('uploaded');
    expect(attachment?.remoteFilename).toBe('doc.pdf');
    renderer.unmount();
  });

  it('owns retryable failure announcements: one announcingToast.error, no success announce', async () => {
    const renderer = await mountHook();
    await addDocument();

    await act(async () => {
      rejectUpload?.(new TypeError('Network request failed'));
      await settle();
    });

    expect(hoisted.announcingToastError).toHaveBeenCalledTimes(1);
    expect(hoisted.announceForA11y).not.toHaveBeenCalled();
    const attachment = hookApi().attachments[0];
    expect(attachment?.status).toBe('error');
    expect(attachment?.terminal).toBe(false);
    renderer.unmount();
  });

  it('owns terminal failure announcements without a success announcement', async () => {
    const renderer = await mountHook();
    await addDocument();

    await act(async () => {
      rejectUpload?.({ data: { code: 'BAD_REQUEST', message: 'extension not allowed' } });
      await settle();
    });

    expect(hoisted.announcingToastError).toHaveBeenCalledTimes(1);
    expect(hoisted.announceForA11y).not.toHaveBeenCalled();
    const attachment = hookApi().attachments[0];
    expect(attachment?.status).toBe('error');
    expect(attachment?.terminal).toBe(true);
    renderer.unmount();
  });

  it('restarts the upload when retry is pressed after a retryable failure', async () => {
    const renderer = await mountHook();
    await addDocument();
    await act(async () => {
      rejectUpload?.(new TypeError('Network request failed'));
      await settle();
    });
    expect(hoisted.uploadOne).toHaveBeenCalledTimes(1);
    const id = hookApi().attachments[0]?.id;
    if (!id) {
      throw new Error('attachment id missing');
    }

    // The retried attempt gets a fresh pending promise to resolve.
    const retried = new Promise<{ key: string }>((resolve, reject) => {
      resolveUpload = resolve;
      rejectUpload = reject;
    });
    hoisted.uploadOne.mockReturnValueOnce(retried);
    await act(async () => {
      hookApi().retryAttachment(id);
      await settle();
    });
    expect(hoisted.uploadOne).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveUpload?.({ key: 'org/2026/08/uuid/doc.pdf' });
      await settle();
    });
    expect(hookApi().attachments[0]?.status).toBe('uploaded');
    expect(hoisted.announcingToastError).toHaveBeenCalledTimes(1);
    renderer.unmount();
  });

  it('never announces or updates state when the chip is removed before success', async () => {
    const renderer = await mountHook();
    await addDocument();
    const id = hookApi().attachments[0]?.id;
    if (!id) {
      throw new Error('attachment id missing');
    }

    // The upload is already in flight; remove the chip before it settles.
    await act(async () => {
      hookApi().removeAttachment(id);
      await settle();
    });
    expect(hookApi().attachments).toHaveLength(0);

    await act(async () => {
      resolveUpload?.({ key: 'org/2026/08/uuid/doc.pdf' });
      await settle();
    });

    expect(hoisted.announceForA11y).not.toHaveBeenCalled();
    expect(hookApi().attachments).toHaveLength(0);
    renderer.unmount();
  });

  it('reports a cache file delete failure with safe context', async () => {
    const renderer = await mountHook();
    await addDocument();
    const id = hookApi().attachments[0]?.id;
    if (!id) {
      throw new Error('attachment id missing');
    }
    hoisted.fileDelete.mockImplementationOnce(() => {
      throw new Error('delete failed');
    });

    await act(async () => {
      hookApi().removeAttachment(id);
      await settle();
    });

    expect(hoisted.captureException).toHaveBeenCalledWith(expect.any(Error), {
      tags: {
        'error.subsystem': 'agent-attachments',
        'error.operation': 'delete-cache-file',
      },
      extra: { cacheOwned: true },
      fingerprint: ['agent-attachments-delete-cache-file'],
    });
    renderer.unmount();
  });

  it('never announces or updates state when the composer is reset before the outcome', async () => {
    const renderer = await mountHook();
    await addDocument();

    await act(async () => {
      hookApi().reset();
      await settle();
    });
    expect(hookApi().attachments).toHaveLength(0);

    await act(async () => {
      resolveUpload?.({ key: 'org/2026/08/uuid/doc.pdf' });
      await settle();
    });

    expect(hoisted.announceForA11y).not.toHaveBeenCalled();
    expect(hoisted.announcingToastError).not.toHaveBeenCalled();
    expect(hookApi().attachments).toHaveLength(0);
    renderer.unmount();
  });

  it('never announces or writes back a chip discarded by restoreFileParts', async () => {
    const renderer = await mountHook();
    await addDocument();
    const discardedId = hookApi().attachments[0]?.id;
    if (!discardedId) {
      throw new Error('attachment id missing');
    }
    expect(hookApi().attachments[0]?.status).toBe('uploading');

    const restoredName = '8f14e45f-ceea-4b2a-8c6d-1a2b3c4d5e6f.pdf';
    await act(async () => {
      hookApi().restoreFileParts([
        {
          filename: restoredName,
          mime: 'application/pdf',
          url: `file:///tmp/attachments/session-1/user-1/msg-uuid-1/${restoredName}`,
        },
      ]);
      await settle();
    });

    // Restore replaces the occupied chip and cancels its in-flight upload.
    expect(hookApi().attachments.map(item => item.filename)).toEqual([restoredName]);
    expect(hookApi().attachments[0]?.id).not.toBe(discardedId);
    expect(hoisted.cancel).toHaveBeenCalledTimes(1);

    // The stale upload later resolves: it must not announce, toast, or write
    // the discarded chip back into the attachments list.
    await act(async () => {
      resolveUpload?.({ key: 'org/2026/08/uuid/doc.pdf' });
      await settle();
    });

    expect(hoisted.announceForA11y).not.toHaveBeenCalled();
    expect(hoisted.announcingToastError).not.toHaveBeenCalled();
    expect(hookApi().attachments.map(item => item.filename)).toEqual([restoredName]);
    expect(hookApi().attachments.map(item => item.id)).not.toContain(discardedId);
    renderer.unmount();
  });

  it('adds no stale candidates or uploads when reset runs during measurement', async () => {
    let resolveMeasure: ((size: number) => void) | undefined = undefined;
    hoisted.measureLocalSize.mockReturnValueOnce(
      new Promise<number>(resolve => {
        resolveMeasure = resolve;
      })
    );
    const renderer = await mountHook();

    let addPromise: Promise<void> | undefined = undefined;
    await act(async () => {
      // The continuation suspends on the pending measurement below.
      addPromise = hookApi().addCandidates([{ name: 'doc.pdf', uri: 'file:///cache/doc.pdf' }]);
      await Promise.resolve();
    });

    await act(async () => {
      hookApi().reset();
      await settle();
    });
    expect(hookApi().attachments).toHaveLength(0);

    await act(async () => {
      resolveMeasure?.(1024);
      await addPromise;
      await settle();
    });

    // The post-reset generation guard drops the measured candidates: no
    // chips, no uploads, no announcements, and no failure toasts.
    expect(hookApi().attachments).toHaveLength(0);
    expect(hoisted.uploadOne).not.toHaveBeenCalled();
    expect(hoisted.announceForA11y).not.toHaveBeenCalled();
    expect(hoisted.announcingToastError).not.toHaveBeenCalled();
    renderer.unmount();
  });

  it('deletes the stripped copy when reset runs during the strip window', async () => {
    // The strip runs while measurement resolves: hold the save promise so the
    // continuation suspends inside the strip/measure loop with an app-owned
    // stripped copy pending.
    const saved = Promise.withResolvers<{ uri: string; width: number; height: number }>();
    armStrip();
    hoisted.saveAsync.mockReturnValueOnce(saved.promise);
    const renderer = await mountHook();

    let addPromise: Promise<void> | undefined = undefined;
    await act(async () => {
      addPromise = hookApi().addCandidates([
        { name: 'IMG_0001.HEIC', uri: 'file:///cache/IMG_0001.HEIC' },
      ]);
      await Promise.resolve();
    });

    await act(async () => {
      hookApi().reset();
      await settle();
    });

    // The reset must not delete the picker-owned original; only the stripped
    // app-owned copy is deletable.
    await act(async () => {
      saved.resolve({ uri: 'file:///cache/stripped.jpg', width: 100, height: 100 });
      await addPromise;
      await settle();
    });

    // The stale-generation discard deletes the app-owned stripped copy the
    // loop created: no orphaned cache file, no chip, no upload.
    expect(hoisted.fileDelete).toHaveBeenCalledWith('file:///cache/stripped.jpg');
    expect(hoisted.fileDelete).not.toHaveBeenCalledWith('file:///cache/IMG_0001.HEIC');
    expect(hookApi().attachments).toHaveLength(0);
    expect(hoisted.uploadOne).not.toHaveBeenCalled();
    renderer.unmount();
  });

  it('deletes the stripped copy when the composer unmounts during the strip window', async () => {
    const saved = Promise.withResolvers<{ uri: string; width: number; height: number }>();
    armStrip();
    hoisted.saveAsync.mockReturnValueOnce(saved.promise);
    const renderer = await mountHook();

    let addPromise: Promise<void> | undefined = undefined;
    await act(async () => {
      addPromise = hookApi().addCandidates([
        { name: 'IMG_0001.HEIC', uri: 'file:///cache/IMG_0001.HEIC' },
      ]);
      await Promise.resolve();
    });

    await act(async () => {
      renderer.unmount();
      await settle();
    });

    await act(async () => {
      saved.resolve({ uri: 'file:///cache/stripped.jpg', width: 100, height: 100 });
      await addPromise;
      await settle();
    });

    expect(hoisted.fileDelete).toHaveBeenCalledWith('file:///cache/stripped.jpg');
    expect(hoisted.fileDelete).not.toHaveBeenCalledWith('file:///cache/IMG_0001.HEIC');
    renderer.unmount();
  });

  it('cancels the in-flight upload and deletes a cache-owned file on remove', async () => {
    const renderer = await mountHook();
    await addDocument();
    const id = hookApi().attachments[0]?.id;
    if (!id) {
      throw new Error('attachment id missing');
    }

    await act(async () => {
      hookApi().removeAttachment(id);
      await settle();
    });

    expect(hoisted.cancel).toHaveBeenCalledTimes(1);
    expect(hoisted.fileDelete).toHaveBeenCalledTimes(1);
    expect(hoisted.fileDelete).toHaveBeenCalledWith('file:///cache/doc.pdf');
    renderer.unmount();
  });

  it('deletes the cache-owned file when removed during the presign window (onTask not yet called)', async () => {
    // Simulate the presign window: `uploadOne` captures `onTask` but does not
    // hand the task back before the upload settles, so `task` stays undefined.
    let capturedOnTask: ((task: { cancel: () => void }) => void) | undefined = undefined;
    hoisted.uploadOne.mockImplementation(
      async (args: { onTask?: (task: { cancel: () => void }) => void }) => {
        capturedOnTask = args.onTask;
        // Never resolves: the upload stays in the presign window, so the task
        // is never handed back through `onTask`.
        const result = await new Promise<{ key: string }>(resolve => {
          resolveUpload = resolve;
        });
        return result;
      }
    );
    const renderer = await mountHook();
    await addDocument();
    const id = hookApi().attachments[0]?.id;
    if (!id) {
      throw new Error('attachment id missing');
    }

    await act(async () => {
      hookApi().removeAttachment(id);
      await settle();
    });

    // The task was never handed back, so no cancel; the finally cleanup
    // must still delete the cache-owned file.
    expect(capturedOnTask).toBeDefined();
    expect(hoisted.cancel).not.toHaveBeenCalled();
    expect(hoisted.fileDelete).toHaveBeenCalledTimes(1);
    expect(hoisted.fileDelete).toHaveBeenCalledWith('file:///cache/doc.pdf');
    renderer.unmount();
  });

  it('does not start an upload task when removed during the presign window', async () => {
    let createTaskAfterPresign = 0;
    let cancelledAfterPresign = false;
    hoisted.uploadOne.mockImplementation(
      async (args: {
        onTask?: (task: { cancel: () => void }) => void;
        isCancelled?: () => boolean;
      }) => {
        const result = await new Promise<{ key: string }>(resolve => {
          resolveUpload = resolve;
        });
        if (args.isCancelled?.()) {
          cancelledAfterPresign = true;
          throw new Error('Upload cancelled');
        }
        createTaskAfterPresign += 1;
        args.onTask?.({ cancel: hoisted.cancel });
        return result;
      }
    );
    const renderer = await mountHook();
    await addDocument();
    const id = hookApi().attachments[0]?.id;
    if (!id) {
      throw new Error('attachment id missing');
    }

    await act(async () => {
      hookApi().removeAttachment(id);
      await settle();
    });

    await act(async () => {
      resolveUpload?.({ key: 'org/2026/08/uuid/doc.pdf' });
      await settle();
    });

    expect(cancelledAfterPresign).toBe(true);
    expect(createTaskAfterPresign).toBe(0);
    expect(hoisted.cancel).not.toHaveBeenCalled();
    expect(hookApi().attachments).toHaveLength(0);
    renderer.unmount();
  });

  it('deletes the cache-owned file even when cancel throws', async () => {
    hoisted.cancel.mockImplementationOnce(() => {
      throw new Error('cancel failed');
    });
    const renderer = await mountHook();
    await addDocument();
    const id = hookApi().attachments[0]?.id;
    if (!id) {
      throw new Error('attachment id missing');
    }

    await act(async () => {
      hookApi().removeAttachment(id);
      await settle();
    });

    expect(hoisted.cancel).toHaveBeenCalledTimes(1);
    expect(hoisted.fileDelete).toHaveBeenCalledTimes(1);
    expect(hoisted.fileDelete).toHaveBeenCalledWith('file:///cache/doc.pdf');
    renderer.unmount();
  });

  it('does not delete a picker-provided URI on remove', async () => {
    const renderer = await mountHook();
    await act(async () => {
      await hookApi().addCandidates([{ name: 'doc.pdf', uri: 'file:///documents/picked.pdf' }]);
    });
    const id = hookApi().attachments[0]?.id;
    if (!id) {
      throw new Error('attachment id missing');
    }

    await act(async () => {
      hookApi().removeAttachment(id);
      await settle();
    });

    expect(hoisted.cancel).toHaveBeenCalledTimes(1);
    expect(hoisted.fileDelete).not.toHaveBeenCalled();
    renderer.unmount();
  });

  it('cancels every in-flight upload and deletes cache-owned files on reset', async () => {
    const renderer = await mountHook();
    await addDocument();

    await act(async () => {
      hookApi().reset();
      await settle();
    });

    expect(hoisted.cancel).toHaveBeenCalledTimes(1);
    expect(hoisted.fileDelete).toHaveBeenCalledTimes(1);
    renderer.unmount();
  });

  it('cancels every in-flight upload on unmount with no toast and no state flip', async () => {
    const renderer = await mountHook();
    await addDocument();

    await act(async () => {
      renderer.unmount();
      await settle();
    });

    expect(hoisted.cancel).toHaveBeenCalledTimes(1);
    expect(hoisted.fileDelete).toHaveBeenCalledTimes(1);

    // The cancelled upload later rejects: unmount invalidated the live id, so
    // the catch emits no toast and flips no state.
    await act(async () => {
      rejectUpload?.(new TypeError('Network request failed'));
      await settle();
    });

    expect(hoisted.announcingToastError).not.toHaveBeenCalled();
    expect(hoisted.announceForA11y).not.toHaveBeenCalled();
  });

  it('a cancelled upload emits no toast and no state flip when it later rejects', async () => {
    const renderer = await mountHook();
    await addDocument();
    const id = hookApi().attachments[0]?.id;
    if (!id) {
      throw new Error('attachment id missing');
    }

    await act(async () => {
      hookApi().removeAttachment(id);
      await settle();
    });
    expect(hookApi().attachments).toHaveLength(0);

    await act(async () => {
      rejectUpload?.(new TypeError('Network request failed'));
      await settle();
    });

    expect(hoisted.announcingToastError).not.toHaveBeenCalled();
    expect(hoisted.announceForA11y).not.toHaveBeenCalled();
    expect(hookApi().attachments).toHaveLength(0);
    renderer.unmount();
  });
});

describe('useAgentAttachmentUpload — release of admitted keys (Steps 4/5)', () => {
  beforeEach(() => {
    hoisted.uploadOne.mockReset();
    hoisted.releasePendingUploads.mockClear();
    hoisted.announceForA11y.mockReset();
    hoisted.announcingToastError.mockReset();
    hoisted.measureLocalSize.mockReset();
    hoisted.cancel.mockReset();
    hoisted.fileDelete.mockReset();
    hoisted.deletedUris.clear();
    hoisted.measureLocalSize.mockResolvedValue(1024);
    resolveUpload = undefined;
    rejectUpload = undefined;
    const controlled = new Promise<{ key: string }>((resolve, reject) => {
      resolveUpload = resolve;
      rejectUpload = reject;
    });
    hoisted.uploadOne.mockImplementation(
      async (args: {
        onTask?: (task: { cancel: () => void }) => void;
        onAdmitted?: (key: string) => void;
      }) => {
        args.onAdmitted?.('org/2026/08/uuid/doc.pdf');
        args.onTask?.({ cancel: hoisted.cancel });
        const result = await controlled;
        return result;
      }
    );
  });

  it('releases the admitted key when the chip is removed', async () => {
    const renderer = await mountHook();
    await addDocument();
    await act(async () => {
      resolveUpload?.({ key: 'org/2026/08/uuid/doc.pdf' });
      await settle();
    });
    expect(hookApi().attachments[0]?.status).toBe('uploaded');
    const id = hookApi().attachments[0]?.id;
    if (!id) {
      throw new Error('attachment id missing');
    }

    await act(async () => {
      hookApi().removeAttachment(id);
      await settle();
    });

    expect(hoisted.releasePendingUploads).toHaveBeenCalledTimes(1);
    expect(hoisted.releasePendingUploads).toHaveBeenCalledWith({
      organizationId: undefined,
      objectKeys: ['org/2026/08/uuid/doc.pdf'],
    });
    renderer.unmount();
  });

  it('does not release after a retryable failure (the chip stays recoverable)', async () => {
    const renderer = await mountHook();
    await addDocument();
    await act(async () => {
      rejectUpload?.(new TypeError('Network request failed'));
      await settle();
    });

    const chip = hookApi().attachments[0];
    expect(chip?.status).toBe('error');
    expect(chip?.terminal).toBe(false);
    // The admitted key is retained for the retry, and nothing was released.
    expect(chip?.remoteKey).toBe('org/2026/08/uuid/doc.pdf');
    expect(hoisted.releasePendingUploads).not.toHaveBeenCalled();
    renderer.unmount();
  });

  it('retries without releasing the admitted key and reuses the upload identity', async () => {
    const renderer = await mountHook();
    await addDocument();
    await act(async () => {
      rejectUpload?.(new TypeError('Network request failed'));
      await settle();
    });
    const chip = hookApi().attachments[0];
    const id = chip?.id;
    if (!id) {
      throw new Error('attachment id missing');
    }
    expect(chip.remoteKey).toBe('org/2026/08/uuid/doc.pdf');
    expect(hoisted.releasePendingUploads).not.toHaveBeenCalled();

    const retried = new Promise<{ key: string }>((resolve, reject) => {
      resolveUpload = resolve;
      rejectUpload = reject;
    });
    hoisted.uploadOne.mockReturnValueOnce(retried);

    await act(async () => {
      hookApi().retryAttachment(id);
      await settle();
    });

    // The ledger refreshes the matching pending row in place, so Retry must
    // not release the retained key before re-presigning.
    expect(hoisted.releasePendingUploads).not.toHaveBeenCalled();
    expect(hoisted.uploadOne).toHaveBeenCalledTimes(2);
    const [firstAttempt, retriedAttempt] = hoisted.uploadOne.mock.calls;
    expect(retriedAttempt?.[0]).toEqual(
      expect.objectContaining({
        organizationId: firstAttempt?.[0].organizationId,
        attachmentId: firstAttempt?.[0].attachmentId,
        path: firstAttempt?.[0].path,
        extension: firstAttempt?.[0].extension,
        localUri: firstAttempt?.[0].localUri,
      })
    );
    expect(retriedAttempt?.[0].attachmentId).toBe(id);

    await act(async () => {
      resolveUpload?.({ key: 'org/2026/08/uuid/doc.pdf' });
      await settle();
    });
    expect(hookApi().attachments[0]?.status).toBe('uploaded');
    expect(hookApi().attachments[0]?.remoteKey).toBe('org/2026/08/uuid/doc.pdf');

    const result = await uploadPendingResult();
    expect(result).toEqual(expect.objectContaining({ ok: true }));
    if (!result.ok) {
      throw new Error('expected submit to succeed');
    }
    expect(result.wire?.files).toEqual(['doc.pdf']);
    expect(result.submission?.files).toEqual([
      { remoteName: 'doc.pdf', originalName: 'doc.pdf', size: 1024 },
    ]);
    renderer.unmount();
  });

  it('starts only one retry when Retry is called repeatedly before the next render', async () => {
    const renderer = await mountHook();
    await addDocument();
    await act(async () => {
      rejectUpload?.(new TypeError('Network request failed'));
      await settle();
    });
    const id = hookApi().attachments[0]?.id;
    if (!id) {
      throw new Error('attachment id missing');
    }
    const retry = hookApi().retryAttachment;

    const retried = new Promise<{ key: string }>((resolve, reject) => {
      resolveUpload = resolve;
      rejectUpload = reject;
    });
    hoisted.uploadOne.mockReturnValueOnce(retried);

    await act(async () => {
      retry(id);
      retry(id);
      await settle();
    });

    expect(hoisted.uploadOne).toHaveBeenCalledTimes(2);
    expect(hoisted.releasePendingUploads).not.toHaveBeenCalled();

    await act(async () => {
      resolveUpload?.({ key: 'org/2026/08/uuid/doc.pdf' });
      await settle();
    });
    expect(hookApi().attachments[0]?.status).toBe('uploaded');
    renderer.unmount();
  });

  it('retries a failure that never admitted a key', async () => {
    const initial = Promise.withResolvers<{ key: string }>();
    hoisted.uploadOne.mockReturnValueOnce(initial.promise);
    const renderer = await mountHook();
    await addDocument();
    await act(async () => {
      initial.reject(new TypeError('Network request failed'));
      await settle();
    });
    const chip = hookApi().attachments[0];
    const id = chip?.id;
    if (!id) {
      throw new Error('attachment id missing');
    }
    expect(chip.status).toBe('error');
    expect(chip.remoteKey).toBeUndefined();
    expect(hoisted.releasePendingUploads).not.toHaveBeenCalled();

    const retried = Promise.withResolvers<{ key: string }>();
    hoisted.uploadOne.mockImplementationOnce(args => {
      args.onAdmitted?.('org/2026/08/uuid/doc.pdf');
      return retried.promise;
    });

    await act(async () => {
      hookApi().retryAttachment(id);
      await settle();
    });
    expect(hoisted.uploadOne).toHaveBeenCalledTimes(2);
    expect(hoisted.releasePendingUploads).not.toHaveBeenCalled();

    await act(async () => {
      retried.resolve({ key: 'org/2026/08/uuid/doc.pdf' });
      await settle();
    });
    expect(hookApi().attachments[0]?.status).toBe('uploaded');
    expect(hookApi().attachments[0]?.remoteKey).toBe('org/2026/08/uuid/doc.pdf');
    renderer.unmount();
  });

  it('keeps the prior key when the retry presign fails', async () => {
    const renderer = await mountHook();
    await addDocument();
    await act(async () => {
      rejectUpload?.(new TypeError('Network request failed'));
      await settle();
    });
    const id = hookApi().attachments[0]?.id;
    if (!id) {
      throw new Error('attachment id missing');
    }

    const retried = Promise.withResolvers<{ key: string }>();
    hoisted.uploadOne.mockReturnValueOnce(retried.promise);
    await act(async () => {
      hookApi().retryAttachment(id);
      await settle();
    });
    expect(hookApi().attachments[0]).toMatchObject({
      status: 'uploading',
      remoteKey: 'org/2026/08/uuid/doc.pdf',
    });

    await act(async () => {
      retried.reject(new TypeError('Network request failed'));
      await settle();
    });
    const chip = hookApi().attachments[0];
    expect(chip?.status).toBe('error');
    expect(chip?.terminal).toBe(false);
    expect(chip?.remoteKey).toBe('org/2026/08/uuid/doc.pdf');
    expect(hoisted.releasePendingUploads).not.toHaveBeenCalled();
    renderer.unmount();
  });

  it('replaces the retained key when the retry admission returns a different key', async () => {
    const renderer = await mountHook();
    await addDocument();
    await act(async () => {
      rejectUpload?.(new TypeError('Network request failed'));
      await settle();
    });
    const id = hookApi().attachments[0]?.id;
    if (!id) {
      throw new Error('attachment id missing');
    }

    const retried = Promise.withResolvers<{ key: string }>();
    hoisted.uploadOne.mockImplementationOnce(args => {
      args.onAdmitted?.('org/2026/08/uuid/doc-new.pdf');
      return retried.promise;
    });
    await act(async () => {
      hookApi().retryAttachment(id);
      await settle();
    });
    expect(hookApi().attachments[0]).toMatchObject({
      status: 'uploading',
      remoteKey: 'org/2026/08/uuid/doc-new.pdf',
    });
    expect(hoisted.releasePendingUploads).toHaveBeenCalledTimes(1);
    expect(hoisted.releasePendingUploads).toHaveBeenCalledWith({
      organizationId: undefined,
      objectKeys: ['org/2026/08/uuid/doc.pdf'],
    });

    await act(async () => {
      retried.reject(new TypeError('Network request failed'));
      await settle();
    });
    expect(hookApi().attachments[0]).toMatchObject({
      status: 'error',
      terminal: false,
      remoteKey: 'org/2026/08/uuid/doc-new.pdf',
    });

    await act(async () => {
      hookApi().removeAttachment(id);
      await settle();
    });
    expect(hoisted.releasePendingUploads).toHaveBeenCalledTimes(2);
    expect(hoisted.releasePendingUploads).toHaveBeenLastCalledWith({
      organizationId: undefined,
      objectKeys: ['org/2026/08/uuid/doc-new.pdf'],
    });
    renderer.unmount();
  });

  it('releases the retained key and discards the retry when removed during presign', async () => {
    const renderer = await mountHook();
    await addDocument();
    await act(async () => {
      rejectUpload?.(new TypeError('Network request failed'));
      await settle();
    });
    const id = hookApi().attachments[0]?.id;
    if (!id) {
      throw new Error('attachment id missing');
    }

    const retried = Promise.withResolvers<{ key: string }>();
    hoisted.uploadOne.mockReturnValueOnce(retried.promise);
    await act(async () => {
      hookApi().retryAttachment(id);
      await settle();
    });
    expect(hoisted.uploadOne).toHaveBeenCalledTimes(2);
    expect(hoisted.releasePendingUploads).not.toHaveBeenCalled();

    await act(async () => {
      hookApi().removeAttachment(id);
      await settle();
    });
    expect(hookApi().attachments).toHaveLength(0);
    expect(hoisted.releasePendingUploads).toHaveBeenCalledTimes(1);
    expect(hoisted.releasePendingUploads).toHaveBeenCalledWith({
      organizationId: undefined,
      objectKeys: ['org/2026/08/uuid/doc.pdf'],
    });

    const announcementsBefore = hoisted.announceForA11y.mock.calls.length;
    const errorsBefore = hoisted.announcingToastError.mock.calls.length;
    await act(async () => {
      retried.resolve({ key: 'org/2026/08/uuid/doc.pdf' });
      await settle();
    });
    expect(hookApi().attachments).toHaveLength(0);
    expect(hoisted.announceForA11y.mock.calls.length).toBe(announcementsBefore);
    expect(hoisted.announcingToastError.mock.calls.length).toBe(errorsBefore);
    renderer.unmount();
  });

  it('ignores a Retry tap when the chip is not in the error state', async () => {
    const renderer = await mountHook();
    await addDocument();
    await act(async () => {
      resolveUpload?.({ key: 'org/2026/08/uuid/doc.pdf' });
      await settle();
    });
    const id = hookApi().attachments[0]?.id;
    if (!id) {
      throw new Error('attachment id missing');
    }
    const presigns = hoisted.uploadOne.mock.calls.length;

    await act(async () => {
      hookApi().retryAttachment(id);
      await settle();
    });

    // A successful chip is not retryable: Retry must not presign again.
    expect(hoisted.uploadOne.mock.calls.length).toBe(presigns);
    renderer.unmount();
  });

  it('releases every admitted key on leave via releaseUnclaimedUploads', async () => {
    const renderer = await mountHook();
    await addDocument();
    await act(async () => {
      resolveUpload?.({ key: 'org/2026/08/uuid/doc.pdf' });
      await settle();
    });

    await act(async () => {
      hookApi().releaseUnclaimedUploads();
      await settle();
    });

    expect(hoisted.releasePendingUploads).toHaveBeenCalledTimes(1);
    expect(hoisted.releasePendingUploads).toHaveBeenCalledWith({
      organizationId: undefined,
      objectKeys: ['org/2026/08/uuid/doc.pdf'],
    });
    renderer.unmount();
  });
});

describe('selection-time image metadata strip pool', () => {
  type PendingStrip = {
    resolve: (uri: string) => void;
    reject: (error: unknown) => void;
  };

  function holdStrips(): PendingStrip[] {
    const pending: PendingStrip[] = [];
    hoisted.saveAsync.mockImplementation(() => {
      const { promise, resolve, reject } = Promise.withResolvers<ImageResult>();
      pending.push({
        resolve: uri => {
          resolve({ uri, width: 100, height: 100 });
        },
        reject,
      });
      return promise;
    });
    return pending;
  }

  beforeEach(() => {
    hoisted.uploadOne.mockReset();
    hoisted.uploadOne.mockReturnValue(new Promise<{ key: string }>(() => undefined));
    hoisted.announceForA11y.mockReset();
    hoisted.announcingToastError.mockReset();
    hoisted.announcingToastWarning.mockReset();
    hoisted.measureLocalSize.mockReset();
    hoisted.measureLocalSize.mockResolvedValue(1024);
    hoisted.cancel.mockReset();
    hoisted.fileDelete.mockReset();
    hoisted.captureException.mockReset();
    hoisted.deletedUris.clear();
    armStrip();
  });

  it('limits strips to two at once and keeps chip order when they finish out of order', async () => {
    const pending = holdStrips();
    const renderer = await mountHook();
    let addPromise: Promise<void> | undefined = undefined;
    await act(async () => {
      addPromise = hookApi().addCandidates([
        { name: 'a.png', uri: 'file:///cache/a.png' },
        { name: 'b.png', uri: 'file:///cache/b.png' },
        { name: 'c.png', uri: 'file:///cache/c.png' },
      ]);
      await settle();
    });

    // Two native strips are in flight; the third waits for a free slot.
    expect(hoisted.manipulate).toHaveBeenCalledTimes(2);
    expect(pending).toHaveLength(2);

    // Finish the second image first: the third image starts as its slot frees,
    // while the first image is still pending.
    await act(async () => {
      pending[1]?.resolve('file:///cache/stripped-b.png');
      await settle();
      await settle();
    });
    expect(hoisted.manipulate).toHaveBeenCalledTimes(3);
    expect(pending).toHaveLength(3);

    await act(async () => {
      pending[2]?.resolve('file:///cache/stripped-c.png');
      pending[0]?.resolve('file:///cache/stripped-a.png');
      await addPromise;
      await settle();
    });

    expect(hoisted.manipulate.mock.calls.map(call => call[0])).toEqual([
      'file:///cache/a.png',
      'file:///cache/b.png',
      'file:///cache/c.png',
    ]);
    expect(hookApi().attachments.map(chip => chip.localUri)).toEqual([
      'file:///cache/stripped-a.png',
      'file:///cache/stripped-b.png',
      'file:///cache/stripped-c.png',
    ]);
    renderer.unmount();
  });

  it('keeps mixed image and document chips in selection order', async () => {
    const pending = holdStrips();
    const renderer = await mountHook();
    let addPromise: Promise<void> | undefined = undefined;
    await act(async () => {
      addPromise = hookApi().addCandidates([
        { name: 'a.png', uri: 'file:///cache/a.png' },
        { name: 'note.pdf', uri: 'file:///cache/note.pdf' },
        { name: 'b.png', uri: 'file:///cache/b.png' },
      ]);
      await settle();
    });
    expect(pending).toHaveLength(2);

    await act(async () => {
      pending[1]?.resolve('file:///cache/stripped-b.png');
      pending[0]?.resolve('file:///cache/stripped-a.png');
      await addPromise;
      await settle();
    });

    expect(hookApi().attachments.map(chip => [chip.filename, chip.kind, chip.localUri])).toEqual([
      ['a.png', 'image', 'file:///cache/stripped-a.png'],
      ['note.pdf', 'document', 'file:///cache/note.pdf'],
      ['b.png', 'image', 'file:///cache/stripped-b.png'],
    ]);
    renderer.unmount();
  });

  it('isolates a strip failure to its image without affecting sibling strips', async () => {
    const pending = holdStrips();
    const renderer = await mountHook();
    let addPromise: Promise<void> | undefined = undefined;
    await act(async () => {
      addPromise = hookApi().addCandidates([
        { name: 'a.jpg', uri: 'file:///cache/a.jpg' },
        { name: 'b.jpg', uri: 'file:///cache/b.jpg' },
        { name: 'c.jpg', uri: 'file:///cache/c.jpg' },
      ]);
      await settle();
    });
    expect(pending).toHaveLength(2);

    // Fail the first image; its worker picks up the third image, and the
    // remaining two strips still succeed.
    await act(async () => {
      pending[0]?.reject(new Error('re-encode failed'));
      await settle();
      await settle();
    });
    expect(hoisted.manipulate).toHaveBeenCalledTimes(3);
    expect(pending).toHaveLength(3);

    await act(async () => {
      pending[1]?.resolve('file:///cache/stripped-b.jpg');
      pending[2]?.resolve('file:///cache/stripped-c.jpg');
      await addPromise;
      await settle();
    });

    const chips = hookApi().attachments;
    expect(chips.map(chip => [chip.filename, chip.status])).toEqual([
      ['a.jpg', 'error'],
      ['b.jpg', 'uploading'],
      ['c.jpg', 'uploading'],
    ]);
    expect(chips[0]).toMatchObject({
      terminal: true,
      metadataStripFailed: true,
      localFileOwned: false,
      localUri: 'file:///cache/a.jpg',
    });
    expect(chips[1]).toMatchObject({
      localFileOwned: true,
      localUri: 'file:///cache/stripped-b.jpg',
    });
    expect(chips[2]).toMatchObject({
      localFileOwned: true,
      localUri: 'file:///cache/stripped-c.jpg',
    });
    expect(hoisted.uploadOne).toHaveBeenCalledTimes(2);
    renderer.unmount();
  });

  it('stops dequeuing queued images on reset and deletes in-flight stripped copies', async () => {
    const pending = holdStrips();
    const renderer = await mountHook();
    let addPromise: Promise<void> | undefined = undefined;
    await act(async () => {
      addPromise = hookApi().addCandidates([
        { name: 'a.jpg', uri: 'file:///cache/a.jpg' },
        { name: 'b.jpg', uri: 'file:///cache/b.jpg' },
        { name: 'c.jpg', uri: 'file:///cache/c.jpg' },
      ]);
      await settle();
    });
    expect(pending).toHaveLength(2);

    await act(async () => {
      hookApi().reset();
      await settle();
      pending[0]?.resolve('file:///cache/stripped-a.jpg');
      await settle();
      await settle();
    });
    // The retired session starts no third strip.
    expect(hoisted.manipulate).toHaveBeenCalledTimes(2);

    await act(async () => {
      pending[1]?.resolve('file:///cache/stripped-b.jpg');
      await addPromise;
      await settle();
    });

    expect(hoisted.fileDelete).toHaveBeenCalledWith('file:///cache/stripped-a.jpg');
    expect(hoisted.fileDelete).toHaveBeenCalledWith('file:///cache/stripped-b.jpg');
    expect(hoisted.fileDelete).not.toHaveBeenCalledWith('file:///cache/a.jpg');
    expect(hoisted.fileDelete).not.toHaveBeenCalledWith('file:///cache/b.jpg');
    expect(hookApi().attachments).toHaveLength(0);
    expect(hoisted.uploadOne).not.toHaveBeenCalled();
    renderer.unmount();
  });

  it('stops dequeuing queued images on unmount and deletes in-flight stripped copies', async () => {
    const pending = holdStrips();
    const renderer = await mountHook();
    let addPromise: Promise<void> | undefined = undefined;
    await act(async () => {
      addPromise = hookApi().addCandidates([
        { name: 'a.jpg', uri: 'file:///cache/a.jpg' },
        { name: 'b.jpg', uri: 'file:///cache/b.jpg' },
        { name: 'c.jpg', uri: 'file:///cache/c.jpg' },
      ]);
      await settle();
    });
    expect(pending).toHaveLength(2);

    await act(() => {
      renderer.unmount();
    });

    await act(async () => {
      pending[0]?.resolve('file:///cache/stripped-a.jpg');
      await settle();
      await settle();
    });
    expect(hoisted.manipulate).toHaveBeenCalledTimes(2);

    await act(async () => {
      pending[1]?.resolve('file:///cache/stripped-b.jpg');
      await addPromise;
      await settle();
    });

    expect(hoisted.fileDelete).toHaveBeenCalledWith('file:///cache/stripped-a.jpg');
    expect(hoisted.fileDelete).toHaveBeenCalledWith('file:///cache/stripped-b.jpg');
    expect(hoisted.fileDelete).not.toHaveBeenCalledWith('file:///cache/a.jpg');
    expect(hoisted.fileDelete).not.toHaveBeenCalledWith('file:///cache/b.jpg');
    expect(hoisted.uploadOne).not.toHaveBeenCalled();
  });
});

describe('local delivery', () => {
  const localRef: { current: HookApi | undefined } = { current: undefined };
  function LocalHarness() {
    localRef.current = useAgentAttachmentUpload({ delivery: 'local' });
    return null;
  }
  const local = (): HookApi => {
    if (!localRef.current) {
      throw new Error('hook was not mounted');
    }
    return localRef.current;
  };
  async function mountLocal(): Promise<TestRenderer.ReactTestRenderer> {
    const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
    await act(async () => {
      await Promise.resolve();
      ref.current = TestRenderer.create(createElement(LocalHarness));
    });
    if (!ref.current) {
      throw new Error('renderer was not created');
    }
    return ref.current;
  }
  async function readLocal(): Promise<UploadPendingResult> {
    let result: UploadPendingResult = { ok: false };
    await act(async () => {
      result = await local().uploadPending();
    });
    return result;
  }

  beforeEach(() => {
    hoisted.uploadOne.mockReset();
    hoisted.announcingToastError.mockReset();
    hoisted.measureLocalSize.mockReset();
    hoisted.measureLocalSize.mockResolvedValue(1024);
    armStrip();
    hoisted.encodeLocalImage.mockReset();
  });

  it('keeps a picked image on the device and reads it at send time', async () => {
    hoisted.encodeLocalImage.mockResolvedValue({ media: 'image/jpeg', data: 'AAAA' });
    const renderer = await mountLocal();
    await act(async () => {
      await local().addCandidates([{ name: 'photo.png', uri: 'file:///cache/photo.png' }]);
    });

    expect(local().attachments.map(chip => [chip.status, chip.progress])).toEqual([
      ['local', null],
    ]);
    expect(local().attachments[0]).toMatchObject({
      localUri: 'file:///cache/photo.png',
      localFileOwned: false,
      metadataStripFailed: undefined,
    });
    expect(isAnyAttachmentUploading(local().attachments)).toBe(false);
    expect(hoisted.encodeLocalImage).not.toHaveBeenCalled();
    expect(hoisted.manipulate).not.toHaveBeenCalled();
    expect(hoisted.saveAsync).not.toHaveBeenCalled();
    expect(await readLocal()).toEqual({
      ok: true,
      wire: undefined,
      submission: undefined,
      images: [{ media: 'image/jpeg', data: 'AAAA' }],
    });
    expect(hoisted.encodeLocalImage).toHaveBeenCalledTimes(1);
    expect(hoisted.encodeLocalImage).toHaveBeenCalledWith('file:///cache/photo.png');
    expect(hoisted.manipulate).not.toHaveBeenCalled();
    expect(hoisted.saveAsync).not.toHaveBeenCalled();
    expect(hoisted.uploadOne).not.toHaveBeenCalled();
    renderer.unmount();
  });

  it('performs no selection-time native pass and exactly one encode per image at send', async () => {
    hoisted.encodeLocalImage.mockImplementation(uri =>
      Promise.resolve({ media: 'image/jpeg', data: uri })
    );
    const renderer = await mountLocal();
    const candidates = ['a.png', 'b.png', 'c.png'].map(name => ({
      name,
      uri: `file:///cache/${name}`,
    }));
    await act(async () => {
      await local().addCandidates(candidates);
    });

    // Selection happens without a native decode/strip/cache-write pass.
    expect(hoisted.manipulate).not.toHaveBeenCalled();
    expect(hoisted.rendered).not.toHaveBeenCalled();
    expect(hoisted.saveAsync).not.toHaveBeenCalled();
    expect(hoisted.encodeLocalImage).not.toHaveBeenCalled();
    expect(local().attachments.map(chip => chip.localUri)).toEqual([
      'file:///cache/a.png',
      'file:///cache/b.png',
      'file:///cache/c.png',
    ]);

    // Send performs exactly one bounded encode per image, passed the original
    // picked URI rather than a stripped or app-owned cache copy.
    await readLocal();
    expect(hoisted.encodeLocalImage).toHaveBeenCalledTimes(candidates.length);
    expect(hoisted.encodeLocalImage.mock.calls.map(call => call[0])).toEqual([
      'file:///cache/a.png',
      'file:///cache/b.png',
      'file:///cache/c.png',
    ]);
    expect(hoisted.manipulate).not.toHaveBeenCalled();
    expect(hoisted.saveAsync).not.toHaveBeenCalled();
    renderer.unmount();
  });

  it('encodes a strip of images two at a time and keeps chip order', async () => {
    const pending: { resolve: (image: { media: string; data: string }) => void }[] = [];
    hoisted.encodeLocalImage.mockImplementation(() => {
      const { promise, resolve } = Promise.withResolvers<{ media: string; data: string }>();
      pending.push({ resolve });
      return promise;
    });
    const renderer = await mountLocal();
    await act(async () => {
      await local().addCandidates([
        { name: 'a.png', uri: 'file:///cache/a.png' },
        { name: 'b.png', uri: 'file:///cache/b.png' },
        { name: 'c.png', uri: 'file:///cache/c.png' },
      ]);
    });
    expect(local().attachments.map(chip => chip.status)).toEqual(['local', 'local', 'local']);

    // The send starts here: every chip is a local image, so the read allocates
    // no chip state until an encode fails.
    const sending = local().uploadPending();
    await act(settle);
    // Two encodes are in flight and the third chip waits for a slot, so the
    // decoded images held at once do not scale with the strip.
    expect(hoisted.encodeLocalImage).toHaveBeenCalledTimes(2);

    // Finish the second image first: the strip still reports chip order, and
    // the third chip starts as soon as a slot frees.
    pending[1]?.resolve({ media: 'image/jpeg', data: 'B' });
    await act(settle);
    expect(hoisted.encodeLocalImage).toHaveBeenCalledTimes(3);
    pending[2]?.resolve({ media: 'image/jpeg', data: 'C' });
    pending[0]?.resolve({ media: 'image/jpeg', data: 'A' });

    let result: UploadPendingResult = { ok: false };
    await act(async () => {
      result = await sending;
    });
    expect(result).toEqual({
      ok: true,
      wire: undefined,
      submission: undefined,
      images: [
        { media: 'image/jpeg', data: 'A' },
        { media: 'image/jpeg', data: 'B' },
        { media: 'image/jpeg', data: 'C' },
      ],
    });
    renderer.unmount();
  });

  it('refuses a document with a clear message', async () => {
    const renderer = await mountLocal();
    await act(async () => {
      await local().addCandidates([{ name: 'doc.pdf', uri: 'file:///cache/doc.pdf' }]);
    });

    expect(local().attachments).toEqual([]);
    expect(hoisted.announcingToastError).toHaveBeenCalledWith(
      i18n.t('agentChat.composer.imagesOnly')
    );
    expect(hoisted.uploadOne).not.toHaveBeenCalled();
    renderer.unmount();
  });

  it.each([
    ['tooLarge', 'agentChat.composer.imageTooLarge'],
    ['unreadable', 'agentChat.composer.imageUnreadable'],
  ] as const)('blocks the send when an image is %s', async (reason, key) => {
    hoisted.encodeLocalImage.mockRejectedValue(new LocalImageError(reason));
    const renderer = await mountLocal();
    await act(async () => {
      await local().addCandidates([{ name: 'photo.jpg', uri: 'file:///cache/photo.jpg' }]);
    });

    expect(await readLocal()).toEqual({ ok: false });
    expect(local().attachments[0]).toMatchObject({
      status: 'error',
      terminal: true,
      error: i18n.t(key),
    });
    expect(hoisted.announcingToastError).toHaveBeenCalledWith(i18n.t(key));
    renderer.unmount();
  });
});

describe('useAgentAttachmentUpload — batched upload progress', () => {
  type UploadCall = {
    onProgress?: (progress: number) => void;
    onAdmitted?: (key: string) => void;
    resolve: (value: { key: string }) => void;
    reject: (reason?: unknown) => void;
  };

  const batchHookRef: { current: HookApi | undefined } = { current: undefined };
  let renderCount = 0;
  let uploadCalls: UploadCall[] = [];
  let frames = new Map<number, () => void>();
  let nextFrameId = 0;
  let frameScheduleCount = 0;

  function BatchHarness() {
    renderCount += 1;
    batchHookRef.current = useAgentAttachmentUpload();
    return null;
  }

  function batchHook(): HookApi {
    const current = batchHookRef.current;
    if (!current) {
      throw new Error('batch hook was not mounted');
    }
    return current;
  }

  async function mountBatch(): Promise<TestRenderer.ReactTestRenderer> {
    const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
    await act(() => {
      ref.current = TestRenderer.create(createElement(BatchHarness));
    });
    const renderer = ref.current;
    if (!renderer) {
      throw new Error('renderer was not created');
    }
    return renderer;
  }

  async function addTwoDocuments(): Promise<void> {
    await act(async () => {
      await batchHook().addCandidates([
        { name: 'a.pdf', uri: 'file:///cache/a.pdf' },
        { name: 'b.pdf', uri: 'file:///cache/b.pdf' },
      ]);
      await settle();
    });
  }

  async function runScheduledFrames(): Promise<void> {
    const pending = [...frames.values()];
    frames = new Map();
    await act(() => {
      for (const frame of pending) {
        frame();
      }
    });
  }

  beforeEach(() => {
    hoisted.uploadOne.mockReset();
    hoisted.releasePendingUploads.mockReset();
    hoisted.releasePendingUploads.mockReturnValue(undefined);
    hoisted.announceForA11y.mockReset();
    hoisted.announcingToastError.mockReset();
    hoisted.measureLocalSize.mockReset();
    hoisted.measureLocalSize.mockResolvedValue(1024);
    hoisted.cancel.mockReset();
    hoisted.fileDelete.mockReset();
    hoisted.deletedUris.clear();
    batchHookRef.current = undefined;
    renderCount = 0;
    uploadCalls = [];
    frames = new Map();
    nextFrameId = 0;
    frameScheduleCount = 0;
    vi.stubGlobal('requestAnimationFrame', (onFrame: FrameRequestCallback) => {
      const id = (nextFrameId += 1);
      frameScheduleCount += 1;
      frames.set(id, () => {
        onFrame(0);
      });
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      frames.delete(id);
    });
    hoisted.uploadOne.mockImplementation(
      (args: {
        onProgress?: (progress: number) => void;
        onTask?: (task: { cancel: () => void }) => void;
        onAdmitted?: (key: string) => void;
      }) => {
        const { promise, resolve, reject } = Promise.withResolvers<{ key: string }>();
        uploadCalls.push({
          onProgress: args.onProgress,
          onAdmitted: args.onAdmitted,
          resolve,
          reject,
        });
        args.onAdmitted?.('org/2026/08/uuid/file.pdf');
        args.onTask?.({ cancel: hoisted.cancel });
        return promise;
      }
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('batches concurrent progress into one frame without rerendering the owner while preserving unchanged refs', async () => {
    const renderer = await mountBatch();
    await addTwoDocuments();
    expect(uploadCalls).toHaveLength(2);
    const [first, second] = batchHook().attachments;
    if (!first || !second) {
      throw new Error('attachments missing');
    }
    const store = batchHook().attachmentProgress;
    let firstNotifications = 0;
    let secondNotifications = 0;
    const unsubscribeFirst = store.subscribe(first.id, () => {
      firstNotifications += 1;
    });
    const unsubscribeSecond = store.subscribe(second.id, () => {
      secondNotifications += 1;
    });
    const beforeProgressRenders = renderCount;
    const beforeFrames = frameScheduleCount;
    const beforeAttachments = batchHook().attachments;

    await act(() => {
      uploadCalls[0]?.onProgress?.(0.25);
      uploadCalls[0]?.onProgress?.(0.5);
      uploadCalls[1]?.onProgress?.(0.4);
    });

    expect(frameScheduleCount - beforeFrames).toBe(1);
    expect(batchHook().attachments).toBe(beforeAttachments);
    expect(renderCount).toBe(beforeProgressRenders);

    await runScheduledFrames();

    expect(renderCount).toBe(beforeProgressRenders);
    expect(batchHook().attachments).toBe(beforeAttachments);
    expect(store.getProgress(first.id)).toBe(0.5);
    expect(store.getProgress(second.id)).toBe(0.4);
    expect(firstNotifications).toBe(1);
    expect(secondNotifications).toBe(1);

    firstNotifications = 0;
    secondNotifications = 0;
    await act(() => {
      uploadCalls[0]?.onProgress?.(0.5);
      uploadCalls[1]?.onProgress?.(0.4);
    });
    await runScheduledFrames();

    expect(renderCount).toBe(beforeProgressRenders);
    expect(batchHook().attachments).toBe(beforeAttachments);
    expect(firstNotifications).toBe(0);
    expect(secondNotifications).toBe(0);

    await act(() => {
      uploadCalls[0]?.onAdmitted?.('org/2026/08/uuid/file.pdf');
    });
    expect(batchHook().attachments).toBe(beforeAttachments);
    unsubscribeFirst();
    unsubscribeSecond();
    renderer.unmount();
  });

  it('keeps another upload queued when one upload is removed', async () => {
    const renderer = await mountBatch();
    await addTwoDocuments();
    const [first, second] = batchHook().attachments;
    if (!first || !second) {
      throw new Error('attachments missing');
    }
    const store = batchHook().attachmentProgress;

    await act(() => {
      uploadCalls[0]?.onProgress?.(0.3);
      uploadCalls[1]?.onProgress?.(0.6);
      batchHook().removeAttachment(first.id);
    });
    await runScheduledFrames();

    expect(batchHook().attachments).toHaveLength(1);
    expect(batchHook().attachments[0]?.id).toBe(second.id);
    expect(store.getProgress(second.id)).toBe(0.6);
    expect(store.getProgress(first.id)).toBeUndefined();
    renderer.unmount();
  });

  it('never lets queued progress overwrite a terminal outcome or a cancellation', async () => {
    const renderer = await mountBatch();
    await addTwoDocuments();
    const [first, second] = batchHook().attachments;
    if (!first || !second) {
      throw new Error('attachments missing');
    }

    await act(() => {
      uploadCalls[1]?.onProgress?.(0.8);
    });
    expect(frames.size).toBe(1);

    // Removing the only attachment with pending progress cancels its frame and
    // drops the queued value, so a late progress callback cannot revive it.
    await act(async () => {
      batchHook().removeAttachment(second.id);
      await settle();
    });
    expect(frames.size).toBe(0);
    uploadCalls[1]?.onProgress?.(0.9);
    expect(frames.size).toBe(0);

    await act(async () => {
      uploadCalls[0]?.onProgress?.(0.7);
      uploadCalls[0]?.resolve({ key: 'org/2026/08/uuid/file.pdf' });
      await settle();
    });
    expect(frames.size).toBe(0);
    uploadCalls[0]?.onProgress?.(0.2);
    uploadCalls[1]?.onProgress?.(0.9);
    await runScheduledFrames();

    expect(batchHook().attachments).toHaveLength(1);
    expect(batchHook().attachments[0]).toMatchObject({ status: 'uploaded', progress: 1 });
    expect(batchHook().attachmentProgress.getProgress(first.id)).toBeUndefined();
    renderer.unmount();
  });

  it('ignores progress from an earlier failed attempt after retry starts', async () => {
    const renderer = await mountBatch();
    await addTwoDocuments();
    const first = batchHook().attachments[0];
    if (!first) {
      throw new Error('attachment missing');
    }

    await act(async () => {
      uploadCalls[0]?.onProgress?.(0.4);
      uploadCalls[0]?.reject(new TypeError('Network request failed'));
      await settle();
    });
    await runScheduledFrames();
    expect(batchHook().attachments[0]).toMatchObject({ status: 'error', progress: null });
    expect(batchHook().attachmentProgress.getProgress(first.id)).toBeUndefined();

    await act(async () => {
      batchHook().retryAttachment(first.id);
      await settle();
    });
    expect(uploadCalls).toHaveLength(3);

    await act(() => {
      uploadCalls[2]?.onProgress?.(0.2);
      uploadCalls[0]?.onProgress?.(0.95);
    });
    await runScheduledFrames();

    expect(batchHook().attachments[0]).toMatchObject({ status: 'uploading', progress: 0 });
    expect(batchHook().attachmentProgress.getProgress(first.id)).toBe(0.2);
    renderer.unmount();
  });

  it('drops pending progress on unmount without publishing or scheduling a late frame', async () => {
    const renderer = await mountBatch();
    await addTwoDocuments();
    await act(() => {
      uploadCalls[0]?.onProgress?.(0.4);
      uploadCalls[1]?.onProgress?.(0.5);
    });
    expect(frames.size).toBe(1);

    await act(() => {
      renderer.unmount();
    });
    expect(frames.size).toBe(0);

    uploadCalls[0]?.onProgress?.(0.8);
    expect(frames.size).toBe(0);
    expect(batchHook().attachmentProgress.size()).toBe(0);
  });

  it('clears live progress entries on reset', async () => {
    const renderer = await mountBatch();
    await addTwoDocuments();
    const [first, second] = batchHook().attachments;
    if (!first || !second) {
      throw new Error('attachments missing');
    }
    const store = batchHook().attachmentProgress;

    await act(() => {
      uploadCalls[0]?.onProgress?.(0.3);
      uploadCalls[1]?.onProgress?.(0.6);
    });
    await runScheduledFrames();
    expect(store.getProgress(first.id)).toBe(0.3);
    expect(store.getProgress(second.id)).toBe(0.6);

    await act(() => {
      batchHook().reset();
    });
    expect(store.size()).toBe(0);
    expect(store.getProgress(first.id)).toBeUndefined();
    expect(store.getProgress(second.id)).toBeUndefined();
    renderer.unmount();
  });
});

describe('attachment progress store', () => {
  it('bounds entries to the attachment limit and notifies an evicted slot', () => {
    const store = createAttachmentProgressStore(2);
    const evicted: string[] = [];
    store.subscribe('first', () => {
      evicted.push('first');
    });
    store.publish('first', 0.1);
    store.publish('second', 0.2);
    evicted.length = 0;

    store.publish('third', 0.3);

    expect(store.size()).toBe(2);
    expect(store.getProgress('first')).toBeUndefined();
    expect(store.getProgress('second')).toBe(0.2);
    expect(store.getProgress('third')).toBe(0.3);
    expect(evicted).toEqual(['first']);
  });
});

describe('multi-file batch presign', () => {
  beforeEach(() => {
    hoisted.uploadOne.mockReset();
    hoisted.presignAttachments.mockReset();
    hoisted.releasePendingUploads.mockReset();
    hoisted.releasePendingUploads.mockReturnValue(undefined);
    hoisted.announcingToastError.mockReset();
    hoisted.measureLocalSize.mockReset();
    hoisted.measureLocalSize.mockResolvedValue(1024);
    hoisted.cancel.mockReset();
    hoisted.fileDelete.mockReset();
    hoisted.deletedUris.clear();
  });

  it('presigns a multi-file selection with one batch mutation and PUTs each admitted URL', async () => {
    hoisted.presignAttachments.mockImplementation(args =>
      Promise.resolve(
        args.attachments.map((attachment, index) => ({
          ok: true as const,
          attachmentId: attachment.attachmentId,
          signedUrl: `https://r2.example.com/${index}`,
          key: `key-${index}.pdf`,
          expiresAt: '2027-01-01T00:00:00.000Z',
        }))
      )
    );
    hoisted.uploadOne.mockImplementation(args => {
      const key = args.presigned?.key ?? 'missing';
      args.onAdmitted?.(key);
      return Promise.resolve({ key });
    });
    const renderer = await mountHook();
    await act(async () => {
      await hookApi().addCandidates([
        { name: 'a.pdf', uri: 'file:///cache/a.pdf' },
        { name: 'b.pdf', uri: 'file:///cache/b.pdf' },
      ]);
      await settle();
    });

    expect(hoisted.presignAttachments).toHaveBeenCalledTimes(1);
    expect(hoisted.presignAttachments.mock.calls[0]?.[0].attachments).toHaveLength(2);
    expect(hoisted.uploadOne).toHaveBeenCalledTimes(2);
    expect(hoisted.uploadOne.mock.calls.every(([args]) => args.presigned !== undefined)).toBe(true);
    expect(hookApi().attachments.map(chip => chip.status)).toEqual(['uploaded', 'uploaded']);
    renderer.unmount();
  });

  it('fails only the refused chip in a batch and still uploads eligible siblings', async () => {
    hoisted.presignAttachments.mockImplementation(args =>
      Promise.resolve(
        args.attachments.map((attachment, index) =>
          index === 0
            ? {
                ok: true as const,
                attachmentId: attachment.attachmentId,
                signedUrl: 'https://r2.example.com/ok',
                key: 'good.pdf',
                expiresAt: '2027-01-01T00:00:00.000Z',
              }
            : {
                ok: false as const,
                attachmentId: attachment.attachmentId,
                error: { code: 'BAD_REQUEST', message: 'Attachment exceeds the maximum size' },
              }
        )
      )
    );
    hoisted.uploadOne.mockImplementation(args => {
      const key = args.presigned?.key ?? 'missing';
      args.onAdmitted?.(key);
      return Promise.resolve({ key });
    });
    const renderer = await mountHook();
    await act(async () => {
      await hookApi().addCandidates([
        { name: 'a.pdf', uri: 'file:///cache/a.pdf' },
        { name: 'b.pdf', uri: 'file:///cache/b.pdf' },
      ]);
      await settle();
    });

    expect(hoisted.uploadOne).toHaveBeenCalledTimes(1);
    expect(hookApi().attachments[0]?.status).toBe('uploaded');
    expect(hookApi().attachments[1]).toMatchObject({ status: 'error', terminal: true });
    renderer.unmount();
  });

  it('marks chips uploading before the batch presign and releases a cancelled chip key when presign resolves', async () => {
    const deferred = Promise.withResolvers<
      {
        ok: true;
        attachmentId: string;
        signedUrl: string;
        key: string;
        expiresAt: string;
      }[]
    >();
    hoisted.presignAttachments.mockReturnValue(deferred.promise);
    hoisted.uploadOne.mockImplementation(args => {
      const key = args.presigned?.key ?? 'missing';
      args.onAdmitted?.(key);
      return Promise.resolve({ key });
    });
    const renderer = await mountHook();
    await act(async () => {
      await hookApi().addCandidates([
        { name: 'a.pdf', uri: 'file:///cache/a.pdf' },
        { name: 'b.pdf', uri: 'file:///cache/b.pdf' },
      ]);
    });

    expect(hoisted.presignAttachments).toHaveBeenCalledTimes(1);
    expect(hookApi().attachments.map(chip => chip.status)).toEqual(['uploading', 'uploading']);

    const [first, second] = hookApi().attachments;
    if (!first || !second) {
      throw new Error('attachments missing');
    }
    await act(() => {
      hookApi().removeAttachment(first.id);
    });
    await act(async () => {
      deferred.resolve([
        {
          ok: true,
          attachmentId: first.id,
          signedUrl: 'https://r2.example.com/cancelled',
          key: 'cancelled-key.pdf',
          expiresAt: '2027-01-01T00:00:00.000Z',
        },
        {
          ok: true,
          attachmentId: second.id,
          signedUrl: 'https://r2.example.com/kept',
          key: 'kept-key.pdf',
          expiresAt: '2027-01-01T00:00:00.000Z',
        },
      ]);
      await settle();
    });

    expect(hoisted.releasePendingUploads).toHaveBeenCalledWith({
      organizationId: undefined,
      objectKeys: ['cancelled-key.pdf'],
    });
    expect(hoisted.uploadOne).toHaveBeenCalledTimes(1);
    expect(hoisted.uploadOne.mock.calls[0]?.[0].presigned?.key).toBe('kept-key.pdf');
    expect(hookApi().attachments).toHaveLength(1);
    expect(hookApi().attachments[0]?.status).toBe('uploaded');
    renderer.unmount();
  });
});
