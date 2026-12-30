// The AI Gateway's auto-routing edges,
// through the real clients and the real token client: only the network (the STS mint and the Worker
// call) and the Vercel identity are faked. Do not import `jest` from '@jest/globals': the SWC
// transform hoists these `jest.mock` calls only with the global `jest`.
const mockWorkerUrls: Record<string, string | undefined> = {};
jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/lib/config.server'),
  // Read at each call, so a test can point an edge at the local Worker on loopback.
  get AUTO_ROUTING_WORKER_URL() {
    return mockWorkerUrls.AUTO_ROUTING_WORKER_URL ?? 'https://auto-routing.kiloapps.io';
  },
  get AUTO_ROUTING_BENCHMARK_WORKER_URL() {
    return (
      mockWorkerUrls.AUTO_ROUTING_BENCHMARK_WORKER_URL ??
      'https://auto-routing-benchmark.kiloapps.io'
    );
  },
}));
jest.mock('@vercel/functions', () => ({
  getCache: jest.fn(() => ({})),
  waitUntil: jest.fn(),
}));
jest.mock('@kilocode/service-token-client/vercel', () => ({
  vercelIdentity: jest.fn(() => async () => 'exchanged-identity-token'),
}));

jest.mock('./manual-request-origin', () => ({
  issueManualOrigin: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {},
  primaryDatabaseWriteHost: async () => '127.0.0.1',
}));

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import {
  LOCAL_STS_ISSUER,
  STS_AUTO_ROUTING_BENCHMARK_ROUTING_TABLES_READ,
  STS_AUTO_ROUTING_DECIDE,
  STS_AUTO_ROUTING_CLASSIFY,
  STS_ISSUERS,
} from '@kilocode/sts-contracts';
import type { EfficientDecisionParams } from './auto-routing-decision';

const PRODUCTION = { VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' };
const MINT_URL = `${STS_ISSUERS.production}/v1/token`;
const LOCAL_MINT_URL = `${LOCAL_STS_ISSUER}/v1/token`;
const isMintUrl = (url: string): boolean => url === MINT_URL || url === LOCAL_MINT_URL;
const nativeFetch = globalThis.fetch;
// Every client here calls `fetch` with a string URL.
const fetchMock = jest.fn<Promise<Response>, [string, RequestInit?]>();
let mintAnswer: 'issue' | 'deny' = 'issue';
let minted = 0;

function mintResponse(init: RequestInit | undefined): Response {
  const body = JSON.parse(init?.body as string) as {
    tokens: { audience: string; scope: string }[];
  };
  const [request] = body.tokens;
  if (request === undefined) throw new Error('mint without a token request');
  if (mintAnswer === 'deny') {
    return Response.json({
      status: 'ok',
      tokens: [{ status: 'denied', ...request, reason: 'unknown_scope' }],
    });
  }
  minted += 1;
  return Response.json({
    status: 'ok',
    tokens: [
      {
        status: 'issued',
        ...request,
        token: `minted-token-${minted}`,
        jti: `jti-${minted}`,
        expiresAt: Math.floor(Date.now() / 1000) + 300,
      },
    ],
  });
}

const decision = {
  model: 'anthropic/claude-haiku-4',
  taskType: 'implementation',
  subtaskType: 'feature_development',
  source: 'benchmark',
  tableVersion: 'v1',
  sticky: false,
};

function workerResponse(url: string): Response {
  return url.endsWith('/decide')
    ? Response.json({ cost: 0, decision, classifierResult: null })
    : Response.json({ table: null, publishedAt: null });
}

const params: EfficientDecisionParams = {
  apiKind: 'chat_completions',
  body: { model: 'kilo-auto/efficient', messages: [{ role: 'user', content: 'Fix the bug.' }] },
  requestedModel: 'kilo-auto/efficient',
  providerHints: { provider: null, providerOptions: null },
  bodyBytes: 64,
  userId: 'user-1',
  organizationId: null,
  sessionId: null,
  machineId: null,
  clientRequestId: null,
  mode: null,
  userAgent: null,
  feature: null,
  parentSessionId: null,
};

type GatewayClients = { decide: () => Promise<unknown>; routingTable: () => Promise<unknown> };

/** Fresh modules, so each test starts with a cold token client and installs its own sender. */
async function loadGateway(
  runtime: { VERCEL_ENV?: string; VERCEL_TARGET_ENV?: string } = PRODUCTION
): Promise<GatewayClients> {
  jest.resetModules();
  const sender = await import('./auto-routing-sender');
  const gateway = await import('./auto-routing-gateway-sender');
  sender.installAutoRoutingSender(gateway.createGatewayAutoRoutingSender(runtime));
  const { fetchEfficientAutoDecision } = await import('./auto-routing-decision');
  const { getBenchmarkRoutingTable } = await import('./auto-routing-benchmark-admin-client');
  return {
    decide: () => fetchEfficientAutoDecision(params, { onError: () => {} }),
    routingTable: () => getBenchmarkRoutingTable('efficient'),
  };
}

type Edge = {
  name: string;
  request: { audience: string; scope: string };
  workerUrl: string;
  call: (clients: GatewayClients) => Promise<unknown>;
};

const EDGES: Edge[] = [
  {
    name: 'POST /decide',
    request: STS_AUTO_ROUTING_DECIDE,
    workerUrl: 'https://auto-routing.kiloapps.io/decide',
    call: clients => clients.decide(),
  },
  {
    name: 'GET /admin/routing-table',
    request: STS_AUTO_ROUTING_BENCHMARK_ROUTING_TABLES_READ,
    workerUrl: 'https://auto-routing-benchmark.kiloapps.io/admin/routing-table?router=efficient',
    call: clients => clients.routingTable(),
  },
];

function mintCalls() {
  return fetchMock.mock.calls.filter(([url]) => isMintUrl(url));
}

function workerCalls() {
  return fetchMock.mock.calls.filter(([url]) => !isMintUrl(url));
}

function sentAuthorization(index = 0): string | null {
  return new Headers(workerCalls()[index]?.[1]?.headers).get('authorization');
}

beforeEach(() => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    INTERNAL_API_SECRET: 'legacy-internal-secret',
  });
  for (const key of Object.keys(mockWorkerUrls)) delete mockWorkerUrls[key];
  mintAnswer = 'issue';
  minted = 0;
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input, init) =>
    isMintUrl(input) ? mintResponse(init) : workerResponse(input)
  );
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  process.env.KILO_STS_WORKLOAD = 'ai-gateway';
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  globalThis.fetch = nativeFetch;
  globalThis.__kilocodeAutoRoutingSender = undefined;
  delete process.env.KILO_STS_WORKLOAD;
  jest.restoreAllMocks();
});

