/* eslint-disable max-lines -- one suite for the crawl's reads, the size cap, and the mirror-entry assembly */
/* eslint-disable require-await, @typescript-eslint/require-await -- the injected download seams resolve immediately, so they settle without await */
import { File } from 'expo-file-system';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ARTIFACT_DOWNLOAD_TIMEOUT_MS,
  type ArtifactCrawlDeps,
  buildSessionArtifacts,
  extractSessionArtifacts,
  fetchSessionMessagesPage,
  listSessionPage,
  materializeArtifact,
  MAX_ARTIFACT_BYTES,
  MAX_PRESIGN_BATCH_SIZE,
  MIRROR_SESSION_LIMIT,
  type MirrorSessionRow,
  presignArtifactDownloads,
} from '@/lib/artifacts/artifact-crawl';

const fakeFs = vi.hoisted(() => {
  type Tracked = {
    aborted: boolean;
    closeCalls: number;
    created: boolean;
    deleted: boolean;
    size: number;
    streamed: number;
    writeCalls: number;
    writes: { content: string; encoding?: string }[];
  };
  const files: Tracked[] = [];

  class FileMock {
    aborted = false;
    closeCalls = 0;
    created = false;
    deleted = false;
    size = 0;
    streamed = 0;
    writeCalls = 0;
    writes: Tracked['writes'] = [];

    constructor() {
      files.push(this);
    }

    async write(content: string, options?: { encoding?: string }): Promise<void> {
      await Promise.resolve();
      this.writes.push({ content, ...(options?.encoding ? { encoding: options.encoding } : {}) });
      this.size = content.length;
    }

    create(): void {
      if (fakeFs.failCreate) {
        throw new Error('cannot create the target');
      }
      this.created = true;
      this.size = 0;
      this.writes = [];
    }

    writableStream(): WritableStream<Uint8Array> {
      return new WritableStream<Uint8Array>({
        write: async chunk => {
          this.writeCalls += 1;
          if (fakeFs.writeError) {
            throw fakeFs.writeError;
          }
          if (fakeFs.writeGate) {
            await fakeFs.writeGate;
          }
          this.streamed += chunk.byteLength;
          this.size += chunk.byteLength;
        },
        close: async () => {
          this.closeCalls += 1;
          if (fakeFs.closeGate) {
            await fakeFs.closeGate;
          }
        },
        abort: () => {
          // The sink's abort releases the file handle; a stream left to an
          // abandoned pipe never reaches it.
          this.aborted = true;
        },
      });
    }

    delete(): void {
      this.deleted = true;
    }
  }

  const state = {
    File: FileMock,
    files,
    failCreate: false,
    writeGate: null as Promise<void> | null,
    writeError: null as Error | null,
    closeGate: null as Promise<void> | null,
    reset: () => {
      files.length = 0;
      state.failCreate = false;
      state.writeGate = null;
      state.writeError = null;
      state.closeGate = null;
    },
  };
  return state;
});

vi.mock('expo-file-system', () => ({ Directory: vi.fn(), File: fakeFs.File, Paths: {} }));
vi.mock('expo-sharing', () => ({ isAvailableAsync: vi.fn(), shareAsync: vi.fn() }));
const probeFetch = vi.hoisted(() => vi.fn<typeof fetch>());
vi.mock('expo/fetch', () => ({ fetch: probeFetch }));

vi.mock('@/lib/trpc', () => ({
  trpcClient: {
    cloudAgentNext: { getAttachmentDownloadUrl: { mutate: vi.fn() } },
    cliSessionsV2: { getSessionMessagesPage: { query: vi.fn() }, list: { query: vi.fn() } },
  },
}));

const UUID = '11111111-2222-4333-8444-555555555555';
const SANDBOX_URL = `file:///tmp/attachments/session-1/user-1/${UUID}/shot.png`;
const DATA_URL = 'data:image/png;base64,QUJD';
const UPDATED_AT = '2026-01-01T00:00:00.000Z';
/** Kilo's R2 account id in the storage endpoint hostname. */
const R2_ACCOUNT = ['e115', 'e769', 'bcdd', '4c3d', '66af', '59d3', '332c', 'b394'].join('');
const ALLOWED_URL = `https://${R2_ACCOUNT}.r2.cloudflarestorage.com/attachments/f1.bin`;
const SIGNED_URL = `https://${R2_ACCOUNT}.r2.cloudflarestorage.com/attachments/signed.png?X-Amz-Signature=abc`;
const THIRD_PARTY_R2_URL = `https://${'0123'.repeat(
  8
)}.r2.cloudflarestorage.com/attachments/f1.bin`;

type TrackedFile = (typeof fakeFs.files)[number];

/** A target File plus the mock's record of it, which stays the same object. */
function target(): { file: File; tracked: TrackedFile } {
  const file = new File();
  const tracked = fakeFs.files.at(-1);
  if (!tracked) {
    throw new Error('File did not register with the mock filesystem');
  }
  return { file, tracked };
}

/** A completed download: a fresh File carrying `size` bytes. */
function downloaded(size: number): File {
  const file = new File();
  const tracked = fakeFs.files.at(-1);
  if (tracked) {
    tracked.size = size;
  }
  return file;
}

function presignResolving(signedUrl: string) {
  return vi.fn<ArtifactCrawlDeps['presignAttachmentDownload']>().mockResolvedValue({ signedUrl });
}

function downloadResolving(size: number) {
  return vi.fn<ArtifactCrawlDeps['downloadFile']>().mockResolvedValue(downloaded(size));
}

const message = (parts: unknown[]) => ({ info: { id: 'message-1', role: 'assistant' }, parts });

const filePart = (id: string, url: string, extra: Record<string, unknown> = {}) => ({
  id,
  type: 'file',
  mime: 'text/plain',
  url,
  ...extra,
});

const toolPart = (id: string, attachments: unknown[], tool = 'read') => ({
  id,
  type: 'tool',
  tool,
  state: { status: 'completed', attachments },
});

const rowOf = (id: string, title: string | null): MirrorSessionRow => ({
  id,
  title,
  updatedAt: UPDATED_AT,
});

function sandboxUrlFor(index: number): string {
  const uuid = `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`;
  return `file:///tmp/attachments/session-1/user-1/${uuid}/file-${index}.png`;
}

