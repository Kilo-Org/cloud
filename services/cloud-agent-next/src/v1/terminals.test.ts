import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  assertWorkspaceEntitled: vi.fn(),
  requireSandbox: vi.fn(),
  requireRunning: vi.fn(),
  getSandboxControlStub: vi.fn(),
}));

vi.mock('../sandbox-control/diagnostics.js', () => ({ logControlDiagnostic: vi.fn() }));
vi.mock('./admission.js', () => ({ assertWorkspaceEntitled: mocks.assertWorkspaceEntitled }));
vi.mock('./workspaces.js', () => ({
  requireSandbox: mocks.requireSandbox,
  requireRunning: mocks.requireRunning,
}));
vi.mock('../sandbox-control/stub.js', async importOriginal => ({
  ...(await importOriginal<typeof SandboxControlStubModule>()),
  getSandboxControlStub: mocks.getSandboxControlStub,
}));

import { logControlDiagnostic } from '../sandbox-control/diagnostics.js';
import type * as SandboxControlStubModule from '../sandbox-control/stub.js';
import type { V1Auth } from './auth.js';
import { V1Failure } from './errors.js';
import { relayAuthorized, terminalHandlers } from './terminals.js';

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

const auth = (revalidate: V1Auth['revalidate'], exp?: number) =>
  ({
    previewCredential: { exp: exp ?? Math.floor(Date.now() / 1000) + 3600 },
    revalidate,
  }) as Pick<V1Auth, 'previewCredential' | 'revalidate'>;

// The gate measures its cadence and shared budget on performance.now(), so fake timers must
// control that monotonic clock as well as wall-clock Date and the timers.
function useRelayTestTimers(): void {
  vi.useFakeTimers({
    toFake: [
      'setTimeout',
      'clearTimeout',
      'setInterval',
      'clearInterval',
      'setImmediate',
      'clearImmediate',
      'Date',
      'performance',
    ],
  });
}

