import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https';
import { connect as connectTls } from 'node:tls';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AWS_STACK_PROXY_MAX_GRAPHQL_BODY_BYTES,
  AWS_STACK_PROXY_PROTOCOL_VERSION,
  type AwsStackProxyGrant,
  type AwsStackProxyMessage,
  type AwsStackProxyWorkerMessage,
} from '@kilocode/worker-utils/aws-stack-proxy';
import { buildEgressAuditRequest } from '@kilocode/worker-utils/egress-audit';
import { createEgressDiagnostics } from './egress-diagnostics.js';
import { ControlPlaneUnavailable } from './egress-lease.js';
import { createHostCertificates, createProxyAuthority } from './host-certificates.js';
import { fetchAtAddress } from './https-transport.js';
import {
  createStackLink,
  MAX_BODY_CARRYING_DECISIONS,
  MAX_BODY_CARRYING_DECISIONS_PER_SANDBOX,
  MAX_PENDING_EGRESS_DIAGNOSTICS,
  type LinkSocket,
} from './stack-link.js';
import { createOwnershipMonitor, flushDiagnosticsOnAbort } from './stack-proxy.js';
import { createTransparentTlsServer } from './transparent-tls.js';
const installationId = '00000000-0000-4000-8000-000000000000';
const nonce = 'n'.repeat(43);
/** The sandbox-facing alias the Worker mints and AWS admission resolves to the capability. */
const githubAlias = `kcp1.${Buffer.from('sbx_test').toString('base64url')}.github.${'a'.repeat(64)}`;
const grant: AwsStackProxyGrant = {
  address: '10.0.1.20',
  instanceId: 'i-0123456789abcdef0',
  sandboxId: 'sbx_test',
  allocationId: '11111111-1111-4111-8111-111111111111',
  allocationRef: 'allocation-1',
  audit: true,
  interceptedHosts: ['github.com'],
};
const proof = {
  nonce,
  date: '20260102T030405Z',
  sessionToken: 'dG9rZW4=',
  authorization: 'signed',
};
const grantFor = (n: number): AwsStackProxyGrant => ({
  ...grant,
  address: `10.0.1.2${n}`,
  sandboxId: `sbx_${n}`,
  allocationId: `11111111-1111-4111-8111-${String(n).padStart(12, '0')}`,
  allocationRef: `allocation-${n}`,
});
const graphqlRequest = () =>
  new Request('https://api.github.com/graphql', {
    method: 'POST',
    headers: { authorization: `Bearer ${githubAlias}`, 'content-type': 'application/json' },
    body: JSON.stringify({ query: 'query { viewer { login } }' }),
  });
/** A GraphQL POST whose body stalls in `pull` until the reader cancels it. */
function stalledGraphqlRequest(): Request {
  let release = () => {};
  const pending = new Promise<void>(resolve => {
    release = resolve;
  });
  const body = new ReadableStream<Uint8Array>({
    async pull() {
      await pending;
    },
    cancel() {
      release();
    },
  });
  const init: RequestInit & { duplex: 'half' } = {
    method: 'POST',
    headers: { authorization: `Bearer ${githubAlias}`, 'content-type': 'application/json' },
    body,
    duplex: 'half',
  };
  return new Request('https://api.github.com/graphql', init);
}
/** Fails fast when a request that should be refused instead waits for a Worker reply. */
async function refusedResponse(
  call: (signal: AbortSignal) => Promise<Response>
): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 100);
  try {
    return await call(controller.signal);
  } finally {
    clearTimeout(timeout);
  }
}
/** Answers SCM decisions with a forward and signs commit requests. */
function authorizeScmAndSign(socket: FakeSocket) {
  const send = socket.send.bind(socket);
  socket.send = data => {
    send(data);
    const message = JSON.parse(data) as AwsStackProxyMessage;
    if (message.type === 'scm')
      queueMicrotask(() =>
        socket.receive({
          type: 'scm_result',
          id: message.id,
          result: { kind: 'forward', headers: [] },
        })
      );
    if (message.type === 'git_sign')
      queueMicrotask(() =>
        socket.receive({
          type: 'git_sign_result',
          id: message.id,
          result: { kind: 'signed', signature: 'armor' },
        })
      );
  };
}
const row = () =>
  buildEgressAuditRequest({
    requestId: crypto.randomUUID(),
    allocationRef: 'allocation-1',
    timestamp: new Date().toISOString(),
    method: 'GET',
    url: new URL('https://example.com/'),
    decision: 'allowed',
  });

type FakeSocketEvent = {
  data: unknown;
  code?: number;
  reason?: string;
  error?: unknown;
  message?: unknown;
};

class FakeSocket implements LinkSocket {
  sent: AwsStackProxyMessage[] = [];
  readyState = 1;
  closed?: number;
  /** Drops the peer's close handshake, as a half-open WebSocket can. */
  dropCloseHandshake = false;
  /** Throws from close(), as a socket with a broken close path can. */
  throwOnClose = false;
  private listeners = new Map<string, Array<(event: FakeSocketEvent) => void>>();
  constructor(readonly url: string) {}
  send(data: string) {
    if (this.closed !== undefined) throw new Error('closed');
    if (this.readyState !== 1) return;
    this.sent.push(JSON.parse(data));
  }
  close(code = 1000) {
    if (this.throwOnClose) throw new Error('close failed');
    if (this.closed !== undefined) return;
    this.readyState = 3;
    this.closed = code;
    if (!this.dropCloseHandshake) this.emitClose(code);
  }
  emitOpen() {
    this.readyState = 1;
    for (const listener of this.listeners.get('open') ?? []) listener({ data: undefined });
  }
  emitClose(code = this.closed ?? 1000) {
    for (const listener of this.listeners.get('close') ?? [])
      listener({ data: undefined, code, reason: '' });
  }
  emitError(error: unknown) {
    for (const listener of this.listeners.get('error') ?? []) listener({ data: undefined, error });
  }
  addEventListener(type: string, listener: (event: FakeSocketEvent) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  receive(message: AwsStackProxyWorkerMessage | string) {
    const data = typeof message === 'string' ? message : JSON.stringify(message);
    for (const listener of this.listeners.get('message') ?? []) listener({ data });
  }
}

async function flushMicrotasks() {
  for (let index = 0; index < 16; index += 1) await Promise.resolve();
}

/** Deterministic shuffle so the seeded fault-injection subset order is reproducible. */
function seededOrder<T>(items: readonly T[], seed: number): T[] {
  let state = seed >>> 0;
  const next = () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
  const ordered = [...items];
  for (let index = ordered.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(next() * (index + 1));
    const current = ordered[index];
    const swap = ordered[swapIndex];
    if (current === undefined || swap === undefined) continue;
    ordered[index] = swap;
    ordered[swapIndex] = current;
  }
  return ordered;
}

type FailureLog = {
  event: string;
  reason: string;
  detail?: string;
  suppressed: number;
};

function parseFailureLog(line: string | undefined): FailureLog {
  if (!line) throw new Error('Expected a failure log line');
  return JSON.parse(line) as FailureLog;
}

function link(overrides: Partial<Parameters<typeof createStackLink>[0]> = {}) {
  const sockets: FakeSocket[] = [];
  const prove = vi.fn(async () => proof);
  const upstream = vi.fn(async (_request: Request) => new Response('git-response'));
  const stack = createStackLink({
    origin: 'https://worker.example/',
    installationId,
    prove,
    upstream,
    readSecret: async () => {
      throw new Error('No secret in this test');
    },
    connect: url => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    },
    reconnectDelayMs: () => 0,
    ...overrides,
  });
  const controller = new AbortController();
  const running = stack.run(controller.signal);
  return {
    stack,
    sockets,
    prove,
    upstream,
    async stop() {
      controller.abort();
      await running;
      stack.grants.close();
    },
  };
}

async function handshake(socket: FakeSocket, grants: AwsStackProxyGrant[] = [grant]) {
  socket.receive({ type: 'challenge', nonce });
  // Wait on microtasks only: vi.waitFor advances fake timers by 50 ms per poll.
  await flushMicrotasks();
  expect(socket.sent).toContainEqual(expect.objectContaining({ type: 'proof' }));
  socket.receive({ type: 'snapshot', grants, freshForMs: 30_000 });
}