describe('presignArtifactDownloads', () => {
  it('presigns unique sandbox refs synchronously in bounded chunks and reuses results', async () => {
    const count = MAX_PRESIGN_BATCH_SIZE + 1;
    const artifacts = Array.from({ length: count }, (_, index) => ({
      id: `f${index}`,
      mime: 'image/png',
      url: sandboxUrlFor(index),
    }));
    const pending: ((value: { signedUrl: string }) => void)[] = [];
    const presignAttachmentDownload = vi.fn(
      (_input: { filename: string; messageUuid: string }) =>
        new Promise<{ signedUrl: string }>(resolve => {
          pending.push(resolve);
        })
    );

    const result = presignArtifactDownloads(artifacts, { presignAttachmentDownload });
    expect(presignAttachmentDownload).toHaveBeenCalledTimes(MAX_PRESIGN_BATCH_SIZE);

    for (const resolve of pending.splice(0)) {
      resolve({ signedUrl: SIGNED_URL });
    }
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });
    const deps = await result;
    // The second chunk waits until a worker asks for a URL it holds.
    expect(presignAttachmentDownload).toHaveBeenCalledTimes(MAX_PRESIGN_BATCH_SIZE);

    const second = deps.presignAttachmentDownload({
      filename: `file-${MAX_PRESIGN_BATCH_SIZE}.png`,
      messageUuid: `00000000-0000-4000-8000-${String(count).padStart(12, '0')}`,
    });
    expect(presignAttachmentDownload).toHaveBeenCalledTimes(count);
    for (const resolve of pending.splice(0)) {
      resolve({ signedUrl: SIGNED_URL });
    }
    await expect(second).resolves.toEqual({ signedUrl: SIGNED_URL });

    expect(
      await deps.presignAttachmentDownload({
        filename: 'file-0.png',
        messageUuid: '00000000-0000-4000-8000-000000000001',
      })
    ).toEqual({ signedUrl: SIGNED_URL });
    expect(presignAttachmentDownload).toHaveBeenCalledTimes(count);
  });

  it('refreshes a cached signed URL whose server-reported expiry has lapsed', async () => {
    const artifacts = [{ id: 'f0', mime: 'image/png', url: sandboxUrlFor(0) }];
    const expired = new Date(Date.now() - 60_000).toISOString();
    const future = new Date(Date.now() + 900_000).toISOString();
    const presignAttachmentDownload = vi
      .fn<ArtifactCrawlDeps['presignAttachmentDownload']>()
      .mockResolvedValueOnce({ expiresAt: expired, signedUrl: SIGNED_URL })
      .mockResolvedValueOnce({ expiresAt: future, signedUrl: `${SIGNED_URL}&fresh=1` });

    const deps = await presignArtifactDownloads(artifacts, { presignAttachmentDownload });

    await expect(
      deps.presignAttachmentDownload({
        filename: 'file-0.png',
        messageUuid: '00000000-0000-4000-8000-000000000001',
      })
    ).resolves.toEqual({ expiresAt: future, signedUrl: `${SIGNED_URL}&fresh=1` });
    // A fresh expiry is reused rather than refreshed again.
    await expect(
      deps.presignAttachmentDownload({
        filename: 'file-0.png',
        messageUuid: '00000000-0000-4000-8000-000000000001',
      })
    ).resolves.toEqual({ expiresAt: future, signedUrl: `${SIGNED_URL}&fresh=1` });
    expect(presignAttachmentDownload).toHaveBeenCalledTimes(2);
  });

  it('does not refresh an expired cached URL after the run fence trips', async () => {
    const artifacts = [{ id: 'f0', mime: 'image/png', url: sandboxUrlFor(0) }];
    const expired = new Date(Date.now() - 60_000).toISOString();
    const presignAttachmentDownload = vi
      .fn<ArtifactCrawlDeps['presignAttachmentDownload']>()
      .mockResolvedValue({ expiresAt: expired, signedUrl: SIGNED_URL });
    let current = true;
    const deps = await presignArtifactDownloads(
      artifacts,
      { presignAttachmentDownload },
      { shouldContinue: () => current }
    );

    current = false;
    await expect(
      deps.presignAttachmentDownload({
        filename: 'file-0.png',
        messageUuid: '00000000-0000-4000-8000-000000000001',
      })
    ).rejects.toThrow('Artifact presign aborted');
    expect(presignAttachmentDownload).toHaveBeenCalledTimes(1);
  });

  it('does not presign an uncached URL after the run fence trips', async () => {
    const artifacts = [{ id: 'f0', mime: 'image/png', url: sandboxUrlFor(0) }];
    const presignAttachmentDownload = vi
      .fn<ArtifactCrawlDeps['presignAttachmentDownload']>()
      .mockResolvedValue({ signedUrl: SIGNED_URL });
    let current = true;
    const deps = await presignArtifactDownloads(
      artifacts,
      { presignAttachmentDownload },
      { shouldContinue: () => current }
    );

    current = false;
    await expect(
      deps.presignAttachmentDownload({
        filename: 'other.png',
        messageUuid: '00000000-0000-4000-8000-000000000002',
      })
    ).rejects.toThrow('Artifact presign aborted');
    expect(presignAttachmentDownload).toHaveBeenCalledTimes(1);
  });

  it('rejects a presign whose outcome settles after the run fence trips', async () => {
    const artifacts = [{ id: 'f0', mime: 'image/png', url: sandboxUrlFor(0) }];
    const deferred: { settle?: (value: { signedUrl: string }) => void } = {};
    const presignAttachmentDownload = vi.fn(
      (_input: { filename: string; messageUuid: string }) =>
        new Promise<{ signedUrl: string }>(resolve => {
          deferred.settle = resolve;
        })
    );
    let current = true;
    const result = presignArtifactDownloads(
      artifacts,
      { presignAttachmentDownload },
      { shouldContinue: () => current }
    );
    expect(presignAttachmentDownload).toHaveBeenCalledTimes(1);
    const pending = (async () => {
      const deps = await result;
      return deps.presignAttachmentDownload({
        filename: 'file-0.png',
        messageUuid: '00000000-0000-4000-8000-000000000001',
      });
    })();
    current = false;
    deferred.settle?.({ signedUrl: SIGNED_URL });

    await expect(pending).rejects.toThrow('Artifact presign aborted');
  });

  it('stops starting later presign chunks when the run fence trips', async () => {
    const count = MAX_PRESIGN_BATCH_SIZE + 1;
    const artifacts = Array.from({ length: count }, (_, index) => ({
      id: `f${index}`,
      mime: 'image/png',
      url: sandboxUrlFor(index),
    }));
    const pending: ((value: { signedUrl: string }) => void)[] = [];
    const presignAttachmentDownload = vi.fn(
      (_input: { filename: string; messageUuid: string }) =>
        new Promise<{ signedUrl: string }>(resolve => {
          pending.push(resolve);
        })
    );
    let current = true;

    const result = presignArtifactDownloads(
      artifacts,
      { presignAttachmentDownload },
      { shouldContinue: () => current }
    );
    expect(presignAttachmentDownload).toHaveBeenCalledTimes(MAX_PRESIGN_BATCH_SIZE);
    for (const resolve of pending.splice(0)) {
      resolve({ signedUrl: SIGNED_URL });
    }
    const deps = await result;

    current = false;
    await expect(
      deps.presignAttachmentDownload({
        filename: `file-${MAX_PRESIGN_BATCH_SIZE}.png`,
        messageUuid: `00000000-0000-4000-8000-${String(count).padStart(12, '0')}`,
      })
    ).rejects.toThrow('Artifact presign aborted');
    expect(presignAttachmentDownload).toHaveBeenCalledTimes(MAX_PRESIGN_BATCH_SIZE);
  });

  it('returns the same deps object when no sandbox refs need presigning', async () => {
    const deps = { presignAttachmentDownload: presignResolving(SIGNED_URL) };
    const artifacts = [
      { id: 'direct', mime: 'text/plain', url: ALLOWED_URL },
      { id: 'data', mime: 'text/plain', url: DATA_URL },
    ];

    expect(await presignArtifactDownloads(artifacts, deps)).toBe(deps);
    expect(deps.presignAttachmentDownload).not.toHaveBeenCalled();
  });
});