it('sends a canonical manual payload using only the classify STS scope', async () => {
  mockWorkerUrls.AUTO_ROUTING_WORKER_URL = 'http://127.0.0.1:9910';
  await loadGateway({});
  delete process.env.USE_PRODUCTION_DB;
  const { issueManualOrigin } = await import('./manual-request-origin');
  const { classifyManualRequest } = await import('./manual-classification');
  const { ManualClassifyPayloadSchema, manualProofMessage } =
    await import('@kilocode/auto-routing-contracts');
  const { createHmac } = await import('node:crypto');
  const usageId = '01979510-4200-7000-8000-000000000001';
  const key = 'synthetic-proof-key-distinct-from-claim-key';
  process.env.MANUAL_REQUEST_CLAIM_SECRET = 'synthetic-claim-key-for-the-gateway';
  process.env.MANUAL_REQUEST_PROOF_SECRET = key;
  jest.mocked(issueManualOrigin).mockResolvedValue({
    requestClaim: 'A'.repeat(43),
    firstUsageId: usageId,
    usageId,
    stepKind: 'first_step',
  });

  await classifyManualRequest({
    apiKind: 'chat_completions',
    body: { model: 'openai/gpt-4o', messages: [{ role: 'user', content: 'synthetic request' }] },
    bodyBytes: 64,
    userId: 'user-1',
    organizationId: 'org-9',
    sessionId: 's1',
    clientRequestId: 'R1',
    requestedModel: 'openai/gpt-4o',
    usageId,
    classifierPolicy: {},
  });

  expect(JSON.parse(mintCalls()[0]?.[1]?.body as string)).toEqual({
    tokens: [STS_AUTO_ROUTING_CLASSIFY],
  });
  expect(workerCalls()).toHaveLength(1);
  expect(workerCalls()[0]?.[0]).toBe('http://127.0.0.1:9910/classify');
  expect(sentAuthorization()).toBe('Bearer minted-token-1');
  const wire = workerCalls()[0]?.[1]?.body;
  if (typeof wire !== 'string') throw new Error('Expected a serialized classify payload');
  const raw: unknown = JSON.parse(wire);
  expect(wire).toBe(JSON.stringify(raw));
  const payload = ManualClassifyPayloadSchema.parse(raw);
  expect(payload.manualRequest.proof).toBe(
    createHmac('sha256', key).update(manualProofMessage(payload)).digest('base64url')
  );
});

