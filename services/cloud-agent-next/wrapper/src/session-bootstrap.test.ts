import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ensureAttachmentRoot, materializePromptAttachments } from './session-bootstrap';
import type {
  WrapperPromptRequest,
  WrapperSessionReadyRequest,
} from '../../src/shared/wrapper-bootstrap';
import { PNPM_STORE_DIR, PNPM_STORE_ENV_VAR } from '../../src/shared/runtime-environment.js';
import { isWrapperSessionReadyRequest } from '../../src/shared/wrapper-bootstrap.js';

function makeRequest(tmpDir: string, overrides: Partial<WrapperSessionReadyRequest> = {}) {
  const request: WrapperSessionReadyRequest = {
    agentSessionId: 'agent_12345678-1234-1234-1234-123456789abc',
    userId: 'user_test',
    sandboxId: 'usr-test',
    kiloSessionId: 'kilo_sess_1',
    workspace: {
      workspacePath: path.join(tmpDir, 'workspace'),
      sessionHome: path.join(tmpDir, 'home'),
      branchName: 'main',
      strictBranch: false,
      preferSnapshot: false,
    },
    repo: {
      kind: 'github',
      repo: 'acme/repo',
      token: 'gh-token',
      gitAuthor: { name: 'bot', email: 'bot@example.com' },
      refreshRemote: false,
    },
    materialized: {
      env: {
        KILOCODE_TOKEN: 'kilo-capability',
        [PNPM_STORE_ENV_VAR]: PNPM_STORE_DIR,
      },
      setupCommands: ['pnpm install'],
      runtimeSkills: [{ name: 'test-skill', rawMarkdown: '# Test Skill' }],
    },
    session: {
      ingestUrl: 'wss://worker.example.com/sessions/user_test/agent/ingest',
      workerAuthToken: 'wrapper-dispatch-ticket',
      wrapperRunId: 'wr_test',
      wrapperGeneration: 1,
      wrapperConnectionId: 'conn_test',
    },
  };
  return { ...request, ...overrides };
}

function asFetch(
  fn: (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch>
): typeof fetch {
  return Object.assign(fn, { preconnect: fetch.preconnect });
}

function makeByteStream(totalBytes: number): ReadableStream<Uint8Array> {
  const chunk = new Uint8Array(64 * 1024);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      let pushed = 0;
      while (pushed < totalBytes) {
        const remaining = totalBytes - pushed;
        if (remaining >= chunk.byteLength) {
          controller.enqueue(chunk);
          pushed += chunk.byteLength;
        } else {
          controller.enqueue(chunk.subarray(0, remaining));
          pushed += remaining;
        }
      }
      controller.close();
    },
  });
}