beforeEach(() => {
  vi.clearAllMocks();
  probeFetch.mockReset();
  vi.stubGlobal('fetch', probeFetch);
  fakeFs.reset();
});

afterEach(() => vi.unstubAllGlobals());

describe('extractSessionArtifacts', () => {
  it('takes file parts and tool attachments, and skips what the live sink skips', () => {
    const messages = [
      {
        info: { id: 'message-1' },
        parts: [
          filePart('file-1', 'https://x/q1.pdf', { mime: 'application/pdf', filename: 'q1.pdf' }),
          filePart('file-2', ''),
          { id: 'text-1', type: 'text', text: 'hello' },
          toolPart('tool-1', [
            { mime: 'image/png', url: DATA_URL },
            { mime: 'application/pdf', url: 'https://x/skipped.pdf' },
            { mime: 'image/png', url: '' },
          ]),
          toolPart(
            'tool-2',
            [
              { mime: 'application/pdf', filename: 'report.pdf', url: 'https://x/report.pdf' },
              { mime: 'text/csv', url: 'https://x/rows.csv' },
            ],
            'send_file'
          ),
          {
            id: 'tool-3',
            type: 'tool',
            tool: 'read',
            state: { status: 'running', attachments: [{ mime: 'image/png', url: DATA_URL }] },
          },
        ],
      },
      { info: { id: 'message-2' } },
    ];

    expect(extractSessionArtifacts(messages)).toEqual([
      { id: 'file-1', mime: 'application/pdf', filename: 'q1.pdf', url: 'https://x/q1.pdf' },
      { id: 'tool-1', mime: 'image/png', url: DATA_URL },
      {
        id: 'tool-2',
        mime: 'application/pdf',
        filename: 'report.pdf',
        url: 'https://x/report.pdf',
      },
      { id: 'tool-2-1', mime: 'text/csv', url: 'https://x/rows.csv' },
    ]);
  });

  it('reads no parts at all as no artifacts', () => {
    expect(extractSessionArtifacts([message([]), message([])])).toEqual([]);
  });
});

