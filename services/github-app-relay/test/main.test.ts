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
import {
  STS_GITHUB_APP_RELAY,
  STS_GITHUB_APP_RELAY_STS_MINT,
  STS_INTERNAL_WORKLOAD,
} from '@kilocode/sts-contracts';
import { createVerifier, type JwksSource } from '@kilocode/verify';
import { SignJWT, calculateJwkThumbprint, exportJWK, generateKeyPair } from 'jose';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { RELAY_DEFAULTS, startRelay, type RunningRelay } from '../src/main';
import { RELAY_AUTHORIZATION_HEADER, type StsVerifier } from '../src/relay';

const PRODUCTION_ISSUER = 'https://sts.test';
const MINT_UPSTREAM_PATH = `/app/installations/${STS_GITHUB_APP_RELAY.installationId}/access_tokens`;
const MINT_PATH = `${STS_GITHUB_APP_RELAY.prefix}/app/installations/${STS_GITHUB_APP_RELAY.installationId}/access_tokens`;

type Issuer = {
  issuer: string;
  environment: 'production';
  kid: string;
  key: CryptoKey;
  jwks: JwksSource;
};

async function makeIssuer(): Promise<Issuer> {
  const { privateKey, publicKey } = await generateKeyPair('EdDSA', { extractable: true });
  const jwk = await exportJWK(publicKey);
  const kid = await calculateJwkThumbprint(jwk);
  const body = { keys: [{ ...jwk, kid, alg: 'EdDSA', use: 'sig' }] };
  return {
    issuer: PRODUCTION_ISSUER,
    environment: 'production',
    kid,
    key: privateKey,
    jwks: async () => ({ body, age: 0, oldestAge: 0 }),
  };
}

let production: Issuer;
beforeAll(async () => {
  production = await makeIssuer();
});

function verifierOf(from: Issuer): StsVerifier {
  return {
    issuer: from.issuer,
    environment: from.environment,
    verifier: createVerifier({
      audience: STS_GITHUB_APP_RELAY_STS_MINT.audience,
      environment: from.environment,
      resourceMetadataUrl: 'https://github-app-relay.test/.well-known/oauth-protected-resource',
      sts: { issuer: from.issuer, jwks: from.jwks },
    }),
  };
}

async function stsToken(): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return await new SignJWT({
    iss: production.issuer,
    exp: now + 300,
    aud: STS_GITHUB_APP_RELAY_STS_MINT.audience,
    sub: `service:${STS_INTERNAL_WORKLOAD}`,
    client_id: STS_INTERNAL_WORKLOAD,
    iat: now,
    jti: crypto.randomUUID(),
    scope: STS_GITHUB_APP_RELAY_STS_MINT.scope,
    req: STS_INTERNAL_WORKLOAD,
    env: production.environment,
  })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid: production.kid })
    .sign(production.key);
}

function stsAppAssertion(nowMs: number): string {
  const nowSeconds = Math.floor(nowMs / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      iss: STS_GITHUB_APP_RELAY.clientId,
      iat: nowSeconds - 60,
      exp: nowSeconds + 540,
    })
  ).toString('base64url');
  return `Bearer ${header}.${payload}.synthetic_signature`;
}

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
    log: () => undefined,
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
  const auth = await stsToken();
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
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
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
