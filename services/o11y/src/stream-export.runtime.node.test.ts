import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOCAL_STS_ISSUER, STS_O11Y_API_METRICS_WRITE } from '@kilocode/sts-contracts';
import {
  serviceClaims,
  signToken,
  testSigner,
  type TestSigner,
} from '@kilocode/sts-contracts/testing';
import { unstable_readConfig, unstable_startWorker } from 'wrangler';
import { afterEach, beforeEach, expect, it } from 'vitest';

type LocalWorker = {
  ready: Promise<void>;
  fetch(
    url: string,
    init?: { method?: string; headers?: Record<string, string>; body?: string }
  ): Promise<{ status: number; json(): Promise<unknown>; text(): Promise<string> }>;
  dispose(): Promise<void>;
};

type SendObservation = {
  users: string[];
  labels: string[];
  recordCount: number;
  completed: boolean;
};
type FixtureState = { aeWrites: { blobs?: string[] }[]; sends: SendObservation[] };

const CROSS_REQUEST_FRAGMENT = 'created by a request that has since ended';
const HUNG_FRAGMENT = "detected that your Worker's code had hung";
const HELD_USER = 'user_a';
const HELD_LABEL = 'req_a';

let worker: LocalWorker | undefined;
let server: Server | undefined;
let tempDir: string | undefined;
let origin = '';
let signer: TestSigner;
let workerdLogs: string[];
let heldGate: ServerResponse | null;
let gateReleased: boolean;

function releaseGate(): void {
  gateReleased = true;
  heldGate?.end('released');
  heldGate = null;
}

beforeEach(async () => {
  worker = undefined;
  server = undefined;
  tempDir = undefined;
  origin = '';
  workerdLogs = [];
  heldGate = null;
  gateReleased = false;
  signer = await testSigner();
  const localServer = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/.well-known/jwks.json') {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(signer.jwks));
      return;
    }
    if (url.pathname === '/gate') {
      if (url.searchParams.get('label')?.split(',').includes(HELD_LABEL) && !gateReleased) {
        heldGate = response;
        return;
      }
      response.end('ok');
      return;
    }
    response.statusCode = 404;
    response.end('unexpected');
  });
  server = localServer;
  const listening = Promise.withResolvers<void>();
  localServer.once('error', listening.reject);
  localServer.listen(0, '127.0.0.1', () => {
    localServer.off('error', listening.reject);
    listening.resolve();
  });
  await listening.promise;
  origin = `http://127.0.0.1:${(localServer.address() as AddressInfo).port}`;

  const serviceConfig = unstable_readConfig({
    config: fileURLToPath(new URL('../wrangler.jsonc', import.meta.url).href),
  });
  tempDir = await mkdtemp(join(tmpdir(), 'o11y-stream-export-'));
  const configPath = join(tempDir, 'wrangler.json');
  await writeFile(
    configPath,
    JSON.stringify({
      name: 'o11y-stream-export-runtime-test',
      main: fileURLToPath(
        new URL('../test/fixtures/stream-export/worker.ts', import.meta.url).href
      ),
      compatibility_date: serviceConfig.compatibility_date,
      compatibility_flags: serviceConfig.compatibility_flags,
      observability: { traces: { enabled: false } },
      workers_dev: false,
      preview_urls: false,
      vars: {
        STS_ENVIRONMENT: 'development',
        STS_ISSUER: LOCAL_STS_ISSUER,
        GATE_ORIGIN: origin,
      },
    })
  );

  const started = await unstable_startWorker({
    config: configPath,
    dev: {
      remote: false,
      persist: false,
      server: { hostname: '127.0.0.1', port: 0 },
      inspector: false,
      watch: false,
      logLevel: 'debug',
      structuredLogsHandler: (log: { message: string }) => workerdLogs.push(log.message),
    },
  });
  worker = started;
  await started.ready;
}, 60_000);

afterEach(async () => {
  releaseGate();
  if (worker) {
    await worker.dispose();
    worker = undefined;
  }
  if (server?.listening) {
    const closingServer = server;
    const closed = Promise.withResolvers<void>();
    closingServer.close(() => closed.resolve());
    closingServer.closeAllConnections?.();
    await closed.promise;
  }
  server = undefined;
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  }
});

async function bearer(): Promise<string> {
  return signToken(
    signer,
    serviceClaims({
      issuer: LOCAL_STS_ISSUER,
      workload: 'ai-gateway',
      audience: STS_O11Y_API_METRICS_WRITE.audience,
      scope: STS_O11Y_API_METRICS_WRITE.scope,
      environment: 'development',
    })
  );
}

function metricsBody(kiloUserId: string, mode: string): string {
  return JSON.stringify({
    kiloUserId,
    mode,
    isAnonymous: false,
    isStreaming: true,
    userByok: false,
    provider: 'openai',
    requestedModel: 'kilo-auto/frontier',
    resolvedModel: 'model-a',
    toolsAvailable: [],
    toolsUsed: [],
    ttfbMs: 1,
    completeRequestMs: 2,
    statusCode: 200,
  });
}

