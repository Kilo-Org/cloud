import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { STS_GITHUB_APP_RELAY } from '@kilocode/sts-contracts';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { RELAY_DEFAULTS, startRelay, type RunningRelay, type StartRelayOptions } from '../src/main';
import { RELAY_AUTHORIZATION_HEADER, type RelayLog } from '../src/relay';
import type { RelayInternalErrorLog } from '../src/server';
import type { RelayRevokeFailureLog } from '../src/sts-github-app';
import {
  PRODUCTION_ISSUER,
  createIssuer,
  stsAppAssertion,
  stsToken,
  verifierOf,
  type Issuer,
} from './sts-fixture';

const MINT_UPSTREAM_PATH = `/app/installations/${STS_GITHUB_APP_RELAY.installationId}/access_tokens`;
const MINT_PATH = `${STS_GITHUB_APP_RELAY.prefix}/app/installations/${STS_GITHUB_APP_RELAY.installationId}/access_tokens`;

let production: Issuer;
beforeAll(async () => {
  production = await createIssuer(PRODUCTION_ISSUER, 'production');
});

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

let running: RunningRelay | null = null;
let stub: Server | null = null;
const pendingReleases: (() => void)[] = [];
let restoreSignals: (() => void) | null = null;

type SignalRawListener = ((signal: NodeJS.Signals) => void) & {
  listener?: (signal: NodeJS.Signals) => void;
};

/** Detaches test-runner signal handlers so process.emit exercises only the relay's listeners. */
function detachSignalListeners(): () => void {
  const events = ['SIGTERM', 'SIGINT'] as const;
  const snapshots = events.map(event => ({
    event,
    raw: process.rawListeners(event) as unknown as SignalRawListener[],
  }));
  for (const event of events) process.removeAllListeners(event);
  return () => {
    for (const { event, raw } of snapshots) {
      for (const listener of raw) {
        if (typeof listener.listener === 'function') process.once(event, listener.listener);
        else process.on(event, listener);
      }
    }
  };
}

function trackedDeferred(): { promise: Promise<void>; resolve: () => void } {
  const created = deferred();
  pendingReleases.push(created.resolve);
  return created;
}

beforeEach(() => {
  restoreSignals = detachSignalListeners();
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const release of pendingReleases.splice(0)) release();
  running?.dispose();
  const openRunning = running;
  running = null;
  if (openRunning !== null && openRunning.server.listening) {
    openRunning.server.closeAllConnections();
    await new Promise<void>(resolve => openRunning.server.close(() => resolve()));
  }
  const openStub = stub;
  stub = null;
  if (openStub !== null) {
    openStub.closeAllConnections();
    await new Promise<void>(resolve => openStub.close(() => resolve()));
  }
  restoreSignals?.();
  restoreSignals = null;
});

type StubCall = { method: string; path: string; authorization: string | null };

async function startGithubStub(handlers: {
  onMint: (res: ServerResponse) => void | Promise<void>;
  onRevoke: (res: ServerResponse) => void | Promise<void>;
}): Promise<{ url: string; calls: StubCall[] }> {
  const calls: StubCall[] = [];
  const server = createServer((req, res) => {
    req.on('end', () => {
      const method = req.method ?? '';
      const path = req.url ?? '';
      calls.push({ method, path, authorization: req.headers.authorization ?? null });
      if (method === 'POST' && path === MINT_UPSTREAM_PATH) {
        void Promise.resolve()
          .then(() => handlers.onMint(res))
          .catch(() => res.destroy());
      } else if (method === 'DELETE' && path === '/installation/token') {
        void Promise.resolve()
          .then(() => handlers.onRevoke(res))
          .catch(() => res.destroy());
      } else {
        res.writeHead(404).end();
      }
    });
    // Drain the request body; the stub never needs its contents.
    req.resume();
  });
  stub = server;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, calls };
}

function syntheticToken(label: string): string {
  return ['ghs', `seeded_synthetic_${label}`].join('_');
}

