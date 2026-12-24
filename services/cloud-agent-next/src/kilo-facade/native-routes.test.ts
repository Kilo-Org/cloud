import { describe, expect, it, vi } from 'vitest';
import {
  classifyCollectionPath,
  classifyNativeRoute,
  classifySessionSuffix,
  parseNativeAnswerBody,
  parseNativeCommandBody,
} from './native-routes.js';

const kiloSessionId = 'ses_12345678901234567890123456';

describe('classifyNativeRoute', () => {
  it('maps the session-scoped read suffixes', () => {
    expect(classifySessionSuffix('GET', '/todo')).toEqual({
      kind: 'read',
      operation: { name: 'session.todo' },
      scope: 'session',
    });
    expect(classifySessionSuffix('GET', '/diff')).toMatchObject({
      operation: { name: 'session.diff' },
    });
  });

  it('does not classify a mutating method as a read', () => {
    expect(classifySessionSuffix('POST', '/todo')).toBeNull();
  });

  it('recognizes the command intent and leaves the body empty for parsing', () => {
    expect(classifyNativeRoute('POST', `/session/${kiloSessionId}/command`, kiloSessionId)).toEqual(
      {
        kind: 'command',
        body: { command: '' },
      }
    );
  });

  it('maps collection reads to the directory-scoped selector', () => {
    expect(classifyCollectionPath('GET', '/session/status')).toMatchObject({
      operation: { name: 'session.status' },
      scope: 'collection',
    });
    expect(classifyCollectionPath('GET', '/question')).toMatchObject({
      operation: { name: 'question.list' },
    });
    expect(classifyCollectionPath('GET', '/permission')).toMatchObject({
      operation: { name: 'permission.list' },
    });
  });

  it('classifies question and permission answers by encoded id', () => {
    expect(classifyCollectionPath('POST', '/question/que_1/reply')).toEqual({
      kind: 'answering',
      reply: { action: 'question.reply', questionId: 'que_1', answers: [] },
    });
    expect(classifyCollectionPath('POST', '/question/que_1/reject')).toEqual({
      kind: 'answering',
      reply: { action: 'question.reject', questionId: 'que_1' },
    });
    expect(classifyCollectionPath('POST', '/permission/per_1/reply')).toEqual({
      kind: 'answering',
      reply: { action: 'permission.reply', permissionId: 'per_1', response: 'once' },
    });
  });

  it('rejects unknown native paths instead of proxying them', () => {
    expect(classifyCollectionPath('GET', '/session/status/extra')).toBeNull();
    expect(classifyCollectionPath('POST', '/question/que_1/answer')).toBeNull();
    expect(classifySessionSuffix('GET', '/files')).toBeNull();
  });
});

function request(body: unknown): Request {
  return new Request('http://worker.test/kilo/question/que_1/reply', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

describe('native body parsing', () => {
  it('keeps the question id from the path and takes answers from the body', async () => {
    const route = classifyCollectionPath('POST', '/question/que_1/reply');
    if (route?.kind !== 'answering') throw new Error('expected answering route');
    await expect(parseNativeAnswerBody(request({ answers: [['first']] }), route)).resolves.toEqual({
      ok: true,
      reply: { action: 'question.reply', questionId: 'que_1', answers: [['first']] },
    });
  });

  it('accepts a question rejection without a body, as the native SDK sends it', async () => {
    const route = classifyCollectionPath('POST', '/question/que_1/reject');
    if (route?.kind !== 'answering') throw new Error('expected answering route');
    await expect(
      parseNativeAnswerBody(
        new Request('http://worker.test/kilo/question/que_1/reject', { method: 'POST' }),
        route
      )
    ).resolves.toEqual({ ok: true, reply: { action: 'question.reject', questionId: 'que_1' } });
  });

  it('rejects an unsupported reply body', async () => {
    const route = classifyCollectionPath('POST', '/permission/per_1/reply');
    if (route?.kind !== 'answering') throw new Error('expected answering route');
    await expect(parseNativeAnswerBody(request({ reply: 'maybe' }), route)).resolves.toMatchObject({
      ok: false,
      status: 400,
    });
  });

  it('stops reading a chunked body at the cap', async () => {
    let sentBytes = 0;
    const chunk = new Uint8Array(64 * 1024).fill(0x20);
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          // 8 MiB, thirty-two times the cap: a buffering reader would consume all of it.
          if (sentBytes >= 8 * 1024 * 1024) return controller.close();
          sentBytes += chunk.byteLength;
          controller.enqueue(chunk);
        },
      },
      { highWaterMark: 0 }
    );
    const response = await parseNativeCommandBody(
      new Request('http://worker.test/kilo/session/ses_1/command', {
        method: 'POST',
        body,
        duplex: 'half',
      } as RequestInit)
    );
    expect(response).toMatchObject({ ok: false, status: 413, code: 'KILO_REQUEST_TOO_LARGE' });
    expect(sentBytes).toBeLessThanOrEqual(512 * 1024);
  });

  it('bounds the command body', async () => {
    const body = await parseNativeCommandBody(
      new Request('http://worker.test/kilo/session/ses_1/command', {
        method: 'POST',
        body: JSON.stringify({ command: 'commit', arguments: '-m done' }),
      })
    );
    expect(body).toEqual({
      ok: true,
      body: { command: 'commit', arguments: '-m done' },
    });
  });
});

describe('native command body failures', () => {
  const url = 'http://worker.test/kilo/session/ses_1/command';

  function settleWithinTurn<T>(promise: Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      const handle = setImmediate(() => reject(new Error('Body read did not settle')));
      promise.then(
        value => {
          clearImmediate(handle);
          resolve(value);
        },
        error => {
          clearImmediate(handle);
          reject(error);
        }
      );
    });
  }

  it('rejects a stalled command body after the read deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let markStarted!: () => void;
      const started = new Promise<void>(resolve => {
        markStarted = resolve;
      });
      const stream = new ReadableStream<Uint8Array>(
        {
          pull() {
            markStarted();
            return new Promise<void>(() => {});
          },
        },
        { highWaterMark: 0 }
      );
      const pending = parseNativeCommandBody(
        new Request(url, { method: 'POST', body: stream, duplex: 'half' } as RequestInit)
      );
      await started;
      await vi.advanceTimersByTimeAsync(30_000);
      const response = await settleWithinTurn(pending);
      expect(response).toMatchObject({ ok: false, status: 400, code: 'KILO_REQUEST_INVALID' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects a pre-aborted command body', async () => {
    const controller = new AbortController();
    controller.abort();
    const response = await parseNativeCommandBody(
      new Request(url, {
        method: 'POST',
        body: JSON.stringify({ command: 'commit' }),
        signal: controller.signal,
      })
    );
    expect(response).toMatchObject({ ok: false, status: 400, code: 'KILO_REQUEST_INVALID' });
  });

  it('rejects a command body that fails after a partial chunk', async () => {
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls === 1) {
          controller.enqueue(new Uint8Array([1]));
          return;
        }
        controller.error(new Error('stream reset'));
      },
    });
    const response = await parseNativeCommandBody(
      new Request(url, { method: 'POST', body: stream, duplex: 'half' } as RequestInit)
    );
    expect(response).toMatchObject({ ok: false, status: 400, code: 'KILO_REQUEST_INVALID' });
  });
});