function requireWorker(): LocalWorker {
  if (!worker) throw new Error('Runtime worker is not running');
  return worker;
}

async function postMetric(kiloUserId: string, mode: string): Promise<number> {
  const reply = await requireWorker().fetch('http://o11y-stream-export.test/ingest/api-metrics', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${await bearer()}` },
    body: metricsBody(kiloUserId, mode),
  });
  await reply.text();
  return reply.status;
}

async function fixtureState(): Promise<FixtureState> {
  const reply = await requireWorker().fetch('http://o11y-stream-export.test/__state');
  return (await reply.json()) as FixtureState;
}

function logText(): string {
  return workerdLogs.join('\n');
}

async function poll(check: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return true;
    if (Date.now() >= deadline) return false;
    const nap = Promise.withResolvers<void>();
    setTimeout(nap.resolve, 100);
    await nap.promise;
  }
}

async function sendCompleted(label: string): Promise<boolean> {
  const state = await fixtureState();
  return state.sends.some(
    send => send.completed && send.labels.length === 1 && send.labels[0] === label
  );
}

async function sendStarted(label: string): Promise<boolean> {
  const state = await fixtureState();
  return state.sends.some(send => send.labels.includes(label));
}

it('exports each request independently while an earlier send is held', async () => {
  expect(await postMetric(HELD_USER, HELD_LABEL)).toBe(204);
  expect(await poll(() => sendStarted(HELD_LABEL), 10_000)).toBe(true);

  expect(await postMetric('user_b', 'req_b')).toBe(204);
  const bFinished = await poll(
    async () => (await sendCompleted('req_b')) || logText().includes(HUNG_FRAGMENT),
    15_000
  );

  expect(await postMetric('user_c', 'req_c')).toBe(204);
  const cFinished = await poll(
    async () => (await sendCompleted('req_c')) || logText().includes(CROSS_REQUEST_FRAGMENT),
    15_000
  );

  const beforeRelease = await fixtureState();
  const bCompletedBeforeRelease = beforeRelease.sends.some(
    send => send.completed && send.labels.length === 1 && send.labels[0] === 'req_b'
  );
  const cCompletedBeforeRelease = beforeRelease.sends.some(
    send => send.completed && send.labels.length === 1 && send.labels[0] === 'req_c'
  );
  const aCompletedBeforeRelease = beforeRelease.sends.some(
    send => send.completed && send.labels.includes(HELD_LABEL)
  );

  releaseGate();
  const aFinished = await poll(() => sendCompleted(HELD_LABEL), 10_000);

  expect(await postMetric('user_d', 'req_d')).toBe(204);
  const dFinished = await poll(() => sendCompleted('req_d'), 10_000);

  const state = await fixtureState();
  const logs = logText();
  const diagnostics = logs
    .split('\n')
    .filter(
      line =>
        line.includes(CROSS_REQUEST_FRAGMENT) ||
        line.includes(HUNG_FRAGMENT) ||
        line.includes('different request context')
    );
  console.log(`workerd cross-request diagnostics (${diagnostics.length}):`);
  for (const line of diagnostics) console.log(line);

  expect(diagnostics).toEqual([]);
  expect(logs).not.toContain(CROSS_REQUEST_FRAGMENT);
  expect(logs).not.toContain(HUNG_FRAGMENT);
  expect(bFinished).toBe(true);
  expect(cFinished).toBe(true);
  expect(aFinished).toBe(true);
  expect(dFinished).toBe(true);
  expect(bCompletedBeforeRelease).toBe(true);
  expect(cCompletedBeforeRelease).toBe(true);
  expect(aCompletedBeforeRelease).toBe(false);
  expect(state.aeWrites).toHaveLength(4);
  expect(state.aeWrites.map(write => write.blobs?.[6])).toEqual(
    ['user_a', 'user_b', 'user_c', 'user_d'].map(user =>
      createHash('sha256').update(user).digest('hex')
    )
  );
  expect(state.sends.filter(send => send.completed).map(send => send.labels)).toEqual(
    expect.arrayContaining([['req_a'], ['req_b'], ['req_c'], ['req_d']])
  );
  expect(state.sends.every(send => send.recordCount === 1)).toBe(true);
  expect(state.sends.filter(send => send.completed)).toHaveLength(4);
  for (const send of state.sends) {
    expect(send.users).toEqual(['']);
  }
  const serializedSends = JSON.stringify(state.sends);
  for (const user of ['user_a', 'user_b', 'user_c', 'user_d']) {
    expect(serializedSends).not.toContain(user);
  }
  for (const write of state.aeWrites) {
    expect(JSON.stringify(write.blobs)).not.toContain('user_a');
    expect(JSON.stringify(write.blobs)).not.toContain('user_b');
  }
}, 90_000);