function overScopedReply(token: string): string {
  const expiresAt = new Date(Date.now() + 3_600_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  return JSON.stringify({
    token,
    expires_at: expiresAt,
    repository_selection: 'selected',
    repositories: [{ full_name: 'Kilo-Org/kilocode' }],
    permissions: { contents: 'read', actions: 'write', metadata: 'read' },
  });
}

async function startTestRelay(options: {
  githubUrl: string;
  exit: (code: number) => void;
  drainTimeoutMs?: number;
  serverCloseTimeoutMs?: number;
  log?: StartRelayOptions['log'];
}): Promise<{ port: number; running: RunningRelay }> {
  const started = startRelay({
    port: 0,
    publicUrl: 'https://github-app-relay.test',
    verifiers: [verifierOf(production)],
    fetch: (url, init) => {
      const parsed = new URL(url);
      return fetch(`${options.githubUrl}${parsed.pathname}${parsed.search}`, {
        ...init,
        redirect: 'manual',
      });
    },
    log: options.log ?? (() => undefined),
    onListening: () => undefined,
    exit: options.exit,
    drainTimeoutMs: options.drainTimeoutMs,
    serverCloseTimeoutMs: options.serverCloseTimeoutMs,
  });
  running = started;
  await once(started.server, 'listening');
  const { port } = started.server.address() as AddressInfo;
  return { port, running: started };
}

type RelayAnswer = { status: number; headers: IncomingHttpHeaders; body: string };

async function sendMint(port: number): Promise<RelayAnswer> {
  const auth = await stsToken(production);
  const body = JSON.stringify({
    repositories: ['kilocode'],
    permissions: { contents: 'read' },
  });
  return await new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path: MINT_PATH,
        method: 'POST',
        agent: false,
        headers: {
          [RELAY_AUTHORIZATION_HEADER]: `Bearer ${auth}`,
          authorization: stsAppAssertion(Date.now()),
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        },
      },
      response => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () =>
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        );
      }
    );
    request.on('error', reject);
    request.end(body);
  });
}

function exitRecorder(): {
  exits: number[];
  called: Promise<void>;
  exit: (code: number) => void;
} {
  const exits: number[] = [];
  const called = deferred();
  return {
    exits,
    called: called.promise,
    exit: (code: number) => {
      exits.push(code);
      called.resolve();
    },
  };
}

async function withTimeout(promise: Promise<unknown>, ms: number, message: string): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      promise.then(() => undefined),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

describe('relay deployment defaults', () => {
  it('derives runtime defaults from deploy/config.json', () => {
    const config = JSON.parse(
      readFileSync(new URL('../deploy/config.json', import.meta.url), 'utf8')
    ) as { publicOrigin: string; loopbackHost: string; loopbackPort: number };
    expect(RELAY_DEFAULTS).toEqual({
      publicUrl: config.publicOrigin,
      loopbackHost: config.loopbackHost,
      port: config.loopbackPort,
    });
  });

  it('ignores an empty RELAY_LOOPBACK_HOST and rejects non-loopback hosts', async () => {
    const previous = process.env.RELAY_LOOPBACK_HOST;
    const options = {
      port: 0,
      publicUrl: 'https://github-app-relay.test',
      verifiers: [verifierOf(production)],
      fetch: async () => new Response(null, { status: 500 }),
      log: () => undefined,
      onListening: () => undefined,
      exit: () => undefined,
    };
    try {
      process.env.RELAY_LOOPBACK_HOST = '';
      running = startRelay(options);
      await once(running.server, 'listening');
      expect((running.server.address() as AddressInfo).address).toBe(RELAY_DEFAULTS.loopbackHost);
      for (const host of ['0.0.0.0', '::', '127.0.0.1:8080', '::1::', 'relay.example.test']) {
        process.env.RELAY_LOOPBACK_HOST = host;
        expect(() => startRelay(options)).toThrow(/loopback IP address/);
      }
    } finally {
      if (previous === undefined) delete process.env.RELAY_LOOPBACK_HOST;
      else process.env.RELAY_LOOPBACK_HOST = previous;
    }
  });
});

