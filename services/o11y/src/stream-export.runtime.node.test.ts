import { createServer, type Server, type ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
import { LOCAL_STS_ISSUER, STS_O11Y_API_METRICS_WRITE } from '@kilocode/sts-contracts';
import {
  serviceClaims,
  signToken,
  testSigner,
  type TestSigner,
} from '@kilocode/sts-contracts/testing';
import { unstable_startWorker } from 'wrangler';
import { afterEach, beforeEach, expect, it } from 'vitest';

type LocalWorker = {
  ready: Promise<void>;
  fetch(
    url: string,
    init?: { method?: string; headers?: Record<string, string>; body?: string }
  ): Promise<{ status: number; json(): Promise<unknown>; text(): Promise<string> }>;
  dispose(): Promise<void>;
};

type SendObservation = { users: string[]; recordCount: number; completed: boolean };
type FixtureState = { aeWrites: { blobs?: string[] }[]; sends: SendObservation[] };

const CROSS_REQUEST_FRAGMENT = 'created by a request that has since ended';
const HUNG_FRAGMENT = "detected that your Worker's code had hung";
const HELD_USER = 'user_a';

let worker: LocalWorker;
let server: Server;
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
  workerdLogs = [];
  heldGate = null;
  gateReleased = false;
  signer = await testSigner();
  server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1:8825');
    if (url.pathname === '/.well-known/jwks.json') {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(signer.jwks));
      return;
    }
    if (url.pathname === '/gate') {
      if (url.searchParams.get('user')?.split(',').includes(HELD_USER) && !gateReleased) {
        heldGate = response;
        return;
      }
      response.end('ok');
      return;
    }
    response.statusCode = 404;
    response.end('unexpected');
  });
  const listening = Promise.withResolvers<void>();
  server.listen(8825, () => listening.resolve());
  await listening.promise;

  worker = await unstable_startWorker({
    config: fileURLToPath(
      new URL('../test/fixtures/stream-export/wrangler.jsonc', import.meta.url).href
    ),
    dev: {
      persist: false,
      server: { port: 0 },
      inspector: false,
      watch: false,
      logLevel: 'debug',
      structuredLogsHandler: (log: { message: string }) => workerdLogs.push(log.message),
    },
  });
  await worker.ready;
}, 60_000);

afterEach(async () => {
  releaseGate();
  await worker.dispose();
  const closed = Promise.withResolvers<void>();
  server.close(() => closed.resolve());
  server.closeAllConnections?.();
  await closed.promise;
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

function metricsBody(kiloUserId: string): string {
  return JSON.stringify({
    kiloUserId,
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

async function postMetric(kiloUserId: string): Promise<number> {
  const reply = await worker.fetch('http://o11y-stream-export.test/ingest/api-metrics', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${await bearer()}` },
    body: metricsBody(kiloUserId),
  });
  await reply.text();
  return reply.status;
}

async function fixtureState(): Promise<FixtureState> {
  const reply = await worker.fetch('http://o11y-stream-export.test/__state');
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

async function sendCompleted(user: string): Promise<boolean> {
  const state = await fixtureState();
  return state.sends.some(
    send => send.completed && send.users.length === 1 && send.users[0] === user
  );
}

async function sendStarted(user: string): Promise<boolean> {
  const state = await fixtureState();
  return state.sends.some(send => send.users.includes(user));
}

it('exports each request independently while an earlier send is held', async () => {
  expect(await postMetric(HELD_USER)).toBe(204);
  expect(await poll(() => sendStarted(HELD_USER), 10_000)).toBe(true);

  expect(await postMetric('user_b')).toBe(204);
  const bFinished = await poll(
    async () => (await sendCompleted('user_b')) || logText().includes(HUNG_FRAGMENT),
    15_000
  );

  expect(await postMetric('user_c')).toBe(204);
  const cFinished = await poll(
    async () => (await sendCompleted('user_c')) || logText().includes(CROSS_REQUEST_FRAGMENT),
    15_000
  );

  const beforeRelease = await fixtureState();
  const bCompletedBeforeRelease = beforeRelease.sends.some(
    send => send.completed && send.users.length === 1 && send.users[0] === 'user_b'
  );
  const cCompletedBeforeRelease = beforeRelease.sends.some(
    send => send.completed && send.users.length === 1 && send.users[0] === 'user_c'
  );
  const aCompletedBeforeRelease = beforeRelease.sends.some(
    send => send.completed && send.users.includes(HELD_USER)
  );

  releaseGate();
  const aFinished = await poll(() => sendCompleted(HELD_USER), 10_000);

  expect(await postMetric('user_d')).toBe(204);
  const dFinished = await poll(() => sendCompleted('user_d'), 10_000);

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
  expect(state.aeWrites.map(write => write.blobs?.[6])).toEqual([
    'user_a',
    'user_b',
    'user_c',
    'user_d',
  ]);
  expect(state.sends.filter(send => send.completed).map(send => send.users)).toEqual(
    expect.arrayContaining([['user_a'], ['user_b'], ['user_c'], ['user_d']])
  );
  expect(state.sends.every(send => send.recordCount === 1)).toBe(true);
  expect(state.sends.filter(send => send.completed)).toHaveLength(4);
}, 90_000);