describe('materializeArtifact', () => {
  it('presigns a sandbox reference and mirrors a URL on the storage origin', async () => {
    const { file } = target();
    const presignAttachmentDownload = presignResolving(SIGNED_URL);
    const downloadFile = downloadResolving(42);

    const sandboxed = await materializeArtifact(
      { id: 'file-1', mime: 'image/png', filename: 'shot.png', url: SANDBOX_URL },
      file,
      { downloadFile, presignAttachmentDownload }
    );

    expect(presignAttachmentDownload).toHaveBeenCalledWith({
      messageUuid: UUID,
      filename: 'shot.png',
    });
    expect(downloadFile).toHaveBeenCalledWith(SIGNED_URL, file);
    expect(sandboxed).toEqual({ ok: true, size: 42 });

    const direct = await materializeArtifact(
      { id: 'file-2', mime: 'text/plain', url: ALLOWED_URL },
      file,
      { downloadFile, presignAttachmentDownload }
    );

    expect(presignAttachmentDownload).toHaveBeenCalledTimes(1);
    expect(downloadFile).toHaveBeenLastCalledWith(ALLOWED_URL, file);
    expect(direct).toEqual({ ok: true, size: 42 });
  });

  it('decodes a data: URL straight into the target', async () => {
    const { file, tracked } = target();
    const presignAttachmentDownload = vi.fn<ArtifactCrawlDeps['presignAttachmentDownload']>();
    const downloadFile = vi.fn<ArtifactCrawlDeps['downloadFile']>();

    const result = await materializeArtifact(
      { id: 'file-1', mime: 'image/png', url: DATA_URL },
      file,
      { downloadFile, presignAttachmentDownload }
    );

    expect(tracked.writes).toEqual([{ content: 'QUJD', encoding: 'base64' }]);
    expect(presignAttachmentDownload).not.toHaveBeenCalled();
    expect(downloadFile).not.toHaveBeenCalled();
    expect(result).toEqual({ ok: true, size: 3 });
  });

  it('reports a failed download, a failed presign, and a local path without throwing', async () => {
    const offline = vi
      .fn<ArtifactCrawlDeps['downloadFile']>()
      .mockRejectedValue(new Error('offline'));
    const noAuth = vi
      .fn<ArtifactCrawlDeps['presignAttachmentDownload']>()
      .mockRejectedValue(new Error('no auth'));

    await expect(
      materializeArtifact({ id: 'file-1', mime: 'text/plain', url: ALLOWED_URL }, new File(), {
        downloadFile: offline,
      })
    ).resolves.toEqual({ ok: false, reason: { kind: 'temporary', status: null } });

    await expect(
      materializeArtifact({ id: 'file-1', mime: 'image/png', url: SANDBOX_URL }, new File(), {
        presignAttachmentDownload: noAuth,
      })
    ).resolves.toEqual({ ok: false, reason: { kind: 'temporary', status: null } });

    await expect(
      materializeArtifact(
        { id: 'file-1', mime: 'text/plain', url: 'file:///etc/passwd' },
        new File()
      )
    ).resolves.toEqual({ ok: false, reason: { cause: 'missing', kind: 'terminal', status: null } });
  });

  it('drops a download larger than the byte cap when no length was declared', async () => {
    const { file, tracked } = target();
    const downloadFile = downloadResolving(MAX_ARTIFACT_BYTES + 1);

    const result = await materializeArtifact(
      { id: 'file-1', mime: 'text/plain', url: ALLOWED_URL },
      file,
      { downloadFile }
    );

    expect(result).toEqual({
      ok: false,
      reason: { cause: 'too-large', kind: 'terminal', status: null },
    });
    expect(tracked.deleted).toBe(true);
  });

  it('downloads a presigned artifact in one GET without a Range probe', async () => {
    probeFetch.mockResolvedValue(new Response('hello', { status: 200 }));
    const { file, tracked } = target();

    expect(
      await materializeArtifact({ id: 'f1', mime: 'image/png', url: SANDBOX_URL }, file, {
        presignAttachmentDownload: presignResolving(SIGNED_URL),
      })
    ).toEqual({ ok: true, size: 5 });
    expect(probeFetch).toHaveBeenCalledTimes(1);
    expect(probeFetch).toHaveBeenCalledWith(SIGNED_URL, {
      method: 'GET',
      redirect: 'manual',
      signal: expect.any(AbortSignal),
    });
    expect(probeFetch.mock.calls[0]?.[1]?.headers).toBeUndefined();
    expect(tracked.created).toBe(true);
    expect(tracked.streamed).toBe(5);
    expect(tracked.deleted).toBe(false);
  });

  it('rejects a stream that overflows the cap without writing the extra chunk', async () => {
    let cancelled = false;
    const downloadSignals: AbortSignal[] = [];
    // A live oversized body still has bytes queued when the cap is crossed, so
    // only cancelling the reader ends it; a stream that ends itself would make
    // the cancel observation vacuous.
    const chunks = [new Uint8Array(MAX_ARTIFACT_BYTES), new Uint8Array(1), new Uint8Array(1)];
    let index = 0;
    probeFetch.mockImplementation(async (_url, init) => {
      if (init?.headers !== undefined) {
        return new Response(null, { status: 200 });
      }
      if (init?.signal) {
        downloadSignals.push(init.signal);
      }
      return new Response(
        new ReadableStream<Uint8Array>({
          pull: controller => {
            const chunk = chunks[index];
            index += 1;
            if (chunk) {
              controller.enqueue(chunk);
            } else {
              controller.close();
            }
          },
          cancel: () => {
            cancelled = true;
          },
        }),
        { status: 200 }
      );
    });
    const { file, tracked } = target();

    await expect(
      materializeArtifact({ id: 'f1', mime: 'text/plain', url: ALLOWED_URL }, file)
    ).resolves.toEqual({
      ok: false,
      reason: { cause: 'too-large', kind: 'terminal', status: null },
    });
    expect(tracked.streamed).toBe(MAX_ARTIFACT_BYTES);
    expect(tracked.size).toBe(MAX_ARTIFACT_BYTES);
    expect(tracked.deleted).toBe(true);
    expect(tracked.aborted).toBe(true);
    expect(cancelled).toBe(true);
    expect(downloadSignals[0]?.aborted).toBe(true);
  });

  it('streams a multi-chunk artifact of exactly the cap', async () => {
    let cancelled = false;
    const downloadSignals: AbortSignal[] = [];
    const chunks = [new Uint8Array(MAX_ARTIFACT_BYTES - 1), new Uint8Array(1)];
    let index = 0;
    probeFetch.mockImplementation(async (_url, init) => {
      if (init?.headers !== undefined) {
        return new Response('x', {
          status: 206,
          headers: {
            'content-length': '1',
            'content-range': `bytes 0-0/${MAX_ARTIFACT_BYTES}`,
          },
        });
      }
      if (init?.signal) {
        downloadSignals.push(init.signal);
      }
      return new Response(
        new ReadableStream<Uint8Array>({
          pull: controller => {
            const chunk = chunks[index];
            index += 1;
            if (chunk) {
              controller.enqueue(chunk);
            } else {
              controller.close();
            }
          },
          cancel: () => {
            cancelled = true;
          },
        }),
        { status: 200, headers: { 'content-length': String(MAX_ARTIFACT_BYTES) } }
      );
    });
    const { file, tracked } = target();

    await expect(
      materializeArtifact({ id: 'f1', mime: 'text/plain', url: ALLOWED_URL }, file)
    ).resolves.toEqual({ ok: true, size: MAX_ARTIFACT_BYTES });
    expect(tracked.created).toBe(true);
    expect(tracked.streamed).toBe(MAX_ARTIFACT_BYTES);
    expect(tracked.deleted).toBe(false);
    expect(tracked.aborted).toBe(false);
    expect(cancelled).toBe(false);
    expect(downloadSignals[0]?.aborted).toBe(false);
  });

  it('rejects an oversized GET Content-Length before creating the target', async () => {
    let cancelled = false;
    const downloadSignals: AbortSignal[] = [];
    probeFetch.mockImplementation(async (_url, init) => {
      if (init?.headers !== undefined) {
        return new Response(null, { status: 200 });
      }
      if (init?.signal) {
        downloadSignals.push(init.signal);
      }
      return new Response(
        new ReadableStream<Uint8Array>({
          pull: controller => {
            controller.enqueue(new Uint8Array(1));
            controller.close();
          },
          cancel: () => {
            cancelled = true;
          },
        }),
        { status: 200, headers: { 'content-length': String(MAX_ARTIFACT_BYTES + 1) } }
      );
    });
    const { file, tracked } = target();

    await expect(
      materializeArtifact({ id: 'f1', mime: 'text/plain', url: ALLOWED_URL }, file)
    ).resolves.toEqual({
      ok: false,
      reason: { cause: 'too-large', kind: 'terminal', status: null },
    });
    expect(tracked.created).toBe(false);
    expect(tracked.streamed).toBe(0);
    expect(tracked.writes).toEqual([]);
    expect(cancelled).toBe(true);
    expect(downloadSignals[0]?.aborted).toBe(true);
  });

  it('keeps the post-download cap for an injected oversized download', async () => {
    const { file, tracked } = target();
    const downloadFile = downloadResolving(MAX_ARTIFACT_BYTES + 1);

    expect(
      await materializeArtifact({ id: 'f1', mime: 'text/plain', url: ALLOWED_URL }, file, {
        downloadFile,
      })
    ).toEqual({ ok: false, reason: { cause: 'too-large', kind: 'terminal', status: null } });
    expect(downloadFile).toHaveBeenCalledOnce();
    expect(probeFetch).not.toHaveBeenCalled();
    expect(tracked.deleted).toBe(true);
  });

  it('downloads an empty artifact with one GET', async () => {
    probeFetch.mockResolvedValue(new Response(new Blob([]).stream(), { status: 200 }));
    expect(
      await materializeArtifact({ id: 'f1', mime: 'text/plain', url: ALLOWED_URL }, new File())
    ).toEqual({ ok: true, size: 0 });
    expect(probeFetch).toHaveBeenCalledTimes(1);
    expect(probeFetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
  });

  it.each<[string, string]>([
    ['a cleartext URL', `http://${R2_ACCOUNT}.r2.cloudflarestorage.com/attachments/f1.bin`],
    ['a third-party https URL', 'https://outside.example/f1.bin'],
    ['a userinfo URL', `https://user:pw@${R2_ACCOUNT}.r2.cloudflarestorage.com/f1.bin`],
    ['a non-default port', `https://${R2_ACCOUNT}.r2.cloudflarestorage.com:8443/f1.bin`],
    ['an account-shaped but unlisted host', 'https://0123.r2.cloudflarestorage.com/f1.bin'],
    ['a third-party R2 account', THIRD_PARTY_R2_URL],
    ['a lookalike suffix', `https://${R2_ACCOUNT}.r2.cloudflarestorage.com.outside.example/f1.bin`],
    ['a loopback URL', 'http://127.0.0.1:3000/local.png'],
    ['a LAN URL', 'http://192.168.1.10/local.png'],
    ['a link-local URL', 'http://169.254.169.254/latest/meta-data/'],
  ])('reports %s as a terminal miss without issuing any request', async (_case, url) => {
    const { file, tracked } = target();
    const downloadFile = vi.fn<ArtifactCrawlDeps['downloadFile']>();

    await expect(
      materializeArtifact({ id: 'f1', mime: 'text/plain', url }, file, { downloadFile })
    ).resolves.toEqual({ ok: false, reason: { cause: 'missing', kind: 'terminal', status: null } });

    expect(probeFetch).not.toHaveBeenCalled();
    expect(downloadFile).not.toHaveBeenCalled();
    expect(tracked.created).toBe(false);
    expect(tracked.streamed).toBe(0);
    expect(tracked.writes).toEqual([]);
  });

  it('follows a redirect that stays on the storage origin', async () => {
    const redirected = `https://${R2_ACCOUNT}.r2.cloudflarestorage.com/attachments/real.bin`;
    probeFetch.mockImplementation(async url => {
      if (url === ALLOWED_URL) {
        return new Response(null, { status: 302, headers: { location: '/attachments/real.bin' } });
      }
      if (url === redirected) {
        return new Response('hello', { status: 200 });
      }
      throw new Error(`unexpected fetch ${typeof url === 'string' ? url : 'request'}`);
    });
    const { file, tracked } = target();

    expect(
      await materializeArtifact({ id: 'f1', mime: 'text/plain', url: ALLOWED_URL }, file)
    ).toEqual({ ok: true, size: 5 });
    expect(probeFetch.mock.calls.map(call => call[0])).toEqual([ALLOWED_URL, redirected]);
    expect(tracked.streamed).toBe(5);
  });

  it('follows an allowed redirect when releasing its body rejects', async () => {
    const redirected = `https://${R2_ACCOUNT}.r2.cloudflarestorage.com/attachments/real.bin`;
    probeFetch.mockImplementation(async url => {
      if (url === ALLOWED_URL) {
        return new Response(
          new ReadableStream<Uint8Array>({
            cancel: () => Promise.reject(new Error('stream closed')),
          }),
          { status: 302, headers: { location: '/attachments/real.bin' } }
        );
      }
      if (url === redirected) {
        return new Response('hello', { status: 200 });
      }
      throw new Error(`unexpected fetch ${typeof url === 'string' ? url : 'request'}`);
    });
    const { file, tracked } = target();

    expect(
      await materializeArtifact({ id: 'f1', mime: 'text/plain', url: ALLOWED_URL }, file)
    ).toEqual({ ok: true, size: 5 });
    expect(probeFetch.mock.calls.map(call => call[0])).toEqual([ALLOWED_URL, redirected]);
    expect(tracked.streamed).toBe(5);
  });

  it('resolves a relative redirect against the request path', async () => {
    // The served URL is `/attachments/f1.bin`, so `real.bin` names its sibling
    // under `/attachments/`, not the origin root.
    const redirected = `https://${R2_ACCOUNT}.r2.cloudflarestorage.com/attachments/real.bin`;
    probeFetch.mockImplementation(async url => {
      if (url === ALLOWED_URL) {
        return new Response(null, { status: 302, headers: { location: 'real.bin' } });
      }
      if (url === redirected) {
        return new Response('hello', { status: 200 });
      }
      throw new Error(`unexpected fetch ${typeof url === 'string' ? url : 'request'}`);
    });
    const { file } = target();

    expect(
      await materializeArtifact({ id: 'f1', mime: 'text/plain', url: ALLOWED_URL }, file)
    ).toEqual({ ok: true, size: 5 });
    expect(probeFetch.mock.calls.map(call => call[0])).toEqual([ALLOWED_URL, redirected]);
  });

  it('keeps a dot segment of a relative redirect below the origin root', async () => {
    const redirected = `https://${R2_ACCOUNT}.r2.cloudflarestorage.com/real.bin`;
    probeFetch.mockImplementation(async url => {
      if (url === ALLOWED_URL) {
        return new Response(null, { status: 302, headers: { location: '../../real.bin' } });
      }
      if (url === redirected) {
        return new Response('hello', { status: 200 });
      }
      throw new Error(`unexpected fetch ${typeof url === 'string' ? url : 'request'}`);
    });
    const { file } = target();

    expect(
      await materializeArtifact({ id: 'f1', mime: 'text/plain', url: ALLOWED_URL }, file)
    ).toEqual({ ok: true, size: 5 });
    expect(probeFetch.mock.calls.map(call => call[0])).toEqual([ALLOWED_URL, redirected]);
  });

  it('releases the body of a status it does not keep', async () => {
    let cancelled = false;
    probeFetch.mockImplementation(async (url, init) => {
      if (init?.headers !== undefined) {
        return new Response('x', {
          status: 206,
          headers: { 'content-length': '1', 'content-range': 'bytes 0-0/5' },
        });
      }
      if (url !== ALLOWED_URL) {
        throw new Error(`unexpected fetch ${typeof url === 'string' ? url : 'request'}`);
      }
      return new Response(
        new ReadableStream({
          cancel: () => {
            cancelled = true;
          },
        }),
        { status: 500 }
      );
    });
    const { file, tracked } = target();

    await expect(
      materializeArtifact({ id: 'f1', mime: 'text/plain', url: ALLOWED_URL }, file)
    ).resolves.toEqual({ ok: false, reason: { kind: 'temporary', status: 500 } });
    expect(cancelled).toBe(true);
    expect(tracked.created).toBe(false);
  });

  it('releases the body when the target cannot be created', async () => {
    let cancelled = false;
    probeFetch.mockImplementation(async (url, init) => {
      if (init?.headers !== undefined) {
        return new Response('x', {
          status: 206,
          headers: { 'content-length': '1', 'content-range': 'bytes 0-0/5' },
        });
      }
      if (url !== ALLOWED_URL) {
        throw new Error(`unexpected fetch ${typeof url === 'string' ? url : 'request'}`);
      }
      return new Response(
        new ReadableStream({
          cancel: () => {
            cancelled = true;
          },
        }),
        { status: 200 }
      );
    });
    const { file, tracked } = target();
    fakeFs.failCreate = true;

    await expect(
      materializeArtifact({ id: 'f1', mime: 'text/plain', url: ALLOWED_URL }, file)
    ).resolves.toEqual({ ok: false, reason: { kind: 'temporary', status: null } });
    expect(cancelled).toBe(true);
    expect(tracked.streamed).toBe(0);
  });

  it.each<[string, string]>([
    ['cleartext link-local', 'http://169.254.169.254/latest/meta-data/'],
    ['an outside origin', 'https://outside.example/collect.png'],
    ['a scheme-relative reference', '//outside.example/collect.png'],
    ['a local file', 'file:///etc/passwd'],
    ['userinfo on the storage host', `https://user:pw@${R2_ACCOUNT}.r2.cloudflarestorage.com/x`],
    ['a third-party R2 account', THIRD_PARTY_R2_URL],
    [
      'a scheme-relative third-party R2 account',
      `//${'0123'.repeat(8)}.r2.cloudflarestorage.com/x`,
    ],
  ])('follows no redirect to %s and writes no file', async (_case, location) => {
    probeFetch.mockImplementation(async url =>
      url === ALLOWED_URL
        ? new Response(null, { status: 302, headers: { location } })
        : new Response('leaked', { status: 200 })
    );
    const { file, tracked } = target();

    await expect(
      materializeArtifact({ id: 'f1', mime: 'text/plain', url: ALLOWED_URL }, file)
    ).resolves.toEqual({ ok: false, reason: { cause: 'missing', kind: 'terminal', status: null } });
    // The hop is never followed: no request leaves the allowed origin.
    expect(probeFetch.mock.calls.every(call => call[0] === ALLOWED_URL)).toBe(true);
    expect(tracked.created).toBe(false);
    expect(tracked.streamed).toBe(0);
    expect(tracked.writes).toEqual([]);
  });

  it('stops a redirect loop instead of following it forever', async () => {
    probeFetch.mockResolvedValue(
      new Response(null, { status: 307, headers: { location: ALLOWED_URL } })
    );
    const { file, tracked } = target();

    await expect(
      materializeArtifact({ id: 'f1', mime: 'text/plain', url: ALLOWED_URL }, file)
    ).resolves.toEqual({ ok: false, reason: { cause: 'missing', kind: 'terminal', status: null } });
    expect(probeFetch.mock.calls.length).toBeLessThanOrEqual(12);
    expect(tracked.created).toBe(false);
  });

  it('stops a body that grows past the size cap without declaring a length', async () => {
    const chunk = new Uint8Array(1024 * 1024);
    probeFetch.mockImplementation(async (_url, init) =>
      init?.headers === undefined
        ? new Response(
            new ReadableStream<Uint8Array>({
              pull: controller => {
                controller.enqueue(chunk);
              },
            }),
            { status: 200 }
          )
        : new Response(null, { status: 200 })
    );
    const { file, tracked } = target();

    await expect(
      materializeArtifact({ id: 'f1', mime: 'text/plain', url: ALLOWED_URL }, file)
    ).resolves.toEqual({
      ok: false,
      reason: { cause: 'too-large', kind: 'terminal', status: null },
    });
    expect(tracked.streamed).toBeLessThanOrEqual(MAX_ARTIFACT_BYTES);
    expect(tracked.aborted).toBe(true);
  });

  it('gives up on a body that never completes, and leaves no bytes behind', async () => {
    vi.useFakeTimers();
    try {
      const downloadSignals: AbortSignal[] = [];
      let cancelled = false;
      probeFetch.mockImplementation(async (_url, init) => {
        if (init?.headers !== undefined) {
          return new Response('x', {
            status: 206,
            headers: { 'content-length': '1', 'content-range': 'bytes 0-0/5' },
          });
        }
        if (init?.signal) {
          downloadSignals.push(init.signal);
        }
        return new Response(
          new ReadableStream<Uint8Array>({
            // The read a stalled transfer represents: the stream never delivers
            // another chunk and never closes.
            pull: () => Promise.withResolvers<undefined>().promise,
            cancel: () => {
              cancelled = true;
            },
          }),
          { status: 200 }
        );
      });
      const { file, tracked } = target();

      const result = materializeArtifact({ id: 'f1', mime: 'text/plain', url: ALLOWED_URL }, file);
      // The transfer is under way, and its signal is not aborted yet.
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);
      expect(downloadSignals).toHaveLength(1);
      expect(downloadSignals[0]?.aborted).toBe(false);

      // The stalled body now reaches the deadline.
      await vi.advanceTimersByTimeAsync(ARTIFACT_DOWNLOAD_TIMEOUT_MS);

      // A transfer with no status to report says nothing about the artifact, so
      // the next run retries it.
      await expect(result).resolves.toEqual({
        ok: false,
        reason: { kind: 'temporary', status: null },
      });
      expect(downloadSignals[0]?.aborted).toBe(true);
      expect(tracked.deleted).toBe(true);
      expect(tracked.streamed).toBe(0);
      expect(tracked.writes).toEqual([]);
      // A transfer that stalls until the deadline must release both ends: the
      // destination's writer (the file handle) and the body it was reading.
      expect(tracked.aborted).toBe(true);
      expect(cancelled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps abort-listener registrations bounded across chunks and removes them on completion', async () => {
    type AbortSignalPrototype = {
      // eslint-disable-next-line max-params -- mirrors the DOM signature it replaces
      addEventListener: (
        this: AbortSignal,
        type: string,
        listener: EventListenerOrEventListenerObject | null,
        options?: boolean | AddEventListenerOptions
      ) => void;
      // eslint-disable-next-line max-params -- mirrors the DOM signature it replaces
      removeEventListener: (
        this: AbortSignal,
        type: string,
        listener: EventListenerOrEventListenerObject | null,
        options?: boolean | EventListenerOptions
      ) => void;
    };
    const prototype = AbortSignal.prototype as unknown as AbortSignalPrototype;
    const originalAdd = prototype.addEventListener;
    const originalRemove = prototype.removeEventListener;
    let added = 0;
    let removed = 0;
    const active = new Set<unknown>();
    prototype.addEventListener = function patchedAddEventListener(type, listener, options) {
      if (type === 'abort') {
        added += 1;
        active.add(listener);
      }
      originalAdd.call(this, type, listener, options);
    };
    prototype.removeEventListener = function patchedRemoveEventListener(type, listener, options) {
      if (type === 'abort') {
        removed += 1;
        active.delete(listener);
      }
      originalRemove.call(this, type, listener, options);
    };

    try {
      const counts: { added: number; active: number; removed: number }[] = [];
      for (const chunkCount of [8, 256]) {
        added = 0;
        removed = 0;
        active.clear();
        const chunk = new Uint8Array(4);
        let index = 0;
        probeFetch.mockImplementation(
          async () =>
            new Response(
              new ReadableStream<Uint8Array>({
                pull: controller => {
                  if (index < chunkCount) {
                    index += 1;
                    controller.enqueue(chunk);
                  } else {
                    controller.close();
                  }
                },
              }),
              { status: 200 }
            )
        );
        const { file, tracked } = target();

        // eslint-disable-next-line no-await-in-loop -- each run resets the registration counters
        await expect(
          materializeArtifact({ id: 'f1', mime: 'text/plain', url: ALLOWED_URL }, file)
        ).resolves.toEqual({ ok: true, size: chunkCount * 4 });
        expect(tracked.streamed).toBe(chunkCount * 4);
        counts.push({ added, active: active.size, removed });
      }

      // The registration count is the same for a short and a long transfer:
      // work proportional to the chunk count would grow with the second.
      const [short, long] = counts;
      if (short === undefined) {
        throw new Error('missing registration count');
      }
      expect(short).toEqual(long);
      expect(short.added).toBeLessThanOrEqual(4);
      expect(short.removed).toBe(short.added);
      expect(short.active).toBe(0);
    } finally {
      prototype.addEventListener = originalAdd;
      prototype.removeEventListener = originalRemove;
    }
  });

  it('drops a read that settles after the deadline without writing or closing', async () => {
    vi.useFakeTimers();
    try {
      const gate = Promise.withResolvers<undefined>();
      const downloadSignals: AbortSignal[] = [];
      probeFetch.mockImplementation(async (_url, init) => {
        if (init?.signal) {
          downloadSignals.push(init.signal);
        }
        return new Response(
          new ReadableStream<Uint8Array>({
            pull: async controller => {
              await gate.promise;
              controller.enqueue(new Uint8Array(4));
              controller.close();
            },
          }),
          { status: 200 }
        );
      });
      const { file, tracked } = target();

      const result = materializeArtifact({ id: 'f1', mime: 'text/plain', url: ALLOWED_URL }, file);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(ARTIFACT_DOWNLOAD_TIMEOUT_MS);

      await expect(result).resolves.toEqual({
        ok: false,
        reason: { kind: 'temporary', status: null },
      });
      expect(downloadSignals[0]?.aborted).toBe(true);
      expect(tracked.deleted).toBe(true);

      // Let the abandoned read settle after the transfer already failed. It
      // must not reach the destination writer or close it.
      gate.resolve(undefined);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);
      expect(tracked.writeCalls).toBe(0);
      expect(tracked.closeCalls).toBe(0);
      expect(tracked.streamed).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('times out a stalled write and ignores its late settlement', async () => {
    vi.useFakeTimers();
    try {
      const gate = Promise.withResolvers<undefined>();
      fakeFs.writeGate = gate.promise;
      probeFetch.mockImplementation(
        async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              pull: controller => {
                controller.enqueue(new Uint8Array(4));
                controller.close();
              },
            }),
            { status: 200 }
          )
      );
      const { file, tracked } = target();

      const result = materializeArtifact({ id: 'f1', mime: 'text/plain', url: ALLOWED_URL }, file);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);
      expect(tracked.writeCalls).toBe(1);

      await vi.advanceTimersByTimeAsync(ARTIFACT_DOWNLOAD_TIMEOUT_MS);
      await expect(result).resolves.toEqual({
        ok: false,
        reason: { kind: 'temporary', status: null },
      });
      expect(tracked.deleted).toBe(true);
      expect(tracked.closeCalls).toBe(0);

      gate.resolve(undefined);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);
      expect(tracked.writeCalls).toBe(1);
      expect(tracked.closeCalls).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('times out a stalled close without waiting for it', async () => {
    vi.useFakeTimers();
    try {
      const gate = Promise.withResolvers<undefined>();
      fakeFs.closeGate = gate.promise;
      probeFetch.mockImplementation(
        async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              pull: controller => {
                controller.enqueue(new Uint8Array(4));
                controller.close();
              },
            }),
            { status: 200 }
          )
      );
      const { file, tracked } = target();

      const result = materializeArtifact({ id: 'f1', mime: 'text/plain', url: ALLOWED_URL }, file);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);
      expect(tracked.closeCalls).toBe(1);

      await vi.advanceTimersByTimeAsync(ARTIFACT_DOWNLOAD_TIMEOUT_MS);
      await expect(result).resolves.toEqual({
        ok: false,
        reason: { kind: 'temporary', status: null },
      });
      expect(tracked.deleted).toBe(true);
      expect(tracked.streamed).toBe(4);

      gate.resolve(undefined);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);
      expect(tracked.writeCalls).toBe(1);
      expect(tracked.closeCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('releases the transfer when a read fails after a chunk', async () => {
    let pulls = 0;
    probeFetch.mockImplementation(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull: controller => {
              pulls += 1;
              if (pulls === 1) {
                controller.enqueue(new Uint8Array(3));
                return;
              }
              throw new Error('read failed');
            },
          }),
          { status: 200 }
        )
    );
    const { file, tracked } = target();

    await expect(
      materializeArtifact({ id: 'f1', mime: 'text/plain', url: ALLOWED_URL }, file)
    ).resolves.toEqual({ ok: false, reason: { kind: 'temporary', status: null } });
    expect(tracked.streamed).toBe(3);
    expect(tracked.aborted).toBe(true);
    expect(tracked.deleted).toBe(true);
  });

  it('releases the body when a write fails', async () => {
    let cancelled = false;
    fakeFs.writeError = new Error('write failed');
    probeFetch.mockImplementation(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull: controller => {
              controller.enqueue(new Uint8Array(3));
            },
            cancel: () => {
              cancelled = true;
            },
          }),
          { status: 200 }
        )
    );
    const { file, tracked } = target();

    await expect(
      materializeArtifact({ id: 'f1', mime: 'text/plain', url: ALLOWED_URL }, file)
    ).resolves.toEqual({ ok: false, reason: { kind: 'temporary', status: null } });
    expect(tracked.writeCalls).toBe(1);
    expect(tracked.streamed).toBe(0);
    expect(tracked.deleted).toBe(true);
    expect(cancelled).toBe(true);
  });

  it.each([401, 403, 404, 410])(
    'reports a %s answer as a terminal miss and keeps no bytes',
    async status => {
      probeFetch.mockImplementation(async (_url, init) =>
        init?.headers === undefined
          ? new Response(null, { status })
          : new Response('x', {
              status: 206,
              headers: { 'content-length': '1', 'content-range': 'bytes 0-0/5' },
            })
      );
      const { file, tracked } = target();

      await expect(
        materializeArtifact({ id: 'f1', mime: 'text/plain', url: ALLOWED_URL }, file)
      ).resolves.toEqual({ ok: false, reason: { cause: 'missing', kind: 'terminal', status } });
      expect(tracked.created).toBe(false);
      expect(tracked.streamed).toBe(0);
      expect(tracked.writes).toEqual([]);
      expect(tracked.size).toBe(0);
    }
  );

  it.each([408, 429, 503])('reports a %s answer as a temporary failure', async status => {
    probeFetch.mockImplementation(async (_url, init) =>
      init?.headers === undefined
        ? new Response(null, { status })
        : new Response('x', {
            status: 206,
            headers: { 'content-length': '1', 'content-range': 'bytes 0-0/5' },
          })
    );
    const { file, tracked } = target();

    await expect(
      materializeArtifact({ id: 'f1', mime: 'text/plain', url: ALLOWED_URL }, file)
    ).resolves.toEqual({ ok: false, reason: { kind: 'temporary', status } });
    expect(tracked.created).toBe(false);
    expect(tracked.streamed).toBe(0);
  });

  it('reads a presign NOT_FOUND as a terminal miss', async () => {
    const presignAttachmentDownload = vi
      .fn<ArtifactCrawlDeps['presignAttachmentDownload']>()
      .mockRejectedValue(
        Object.assign(new Error('attachment missing'), { data: { code: 'NOT_FOUND' } })
      );
    const { file, tracked } = target();

    await expect(
      materializeArtifact(
        { id: 'f1', mime: 'image/png', filename: 'shot.png', url: SANDBOX_URL },
        file,
        {
          presignAttachmentDownload,
        }
      )
    ).resolves.toEqual({ ok: false, reason: { cause: 'missing', kind: 'terminal', status: null } });
    expect(presignAttachmentDownload).toHaveBeenCalledWith({
      messageUuid: UUID,
      filename: 'shot.png',
    });
    expect(tracked.writes).toEqual([]);
  });

  it.each<[string, Error]>([
    [
      'a server code other than NOT_FOUND',
      Object.assign(new Error('forbidden'), { data: { code: 'FORBIDDEN' } }),
    ],
    ['a bare transport error', new Error('offline')],
  ])('reads a presign rejection with %s as a temporary failure', async (_case, error) => {
    const presignAttachmentDownload = vi
      .fn<ArtifactCrawlDeps['presignAttachmentDownload']>()
      .mockRejectedValue(error);
    const { file } = target();

    await expect(
      materializeArtifact(
        { id: 'f1', mime: 'image/png', filename: 'shot.png', url: SANDBOX_URL },
        file,
        {
          presignAttachmentDownload,
        }
      )
    ).resolves.toEqual({ ok: false, reason: { kind: 'temporary', status: null } });
  });

  it('reads a data: URL whose payload cannot be decoded as a terminal miss', async () => {
    const { file, tracked } = target();
    const downloadFile = vi.fn<ArtifactCrawlDeps['downloadFile']>();

    await expect(
      materializeArtifact({ id: 'f1', mime: 'image/png', url: 'data:image/png,not-base64' }, file, {
        downloadFile,
      })
    ).resolves.toEqual({ ok: false, reason: { cause: 'missing', kind: 'terminal', status: null } });
    expect(tracked.writes).toEqual([]);
    expect(downloadFile).not.toHaveBeenCalled();
  });
});