describe('the relay process shutdown lifecycle', () => {
  it('drains a held compensating revocation before exit and treats duplicate SIGTERM idempotently', async () => {
    const leakedToken = syntheticToken('revocation_hold_01');
    const revokeStarted = trackedDeferred();
    const releaseRevoke = trackedDeferred();
    const recorder = exitRecorder();
    const { url, calls } = await startGithubStub({
      onMint: res => {
        res
          .writeHead(201, { 'content-type': 'application/json' })
          .end(overScopedReply(leakedToken));
      },
      onRevoke: async res => {
        revokeStarted.resolve();
        await releaseRevoke.promise;
        if (!res.destroyed) res.writeHead(204).end();
      },
    });
    const { port, running: active } = await startTestRelay({ githubUrl: url, exit: recorder.exit });
    const closeSpy = vi.spyOn(active.server, 'close');

    const response = await sendMint(port);
    expect(response.status).toBe(502);
    await revokeStarted.promise;
    const revocations = calls.filter(call => call.method === 'DELETE');
    expect(revocations).toHaveLength(1);
    expect(revocations[0]?.authorization).toBe(`token ${leakedToken}`);

    const closed = once(active.server, 'close');
    expect(process.emit('SIGTERM', 'SIGTERM')).toBe(true);
    expect(process.listenerCount('SIGTERM')).toBe(1);
    expect(process.emit('SIGTERM', 'SIGTERM')).toBe(true);
    await closed;
    await new Promise(resolve => setImmediate(resolve));

    expect(recorder.exits).toEqual([]);
    expect(closeSpy).toHaveBeenCalledTimes(1);

    releaseRevoke.resolve();
    await withTimeout(recorder.called, 2000, 'relay did not exit after revocation completed');
    expect(recorder.exits).toEqual([0]);
    expect(calls.filter(call => call.method === 'DELETE')).toHaveLength(1);
  });

  it('waits for both an in-flight over-scoped mint response and its scheduled revocation', async () => {
    const leakedToken = syntheticToken('inflight_mint_02');
    const mintStarted = trackedDeferred();
    const releaseMint = trackedDeferred();
    const revokeStarted = trackedDeferred();
    const releaseRevoke = trackedDeferred();
    const recorder = exitRecorder();
    const { url, calls } = await startGithubStub({
      onMint: async res => {
        mintStarted.resolve();
        await releaseMint.promise;
        if (!res.destroyed) {
          res
            .writeHead(201, { 'content-type': 'application/json' })
            .end(overScopedReply(leakedToken));
        }
      },
      onRevoke: async res => {
        revokeStarted.resolve();
        await releaseRevoke.promise;
        if (!res.destroyed) res.writeHead(204).end();
      },
    });
    const { port, running: active } = await startTestRelay({ githubUrl: url, exit: recorder.exit });
    const closeSpy = vi.spyOn(active.server, 'close');

    const pendingMint = sendMint(port);
    await mintStarted.promise;
    expect(process.emit('SIGTERM', 'SIGTERM')).toBe(true);
    expect(process.emit('SIGTERM', 'SIGTERM')).toBe(true);
    expect(process.listenerCount('SIGTERM')).toBe(1);
    await new Promise(resolve => setImmediate(resolve));
    expect(recorder.exits).toEqual([]);
    expect(closeSpy).toHaveBeenCalledTimes(1);

    releaseMint.resolve();
    const response = await pendingMint;
    expect(response.status).toBe(502);
    await revokeStarted.promise;
    expect(recorder.exits).toEqual([]);

    expect(process.emit('SIGTERM', 'SIGTERM')).toBe(true);
    expect(closeSpy).toHaveBeenCalledTimes(1);

    releaseRevoke.resolve();
    await withTimeout(recorder.called, 2000, 'relay did not exit after compensation completed');
    expect(recorder.exits).toEqual([0]);
    expect(calls.filter(call => call.method === 'DELETE')).toHaveLength(1);
  });

  it('contains a rejecting compensating revocation and exits cleanly', async () => {
    const leakedToken = syntheticToken('rejecting_revocation_03');
    const revokeStarted = trackedDeferred();
    const releaseReject = trackedDeferred();
    const recorder = exitRecorder();
    const logs: Array<RelayLog | RelayInternalErrorLog | RelayRevokeFailureLog> = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const { url } = await startGithubStub({
        onMint: res => {
          res
            .writeHead(201, { 'content-type': 'application/json' })
            .end(overScopedReply(leakedToken));
        },
        onRevoke: async res => {
          revokeStarted.resolve();
          await releaseReject.promise;
          res.destroy();
        },
      });
      const { port, running: active } = await startTestRelay({
        githubUrl: url,
        exit: recorder.exit,
        log: line => logs.push(line),
      });
      const closeSpy = vi.spyOn(active.server, 'close');

      const response = await sendMint(port);
      expect(response.status).toBe(502);
      await revokeStarted.promise;
      expect(process.emit('SIGTERM', 'SIGTERM')).toBe(true);
      await new Promise(resolve => setImmediate(resolve));
      expect(recorder.exits).toEqual([]);

      releaseReject.resolve();
      await withTimeout(recorder.called, 2000, 'relay did not exit after rejecting revocation');
      await new Promise(resolve => setImmediate(resolve));
      expect(recorder.exits).toEqual([0]);
      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(unhandled).toEqual([]);
      const failures = logs.filter(
        (line): line is RelayRevokeFailureLog =>
          'event' in line && line.event === 'github_app_relay_revoke_failed'
      );
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatchObject({
        event: 'github_app_relay_revoke_failed',
        route: 'sts-access-tokens',
        reason: 'transport_error',
        status: null,
      });
      expect(typeof failures[0]?.errorName).toBe('string');
      expect(failures[0]?.ms).toBeGreaterThanOrEqual(0);
      expect(JSON.stringify(logs)).not.toContain(leakedToken);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('writes a structured revocation failure for an HTTP 500 without leaking the token', async () => {
    const leakedToken = syntheticToken('revoke_http_500_06');
    const recorder = exitRecorder();
    const logs: Array<RelayLog | RelayInternalErrorLog | RelayRevokeFailureLog> = [];
    const { url } = await startGithubStub({
      onMint: res => {
        res
          .writeHead(201, { 'content-type': 'application/json' })
          .end(overScopedReply(leakedToken));
      },
      onRevoke: res => {
        res
          .writeHead(500, { 'content-type': 'application/json' })
          .end(JSON.stringify({ message: `private body ${leakedToken}` }));
      },
    });
    const { port } = await startTestRelay({
      githubUrl: url,
      exit: recorder.exit,
      log: line => logs.push(line),
    });

    const response = await sendMint(port);
    expect(response.status).toBe(502);
    const deadline = Date.now() + 2000;
    while (
      !logs.some(line => 'event' in line && line.event === 'github_app_relay_revoke_failed') &&
      Date.now() < deadline
    ) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    const failures = logs.filter(
      (line): line is RelayRevokeFailureLog =>
        'event' in line && line.event === 'github_app_relay_revoke_failed'
    );
    expect(failures).toEqual([
      {
        event: 'github_app_relay_revoke_failed',
        route: 'sts-access-tokens',
        reason: 'http_status',
        status: 500,
        errorName: null,
        ms: expect.any(Number),
      },
    ]);
    expect(failures[0]?.ms).toBeGreaterThanOrEqual(0);
    const serialized = JSON.stringify(logs);
    expect(serialized).not.toContain(leakedToken);
    expect(serialized).not.toContain('private body');
  });

  it('exits at drainTimeoutMs when a compensating revocation hangs', async () => {
    const leakedToken = syntheticToken('hung_revocation_04');
    const revokeStarted = trackedDeferred();
    const recorder = exitRecorder();
    const { url } = await startGithubStub({
      onMint: res => {
        res
          .writeHead(201, { 'content-type': 'application/json' })
          .end(overScopedReply(leakedToken));
      },
      onRevoke: () => {
        revokeStarted.resolve();
        // Intentionally never respond: fault injection for a hung revocation.
      },
    });
    const { port, running: active } = await startTestRelay({
      githubUrl: url,
      exit: recorder.exit,
      drainTimeoutMs: 50,
      serverCloseTimeoutMs: 1000,
    });
    const closeSpy = vi.spyOn(active.server, 'close');

    const response = await sendMint(port);
    expect(response.status).toBe(502);
    await revokeStarted.promise;

    const startedAt = Date.now();
    expect(process.emit('SIGTERM', 'SIGTERM')).toBe(true);
    expect(process.emit('SIGTERM', 'SIGTERM')).toBe(true);
    await withTimeout(recorder.called, 2000, 'relay did not exit at drain timeout');
    expect(recorder.exits).toEqual([0]);
    expect(Date.now() - startedAt).toBeLessThan(1500);
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('force-closes a stalled request at serverCloseTimeoutMs and still exits', async () => {
    const mintStarted = trackedDeferred();
    const releaseStalled = trackedDeferred();
    const recorder = exitRecorder();
    const { url } = await startGithubStub({
      onMint: async () => {
        mintStarted.resolve();
        await releaseStalled.promise;
      },
      onRevoke: res => {
        res.writeHead(204).end();
      },
    });
    const { port, running: active } = await startTestRelay({
      githubUrl: url,
      exit: recorder.exit,
      serverCloseTimeoutMs: 50,
      drainTimeoutMs: 1000,
    });
    const closeSpy = vi.spyOn(active.server, 'close');

    const pendingMint = sendMint(port).catch((error: unknown) => error);
    await mintStarted.promise;

    const startedAt = Date.now();
    expect(process.emit('SIGTERM', 'SIGTERM')).toBe(true);
    expect(process.emit('SIGTERM', 'SIGTERM')).toBe(true);
    await withTimeout(recorder.called, 2000, 'relay did not exit at server close timeout');
    await withTimeout(pendingMint, 2000, 'stalled client request did not settle');
    expect(recorder.exits).toEqual([0]);
    expect(Date.now() - startedAt).toBeLessThan(1500);
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });
});
