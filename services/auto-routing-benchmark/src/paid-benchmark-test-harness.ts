import { LOCAL_STS_ISSUER } from '@kilocode/sts-contracts';
import { Hono } from 'hono';
import { afterEach, beforeEach, expect, vi } from 'vitest';
import { stsBinding } from './test-support/sts-bundle';
import {
  BENCHMARK_PLATFORM_PROJECT_ID,
  CustomRouterPoolPinsRequestSchema,
  PAID_BENCHMARK_PATH,
  benchmarkProjectId,
  BenchmarkUsageReceiptRequestSchema,
  PaidBenchmarkProgressSchema,
  PaidBenchmarkQuoteSchema,
  PaidBenchmarkStartResultSchema,
  type PaidBenchmarkProgress,
  type PaidBenchmarkQuote,
  type PaidBenchmarkStartResult,
  type PaidBenchmarkWorkerRequest,
} from '@kilocode/auto-routing-contracts';
import type * as z from 'zod';
import { openPaidDatabase, seedBenchmarkConfig } from '../test/paid-benchmark-d1';
import { sqliteD1 } from '../test/sqlite-d1';
import type { HonoEnv } from './hono-env';
import { ACTIVE_MEASUREMENT_REVISION, deciderCasesForRouter } from './measurement-revision';
import {
  PAID_RUN_TERMINAL_INCOMPLETE_REASON,
  pauseUnfundedPaidRequests,
  planReadChunks,
  stagePaidBenchmarkRequest,
  finishPaidBenchmarkRequest,
  reconcilePaidBenchmarkRequests,
  reconcilePaidUsageReceipts,
  registerPaidBenchmarkRoutes,
} from './paid-benchmark';
import {
  enqueuePaidCaseBatchStatements,
  selectPaidModelRequestPayerStatements,
  type PaidBenchmarkRequestRow,
} from './paid-case-store';
import { completePaidCaseStatements, failPaidCasesForUnavailablePairStatements } from './db';
import {
  SERVING_EVIDENCE_GONE_REASON,
  planSlotAt,
  planSlotCount,
  type PaidBenchmarkPlan,
} from './paid-benchmark-plan';
import { computeEngineIdentity, paidRunIdForRequest } from './run';
import { parseTraceContext, runWithTraceContext } from './trace';

const CATALOG = {
  data: [
    {
      id: 'vendor/alpha',
      pricing: { prompt: 1e-6, completion: 2e-6 },
      opencode: { variants: { high: { reasoning: { effort: 'high' } } } },
    },
    { id: 'vendor/cheap', pricing: { prompt: 1e-6, completion: 2e-6 } },
  ],
};

const ENGINE = computeEngineIdentity('decider', 'efficient');
const CASES = deciderCasesForRouter('efficient', ACTIVE_MEASUREMENT_REVISION);
const REPS = 3;
const SLOTS = CASES.length * REPS;
const ROUTER_ID = '11111111-1111-4111-8111-111111111111';

const CONTEXT = {
  ownerType: 'user' as const,
  ownerId: 'user-1',
  baseRouter: 'efficient' as const,
  entries: [{ kind: 'gateway' as const, model: 'vendor/alpha' }],
  clientEvalEntryKeys: [],
};

type Recorded = { url: string; body: unknown };

/** A deterministic `pinnedAt` the pins stub reports; the contract only requires an ISO instant. */
const PINNED_AT = '2026-01-01T00:00:00.000Z';

let app: Hono<HonoEnv>;
let db: D1Database;
let sqlite: ReturnType<typeof openPaidDatabase>['sqlite'];
let billing: Recorded[];
let pins: Recorded[];
/** `${model}\u001f${target}` keys the stub has already pinned, so a replay answers `unchanged`. */
let pinned: Set<string>;

async function parseBody<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
  const body: unknown = await response.json();
  const parsed = schema.safeParse(body);
  if (!parsed.success)
    throw new Error(`unexpected response: ${JSON.stringify(body)} (${parsed.error.message})`);
  return parsed.data;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** The catalog the fake fetch serves; a test may swap it to simulate an alias move. */