describe('listSessionPage', () => {
  it('reads the 50-row page, passes nextCursor through, and forwards a cursor', async () => {
    const listSessions = vi
      .fn<ArtifactCrawlDeps['listSessions']>()
      .mockResolvedValueOnce({
        cliSessions: [{ session_id: 's1', title: 'First', updated_at: UPDATED_AT }],
        nextCursor: 'cursor-2',
      })
      .mockResolvedValueOnce({ cliSessions: [], nextCursor: null });

    const page = await listSessionPage({}, { listSessions });

    expect(listSessions).toHaveBeenCalledWith({
      limit: MIRROR_SESSION_LIMIT,
      orderBy: 'updated_at',
    });
    expect(MIRROR_SESSION_LIMIT).toBe(50);
    expect(page).toEqual({ nextCursor: 'cursor-2', sessions: [rowOf('s1', 'First')] });

    await listSessionPage({ cursor: 'cursor-2' }, { listSessions });

    expect(listSessions).toHaveBeenLastCalledWith({
      limit: MIRROR_SESSION_LIMIT,
      orderBy: 'updated_at',
      cursor: 'cursor-2',
    });
  });
});

describe('fetchSessionMessagesPage', () => {
  it('surfaces a typed failure instead of reading it as the end of a session', async () => {
    const messages = [message([filePart('file-1', 'https://x/a.txt')])];
    const getSessionMessagesPage = vi
      .fn<ArtifactCrawlDeps['getSessionMessagesPage']>()
      .mockResolvedValueOnce({ history: { messages, nextCursor: 'cursor-2' } })
      .mockResolvedValueOnce({ history: { kind: 'retryable_failure' } })
      .mockResolvedValueOnce({ history: null });

    await expect(
      fetchSessionMessagesPage({ sessionId: 's1' }, { getSessionMessagesPage })
    ).resolves.toEqual({ failure: null, messages, nextCursor: 'cursor-2' });
    expect(getSessionMessagesPage).toHaveBeenCalledWith({ session_id: 's1' });

    await expect(
      fetchSessionMessagesPage({ sessionId: 's1', cursor: 'cursor-1' }, { getSessionMessagesPage })
    ).resolves.toEqual({ failure: 'retryable', messages: [], nextCursor: 'cursor-1' });

    await expect(
      fetchSessionMessagesPage({ sessionId: 's1' }, { getSessionMessagesPage })
    ).resolves.toEqual({ failure: null, messages: [], nextCursor: null });
  });
});