describe('materializePromptAttachments', () => {
  let tmpDir: string;
  let originalFetch: typeof fetch;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrapper-attachments-'));
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('appends downloaded attachments to existing prompt parts', async () => {
    const prompt: WrapperPromptRequest = {
      message: {
        id: 'msg_018f1e2d3c4bPartsAAAAAAA',
        parts: [{ type: 'text', text: 'Analyze this diagram' }],
        attachments: [
          {
            filename: 'diagram.png',
            mime: 'image/png',
            signedUrl: 'https://r2.example.com/diagram.png',
            localPath: path.join(tmpDir, 'diagram.png'),
          },
        ],
      },
      session: {
        ingestUrl: 'wss://worker.example.com/sessions/user/agent/ingest',
        workerAuthToken: 'token',
        wrapperRunId: 'wr_test',
        wrapperGeneration: 1,
        wrapperConnectionId: 'conn_test',
      },
    };

    const result = await materializePromptAttachments(prompt, {
      attachmentRoot: tmpDir,
      fetch: asFetch(async () => new Response('image-bytes', { status: 200 })),
    });

    expect(result.message.parts).toEqual([
      { type: 'text', text: 'Analyze this diagram' },
      {
        type: 'file',
        mime: 'image/png',
        url: `file://${path.join(tmpDir, 'diagram.png')}`,
        filename: 'diagram.png',
      },
    ]);
    expect(await fsp.readFile(path.join(tmpDir, 'diagram.png'), 'utf8')).toBe('image-bytes');
    expect(result.message.attachments).toBeUndefined();
  });

  it('writes attachment chunks asynchronously without blocking the event loop', async () => {
    const payload = 'async-attachment-body';
    const localPath = path.join(tmpDir, 'async.txt');
    const prompt: WrapperPromptRequest = {
      message: {
        id: 'msg_async_write',
        prompt: 'Read this',
        attachments: [
          {
            filename: 'async.txt',
            mime: 'text/plain',
            signedUrl: 'https://r2.example.com/async.txt',
            localPath,
          },
        ],
      },
      session: {
        ingestUrl: 'wss://worker.example.com/sessions/user/agent/ingest',
        workerAuthToken: 'token',
        wrapperRunId: 'wr_test',
        wrapperGeneration: 1,
        wrapperConnectionId: 'conn_test',
      },
    };

    let writeCalls = 0;
    let signalFirstWrite!: () => void;
    const firstWriteStarted = new Promise<void>(resolve => {
      signalFirstWrite = resolve;
    });
    let releaseFirstWrite!: () => void;
    const firstWriteGate = new Promise<void>(resolve => {
      releaseFirstWrite = resolve;
    });
    const originalWrite = fs.write;
    const callWrite = originalWrite as unknown as (
      this: typeof fs,
      fd: number,
      buffer: Uint8Array,
      offset: number,
      length: number,
      position: number | null,
      callback: (error: NodeJS.ErrnoException | null, bytesWritten: number) => void
    ) => void;
    const writeSyncSpy = spyOn(fs, 'writeSync');
    const writeSpy = spyOn(fs, 'write').mockImplementation(((
      fd: number,
      buffer: Uint8Array,
      offset: number,
      length: number,
      position: number | null,
      callback: (error: NodeJS.ErrnoException | null, bytesWritten: number) => void
    ) => {
      writeCalls += 1;
      if (writeCalls === 1) {
        signalFirstWrite();
        void firstWriteGate.then(() => {
          const partialLength = Math.max(1, Math.floor(length / 2));
          callWrite.call(fs, fd, buffer, offset, partialLength, position, callback);
        });
      } else {
        callWrite.call(fs, fd, buffer, offset, length, position, callback);
      }
    }) as unknown as typeof fs.write);

    try {
      let settled = false;
      const resultPromise = materializePromptAttachments(prompt, {
        attachmentRoot: tmpDir,
        fetch: asFetch(async () => new Response(payload, { status: 200 })),
      }).then(result => {
        settled = true;
        return result;
      });

      const firstOutcome = await Promise.race([
        firstWriteStarted.then(() => 'write-started' as const),
        resultPromise.then(
          () => 'settled' as const,
          () => 'settled' as const
        ),
      ]);
      expect(firstOutcome).toBe('write-started');
      expect(writeSyncSpy).not.toHaveBeenCalled();

      let eventLoopTaskRan = false;
      await new Promise<void>(resolve => {
        setTimeout(() => {
          eventLoopTaskRan = true;
          resolve();
        }, 0);
      });
      expect(eventLoopTaskRan).toBe(true);
      expect(settled).toBe(false);

      releaseFirstWrite();
      const result = await resultPromise;

      expect(writeCalls).toBeGreaterThanOrEqual(2);
      expect(settled).toBe(true);
      expect(result.message.parts).toEqual([
        { type: 'text', text: 'Read this' },
        {
          type: 'file',
          mime: 'text/plain',
          url: `file://${localPath}`,
          filename: 'async.txt',
        },
      ]);
      expect(await fsp.readFile(localPath, 'utf8')).toBe(payload);
    } finally {
      releaseFirstWrite();
      writeSpy.mockRestore();
      writeSyncSpy.mockRestore();
    }
  });

  it('materializes PDF attachments as application/pdf file parts', async () => {
    const pdfPath = path.join(tmpDir, 'spec.pdf');
    const prompt: WrapperPromptRequest = {
      message: {
        id: 'msg_pdf',
        prompt: 'Review this specification',
        attachments: [
          {
            filename: 'spec.pdf',
            mime: 'application/pdf',
            signedUrl: 'https://r2.example.com/spec.pdf',
            localPath: pdfPath,
          },
        ],
      },
      session: {
        ingestUrl: 'wss://worker.example.com/sessions/user/agent/ingest',
        workerAuthToken: 'token',
        wrapperRunId: 'wr_test',
        wrapperGeneration: 1,
        wrapperConnectionId: 'conn_test',
      },
    };

    const result = await materializePromptAttachments(prompt, {
      attachmentRoot: tmpDir,
      fetch: asFetch(async () => new Response('pdf-bytes', { status: 200 })),
    });

    expect(result.message.parts).toEqual([
      { type: 'text', text: 'Review this specification' },
      {
        type: 'file',
        mime: 'application/pdf',
        url: `file://${pdfPath}`,
        filename: 'spec.pdf',
      },
    ]);
    expect(await fsp.readFile(pdfPath, 'utf8')).toBe('pdf-bytes');
  });

  it.each([
    ['notes.md', '# Notes'],
    ['records.csv', 'name,count\nalpha,1'],
  ])('preserves %s materialized as a text/plain file part', async (filename, content) => {
    const localPath = path.join(tmpDir, filename);
    const prompt: WrapperPromptRequest = {
      message: {
        id: 'msg_text',
        prompt: 'Read this document',
        attachments: [
          {
            filename,
            mime: 'text/plain',
            signedUrl: `https://r2.example.com/${filename}`,
            localPath,
          },
        ],
      },
      session: {
        ingestUrl: 'wss://worker.example.com/sessions/user/agent/ingest',
        workerAuthToken: 'token',
        wrapperRunId: 'wr_test',
        wrapperGeneration: 1,
        wrapperConnectionId: 'conn_test',
      },
    };

    const result = await materializePromptAttachments(prompt, {
      attachmentRoot: tmpDir,
      fetch: asFetch(async () => new Response(content, { status: 200 })),
    });

    expect(result.message.parts).toContainEqual({
      type: 'file',
      mime: 'text/plain',
      url: `file://${localPath}`,
      filename,
    });
    expect(await fsp.readFile(localPath, 'utf8')).toBe(content);
  });

  it('replaces an oversized attachment with an explanatory text part and deletes the partial file', async () => {
    const localPath = path.join(tmpDir, 'too-large.bin');
    const prompt: WrapperPromptRequest = {
      message: {
        id: 'msg_overflow',
        prompt: 'Process this binary',
        attachments: [
          {
            filename: 'too-large.bin',
            mime: 'application/octet-stream',
            signedUrl: 'https://r2.example.com/too-large.bin',
            localPath,
          },
        ],
      },
      session: {
        ingestUrl: 'wss://worker.example.com/sessions/user/agent/ingest',
        workerAuthToken: 'token',
        wrapperRunId: 'wr_test',
        wrapperGeneration: 1,
        wrapperConnectionId: 'conn_test',
      },
    };

    // Stream 21 MiB of bytes (one more than the 20 MiB + 1 cap) so the
    // bounded reader triggers the overflow branch deterministically.
    const total = 21 * 1024 * 1024;
    const chunk = new Uint8Array(64 * 1024);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        let pushed = 0;
        while (pushed < total) {
          const remaining = total - pushed;
          if (remaining >= chunk.byteLength) {
            controller.enqueue(chunk);
            pushed += chunk.byteLength;
          } else {
            controller.enqueue(chunk.subarray(0, remaining));
            pushed += remaining;
          }
        }
        controller.close();
      },
    });

    const result = await materializePromptAttachments(prompt, {
      attachmentRoot: tmpDir,
      fetch: asFetch(async () => new Response(body, { status: 200 })),
    });

    expect(result.message.parts).toEqual([
      { type: 'text', text: 'Process this binary' },
      {
        type: 'text',
        text: 'attachment too-large.bin could not be retrieved (Attachment too large: bytes exceeded the 20 MiB cap)',
      },
    ]);
    expect(fs.existsSync(localPath)).toBe(false);
  });

  it('materializes a file exactly at the 20 MiB cap as a binary text part', async () => {
    const localPath = path.join(tmpDir, 'exactly-20-mib.bin');
    const prompt: WrapperPromptRequest = {
      message: {
        id: 'msg_exact',
        prompt: 'Process this file',
        attachments: [
          {
            filename: 'exactly-20-mib.bin',
            mime: 'application/octet-stream',
            signedUrl: 'https://r2.example.com/exactly-20-mib.bin',
            localPath,
          },
        ],
      },
      session: {
        ingestUrl: 'wss://worker.example.com/sessions/user/agent/ingest',
        workerAuthToken: 'token',
        wrapperRunId: 'wr_test',
        wrapperGeneration: 1,
        wrapperConnectionId: 'conn_test',
      },
    };

    const result = await materializePromptAttachments(prompt, {
      attachmentRoot: tmpDir,
      fetch: asFetch(async () => new Response(makeByteStream(20 * 1024 * 1024), { status: 200 })),
    });

    expect(result.message.parts).toEqual([
      { type: 'text', text: 'Process this file' },
      {
        type: 'text',
        text: `binary attachment saved: filename=exactly-20-mib.bin mime=application/octet-stream size=${20 * 1024 * 1024} path=${localPath}`,
      },
    ]);
    expect(fs.existsSync(localPath)).toBe(true);
  });

  it('rejects a file one byte over the 20 MiB cap and deletes the partial file', async () => {
    const localPath = path.join(tmpDir, 'one-byte-over.bin');
    const prompt: WrapperPromptRequest = {
      message: {
        id: 'msg_over',
        prompt: 'Process this file',
        attachments: [
          {
            filename: 'one-byte-over.bin',
            mime: 'application/octet-stream',
            signedUrl: 'https://r2.example.com/one-byte-over.bin',
            localPath,
          },
        ],
      },
      session: {
        ingestUrl: 'wss://worker.example.com/sessions/user/agent/ingest',
        workerAuthToken: 'token',
        wrapperRunId: 'wr_test',
        wrapperGeneration: 1,
        wrapperConnectionId: 'conn_test',
      },
    };

    const result = await materializePromptAttachments(prompt, {
      attachmentRoot: tmpDir,
      fetch: asFetch(
        async () => new Response(makeByteStream(20 * 1024 * 1024 + 1), { status: 200 })
      ),
    });

    expect(result.message.parts).toEqual([
      { type: 'text', text: 'Process this file' },
      {
        type: 'text',
        text: 'attachment one-byte-over.bin could not be retrieved (Attachment too large: bytes exceeded the 20 MiB cap)',
      },
    ]);
    expect(fs.existsSync(localPath)).toBe(false);
  });

  it('deletes the partial file when a mid-transfer read fails', async () => {
    const localPath = path.join(tmpDir, 'interrupted.bin');
    const prompt: WrapperPromptRequest = {
      message: {
        id: 'msg_interrupted',
        prompt: 'Process this file',
        attachments: [
          {
            filename: 'interrupted.bin',
            mime: 'application/octet-stream',
            signedUrl: 'https://r2.example.com/interrupted.bin',
            localPath,
          },
        ],
      },
      session: {
        ingestUrl: 'wss://worker.example.com/sessions/user/agent/ingest',
        workerAuthToken: 'token',
        wrapperRunId: 'wr_test',
        wrapperGeneration: 1,
        wrapperConnectionId: 'conn_test',
      },
    };

    const chunk = new Uint8Array(64 * 1024);
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(chunk);
        controller.error(new Error('stream reset'));
      },
    });

    const result = await materializePromptAttachments(prompt, {
      attachmentRoot: tmpDir,
      fetch: asFetch(async () => new Response(body, { status: 200 })),
    });

    expect(result.message.parts).toEqual([
      { type: 'text', text: 'Process this file' },
      {
        type: 'text',
        text: 'attachment interrupted.bin could not be retrieved (download failed after 3 attempts)',
      },
    ]);
    expect(fs.existsSync(localPath)).toBe(false);
  });

  it('continues with text-only parts when a non-2xx response aborts one attachment', async () => {
    const okPath = path.join(tmpDir, 'ok.png');
    const failPath = path.join(tmpDir, 'missing.png');
    const prompt: WrapperPromptRequest = {
      message: {
        id: 'msg_403',
        prompt: 'Show me both',
        attachments: [
          {
            filename: 'missing.png',
            mime: 'image/png',
            signedUrl: 'https://r2.example.com/missing.png',
            localPath: failPath,
          },
          {
            filename: 'ok.png',
            mime: 'image/png',
            signedUrl: 'https://r2.example.com/ok.png',
            localPath: okPath,
          },
        ],
      },
      session: {
        ingestUrl: 'wss://worker.example.com/sessions/user/agent/ingest',
        workerAuthToken: 'token',
        wrapperRunId: 'wr_test',
        wrapperGeneration: 1,
        wrapperConnectionId: 'conn_test',
      },
    };

    const result = await materializePromptAttachments(prompt, {
      attachmentRoot: tmpDir,
      fetch: asFetch(async input => {
        const url = typeof input === 'string' ? input : (input as Request).url;
        if (url === 'https://r2.example.com/missing.png') {
          return new Response('forbidden', { status: 403 });
        }
        return new Response('png-bytes', { status: 200 });
      }),
    });

    expect(result.message.parts).toEqual([
      { type: 'text', text: 'Show me both' },
      {
        type: 'text',
        text: 'attachment missing.png could not be retrieved (HTTP 403)',
      },
      {
        type: 'file',
        mime: 'image/png',
        url: `file://${okPath}`,
        filename: 'ok.png',
      },
    ]);
    expect(fs.existsSync(failPath)).toBe(false);
    expect(await fsp.readFile(okPath, 'utf8')).toBe('png-bytes');
  });

  it('converts an exhausted retry into an explanatory text part and continues', async () => {
    const okPath = path.join(tmpDir, 'ok.json');
    const failPath = path.join(tmpDir, 'bad.json');
    const prompt: WrapperPromptRequest = {
      message: {
        id: 'msg_network',
        prompt: 'Read both',
        attachments: [
          {
            filename: 'bad.json',
            mime: 'text/plain',
            signedUrl: 'https://r2.example.com/bad.json',
            localPath: failPath,
          },
          {
            filename: 'ok.json',
            mime: 'text/plain',
            signedUrl: 'https://r2.example.com/ok.json',
            localPath: okPath,
          },
        ],
      },
      session: {
        ingestUrl: 'wss://worker.example.com/sessions/user/agent/ingest',
        workerAuthToken: 'token',
        wrapperRunId: 'wr_test',
        wrapperGeneration: 1,
        wrapperConnectionId: 'conn_test',
      },
    };

    let badRequests = 0;
    const result = await materializePromptAttachments(prompt, {
      attachmentRoot: tmpDir,
      fetch: asFetch(async input => {
        const url = typeof input === 'string' ? input : (input as Request).url;
        if (url === 'https://r2.example.com/bad.json') {
          badRequests += 1;
          throw new Error('socket hang up');
        }
        return new Response('{"ok":true}', { status: 200 });
      }),
    });

    expect(badRequests).toBe(3);
    expect(result.message.parts).toEqual([
      { type: 'text', text: 'Read both' },
      {
        type: 'text',
        text: 'attachment bad.json could not be retrieved (download failed after 3 attempts)',
      },
      {
        type: 'file',
        mime: 'text/plain',
        url: `file://${okPath}`,
        filename: 'ok.json',
      },
    ]);
    expect(fs.existsSync(failPath)).toBe(false);
    expect(await fsp.readFile(okPath, 'utf8')).toBe('{"ok":true}');
  });

  it('retries a transient fetch failure and materializes the attachment on the retry', async () => {
    const localPath = path.join(tmpDir, 'retry.png');
    const prompt: WrapperPromptRequest = {
      message: {
        id: 'msg_retry',
        prompt: 'Look at this image',
        attachments: [
          {
            filename: 'retry.png',
            mime: 'image/png',
            signedUrl: 'https://r2.example.com/retry.png',
            localPath,
          },
        ],
      },
      session: {
        ingestUrl: 'wss://worker.example.com/sessions/user/agent/ingest',
        workerAuthToken: 'token',
        wrapperRunId: 'wr_test',
        wrapperGeneration: 1,
        wrapperConnectionId: 'conn_test',
      },
    };

    let attempts = 0;
    const result = await materializePromptAttachments(prompt, {
      attachmentRoot: tmpDir,
      fetch: asFetch(async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error('socket hang up');
        }
        return new Response('png-bytes', {
          status: 200,
          headers: { 'content-length': '9' },
        });
      }),
    });

    expect(attempts).toBe(2);
    expect(result.message.parts).toEqual([
      { type: 'text', text: 'Look at this image' },
      {
        type: 'file',
        mime: 'image/png',
        url: `file://${localPath}`,
        filename: 'retry.png',
      },
    ]);
    expect(await fsp.readFile(localPath, 'utf8')).toBe('png-bytes');
  });

  it('fetches the attachment again when the streaming read fails mid-transfer', async () => {
    const localPath = path.join(tmpDir, 'fallback.png');
    const prompt: WrapperPromptRequest = {
      message: {
        id: 'msg_fallback',
        prompt: 'Look at this image',
        attachments: [
          {
            filename: 'fallback.png',
            mime: 'image/png',
            signedUrl: 'https://r2.example.com/fallback.png',
            localPath,
          },
        ],
      },
      session: {
        ingestUrl: 'wss://worker.example.com/sessions/user/agent/ingest',
        workerAuthToken: 'token',
        wrapperRunId: 'wr_test',
        wrapperGeneration: 1,
        wrapperConnectionId: 'conn_test',
      },
    };

    let attempts = 0;
    const result = await materializePromptAttachments(prompt, {
      attachmentRoot: tmpDir,
      fetch: asFetch(async () => {
        attempts += 1;
        if (attempts === 1) {
          const chunk = new Uint8Array(64 * 1024);
          const body = new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.enqueue(chunk);
              controller.error(new Error('stream reset'));
            },
          });
          return new Response(body, { status: 200 });
        }
        return new Response('png-bytes', {
          status: 200,
          headers: { 'content-length': '9' },
        });
      }),
    });

    expect(attempts).toBe(2);
    expect(result.message.parts).toEqual([
      { type: 'text', text: 'Look at this image' },
      {
        type: 'file',
        mime: 'image/png',
        url: `file://${localPath}`,
        filename: 'fallback.png',
      },
    ]);
    expect(await fsp.readFile(localPath, 'utf8')).toBe('png-bytes');
  });

  it('stops a retried download at the cap when its content-length understates the body', async () => {
    const localPath = path.join(tmpDir, 'understated.png');
    const prompt: WrapperPromptRequest = {
      message: {
        id: 'msg_understated',
        prompt: 'Look at this image',
        attachments: [
          {
            filename: 'understated.png',
            mime: 'image/png',
            signedUrl: 'https://r2.example.com/understated.png',
            localPath,
          },
        ],
      },
      session: {
        ingestUrl: 'wss://worker.example.com/sessions/user/agent/ingest',
        workerAuthToken: 'token',
        wrapperRunId: 'wr_test',
        wrapperGeneration: 1,
        wrapperConnectionId: 'conn_test',
      },
    };

    const bodyChunks = 40;
    const chunk = new Uint8Array(1024 * 1024);
    let attempts = 0;
    let produced = 0;
    const result = await materializePromptAttachments(prompt, {
      attachmentRoot: tmpDir,
      fetch: asFetch(async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error('socket hang up');
        }
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (produced === bodyChunks) {
              controller.close();
              return;
            }
            produced += 1;
            controller.enqueue(chunk);
          },
        });
        return new Response(body, { status: 200, headers: { 'content-length': '9' } });
      }),
    });

    expect(attempts).toBe(2);
    expect(result.message.parts).toEqual([
      { type: 'text', text: 'Look at this image' },
      {
        type: 'text',
        text: 'attachment understated.png could not be retrieved (Attachment too large: bytes exceeded the 20 MiB cap)',
      },
    ]);
    // The cap ends the read; the rest of the body never enters the wrapper.
    expect(produced).toBeLessThan(bodyChunks);
    expect(fs.existsSync(localPath)).toBe(false);
  });

  it('retries a 500 then succeeds, and reports a 400 without retrying', async () => {
    const retryPath = path.join(tmpDir, 'flaky.png');
    const badPath = path.join(tmpDir, 'bad.png');
    const prompt: WrapperPromptRequest = {
      message: {
        id: 'msg_status_retry',
        prompt: 'Show both',
        attachments: [
          {
            filename: 'flaky.png',
            mime: 'image/png',
            signedUrl: 'https://r2.example.com/flaky.png',
            localPath: retryPath,
          },
          {
            filename: 'bad.png',
            mime: 'image/png',
            signedUrl: 'https://r2.example.com/bad.png',
            localPath: badPath,
          },
        ],
      },
      session: {
        ingestUrl: 'wss://worker.example.com/sessions/user/agent/ingest',
        workerAuthToken: 'token',
        wrapperRunId: 'wr_test',
        wrapperGeneration: 1,
        wrapperConnectionId: 'conn_test',
      },
    };

    let flakyRequests = 0;
    let badRequests = 0;
    const result = await materializePromptAttachments(prompt, {
      attachmentRoot: tmpDir,
      fetch: asFetch(async input => {
        const url = typeof input === 'string' ? input : (input as Request).url;
        if (url === 'https://r2.example.com/flaky.png') {
          flakyRequests += 1;
          if (flakyRequests === 1) {
            return new Response('busy', { status: 500 });
          }
          return new Response('png-bytes', { status: 200 });
        }
        badRequests += 1;
        return new Response('bad request', { status: 400 });
      }),
    });

    expect(flakyRequests).toBe(2);
    expect(badRequests).toBe(1);
    expect(result.message.parts).toEqual([
      { type: 'text', text: 'Show both' },
      {
        type: 'file',
        mime: 'image/png',
        url: `file://${retryPath}`,
        filename: 'flaky.png',
      },
      {
        type: 'text',
        text: 'attachment bad.png could not be retrieved (HTTP 400)',
      },
    ]);
    expect(await fsp.readFile(retryPath, 'utf8')).toBe('png-bytes');
    expect(fs.existsSync(badPath)).toBe(false);
  });

  it('propagates a caller abort instead of retrying or masking it as an exhausted attachment', async () => {
    const localPath = path.join(tmpDir, 'aborted.png');
    const prompt: WrapperPromptRequest = {
      message: {
        id: 'msg_aborted',
        prompt: 'Look at this image',
        attachments: [
          {
            filename: 'aborted.png',
            mime: 'image/png',
            signedUrl: 'https://r2.example.com/aborted.png',
            localPath,
          },
        ],
      },
      session: {
        ingestUrl: 'wss://worker.example.com/sessions/user/agent/ingest',
        workerAuthToken: 'token',
        wrapperRunId: 'wr_test',
        wrapperGeneration: 1,
        wrapperConnectionId: 'conn_test',
      },
    };

    const controller = new AbortController();
    let attempts = 0;
    let abortError: unknown;
    try {
      await materializePromptAttachments(prompt, {
        attachmentRoot: tmpDir,
        fetch: asFetch(async () => {
          attempts += 1;
          if (attempts < 3) {
            throw new Error('socket hang up');
          }
          controller.abort();
          return new Response('png-bytes', {
            status: 200,
            headers: { 'content-length': '9' },
          });
        }),
        signal: controller.signal,
      });
    } catch (error) {
      abortError = error;
    }

    expect(abortError).toBeInstanceOf(Error);
    expect(attempts).toBe(3);
    expect(fs.existsSync(localPath)).toBe(false);
  });

  it('materializes a generic binary attachment as a text part describing the saved file', async () => {
    const localPath = path.join(tmpDir, 'payload.zip');
    const prompt: WrapperPromptRequest = {
      message: {
        id: 'msg_zip',
        prompt: 'Extract the archive',
        attachments: [
          {
            filename: 'payload.zip',
            mime: 'application/octet-stream',
            signedUrl: 'https://r2.example.com/payload.zip',
            localPath,
          },
        ],
      },
      session: {
        ingestUrl: 'wss://worker.example.com/sessions/user/agent/ingest',
        workerAuthToken: 'token',
        wrapperRunId: 'wr_test',
        wrapperGeneration: 1,
        wrapperConnectionId: 'conn_test',
      },
    };

    const result = await materializePromptAttachments(prompt, {
      attachmentRoot: tmpDir,
      fetch: asFetch(async () => new Response('zip-payload', { status: 200 })),
    });

    expect(result.message.parts).toEqual([
      { type: 'text', text: 'Extract the archive' },
      {
        type: 'text',
        text: `binary attachment saved: filename=payload.zip mime=application/octet-stream size=11 path=${localPath}`,
      },
    ]);
    expect(await fsp.readFile(localPath, 'utf8')).toBe('zip-payload');
  });

  it('downloads attachments with bounded concurrency and preserves input order', async () => {
    const attachmentCount = 7;
    const attachments = Array.from({ length: attachmentCount }, (_, index) => ({
      filename: `file-${index}.txt`,
      mime: 'text/plain',
      signedUrl: `https://r2.example.com/file-${index}.txt`,
      localPath: path.join(tmpDir, `file-${index}.txt`),
    }));
    const prompt: WrapperPromptRequest = {
      message: {
        id: 'msg_concurrency',
        prompt: 'Read all',
        attachments,
      },
      session: {
        ingestUrl: 'wss://worker.example.com/sessions/user/agent/ingest',
        workerAuthToken: 'token',
        wrapperRunId: 'wr_test',
        wrapperGeneration: 1,
        wrapperConnectionId: 'conn_test',
      },
    };

    const gates = new Map<string, (response: Response) => void>();
    const started: string[] = [];
    const startWaiters: Array<{ count: number; resolve: () => void }> = [];
    const waitForStarts = (count: number): Promise<void> => {
      if (started.length >= count) return Promise.resolve();
      return new Promise<void>(resolve => startWaiters.push({ count, resolve }));
    };
    let active = 0;
    let maxActive = 0;

    const resultPromise = materializePromptAttachments(prompt, {
      attachmentRoot: tmpDir,
      fetch: asFetch(async input => {
        const url = typeof input === 'string' ? input : (input as Request).url;
        started.push(url);
        active += 1;
        maxActive = Math.max(maxActive, active);
        for (let i = startWaiters.length - 1; i >= 0; i--) {
          if (started.length >= startWaiters[i].count) {
            const waiter = startWaiters[i];
            startWaiters.splice(i, 1);
            waiter.resolve();
          }
        }
        const gate = new Promise<Response>(resolve => {
          gates.set(url, resolve);
        });
        try {
          return await gate;
        } finally {
          active -= 1;
        }
      }),
    });

    await waitForStarts(4);
    expect(started).toHaveLength(4);
    expect(maxActive).toBe(4);

    // Finish the fourth download first; its worker must claim the next
    // pending attachment while the other three remain in flight.
    gates.get(attachments[3].signedUrl)!(new Response('body-3', { status: 200 }));
    await waitForStarts(5);
    expect(started).toHaveLength(5);

    gates.get(attachments[4].signedUrl)!(new Response('body-4', { status: 200 }));
    await waitForStarts(6);
    gates.get(attachments[5].signedUrl)!(new Response('body-5', { status: 200 }));
    await waitForStarts(7);

    // Release the remaining downloads in reverse order to prove completion
    // order does not affect the returned part order.
    for (const index of [6, 2, 1, 0]) {
      gates.get(attachments[index].signedUrl)!(new Response(`body-${index}`, { status: 200 }));
    }

    const result = await resultPromise;

    expect(maxActive).toBe(4);
    expect(result.message.parts).toEqual([
      { type: 'text', text: 'Read all' },
      ...attachments.map(attachment => ({
        type: 'file' as const,
        mime: attachment.mime,
        url: `file://${attachment.localPath}`,
        filename: attachment.filename,
      })),
    ]);
    for (const [index, attachment] of attachments.entries()) {
      expect(await fsp.readFile(attachment.localPath, 'utf8')).toBe(`body-${index}`);
    }
  });

  it('aborts in-flight attachment downloads and stops claiming more on cancellation', async () => {
    const attachments = Array.from({ length: 6 }, (_, index) => ({
      filename: `abort-${index}.txt`,
      mime: 'text/plain',
      signedUrl: `https://r2.example.com/abort-${index}.txt`,
      localPath: path.join(tmpDir, `abort-${index}.txt`),
    }));
    const prompt: WrapperPromptRequest = {
      message: {
        id: 'msg_concurrency_abort',
        prompt: 'Read all',
        attachments,
      },
      session: {
        ingestUrl: 'wss://worker.example.com/sessions/user/agent/ingest',
        workerAuthToken: 'token',
        wrapperRunId: 'wr_test',
        wrapperGeneration: 1,
        wrapperConnectionId: 'conn_test',
      },
    };

    const controller = new AbortController();
    const abortReason = new Error('caller cancelled');
    const started: string[] = [];
    const signals: AbortSignal[] = [];
    let resolveFourStarted!: () => void;
    const fourStarted = new Promise<void>(resolve => {
      resolveFourStarted = resolve;
    });
    let releaseSlowSibling!: () => void;
    const slowSiblingRelease = new Promise<void>(resolve => {
      releaseSlowSibling = resolve;
    });
    let slowSiblingRejected = false;

    const resultPromise = materializePromptAttachments(prompt, {
      attachmentRoot: tmpDir,
      fetch: asFetch(async (input, init) => {
        const url = typeof input === 'string' ? input : (input as Request).url;
        const attachmentIndex = attachments.findIndex(attachment => attachment.signedUrl === url);
        started.push(url);
        const signal = init?.signal;
        if (signal) signals.push(signal);
        if (started.length === 4) resolveFourStarted();
        if (attachmentIndex === 0) {
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('partial-body'));
              },
              pull() {
                return new Promise<void>(() => {});
              },
            }),
            { status: 200 }
          );
        }
        return await new Promise<Response>((_resolve, reject) => {
          const onAbort = (): void => {
            const reason = signal?.reason ?? new Error('aborted');
            if (attachmentIndex === 3) {
              void slowSiblingRelease.then(() => {
                slowSiblingRejected = true;
                reject(reason);
              });
              return;
            }
            reject(reason);
          };
          if (signal?.aborted) {
            onAbort();
          } else {
            signal?.addEventListener('abort', onAbort, { once: true });
          }
        });
      }),
      signal: controller.signal,
    });

    await fourStarted;
    const partialPath = attachments[0].localPath;
    for (let attempt = 0; attempt < 100 && !fs.existsSync(partialPath); attempt++) {
      await Bun.sleep(1);
    }
    expect(fs.existsSync(partialPath)).toBe(true);
    controller.abort(abortReason);

    let settled = false;
    const settledPromise = resultPromise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(settled).toBe(false);
    expect(slowSiblingRejected).toBe(false);

    releaseSlowSibling();
    await settledPromise;
    expect(slowSiblingRejected).toBe(true);

    let caught: unknown;
    try {
      await resultPromise;
    } catch (error) {
      caught = error;
    }

    expect(caught).toBe(abortReason);
    expect(started).toHaveLength(4);
    expect(signals).toHaveLength(4);
    expect(signals.every(signal => signal.aborted)).toBe(true);
    for (const attachment of attachments) {
      expect(fs.existsSync(attachment.localPath)).toBe(false);
    }
  });

  it('refuses a parent directory symlink without fetching or writing through it', async () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrapper-attachments-outside-'));
    try {
      const symlinkParent = path.join(tmpDir, 'session-link');
      fs.symlinkSync(outsideDir, symlinkParent);
      const unsafePath = path.join(symlinkParent, 'user-1', 'msg-1', 'payload.txt');
      const safePath = path.join(tmpDir, 'safe-session', 'user-1', 'msg-1', 'ok.txt');
      const fetchedUrls: string[] = [];

      const prompt: WrapperPromptRequest = {
        message: {
          id: 'msg_parent_symlink',
          prompt: 'Check attachments',
          attachments: [
            {
              filename: 'payload.txt',
              mime: 'text/plain',
              signedUrl: 'https://r2.example.com/payload.txt',
              localPath: unsafePath,
            },
            {
              filename: 'ok.txt',
              mime: 'text/plain',
              signedUrl: 'https://r2.example.com/ok.txt',
              localPath: safePath,
            },
          ],
        },
        session: {
          ingestUrl: 'wss://worker.example.com/sessions/user/agent/ingest',
          workerAuthToken: 'token',
          wrapperRunId: 'wr_test',
          wrapperGeneration: 1,
          wrapperConnectionId: 'conn_test',
        },
      };

      const result = await materializePromptAttachments(prompt, {
        attachmentRoot: tmpDir,
        fetch: asFetch(async input => {
          const url = typeof input === 'string' ? input : (input as Request).url;
          fetchedUrls.push(url);
          return new Response('safe-content', { status: 200 });
        }),
      });

      expect(fetchedUrls).toEqual(['https://r2.example.com/ok.txt']);
      expect(fs.readdirSync(outsideDir)).toEqual([]);
      expect(result.message.parts?.[1]).toEqual({
        type: 'text',
        text: expect.stringContaining('attachment payload.txt could not be retrieved ('),
      });
      expect(result.message.parts?.[2]).toEqual({
        type: 'file',
        mime: 'text/plain',
        url: `file://${safePath}`,
        filename: 'ok.txt',
      });
      expect(await fsp.readFile(safePath, 'utf8')).toBe('safe-content');
      expect(fs.statSync(path.dirname(safePath)).mode & 0o777).toBe(0o700);
      expect(fs.statSync(safePath).mode & 0o777).toBe(0o600);
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('refuses a leaf symlink target without overwriting the linked file', async () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrapper-attachments-leaf-'));
    try {
      const targetFile = path.join(outsideDir, 'secret.txt');
      fs.writeFileSync(targetFile, 'original-secret');
      const localPath = path.join(tmpDir, 'leaf-link.txt');
      fs.symlinkSync(targetFile, localPath);

      const prompt: WrapperPromptRequest = {
        message: {
          id: 'msg_leaf_symlink',
          prompt: 'Check leaf',
          attachments: [
            {
              filename: 'leaf-link.txt',
              mime: 'text/plain',
              signedUrl: 'https://r2.example.com/leaf-link.txt',
              localPath,
            },
          ],
        },
        session: {
          ingestUrl: 'wss://worker.example.com/sessions/user/agent/ingest',
          workerAuthToken: 'token',
          wrapperRunId: 'wr_test',
          wrapperGeneration: 1,
          wrapperConnectionId: 'conn_test',
        },
      };

      let fetchCount = 0;
      const result = await materializePromptAttachments(prompt, {
        attachmentRoot: tmpDir,
        fetch: asFetch(async () => {
          fetchCount += 1;
          return new Response('overwritten', { status: 200 });
        }),
      });

      expect(fetchCount).toBe(1);
      expect(fs.readFileSync(targetFile, 'utf8')).toBe('original-secret');
      expect(result.message.parts?.[1]).toEqual({
        type: 'text',
        text: expect.stringContaining('attachment leaf-link.txt could not be retrieved ('),
      });
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('refuses a world-writable parent directory without fetching', async () => {
    const writableParent = path.join(tmpDir, 'world-writable');
    fs.mkdirSync(writableParent, { mode: 0o777 });
    fs.chmodSync(writableParent, 0o777);
    const localPath = path.join(writableParent, 'msg-1', 'file.txt');
    let fetched = false;

    const prompt: WrapperPromptRequest = {
      message: {
        id: 'msg_writable_parent',
        prompt: 'Check permissions',
        attachments: [
          {
            filename: 'file.txt',
            mime: 'text/plain',
            signedUrl: 'https://r2.example.com/file.txt',
            localPath,
          },
        ],
      },
      session: {
        ingestUrl: 'wss://worker.example.com/sessions/user/agent/ingest',
        workerAuthToken: 'token',
        wrapperRunId: 'wr_test',
        wrapperGeneration: 1,
        wrapperConnectionId: 'conn_test',
      },
    };

    const result = await materializePromptAttachments(prompt, {
      attachmentRoot: tmpDir,
      fetch: asFetch(async () => {
        fetched = true;
        return new Response('data', { status: 200 });
      }),
    });

    expect(fetched).toBe(false);
    expect(result.message.parts?.[1]).toEqual({
      type: 'text',
      text: expect.stringContaining('attachment file.txt could not be retrieved ('),
    });
  });

  it('writes through the pinned parent descriptor even if the parent path is swapped mid-fetch', async () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrapper-attachments-toctou-'));
    try {
      const parentDir = path.join(tmpDir, 'swap-session');
      const movedDir = path.join(tmpDir, 'swap-session-moved');
      const localPath = path.join(parentDir, 'report.txt');

      const prompt: WrapperPromptRequest = {
        message: {
          id: 'msg_toctou_swap',
          prompt: 'Swap parent mid-fetch',
          attachments: [
            {
              filename: 'report.txt',
              mime: 'text/plain',
              signedUrl: 'https://r2.example.com/report.txt',
              localPath,
            },
          ],
        },
        session: {
          ingestUrl: 'wss://worker.example.com/sessions/user/agent/ingest',
          workerAuthToken: 'token',
          wrapperRunId: 'wr_test',
          wrapperGeneration: 1,
          wrapperConnectionId: 'conn_test',
        },
      };

      await materializePromptAttachments(prompt, {
        attachmentRoot: tmpDir,
        fetch: asFetch(async () => {
          // Simulate an attacker swapping the parent directory for a symlink
          // between parent creation and file open.
          fs.renameSync(parentDir, movedDir);
          fs.symlinkSync(outsideDir, parentDir);
          return new Response('pinned-bytes', { status: 200 });
        }),
      });

      // The write must land in the original pinned inode, never in outsideDir.
      expect(fs.readdirSync(outsideDir)).toEqual([]);
      expect(fs.readFileSync(path.join(movedDir, 'report.txt'), 'utf8')).toBe('pinned-bytes');
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('refuses relative or parent-traversal localPath values without fetching', async () => {
    let fetched = false;
    const prompt: WrapperPromptRequest = {
      message: {
        id: 'msg_bad_path',
        prompt: 'Check path validation',
        attachments: [
          {
            filename: 'a.txt',
            mime: 'text/plain',
            signedUrl: 'https://r2.example.com/a.txt',
            localPath: 'relative/a.txt',
          },
          {
            filename: 'b.txt',
            mime: 'text/plain',
            signedUrl: 'https://r2.example.com/b.txt',
            localPath: `${tmpDir}/nested/../b.txt`,
          },
        ],
      },
      session: {
        ingestUrl: 'wss://worker.example.com/sessions/user/agent/ingest',
        workerAuthToken: 'token',
        wrapperRunId: 'wr_test',
        wrapperGeneration: 1,
        wrapperConnectionId: 'conn_test',
      },
    };

    const result = await materializePromptAttachments(prompt, {
      attachmentRoot: tmpDir,
      fetch: asFetch(async () => {
        fetched = true;
        return new Response('x', { status: 200 });
      }),
    });

    expect(fetched).toBe(false);
    expect(result.message.parts?.[1]).toEqual({
      type: 'text',
      text: 'attachment a.txt could not be retrieved (untrusted attachment path)',
    });
    expect(result.message.parts?.[2]).toEqual({
      type: 'text',
      text: 'attachment b.txt could not be retrieved (untrusted attachment path)',
    });
  });

  it('refuses localPath targets outside the canonical /tmp/attachments root without fetching', async () => {
    let fetched = false;
    const prompt: WrapperPromptRequest = {
      message: {
        id: 'msg_outside_root',
        prompt: 'Check root scoping',
        attachments: [
          {
            filename: 'escape.txt',
            mime: 'text/plain',
            signedUrl: 'https://r2.example.com/escape.txt',
            localPath: path.join(tmpDir, 'escape.txt'),
          },
          {
            filename: 'prefix-confusion.txt',
            mime: 'text/plain',
            signedUrl: 'https://r2.example.com/prefix-confusion.txt',
            localPath: '/tmp/attachments-other/session/user/msg/prefix-confusion.txt',
          },
        ],
      },
      session: {
        ingestUrl: 'wss://worker.example.com/sessions/user/agent/ingest',
        workerAuthToken: 'token',
        wrapperRunId: 'wr_test',
        wrapperGeneration: 1,
        wrapperConnectionId: 'conn_test',
      },
    };

    const result = await materializePromptAttachments(prompt, {
      fetch: asFetch(async () => {
        fetched = true;
        return new Response('x', { status: 200 });
      }),
    });

    expect(fetched).toBe(false);
    expect(result.message.parts?.[1]).toEqual({
      type: 'text',
      text: 'attachment escape.txt could not be retrieved (untrusted attachment path)',
    });
    expect(result.message.parts?.[2]).toEqual({
      type: 'text',
      text: 'attachment prefix-confusion.txt could not be retrieved (untrusted attachment path)',
    });
  });
});

describe('runtime credential proxy ready request validation', () => {
  it('accepts only a stable handle and Worker proxy targets', () => {
    const request = makeRequest(fs.mkdtempSync(path.join(os.tmpdir(), 'wrapper-proxy-request-')));
    // The platform sets the pnpm store, so a ready request that names it is
    // refused; the proxy contract is checked on the remaining env.
    delete request.materialized.env[PNPM_STORE_ENV_VAR];
    request.runtimeCredentialProxy = {
      handle: 'stable-proxy-handle',
      targets: {
        backendBaseUrl: 'https://worker.example.com',
        providerBaseUrl: 'https://worker.example.com',
        sessionIngestBaseUrl: 'https://worker.example.com',
      },
    };
    expect(isWrapperSessionReadyRequest(request)).toBe(true);
    expect(
      isWrapperSessionReadyRequest({
        ...request,
        materialized: { ...request.materialized, env: { SESSION_HOME: '/tmp/other-home' } },
      })
    ).toBe(false);
    expect(
      isWrapperSessionReadyRequest({
        ...request,
        runtimeCredentialProxy: { ...request.runtimeCredentialProxy, credential: 'backing-token' },
      })
    ).toBe(false);
    for (const [requiredKey, wrongKey] of [
      ['backendBaseUrl', 'backendUrl'],
      ['providerBaseUrl', 'providerUrl'],
      ['sessionIngestBaseUrl', 'ingestUrl'],
    ]) {
      expect(
        isWrapperSessionReadyRequest({
          ...request,
          runtimeCredentialProxy: {
            handle: 'stable-proxy-handle',
            targets: Object.fromEntries(
              Object.entries(request.runtimeCredentialProxy.targets).map(([key, value]) => [
                key === requiredKey ? wrongKey : key,
                value,
              ])
            ),
          },
        })
      ).toBe(false);
    }
    expect(
      isWrapperSessionReadyRequest({
        ...request,
        runtimeCredentialProxy: {
          handle: 'stable-proxy-handle',
          targets: { backendBaseUrl: 'not-a-url' },
        },
      })
    ).toBe(false);
  });

  it('grants root:workloadGid 0750/0640 read access on attachment root, session dir, and materialized files', async () => {
    const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'attach-gid-'));
    const attachmentRoot = path.join(tmpRoot, 'attachments');
    const localPath = path.join(attachmentRoot, 'sess_1', 'note.txt');

    const getuidSpy = spyOn(process, 'getuid').mockReturnValue(0);
    const chownCalls: Array<[number, number]> = [];
    const chmodCalls: number[] = [];
    const fchownSpy = spyOn(fs, 'fchownSync').mockImplementation((_fd, uid, gid) => {
      chownCalls.push([uid, gid]);
    });
    const fchmodSpy = spyOn(fs, 'fchmodSync').mockImplementation((_fd, mode) => {
      if (Number(mode) !== 0o700) chmodCalls.push(Number(mode));
    });

    try {
      expect(ensureAttachmentRoot(attachmentRoot, 10002)).toBe(true);
      expect(chownCalls).toEqual([[0, 10002]]);
      expect(chmodCalls).toEqual([0o750]);

      chownCalls.length = 0;
      chmodCalls.length = 0;

      const prompt: WrapperPromptRequest = {
        message: {
          id: 'msg_1',
          prompt: 'read this',
          attachments: [
            {
              filename: 'note.txt',
              mime: 'text/plain',
              signedUrl: 'https://example.test/note.txt',
              localPath,
            },
          ],
        },
        session: {
          ingestUrl: 'wss://worker.example.com/sessions/user/agent/ingest',
          workerAuthToken: 'token',
          wrapperRunId: 'wr_test',
          wrapperGeneration: 1,
          wrapperConnectionId: 'conn_test',
        },
      };

      const materialized = await materializePromptAttachments(prompt, {
        attachmentRoot,
        workloadGid: 10002,
        fetch: (async () =>
          new Response('hello attachment', {
            status: 200,
            headers: { 'content-type': 'text/plain' },
          })) as unknown as typeof fetch,
      });

      expect(materialized.message.parts?.some(part => part.type === 'file')).toBe(true);
      // attachmentRoot (0750), sess_1 dir (0750), and note.txt file (0640) all owned by root:10002
      expect(chownCalls).toEqual([
        [0, 10002],
        [0, 10002],
        [0, 10002],
      ]);
      // openTrustedFileAt creates note.txt 0600 first, then grantAttachmentGroupAccess sets 0640
      expect(chmodCalls).toEqual([0o750, 0o750, 0o600, 0o640]);
    } finally {
      getuidSpy.mockRestore();
      fchownSpy.mockRestore();
      fchmodSpy.mockRestore();
      await fsp.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