let catalog: unknown = CATALOG;

function installFetch(): void {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = request.url;
    const body: unknown = request.body ? await request.json() : null;
    if (url.includes('/api/openrouter/models')) return json(catalog);
    if (url.includes('/api/internal/auto-routing/benchmark-billing')) {
      billing.push({ url, body });
      return json({ error: 'no billing expected' }, 500);
    }
    if (url.includes('/api/internal/auto-routing/pool-pins')) {
      const parsed = CustomRouterPoolPinsRequestSchema.safeParse(body);
      if (!parsed.success) return json({ error: 'invalid pins body' }, 400);
      pins.push({ url, body: parsed.data });
      // `decideServingPins` answers for exactly the aliases it was sent: each is applied on the
      // first delivery and reported `unchanged` on a replay. An empty answer is a contract
      // violation, not adoption, so the stub must not answer one.
      const applied: { model: string; target: string; pinnedAt: string }[] = [];
      const skipped: { model: string; reason: 'unchanged' }[] = [];
      for (const alias of parsed.data.aliases) {
        const key = `${alias.model}\u001f${alias.target}`;
        if (pinned.has(key)) skipped.push({ model: alias.model, reason: 'unchanged' });
        else {
          pinned.add(key);
          applied.push({ model: alias.model, target: alias.target, pinnedAt: PINNED_AT });
        }
      }
      return json({
        routerId: parsed.data.routerId,
        poolUnchanged: true,
        applied,
        skipped,
      });
    }
    return json({ error: 'unexpected url' }, 404);
  });
}

/** The bindings the paid worker reads; a test needs no other Env field. */
const paidBindings = (database: D1Database = db) =>
  ({
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    BENCH_DB: database,
    KILO_WEB_API_BASE_URL: 'https://app.kilo.ai',
    INTERNAL_API_SECRET_PROD: { get: async () => 'secret' },
    STS: stsBinding({ INTERNAL_API_SECRET: 'secret' }),
  }) as unknown as Env;

function env(): Env {
  return paidBindings();
}