describe.each(EDGES)('the gateway sender on $name', edge => {
  it('sends exactly one STS token of the route scope, and no secret', async () => {
    const clients = await loadGateway();
    await edge.call(clients);

    expect(mintCalls()).toHaveLength(1);
    expect(JSON.parse(mintCalls()[0]?.[1]?.body as string)).toEqual({ tokens: [edge.request] });
    expect(workerCalls()).toHaveLength(1);
    expect(sentAuthorization()).toBe('Bearer minted-token-1');
    expect(workerCalls()[0]?.[1]?.redirect).toBe('error');
  });

  it('holds the token: two calls, one mint', async () => {
    const clients = await loadGateway();
    await edge.call(clients);
    await edge.call(clients);

    expect(mintCalls()).toHaveLength(1);
    expect(workerCalls()).toHaveLength(2);
    expect(sentAuthorization(1)).toBe('Bearer minted-token-1');
  });

  it('sends nothing, and never the secret, when STS refuses the token', async () => {
    mintAnswer = 'deny';
    const clients = await loadGateway();
    await edge.call(clients).catch(() => {});

    expect(mintCalls()).toHaveLength(1);
    expect(workerCalls()).toHaveLength(0);
  });

  it('sends nothing outside the ai-gateway build', async () => {
    delete process.env.KILO_STS_WORKLOAD;
    const clients = await loadGateway();
    await edge.call(clients).catch(() => {});

    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('the gateway sender', () => {
  it('refuses on staging: neither receiver has a staging deployment', async () => {
    jest.resetModules();
    const sender = await import('./auto-routing-sender');
    const gateway = await import('./auto-routing-gateway-sender');
    sender.installAutoRoutingSender(
      gateway.createGatewayAutoRoutingSender({
        VERCEL_ENV: 'preview',
        VERCEL_TARGET_ENV: 'staging',
      })
    );
    const { fetchEfficientAutoDecision } = await import('./auto-routing-decision');

    await expect(fetchEfficientAutoDecision(params, { onError: () => {} })).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('mints from the loopback issuer when local development targets the local Worker', async () => {
    mockWorkerUrls.AUTO_ROUTING_WORKER_URL = 'http://localhost:8810';
    await loadGateway({});
    const { fetchEfficientAutoDecision } = await import('./auto-routing-decision');

    await expect(
      fetchEfficientAutoDecision(params, {
        workerUrl: 'http://localhost:8810',
        onError: () => {},
      })
    ).resolves.not.toBeNull();
    expect(mintCalls()).toHaveLength(1);
    expect(mintCalls()[0]?.[0]).toBe(LOCAL_MINT_URL);
    expect(workerCalls()[0]?.[0]).toBe('http://localhost:8810/decide');
    expect(sentAuthorization()).toBe('Bearer minted-token-1');
  });

  it('accepts the local Worker at any worktree offset port', async () => {
    mockWorkerUrls.AUTO_ROUTING_WORKER_URL = 'http://127.0.0.1:9910';
    await loadGateway({});
    const { fetchEfficientAutoDecision } = await import('./auto-routing-decision');

    await expect(
      fetchEfficientAutoDecision(params, {
        workerUrl: 'http://127.0.0.1:9910',
        onError: () => {},
      })
    ).resolves.not.toBeNull();
    expect(mintCalls()).toHaveLength(1);
    expect(mintCalls()[0]?.[0]).toBe(LOCAL_MINT_URL);
    expect(workerCalls()[0]?.[0]).toBe('http://127.0.0.1:9910/decide');
  });

  it('accepts canonical IPv6 loopback like the other URL guards', async () => {
    mockWorkerUrls.AUTO_ROUTING_WORKER_URL = 'http://[::1]:9910';
    await loadGateway({});
    const { fetchEfficientAutoDecision } = await import('./auto-routing-decision');

    await expect(
      fetchEfficientAutoDecision(params, {
        workerUrl: 'http://[::1]:9910',
        onError: () => {},
      })
    ).resolves.not.toBeNull();
    expect(workerCalls()[0]?.[0]).toBe('http://[::1]:9910/decide');
  });

  it('refuses any https host other than the receiver origin', async () => {
    await loadGateway();
    const { fetchEfficientAutoDecision } = await import('./auto-routing-decision');

    await expect(
      fetchEfficientAutoDecision(params, {
        workerUrl: 'https://auto-routing.example.com',
        onError: () => {},
      })
    ).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