/** Answers each SCM request on the link with the given result. */
function authorizeScm(
  socket: FakeSocket,
  result: Extract<AwsStackProxyWorkerMessage, { type: 'scm_result' }>['result']
) {
  const send = socket.send.bind(socket);
  socket.send = data => {
    send(data);
    const message = JSON.parse(data) as AwsStackProxyMessage;
    if (message.type === 'scm')
      queueMicrotask(() => socket.receive({ type: 'scm_result', id: message.id, result }));
    if (message.type === 'audit')
      queueMicrotask(() =>
        socket.receive({ type: 'audit_result', id: message.id, accepted: true })
      );
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('stack proxy link', () => {
  it('proves the challenge nonce, then mirrors grants and revokes', async () => {
    const f = link();
    const [socket] = f.sockets;
    expect(socket.url).toBe(`wss://worker.example/aws-stack-proxy/${installationId}/link`);
    await handshake(socket);
    expect(f.prove).toHaveBeenCalledWith(nonce, expect.anything());
    expect(socket.sent[0]).toEqual({
      type: 'proof',
      protocolVersion: AWS_STACK_PROXY_PROTOCOL_VERSION,
      proof,
    });
    socket.receive({ type: 'grant', grant: { ...grant, address: '10.0.1.21' } });
    const order: string[] = [];
    await f.stack.grants.acquire(
      '10.0.1.20',
      'example.com',
      () => order.push('closed'),
      new AbortController().signal
    );
    const send = socket.send.bind(socket);
    socket.send = data => {
      order.push(JSON.parse(data).type);
      send(data);
    };
    socket.receive({ type: 'revoke', address: '10.0.1.20', allocationId: grant.allocationId });
    socket.receive({ type: 'revoke', address: '10.0.1.30', allocationId: grant.allocationId });
    expect(order).toEqual(['closed', 'revoked', 'revoked']);
    expect(socket.sent.slice(-2)).toEqual([
      { type: 'revoked', address: '10.0.1.20', allocationId: grant.allocationId },
      { type: 'revoked', address: '10.0.1.30', allocationId: grant.allocationId },
    ]);
    expect(f.stack.grants.lookup('10.0.1.20')).toBeUndefined();
    expect(f.stack.grants.lookup('10.0.1.21')?.sandboxId).toBe('sbx_test');
    expect(socket.closed).toBeUndefined();
    await f.stop();
  });

  it('publishes bounded egress diagnostics on a ready link and rejects invalid records', async () => {
    const f = link();
    const [socket] = f.sockets;
    await handshake(socket);
    const diagnostics = {
      intervalMs: 60_000,
      endedAt: '2026-01-01T00:00:00.000Z',
      counts: [
        {
          reason: 'listener_max_connections' as const,
          destinationBucket: 'unknown' as const,
          protocol: 'https' as const,
          count: 2,
        },
      ],
    };
    expect(f.stack.publishEgressDiagnostics(diagnostics)).toBe(true);
    expect(socket.sent.at(-1)).toEqual({ type: 'egress_diagnostics', diagnostics });
    expect(
      f.stack.publishEgressDiagnostics({
        intervalMs: 0,
        endedAt: '2026-01-01T00:00:00.000Z',
        counts: [],
      })
    ).toBe(false);
    await f.stop();
  });

  it('retains a bounded set of unsent diagnostics across reconnect', async () => {
    const f = link({ reconnectDelayMs: () => 0 });
    const [socket] = f.sockets;
    await handshake(socket);
    socket.close(4409);
    await vi.waitFor(() => expect(f.sockets.length).toBe(2));
    const second = f.sockets[1];
    if (!second) throw new Error('Missing reconnected socket');
    const reports = Array.from({ length: MAX_PENDING_EGRESS_DIAGNOSTICS + 2 }, (_, index) => ({
      intervalMs: 60_000,
      endedAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
      counts: [
        {
          reason: 'listener_max_connections' as const,
          destinationBucket: 'unknown' as const,
          protocol: 'https' as const,
          count: index + 1,
        },
      ],
    }));
    for (const report of reports) expect(f.stack.publishEgressDiagnostics(report)).toBe(false);
    await handshake(second);
    const sent = second.sent.filter(message => message.type === 'egress_diagnostics');
    expect(sent).toHaveLength(MAX_PENDING_EGRESS_DIAGNOSTICS);
    expect(
      sent.map(message =>
        message.type === 'egress_diagnostics' ? message.diagnostics.counts[0].count : 0
      )
    ).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(
      sent.map(message =>
        message.type === 'egress_diagnostics' ? message.diagnostics.endedAt : ''
      )
    ).toEqual(reports.slice(2).map(report => report.endedAt));
    await f.stop();
  });

  it('retains a diagnostics interval flushed while the socket is closing', async () => {
    const f = link({ reconnectDelayMs: () => 0 });
    const [socket] = f.sockets;
    await handshake(socket);
    socket.readyState = 2;
    const report = {
      intervalMs: 60_000,
      endedAt: '2026-01-01T00:02:00.000Z',
      counts: [
        {
          reason: 'listener_max_connections' as const,
          destinationBucket: 'unknown' as const,
          protocol: 'https' as const,
          count: 1,
        },
      ],
    };
    expect(f.stack.publishEgressDiagnostics(report)).toBe(false);
    expect(socket.sent.filter(message => message.type === 'egress_diagnostics')).toHaveLength(0);
    socket.close(4409);
    await vi.waitFor(() => expect(f.sockets.length).toBe(2));
    const second = f.sockets[1];
    if (!second) throw new Error('Missing reconnected socket');
    await handshake(second);
    expect(second.sent.filter(message => message.type === 'egress_diagnostics')).toEqual([
      { type: 'egress_diagnostics', diagnostics: report },
    ]);
    await f.stop();
  });

  it('flushes diagnostics on abort before the link closes the socket', async () => {
    const sockets: FakeSocket[] = [];
    const controller = new AbortController();
    const stack = createStackLink({
      origin: 'https://worker.example/',
      installationId,
      prove: async () => proof,
      upstream: async () => new Response('ok'),
      readSecret: async () => {
        throw new Error('No secret in this test');
      },
      connect: url => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
      },
      reconnectDelayMs: () => 0,
    });
    const diagnostics = createEgressDiagnostics({
      workerHost: 'worker.example',
      intervalMs: 3_600_000,
      onReport: report => {
        stack.publishEgressDiagnostics(report);
      },
    });
    flushDiagnosticsOnAbort(controller.signal, diagnostics);
    const running = stack.run(controller.signal);
    const socket = sockets[0];
    if (!socket) throw new Error('Missing link socket');
    await handshake(socket);
    diagnostics.record('listener_max_connections', undefined, 'https');
    controller.abort();
    await running;
    expect(socket.sent.filter(message => message.type === 'egress_diagnostics')).toHaveLength(1);
    stack.grants.close();
    diagnostics.close();
  });

  it('stops draining queued diagnostics when the socket closes mid-flush', async () => {
    const f = link({ reconnectDelayMs: () => 0 });
    const [socket] = f.sockets;
    await handshake(socket);
    socket.close(4409);
    await vi.waitFor(() => expect(f.sockets.length).toBe(2));
    const reports = ['2026-01-01T00:03:00.000Z', '2026-01-01T00:04:00.000Z'].map(endedAt => ({
      intervalMs: 60_000,
      endedAt,
      counts: [
        {
          reason: 'tunnel_closed_before_response' as const,
          destinationBucket: 'other' as const,
          protocol: 'https' as const,
          count: 1,
        },
      ],
    }));
    for (const report of reports) expect(f.stack.publishEgressDiagnostics(report)).toBe(false);
    const second = f.sockets[1];
    if (!second) throw new Error('Missing reconnected socket');
    const originalSend = second.send.bind(second);
    second.send = data => {
      originalSend(data);
      if ((JSON.parse(data) as AwsStackProxyMessage).type === 'egress_diagnostics')
        second.readyState = 2;
    };
    await handshake(second);
    expect(second.sent.filter(message => message.type === 'egress_diagnostics')).toEqual([
      { type: 'egress_diagnostics', diagnostics: reports[0] },
    ]);
    second.close(4409);
    await vi.waitFor(() => expect(f.sockets.length).toBe(3));
    const third = f.sockets[2];
    if (!third) throw new Error('Missing second reconnected socket');
    await handshake(third);
    expect(third.sent.filter(message => message.type === 'egress_diagnostics')).toEqual([
      { type: 'egress_diagnostics', diagnostics: reports[1] },
    ]);
    await f.stop();
  });

  it('sends proxyVersion and generation in proof and invokes ready/disconnect callbacks', async () => {
    const onReady = vi.fn();
    const onDisconnected = vi.fn();
    const generation = '22222222-2222-4222-8222-222222222222';
    const f = link({ proxyVersion: '2026.12.08-1', generation, onReady, onDisconnected });
    const [socket] = f.sockets;
    await handshake(socket);
    expect(socket.sent[0]).toEqual({
      type: 'proof',
      protocolVersion: AWS_STACK_PROXY_PROTOCOL_VERSION,
      proof,
      proxyVersion: '2026.12.08-1',
      generation,
    });
    expect(onReady).toHaveBeenCalledTimes(1);
    socket.close(4409);
    expect(onDisconnected).toHaveBeenCalledTimes(1);
    await f.stop();
  });

  it('active ownership monitor fences immediately when .10 or EIP is lost or IMDS fails repeatedly', async () => {
    const onLost = vi.fn();
    let state: {
      interfaceId: string;
      primaryPrivateIp: string;
      localIpv4s: string[];
      publicIp?: string;
    } = {
      interfaceId: 'eni-0123456789abcdef0',
      primaryPrivateIp: '10.84.0.25',
      localIpv4s: ['10.84.0.25', '10.84.0.10'],
      publicIp: '203.0.113.7',
    };
    const monitor = createOwnershipMonitor({
      readNetworkState: async () => state,
      proxyAddress: '10.84.0.10',
      expectedEgressIp: '203.0.113.7',
      onLost,
      intervalMs: 60_000,
    });
    expect(await monitor.check()).toBe(true);
    expect(onLost).not.toHaveBeenCalled();

    // Losing EIP must fence immediately so traffic cannot leak over an ephemeral public IP.
    state = { ...state, publicIp: '198.51.100.99' };
    expect(await monitor.check()).toBe(false);
    expect(onLost).toHaveBeenCalledTimes(1);
    expect(onLost.mock.calls[0]?.[0]).toContain('203.0.113.7');
    monitor.stop();

    // Losing .10 also fences immediately.
    const onLostPrivate = vi.fn();
    const monitor2 = createOwnershipMonitor({
      readNetworkState: async () => ({
        interfaceId: 'eni-0123456789abcdef0',
        primaryPrivateIp: '10.84.0.25',
        localIpv4s: ['10.84.0.25'],
        publicIp: '203.0.113.7',
      }),
      proxyAddress: '10.84.0.10',
      expectedEgressIp: '203.0.113.7',
      onLost: onLostPrivate,
      intervalMs: 60_000,
    });
    expect(await monitor2.check()).toBe(false);
    expect(onLostPrivate).toHaveBeenCalledTimes(1);
    monitor2.stop();

    // Repeated IMDS failures fail closed after maxConsecutiveErrors.
    const onImdsLost = vi.fn();
    const monitor3 = createOwnershipMonitor({
      readNetworkState: async () => {
        throw new Error('IMDS timeout');
      },
      proxyAddress: '10.84.0.10',
      expectedEgressIp: '203.0.113.7',
      onLost: onImdsLost,
      intervalMs: 60_000,
      maxConsecutiveErrors: 2,
    });
    expect(await monitor3.check()).toBe(true);
    expect(onImdsLost).not.toHaveBeenCalled();
    expect(await monitor3.check()).toBe(false);
    expect(onImdsLost).toHaveBeenCalledTimes(1);
    monitor3.stop();
  });
  it('closes the link on a message out of order and applies nothing', async () => {
    const f = link();
    const [first] = f.sockets;
    first.receive({ type: 'grant', grant });
    expect(first.closed).toBe(4400);
    expect(f.stack.grants.lookup('10.0.1.20')).toBeUndefined();
    await vi.waitFor(() => expect(f.sockets).toHaveLength(2));
    f.sockets[1].receive('{"type":"snapshot"');
    expect(f.sockets[1].closed).toBe(4400);
    await f.stop();
  });

  it('resolves an audit only on the Worker acknowledgement', async () => {
    const f = link({ maxPendingRequests: 1 });
    const [socket] = f.sockets;
    await expect(
      f.stack.grants.acquire('10.0.1.20', 'example.com', () => {}, new AbortController().signal)
    ).rejects.toThrow();
    await handshake(socket);
    const lease = await f.stack.grants.acquire(
      '10.0.1.20',
      'example.com',
      () => {},
      new AbortController().signal
    );
    const accepted = lease.audit(row(), new AbortController().signal);
    await expect(lease.audit(row(), new AbortController().signal)).rejects.toThrow();
    const sent = socket.sent.at(-1);
    if (sent?.type !== 'audit') throw new Error('Missing audit message');
    expect(sent).toMatchObject({ sandboxId: 'sbx_test', allocationId: grant.allocationId });
    socket.receive({ type: 'audit_result', id: sent.id, accepted: true });
    await accepted;

    const refused = lease.audit(row(), new AbortController().signal);
    const second = socket.sent.at(-1);
    if (second?.type !== 'audit') throw new Error('Missing audit message');
    socket.receive({ type: 'audit_result', id: second.id, accepted: false });
    await expect(refused).rejects.toThrow();

    const lost = lease.audit(row(), new AbortController().signal);
    socket.close(1006);
    await expect(lost).rejects.toThrow();
    await expect(lease.audit(row(), new AbortController().signal)).rejects.toThrow();
    lease.release();
    await f.stop();
  });

  it('bounds pending RPCs per sandbox without starving co-located sandboxes or leaking slots', async () => {
    const other = grantFor(1);
    const f = link({ maxPendingRequests: 4, maxPendingRequestsPerSandbox: 2 });
    const [socket] = f.sockets;
    await handshake(socket, [grant, other]);
    const leaseA = await f.stack.grants.acquire(
      grant.address,
      'example.com',
      () => {},
      new AbortController().signal
    );
    const leaseB = await f.stack.grants.acquire(
      other.address,
      'example.com',
      () => {},
      new AbortController().signal
    );
    const audits = () => socket.sent.filter(message => message.type === 'audit');
    try {
      const first = leaseA.audit(row(), new AbortController().signal);
      const second = leaseA.audit(row(), new AbortController().signal);
      await vi.waitFor(() => expect(audits()).toHaveLength(2));
      const controller = new AbortController();
      const excess = leaseA.audit(row(), controller.signal);
      const refused = excess.then(
        () => undefined,
        (error: unknown) => error
      );
      await flushMicrotasks();
      controller.abort();
      expect(await refused).toBeInstanceOf(ControlPlaneUnavailable);
      expect(audits()).toHaveLength(2);

      const fromB = leaseB.audit(row(), new AbortController().signal);
      await vi.waitFor(() => expect(audits()).toHaveLength(3));
      for (const message of audits()) {
        socket.receive({ type: 'audit_result', id: message.id, accepted: true });
      }
      await Promise.all([first, second]);
      await fromB;

      const afterRelease = leaseA.audit(row(), new AbortController().signal);
      await vi.waitFor(() => expect(audits()).toHaveLength(4));
      const last = audits().at(-1);
      if (!last) throw new Error('Missing audit message');
      socket.receive({ type: 'audit_result', id: last.id, accepted: true });
      await afterRelease;
    } finally {
      leaseA.release();
      leaseB.release();
      await f.stop();
    }
  });

  it('asks the Worker for SCM credentials per request and sends it from the proxy', async () => {
    const f = link();
    const [socket] = f.sockets;
    await handshake(socket);
    authorizeScm(socket, { kind: 'forward', headers: [['authorization', 'Basic real']] });
    const lease = await f.stack.grants.acquire(
      '10.0.1.20',
      'github.com',
      () => {},
      new AbortController().signal
    );
    const response = await lease.forwardScm(
      new Request('https://github.com/o/r.git/info/refs?service=git-upload-pack', {
        headers: {
          authorization: 'Basic placeholder',
          'private-token': 'placeholder',
          'user-agent': 'git/2.47',
          'x-kilo-egress-sandbox': 'sbx_other',
        },
      }),
      new AbortController().signal
    );
    expect(await response.text()).toBe('git-response');
    const scm = socket.sent.find(message => message.type === 'scm');
    expect(scm).toMatchObject({
      sandboxId: 'sbx_test',
      allocationId: grant.allocationId,
      method: 'GET',
      url: 'https://github.com/o/r.git/info/refs?service=git-upload-pack',
      headers: [
        ['authorization', 'Basic placeholder'],
        ['private-token', 'placeholder'],
      ],
    });
    const [request] = f.upstream.mock.calls[0];
    expect(request.url).toBe('https://github.com/o/r.git/info/refs?service=git-upload-pack');
    expect(request.headers.get('authorization')).toBe('Basic real');
    expect(request.headers.get('private-token')).toBeNull();
    expect(request.headers.get('user-agent')).toBe('git/2.47');
    expect(request.headers.get('x-kilo-egress-sandbox')).toBeNull();
    await expect(
      lease.forwardScm(new Request('https://example.com/'), new AbortController().signal)
    ).rejects.toThrow();
    lease.release();
    await f.stop();
  });

  it('carries the body for the sandbox GitHub alias and forwards it upstream', async () => {
    const f = link();
    const [socket] = f.sockets;
    await handshake(socket);
    authorizeScm(socket, { kind: 'forward', headers: [['authorization', 'token real']] });
    const lease = await f.stack.grants.acquire(
      '10.0.1.20',
      'api.github.com',
      () => {},
      new AbortController().signal
    );
    const payload = JSON.stringify({
      query: 'query { repository(owner: "o", name: "r") { id } }',
    });
    const response = await lease.forwardScm(
      new Request('https://api.github.com/graphql', {
        method: 'POST',
        headers: {
          authorization: `token ${githubAlias}`,
          'content-type': 'application/json',
        },
        body: payload,
      }),
      new AbortController().signal
    );
    expect(await response.text()).toBe('git-response');
    expect(socket.sent.find(message => message.type === 'scm')).toMatchObject({
      method: 'POST',
      url: 'https://api.github.com/graphql',
      body: {
        contentType: 'application/json',
        base64: Buffer.from(payload).toString('base64'),
      },
    });
    const [request] = f.upstream.mock.calls[0];
    expect(request.headers.get('authorization')).toBe('token real');
    expect(await request.text()).toBe(payload);
    lease.release();
    await f.stop();
  });

  it('keeps a non-GraphQL SCM body off the link and streams it upstream', async () => {
    const f = link();
    const [socket] = f.sockets;
    await handshake(socket);
    authorizeScm(socket, { kind: 'forward', headers: [['authorization', 'token real']] });
    const lease = await f.stack.grants.acquire(
      '10.0.1.20',
      'api.github.com',
      () => {},
      new AbortController().signal
    );
    const payload = JSON.stringify({ body: 'reviewed' });
    await lease.forwardScm(
      new Request('https://api.github.com/repos/o/r/issues/1/comments', {
        method: 'POST',
        headers: { authorization: 'Bearer placeholder', 'content-type': 'application/json' },
        body: payload,
      }),
      new AbortController().signal
    );
    const scm = socket.sent.find(message => message.type === 'scm');
    expect(scm).toBeDefined();
    expect(scm).not.toHaveProperty('body');
    const [request] = f.upstream.mock.calls[0];
    expect(await request.text()).toBe(payload);
    lease.release();
    await f.stop();
  });

  it('omits a GitHub GraphQL body over the cap and still asks the Worker', async () => {
    const f = link();
    const [socket] = f.sockets;
    await handshake(socket);
    authorizeScm(socket, { kind: 'forward', headers: [['authorization', 'token real']] });
    const lease = await f.stack.grants.acquire(
      '10.0.1.20',
      'api.github.com',
      () => {},
      new AbortController().signal
    );
    const oversized = AWS_STACK_PROXY_MAX_GRAPHQL_BODY_BYTES + 1;
    const response = await lease.forwardScm(
      new Request('https://api.github.com/graphql', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${githubAlias}`,
          'content-type': 'application/json',
          'content-length': String(oversized),
        },
        body: new Uint8Array(oversized),
      }),
      new AbortController().signal
    );
    expect(await response.text()).toBe('git-response');
    const scm = socket.sent.find(message => message.type === 'scm');
    expect(scm).toBeDefined();
    expect(scm).not.toHaveProperty('body');
    const [request] = f.upstream.mock.calls[0];
    expect(request.headers.get('content-length')).toBe(String(oversized));
    lease.release();
    await f.stop();
  });

  it('fails closed when an undeclared GitHub GraphQL body exceeds the cap', async () => {
    const f = link();
    const [socket] = f.sockets;
    await handshake(socket);
    authorizeScm(socket, { kind: 'forward', headers: [['authorization', 'token real']] });
    const lease = await f.stack.grants.acquire(
      '10.0.1.20',
      'api.github.com',
      () => {},
      new AbortController().signal
    );
    const response = await lease.forwardScm(
      new Request('https://api.github.com/graphql', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${githubAlias}`,
          'content-type': 'application/json',
        },
        body: new Uint8Array(AWS_STACK_PROXY_MAX_GRAPHQL_BODY_BYTES + 1),
      }),
      new AbortController().signal
    );
    expect(response.status).toBe(502);
    expect(socket.sent.some(message => message.type === 'scm')).toBe(false);
    expect(f.upstream).not.toHaveBeenCalled();
    expect(socket.closed).toBeUndefined();
    lease.release();
    await f.stop();
  });

  it('returns a denial for a GitHub GraphQL body it carried', async () => {
    const f = link();
    const [socket] = f.sockets;
    await handshake(socket);
    authorizeScm(socket, { kind: 'deny', status: 403 });
    const lease = await f.stack.grants.acquire(
      '10.0.1.20',
      'api.github.com',
      () => {},
      new AbortController().signal
    );
    const response = await lease.forwardScm(
      new Request('https://api.github.com/graphql', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${githubAlias}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          query: 'mutation { createCommitOnBranch(input: {}) { commit { oid } } }',
        }),
      }),
      new AbortController().signal
    );
    expect(response.status).toBe(403);
    expect(f.upstream).not.toHaveBeenCalled();
    lease.release();
    await f.stop();
  });

  it('keeps an unmanaged GitHub GraphQL body off the link and streams it upstream', async () => {
    const f = link();
    const [socket] = f.sockets;
    await handshake(socket);
    authorizeScm(socket, { kind: 'forward', headers: [['authorization', 'token real']] });
    const lease = await f.stack.grants.acquire(
      '10.0.1.20',
      'api.github.com',
      () => {},
      new AbortController().signal
    );
    const payload = JSON.stringify({ query: 'query { viewer { login } }' });
    const response = await lease.forwardScm(
      new Request('https://api.github.com/graphql', {
        method: 'POST',
        headers: { authorization: 'Bearer ghp_placeholder', 'content-type': 'application/json' },
        body: payload,
      }),
      new AbortController().signal
    );
    expect(await response.text()).toBe('git-response');
    const scm = socket.sent.find(message => message.type === 'scm');
    expect(scm).toBeDefined();
    expect(scm).not.toHaveProperty('body');
    const [request] = f.upstream.mock.calls[0];
    expect(await request.text()).toBe(payload);
    lease.release();
    await f.stop();
  });

  it('keeps a direct capability body off the link because AWS admission refuses it', async () => {
    const f = link();
    const [socket] = f.sockets;
    await handshake(socket);
    authorizeScm(socket, { kind: 'forward', headers: [['authorization', 'token real']] });
    const lease = await f.stack.grants.acquire(
      '10.0.1.20',
      'api.github.com',
      () => {},
      new AbortController().signal
    );
    const payload = JSON.stringify({ query: 'query { viewer { login } }' });
    const response = await lease.forwardScm(
      new Request('https://api.github.com/graphql', {
        method: 'POST',
        headers: { authorization: 'Bearer kgh2.placeholder', 'content-type': 'application/json' },
        body: payload,
      }),
      new AbortController().signal
    );
    expect(await response.text()).toBe('git-response');
    const scm = socket.sent.find(message => message.type === 'scm');
    expect(scm).toBeDefined();
    expect(scm).not.toHaveProperty('body');
    const [request] = f.upstream.mock.calls[0];
    expect(await request.text()).toBe(payload);
    lease.release();
    await f.stop();
  });

  it('refuses a carried body over the per-sandbox in-flight limit and frees its slot after the decision', async () => {
    const f = link();
    const [socket] = f.sockets;
    await handshake(socket);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sent: Array<Extract<AwsStackProxyMessage, { type: 'scm' }>> = [];
    const send = socket.send.bind(socket);
    socket.send = data => {
      send(data);
      const message = JSON.parse(data) as AwsStackProxyMessage;
      if (message.type === 'scm') sent.push(message);
    };
    const lease = await f.stack.grants.acquire(
      '10.0.1.20',
      'api.github.com',
      () => {},
      new AbortController().signal
    );
    const call = (signal: AbortSignal) => lease.forwardScm(graphqlRequest(), signal);
    const held = Array.from({ length: MAX_BODY_CARRYING_DECISIONS_PER_SANDBOX }, () =>
      call(new AbortController().signal)
    );
    await vi.waitFor(() => expect(sent).toHaveLength(MAX_BODY_CARRYING_DECISIONS_PER_SANDBOX));
    const refused = await refusedResponse(call);
    expect(refused.status).toBe(503);
    expect(sent).toHaveLength(MAX_BODY_CARRYING_DECISIONS_PER_SANDBOX);
    expect(warn).toHaveBeenCalledWith(
      JSON.stringify({ event: 'aws_stack_proxy_graphql_body_refused', reason: 'in_flight_limit' })
    );

    socket.receive({
      type: 'scm_result',
      id: sent[0].id,
      result: { kind: 'forward', headers: [] },
    });
    await expect(held[0].then(response => response.text())).resolves.toBe('git-response');
    const retried = call(new AbortController().signal);
    await vi.waitFor(() => expect(sent).toHaveLength(MAX_BODY_CARRYING_DECISIONS_PER_SANDBOX + 1));
    socket.receive({
      type: 'scm_result',
      id: sent[MAX_BODY_CARRYING_DECISIONS_PER_SANDBOX].id,
      result: { kind: 'deny', status: 403 },
    });
    expect((await retried).status).toBe(403);
    for (const message of sent.slice(1, MAX_BODY_CARRYING_DECISIONS_PER_SANDBOX)) {
      socket.receive({
        type: 'scm_result',
        id: message.id,
        result: { kind: 'deny', status: 403 },
      });
    }
    await Promise.all(held.slice(1));
    lease.release();
    await f.stop();
  });

  it('keeps a body-carrying slot held until the upstream upload settles', async () => {
    const uploads: Array<PromiseWithResolvers<Response>> = [];
    const f = link({
      upstream: vi.fn(() => {
        const deferred = Promise.withResolvers<Response>();
        uploads.push(deferred);
        return deferred.promise;
      }),
    });
    const [socket] = f.sockets;
    await handshake(socket);
    authorizeScm(socket, { kind: 'forward', headers: [] });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const lease = await f.stack.grants.acquire(
      '10.0.1.20',
      'api.github.com',
      () => {},
      new AbortController().signal
    );
    const call = (signal: AbortSignal) => lease.forwardScm(graphqlRequest(), signal);
    const held = Array.from({ length: MAX_BODY_CARRYING_DECISIONS_PER_SANDBOX }, () =>
      call(new AbortController().signal)
    );
    try {
      // Every Worker SCM decision has already returned `forward`, while the buffered GraphQL
      // bodies are still retained by the in-flight upstream uploads.
      await vi.waitFor(() => expect(uploads).toHaveLength(MAX_BODY_CARRYING_DECISIONS_PER_SANDBOX));
      const refused = await refusedResponse(call);
      expect(refused.status).toBe(503);
      expect(uploads).toHaveLength(MAX_BODY_CARRYING_DECISIONS_PER_SANDBOX);
      expect(warn).toHaveBeenCalledWith(
        JSON.stringify({ event: 'aws_stack_proxy_graphql_body_refused', reason: 'in_flight_limit' })
      );

      // Completing one upstream upload frees its slot.
      uploads[0].resolve(new Response('uploaded-0'));
      await expect(held[0].then(response => response.text())).resolves.toBe('uploaded-0');
      const retried = call(new AbortController().signal);
      await vi.waitFor(() =>
        expect(uploads).toHaveLength(MAX_BODY_CARRYING_DECISIONS_PER_SANDBOX + 1)
      );
      uploads[MAX_BODY_CARRYING_DECISIONS_PER_SANDBOX].resolve(new Response('uploaded-retry'));
      await expect(retried.then(response => response.text())).resolves.toBe('uploaded-retry');

      // A failed upstream upload also releases its slot without leaking.
      uploads[1].reject(new Error('upstream failed'));
      await expect(held[1]).rejects.toThrow('upstream failed');
      const afterError = call(new AbortController().signal);
      await vi.waitFor(() =>
        expect(uploads).toHaveLength(MAX_BODY_CARRYING_DECISIONS_PER_SANDBOX + 2)
      );
      uploads[MAX_BODY_CARRYING_DECISIONS_PER_SANDBOX + 1].resolve(new Response('uploaded-after'));
      await expect(afterError.then(response => response.text())).resolves.toBe('uploaded-after');
    } finally {
      for (const deferred of uploads) deferred.resolve(new Response('cleanup'));
      await Promise.allSettled(held);
      lease.release();
      await f.stop();
    }
  });

  it('keeps a body-carrying slot held after an early 200 response until the upload stream finishes or cancels', async () => {
    const readers: Array<ReadableStreamDefaultReader<Uint8Array>> = [];
    const f = link({
      upstream: vi.fn(async (request: Request) => {
        const reader = request.body?.getReader();
        if (!reader) throw new Error('Expected streamed request body');
        // Pull one chunk so the upload is actively streaming, then resolve early (200) while
        // the upload stream has not yet completed or cancelled.
        await reader.read();
        readers.push(reader);
        return new Response('streaming-ok', { status: 200 });
      }),
    });
    const [socket] = f.sockets;
    await handshake(socket);
    authorizeScm(socket, { kind: 'forward', headers: [] });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const lease = await f.stack.grants.acquire(
      '10.0.1.20',
      'api.github.com',
      () => {},
      new AbortController().signal
    );
    const call = (signal: AbortSignal) => lease.forwardScm(graphqlRequest(), signal);
    try {
      const earlyResponses = await Promise.all(
        Array.from({ length: MAX_BODY_CARRYING_DECISIONS_PER_SANDBOX }, () =>
          call(new AbortController().signal)
        )
      );
      expect(earlyResponses.map(response => response.status)).toEqual(
        Array(MAX_BODY_CARRYING_DECISIONS_PER_SANDBOX).fill(200)
      );
      expect(readers).toHaveLength(MAX_BODY_CARRYING_DECISIONS_PER_SANDBOX);

      // Even though `upstream` resolved early, the upload streams are still open so the slots must
      // remain occupied.
      const refused = await refusedResponse(call);
      expect(refused.status).toBe(503);
      expect(warn).toHaveBeenCalledWith(
        JSON.stringify({ event: 'aws_stack_proxy_graphql_body_refused', reason: 'in_flight_limit' })
      );

      // Finishing the first upload stream frees its slot.
      while (!(await readers[0].read()).done) {
        // drain remaining chunks
      }
      const afterDrain = await call(new AbortController().signal);
      expect(afterDrain.status).toBe(200);
      expect(readers).toHaveLength(MAX_BODY_CARRYING_DECISIONS_PER_SANDBOX + 1);

      // Cancelling an in-flight upload stream also frees its slot.
      await readers[1].cancel();
      const afterCancel = await call(new AbortController().signal);
      expect(afterCancel.status).toBe(200);
      expect(readers).toHaveLength(MAX_BODY_CARRYING_DECISIONS_PER_SANDBOX + 2);
    } finally {
      await Promise.allSettled(readers.map(reader => reader.cancel()));
      lease.release();
      await f.stop();
    }
  });

  it('aborts the buffered upload stream and frees its slot immediately on an early error response', async () => {
    const readers: Array<ReadableStreamDefaultReader<Uint8Array>> = [];
    const f = link({
      upstream: vi.fn(async (request: Request) => {
        const reader = request.body?.getReader();
        if (!reader) throw new Error('Expected streamed request body');
        await reader.read();
        readers.push(reader);
        return new Response('rate-limited', { status: 429 });
      }),
    });
    const [socket] = f.sockets;
    await handshake(socket);
    authorizeScm(socket, { kind: 'forward', headers: [] });
    const lease = await f.stack.grants.acquire(
      '10.0.1.20',
      'api.github.com',
      () => {},
      new AbortController().signal
    );
    const call = (signal: AbortSignal) => lease.forwardScm(graphqlRequest(), signal);
    try {
      for (let index = 0; index < MAX_BODY_CARRYING_DECISIONS_PER_SANDBOX + 1; index += 1) {
        const response = await call(new AbortController().signal);
        expect(response.status).toBe(429);
      }
      // Each aborted upload stream was closed cleanly so no buffered body remains retained.
      for (const reader of readers) {
        await expect(reader.read()).resolves.toEqual({ done: true, value: undefined });
      }
    } finally {
      await Promise.allSettled(readers.map(reader => reader.cancel()));
      lease.release();
      await f.stop();
    }
  });

  it('aborts the buffered upload stream and frees its slot when upstream rejects after pulling a chunk', async () => {
    const readers: Array<ReadableStreamDefaultReader<Uint8Array>> = [];
    const f = link({
      upstream: vi.fn(async (request: Request) => {
        const reader = request.body?.getReader();
        if (!reader) throw new Error('Expected streamed request body');
        const first = await reader.read();
        expect(first.done).toBe(false);
        readers.push(reader);
        throw new Error('upstream failed mid-upload');
      }),
    });
    const [socket] = f.sockets;
    await handshake(socket);
    authorizeScm(socket, { kind: 'forward', headers: [] });
    const lease = await f.stack.grants.acquire(
      '10.0.1.20',
      'api.github.com',
      () => {},
      new AbortController().signal
    );
    const call = (signal: AbortSignal) => lease.forwardScm(graphqlRequest(), signal);
    try {
      for (let index = 0; index < MAX_BODY_CARRYING_DECISIONS_PER_SANDBOX + 1; index += 1) {
        await expect(call(new AbortController().signal)).rejects.toThrow(
          'upstream failed mid-upload'
        );
      }
      for (const reader of readers) {
        await expect(reader.read()).resolves.toEqual({ done: true, value: undefined });
        await expect(reader.closed).resolves.toBeUndefined();
      }
    } finally {
      await Promise.allSettled(readers.map(reader => reader.cancel()));
      lease.release();
      await f.stop();
    }
  });

  it('frees the body-carrying slot when an early 200 upstream closes before the upload finishes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stack-link-early-200-'));
    const certificates = await createHostCertificates(
      directory,
      await createProxyAuthority(directory)
    );
    const material = await certificates.certificate('api.github.com');
    const receivedBytesPerRequest: number[] = [];
    const server = createHttpsServer(
      { key: material.privateKey, cert: material.certificate },
      (incoming, response) => {
        let received = 0;
        incoming.on('data', (chunk: Buffer) => {
          received += chunk.length;
        });
        incoming.once('data', () => {
          response.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
          response.end('{"data":{}}', () => {
            receivedBytesPerRequest.push(received);
            incoming.socket.end();
          });
        });
      }
    );
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing server address');
    const largePayload = JSON.stringify({
      query: `query { viewer { login } } # ${'x'.repeat(512_000)}`,
    });
    const f = link({
      upstream: request =>
        fetchAtAddress(request, '1.1.1.1', options =>
          httpsRequest({
            ...options,
            hostname: '127.0.0.1',
            port: address.port,
            ca: certificates.authority,
          })
        ),
    });
    const [socket] = f.sockets;
    await handshake(socket);
    authorizeScm(socket, { kind: 'forward', headers: [] });
    const lease = await f.stack.grants.acquire(
      '10.0.1.20',
      'api.github.com',
      () => {},
      new AbortController().signal
    );
    const largeGraphqlRequest = () =>
      new Request('https://api.github.com/graphql', {
        method: 'POST',
        headers: { authorization: `Bearer ${githubAlias}`, 'content-type': 'application/json' },
        body: largePayload,
      });
    try {
      for (let index = 0; index < MAX_BODY_CARRYING_DECISIONS_PER_SANDBOX + 1; index += 1) {
        const response = await lease.forwardScm(
          largeGraphqlRequest(),
          new AbortController().signal
        );
        expect(response.status).toBe(200);
        await expect(response.text()).resolves.toBe('{"data":{}}');
      }
      // Confirm the upstream closed before receiving the full multi-chunk payload on every request,
      // so succeeding past MAX_BODY_CARRYING_DECISIONS_PER_SANDBOX proves eager stream cancellation.
      expect(receivedBytesPerRequest).toHaveLength(MAX_BODY_CARRYING_DECISIONS_PER_SANDBOX + 1);
      for (const bytes of receivedBytesPerRequest) {
        expect(bytes).toBeLessThan(Buffer.byteLength(largePayload));
      }
    } finally {
      lease.release();
      await f.stop();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await certificates.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('keeps body-carrying slots available for other sandboxes when one stalls GraphQL bodies', async () => {
    const f = link();
    const [socket] = f.sockets;
    const [firstGrant, secondGrant] = [grantFor(0), grantFor(1)];
    await handshake(socket, [firstGrant, secondGrant]);
    authorizeScmAndSign(socket);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const first = await f.stack.grants.acquire(
      firstGrant.address,
      'api.github.com',
      () => {},
      new AbortController().signal
    );
    const second = await f.stack.grants.acquire(
      secondGrant.address,
      'api.github.com',
      () => {},
      new AbortController().signal
    );
    const stalled: Array<{ controller: AbortController; promise: Promise<Response> }> = [];
    try {
      for (let i = 0; i < MAX_BODY_CARRYING_DECISIONS; i += 1) {
        const controller = new AbortController();
        stalled.push({
          controller,
          promise: first.forwardScm(stalledGraphqlRequest(), controller.signal),
        });
      }
      // Another sandbox still gets both a GraphQL decision and a commit-signing decision.
      const otherGraphql = await second.forwardScm(graphqlRequest(), new AbortController().signal);
      expect(otherGraphql.status).toBe(200);
      expect(await otherGraphql.text()).toBe('git-response');
      const otherSign = await f.stack.gitSign(
        secondGrant,
        'handle-token',
        new TextEncoder().encode('commit'),
        new AbortController().signal
      );
      expect(otherSign.status).toBe(200);
      // The first sandbox can hold only its per-sandbox share; its excess requests fail fast.
      const excess = await Promise.all(
        stalled.slice(MAX_BODY_CARRYING_DECISIONS_PER_SANDBOX).map(item => item.promise)
      );
      expect(excess.map(response => response.status)).toEqual([503, 503]);
      expect(warn).toHaveBeenCalledWith(
        JSON.stringify({ event: 'aws_stack_proxy_graphql_body_refused', reason: 'in_flight_limit' })
      );
    } finally {
      for (const item of stalled) item.controller.abort();
      await Promise.allSettled(stalled.map(item => item.promise));
      first.release();
      second.release();
      await f.stop();
    }
  });

  it('shares a sandbox cap across GraphQL bodies and commit signing', async () => {
    const f = link();
    const [socket] = f.sockets;
    await handshake(socket);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sentSign: Array<Extract<AwsStackProxyMessage, { type: 'git_sign' }>> = [];
    const send = socket.send.bind(socket);
    socket.send = data => {
      send(data);
      const message = JSON.parse(data) as AwsStackProxyMessage;
      if (message.type === 'git_sign') sentSign.push(message);
      if (message.type === 'scm')
        queueMicrotask(() =>
          socket.receive({
            type: 'scm_result',
            id: message.id,
            result: { kind: 'forward', headers: [] },
          })
        );
    };
    const lease = await f.stack.grants.acquire(
      grant.address,
      'api.github.com',
      () => {},
      new AbortController().signal
    );
    const stallController = new AbortController();
    const signController = new AbortController();
    const stalled = lease.forwardScm(stalledGraphqlRequest(), stallController.signal);
    const heldSign = f.stack.gitSign(
      grant,
      'handle-token',
      new TextEncoder().encode('commit'),
      signController.signal
    );
    try {
      await vi.waitFor(() => expect(sentSign).toHaveLength(1));
      const refusedSign = await refusedResponse(signal =>
        f.stack.gitSign(grant, 'handle-token', new TextEncoder().encode('commit'), signal)
      );
      expect(refusedSign.status).toBe(503);
      const refusedGraphql = await refusedResponse(signal =>
        lease.forwardScm(graphqlRequest(), signal)
      );
      expect(refusedGraphql.status).toBe(503);
      expect(warn).toHaveBeenCalledWith(
        JSON.stringify({ event: 'aws_stack_proxy_git_sign_refused', reason: 'in_flight_limit' })
      );
      expect(warn).toHaveBeenCalledWith(
        JSON.stringify({ event: 'aws_stack_proxy_graphql_body_refused', reason: 'in_flight_limit' })
      );
    } finally {
      socket.receive({
        type: 'git_sign_result',
        id: sentSign[0].id,
        result: { kind: 'deny', status: 403 },
      });
      await heldSign;
      stallController.abort();
      await stalled;
      lease.release();
      await f.stop();
    }
  });

  it('releases a per-sandbox body slot immediately when the request aborts', async () => {
    const f = link();
    const [socket] = f.sockets;
    await handshake(socket);
    authorizeScmAndSign(socket);
    const lease = await f.stack.grants.acquire(
      grant.address,
      'api.github.com',
      () => {},
      new AbortController().signal
    );
    const controllers = Array.from(
      { length: MAX_BODY_CARRYING_DECISIONS_PER_SANDBOX },
      () => new AbortController()
    );
    const stalled = controllers.map(controller =>
      lease.forwardScm(stalledGraphqlRequest(), controller.signal)
    );
    try {
      const filled = await refusedResponse(signal => lease.forwardScm(graphqlRequest(), signal));
      expect(filled.status).toBe(503);
      controllers[0].abort();
      await Promise.allSettled([stalled[0]]);
      const freed = await lease.forwardScm(graphqlRequest(), new AbortController().signal);
      expect(freed.status).toBe(200);
      expect(await freed.text()).toBe('git-response');
    } finally {
      for (const controller of controllers) controller.abort();
      await Promise.allSettled(stalled);
      lease.release();
      await f.stop();
    }
  });

  it('caps body-carrying decisions process-wide across sandboxes', async () => {
    const f = link();
    const [socket] = f.sockets;
    const [firstGrant, secondGrant, thirdGrant] = [grantFor(1), grantFor(2), grantFor(3)];
    await handshake(socket, [firstGrant, secondGrant, thirdGrant]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const acquire = (address: string) =>
      f.stack.grants.acquire(address, 'api.github.com', () => {}, new AbortController().signal);
    const first = await acquire(firstGrant.address);
    const second = await acquire(secondGrant.address);
    const third = await acquire(thirdGrant.address);
    const stalled: Array<{ controller: AbortController; promise: Promise<Response> }> = [];
    try {
      for (const lease of [first, second]) {
        for (let i = 0; i < MAX_BODY_CARRYING_DECISIONS_PER_SANDBOX; i += 1) {
          const controller = new AbortController();
          stalled.push({
            controller,
            promise: lease.forwardScm(stalledGraphqlRequest(), controller.signal),
          });
        }
      }
      const refused = await refusedResponse(signal => third.forwardScm(graphqlRequest(), signal));
      expect(refused.status).toBe(503);
      expect(warn).toHaveBeenCalledWith(
        JSON.stringify({ event: 'aws_stack_proxy_graphql_body_refused', reason: 'in_flight_limit' })
      );
    } finally {
      for (const item of stalled) item.controller.abort();
      await Promise.allSettled(stalled.map(item => item.promise));
      first.release();
      second.release();
      third.release();
      await f.stop();
    }
  });

  it('sends one commit with its handle and returns the Worker signature armor', async () => {
    const f = link();
    const [socket] = f.sockets;
    await handshake(socket);
    const send = socket.send.bind(socket);
    socket.send = data => {
      send(data);
      const message = JSON.parse(data) as AwsStackProxyMessage;
      if (message.type === 'git_sign')
        queueMicrotask(() =>
          socket.receive({
            type: 'git_sign_result',
            id: message.id,
            result: { kind: 'signed', signature: '-----BEGIN SSH SIGNATURE-----\narmor\n' },
          })
        );
    };
    const commit = new TextEncoder().encode('tree ' + 'a'.repeat(40) + '\n\nmessage\n');
    const response = await f.stack.gitSign(
      grant,
      'handle-token',
      commit,
      new AbortController().signal
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('BEGIN SSH SIGNATURE');
    const sent = socket.sent.find(message => message.type === 'git_sign');
    expect(sent).toMatchObject({
      sandboxId: grant.sandboxId,
      allocationId: grant.allocationId,
      handle: 'handle-token',
      commit: { base64: Buffer.from(commit).toString('base64') },
    });
    await f.stop();
  });

  it('returns the Worker signing denial status without retrying', async () => {
    const f = link();
    const [socket] = f.sockets;
    await handshake(socket);
    const send = socket.send.bind(socket);
    socket.send = data => {
      send(data);
      const message = JSON.parse(data) as AwsStackProxyMessage;
      if (message.type === 'git_sign')
        queueMicrotask(() =>
          socket.receive({
            type: 'git_sign_result',
            id: message.id,
            result: { kind: 'deny', status: 429 },
          })
        );
    };
    const response = await f.stack.gitSign(
      grant,
      'handle-token',
      new TextEncoder().encode('commit'),
      new AbortController().signal
    );
    expect(response.status).toBe(429);
    await f.stop();
  });

  it('refuses a signing request over the per-sandbox in-flight limit and frees its slot', async () => {
    const f = link();
    const [socket] = f.sockets;
    await handshake(socket);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sent: Array<Extract<AwsStackProxyMessage, { type: 'git_sign' }>> = [];
    const send = socket.send.bind(socket);
    socket.send = data => {
      send(data);
      const message = JSON.parse(data) as AwsStackProxyMessage;
      if (message.type === 'git_sign') sent.push(message);
    };
    const commit = new TextEncoder().encode('commit');
    const held = Array.from({ length: MAX_BODY_CARRYING_DECISIONS_PER_SANDBOX }, () =>
      f.stack.gitSign(grant, 'handle-token', commit, new AbortController().signal)
    );
    await vi.waitFor(() => expect(sent).toHaveLength(MAX_BODY_CARRYING_DECISIONS_PER_SANDBOX));
    const refused = await refusedResponse(signal =>
      f.stack.gitSign(grant, 'handle-token', commit, signal)
    );
    expect(refused.status).toBe(503);
    expect(warn).toHaveBeenCalledWith(
      JSON.stringify({ event: 'aws_stack_proxy_git_sign_refused', reason: 'in_flight_limit' })
    );
    socket.receive({
      type: 'git_sign_result',
      id: sent[0].id,
      result: { kind: 'deny', status: 403 },
    });
    expect((await held[0]).status).toBe(403);
    const retried = f.stack.gitSign(grant, 'handle-token', commit, new AbortController().signal);
    await vi.waitFor(() => expect(sent).toHaveLength(MAX_BODY_CARRYING_DECISIONS_PER_SANDBOX + 1));
    socket.receive({
      type: 'git_sign_result',
      id: sent[MAX_BODY_CARRYING_DECISIONS_PER_SANDBOX].id,
      result: { kind: 'signed', signature: 'armor' },
    });
    expect((await retried).status).toBe(200);
    for (const message of sent.slice(1, MAX_BODY_CARRYING_DECISIONS_PER_SANDBOX)) {
      socket.receive({
        type: 'git_sign_result',
        id: message.id,
        result: { kind: 'deny', status: 403 },
      });
    }
    await Promise.all(held.slice(1));
    await f.stop();
  });

  it('clears caller credentials on an exception-admitted public download', async () => {
    const f = link();
    const [socket] = f.sockets;
    await handshake(socket);
    authorizeScm(socket, {
      kind: 'forward',
      headers: [
        ['cookie', ''],
        ['job-token', ''],
        ['deploy-token', ''],
        ['x-gitlab-static-object-token', ''],
      ],
    });
    const lease = await f.stack.grants.acquire(
      '10.0.1.20',
      'gitlab.com',
      () => {},
      new AbortController().signal
    );
    const url =
      'https://gitlab.com/gitlab-org/cli/-/releases/v1.124.0/downloads/glab_1.124.0_linux_amd64.deb';
    const response = await lease.forwardScm(
      new Request(url, {
        headers: {
          cookie: 'session=placeholder',
          'job-token': 'job-placeholder',
          'deploy-token': 'deploy-placeholder',
          'x-gitlab-static-object-token': 'static-placeholder',
          'user-agent': 'curl/8.14.1',
        },
      }),
      new AbortController().signal
    );
    expect(await response.text()).toBe('git-response');
    // Cookie and provider credential headers never reach the Worker.
    expect(socket.sent.find(message => message.type === 'scm')).toMatchObject({
      url,
      headers: [],
    });
    const [request] = f.upstream.mock.calls[0];
    expect(request.headers.get('cookie')).toBeNull();
    expect(request.headers.get('job-token')).toBeNull();
    expect(request.headers.get('deploy-token')).toBeNull();
    expect(request.headers.get('x-gitlab-static-object-token')).toBeNull();
    expect(request.headers.get('user-agent')).toBe('curl/8.14.1');
    lease.release();
    await f.stop();
  });

  it('strips method-override headers and applies empty clearing entries as deletions', async () => {
    const f = link();
    const [socket] = f.sockets;
    await handshake(socket);
    authorizeScm(socket, {
      kind: 'forward',
      headers: [
        ['authorization', 'Basic real'],
        ['x-http-method-override', ''],
        ['x-http-method', ''],
        ['x-method-override', ''],
      ],
    });
    const lease = await f.stack.grants.acquire(
      '10.0.1.20',
      'github.com',
      () => {},
      new AbortController().signal
    );
    const response = await lease.forwardScm(
      new Request('https://github.com/o/r.git/info/refs?service=git-upload-pack', {
        headers: {
          authorization: 'Basic placeholder',
          'x-http-method-override': 'DELETE',
          'x-http-method': 'PATCH',
          'x-method-override': 'PUT',
          'user-agent': 'git/2.47',
        },
      }),
      new AbortController().signal
    );
    expect(await response.text()).toBe('git-response');
    const [request] = f.upstream.mock.calls[0];
    expect(request.method).toBe('GET');
    expect(request.headers.get('authorization')).toBe('Basic real');
    expect(request.headers.get('x-http-method-override')).toBeNull();
    expect(request.headers.get('x-http-method')).toBeNull();
    expect(request.headers.get('x-method-override')).toBeNull();
    expect(request.headers.get('user-agent')).toBe('git/2.47');
    lease.release();
    await f.stop();
  });

  it('returns the Worker denial without sending the SCM request upstream', async () => {
    const f = link();
    const [socket] = f.sockets;
    await handshake(socket);
    authorizeScm(socket, { kind: 'deny', status: 403 });
    const lease = await f.stack.grants.acquire(
      '10.0.1.20',
      'github.com',
      () => {},
      new AbortController().signal
    );
    const response = await lease.forwardScm(
      new Request('https://github.com/o/r.git/info/refs'),
      new AbortController().signal
    );
    expect(response.status).toBe(403);
    expect(f.upstream).not.toHaveBeenCalled();
    lease.release();
    await f.stop();
  });

  it('denies an SCM request the link cannot carry and keeps the link up', async () => {
    const f = link();
    const [socket] = f.sockets;
    await handshake(socket);
    const lease = await f.stack.grants.acquire(
      '10.0.1.20',
      'github.com',
      () => {},
      new AbortController().signal
    );
    const response = await lease.forwardScm(
      new Request('https://github.com/o/r.git/info/refs?' + 'q'.repeat(9_000)),
      new AbortController().signal
    );
    expect(response.status).toBe(400);
    expect(socket.sent.some(message => message.type === 'scm')).toBe(false);
    expect(socket.closed).toBeUndefined();
    expect(f.upstream).not.toHaveBeenCalled();
    lease.release();
    await f.stop();
  });

  it('resolves a secret placeholder to a parameter version in this stack, never a value', async () => {
    const readSecret = vi.fn(async () => 'invented-secret-value');
    const f = link({ readSecret });
    const [socket] = f.sockets;
    await handshake(socket);
    const results: Array<Extract<AwsStackProxyWorkerMessage, { type: 'secret_result' }>['result']> =
      [];
    const send = socket.send.bind(socket);
    socket.send = data => {
      send(data);
      const message = JSON.parse(data) as AwsStackProxyMessage;
      const result = results.shift();
      if (message.type === 'secret' && result)
        queueMicrotask(() => socket.receive({ type: 'secret_result', id: message.id, result }));
    };
    const lease = await f.stack.grants.acquire(
      '10.0.1.20',
      'api.example.com',
      () => {},
      new AbortController().signal
    );
    const alias = `kcp1.sbx_test.secret.${'b'.repeat(64)}`;
    const request = new Request('https://api.example.com/v1', { method: 'POST' });
    const resolve = () => lease.resolveSecret(alias, request, new AbortController().signal);
    const policy = {
      key: 'API_TOKEN',
      allowedHosts: ['api.example.com'],
      locations: ['header' as const],
    };
    const ref = (installation: string) => ({
      installation,
      parameter: `/kilo/${installation}/secrets/22222222-2222-4222-8222-222222222222`,
      version: 3,
    });

    results.push({ kind: 'resolved', secret: { ...policy, aws: ref(installationId) } });
    expect(await resolve()).toEqual({ type: 'network', ...policy, value: 'invented-secret-value' });
    expect(readSecret).toHaveBeenCalledWith(ref(installationId), expect.anything());
    expect(socket.sent.find(message => message.type === 'secret')).toMatchObject({
      sandboxId: 'sbx_test',
      allocationId: grant.allocationId,
      credential: alias,
      method: 'POST',
      url: 'https://api.example.com/v1',
    });

    const other = '33333333-3333-4333-8333-333333333333';
    results.push({ kind: 'resolved', secret: { ...policy, aws: ref(other) } });
    await expect(resolve()).rejects.toMatchObject({ retryable: false });
    expect(readSecret).toHaveBeenCalledTimes(1);

    results.push({ kind: 'unavailable', retryable: true });
    await expect(resolve()).rejects.toMatchObject({ retryable: true });
    readSecret.mockRejectedValueOnce(Object.assign(new Error('throttled'), { retryable: true }));
    results.push({ kind: 'resolved', secret: { ...policy, aws: ref(installationId) } });
    await expect(resolve()).rejects.toMatchObject({ retryable: true });
    results.push({ kind: 'unknown' });
    expect(await resolve()).toBeNull();
    results.push({ kind: 'denied', key: 'API_TOKEN', reason: 'host_mismatch' });
    expect(await resolve()).toEqual({
      type: 'network-denied',
      key: 'API_TOKEN',
      reason: 'host_mismatch',
    });
    lease.release();
    await f.stop();
  });

  it('logs a bounded session_error when connecting throws', async () => {
    const lines: string[] = [];
    const secret = 'secretTokenValue0123456789abcdefghijklmno';
    const f = link({
      connect: () => {
        throw new Error(`connect failed Bearer ${secret}\n${'detail '.repeat(60)}`);
      },
      reconnectDelayMs: () => 60_000,
      now: () => 1_000,
      log: line => lines.push(line),
    });
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    const event = parseFailureLog(lines[0]);
    expect(event).toMatchObject({
      event: 'aws_stack_proxy_link_failure',
      reason: 'session_error',
      suppressed: 0,
    });
    expect(event.detail).toContain('connect failed');
    expect(event.detail).not.toContain(secret);
    expect(event.detail).not.toMatch(/[\r\n]/);
    expect(event.detail?.length).toBeLessThanOrEqual(200);
    await f.stop();
    expect(lines).toHaveLength(1);
  });

  it('logs proof_error once without logging the nonce or duplicating the close', async () => {
    const lines: string[] = [];
    const f = link({
      prove: vi.fn(async () => {
        throw new Error(`proof rejected for ${nonce}`);
      }),
      log: line => lines.push(line),
    });
    const [socket] = f.sockets;
    if (!socket) throw new Error('Missing socket');
    socket.receive({ type: 'challenge', nonce });
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    const event = parseFailureLog(lines[0]);
    expect(event).toMatchObject({
      event: 'aws_stack_proxy_link_failure',
      reason: 'proof_error',
      suppressed: 0,
    });
    expect(event.detail).toContain('proof rejected');
    expect(lines[0]).not.toContain(nonce);
    expect(socket.closed).toBe(4400);
    await f.stop();
    expect(lines).toHaveLength(1);
  });

  it('logs socket_error without duplicating the following close event', async () => {
    const lines: string[] = [];
    const f = link({ log: line => lines.push(line) });
    const [socket] = f.sockets;
    if (!socket) throw new Error('Missing socket');
    socket.emitError(new Error('socket boom\nsecond line'));
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    const event = parseFailureLog(lines[0]);
    expect(event).toMatchObject({
      event: 'aws_stack_proxy_link_failure',
      reason: 'socket_error',
      suppressed: 0,
    });
    expect(event.detail).toContain('socket boom second line');
    expect(socket.closed).toBeDefined();
    await f.stop();
    expect(lines).toHaveLength(1);
  });

  it('rate-limits failures per reason and resets after a ready link', async () => {
    const lines: string[] = [];
    let clock = 1_000;
    const f = link({ log: line => lines.push(line), now: () => clock });
    const first = f.sockets[0];
    if (!first) throw new Error('Missing first socket');
    first.receive('not json');
    await vi.waitFor(() => expect(f.sockets).toHaveLength(2));
    const second = f.sockets[1];
    if (!second) throw new Error('Missing second socket');
    second.receive('not json');
    await vi.waitFor(() => expect(f.sockets).toHaveLength(3));
    expect(lines).toHaveLength(1);
    const third = f.sockets[2];
    if (!third) throw new Error('Missing third socket');
    clock += 60_001;
    third.receive('not json');
    await vi.waitFor(() => expect(lines).toHaveLength(2));
    expect(parseFailureLog(lines[1])).toMatchObject({
      reason: 'protocol_error',
      suppressed: 1,
    });
    await vi.waitFor(() => expect(f.sockets).toHaveLength(4));
    const fourth = f.sockets[3];
    if (!fourth) throw new Error('Missing fourth socket');
    await handshake(fourth);
    fourth.close(4409);
    await vi.waitFor(() => expect(f.sockets).toHaveLength(5));
    const fifth = f.sockets[4];
    if (!fifth) throw new Error('Missing fifth socket');
    fifth.receive('not json');
    await vi.waitFor(() => expect(lines).toHaveLength(4));
    const reasons = lines.map(line => parseFailureLog(line));
    expect(reasons.map(event => event.reason)).toEqual([
      'protocol_error',
      'protocol_error',
      'socket_closed',
      'protocol_error',
    ]);
    expect(reasons[3]?.suppressed).toBe(0);
    await f.stop();
  });

  it('emits no failure log on clean shutdown', async () => {
    const lines: string[] = [];
    const f = link({ log: line => lines.push(line) });
    const [socket] = f.sockets;
    if (!socket) throw new Error('Missing socket');
    await handshake(socket);
    await f.stop();
    expect(lines).toEqual([]);
  });

  it('logs stale_link before closing a link that stops renewing', async () => {
    vi.useFakeTimers();
    const lines: string[] = [];
    const f = link({ log: line => lines.push(line) });
    const [socket] = f.sockets;
    if (!socket) throw new Error('Missing socket');
    await handshake(socket);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(socket.closed).toBe(4408);
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    expect(parseFailureLog(lines[0])).toMatchObject({
      reason: 'stale_link',
      suppressed: 0,
    });
    await f.stop();
  });

  it('keeps reconnecting when opening a link throws', async () => {
    let attempts = 0;
    const f = link({
      connect: url => {
        attempts += 1;
        if (attempts < 3) throw new Error('connect failed');
        return new FakeSocket(url);
      },
    });
    await vi.waitFor(() => expect(attempts).toBe(3));
    await f.stop();
  });

  it('closes a link that stops renewing and reconnects', async () => {
    vi.useFakeTimers();
    const f = link();
    const [socket] = f.sockets;
    await handshake(socket);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(socket.sent.at(-1)).toEqual({ type: 'heartbeat' });
    socket.receive({ type: 'renew', freshForMs: 30_000 });
    await vi.advanceTimersByTimeAsync(29_000);
    expect(f.stack.grants.lookup('10.0.1.20')).toBeDefined();
    await vi.advanceTimersByTimeAsync(11_000);
    expect(f.stack.grants.lookup('10.0.1.20')).toBeUndefined();
    expect(socket.closed).toBe(4408);
    await vi.waitFor(() => expect(f.sockets).toHaveLength(2));
    await f.stop();
  });
});

describe('stack proxy link fault injection', () => {
  // Seeded, isolated, and local: every fault is injected through an in-process LinkSocket stub.
  const FAULT_SEED = 0x5eed_2026;

  for (const phase of seededOrder(
    ['connecting', 'challenge', 'proving', 'snapshot'] as const,
    FAULT_SEED
  )) {
    it(`bounds a handshake stalled in ${phase}, closes with 4408 and reconnects`, async () => {
      vi.useFakeTimers();
      const lines: string[] = [];
      const onReady = vi.fn();
      const sockets: FakeSocket[] = [];
      let proveSignal: AbortSignal | undefined;
      const f = link({
        log: line => lines.push(line),
        onReady,
        ...(phase === 'proving'
          ? {
              prove: vi.fn((_nonce: string, signal: AbortSignal) => {
                proveSignal = signal;
                return new Promise<typeof proof>((_resolve, reject) => {
                  signal.addEventListener('abort', () => reject(new Error('prove aborted')), {
                    once: true,
                  });
                });
              }),
            }
          : {}),
        connect: url => {
          const socket = new FakeSocket(url);
          if (phase === 'connecting' || phase === 'challenge') socket.readyState = 0;
          sockets.push(socket);
          return socket;
        },
      });
      const [socket] = sockets;
      if (!socket) throw new Error('Missing socket');
      if (phase === 'challenge') {
        await vi.advanceTimersByTimeAsync(5_000);
        socket.emitOpen();
        await vi.advanceTimersByTimeAsync(10_000);
      } else {
        if (phase === 'proving' || phase === 'snapshot') {
          socket.receive({ type: 'challenge', nonce });
          if (phase === 'snapshot') {
            await vi.waitFor(() =>
              expect(socket.sent).toContainEqual(expect.objectContaining({ type: 'proof' }))
            );
          }
        }
        await vi.advanceTimersByTimeAsync(15_000);
      }
      expect(socket.closed).toBe(4408);
      expect(parseFailureLog(lines[0])).toMatchObject({
        reason: 'handshake_timeout',
        detail: phase,
        suppressed: 0,
      });
      if (phase === 'proving') expect(proveSignal?.aborted).toBe(true);
      expect(onReady).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(sockets).toHaveLength(2));
      socket.receive({ type: 'challenge', nonce });
      socket.receive({ type: 'snapshot', grants: [grant], freshForMs: 30_000 });
      expect(onReady).not.toHaveBeenCalled();
      expect(f.stack.grants.lookup(grant.address)).toBeUndefined();
      await f.stop();
    });
  }

  it('resolves a timed-out handshake when the peer drops the close handshake and ignores late events', async () => {
    vi.useFakeTimers();
    const lines: string[] = [];
    const onReady = vi.fn();
    const sockets: FakeSocket[] = [];
    const f = link({
      log: line => lines.push(line),
      onReady,
      connect: url => {
        const socket = new FakeSocket(url);
        socket.dropCloseHandshake = sockets.length === 0;
        sockets.push(socket);
        return socket;
      },
    });
    const [first] = sockets;
    if (!first) throw new Error('Missing socket');
    first.receive({ type: 'challenge', nonce });
    await vi.waitFor(() =>
      expect(first.sent).toContainEqual(expect.objectContaining({ type: 'proof' }))
    );
    await vi.advanceTimersByTimeAsync(15_000);
    expect(first.closed).toBe(4408);
    expect(parseFailureLog(lines[0])).toMatchObject({
      reason: 'handshake_timeout',
      detail: 'snapshot',
    });
    // The remote peer never completes the close handshake; the session must still resolve.
    await vi.waitFor(() => expect(sockets).toHaveLength(2));
    const second = sockets[1];
    if (!second) throw new Error('Missing reconnected socket');
    first.receive({ type: 'snapshot', grants: [grant], freshForMs: 30_000 });
    expect(onReady).not.toHaveBeenCalled();
    expect(f.stack.grants.lookup(grant.address)).toBeUndefined();
    await handshake(second);
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(f.stack.grants.lookup(grant.address)).toBeDefined();
    await f.stop();
  });

  it('ignores a prove resolution that arrives after the handshake timeout', async () => {
    vi.useFakeTimers();
    const lines: string[] = [];
    let resolveProof = (_value: typeof proof) => {};
    const f = link({
      log: line => lines.push(line),
      prove: () =>
        new Promise<typeof proof>(resolve => {
          resolveProof = resolve;
        }),
    });
    const [socket] = f.sockets;
    if (!socket) throw new Error('Missing socket');
    socket.receive({ type: 'challenge', nonce });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(socket.closed).toBe(4408);
    resolveProof(proof);
    await flushMicrotasks();
    expect(socket.sent.some(message => message.type === 'proof')).toBe(false);
    expect(lines).toHaveLength(1);
    expect(parseFailureLog(lines[0])).toMatchObject({
      reason: 'handshake_timeout',
      detail: 'proving',
    });
    await vi.waitFor(() => expect(f.sockets).toHaveLength(2));
    await f.stop();
  });

  it('rejects a snapshot while proving is in flight, aborts the proof and recovers on reconnect', async () => {
    const lines: string[] = [];
    const onReady = vi.fn();
    let proveSignal: AbortSignal | undefined;
    let resolveProof = (_value: typeof proof) => {};
    let proveCalls = 0;
    const f = link({
      log: line => lines.push(line),
      onReady,
      prove: (_nonce: string, signal: AbortSignal) => {
        proveCalls += 1;
        if (proveCalls > 1) return Promise.resolve(proof);
        proveSignal = signal;
        return new Promise<typeof proof>(resolve => {
          resolveProof = resolve;
        });
      },
    });
    const [first] = f.sockets;
    if (!first) throw new Error('Missing socket');
    first.receive({ type: 'challenge', nonce });
    expect(proveSignal?.aborted).toBe(false);
    first.receive({ type: 'snapshot', grants: [grant], freshForMs: 30_000 });
    expect(first.closed).toBe(4400);
    expect(proveSignal?.aborted).toBe(true);
    expect(parseFailureLog(lines[0])).toMatchObject({
      reason: 'protocol_error',
      detail: 'unexpected_message',
    });
    expect(onReady).not.toHaveBeenCalled();
    expect(f.stack.grants.lookup(grant.address)).toBeUndefined();
    resolveProof(proof);
    await flushMicrotasks();
    expect(first.sent.some(message => message.type === 'proof')).toBe(false);
    expect(onReady).not.toHaveBeenCalled();
    expect(f.stack.grants.lookup(grant.address)).toBeUndefined();

    await vi.waitFor(() => expect(f.sockets).toHaveLength(2));
    const second = f.sockets[1];
    if (!second) throw new Error('Missing reconnected socket');
    await handshake(second);
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(f.stack.grants.lookup(grant.address)?.sandboxId).toBe(grant.sandboxId);
    await f.stop();
  });

  it('rejects already-aborted RPCs without sending a frame or holding a slot', async () => {
    vi.useFakeTimers();
    const f = link({ maxPendingRequests: 1 });
    const [socket] = f.sockets;
    if (!socket) throw new Error('Missing socket');
    await handshake(socket);
    authorizeScmAndSign(socket);
    const lease = await f.stack.grants.acquire(
      grant.address,
      'github.com',
      () => {},
      new AbortController().signal
    );
    try {
      const controller = new AbortController();
      controller.abort();
      await expect(
        f.stack.gitSign(
          grant,
          'handle-token',
          new TextEncoder().encode('commit'),
          controller.signal
        )
      ).rejects.toBeInstanceOf(ControlPlaneUnavailable);
      expect(socket.sent.some(message => message.type === 'git_sign')).toBe(false);
      const next = await f.stack.gitSign(
        grant,
        'handle-token',
        new TextEncoder().encode('commit'),
        new AbortController().signal
      );
      expect(next.status).toBe(200);
      expect(socket.sent.filter(message => message.type === 'git_sign')).toHaveLength(1);
    } finally {
      lease.release();
      await f.stop();
    }
  });

  it('rejects RPCs on a closing or closed socket without sending or holding a slot', async () => {
    vi.useFakeTimers();
    const f = link({ maxPendingRequests: 1 });
    const [socket] = f.sockets;
    if (!socket) throw new Error('Missing socket');
    await handshake(socket);
    authorizeScmAndSign(socket);
    const lease = await f.stack.grants.acquire(
      grant.address,
      'github.com',
      () => {},
      new AbortController().signal
    );
    try {
      for (const readyState of [2, 3]) {
        socket.readyState = readyState;
        await expect(
          f.stack.gitSign(
            grant,
            'handle-token',
            new TextEncoder().encode('commit'),
            new AbortController().signal
          )
        ).rejects.toBeInstanceOf(ControlPlaneUnavailable);
      }
      expect(socket.sent.some(message => message.type === 'git_sign')).toBe(false);
      socket.readyState = 1;
      const next = await f.stack.gitSign(
        grant,
        'handle-token',
        new TextEncoder().encode('commit'),
        new AbortController().signal
      );
      expect(next.status).toBe(200);
      expect(socket.sent.filter(message => message.type === 'git_sign')).toHaveLength(1);
    } finally {
      lease.release();
      await f.stop();
    }
  });

  it('maps synchronous socket send failures to ControlPlaneUnavailable and frees slots', async () => {
    vi.useFakeTimers();
    const f = link({ maxPendingRequests: 1 });
    const [socket] = f.sockets;
    if (!socket) throw new Error('Missing socket');
    await handshake(socket);
    authorizeScmAndSign(socket);
    const lease = await f.stack.grants.acquire(
      grant.address,
      'github.com',
      () => {},
      new AbortController().signal
    );
    try {
      const send = socket.send.bind(socket);
      socket.send = () => {
        throw new Error('send failed');
      };
      await expect(
        f.stack.gitSign(
          grant,
          'handle-token',
          new TextEncoder().encode('commit'),
          new AbortController().signal
        )
      ).rejects.toBeInstanceOf(ControlPlaneUnavailable);
      expect(socket.sent.some(message => message.type === 'git_sign')).toBe(false);
      socket.send = send;
      const next = await f.stack.gitSign(
        grant,
        'handle-token',
        new TextEncoder().encode('commit'),
        new AbortController().signal
      );
      expect(next.status).toBe(200);
      expect(socket.sent.filter(message => message.type === 'git_sign')).toHaveLength(1);
    } finally {
      lease.release();
      await f.stop();
    }
  });

  for (const scenario of seededOrder(
    [
      { freshForMs: 30_000, halfOpen: true },
      { freshForMs: 12_000, halfOpen: false },
    ],
    FAULT_SEED
  )) {
    const { freshForMs, halfOpen } = scenario;
    it(`closes stale link on delayed renewal after expiry for freshForMs=${freshForMs} and restores grants on reconnect`, async () => {
      vi.useFakeTimers();
      const lines: string[] = [];
      const onReady = vi.fn();
      const onDisconnected = vi.fn();
      const sockets: FakeSocket[] = [];
      const f = link({
        log: line => lines.push(line),
        onReady,
        onDisconnected,
        connect: url => {
          const socket = new FakeSocket(url);
          socket.dropCloseHandshake = halfOpen && sockets.length === 0;
          sockets.push(socket);
          return socket;
        },
      });
      const first = sockets[0];
      if (!first) throw new Error('Missing socket');
      first.receive({ type: 'challenge', nonce });
      await flushMicrotasks();
      expect(first.sent).toContainEqual(expect.objectContaining({ type: 'proof' }));
      first.receive({ type: 'snapshot', grants: [grant], freshForMs });
      expect(onReady).toHaveBeenCalledTimes(1);
      expect(f.stack.grants.fresh()).toBe(true);

      await vi.advanceTimersByTimeAsync(freshForMs);
      expect(f.stack.grants.fresh()).toBe(false);
      expect(f.stack.grants.lookup(grant.address)).toBeUndefined();
      expect(first.closed).toBe(4408);
      expect(parseFailureLog(lines[0])).toMatchObject({ reason: 'stale_link' });
      expect(onDisconnected).toHaveBeenCalledTimes(1);

      // A delayed renewal on the stale socket never resurrects the wiped grants.
      first.receive({ type: 'renew', freshForMs });
      await flushMicrotasks();
      expect(f.stack.grants.fresh()).toBe(false);
      expect(f.stack.grants.lookup(grant.address)).toBeUndefined();
      expect(first.closed).toBe(4408);

      await vi.waitFor(() => expect(sockets).toHaveLength(2));
      const second = sockets[1];
      if (!second) throw new Error('Missing reconnected socket');
      second.receive({ type: 'challenge', nonce });
      await flushMicrotasks();
      expect(second.sent).toContainEqual(expect.objectContaining({ type: 'proof' }));
      second.receive({ type: 'snapshot', grants: [grant], freshForMs });
      expect(f.stack.grants.fresh()).toBe(true);
      expect(f.stack.grants.lookup(grant.address)?.sandboxId).toBe(grant.sandboxId);
      expect(onReady).toHaveBeenCalledTimes(2);
      await f.stop();
    });
  }

  for (const mode of seededOrder(
    [
      { throwClose: false, label: 'drops the close handshake' },
      { throwClose: true, label: 'throws on close' },
    ] as const,
    FAULT_SEED
  )) {
    const halfOpen = (socket: FakeSocket) => {
      if (mode.throwClose) socket.throwOnClose = true;
      else socket.dropCloseHandshake = true;
    };

    it(`finishes an aborted ready link that ${mode.label}`, async () => {
      vi.useFakeTimers();
      const lines: string[] = [];
      const onDisconnected = vi.fn();
      const f = link({ log: line => lines.push(line), onDisconnected });
      const [socket] = f.sockets;
      if (!socket) throw new Error('Missing socket');
      await handshake(socket);
      const pending = f.stack.gitSign(
        grant,
        'handle-token',
        new TextEncoder().encode('commit'),
        new AbortController().signal
      );
      const pendingAssertion = expect(pending).rejects.toBeInstanceOf(ControlPlaneUnavailable);
      await flushMicrotasks();
      expect(socket.sent.at(-1)).toMatchObject({ type: 'git_sign' });
      halfOpen(socket);
      const stopping = f.stop();
      await flushMicrotasks();
      expect(onDisconnected).toHaveBeenCalledTimes(1);
      await pendingAssertion;
      expect(lines).toEqual([]);
      await stopping;
    });

    it(`finishes a ready link after a protocol error when the socket ${mode.label}`, async () => {
      vi.useFakeTimers();
      const lines: string[] = [];
      const onDisconnected = vi.fn();
      const f = link({ log: line => lines.push(line), onDisconnected });
      const [socket] = f.sockets;
      if (!socket) throw new Error('Missing socket');
      await handshake(socket);
      const pending = f.stack.gitSign(
        grant,
        'handle-token',
        new TextEncoder().encode('commit'),
        new AbortController().signal
      );
      const pendingAssertion = expect(pending).rejects.toBeInstanceOf(ControlPlaneUnavailable);
      await flushMicrotasks();
      halfOpen(socket);
      socket.receive('not json');
      await flushMicrotasks();
      expect(onDisconnected).toHaveBeenCalledTimes(1);
      await pendingAssertion;
      expect(parseFailureLog(lines[0])).toMatchObject({ reason: 'protocol_error' });
      await vi.waitFor(() => expect(f.sockets).toHaveLength(2));
      await f.stop();
    });

    it(`reconnects after a proof failure when the socket ${mode.label}`, async () => {
      vi.useFakeTimers();
      const lines: string[] = [];
      const onDisconnected = vi.fn();
      const f = link({
        log: line => lines.push(line),
        onDisconnected,
        prove: vi.fn(async () => {
          throw new Error('proof rejected');
        }),
      });
      const [socket] = f.sockets;
      if (!socket) throw new Error('Missing socket');
      halfOpen(socket);
      socket.receive({ type: 'challenge', nonce });
      await flushMicrotasks();
      expect(parseFailureLog(lines[0])).toMatchObject({ reason: 'proof_error' });
      expect(onDisconnected).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(f.sockets).toHaveLength(2));
      await f.stop();
    });

    it(`finishes a ready link after a socket error when the socket ${mode.label}`, async () => {
      vi.useFakeTimers();
      const lines: string[] = [];
      const onDisconnected = vi.fn();
      const f = link({ log: line => lines.push(line), onDisconnected });
      const [socket] = f.sockets;
      if (!socket) throw new Error('Missing socket');
      await handshake(socket);
      const pending = f.stack.gitSign(
        grant,
        'handle-token',
        new TextEncoder().encode('commit'),
        new AbortController().signal
      );
      const pendingAssertion = expect(pending).rejects.toBeInstanceOf(ControlPlaneUnavailable);
      await flushMicrotasks();
      halfOpen(socket);
      socket.emitError(new Error('socket boom'));
      await flushMicrotasks();
      expect(onDisconnected).toHaveBeenCalledTimes(1);
      await pendingAssertion;
      expect(parseFailureLog(lines[0])).toMatchObject({ reason: 'socket_error' });
      await vi.waitFor(() => expect(f.sockets).toHaveLength(2));
      await f.stop();
    });
  }

  it('tears down and reconnects when a heartbeat send throws on a half-open socket', async () => {
    vi.useFakeTimers();
    const lines: string[] = [];
    const onDisconnected = vi.fn();
    const f = link({ log: line => lines.push(line), onDisconnected });
    const [socket] = f.sockets;
    if (!socket) throw new Error('Missing socket');
    await handshake(socket);
    socket.dropCloseHandshake = true;
    const send = socket.send.bind(socket);
    socket.send = data => {
      const message = JSON.parse(data) as AwsStackProxyMessage;
      if (message.type === 'heartbeat') throw new Error('heartbeat send failed');
      send(data);
    };
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onDisconnected).toHaveBeenCalledTimes(1);
    expect(parseFailureLog(lines[0])).toMatchObject({ reason: 'socket_error' });
    expect(socket.closed).toBe(1000);
    await vi.waitFor(() => expect(f.sockets).toHaveLength(2));
    await f.stop();
  });

  it('closes a half-open link when a same-tick renewal lands on the grant expiry boundary', async () => {
    vi.useFakeTimers();
    const start = Date.now();
    const lines: string[] = [];
    const onReady = vi.fn();
    const onDisconnected = vi.fn();
    const sockets: FakeSocket[] = [];
    const f = link({
      log: line => lines.push(line),
      onReady,
      onDisconnected,
      connect: url => {
        const socket = new FakeSocket(url);
        socket.dropCloseHandshake = sockets.length === 0;
        sockets.push(socket);
        return socket;
      },
    });
    const first = sockets[0];
    if (!first) throw new Error('Missing socket');
    first.receive({ type: 'challenge', nonce });
    await flushMicrotasks();
    first.receive({ type: 'snapshot', grants: [grant], freshForMs: 30_000 });
    expect(onReady).toHaveBeenCalledTimes(1);

    vi.setSystemTime(start + 30_000);
    first.receive({ type: 'renew', freshForMs: 30_000 });
    await flushMicrotasks();
    expect(first.closed).toBe(4408);
    expect(f.stack.grants.fresh()).toBe(false);
    expect(f.stack.grants.lookup(grant.address)).toBeUndefined();
    expect(onDisconnected).toHaveBeenCalledTimes(1);
    expect(parseFailureLog(lines[0])).toMatchObject({ reason: 'stale_link' });

    // The session finishes despite the dropped close handshake and reconnects for a fresh snapshot.
    await vi.waitFor(() => expect(sockets).toHaveLength(2));
    const second = sockets[1];
    if (!second) throw new Error('Missing reconnected socket');
    second.receive({ type: 'challenge', nonce });
    await flushMicrotasks();
    second.receive({ type: 'snapshot', grants: [grant], freshForMs: 30_000 });
    expect(f.stack.grants.fresh()).toBe(true);
    expect(f.stack.grants.lookup(grant.address)?.sandboxId).toBe(grant.sandboxId);
    expect(onReady).toHaveBeenCalledTimes(2);
    await f.stop();
  });

  for (const delayMs of seededOrder([10_000, 19_000], FAULT_SEED)) {
    it(`anchors a delayed snapshot to proof send time for ${delayMs}ms transit`, async () => {
      vi.useFakeTimers();
      const onReady = vi.fn();
      const f = link({ handshakeTimeoutMs: 60_000, onReady });
      const [socket] = f.sockets;
      if (!socket) throw new Error('Missing socket');
      socket.receive({ type: 'challenge', nonce });
      await flushMicrotasks();
      expect(socket.sent).toContainEqual(expect.objectContaining({ type: 'proof' }));
      await vi.advanceTimersByTimeAsync(delayMs);
      socket.receive({ type: 'snapshot', grants: [grant], freshForMs: 30_000 });
      expect(onReady).toHaveBeenCalledTimes(1);
      expect(f.stack.grants.fresh()).toBe(true);
      await vi.advanceTimersByTimeAsync(30_000 - delayMs - 1);
      expect(f.stack.grants.fresh()).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(f.stack.grants.fresh()).toBe(false);
      expect(f.stack.grants.lookup(grant.address)).toBeUndefined();
      expect(socket.closed).toBe(4408);
      await f.stop();
    });
  }

  it('fails closed on an expired snapshot and restores grants after reconnecting', async () => {
    vi.useFakeTimers();
    const lines: string[] = [];
    const onReady = vi.fn();
    const sockets: FakeSocket[] = [];
    const f = link({
      handshakeTimeoutMs: 60_000,
      log: line => lines.push(line),
      onReady,
      connect: url => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
      },
    });
    const first = sockets[0];
    if (!first) throw new Error('Missing socket');
    first.receive({ type: 'challenge', nonce });
    await flushMicrotasks();
    expect(first.sent).toContainEqual(expect.objectContaining({ type: 'proof' }));
    await vi.advanceTimersByTimeAsync(30_000);
    first.receive({ type: 'snapshot', grants: [grant], freshForMs: 30_000 });
    await flushMicrotasks();
    expect(first.closed).toBe(4408);
    expect(onReady).not.toHaveBeenCalled();
    expect(f.stack.grants.fresh()).toBe(false);
    expect(f.stack.grants.lookup(grant.address)).toBeUndefined();
    expect(parseFailureLog(lines[0])).toMatchObject({ reason: 'stale_link' });

    await vi.waitFor(() => expect(sockets).toHaveLength(2));
    const second = sockets[1];
    if (!second) throw new Error('Missing reconnected socket');
    second.receive({ type: 'challenge', nonce });
    await flushMicrotasks();
    expect(second.sent).toContainEqual(expect.objectContaining({ type: 'proof' }));
    second.receive({ type: 'snapshot', grants: [grant], freshForMs: 30_000 });
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(f.stack.grants.fresh()).toBe(true);
    expect(f.stack.grants.lookup(grant.address)?.sandboxId).toBe(grant.sandboxId);
    await f.stop();
  });

  it('anchors a delayed renewal to heartbeat send time so grants cannot outlive the DO deadline', async () => {
    vi.useFakeTimers();
    const f = link();
    const [socket] = f.sockets;
    if (!socket) throw new Error('Missing socket');
    await handshake(socket);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(socket.sent.at(-1)).toEqual({ type: 'heartbeat' });
    await vi.advanceTimersByTimeAsync(19_000);
    socket.receive({ type: 'renew', freshForMs: 30_000 });
    expect(f.stack.grants.fresh()).toBe(true);
    await vi.advanceTimersByTimeAsync(10_999);
    expect(f.stack.grants.fresh()).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.stack.grants.fresh()).toBe(false);
    expect(f.stack.grants.lookup(grant.address)).toBeUndefined();
    expect(socket.closed).toBe(4408);
    await f.stop();
  });

  it('anchors pipelined renewals FIFO to their matching heartbeat send times', async () => {
    vi.useFakeTimers();
    const f = link();
    const [socket] = f.sockets;
    if (!socket) throw new Error('Missing socket');
    await handshake(socket);
    await vi.advanceTimersByTimeAsync(25_000);
    socket.receive({ type: 'renew', freshForMs: 30_000 });
    socket.receive({ type: 'renew', freshForMs: 30_000 });
    expect(f.stack.grants.fresh()).toBe(true);
    await vi.advanceTimersByTimeAsync(24_999);
    expect(f.stack.grants.fresh()).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.stack.grants.fresh()).toBe(false);
    expect(socket.closed).toBe(4408);
    await f.stop();
  });

  it('expires immediately when a renewal arrives after its heartbeat anchor deadline', async () => {
    vi.useFakeTimers();
    const lines: string[] = [];
    const onDisconnected = vi.fn();
    const f = link({ log: line => lines.push(line), onDisconnected });
    const [socket] = f.sockets;
    if (!socket) throw new Error('Missing socket');
    await handshake(socket);
    await vi.advanceTimersByTimeAsync(25_000);
    socket.receive({ type: 'renew', freshForMs: 12_000 });
    await flushMicrotasks();
    expect(f.stack.grants.fresh()).toBe(false);
    expect(f.stack.grants.lookup(grant.address)).toBeUndefined();
    expect(socket.closed).toBe(4408);
    expect(onDisconnected).toHaveBeenCalledTimes(1);
    expect(parseFailureLog(lines[0])).toMatchObject({ reason: 'stale_link' });
    await f.stop();
  });

  it('closes an unsolicited renewal as stale without extending grant freshness', async () => {
    vi.useFakeTimers();
    const lines: string[] = [];
    const f = link({ handshakeTimeoutMs: 60_000, log: line => lines.push(line) });
    const [socket] = f.sockets;
    if (!socket) throw new Error('Missing socket');
    await handshake(socket);
    await vi.advanceTimersByTimeAsync(5_000);
    socket.receive({ type: 'renew', freshForMs: 30_000 });
    await flushMicrotasks();
    expect(socket.closed).toBe(4408);
    expect(parseFailureLog(lines[0])).toMatchObject({ reason: 'stale_link' });
    await vi.advanceTimersByTimeAsync(24_999);
    expect(f.stack.grants.fresh()).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.stack.grants.fresh()).toBe(false);
    await f.stop();
  });

  it('escalates reconnect backoff across prompt post-snapshot closes up to the 30 s cap', async () => {
    vi.useFakeTimers();
    const onReady = vi.fn();
    const onDisconnected = vi.fn();
    const attempts: number[] = [];
    const f = link({
      onReady,
      onDisconnected,
      reconnectDelayMs: attempt => {
        attempts.push(attempt);
        return 0;
      },
    });
    for (let cycle = 0; cycle < 7; cycle += 1) {
      const socket = f.sockets[cycle];
      if (!socket) throw new Error('Missing socket');
      await handshake(socket);
      socket.emitClose(1006);
      await flushMicrotasks();
      expect(onDisconnected).toHaveBeenCalledTimes(cycle + 1);
      await vi.waitFor(() => expect(f.sockets).toHaveLength(cycle + 2));
      expect(attempts).toHaveLength(cycle + 1);
      // The default delay formula caps at 30 s; the attempt sequence itself must escalate.
      expect(Math.min(30_000, 500 * 2 ** (attempts[cycle] ?? 0))).toBe(
        Math.min(30_000, 500 * 2 ** (cycle + 1))
      );
    }
    expect(attempts).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(onReady).toHaveBeenCalledTimes(7);
    await f.stop();
  });

  it('does not reset reconnect backoff when unrenewed grants expire on a ready link', async () => {
    vi.useFakeTimers();
    const attempts: number[] = [];
    const f = link({
      reconnectDelayMs: attempt => {
        attempts.push(attempt);
        return 0;
      },
    });
    const [first] = f.sockets;
    if (!first) throw new Error('Missing socket');
    await handshake(first);
    first.emitClose(1006);
    await flushMicrotasks();
    await vi.waitFor(() => expect(f.sockets).toHaveLength(2));
    const second = f.sockets[1];
    if (!second) throw new Error('Missing reconnected socket');
    await handshake(second);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(second.closed).toBe(4408);
    expect(f.stack.grants.fresh()).toBe(false);
    await flushMicrotasks();
    // The link was ready for 30 s, but its grants had expired, so backoff escalates instead of resetting.
    await vi.waitFor(() => expect(f.sockets).toHaveLength(3));
    expect(attempts).toEqual([1, 2]);
    await f.stop();
  });

  it('resets reconnect backoff after a renewed link stays healthy for 30 s', async () => {
    vi.useFakeTimers();
    const attempts: number[] = [];
    const onDisconnected = vi.fn();
    const f = link({
      onDisconnected,
      reconnectDelayMs: attempt => {
        attempts.push(attempt);
        return 0;
      },
    });
    const [first] = f.sockets;
    if (!first) throw new Error('Missing socket');
    await handshake(first);
    first.emitClose(1006);
    await flushMicrotasks();
    await vi.waitFor(() => expect(f.sockets).toHaveLength(2));
    const second = f.sockets[1];
    if (!second) throw new Error('Missing reconnected socket');
    await handshake(second);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(second.sent.at(-1)).toEqual({ type: 'heartbeat' });
    second.receive({ type: 'renew', freshForMs: 30_000 });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(f.stack.grants.fresh()).toBe(true);
    second.emitClose(1006);
    await flushMicrotasks();
    expect(onDisconnected).toHaveBeenCalledTimes(2);
    // Backoff resets to attempt 0, so the next reconnect uses the 500 ms base delay.
    await vi.waitFor(() => expect(f.sockets).toHaveLength(3));
    expect(attempts).toEqual([1, 0]);
    await f.stop();
  });
});