describe('buildSessionArtifacts', () => {
  it('falls back to a generated title and records each materialized size', () => {
    const artifacts = new Map([
      [
        's1',
        [
          {
            id: 'file-1',
            mime: 'application/pdf',
            filename: 'reports/q1.pdf',
            size: 2048,
          },
        ],
      ],
    ]);

    expect(buildSessionArtifacts([rowOf('s1', null), rowOf('s2', 'Named')], artifacts)).toEqual([
      {
        id: 's1',
        title: 'Session s1',
        updatedAt: UPDATED_AT,
        files: [{ id: 'file-1', name: 'q1.pdf', mime: 'application/pdf', size: 2048 }],
      },
      { id: 's2', title: 'Named', updatedAt: UPDATED_AT, files: [] },
    ]);
  });

  it('hides the backend placeholder title behind the fallback label', () => {
    const sessions = buildSessionArtifacts(
      [
        rowOf('s1', 'New session - 2026-09-22T01:09:45.623Z'),
        rowOf('s2', 'Child session - 2026-09-22T01:09:45.623Z'),
      ],
      new Map()
    );

    expect(sessions.map(session => session.title)).toEqual(['Session s1', 'Session s2']);
  });

  it('disambiguates artifacts that share a filename within a session', () => {
    const artifacts = new Map([
      [
        's1',
        [
          { id: 'file-1', mime: 'application/pdf', filename: 'report.pdf', size: 1 },
          { id: 'file-2', mime: 'application/pdf', filename: 'report.pdf', size: 2 },
        ],
      ],
    ]);

    expect(buildSessionArtifacts([rowOf('s1', 'Named')], artifacts)).toEqual([
      {
        id: 's1',
        title: 'Named',
        updatedAt: UPDATED_AT,
        files: [
          { id: 'file-1', name: 'report.pdf', mime: 'application/pdf', size: 1 },
          { id: 'file-2', name: 'report (2).pdf', mime: 'application/pdf', size: 2 },
        ],
      },
    ]);
  });
});