describe('relayAuthorized', () => {
  beforeEach(() => {
    vi.mocked(logControlDiagnostic).mockClear();
    mocks.assertWorkspaceEntitled.mockReset();
    mocks.requireSandbox.mockReset();
    mocks.requireRunning.mockReset();
    mocks.getSandboxControlStub.mockReset();
  });

  it('waits for one pending revalidation in both directions and closes with 4001 when revoked', async () => {
    useRelayTestTimers();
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
    useRelayTestTimers();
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
      expect(upstream.sent).toEqual([]);
      await vi.advanceTimersByTimeAsync(0);
      expect(revalidate).toHaveBeenCalledTimes(1);
      result.resolve(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(upstream.sent).toEqual(['first']);

      client.emit('message', { data: 'second' });
      expect(upstream.sent).toEqual(['first', 'second']);
      expect(revalidate).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes immediately when the credential is already expired', () => {
    useRelayTestTimers();
    try {
      const client = new FakeSocket();
      const upstream = new FakeSocket();
      const revalidate = vi.fn(async () => true);
      const expiredAt = Math.floor(Date.now() / 1000) - 1;
      relayAuthorized(
        client as unknown as WebSocket,
        upstream as unknown as WebSocket,
        auth(revalidate, expiredAt)
      );
      client.emit('message', { data: 'first' });
      expect(client.closes).toEqual([{ code: 4001, reason: 'Credential expired' }]);
      expect(upstream.closes).toEqual([{ code: 4001, reason: 'Credential expired' }]);
      expect(upstream.sent).toEqual([]);
      expect(revalidate).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes with 1013 and logs when the authorization check is unavailable', async () => {
    useRelayTestTimers();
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

  it('drains queued replay and exit before the upstream close when the first check allows', async () => {
    useRelayTestTimers();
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
      upstream.emit('message', { data: 'replay' });
      upstream.emit('message', { data: 'exit' });
      upstream.emit('close', { code: 1000, reason: 'Terminal exited' });
      await vi.advanceTimersByTimeAsync(0);
      expect(revalidate).toHaveBeenCalledTimes(1);
      expect(client.sent).toEqual([]);
      expect(client.closes).toEqual([]);

      result.resolve(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(client.sent).toEqual(['replay', 'exit']);
      expect(client.closes).toEqual([{ code: 1000, reason: 'Terminal exited' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops queued frames and closes 4001 when the first check revokes the credential', async () => {
    useRelayTestTimers();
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
      upstream.emit('message', { data: 'replay' });
      upstream.emit('message', { data: 'exit' });
      upstream.emit('close', { code: 1000, reason: 'Terminal exited' });
      await vi.advanceTimersByTimeAsync(0);
      expect(client.sent).toEqual([]);
      expect(client.closes).toEqual([]);

      result.resolve(false);
      await vi.advanceTimersByTimeAsync(0);
      expect(client.sent).toEqual([]);
      expect(client.closes).toEqual([{ code: 4001, reason: 'Credential revoked' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops queued frames and closes 1013 when the first check is unavailable', async () => {
    useRelayTestTimers();
    try {
      const client = new FakeSocket();
      const upstream = new FakeSocket();
      const revalidate = vi.fn(async () => {
        throw new Error('authorization unavailable');
      });
      relayAuthorized(
        client as unknown as WebSocket,
        upstream as unknown as WebSocket,
        auth(revalidate)
      );
      upstream.emit('message', { data: 'replay' });
      upstream.emit('message', { data: 'exit' });
      upstream.emit('close', { code: 1000, reason: 'Terminal exited' });
      await vi.advanceTimersByTimeAsync(0);
      expect(client.sent).toEqual([]);
      expect(client.closes).toEqual([{ code: 1013, reason: 'Authorization check unavailable' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['allow', 'revoke'] as const)(
    'drains queued frames before close after the periodic check %s',
    async outcome => {
      useRelayTestTimers();
      try {
        const client = new FakeSocket();
        const upstream = new FakeSocket();
        const first = Promise.withResolvers<boolean>();
        const second = Promise.withResolvers<boolean>();
        let calls = 0;
        const revalidate = vi.fn(() => {
          calls += 1;
          return calls === 1 ? first.promise : second.promise;
        });
        relayAuthorized(
          client as unknown as WebSocket,
          upstream as unknown as WebSocket,
          auth(revalidate)
        );
        client.emit('message', { data: 'initial' });
        await vi.advanceTimersByTimeAsync(0);
        first.resolve(true);
        await vi.advanceTimersByTimeAsync(0);
        expect(upstream.sent).toEqual(['initial']);

        await vi.advanceTimersByTimeAsync(60_000);
        upstream.emit('message', { data: 'replay' });
        upstream.emit('message', { data: 'exit' });
        upstream.emit('close', { code: 1000, reason: 'Terminal exited' });
        await vi.advanceTimersByTimeAsync(0);
        expect(revalidate).toHaveBeenCalledTimes(2);
        expect(client.sent).toEqual([]);
        expect(client.closes).toEqual([]);

        second.resolve(outcome === 'allow');
        await vi.advanceTimersByTimeAsync(0);
        if (outcome === 'allow') {
          expect(client.sent).toEqual(['replay', 'exit']);
          expect(client.closes).toEqual([{ code: 1000, reason: 'Terminal exited' }]);
        } else {
          expect(client.sent).toEqual([]);
          expect(client.closes).toEqual([{ code: 4001, reason: 'Credential revoked' }]);
        }
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it('drops queued frames when the credential expires before the drain completes', async () => {
    useRelayTestTimers();
    try {
      const client = new FakeSocket();
      const upstream = new FakeSocket();
      const exp = Math.floor(Date.now() / 1000) + 60;
      const revalidate = vi.fn(async () => true);
      relayAuthorized(
        client as unknown as WebSocket,
        upstream as unknown as WebSocket,
        auth(revalidate, exp)
      );
      client.emit('message', { data: 'initial' });
      await vi.advanceTimersByTimeAsync(0);
      expect(upstream.sent).toEqual(['initial']);
      expect(revalidate).toHaveBeenCalledTimes(1);

      vi.setSystemTime(exp * 1000);
      upstream.emit('message', { data: 'replay' });
      upstream.emit('message', { data: 'exit' });
      upstream.emit('close', { code: 1000, reason: 'Terminal exited' });
      await vi.advanceTimersByTimeAsync(0);
      expect(revalidate).toHaveBeenCalledTimes(1);
      expect(client.sent).toEqual([]);
      expect(client.closes).toEqual([{ code: 4001, reason: 'Credential expired' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    {
      status: 403,
      code: 1008,
      reason: 'Workspace compute entitlement revoked',
      logReason: 'entitlement_revoked',
    },
    {
      status: 503,
      code: 1013,
      reason: 'Entitlement check unavailable',
      logReason: 'entitlement_unavailable',
    },
  ])(
    'rechecks entitlement once for concurrent frames and closes $code on $status',
    async ({ status, code, reason, logReason }) => {
      useRelayTestTimers();
      try {
        const client = new FakeSocket();
        const upstream = new FakeSocket();
        const entitlement = Promise.withResolvers<void>();
        const checkEntitlement = vi.fn(() => entitlement.promise);
        const revalidate = vi.fn(async () => true);
        const now = Date.now();
        relayAuthorized(
          client as unknown as WebSocket,
          upstream as unknown as WebSocket,
          auth(revalidate),
          checkEntitlement
        );
        vi.setSystemTime(now + 60_000);
        client.emit('message', { data: 'from client' });
        upstream.emit('message', { data: 'from wrapper' });
        await vi.advanceTimersByTimeAsync(0);
        expect(revalidate).toHaveBeenCalledTimes(1);
        expect(checkEntitlement).toHaveBeenCalledTimes(1);
        expect(upstream.sent).toEqual([]);
        expect(client.sent).toEqual([]);

        entitlement.reject(new V1Failure(status, 'entitlement_denied', 'Denied'));
        await vi.advanceTimersByTimeAsync(0);
        expect(client.closes).toEqual([{ code, reason }]);
        expect(upstream.closes).toEqual([{ code, reason }]);
        expect(upstream.sent).toEqual([]);
        expect(client.sent).toEqual([]);
        expect(logControlDiagnostic).toHaveBeenCalledWith(
          'cloud_agent_sandbox_v1_stream_terminated',
          { route: 'terminal', reason: logReason },
          'warn'
        );
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it('runs the credential check before entitlement and advances lastCheck only after both allow', async () => {
    useRelayTestTimers();
    try {
      const client = new FakeSocket();
      const upstream = new FakeSocket();
      const revalidate = vi.fn(async () => true);
      const checkEntitlement = vi.fn(async () => undefined);
      relayAuthorized(
        client as unknown as WebSocket,
        upstream as unknown as WebSocket,
        auth(revalidate),
        checkEntitlement
      );
      client.emit('message', { data: 'first' });
      await vi.advanceTimersByTimeAsync(0);
      expect(upstream.sent).toEqual(['first']);
      expect(checkEntitlement).toHaveBeenCalledTimes(1);

      client.emit('message', { data: 'second' });
      await vi.advanceTimersByTimeAsync(0);
      expect(upstream.sent).toEqual(['first', 'second']);
      expect(revalidate).toHaveBeenCalledTimes(1);
      expect(checkEntitlement).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(60_000);
      client.emit('message', { data: 'third' });
      await vi.advanceTimersByTimeAsync(0);
      expect(upstream.sent).toEqual(['first', 'second', 'third']);
      expect(revalidate).toHaveBeenCalledTimes(2);
      expect(checkEntitlement).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes an open connect terminal with 1008 when workspace entitlement is revoked', async () => {
    const created: Array<[FakeSocket, FakeSocket]> = [];
    const terminalId = '00000000-0000-4000-8000-000000000001';
    const wsGlobal = globalThis as unknown as Record<string, unknown>;
    const originalPair = wsGlobal.WebSocketPair;
    const originalResponse = globalThis.Response;
    wsGlobal.WebSocketPair = class {
      0: FakeSocket;
      1: FakeSocket;
      constructor() {
        this[0] = new FakeSocket();
        this[1] = new FakeSocket();
        created.push([this[0], this[1]]);
      }
    } as unknown as typeof WebSocketPair;
    globalThis.Response = class {
      readonly status: number;
      constructor(
        readonly body: unknown,
        init?: { status?: number; webSocket?: unknown }
      ) {
        this.status = init?.status ?? 200;
      }
    } as unknown as typeof Response;
    try {
      const request = new Request(
        `https://example.test/v1/sandboxes/sb/terminals/${terminalId}/connect`,
        { headers: { Upgrade: 'websocket' } }
      );
      const connectAuth = {
        principal: { userId: 'user-1', orgId: null },
        previewCredential: { exp: Math.floor(Date.now() / 1000) + 3600 },
        revalidate: async () => true,
      } as V1Auth;
      const context = {
        env: {},
        req: {
          raw: request,
          param: (name: string) => (name === 'id' ? 'sb' : terminalId),
          header: (name: string) => (name.toLowerCase() === 'upgrade' ? 'websocket' : undefined),
        },
      };
      const handle = {
        status: 'running',
        sandboxId: 'sandbox-1',
        runtime: { workspace: { spec: {} } },
      };
      mocks.requireSandbox.mockResolvedValue(handle);
      mocks.assertWorkspaceEntitled
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new V1Failure(403, 'byoc_or_paid_compute_required', 'Revoked'));
      const upstream = new FakeSocket();
      mocks.getSandboxControlStub.mockReturnValue({
        fetch: vi.fn(async () => ({ status: 101, webSocket: upstream })),
      });

      const response = await terminalHandlers['GET /v1/sandboxes/:id/terminals/:tid/connect'](
        context as never,
        connectAuth
      );
      expect(response.status).toBe(101);
      expect(mocks.assertWorkspaceEntitled).toHaveBeenCalledTimes(1);
      const [, server] = created[0]!;
      server.emit('message', { data: 'ls' });
      await new Promise(resolve => setTimeout(resolve, 0));

      expect(mocks.assertWorkspaceEntitled).toHaveBeenCalledTimes(2);
      expect(server.closes).toEqual([
        { code: 1008, reason: 'Workspace compute entitlement revoked' },
      ]);
      expect(upstream.closes).toEqual([
        { code: 1008, reason: 'Workspace compute entitlement revoked' },
      ]);
      expect(upstream.sent).toEqual([]);
    } finally {
      wsGlobal.WebSocketPair = originalPair;
      globalThis.Response = originalResponse;
    }
  });

  it('drops queued frames in both directions and closes 4001 when revalidation succeeds after expiry', async () => {
    useRelayTestTimers();
    try {
      const client = new FakeSocket();
      const upstream = new FakeSocket();
      const exp = Math.floor(Date.now() / 1000) + 60;
      const result = Promise.withResolvers<boolean>();
      const revalidate = vi.fn(() => result.promise);
      relayAuthorized(
        client as unknown as WebSocket,
        upstream as unknown as WebSocket,
        auth(revalidate, exp)
      );
      client.emit('message', { data: 'from client' });
      upstream.emit('message', { data: 'from wrapper' });
      await vi.advanceTimersByTimeAsync(0);
      expect(revalidate).toHaveBeenCalledTimes(1);
      expect(upstream.sent).toEqual([]);
      expect(client.sent).toEqual([]);

      vi.setSystemTime(exp * 1000);
      result.resolve(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(client.sent).toEqual([]);
      expect(upstream.sent).toEqual([]);
      expect(client.closes).toEqual([{ code: 4001, reason: 'Credential expired' }]);
      expect(upstream.closes).toEqual([{ code: 4001, reason: 'Credential expired' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes with 1013 when revalidation stalls past the timeout', async () => {
    useRelayTestTimers();
    try {
      const client = new FakeSocket();
      const upstream = new FakeSocket();
      let signal: AbortSignal | undefined;
      const revalidate = vi.fn((checkSignal?: AbortSignal) => {
        signal = checkSignal;
        return new Promise<boolean>(() => {});
      });
      relayAuthorized(
        client as unknown as WebSocket,
        upstream as unknown as WebSocket,
        auth(revalidate)
      );
      client.emit('message', { data: 'from client' });
      upstream.emit('message', { data: 'from wrapper' });
      await vi.advanceTimersByTimeAsync(0);
      expect(revalidate).toHaveBeenCalledTimes(1);
      expect(signal?.aborted).toBe(false);
      expect(client.closes).toEqual([]);
      expect(upstream.sent).toEqual([]);
      expect(client.sent).toEqual([]);

      await vi.advanceTimersByTimeAsync(9_999);
      expect(client.closes).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(client.closes).toEqual([{ code: 1013, reason: 'Authorization check unavailable' }]);
      expect(upstream.closes).toEqual([{ code: 1013, reason: 'Authorization check unavailable' }]);
      expect(upstream.sent).toEqual([]);
      expect(client.sent).toEqual([]);
      expect(signal?.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      expect(logControlDiagnostic).toHaveBeenCalledWith(
        'cloud_agent_sandbox_v1_stream_terminated',
        { route: 'terminal', reason: 'revalidation_unavailable' },
        'warn'
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes with 1013 when the entitlement check stalls past the timeout', async () => {
    useRelayTestTimers();
    try {
      const client = new FakeSocket();
      const upstream = new FakeSocket();
      let signal: AbortSignal | undefined;
      const revalidate = vi.fn(async () => true);
      const checkEntitlement = vi.fn((checkSignal?: AbortSignal) => {
        signal = checkSignal;
        return new Promise<void>(() => {});
      });
      relayAuthorized(
        client as unknown as WebSocket,
        upstream as unknown as WebSocket,
        auth(revalidate),
        checkEntitlement
      );
      client.emit('message', { data: 'from client' });
      await vi.advanceTimersByTimeAsync(0);
      expect(revalidate).toHaveBeenCalledTimes(1);
      expect(checkEntitlement).toHaveBeenCalledTimes(1);
      expect(signal?.aborted).toBe(false);
      expect(client.closes).toEqual([]);

      await vi.advanceTimersByTimeAsync(9_999);
      expect(client.closes).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(client.closes).toEqual([{ code: 1013, reason: 'Entitlement check unavailable' }]);
      expect(upstream.closes).toEqual([{ code: 1013, reason: 'Entitlement check unavailable' }]);
      expect(upstream.sent).toEqual([]);
      expect(client.sent).toEqual([]);
      expect(signal?.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      expect(logControlDiagnostic).toHaveBeenCalledWith(
        'cloud_agent_sandbox_v1_stream_terminated',
        { route: 'terminal', reason: 'entitlement_unavailable' },
        'warn'
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('shares one ten-second budget between revalidation and entitlement', async () => {
    useRelayTestTimers();
    try {
      const client = new FakeSocket();
      const upstream = new FakeSocket();
      const revalidate = vi.fn(
        () => new Promise<boolean>(resolve => setTimeout(() => resolve(true), 6_000))
      );
      const checkEntitlement = vi.fn(() => new Promise<void>(() => {}));
      relayAuthorized(
        client as unknown as WebSocket,
        upstream as unknown as WebSocket,
        auth(revalidate),
        checkEntitlement
      );
      client.emit('message', { data: 'from client' });
      await vi.advanceTimersByTimeAsync(6_000);
      expect(revalidate).toHaveBeenCalledTimes(1);
      expect(checkEntitlement).toHaveBeenCalledTimes(1);
      expect(client.closes).toEqual([]);

      await vi.advanceTimersByTimeAsync(3_999);
      expect(client.closes).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(client.closes).toEqual([{ code: 1013, reason: 'Entitlement check unavailable' }]);
      expect(upstream.closes).toEqual([{ code: 1013, reason: 'Entitlement check unavailable' }]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { name: 'backward', stepMs: -60_000 },
    { name: 'forward', stepMs: 60_000 },
  ])('keeps the shared budget across a $name wall-clock step', async ({ stepMs }) => {
    useRelayTestTimers();
    try {
      const client = new FakeSocket();
      const upstream = new FakeSocket();
      const revalidate = vi.fn(
        () => new Promise<boolean>(resolve => setTimeout(() => resolve(true), 6_000))
      );
      const checkEntitlement = vi.fn(() => new Promise<void>(() => {}));
      relayAuthorized(
        client as unknown as WebSocket,
        upstream as unknown as WebSocket,
        auth(revalidate),
        checkEntitlement
      );
      client.emit('message', { data: 'from client' });
      await vi.advanceTimersByTimeAsync(3_000);
      // Step only the wall clock; the fake monotonic performance clock still tracks the timers.
      vi.setSystemTime(Date.now() + stepMs);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(revalidate).toHaveBeenCalledTimes(1);
      expect(checkEntitlement).toHaveBeenCalledTimes(1);
      expect(client.closes).toEqual([]);

      await vi.advanceTimersByTimeAsync(3_999);
      expect(client.closes).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(client.closes).toEqual([{ code: 1013, reason: 'Entitlement check unavailable' }]);
      expect(upstream.closes).toEqual([{ code: 1013, reason: 'Entitlement check unavailable' }]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts an in-flight check on socket close without logging unavailability', async () => {
    useRelayTestTimers();
    try {
      const client = new FakeSocket();
      const upstream = new FakeSocket();
      let signal: AbortSignal | undefined;
      const revalidate = vi.fn((checkSignal?: AbortSignal) => {
        signal = checkSignal;
        return new Promise<boolean>(() => {});
      });
      relayAuthorized(
        client as unknown as WebSocket,
        upstream as unknown as WebSocket,
        auth(revalidate)
      );
      client.emit('message', { data: 'from client' });
      await vi.advanceTimersByTimeAsync(0);
      expect(revalidate).toHaveBeenCalledTimes(1);
      expect(signal?.aborted).toBe(false);

      client.emit('close', { code: 1000, reason: 'client closed' });
      await vi.advanceTimersByTimeAsync(0);
      expect(signal?.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      expect(logControlDiagnostic).not.toHaveBeenCalled();
      expect(upstream.closes).toEqual([{ code: 1000, reason: 'client closed' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('suppresses late rejections after timeout and socket close', async () => {
    useRelayTestTimers();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const timedOutClient = new FakeSocket();
      const timedOutUpstream = new FakeSocket();
      const lateTimeout = Promise.withResolvers<boolean>();
      relayAuthorized(
        timedOutClient as unknown as WebSocket,
        timedOutUpstream as unknown as WebSocket,
        auth(() => lateTimeout.promise)
      );
      timedOutClient.emit('message', { data: 'from client' });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(timedOutClient.closes[0]?.code).toBe(1013);

      const closedClient = new FakeSocket();
      const closedUpstream = new FakeSocket();
      const lateClose = Promise.withResolvers<void>();
      relayAuthorized(
        closedClient as unknown as WebSocket,
        closedUpstream as unknown as WebSocket,
        auth(async () => true),
        () => lateClose.promise
      );
      closedClient.emit('message', { data: 'from client' });
      await vi.advanceTimersByTimeAsync(0);
      closedClient.emit('close', { code: 1000, reason: 'client closed' });
      await vi.advanceTimersByTimeAsync(0);

      lateTimeout.reject(new Error('late revalidation failure'));
      lateClose.reject(new Error('late entitlement failure'));
      vi.useRealTimers();
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      vi.useRealTimers();
    }
  });
});
