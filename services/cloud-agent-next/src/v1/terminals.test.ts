import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../sandbox-control/diagnostics.js', () => ({ logControlDiagnostic: vi.fn() }));

import { logControlDiagnostic } from '../sandbox-control/diagnostics.js';
import type { V1Auth } from './auth.js';
import { relayAuthorized } from './terminals.js';

type Listener = (event: unknown) => void;

class FakeSocket {
  readonly sent: unknown[] = [];
  readonly closes: Array<{ code: number; reason: string }> = [];
  private closed = false;
  private readonly listeners = new Map<string, Listener[]>();

  accept(): void {}

  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  send(data: unknown): void {
    this.sent.push(data);
  }

  close(code: number, reason: string): void {
    if (this.closed) throw new TypeError('WebSocket already closed');
    if (new TextEncoder().encode(reason).length > 123) throw new TypeError('Reason too long');
    this.closed = true;
    this.closes.push({ code, reason });
  }

  emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

const auth = (revalidate: V1Auth['revalidate']) =>
  ({
    previewCredential: { exp: Math.floor(Date.now() / 1000) + 3600 },
    revalidate,
  }) as Pick<V1Auth, 'previewCredential' | 'revalidate'>;

describe('relayAuthorized', () => {
  beforeEach(() => {
    vi.mocked(logControlDiagnostic).mockClear();
  });

  it('waits for one pending revalidation in both directions and closes with 4001 when revoked', async () => {
    vi.useFakeTimers();
    try {
      const client = new FakeSocket();
      const upstream = new FakeSocket();
      const result = Promise.withResolvers<boolean>();
      const revalidate = vi.fn(() => result.promise);
      const now = Date.now();
      relayAuthorized(
        client as unknown as WebSocket,
        upstream as unknown as WebSocket,
        auth(revalidate)
      );
      vi.setSystemTime(now + 60_000);
      client.emit('message', { data: 'from client' });
      upstream.emit('message', { data: 'from wrapper' });
      await vi.advanceTimersByTimeAsync(0);
      expect(upstream.sent).toEqual([]);
      expect(client.sent).toEqual([]);
      expect(revalidate).toHaveBeenCalledTimes(1);

      result.resolve(false);
      await vi.advanceTimersByTimeAsync(0);
      expect(client.closes).toEqual([{ code: 4001, reason: 'Credential revoked' }]);
      expect(upstream.closes).toEqual([{ code: 4001, reason: 'Credential revoked' }]);
      expect(upstream.sent).toEqual([]);
      expect(client.sent).toEqual([]);
      expect(logControlDiagnostic).toHaveBeenCalledWith(
        'cloud_agent_sandbox_v1_stream_terminated',
        { route: 'terminal', reason: 'credential_revoked' },
        'warn'
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('checks revalidation on the first frame', async () => {
    vi.useFakeTimers();
    try {
      const client = new FakeSocket();
      const upstream = new FakeSocket();
      const result = Promise.withResolvers<boolean>();
      const revalidate = vi.fn(() => result.promise);
      relayAuthorized(
        client as unknown as WebSocket,
        upstream as unknown as WebSocket,
        auth(revalidate)
      );
      client.emit('message', { data: 'first' });
      await vi.advanceTimersByTimeAsync(0);
      expect(revalidate).toHaveBeenCalledTimes(1);
      result.resolve(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(upstream.sent).toEqual(['first']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes with 1013 and logs when the authorization check is unavailable', async () => {
    vi.useFakeTimers();
    try {
      const client = new FakeSocket();
      const upstream = new FakeSocket();
      const revalidate = vi.fn(async () => {
        throw new Error('authorization unavailable');
      });
      const now = Date.now();
      relayAuthorized(
        client as unknown as WebSocket,
        upstream as unknown as WebSocket,
        auth(revalidate)
      );
      vi.setSystemTime(now + 60_000);
      client.emit('message', { data: 'from client' });
      await vi.advanceTimersByTimeAsync(0);
      expect(client.closes).toEqual([{ code: 1013, reason: 'Authorization check unavailable' }]);
      expect(upstream.closes).toEqual([{ code: 1013, reason: 'Authorization check unavailable' }]);
      expect(logControlDiagnostic).toHaveBeenCalledWith(
        'cloud_agent_sandbox_v1_stream_terminated',
        { route: 'terminal', reason: 'revalidation_unavailable' },
        'warn'
      );
    } finally {
      vi.useRealTimers();
    }
  });
});