async function post(request: PaidBenchmarkWorkerRequest): Promise<Response> {
  return app.request(
    `https://bench.example.com${PAID_BENCHMARK_PATH}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
    },
    env(),
    { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
  );
}

async function quote(): Promise<PaidBenchmarkQuote> {
  const response = await post({
    action: 'quote',
    ownerType: 'user',
    ownerId: 'user-1',
    routerId: ROUTER_ID,
    poolVersion: 'pool-v1',
    poolSlug: 'pool-one',
    context: CONTEXT,
  });
  expect(response.status).toBe(200);
  return parseBody(response, PaidBenchmarkQuoteSchema);
}

type StartRequest = Extract<PaidBenchmarkWorkerRequest, { action: 'start' }>;

function startRequest(quoteId: string, overrides: Partial<StartRequest> = {}): StartRequest {
  return {
    action: 'start',
    ownerType: 'user',
    ownerId: 'user-1',
    routerId: ROUTER_ID,
    poolVersion: 'pool-v1',
    poolSlug: 'pool-one',
    context: CONTEXT,
    quoteId,
    actorUserId: 'user-1',
    ...overrides,
  };
}

function progressRequest(): PaidBenchmarkWorkerRequest {
  return { action: 'progress', ownerType: 'user', ownerId: 'user-1', routerId: ROUTER_ID };
}

function pauseRequest(requestId: string, ownerId = 'user-1'): PaidBenchmarkWorkerRequest {
  return { action: 'pause', ownerType: 'user', ownerId, routerId: ROUTER_ID, requestId };
}

function startResult(response: Response): Promise<PaidBenchmarkStartResult> {
  return parseBody(response, PaidBenchmarkStartResultSchema);
}

/** The request id of a started result's progress; every non-empty state carries one. */
function startedRequestId(progress: PaidBenchmarkProgress): string {
  if (progress.status === 'empty') throw new Error('started result reported an empty request');
  return progress.id;
}

function progressBody(response: Response): Promise<PaidBenchmarkProgress> {
  return parseBody(response, PaidBenchmarkProgressSchema);
}

/** Raw fixture reads: node:sqlite rows, not the D1 contract, so the shape is asserted by SQL. */
function countRows(sql: string, ...params: unknown[]): number {
  const row = sqlite.prepare(sql).get(...(params as never[])) as { count: number } | undefined;
  return Number(row?.count ?? 0);
}

function requestRow(): { status: string; maximum_microdollars: number } | null {
  const row = sqlite
    .prepare('SELECT status, maximum_microdollars FROM paid_benchmark_requests')
    .get() as { status: string; maximum_microdollars: number } | undefined;
  return row ?? null;
}

function paidRequestRow(requestId: string): PaidBenchmarkRequestRow {
  const row = sqlite
    .prepare('SELECT * FROM paid_benchmark_requests WHERE id = ?')
    .get(requestId) as PaidBenchmarkRequestRow | undefined;
  if (!row) throw new Error('request row missing');
  return row;
}

export function setupPaidBenchmarkHarness(): void {
  beforeEach(() => {
    const opened = openPaidDatabase();
    db = opened.db;
    sqlite = opened.sqlite;
    seedBenchmarkConfig(sqlite);
    billing = [];
    pins = [];
    pinned = new Set();
    catalog = CATALOG;
    app = new Hono<HonoEnv>();
    registerPaidBenchmarkRoutes(app);
    installFetch();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });
}

export function setCatalog(value: unknown): void {
  catalog = value;
}

export function setDb(value: D1Database): void {
  db = value;
}

export {
  LOCAL_STS_ISSUER,
  Hono,
  afterEach,
  beforeEach,
  expect,
  vi,
  stsBinding,
  BENCHMARK_PLATFORM_PROJECT_ID,
  CustomRouterPoolPinsRequestSchema,
  PAID_BENCHMARK_PATH,
  benchmarkProjectId,
  BenchmarkUsageReceiptRequestSchema,
  PaidBenchmarkProgressSchema,
  PaidBenchmarkQuoteSchema,
  PaidBenchmarkStartResultSchema,
  openPaidDatabase,
  seedBenchmarkConfig,
  sqliteD1,
  ACTIVE_MEASUREMENT_REVISION,
  deciderCasesForRouter,
  PAID_RUN_TERMINAL_INCOMPLETE_REASON,
  pauseUnfundedPaidRequests,
  planReadChunks,
  stagePaidBenchmarkRequest,
  finishPaidBenchmarkRequest,
  reconcilePaidBenchmarkRequests,
  reconcilePaidUsageReceipts,
  registerPaidBenchmarkRoutes,
  enqueuePaidCaseBatchStatements,
  selectPaidModelRequestPayerStatements,
  completePaidCaseStatements,
  failPaidCasesForUnavailablePairStatements,
  SERVING_EVIDENCE_GONE_REASON,
  planSlotAt,
  planSlotCount,
  computeEngineIdentity,
  paidRunIdForRequest,
  parseTraceContext,
  runWithTraceContext,
  CATALOG,
  ENGINE,
  CASES,
  REPS,
  SLOTS,
  ROUTER_ID,
  CONTEXT,
  PINNED_AT,
  app,
  db,
  sqlite,
  billing,
  pins,
  pinned,
  parseBody,
  json,
  catalog,
  installFetch,
  paidBindings,
  env,
  post,
  quote,
  startRequest,
  progressRequest,
  pauseRequest,
  startResult,
  startedRequestId,
  progressBody,
  countRows,
  requestRow,
  paidRequestRow,
};

export type {
  PaidBenchmarkProgress,
  PaidBenchmarkQuote,
  PaidBenchmarkStartResult,
  PaidBenchmarkWorkerRequest,
  PaidBenchmarkRequestRow,
  PaidBenchmarkPlan,
  HonoEnv,
  Recorded,
  StartRequest,
};