describe('stack proxy egress over real sockets', () => {
  it('selects the grant from a dual-stack listener and closes a live stream on revoke', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'ec2-stack-link-'));
    const certificates = await createHostCertificates(
      directory,
      await createProxyAuthority(directory)
    );
    const cancelled = Promise.withResolvers<void>();
    const f = link();
    f.upstream.mockResolvedValueOnce(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('git-stream-started'));
          },
          cancel() {
            cancelled.resolve();
          },
        })
      )
    );
    const local = { ...grant, address: '127.0.0.1' };
    const [worker] = f.sockets;
    await handshake(worker, [local]);
    authorizeScm(worker, { kind: 'forward', headers: [] });
    const proxy = createTransparentTlsServer({
      leases: f.stack.grants,
      resolve: async () => ['127.0.0.1'],
      certificate: host => certificates.certificate(host),
    });
    proxy.server.listen(0, '::');
    await once(proxy.server, 'listening');
    const address = proxy.server.address();
    if (!address || typeof address === 'string') throw new Error('Missing proxy address');
    const connect = () =>
      connectTls({
        host: '127.0.0.1',
        port: address.port,
        servername: 'github.com',
        ca: certificates.authority,
      });
    const active = connect();
    try {
      await once(active, 'secureConnect');
      active.write('GET /o/r.git/info/refs HTTP/1.1\r\nHost: github.com\r\n\r\n');
      const started = Promise.withResolvers<void>();
      let received = '';
      active.on('data', chunk => {
        received += chunk.toString();
        if (received.includes('git-stream-started')) started.resolve();
      });
      await started.promise;
      expect(worker.sent.find(message => message.type === 'scm')).toMatchObject({
        sandboxId: local.sandboxId,
        allocationId: local.allocationId,
      });

      const closed = once(active, 'close');
      worker.receive({
        type: 'revoke',
        address: local.address,
        allocationId: local.allocationId,
      });
      await Promise.all([closed, cancelled.promise]);
      const refused = connect();
      try {
        await expect(once(refused, 'secureConnect')).rejects.toThrow();
      } finally {
        refused.destroy();
      }
      expect(f.upstream).toHaveBeenCalledTimes(1);
      expect(worker.sent.filter(message => message.type === 'audit')).toHaveLength(1);
    } finally {
      active.destroy();
      proxy.close();
      await f.stop();
      await certificates.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
