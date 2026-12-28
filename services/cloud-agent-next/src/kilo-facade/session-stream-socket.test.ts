import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SandboxSessionV2 } from '../control-plane/session/session-do.js';
import {
  openSessionStreamSocket,
  type OpenSessionStreamSocketParams,
} from './session-stream-socket.js';

function workerdSocket() {
  let accepted = false;
  const calls: Array<{ code: number | undefined; reason: string | undefined }> = [];
  const socket = Object.assign(new EventTarget(), {
    accept: vi.fn(() => {
      if (accepted) throw new Error('InvalidStateError: already accepted');
      accepted = true;
    }),
    close: vi.fn((code?: number, reason?: string) => {
      if (!accepted) throw new Error('InvalidStateError: close before accept');
      calls.push({ code, reason });
    }),
  });
  return {
    socket,
    accepted: () => accepted,
    closeCalls: calls,
    upgrade: () => Object.assign(new Response(null), { webSocket: socket }),
  };
}

function params(
  fetch: (request: Request) => Promise<Response>,
  overrides: Partial<OpenSessionStreamSocketParams> = {}
): OpenSessionStreamSocketParams {
  return {
    stub: { fetch } as unknown as DurableObjectStub<SandboxSessionV2>,
    search: '?bootstrap=true',
    operationName: 'test-stream',
    onMessage: vi.fn(),
    onEnd: vi.fn(),
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('openSessionStreamSocket', () => {
  it('reroutes messages and close notifications on a normal upgrade', async () => {
    const fake = workerdSocket();
    const onMessage = vi.fn();
    const onEnd = vi.fn();
    const result = await openSessionStreamSocket(
      params(async () => fake.upgrade(), { onMessage, onEnd })
    );

    expect(result.kind).toBe('open');
    expect(fake.socket.accept).toHaveBeenCalledOnce();
    fake.socket.dispatchEvent(new MessageEvent('message', { data: '{"a":1}' }));
    fake.socket.dispatchEvent(new MessageEvent('message', { data: 'not-json' }));
    fake.socket.dispatchEvent(new MessageEvent('message', { data: 42 }));
    expect(onMessage).toHaveBeenCalledExactlyOnceWith({ a: 1 });

    if (result.kind !== 'open') throw new Error('expected open result');
    result.socket.close();
    expect(fake.closeCalls).toEqual([{ code: 1000, reason: 'Session stream closed' }]);
    fake.socket.dispatchEvent(new Event('close'));
    fake.socket.dispatchEvent(new Event('error'));
    expect(onEnd).toHaveBeenCalledTimes(2);
  });

  it('accepts a 404 upgrade socket before closing it and reports stopped', async () => {
    const fake = workerdSocket();
    const result = await openSessionStreamSocket(
      params(async () =>
        Object.assign(new Response(null, { status: 404 }), { webSocket: fake.socket })
      )
    );

    expect(result).toEqual({ kind: 'stopped' });
    expect(fake.socket.accept).toHaveBeenCalledOnce();
    expect(fake.closeCalls).toEqual([{ code: 1000, reason: 'Session stream stopped' }]);
  });

  it('reports stopped on a 404 without a websocket', async () => {
    const result = await openSessionStreamSocket(
      params(async () => new Response(null, { status: 404 }))
    );
    expect(result).toEqual({ kind: 'stopped' });
  });

  it('reports unavailable when an upgrade has no websocket', async () => {
    const result = await openSessionStreamSocket(
      params(async () => new Response(null, { status: 502 }))
    );
    expect(result).toEqual({ kind: 'unavailable' });
  });

  it('aborts the upgrade request when the open deadline expires', async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const aborted = Promise.withResolvers<void>();
    const fetch = vi.fn((request: Request) => {
      signal = request.signal;
      return new Promise<Response>((_, reject) => {
        request.signal.addEventListener('abort', () => {
          aborted.resolve();
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    });

    const opening = openSessionStreamSocket(params(fetch));
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(opening).resolves.toEqual({ kind: 'unavailable' });
    expect(signal?.aborted).toBe(true);
    await aborted.promise;
    await vi.advanceTimersByTimeAsync(0);
  });

  it('accepts and closes a socket that resolves after the open deadline', async () => {
    vi.useFakeTimers();
    const fake = workerdSocket();
    const late = Promise.withResolvers<Response>();
    let signal: AbortSignal | undefined;

    const opening = openSessionStreamSocket(
      params(request => {
        signal = request.signal;
        return late.promise;
      })
    );
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(opening).resolves.toEqual({ kind: 'unavailable' });
    expect(signal?.aborted).toBe(true);
    expect(fake.socket.close).not.toHaveBeenCalled();

    late.resolve(fake.upgrade());
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.socket.accept).toHaveBeenCalledOnce();
    expect(fake.closeCalls).toEqual([{ code: 1000, reason: 'Session stream open timed out' }]);
  });

  it('aborts the upgrade request when the fetch fails immediately', async () => {
    let signal: AbortSignal | undefined;
    const result = await openSessionStreamSocket(
      params(async request => {
        signal = request.signal;
        throw new Error('502 Bad Gateway');
      })
    );

    expect(result).toEqual({ kind: 'unavailable' });
    expect(signal?.aborted).toBe(true);
  });
});
