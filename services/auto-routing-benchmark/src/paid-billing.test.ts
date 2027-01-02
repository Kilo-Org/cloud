import { createServer } from 'node:http';
import { LOCAL_STS_ISSUER } from '@kilocode/sts-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stsBinding } from './test-support/sts-bundle';
import {
  CustomRouterPoolPinsRequestSchema,
  benchmarkProjectId,
  type BenchmarkConfig,
  type CustomRouterBenchmarkContext,
} from '@kilocode/auto-routing-contracts';
import { openPaidDatabase } from '../test/paid-benchmark-d1';
import {
  assembleCustomRouterTable,
  computeCustomRouterReadinessVersion,
  invalidateCustomRouterCatalogCache,
  lookupCustomRouterStatuses,
} from './custom-routers';
import { sqliteD1 } from '../test/sqlite-d1';
import {
  PAID_PIN_NOT_APPLIED_REASON,
  drainPaidBillingOutbox,
  publishPaidPoolPins,
  type PaidBillingEnv,
} from './paid-billing';
import {
  claimPaidBillingOutbox,
  completePaidBenchmarkRequestStatements,
  enqueuePaidPoolPinsStatement,
  readPaidBenchmarkRequest,
} from './paid-case-store';
import type { PaidBenchmarkPlan } from './paid-benchmark-plan';
import { hasMeasuringRun } from './profile-readiness';
import { computeEngineIdentity } from './run';
import { caseUpstreamHeaders, type CaseInferencePayer } from './case-inference';
import { app, default as worker } from './index';
import {
  currentTraceContext,
  parseTraceContext,
  runWithTraceContext,
  type TraceContextHeaders,
} from './trace';

const REQUEST_ID = '22222222-2222-4222-8222-222222222222';
const QUOTE_ID = '33333333-3333-4333-8333-333333333333';
const ROUTER_ID = '11111111-1111-4111-8111-111111111111';
const AT = '2026-01-01T00:00:00.000Z';
// Distinct times so a pin can only carry the confirming click, never the completion.
const ACTIVATED_AT = '2026-01-01T00:05:00.000Z';
const COMPLETED_AT = '2026-01-01T00:10:00.000Z';

const nativeFetch: typeof fetch = globalThis.fetch;

const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const SECOND_TRACE_ID = '5bf92f3577b34da6a3ce929d0e0e4736';
const PARENT_ID = '00f067aa0ba902b7';
const SECOND_PARENT_ID = '11f067aa0ba902b7';
const TRACEPARENT = `00-${TRACE_ID}-${PARENT_ID}-01`;
const TRACESTATE = 'rojo=00f067aa0ba902b7,congo=t61rcWkgMzE';
const SECOND_TRACEPARENT = `00-${SECOND_TRACE_ID}-${SECOND_PARENT_ID}-01`;
const SECOND_TRACESTATE = 'rojo=11f067aa0ba902b7';

const PLAN: PaidBenchmarkPlan = {
  version: 1,
  router: 'efficient',
  engineIdentity: 'engine-test',
  revision: 3,
  repetitions: 3,
  caseIds: ['case-a'],
  pairs: [
    {
      model: 'vendor/alpha',
      variant: '',
      serving: false,
      missing: btoa(String.fromCharCode(0b00000001)),
      covered: btoa(String.fromCharCode(0)),
      cost: [20000],
    },
  ],
  counts: { reused: 2, covered: 0, shared: 0, exclusive: 1 },
  estimateMicrodollars: 20000,
  maximumMicrodollars: 20000,
  aliases: [{ model: '~vendor/latest', target: 'vendor/alpha' }],
  projectId: benchmarkProjectId({
    scope: 'user',
    slug: 'pool-one',
    routerId: '11111111-1111-4111-8111-111111111111',
  }),
};

let sqlite: ReturnType<typeof openPaidDatabase>['sqlite'];
let db: D1Database;
let pins: unknown[];
let billing: unknown[];
/** Pins the stub web already wrote, so a replay reports them as `unchanged`, like the real
 * pure decision does. */
let appliedPins: Set<string>;

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function requestUrl(input: RequestInfo | URL): string {
  if (input instanceof URL) return input.href;
  if (input instanceof Request) return input.url;
  return input;
}

function installFetch(): void {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = requestUrl(input);
    const rawBody = init?.body;
    const body: unknown = typeof rawBody === 'string' ? JSON.parse(rawBody) : null;
    if (url.includes('/api/internal/auto-routing/pool-pins')) {
      const parsed = CustomRouterPoolPinsRequestSchema.safeParse(body);
      if (!parsed.success) return new Response('bad pins', { status: 400 });
      pins.push(parsed.data);
      // Mirror `decideServingPins`: a target already pinned by this request is reported as
      // `unchanged`, so a replay of the same confirmation does not look like a lost effect.
      const applied: { model: string; target: string; pinnedAt: string }[] = [];
      const skipped: { model: string; reason: 'unchanged' }[] = [];
      for (const alias of parsed.data.aliases) {
        const key = `${alias.model}\u001f${alias.target}`;
        if (appliedPins.has(key)) skipped.push({ model: alias.model, reason: 'unchanged' });
        else {
          appliedPins.add(key);
          applied.push({ model: alias.model, target: alias.target, pinnedAt: AT });
        }
      }
      return json({
        routerId: parsed.data.routerId,
        poolUnchanged: true,
        applied,
        skipped,
      });
    }
    billing.push(body);
    return new Response(JSON.stringify({ error: 'no billing expected' }), {
      status: 500,
      headers: { 'content-type': 'application/json' },
    });
  });
}

/** A pins response the web would send when its pure decision refused to write anything. */
function refusedPins(
  reason: 'pool_changed' | 'entry_missing' | 'not_a_gateway_entry' | 'link_applies'
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!requestUrl(input).includes('/api/internal/auto-routing/pool-pins'))
      throw new Error('unexpected url');
    const parsed = CustomRouterPoolPinsRequestSchema.parse(
      typeof init?.body === 'string' ? JSON.parse(init.body) : null
    );
    pins.push(parsed);
    return json({
      routerId: parsed.routerId,
      poolUnchanged: reason !== 'pool_changed',
      applied: [],
      skipped: parsed.aliases.map(alias => ({ model: alias.model, reason })),
    });
  }) as typeof fetch;
}

function env(dbOverride: D1Database = db) {
  return {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    BENCH_DB: dbOverride,
    KILO_WEB_API_BASE_URL: 'https://app.kilo.ai',
    STS: stsBinding({ INTERNAL_API_SECRET: 'secret' }),
  };
}

/** A D1 binding that records every statement it is asked to prepare. */
function capturingDb(captured: string[]): D1Database {
  const base = sqliteD1(sqlite);
  const proxy = new Proxy(base, {
    get(target, property) {
      if (property === 'prepare')
        return (sql: string) => {
          captured.push(sql);
          return target.prepare(sql);
        };
      return Reflect.get(target, property);
    },
  });
  return proxy as D1Database;
}

/** A D1 binding that counts every round trip and records every statement it prepares. */
function countingDb(onRoundTrip: () => void, captured: string[] = []): D1Database {
  const base = sqliteD1(sqlite, onRoundTrip);
  const proxy = new Proxy(base, {
    get(target, property) {
      if (property === 'prepare')
        return (sql: string) => {
          captured.push(sql);
          return target.prepare(sql);
        };
      return Reflect.get(target, property);
    },
  });
  return proxy as D1Database;
}

/** The `EXPLAIN QUERY PLAN` details of one statement, newline-joined. */
function queryPlan(sql: string): string {
  return (sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[])
    .map(row => row.detail)
    .join('\n');
}

function seedRequest(
  status: 'preparing' | 'active' | 'completed' | 'paused' | 'failed' = 'active'
) {
  sqlite
    .prepare(
      `INSERT INTO paid_benchmark_requests
        (id, owner_type, owner_id, router, router_id, pool_version, engine_identity, status,
          quote_id, estimate_microdollars, maximum_microdollars, plan_cases, staged_cases,
          actor_user_id, context, created_at, updated_at, activated_at, completed_at)
      VALUES (?, 'user', 'user-1', 'efficient', ?, 'pool-v1', 'engine-test', ?, ?, 20000, 20000,
        3, 3, 'user-1', '{}', ?, ?, ?, ?)`
    )
    .run(
      REQUEST_ID,
      ROUTER_ID,
      status,
      QUOTE_ID,
      AT,
      AT,
      status === 'preparing' ? null : ACTIVATED_AT,
      status === 'completed' ? COMPLETED_AT : null
    );
  sqlite
    .prepare(
      `INSERT INTO paid_benchmark_quotes
        (id, owner_type, owner_id, router, router_id, pool_version, engine_identity, context,
          plan, estimate_microdollars, maximum_microdollars, plan_cases, expires_at,
          created_at, updated_at)
      VALUES (?, 'user', 'user-1', 'efficient', ?, 'pool-v1', 'engine-test', '{}', ?, 20000,
        20000, 3, '2026-01-02T00:00:00.000Z', ?, ?)`
    )
    .run(QUOTE_ID, ROUTER_ID, JSON.stringify(PLAN), AT, AT);
}

/**
 * A current ready registry row for one target. Publication pins a target only while its row
 * still exists at this engine and repetition count and names its measuring run, so a test that
 * expects a pin must seed this. `runId` null models a withdrawn/incomplete row on purpose.
 */
function seedReadyProfile(model: string, runId: string | null, variant = ''): void {
  sqlite
    .prepare(
      `INSERT OR REPLACE INTO benchmark_profiles
        (router, model, variant, engine_identity, repetitions, status, run_id, requested_at,
          updated_at)
      VALUES ('efficient', ?, ?, 'engine-test', 3, 'ready', ?, ?, ?)`
    )
    .run(model, variant, runId, AT, AT);
}

/** A `benchmark_runs` row, so the registry claim can be proved live (or terminal). */
function seedRun(id: string, status: 'running' | 'completed' | 'failed'): void {
  sqlite
    .prepare(
      `INSERT OR REPLACE INTO benchmark_runs
        (id, router, kind, status, started_at, engine_identity, repetitions,
          measurement_revision, min_accuracy, switch_cost_factor, max_concurrency)
      VALUES (?, 'efficient', 'decider', ?, ?, 'engine-test', 3, 3, 0.7, 1, 80)`
    )
    .run(id, status, AT);
}

/** A `running` registry row claiming `runId`, exactly as an in-flight finalization looks. */
function seedRunningProfile(model: string, runId: string, variant = ''): void {
  sqlite
    .prepare(
      `INSERT OR REPLACE INTO benchmark_profiles
        (router, model, variant, engine_identity, repetitions, status, run_id, requested_at,
          updated_at)
      VALUES ('efficient', ?, ?, 'engine-test', 3, 'running', ?, ?, ?)`
    )
    .run(model, variant, runId, AT, AT);
}

/**
 * Seed an outbox row. `kind` is the schema's closed union (`'pins'`), so a retired monetary
 * kind has to be written as raw text by the migration-rehearsal fixture, not here.
 */
function seedOutbox(id: string, requestId = REQUEST_ID): void {
  sqlite
    .prepare(
      `INSERT INTO paid_benchmark_billing_outbox
        (id, kind, request_id, owner_type, owner_id, amount_microdollars, status,
          attempts, available_at, created_at, updated_at)
      VALUES (?, 'pins', ?, 'user', 'user-1', 0, 'pending', 0, 0, 0, 0)`
    )
    .run(id, requestId);
}

/** Add another completed request sharing the seeded quote, plus its usable case row. */
function seedExtraCompletedRequest(requestId: string): void {
  sqlite
    .prepare(
      `INSERT INTO paid_benchmark_requests
        (id, owner_type, owner_id, router, router_id, pool_version, engine_identity, status,
          quote_id, estimate_microdollars, maximum_microdollars, plan_cases, staged_cases,
          actor_user_id, context, created_at, updated_at, activated_at, completed_at)
      VALUES (?, 'user', 'user-1', 'efficient', ?, 'pool-v1', 'engine-test', 'completed', ?,
        20000, 20000, 3, 3, 'user-1', '{}', ?, ?, ?, ?)`
    )
    .run(requestId, ROUTER_ID, QUOTE_ID, AT, AT, ACTIVATED_AT, COMPLETED_AT);
  sqlite
    .prepare(
      `INSERT INTO paid_benchmark_request_cases
        (request_id, engine_identity, model, variant, rep, case_id, status, covered_by_kilo,
          charged_microdollars, reason, updated_at)
      VALUES (?, 'engine-test', 'vendor/alpha', '', 0, 'case-a', 'done', 0, 20000, NULL, ?)`
    )
    .run(requestId, AT);
}

function outboxStatus(id: string): string | undefined {
  const row = sqlite
    .prepare('SELECT status FROM paid_benchmark_billing_outbox WHERE id = ?')
    .get(id) as { status: string } | undefined;
  return row?.status;
}

interface CapturedPoolPinsRequest {
  requestId: string;
  headers: Headers;
  method: string;
  url: string;
}

async function startPoolPinsServer(
  options: {
    onRequest?: (requestId: string) => Promise<void>;
  } = {}
): Promise<{
  baseUrl: string;
  requests: CapturedPoolPinsRequest[];
  close: () => Promise<void>;
}> {
  const requests: CapturedPoolPinsRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      void (async () => {
        try {
          const parsed = CustomRouterPoolPinsRequestSchema.parse(
            JSON.parse(Buffer.concat(chunks).toString('utf8'))
          );
          const headers = new Headers();
          for (const [name, value] of Object.entries(req.headers)) {
            if (value === undefined) continue;
            headers.set(name, Array.isArray(value) ? value.join(', ') : value);
          }
          requests.push({
            requestId: parsed.requestId,
            headers,
            method: req.method ?? '',
            url: req.url ?? '',
          });
          await options.onRequest?.(parsed.requestId);
          res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
          res.end(
            JSON.stringify({
              routerId: parsed.routerId,
              poolUnchanged: true,
              applied: parsed.aliases.map(alias => ({
                model: alias.model,
                target: alias.target,
                pinnedAt: AT,
              })),
              skipped: [],
            })
          );
        } catch {
          res.writeHead(500, { 'content-type': 'application/json', connection: 'close' });
          res.end(JSON.stringify({ error: 'capture server failed' }));
        }
      })();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === 'string')
    throw new Error('capture server did not bind a TCP port');
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close(error => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      });
    },
  };
}

function seedDeliverablePinIntent(requestId = REQUEST_ID): void {
  if (requestId === REQUEST_ID) {
    seedRequest('completed');
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_request_cases
          (request_id, engine_identity, model, variant, rep, case_id, status, covered_by_kilo,
            charged_microdollars, reason, updated_at)
          VALUES (?, 'engine-test', 'vendor/alpha', '', 0, 'case-a', 'done', 0, 20000, NULL, ?)`
      )
      .run(REQUEST_ID, AT);
  } else {
    seedExtraCompletedRequest(requestId);
  }
  seedReadyProfile('vendor/alpha', 'run-ready');
  seedOutbox(`pins:${requestId}`, requestId);
}

function parseInboundHeaders(
  headers: Record<string, string | undefined>
): ReturnType<typeof parseTraceContext> {
  const lookup: TraceContextHeaders = {
    get: name => headers[name.toLowerCase()] ?? null,
  };
  return parseTraceContext(lookup);
}

const TRACE_CONTEXT_ROUTE = '/__trace-context-test';

app.get(
  TRACE_CONTEXT_ROUTE,
  () =>
    new Response(JSON.stringify(currentTraceContext() ?? null), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
);

/**
 * Polls until `predicate` holds, bounded so a serialized drain fails instead of hanging.
 * A cold shared credential bundle can make a concurrent worker wake on its next poll before
 * reaching the delivery stub, so one event-loop turn is not enough, and CI contention can
 * stretch that further.
 */
async function waitUntil(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

beforeEach(() => {
  const opened = openPaidDatabase();
  sqlite = opened.sqlite;
  db = opened.db;
  pins = [];
  billing = [];
  appliedPins = new Set();
  installFetch();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('paid billing outbox', () => {
  it('claims pending intents through the request index and skips closed predecessors', async () => {
    seedOutbox('intent-1');
    seedOutbox('intent-2');
    seedOutbox('intent-other', '44444444-4444-4444-8444-444444444444');
    sqlite
      .prepare(
        "UPDATE paid_benchmark_billing_outbox SET status = 'delivered' WHERE id = 'intent-1'"
      )
      .run();
    const captured: string[] = [];
    const rows = await claimPaidBillingOutbox(capturingDb(captured), { limit: 10, now: 1 });
    expect(rows.map(row => row.id)).toEqual(['intent-2', 'intent-other']);
    const claimSql = captured.find(sql => sql.includes('paid_benchmark_billing_outbox AS intent'));
    expect(claimSql).toBeDefined();
    const detail = queryPlan(claimSql as string);
    expect(detail).toContain('IX_paid_benchmark_billing_outbox_request_pending');
  });

  it('prefetches every claimed request in one json_each query and skips the read when idle', async () => {
    const OTHER_REQUEST_ID = '44444444-4444-4444-8444-444444444444';
    seedRequest('completed');
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_request_cases
          (request_id, engine_identity, model, variant, rep, case_id, status, covered_by_kilo,
            charged_microdollars, reason, updated_at)
        VALUES (?, 'engine-test', 'vendor/alpha', '', 0, 'case-a', 'done', 0, 0, NULL, ?)`
      )
      .run(REQUEST_ID, AT);
    seedExtraCompletedRequest(OTHER_REQUEST_ID);
    seedReadyProfile('vendor/alpha', 'run-ready');
    seedOutbox(`pins:${REQUEST_ID}`, REQUEST_ID);
    seedOutbox(`pins:${OTHER_REQUEST_ID}`, OTHER_REQUEST_ID);

    const pinFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const parsed = CustomRouterPoolPinsRequestSchema.parse(
        typeof init?.body === 'string' ? JSON.parse(init.body) : null
      );
      return json({
        routerId: parsed.routerId,
        poolUnchanged: true,
        applied: parsed.aliases.map(alias => ({
          model: alias.model,
          target: alias.target,
          pinnedAt: AT,
        })),
        skipped: [],
      });
    }) as typeof fetch;

    const captured: string[] = [];
    const summary = await drainPaidBillingOutbox(env(countingDb(() => {}, captured)), {
      limit: 10,
      fetchImpl: pinFetch,
      now: 0,
    });
    expect(summary).toEqual({ delivered: 2, retried: 0, abandoned: 0, pinned: 2 });
    const requestReads = captured.filter(
      sql => sql.includes('FROM paid_benchmark_requests') && sql.includes('json_each')
    );
    expect(requestReads).toHaveLength(1);
    expect(captured.some(sql => sql.includes('FROM paid_benchmark_requests WHERE id = ?'))).toBe(
      false
    );

    const idleCaptured: string[] = [];
    expect(
      await drainPaidBillingOutbox(env(countingDb(() => {}, idleCaptured)), {
        limit: 10,
        now: 0,
      })
    ).toEqual({ delivered: 0, retried: 0, abandoned: 0, pinned: 0 });
    expect(idleCaptured.some(sql => sql.includes('FROM paid_benchmark_requests'))).toBe(false);
  });

  it('delivers a pin intent and leaves no monetary intent to send', async () => {
    seedRequest('completed');
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_request_cases
          (request_id, engine_identity, model, variant, rep, case_id, status, covered_by_kilo,
            charged_microdollars, reason, updated_at)
        VALUES (?, 'engine-test', 'vendor/alpha', '', 0, 'case-a', 'done', 0, 20000, NULL, ?)`
      )
      .run(REQUEST_ID, AT);
    // The target must still serve for the callback to pin it; this test is about delivery.
    seedReadyProfile('vendor/alpha', 'run-ready');
    seedOutbox(`pins:${REQUEST_ID}`);
    const summary = await drainPaidBillingOutbox(env(), { limit: 5 });
    expect(summary.pinned).toBe(1);
    expect(pins).toHaveLength(1);
    expect(billing).toHaveLength(0);
    expect(outboxStatus(`pins:${REQUEST_ID}`)).toBe('delivered');
    // Every remaining intent kind is the pins kind: no monetary intent exists to send.
    const kinds = sqlite
      .prepare('SELECT DISTINCT kind FROM paid_benchmark_billing_outbox')
      .all() as { kind: string }[];
    expect(kinds.map(row => row.kind)).toEqual(['pins']);
    // A replay of the same drain finds nothing claimable and sends nothing again.
    expect(await drainPaidBillingOutbox(env(), { limit: 5 })).toEqual({
      delivered: 0,
      retried: 0,
      abandoned: 0,
      pinned: 0,
    });
    expect(pins).toHaveLength(1);
  });

  it('pins a reused case row as usable and keeps one intent per request', async () => {
    seedRequest('completed');
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_request_cases
          (request_id, engine_identity, model, variant, rep, case_id, status, covered_by_kilo,
            charged_microdollars, reason, updated_at)
        VALUES (?, 'engine-test', 'vendor/alpha', '', 0, 'case-a', 'reused', 0, 0, NULL, ?)`
      )
      .run(REQUEST_ID, AT);
    seedReadyProfile('vendor/alpha', 'run-ready');
    // The store writes the deterministic id; a second enqueue for the same request is a no-op.
    await db.batch([
      enqueuePaidPoolPinsStatement(db, { requestId: REQUEST_ID, now: 0 }),
      enqueuePaidPoolPinsStatement(db, { requestId: REQUEST_ID, now: 0 }),
    ]);
    const rows = sqlite.prepare('SELECT id FROM paid_benchmark_billing_outbox').all() as {
      id: string;
    }[];
    expect(rows.map(row => row.id)).toEqual([`pins:${REQUEST_ID}`]);
    const summary = await drainPaidBillingOutbox(env(), { limit: 5 });
    expect(summary.pinned).toBe(1);
    expect(CustomRouterPoolPinsRequestSchema.parse(pins[0]).aliases).toEqual([
      { model: '~vendor/latest', target: 'vendor/alpha' },
    ]);
  });

  it('keeps a failed pin delivery pending so the replay delivers it', async () => {
    seedRequest('completed');
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_request_cases
          (request_id, engine_identity, model, variant, rep, case_id, status, covered_by_kilo,
            charged_microdollars, reason, updated_at)
        VALUES (?, 'engine-test', 'vendor/alpha', '', 0, 'case-a', 'done', 0, 0, NULL, ?)`
      )
      .run(REQUEST_ID, AT);
    seedReadyProfile('vendor/alpha', 'run-ready');
    seedOutbox(`pins:${REQUEST_ID}`);
    const failing = async () => {
      throw new Error('network down');
    };
    const first = await drainPaidBillingOutbox(env(), {
      limit: 5,
      fetchImpl: failing as typeof fetch,
      now: 1_000,
    });
    expect(first.retried).toBe(1);
    expect(outboxStatus(`pins:${REQUEST_ID}`)).toBe('pending');
    // Still inside the backoff: nothing is claimable yet.
    expect((await drainPaidBillingOutbox(env(), { limit: 5, now: 1_500 })).delivered).toBe(0);
    expect(outboxStatus(`pins:${REQUEST_ID}`)).toBe('pending');
    await drainPaidBillingOutbox(env(), { limit: 5, now: 120_000 });
    expect(outboxStatus(`pins:${REQUEST_ID}`)).toBe('delivered');
  });

  it('drains independent requests concurrently without waiting on a stalled delivery', async () => {
    const OTHER_REQUEST_ID = '44444444-4444-4444-8444-444444444444';
    seedRequest('completed');
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_request_cases
          (request_id, engine_identity, model, variant, rep, case_id, status, covered_by_kilo,
            charged_microdollars, reason, updated_at)
        VALUES (?, 'engine-test', 'vendor/alpha', '', 0, 'case-a', 'done', 0, 0, NULL, ?)`
      )
      .run(REQUEST_ID, AT);
    seedExtraCompletedRequest(OTHER_REQUEST_ID);
    seedReadyProfile('vendor/alpha', 'run-ready');
    seedOutbox(`pins:${REQUEST_ID}`, REQUEST_ID);
    seedOutbox(`pins:${OTHER_REQUEST_ID}`, OTHER_REQUEST_ID);

    let releaseStalled!: () => void;
    const stalledGate = new Promise<void>(resolve => {
      releaseStalled = resolve;
    });
    let markStalled!: () => void;
    const stalledStarted = new Promise<void>(resolve => {
      markStalled = resolve;
    });
    const startedIds: string[] = [];
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const parsed = CustomRouterPoolPinsRequestSchema.parse(
        typeof init?.body === 'string' ? JSON.parse(init.body) : null
      );
      startedIds.push(parsed.requestId);
      if (parsed.requestId === REQUEST_ID) {
        markStalled();
        await stalledGate;
      }
      return json({
        routerId: parsed.routerId,
        poolUnchanged: true,
        applied: parsed.aliases.map(alias => ({
          model: alias.model,
          target: alias.target,
          pinnedAt: AT,
        })),
        skipped: [],
      });
    }) as typeof fetch;

    const draining = drainPaidBillingOutbox(env(), { limit: 10, fetchImpl, now: 0 });
    await stalledStarted;
    // Wait for the independent request to finish while the first delivery stays parked.
    await waitUntil(
      () =>
        startedIds.includes(OTHER_REQUEST_ID) &&
        outboxStatus(`pins:${OTHER_REQUEST_ID}`) === 'delivered'
    );
    const otherStarted = startedIds.includes(OTHER_REQUEST_ID);
    const otherDelivered = outboxStatus(`pins:${OTHER_REQUEST_ID}`) === 'delivered';
    releaseStalled();
    const summary = await draining;

    expect(otherStarted).toBe(true);
    expect(otherDelivered).toBe(true);
    expect(summary).toEqual({ delivered: 2, retried: 0, abandoned: 0, pinned: 2 });
    expect(outboxStatus(`pins:${REQUEST_ID}`)).toBe('delivered');
  });

  it('caps concurrent deliveries and isolates a failing request', async () => {
    seedRequest('completed');
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_request_cases
          (request_id, engine_identity, model, variant, rep, case_id, status, covered_by_kilo,
            charged_microdollars, reason, updated_at)
        VALUES (?, 'engine-test', 'vendor/alpha', '', 0, 'case-a', 'done', 0, 0, NULL, ?)`
      )
      .run(REQUEST_ID, AT);
    const requestIds = [
      REQUEST_ID,
      ...Array.from(
        { length: 6 },
        (_, index) => `66666666-6666-4666-8666-${String(index + 1).padStart(12, '0')}`
      ),
    ];
    for (const requestId of requestIds.slice(1)) seedExtraCompletedRequest(requestId);
    seedReadyProfile('vendor/alpha', 'run-ready');
    for (const requestId of requestIds) seedOutbox(`pins:${requestId}`, requestId);
    const failingRequestId = requestIds[1]!;

    let releaseGate!: () => void;
    const gate = new Promise<void>(resolve => {
      releaseGate = resolve;
    });
    let released = false;
    let notifyStarted!: () => void;
    const startedSignal = new Promise<void>(resolve => {
      notifyStarted = resolve;
    });
    let startedOnce = false;
    let startedBeforeRelease = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const parsed = CustomRouterPoolPinsRequestSchema.parse(
        typeof init?.body === 'string' ? JSON.parse(init.body) : null
      );
      if (!released) startedBeforeRelease += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      if (!startedOnce) {
        startedOnce = true;
        notifyStarted();
      }
      await gate;
      inFlight -= 1;
      if (parsed.requestId === failingRequestId) throw new Error('delivery down');
      return json({
        routerId: parsed.routerId,
        poolUnchanged: true,
        applied: parsed.aliases.map(alias => ({
          model: alias.model,
          target: alias.target,
          pinnedAt: AT,
        })),
        skipped: [],
      });
    }) as typeof fetch;

    const draining = drainPaidBillingOutbox(env(), { limit: 25, fetchImpl, now: 0 });
    await startedSignal;
    await waitUntil(() => startedBeforeRelease >= 5 && inFlight === startedBeforeRelease);
    // Give any worker wrongly exceeding the cap time to cross its pre-fetch awaits before
    // capturing the count and opening the gate.
    await new Promise(resolve => setTimeout(resolve, 25));
    const startedWhileHeld = startedBeforeRelease;
    const maxWhileHeld = maxInFlight;
    released = true;
    releaseGate();
    const summary = await draining;

    expect(startedWhileHeld).toBe(5);
    expect(maxWhileHeld).toBe(5);
    expect(maxInFlight).toBeLessThanOrEqual(5);
    expect(summary).toEqual({ delivered: 6, retried: 1, abandoned: 0, pinned: 6 });
    expect(outboxStatus(`pins:${failingRequestId}`)).toBe('pending');
    for (const requestId of requestIds) {
      if (requestId !== failingRequestId)
        expect(outboxStatus(`pins:${requestId}`)).toBe('delivered');
    }
  });

  it('propagates a D1 failure only after in-flight work settles and stops claiming new rows', async () => {
    const requestIds = [
      REQUEST_ID,
      ...Array.from(
        { length: 6 },
        (_, index) => `77777777-7777-4777-8777-${String(index + 1).padStart(12, '0')}`
      ),
    ];
    seedRequest('completed');
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_request_cases
          (request_id, engine_identity, model, variant, rep, case_id, status, covered_by_kilo,
            charged_microdollars, reason, updated_at)
        VALUES (?, 'engine-test', 'vendor/alpha', '', 0, 'case-a', 'done', 0, 0, NULL, ?)`
      )
      .run(REQUEST_ID, AT);
    for (const requestId of requestIds.slice(1)) seedExtraCompletedRequest(requestId);
    seedReadyProfile('vendor/alpha', 'run-ready');
    // The first claimed request's quote read fails; the next four occupy every other worker.
    const failingRequestId = requestIds[0]!;
    const failingQuoteId = '55555555-5555-4555-8555-555555555555';
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_quotes
          (id, owner_type, owner_id, router, router_id, pool_version, engine_identity, context,
            plan, estimate_microdollars, maximum_microdollars, plan_cases, expires_at,
            created_at, updated_at)
        VALUES (?, 'user', 'user-1', 'efficient', ?, 'pool-v1', 'engine-test', '{}', ?, 20000,
          20000, 3, '2026-01-02T00:00:00.000Z', ?, ?)`
      )
      .run(failingQuoteId, ROUTER_ID, JSON.stringify(PLAN), AT, AT);
    sqlite
      .prepare('UPDATE paid_benchmark_requests SET quote_id = ? WHERE id = ?')
      .run(failingQuoteId, failingRequestId);
    for (const requestId of requestIds) seedOutbox(`pins:${requestId}`, requestId);

    const readSql = 'SELECT * FROM paid_benchmark_quotes WHERE id = ?';
    let notifyError!: () => void;
    const errorObserved = new Promise<void>(resolve => {
      notifyError = resolve;
    });
    const d1Error = new Error('D1 unavailable');
    const failingDb = new Proxy(db, {
      get(target, property) {
        if (property !== 'prepare') return Reflect.get(target, property, target);
        return (sqlText: string) => {
          const statement = target.prepare(sqlText);
          if (sqlText !== readSql) return statement;
          return new Proxy(statement, {
            get(stmt, stmtProperty) {
              if (stmtProperty !== 'bind') return Reflect.get(stmt, stmtProperty, stmt);
              return (...values: unknown[]) => {
                const bound = stmt.bind(...(values as never[]));
                if (values[0] !== failingQuoteId) return bound;
                return new Proxy(bound, {
                  get(boundStmt, boundProperty) {
                    if (boundProperty !== 'first')
                      return Reflect.get(boundStmt, boundProperty, boundStmt);
                    return async () => {
                      notifyError();
                      throw d1Error;
                    };
                  },
                });
              };
            },
          });
        };
      },
    }) as D1Database;

    let releaseGate!: () => void;
    const gate = new Promise<void>(resolve => {
      releaseGate = resolve;
    });
    const fetchCalls: string[] = [];
    let inFlight = 0;
    let notifyAllStarted!: () => void;
    const allStarted = new Promise<void>(resolve => {
      notifyAllStarted = resolve;
    });
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const parsed = CustomRouterPoolPinsRequestSchema.parse(
        typeof init?.body === 'string' ? JSON.parse(init.body) : null
      );
      fetchCalls.push(parsed.requestId);
      inFlight += 1;
      if (fetchCalls.length === 4) notifyAllStarted();
      await gate;
      inFlight -= 1;
      return json({
        routerId: parsed.routerId,
        poolUnchanged: true,
        applied: parsed.aliases.map(alias => ({
          model: alias.model,
          target: alias.target,
          pinnedAt: AT,
        })),
        skipped: [],
      });
    }) as typeof fetch;

    const draining = drainPaidBillingOutbox(
      { ...env(), BENCH_DB: failingDb },
      { limit: 25, fetchImpl, now: 0 }
    );
    const outcome = draining.then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error })
    );
    let settled = false;
    void outcome.then(() => {
      settled = true;
    });

    await Promise.all([allStarted, errorObserved]);
    await new Promise(resolve => setTimeout(resolve, 25));
    const settledBeforeRelease = settled;
    releaseGate();
    const result = await outcome;
    await waitUntil(() => inFlight === 0);

    expect(settledBeforeRelease).toBe(false);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe(d1Error);
    // Only the four groups already in flight on the other workers reached delivery. The two
    // remaining queued groups were not claimed after the failure.
    expect(fetchCalls).toHaveLength(4);
    expect(fetchCalls).not.toContain(failingRequestId);
    expect(fetchCalls).not.toContain(requestIds[5]);
    expect(fetchCalls).not.toContain(requestIds[6]);
    expect(inFlight).toBe(0);
    expect(outboxStatus(`pins:${failingRequestId}`)).toBe('pending');
    expect(outboxStatus(`pins:${requestIds[5]}`)).toBe('pending');
    expect(outboxStatus(`pins:${requestIds[6]}`)).toBe('pending');
    for (const requestId of requestIds.slice(1, 5)) {
      expect(outboxStatus(`pins:${requestId}`)).toBe('delivered');
    }
  });

  it('abandons a malformed stored plan and keeps draining other requests', async () => {
    const otherRequestId = '44444444-4444-4444-8444-444444444444';
    const otherQuoteId = '55555555-5555-4555-8555-555555555555';
    seedRequest('completed');
    seedExtraCompletedRequest(otherRequestId);
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_quotes
          (id, owner_type, owner_id, router, router_id, pool_version, engine_identity, context,
            plan, estimate_microdollars, maximum_microdollars, plan_cases, expires_at,
            created_at, updated_at)
          VALUES (?, 'user', 'user-1', 'efficient', ?, 'pool-v1', 'engine-test', '{}', ?, 20000,
            20000, 3, '2026-01-02T00:00:00.000Z', ?, ?)`
      )
      .run(otherQuoteId, ROUTER_ID, JSON.stringify(PLAN), AT, AT);
    sqlite
      .prepare('UPDATE paid_benchmark_requests SET quote_id = ? WHERE id = ?')
      .run(otherQuoteId, otherRequestId);
    seedReadyProfile('vendor/alpha', 'run-ready');
    sqlite
      .prepare('UPDATE paid_benchmark_quotes SET plan = ? WHERE id = ?')
      .run('{not-json', QUOTE_ID);
    seedOutbox(`pins:${REQUEST_ID}`);
    seedOutbox(`pins:${otherRequestId}`, otherRequestId);

    const request = await readPaidBenchmarkRequest(db, REQUEST_ID);
    if (!request) throw new Error('request missing');
    expect(await publishPaidPoolPins(env(), request)).toEqual({
      outcome: 'abandoned',
      reason: 'plan_invalid',
      applied: 0,
      pinOnly: false,
    });

    const summary = await drainPaidBillingOutbox(env(), { limit: 5, now: 0 });
    expect(summary).toEqual({ delivered: 1, retried: 0, abandoned: 1, pinned: 1 });
    expect(outboxStatus(`pins:${REQUEST_ID}`)).toBe('abandoned');
    expect(outboxStatus(`pins:${otherRequestId}`)).toBe('delivered');
    const row = sqlite
      .prepare('SELECT last_error FROM paid_benchmark_billing_outbox WHERE id = ?')
      .get(`pins:${REQUEST_ID}`) as { last_error: string | null };
    expect(row.last_error).toBe('plan_invalid');
  });

  describe('pool pins credential', () => {
    function seedPinIntent(): void {
      seedRequest('completed');
      sqlite
        .prepare(
          `INSERT INTO paid_benchmark_request_cases
            (request_id, engine_identity, model, variant, rep, case_id, status, covered_by_kilo,
              charged_microdollars, reason, updated_at)
          VALUES (?, 'engine-test', 'vendor/alpha', '', 0, 'case-a', 'done', 0, 0, NULL, ?)`
        )
        .run(REQUEST_ID, AT);
      seedReadyProfile('vendor/alpha', 'run-ready');
      seedOutbox(`pins:${REQUEST_ID}`);
    }

    function recordingFetch(seen: Headers[]): typeof fetch {
      return ((input: RequestInfo | URL, init?: RequestInit) => {
        seen.push(new Headers(init?.headers));
        return fetch(input, init);
      }) as typeof fetch;
    }

    it('sends the internal secret outside production and the local stack', async () => {
      seedPinIntent();
      const seen: Headers[] = [];
      const summary = await drainPaidBillingOutbox(env(), {
        limit: 5,
        fetchImpl: recordingFetch(seen),
      });
      expect(summary.pinned).toBe(1);
      expect(seen).toHaveLength(1);
      expect(seen[0]?.get('x-internal-api-key')).toBe('secret');
      expect(seen[0]?.has('authorization')).toBe(false);
    });

    it('sends a web:auto-routing.pool-pins.write STS token on the local stack, never the secret', async () => {
      seedPinIntent();
      const seen: Headers[] = [];
      const readBundle = vi.fn();
      const minted: unknown[] = [];
      const summary = await drainPaidBillingOutbox(
        {
          ...env(),
          STS_ISSUER: LOCAL_STS_ISSUER,
          STS: {
            getBundle: readBundle,
            async mintTokens(request) {
              minted.push(request);
              return {
                status: 'ok',
                tokens: request.tokens.map(({ audience, scope }) => ({
                  status: 'issued',
                  audience,
                  scope,
                  token: 'sts-pins-token',
                  jti: 'jti-pins',
                  expiresAt: Math.floor(Date.now() / 1000) + 300,
                })),
              };
            },
          },
        },
        { limit: 5, fetchImpl: recordingFetch(seen) }
      );
      expect(summary.pinned).toBe(1);
      expect(seen).toHaveLength(1);
      expect(seen[0]?.get('authorization')).toBe('Bearer sts-pins-token');
      expect(seen[0]?.has('x-internal-api-key')).toBe(false);
      expect(readBundle).not.toHaveBeenCalled();
      expect(minted).toEqual([
        { tokens: [{ audience: 'web', scope: 'web:auto-routing.pool-pins.write' }] },
      ]);
    });

    it('mints the pool-pins token in production', async () => {
      seedPinIntent();
      const seen: Headers[] = [];
      const readBundle = vi.fn();
      const minted: unknown[] = [];
      const waitUntil = vi.fn<(promise: Promise<unknown>) => void>();
      const summary = await drainPaidBillingOutbox(
        {
          ...env(),
          STS_ENVIRONMENT: 'production',
          STS: {
            getBundle: readBundle,
            async mintTokens(request) {
              minted.push(request);
              return {
                status: 'ok',
                tokens: request.tokens.map(({ audience, scope }) => ({
                  status: 'issued',
                  audience,
                  scope,
                  token: 'sts-pins-token',
                  jti: 'jti-pins',
                  expiresAt: Math.floor(Date.now() / 1000) + 300,
                })),
              };
            },
          },
        },
        { limit: 5, fetchImpl: recordingFetch(seen), ctx: { waitUntil } }
      );
      expect(summary.pinned).toBe(1);
      expect(seen).toHaveLength(1);
      expect(seen[0]?.get('authorization')).toBe('Bearer sts-pins-token');
      expect(seen[0]?.has('x-internal-api-key')).toBe(false);
      expect(readBundle).not.toHaveBeenCalled();
      expect(minted).toEqual([
        { tokens: [{ audience: 'web', scope: 'web:auto-routing.pool-pins.write' }] },
      ]);
      expect(waitUntil).toHaveBeenCalledOnce();
      await Promise.all(waitUntil.mock.calls.map(([promise]) => promise));
    });

    it('keeps the intent pending without a request when production has no STS binding', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        seedPinIntent();
        const seen: Headers[] = [];
        const summary = await drainPaidBillingOutbox(
          { ...env(), STS_ENVIRONMENT: 'production', STS: undefined },
          { limit: 5, fetchImpl: recordingFetch(seen), now: 1_000 }
        );
        expect(summary.retried).toBe(1);
        expect(seen).toHaveLength(0);
        expect(outboxStatus(`pins:${REQUEST_ID}`)).toBe('pending');
      } finally {
        warnSpy.mockRestore();
      }
      expect(vi.isMockFunction(console.warn)).toBe(false);
    });
  });

  describe('trace context propagation', () => {
    it.each([
      {
        name: 'forwards a valid traceparent and tracestate',
        inbound: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
        expected: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
      },
      {
        name: 'forwards a valid traceparent without tracestate',
        inbound: { traceparent: TRACEPARENT },
        expected: { traceparent: TRACEPARENT },
      },
      {
        name: 'drops both headers for a malformed traceparent',
        inbound: { traceparent: 'not-a-traceparent', tracestate: TRACESTATE },
        expected: {},
      },
      {
        name: 'drops both headers for an all-zero trace id',
        inbound: {
          traceparent: `00-${'0'.repeat(32)}-${PARENT_ID}-01`,
          tracestate: TRACESTATE,
        },
        expected: {},
      },
      {
        name: 'drops both headers for an all-zero parent id',
        inbound: {
          traceparent: `00-${TRACE_ID}-${'0'.repeat(16)}-01`,
          tracestate: TRACESTATE,
        },
        expected: {},
      },
      {
        name: 'drops both headers for the invalid version ff',
        inbound: { traceparent: `ff-${TRACE_ID}-${PARENT_ID}-01`, tracestate: TRACESTATE },
        expected: {},
      },
      {
        name: 'drops an empty tracestate without losing traceparent',
        inbound: { traceparent: TRACEPARENT, tracestate: '' },
        expected: { traceparent: TRACEPARENT },
      },
      {
        name: 'drops an oversized tracestate without losing traceparent',
        inbound: { traceparent: TRACEPARENT, tracestate: 'a'.repeat(513) },
        expected: { traceparent: TRACEPARENT },
      },
      {
        name: 'drops a non-ASCII tracestate without losing traceparent',
        inbound: { traceparent: TRACEPARENT, tracestate: 'café=1' },
        expected: { traceparent: TRACEPARENT },
      },
      {
        name: 'drops a control-character tracestate without losing traceparent',
        inbound: { traceparent: TRACEPARENT, tracestate: 'a\u0000b' },
        expected: { traceparent: TRACEPARENT },
      },
      {
        name: 'drops an orphaned tracestate',
        inbound: { tracestate: TRACESTATE },
        expected: {},
      },
      {
        name: 'emits no trace headers for an untraced request',
        inbound: {},
        expected: {},
      },
    ])('$name on the outbound wire request', async ({ inbound, expected }) => {
      const server = await startPoolPinsServer();
      try {
        seedDeliverablePinIntent();
        const context = parseInboundHeaders(inbound);
        await runWithTraceContext(context, () =>
          drainPaidBillingOutbox(
            { ...env(), KILO_WEB_API_BASE_URL: server.baseUrl },
            { limit: 5, fetchImpl: nativeFetch, now: 0 }
          )
        );
        expect(server.requests).toHaveLength(1);
        const headers = server.requests[0]?.headers;
        expect(headers?.get('traceparent')).toBe(expected.traceparent ?? null);
        expect(headers?.get('tracestate')).toBe(expected.tracestate ?? null);
        expect(headers?.get('content-type')).toBe('application/json');
      } finally {
        await server.close();
      }
    });

    it('keeps concurrent drains isolated across distinct trace contexts', async () => {
      const OTHER_REQUEST_ID = '44444444-4444-4444-8444-444444444444';
      let releaseFirst!: () => void;
      let releaseSecond!: () => void;
      const firstGate = new Promise<void>(resolve => {
        releaseFirst = resolve;
      });
      const secondGate = new Promise<void>(resolve => {
        releaseSecond = resolve;
      });
      let markFirst!: () => void;
      let markSecond!: () => void;
      const firstStarted = new Promise<void>(resolve => {
        markFirst = resolve;
      });
      const secondStarted = new Promise<void>(resolve => {
        markSecond = resolve;
      });
      const server = await startPoolPinsServer({
        onRequest: async requestId => {
          if (requestId === REQUEST_ID) {
            markFirst();
            await firstGate;
          } else if (requestId === OTHER_REQUEST_ID) {
            markSecond();
            await secondGate;
          }
        },
      });
      try {
        seedDeliverablePinIntent(REQUEST_ID);
        seedDeliverablePinIntent(OTHER_REQUEST_ID);
        const baseEnv = { ...env(), KILO_WEB_API_BASE_URL: server.baseUrl };
        const drainingFirst = runWithTraceContext(
          parseInboundHeaders({ traceparent: TRACEPARENT, tracestate: TRACESTATE }),
          () =>
            drainPaidBillingOutbox(baseEnv, {
              limit: 10,
              requestId: REQUEST_ID,
              fetchImpl: nativeFetch,
              now: 0,
            })
        );
        await firstStarted;
        const drainingSecond = runWithTraceContext(
          parseInboundHeaders({ traceparent: SECOND_TRACEPARENT, tracestate: SECOND_TRACESTATE }),
          () =>
            drainPaidBillingOutbox(baseEnv, {
              limit: 10,
              requestId: OTHER_REQUEST_ID,
              fetchImpl: nativeFetch,
              now: 0,
            })
        );
        await secondStarted;
        releaseFirst();
        releaseSecond();
        const [first, second] = await Promise.all([drainingFirst, drainingSecond]);
        expect(first).toMatchObject({ delivered: 1, pinned: 1 });
        expect(second).toMatchObject({ delivered: 1, pinned: 1 });
        const byRequest = new Map(
          server.requests.map(request => [request.requestId, request.headers])
        );
        expect(byRequest.get(REQUEST_ID)?.get('traceparent')).toBe(TRACEPARENT);
        expect(byRequest.get(REQUEST_ID)?.get('tracestate')).toBe(TRACESTATE);
        expect(byRequest.get(OTHER_REQUEST_ID)?.get('traceparent')).toBe(SECOND_TRACEPARENT);
        expect(byRequest.get(OTHER_REQUEST_ID)?.get('tracestate')).toBe(SECOND_TRACESTATE);
      } finally {
        await server.close();
      }
    });

    it('populates ambient trace context for inbound app.fetch requests', async () => {
      const response = await app.fetch(
        new Request(`https://benchmark.test${TRACE_CONTEXT_ROUTE}`, {
          headers: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
        }),
        env() as unknown as Env
      );
      expect(await response.json()).toEqual({
        traceparent: TRACEPARENT,
        tracestate: TRACESTATE,
        traceId: TRACE_ID,
      });
      const invalid = await app.fetch(
        new Request(`https://benchmark.test${TRACE_CONTEXT_ROUTE}`, {
          headers: { traceparent: `00-${'0'.repeat(32)}-${PARENT_ID}-01`, tracestate: TRACESTATE },
        }),
        env() as unknown as Env
      );
      expect(await invalid.json()).toBeNull();
    });

    it('populates ambient trace context in the Worker default fetch handler', async () => {
      const response = await worker.fetch(
        new Request(`https://benchmark.test${TRACE_CONTEXT_ROUTE}`, {
          headers: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
        }),
        env() as unknown as Env,
        {} as ExecutionContext
      );
      expect(await response.json()).toEqual({
        traceparent: TRACEPARENT,
        tracestate: TRACESTATE,
        traceId: TRACE_ID,
      });
      const invalid = await worker.fetch(
        new Request(`https://benchmark.test${TRACE_CONTEXT_ROUTE}`, {
          headers: { traceparent: `00-${'0'.repeat(32)}-${PARENT_ID}-01`, tracestate: TRACESTATE },
        }),
        env() as unknown as Env,
        {} as ExecutionContext
      );
      expect(await invalid.json()).toBeNull();
    });

    it('sanitizes case upstream trace headers without falling back to ambient context', () => {
      const payer: CaseInferencePayer = {
        ownerType: 'user',
        ownerId: 'user-1',
        modelRequestId: 'model-request-1',
        assignmentId: 'assignment-1',
        usageId: 'usage-1',
        requestId: null,
        executorUserId: 'user-1',
        projectId: 'project-1',
        platformOrganizationId: null,
        headers: { 'x-benchmark-assignment': 'signed' },
      };
      runWithTraceContext(
        parseInboundHeaders({ traceparent: TRACEPARENT, tracestate: TRACESTATE }),
        () => {
          const explicit = caseUpstreamHeaders(
            new Headers({ traceparent: SECOND_TRACEPARENT, tracestate: SECOND_TRACESTATE }),
            payer
          );
          expect(explicit.traceparent).toBe(SECOND_TRACEPARENT);
          expect(explicit.tracestate).toBe(SECOND_TRACESTATE);

          const invalid = caseUpstreamHeaders(
            new Headers({ traceparent: 'malformed', tracestate: SECOND_TRACESTATE }),
            payer
          );
          expect(invalid).not.toHaveProperty('traceparent');
          expect(invalid).not.toHaveProperty('tracestate');

          const orphaned = caseUpstreamHeaders(
            new Headers({ tracestate: SECOND_TRACESTATE }),
            payer
          );
          expect(orphaned).not.toHaveProperty('traceparent');
          expect(orphaned).not.toHaveProperty('tracestate');

          const ambient = caseUpstreamHeaders(new Headers({ 'x-other': 'kept' }), payer);
          expect(ambient.traceparent).toBe(TRACEPARENT);
          expect(ambient.tracestate).toBe(TRACESTATE);
          expect(ambient['x-other']).toBe('kept');
        }
      );
    });
  });
});

describe('paid pool pins', () => {
  it('batches usable-target and profile reads and evaluates run liveness inline in two round trips', async () => {
    seedRequest('completed');
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_request_cases
          (request_id, engine_identity, model, variant, rep, case_id, status, covered_by_kilo,
            charged_microdollars, reason, updated_at)
        VALUES (?, 'engine-test', 'vendor/alpha', '', 0, 'case-a', 'done', 0, 20000, NULL, ?)`
      )
      .run(REQUEST_ID, AT);
    seedRun('run-live', 'running');
    seedRunningProfile('vendor/alpha', 'run-live');
    const request = await readPaidBenchmarkRequest(db, REQUEST_ID);
    if (!request) throw new Error('request missing');
    let roundTrips = 0;
    const captured: string[] = [];
    const counted = countingDb(() => {
      roundTrips += 1;
    }, captured);
    expect(await publishPaidPoolPins(env(counted), request)).toEqual({
      outcome: 'pending',
      reason: 'serving_evidence_pending',
      applied: 0,
      pinOnly: false,
    });
    expect(roundTrips).toBe(2);
    expect(captured.some(sql => sql.includes('FROM paid_benchmark_request_cases'))).toBe(true);
    const profileSql = captured.find(sql => sql.includes('FROM benchmark_profiles'));
    expect(profileSql).toBeDefined();
    expect(profileSql).toContain('FROM benchmark_runs AS run');
    expect(captured.some(sql => /^\s*SELECT run\.id FROM benchmark_runs\b/.test(sql))).toBe(false);
  });

  it('probes only deduplicated alias targets through the covering pair index', async () => {
    seedRequest('completed');
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_request_cases
          (request_id, engine_identity, model, variant, rep, case_id, status, covered_by_kilo,
            charged_microdollars, reason, updated_at)
        VALUES (?, 'engine-test', 'vendor/alpha', '', 0, 'case-a', 'done', 0, 20000, NULL, ?)`
      )
      .run(REQUEST_ID, AT);
    seedReadyProfile('vendor/alpha', 'run-ready');
    const request = await readPaidBenchmarkRequest(db, REQUEST_ID);
    if (!request) throw new Error('request missing');
    const captured: string[] = [];
    expect(await publishPaidPoolPins(env(capturingDb(captured)), request)).toEqual({
      outcome: 'delivered',
      applied: 1,
    });
    const usableSql = captured.find(
      sql => sql.includes('json_each') && sql.includes('paid_benchmark_request_cases')
    );
    expect(usableSql).toBeDefined();
    const detail = queryPlan(usableSql as string);
    expect(detail).toContain('IX_paid_benchmark_request_cases_pair');
    expect(detail).toContain('request_id=?');
    expect(detail).toContain('model=?');
    expect(detail).not.toContain('TEMP B-TREE');
    expect(detail).not.toMatch(/^SCAN (?:request_case|paid_benchmark_request_cases)\b/m);
  });

  it('publishes only aliases whose confirmed target has a usable result, after completion', async () => {
    seedRequest('completed');
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_request_cases
          (request_id, engine_identity, model, variant, rep, case_id, status, covered_by_kilo,
            charged_microdollars, reason, updated_at)
        VALUES (?, 'engine-test', 'vendor/alpha', '', 0, 'case-a', 'done', 0, 20000, NULL, ?)`
      )
      .run(REQUEST_ID, AT);
    // The confirmed target must still be a ready row that names its measuring run, or the
    // callback withholds the pin; this test is about which alias is published, not about a
    // withdrawn target (covered separately).
    seedReadyProfile('vendor/alpha', 'run-ready');
    const request = await readPaidBenchmarkRequest(db, REQUEST_ID);
    if (!request) throw new Error('request missing');
    const published = await publishPaidPoolPins(env(), request);
    expect(published).toEqual({ outcome: 'delivered', applied: 1 });
    expect(pins).toHaveLength(1);
    const body = CustomRouterPoolPinsRequestSchema.parse(pins[0]);
    expect(body.requestId).toBe(REQUEST_ID);
    expect(body.routerId).toBe(ROUTER_ID);
    expect(body.poolVersion).toBe('pool-v1');
    // The pin carries the click that authorized it, never the later completion time.
    expect(body.confirmedAt).toBe(ACTIVATED_AT);
    expect(body.confirmedAt).not.toBe(COMPLETED_AT);
    expect(body.aliases).toEqual([{ model: '~vendor/latest', target: 'vendor/alpha' }]);
  });

  it('never publishes for a paused request nor without a usable target', async () => {
    seedRequest('paused');
    const paused = await readPaidBenchmarkRequest(db, REQUEST_ID);
    if (!paused) throw new Error('request missing');
    // The intent is written with the completion, so a non-completed read is a transient state
    // that the next drain re-checks rather than a failure to record.
    expect(await publishPaidPoolPins(env(), paused)).toEqual({
      outcome: 'pending',
      reason: 'request_not_completed',
      applied: 0,
      pinOnly: false,
    });
    expect(pins).toHaveLength(0);

    sqlite
      .prepare(
        "UPDATE paid_benchmark_requests SET status = 'completed', completed_at = ?, activated_at = ?"
      )
      .run(COMPLETED_AT, ACTIVATED_AT);
    const completed = await readPaidBenchmarkRequest(db, REQUEST_ID);
    if (!completed) throw new Error('request missing');
    // No case row says the target was measured, so the confirmation cannot be adopted.
    expect(await publishPaidPoolPins(env(), completed)).toEqual({
      outcome: 'abandoned',
      reason: 'no_usable_targets',
      applied: 0,
      pinOnly: false,
    });
    expect(pins).toHaveLength(0);
  });

  it('publishes a moved alias mid-run for the confirmed target only, never the new one', async () => {
    // The confirmed plan named vendor/alpha. While the run is active the alias starts resolving to
    // vendor/beta; completion must still publish only the target that was measured under the click.
    seedRequest('active');
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_request_cases
          (request_id, engine_identity, model, variant, rep, case_id, status, covered_by_kilo,
            charged_microdollars, reason, updated_at)
        VALUES (?, 'engine-test', 'vendor/beta', '', 0, 'case-a', 'done', 0, 20000, NULL, ?)`
      )
      .run(REQUEST_ID, AT);
    const beforeCompletion = await readPaidBenchmarkRequest(db, REQUEST_ID);
    if (!beforeCompletion) throw new Error('request missing');
    expect((await publishPaidPoolPins(env(), beforeCompletion)).outcome).toBe('pending');
    expect(pins).toHaveLength(0);

    sqlite
      .prepare(
        "UPDATE paid_benchmark_requests SET status = 'completed', completed_at = ?, activated_at = ?"
      )
      .run(AT, AT);
    const completed = await readPaidBenchmarkRequest(db, REQUEST_ID);
    if (!completed) throw new Error('request missing');
    // Only beta has a usable row, and the plan never confirmed beta, so nothing may pin.
    expect(await publishPaidPoolPins(env(), completed)).toEqual({
      outcome: 'abandoned',
      reason: 'no_usable_targets',
      applied: 0,
      pinOnly: false,
    });
    expect(pins).toHaveLength(0);
  });

  it('completes a request exactly once through the store mutator', async () => {
    seedRequest('active');
    await db.batch(completePaidBenchmarkRequestStatements(db, { requestId: REQUEST_ID }));
    expect((await readPaidBenchmarkRequest(db, REQUEST_ID))?.status).toBe('completed');
    // A second close is a no-op: the store only closes preparing/active requests.
    await db.batch(completePaidBenchmarkRequestStatements(db, { requestId: REQUEST_ID }));
    expect((await readPaidBenchmarkRequest(db, REQUEST_ID))?.status).toBe('completed');
  });

  it('treats only a non-empty run_id as measuring provenance', () => {
    expect(hasMeasuringRun('run-ready')).toBe(true);
    expect(hasMeasuringRun('')).toBe(false);
    expect(hasMeasuringRun(null)).toBe(false);
    expect(hasMeasuringRun(undefined)).toBe(false);
  });

  it('publishes a pin-only move only while its serving evidence is still ready', async () => {
    const first = PLAN.pairs[0];
    if (!first) throw new Error('fixture plan lost its pair');
    const pinOnly: PaidBenchmarkPlan = {
      ...PLAN,
      pairs: [{ ...first, serving: true, missing: btoa('\0'), cost: [0] }],
      counts: { reused: 3, covered: 0, shared: 0, exclusive: 0 },
      estimateMicrodollars: 0,
      maximumMicrodollars: 0,
    };
    seedRequest('completed');
    sqlite.prepare('UPDATE paid_benchmark_quotes SET plan = ?').run(JSON.stringify(pinOnly));
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_request_cases
          (request_id, engine_identity, model, variant, rep, case_id, status, covered_by_kilo,
            charged_microdollars, reason, updated_at)
        VALUES (?, 'engine-test', 'vendor/alpha', '', 0, 'case-a', 'reused', 0, 0, NULL, ?)`
      )
      .run(REQUEST_ID, AT);
    const completed = await readPaidBenchmarkRequest(db, REQUEST_ID);
    if (!completed) throw new Error('request missing');
    // The target has no ready profile: the reused row alone must not move the pin, and for a
    // pin-only request that is the whole confirmed effect, so the intent closes as abandoned
    // rather than being reported delivered.
    expect(await publishPaidPoolPins(env(), completed)).toEqual({
      outcome: 'abandoned',
      reason: 'serving_evidence_gone',
      applied: 0,
      pinOnly: true,
    });
    expect(pins).toHaveLength(0);

    // A `ready` row with no `run_id` names no measuring run, so it is not serving evidence and
    // nothing is measuring it either: the same terminal refusal, not an indefinite wait.
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles
          (router, model, variant, engine_identity, repetitions, status, run_id, requested_at,
            updated_at)
        VALUES ('efficient', 'vendor/alpha', '', 'engine-test', 3, 'ready', NULL, ?, ?)`
      )
      .run(AT, AT);
    expect(await publishPaidPoolPins(env(), completed)).toEqual({
      outcome: 'abandoned',
      reason: 'serving_evidence_gone',
      applied: 0,
      pinOnly: true,
    });
    expect(pins).toHaveLength(0);

    // An empty `run_id` names no measuring run either, so it is equally terminal rather than
    // waiting on a finalization that will never arrive.
    sqlite
      .prepare(
        `UPDATE benchmark_profiles SET run_id = ''
        WHERE model = 'vendor/alpha' AND engine_identity = 'engine-test'`
      )
      .run();
    expect(await publishPaidPoolPins(env(), completed)).toEqual({
      outcome: 'abandoned',
      reason: 'serving_evidence_gone',
      applied: 0,
      pinOnly: true,
    });
    expect(pins).toHaveLength(0);

    // With the ready profile present, the same reused row publishes the exact target.
    sqlite
      .prepare(
        `UPDATE benchmark_profiles SET run_id = 'run-ready'
        WHERE model = 'vendor/alpha' AND engine_identity = 'engine-test'`
      )
      .run();
    expect(await publishPaidPoolPins(env(), completed)).toEqual({
      outcome: 'delivered',
      applied: 1,
    });
    expect(pins).toHaveLength(1);
    expect(CustomRouterPoolPinsRequestSchema.parse(pins[0]).aliases).toEqual([
      { model: '~vendor/latest', target: 'vendor/alpha' },
    ]);
  });

  it('waits for a still-finalizing target, then pins it once it is ready', async () => {
    seedRequest('completed');
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_request_cases
          (request_id, engine_identity, model, variant, rep, case_id, status, covered_by_kilo,
            charged_microdollars, reason, updated_at)
        VALUES (?, 'engine-test', 'vendor/alpha', '', 0, 'case-a', 'done', 0, 20000, NULL, ?)`
      )
      .run(REQUEST_ID, AT);
    // The case rows settled but the registry finalization is still running (this is also what
    // an alias-lease deferral looks like). Its run is live, so the pin must not be dropped: it
    // waits for a finalization that is actually in flight.
    seedRun('run-live', 'running');
    seedRunningProfile('vendor/alpha', 'run-live');
    seedOutbox(`pins:${REQUEST_ID}`);
    const pending = await drainPaidBillingOutbox(env(), { limit: 5, now: 0 });
    expect(pending).toEqual({ delivered: 0, retried: 1, abandoned: 0, pinned: 0 });
    expect(pins).toHaveLength(0);
    // Still pending, so the intent survives for the next drain instead of being dropped.
    expect(outboxStatus(`pins:${REQUEST_ID}`)).toBe('pending');

    // Finalization completes: the same intent now delivers exactly once, at no extra cost.
    sqlite
      .prepare("UPDATE benchmark_profiles SET status = 'ready' WHERE model = 'vendor/alpha'")
      .run();
    const ready = await drainPaidBillingOutbox(env(), { limit: 5, now: 10 * 60 * 1000 });
    expect(ready.pinned).toBe(1);
    expect(pins).toHaveLength(1);
    expect(outboxStatus(`pins:${REQUEST_ID}`)).toBe('delivered');
    expect(CustomRouterPoolPinsRequestSchema.parse(pins[0]).aliases).toEqual([
      { model: '~vendor/latest', target: 'vendor/alpha' },
    ]);
    expect(billing).toHaveLength(0);
  });

  it('withholds a withdrawn mixed target without blocking a ready sibling alias', async () => {
    const first = PLAN.pairs[0];
    if (!first) throw new Error('fixture plan lost its pair');
    // A mixed plan: the alias target became serving after the quote (so its display row is a
    // launch-time serving reuse) while a second pair is measured by this request.
    const mixed: PaidBenchmarkPlan = {
      ...PLAN,
      pairs: [
        { ...first, serving: true, missing: btoa('\0'), cost: [0] },
        {
          model: 'vendor/beta',
          variant: '',
          serving: false,
          missing: btoa('\u0001'),
          covered: btoa('\0'),
          cost: [20_000],
        },
      ],
      aliases: [
        { model: '~vendor/latest', target: 'vendor/alpha' },
        { model: '~vendor/other', target: 'vendor/beta' },
      ],
    };
    seedRequest('completed');
    sqlite.prepare('UPDATE paid_benchmark_quotes SET plan = ?').run(JSON.stringify(mixed));
    // The serving row carries the marker the launch reconcile writes; the sibling is `done`.
    const insertCase = sqlite.prepare(
      `INSERT INTO paid_benchmark_request_cases
        (request_id, engine_identity, model, variant, rep, case_id, status, covered_by_kilo,
          charged_microdollars, reason, updated_at)
      VALUES (?, 'engine-test', ?, '', 0, 'case-a', ?, 0, 0, ?, ?)`
    );
    insertCase.run(REQUEST_ID, 'vendor/alpha', 'reused', 'serving_reuse', AT);
    insertCase.run(REQUEST_ID, 'vendor/beta', 'done', null, AT);
    // Only the sibling's target still has ready provenance; the serving target was withdrawn.
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles
          (router, model, variant, engine_identity, repetitions, status, run_id, requested_at,
            updated_at)
        VALUES ('efficient', 'vendor/beta', '', 'engine-test', 3, 'ready', 'run-ready', ?, ?)`
      )
      .run(AT, AT);
    const completed = await readPaidBenchmarkRequest(db, REQUEST_ID);
    if (!completed) throw new Error('request missing');

    // The marker row alone must not pin the withdrawn target; the ready sibling still pins in
    // the same pass. The withdrawn alias can never be adopted by this intent, so the outcome
    // names it instead of reporting a clean delivery.
    expect(await publishPaidPoolPins(env(), completed)).toEqual({
      outcome: 'abandoned',
      reason: 'pin_target_withdrawn:vendor/alpha',
      applied: 1,
      pinOnly: false,
    });
    expect(pins).toHaveLength(1);
    expect(CustomRouterPoolPinsRequestSchema.parse(pins[0]).aliases).toEqual([
      { model: '~vendor/other', target: 'vendor/beta' },
    ]);

    // With no ready target left the callback withholds entirely, so nothing is invented.
    sqlite.prepare("DELETE FROM benchmark_profiles WHERE model = 'vendor/beta'").run();
    pins.length = 0;
    expect(await publishPaidPoolPins(env(), completed)).toEqual({
      outcome: 'abandoned',
      reason: 'serving_evidence_gone',
      applied: 0,
      pinOnly: false,
    });
    expect(pins).toHaveLength(0);
  });

  it('pins a ready alias and keeps the intent open for a finalizing sibling', async () => {
    const first = PLAN.pairs[0];
    if (!first) throw new Error('fixture plan lost its pair');
    const mixed: PaidBenchmarkPlan = {
      ...PLAN,
      pairs: [
        { ...first, serving: true, missing: btoa('\0'), cost: [0] },
        {
          model: 'vendor/beta',
          variant: '',
          serving: true,
          missing: btoa('\0'),
          covered: btoa('\0'),
          cost: [0],
        },
      ],
      aliases: [
        { model: '~vendor/latest', target: 'vendor/alpha' },
        { model: '~vendor/other', target: 'vendor/beta' },
      ],
    };
    seedRequest('completed');
    sqlite.prepare('UPDATE paid_benchmark_quotes SET plan = ?').run(JSON.stringify(mixed));
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_request_cases
          (request_id, engine_identity, model, variant, rep, case_id, status, covered_by_kilo,
            charged_microdollars, updated_at)
        VALUES (?, 'engine-test', 'vendor/alpha', '', 0, 'case-a', 'reused', 0, 0, ?),
               (?, 'engine-test', 'vendor/beta', '', 0, 'case-a', 'done', 0, 20000, ?)`
      )
      .run(REQUEST_ID, AT, REQUEST_ID, AT);
    seedReadyProfile('vendor/alpha', 'run-alpha');
    // beta's registry row exists and a live run is still finalizing it.
    seedRun('run-beta', 'running');
    seedRunningProfile('vendor/beta', 'run-beta');
    seedOutbox(`pins:${REQUEST_ID}`);

    // The ready alias pins immediately: waiting would hold a confirmed, usable pin back for a
    // target that is not this request's work. The intent stays pending, so the sibling is not
    // dropped — it publishes on a later drain instead of needing a second intent.
    const waiting = await drainPaidBillingOutbox(env(), { limit: 5, now: 0 });
    expect(waiting).toEqual({ delivered: 0, retried: 1, abandoned: 0, pinned: 1 });
    expect(pins).toHaveLength(1);
    expect(CustomRouterPoolPinsRequestSchema.parse(pins[0]).aliases).toEqual([
      { model: '~vendor/latest', target: 'vendor/alpha' },
    ]);
    expect(outboxStatus(`pins:${REQUEST_ID}`)).toBe('pending');

    // Terminal readiness publishes both: the adopted alias replays as `unchanged`, the sibling
    // is written, and the intent closes.
    sqlite
      .prepare("UPDATE benchmark_profiles SET status = 'ready' WHERE model = 'vendor/beta'")
      .run();
    const delivered = await drainPaidBillingOutbox(env(), { limit: 5, now: 10 * 60 * 1000 });
    expect(delivered).toEqual({ delivered: 1, retried: 0, abandoned: 0, pinned: 1 });
    expect(pins).toHaveLength(2);
    expect(outboxStatus(`pins:${REQUEST_ID}`)).toBe('delivered');
    expect(CustomRouterPoolPinsRequestSchema.parse(pins[1]).aliases).toEqual([
      { model: '~vendor/latest', target: 'vendor/alpha' },
      { model: '~vendor/other', target: 'vendor/beta' },
    ]);
    expect(billing).toHaveLength(0);
  });

  it('pins a ready alias rather than wait on a withdrawn sibling', async () => {
    const first = PLAN.pairs[0];
    if (!first) throw new Error('fixture plan lost its pair');
    const mixed: PaidBenchmarkPlan = {
      ...PLAN,
      pairs: [
        { ...first, serving: true, missing: btoa('\0'), cost: [0] },
        {
          model: 'vendor/beta',
          variant: '',
          serving: true,
          missing: btoa('\0'),
          covered: btoa('\0'),
          cost: [0],
        },
      ],
      aliases: [
        { model: '~vendor/latest', target: 'vendor/alpha' },
        { model: '~vendor/other', target: 'vendor/beta' },
      ],
    };
    seedRequest('completed');
    sqlite.prepare('UPDATE paid_benchmark_quotes SET plan = ?').run(JSON.stringify(mixed));
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_request_cases
          (request_id, engine_identity, model, variant, rep, case_id, status, covered_by_kilo,
            charged_microdollars, updated_at)
        VALUES (?, 'engine-test', 'vendor/alpha', '', 0, 'case-a', 'reused', 0, 0, ?),
               (?, 'engine-test', 'vendor/beta', '', 0, 'case-a', 'reused', 0, 0, ?)`
      )
      .run(REQUEST_ID, AT, REQUEST_ID, AT);
    seedReadyProfile('vendor/alpha', 'run-alpha');
    // beta is requeued with no measuring run: nothing executes it, so no drain would ever
    // publish it and waiting forever would strand the ready sibling.
    seedReadyProfile('vendor/beta', null);
    sqlite
      .prepare("UPDATE benchmark_profiles SET status = 'pending' WHERE model = 'vendor/beta'")
      .run();
    seedOutbox(`pins:${REQUEST_ID}`);

    const summary = await drainPaidBillingOutbox(env(), { limit: 5, now: 0 });
    // The ready alias still pins, and the intent closes as abandoned with the target named:
    // not delivered, not queued for an unbounded retry, and no paid work is created.
    expect(summary).toEqual({ delivered: 0, retried: 0, abandoned: 1, pinned: 1 });
    expect(pins).toHaveLength(1);
    expect(CustomRouterPoolPinsRequestSchema.parse(pins[0]).aliases).toEqual([
      { model: '~vendor/latest', target: 'vendor/alpha' },
    ]);
    expect(outboxStatus(`pins:${REQUEST_ID}`)).toBe('abandoned');
    const row = sqlite
      .prepare('SELECT last_error FROM paid_benchmark_billing_outbox WHERE id = ?')
      .get(`pins:${REQUEST_ID}`) as { last_error: string | null };
    expect(row.last_error).toBe('pin_target_withdrawn:vendor/beta');
    expect(billing).toHaveLength(0);

    // Terminal: the abandoned intent is never claimed again, so no automatic re-estimate or
    // launch can come from it.
    expect(await drainPaidBillingOutbox(env(), { limit: 5, now: 10 * 60 * 1000 })).toEqual({
      delivered: 0,
      retried: 0,
      abandoned: 0,
      pinned: 0,
    });
    expect(pins).toHaveLength(1);
  });

  it('pins a ready alias rather than wait on a claim whose run already ended', async () => {
    const first = PLAN.pairs[0];
    if (!first) throw new Error('fixture plan lost its pair');
    const mixed: PaidBenchmarkPlan = {
      ...PLAN,
      pairs: [
        { ...first, serving: true, missing: btoa('\0'), cost: [0] },
        {
          model: 'vendor/beta',
          variant: '',
          serving: true,
          missing: btoa('\0'),
          covered: btoa('\0'),
          cost: [0],
        },
      ],
      aliases: [
        { model: '~vendor/latest', target: 'vendor/alpha' },
        { model: '~vendor/other', target: 'vendor/beta' },
      ],
    };
    seedRequest('completed');
    sqlite.prepare('UPDATE paid_benchmark_quotes SET plan = ?').run(JSON.stringify(mixed));
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_request_cases
          (request_id, engine_identity, model, variant, rep, case_id, status, covered_by_kilo,
            charged_microdollars, updated_at)
        VALUES (?, 'engine-test', 'vendor/alpha', '', 0, 'case-a', 'reused', 0, 0, ?),
               (?, 'engine-test', 'vendor/beta', '', 0, 'case-a', 'reused', 0, 0, ?)`
      )
      .run(REQUEST_ID, AT, REQUEST_ID, AT);
    seedReadyProfile('vendor/alpha', 'run-alpha');
    // beta's registry row still says `running`, but its run has already finished: the orphan
    // sweep has not failed that row yet. Nothing is finalizing beta, so waiting would hold the
    // intent open forever on a claim that can never resolve.
    seedRun('run-beta', 'completed');
    seedRunningProfile('vendor/beta', 'run-beta');
    seedOutbox(`pins:${REQUEST_ID}`);

    const summary = await drainPaidBillingOutbox(env(), { limit: 5, now: 0 });
    // The ready alias pins, and the intent closes as abandoned naming the dead claim: not
    // delivered, not pending, and no run, charge or re-estimate follows.
    expect(summary).toEqual({ delivered: 0, retried: 0, abandoned: 1, pinned: 1 });
    expect(pins).toHaveLength(1);
    expect(CustomRouterPoolPinsRequestSchema.parse(pins[0]).aliases).toEqual([
      { model: '~vendor/latest', target: 'vendor/alpha' },
    ]);
    expect(outboxStatus(`pins:${REQUEST_ID}`)).toBe('abandoned');
    const row = sqlite
      .prepare('SELECT last_error FROM paid_benchmark_billing_outbox WHERE id = ?')
      .get(`pins:${REQUEST_ID}`) as { last_error: string | null };
    expect(row.last_error).toBe('pin_target_withdrawn:vendor/beta');
    // A later drain never claims it again, even once the sweep flips the stale row.
    sqlite
      .prepare(
        "UPDATE benchmark_profiles SET status = 'failed', run_id = NULL WHERE model = 'vendor/beta'"
      )
      .run();
    expect(await drainPaidBillingOutbox(env(), { limit: 5, now: 10 * 60 * 1000 })).toEqual({
      delivered: 0,
      retried: 0,
      abandoned: 0,
      pinned: 0,
    });
  });

  it('bounds consecutive finalization waits without counting delivery failures', async () => {
    const first = PLAN.pairs[0];
    if (!first) throw new Error('fixture plan lost its pair');
    const pinOnly: PaidBenchmarkPlan = {
      ...PLAN,
      pairs: [{ ...first, serving: true, missing: btoa('\0'), cost: [0] }],
      counts: { reused: 3, covered: 0, shared: 0, exclusive: 0 },
      estimateMicrodollars: 0,
      maximumMicrodollars: 0,
    };
    seedRequest('completed');
    sqlite.prepare('UPDATE paid_benchmark_quotes SET plan = ?').run(JSON.stringify(pinOnly));
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_request_cases
          (request_id, engine_identity, model, variant, rep, case_id, status, covered_by_kilo,
            charged_microdollars, reason, updated_at)
        VALUES (?, 'engine-test', 'vendor/alpha', '', 0, 'case-a', 'reused', 0, 0, NULL, ?)`
      )
      .run(REQUEST_ID, AT);
    // A live run is genuinely finalizing the target, so the first drains must wait.
    seedRun('run-live', 'running');
    seedRunningProfile('vendor/alpha', 'run-live');
    seedOutbox(`pins:${REQUEST_ID}`);
    const intent = `pins:${REQUEST_ID}`;
    sqlite
      .prepare(
        "UPDATE paid_benchmark_billing_outbox SET attempts = 55, last_error = 'controller down' WHERE id = ?"
      )
      .run(intent);
    expect(await drainPaidBillingOutbox(env(), { limit: 5, now: 0 })).toEqual({
      delivered: 0,
      retried: 1,
      abandoned: 0,
      pinned: 0,
    });
    expect(
      sqlite
        .prepare(
          'SELECT status, attempts, last_error FROM paid_benchmark_billing_outbox WHERE id = ?'
        )
        .get(intent)
    ).toEqual({ status: 'pending', attempts: 1, last_error: 'serving_evidence_pending' });
    sqlite
      .prepare(
        'UPDATE paid_benchmark_billing_outbox SET attempts = 47, available_at = 0 WHERE id = ?'
      )
      .run(intent);

    // One drain inside the bound keeps it pending.
    expect(await drainPaidBillingOutbox(env(), { limit: 5, now: 0 })).toEqual({
      delivered: 0,
      retried: 1,
      abandoned: 0,
      pinned: 0,
    });
    expect(outboxStatus(`pins:${REQUEST_ID}`)).toBe('pending');

    // The next drain is the bound: the run never settled, so the intent stops waiting instead
    // of staying pending forever, and the pin-only completion is withdrawn.
    const summary = await drainPaidBillingOutbox(env(), { limit: 5, now: 60 * 60 * 1000 });
    expect(summary).toEqual({ delivered: 0, retried: 0, abandoned: 1, pinned: 0 });
    expect(outboxStatus(`pins:${REQUEST_ID}`)).toBe('abandoned');
    const row = sqlite
      .prepare('SELECT last_error FROM paid_benchmark_billing_outbox WHERE id = ?')
      .get(`pins:${REQUEST_ID}`) as { last_error: string | null };
    expect(row.last_error).toBe('serving_evidence_pending:no_progress');
    expect(
      sqlite
        .prepare(
          `SELECT status, failure_reason, failure_retryable FROM paid_benchmark_requests
          WHERE id = ?`
        )
        .get(REQUEST_ID)
    ).toEqual({
      status: 'failed',
      failure_reason: PAID_PIN_NOT_APPLIED_REASON,
      failure_retryable: 1,
    });
    expect(pins).toHaveLength(0);
    expect(billing).toHaveLength(0);
  });

  it('rolls back the pin-only report when the outbox write fails after it', async () => {
    const first = PLAN.pairs[0];
    if (!first) throw new Error('fixture plan lost its pair');
    const pinOnly: PaidBenchmarkPlan = {
      ...PLAN,
      pairs: [{ ...first, serving: true, missing: btoa('\0'), cost: [0] }],
      counts: { reused: 3, covered: 0, shared: 0, exclusive: 0 },
      estimateMicrodollars: 0,
      maximumMicrodollars: 0,
    };
    seedRequest('completed');
    sqlite.prepare('UPDATE paid_benchmark_quotes SET plan = ?').run(JSON.stringify(pinOnly));
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_request_cases
          (request_id, engine_identity, model, variant, rep, case_id, status, covered_by_kilo,
            charged_microdollars, reason, updated_at)
        VALUES (?, 'engine-test', 'vendor/alpha', '', 0, 'case-a', 'reused', 0, 0, NULL, ?)`
      )
      .run(REQUEST_ID, AT);
    seedOutbox(`pins:${REQUEST_ID}`);

    // The report and the close are one batch, so failing the outbox statement (the second one)
    // must roll the request report back with it. A commit split across two writes would leave a
    // terminal intent beside a false success that no later drain could ever repair.
    const baseDb = sqliteD1(sqlite);
    const sqlByStatement = new WeakMap<D1PreparedStatement, string>();
    const rawStatement = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
    const track = (statement: D1PreparedStatement, sql: string): D1PreparedStatement => {
      const tracked = new Proxy(statement, {
        get(target, property) {
          if (property === 'bind')
            return (...values: Parameters<D1PreparedStatement['bind']>) =>
              track(target.bind(...values), sql);
          const value = Reflect.get(target, property);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) as D1PreparedStatement;
      sqlByStatement.set(tracked, sql);
      rawStatement.set(tracked, statement);
      return tracked;
    };
    const db = {
      prepare: (sql: string) => track(baseDb.prepare(sql), sql),
      exec: baseDb.exec,
      // A real transaction on the real connection: the request report (statement 0) executes
      // inside it, then the outbox statement fails. D1's own batch is atomic the same way, so
      // the rollback is the exact behaviour under test rather than an emulation of it. Only the
      // close batch fails so the earlier publish read batch still executes normally.
      async batch(statements: D1PreparedStatement[]) {
        const writeBatch = statements.some(statement =>
          /\bUPDATE\s+paid_benchmark_(?:billing_outbox|requests)\b/i.test(
            sqlByStatement.get(statement) ?? ''
          )
        );
        if (!writeBatch)
          return baseDb.batch(
            statements.map(statement => rawStatement.get(statement) ?? statement)
          );
        sqlite.exec('BEGIN');
        try {
          const results = [];
          for (const statement of statements.slice(0, 1)) results.push(await statement.run());
          throw new Error('D1_ERROR: outbox write failed');
        } catch (error) {
          sqlite.exec('ROLLBACK');
          throw error;
        }
      },
    } as unknown as D1Database;

    await expect(
      drainPaidBillingOutbox({ ...env(), BENCH_DB: db }, { limit: 5, now: 0 })
    ).rejects.toThrow('outbox write failed');
    // Neither write committed: the request keeps saying completed and the intent is claimable.
    expect(
      sqlite
        .prepare('SELECT status, failure_reason FROM paid_benchmark_requests WHERE id = ?')
        .get(REQUEST_ID)
    ).toEqual({ status: 'completed', failure_reason: null });
    expect(outboxStatus(`pins:${REQUEST_ID}`)).toBe('pending');

    // The next ordinary drain closes both together, so the crash is fully repairable.
    expect(await drainPaidBillingOutbox(env(), { limit: 5, now: 0 })).toEqual({
      delivered: 0,
      retried: 0,
      abandoned: 1,
      pinned: 0,
    });
    expect(
      sqlite
        .prepare(
          `SELECT status, failure_reason, failure_retryable FROM paid_benchmark_requests
          WHERE id = ?`
        )
        .get(REQUEST_ID)
    ).toEqual({
      status: 'failed',
      failure_reason: PAID_PIN_NOT_APPLIED_REASON,
      failure_retryable: 1,
    });
    expect(outboxStatus(`pins:${REQUEST_ID}`)).toBe('abandoned');
  });

  it('never withdraws completion for an intent another delivery already closed', async () => {
    const first = PLAN.pairs[0];
    if (!first) throw new Error('fixture plan lost its pair');
    const pinOnly: PaidBenchmarkPlan = {
      ...PLAN,
      pairs: [{ ...first, serving: true, missing: btoa('\0'), cost: [0] }],
      counts: { reused: 3, covered: 0, shared: 0, exclusive: 0 },
      estimateMicrodollars: 0,
      maximumMicrodollars: 0,
    };
    seedRequest('completed');
    sqlite.prepare('UPDATE paid_benchmark_quotes SET plan = ?').run(JSON.stringify(pinOnly));
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_request_cases
          (request_id, engine_identity, model, variant, rep, case_id, status, covered_by_kilo,
            charged_microdollars, reason, updated_at)
        VALUES (?, 'engine-test', 'vendor/alpha', '', 0, 'case-a', 'reused', 0, 0, NULL, ?)`
      )
      .run(REQUEST_ID, AT);
    seedReadyProfile('vendor/alpha', 'run-ready');
    seedOutbox(`pins:${REQUEST_ID}`);
    // Another delivery closes the claimed intent while this one publishes; the guarded batch
    // must keep the real completion and leave the delivered intent alone.
    const concurrentClose = (async (input: RequestInfo | URL, init?: RequestInit) => {
      sqlite
        .prepare(
          `UPDATE paid_benchmark_billing_outbox SET status = 'delivered', delivered_at = 5
          WHERE id = ?`
        )
        .run(`pins:${REQUEST_ID}`);
      return refusedPins('pool_changed')(input, init);
    }) as typeof fetch;
    // The drain claims the pending row and reaches closeAbandonedOutboxIntent with pinOnly=true.
    expect(
      await drainPaidBillingOutbox(env(), { limit: 5, fetchImpl: concurrentClose, now: 0 })
    ).toEqual({ delivered: 0, retried: 0, abandoned: 1, pinned: 0 });
    expect(
      sqlite
        .prepare('SELECT status, failure_reason FROM paid_benchmark_requests WHERE id = ?')
        .get(REQUEST_ID)
    ).toEqual({ status: 'completed', failure_reason: null });
    expect(outboxStatus(`pins:${REQUEST_ID}`)).toBe('delivered');
  });

  it('abandons a pin-only move whose only alias lost its evidence', async () => {
    const first = PLAN.pairs[0];
    if (!first) throw new Error('fixture plan lost its pair');
    const pinOnly: PaidBenchmarkPlan = {
      ...PLAN,
      pairs: [{ ...first, serving: true, missing: btoa('\0'), cost: [0] }],
      counts: { reused: 3, covered: 0, shared: 0, exclusive: 0 },
      estimateMicrodollars: 0,
      maximumMicrodollars: 0,
    };
    seedRequest('completed');
    sqlite.prepare('UPDATE paid_benchmark_quotes SET plan = ?').run(JSON.stringify(pinOnly));
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_request_cases
          (request_id, engine_identity, model, variant, rep, case_id, status, covered_by_kilo,
            charged_microdollars, reason, updated_at)
        VALUES (?, 'engine-test', 'vendor/alpha', '', 0, 'case-a', 'reused', 0, 0, NULL, ?)`
      )
      .run(REQUEST_ID, AT);
    await db.batch([enqueuePaidPoolPinsStatement(db, { requestId: REQUEST_ID, now: 0 })]);

    // The ready row behind the free move was withdrawn, so the click's only effect is gone.
    const summary = await drainPaidBillingOutbox(env(), { limit: 5, now: 0 });
    expect(summary).toEqual({ delivered: 0, retried: 0, abandoned: 1, pinned: 0 });
    expect(pins).toHaveLength(0);
    expect(outboxStatus(`pins:${REQUEST_ID}`)).toBe('abandoned');
    const row = sqlite
      .prepare('SELECT last_error FROM paid_benchmark_billing_outbox WHERE id = ?')
      .get(`pins:${REQUEST_ID}`) as { last_error: string | null };
    expect(row.last_error).toBe('serving_evidence_gone');
    // Nothing was measured, claimed or charged on the way out.
    expect(billing).toHaveLength(0);
    const runs = sqlite
      .prepare(
        "SELECT COUNT(*) AS count FROM benchmark_case_runs WHERE status IN ('queued','running')"
      )
      .get() as { count: number };
    expect(runs.count).toBe(0);
    const requests = sqlite.prepare('SELECT COUNT(*) AS count FROM paid_model_requests').get() as {
      count: number;
    };
    expect(requests.count).toBe(0);
  });

  it('abandons a pin whose pool was edited after the click', async () => {
    seedRequest('completed');
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_request_cases
          (request_id, engine_identity, model, variant, rep, case_id, status, covered_by_kilo,
            charged_microdollars, reason, updated_at)
        VALUES (?, 'engine-test', 'vendor/alpha', '', 0, 'case-a', 'done', 0, 20000, NULL, ?)`
      )
      .run(REQUEST_ID, AT);
    seedReadyProfile('vendor/alpha', 'run-ready');
    seedOutbox(`pins:${REQUEST_ID}`);
    const summary = await drainPaidBillingOutbox(env(), {
      limit: 5,
      fetchImpl: refusedPins('pool_changed'),
      now: 0,
    });
    expect(summary).toEqual({ delivered: 0, retried: 0, abandoned: 1, pinned: 0 });
    expect(outboxStatus(`pins:${REQUEST_ID}`)).toBe('abandoned');
    // The web wrote nothing, and the row records why instead of claiming success.
    const row = sqlite
      .prepare('SELECT last_error FROM paid_benchmark_billing_outbox WHERE id = ?')
      .get(`pins:${REQUEST_ID}`) as { last_error: string | null };
    expect(row.last_error).toBe('pool_changed');
    expect(await drainPaidBillingOutbox(env(), { limit: 5, now: 10 * 60 * 1000 })).toEqual({
      delivered: 0,
      retried: 0,
      abandoned: 0,
      pinned: 0,
    });
  });

  it('delivers a replay whose pins the web already holds as unchanged', async () => {
    seedRequest('completed');
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_request_cases
          (request_id, engine_identity, model, variant, rep, case_id, status, covered_by_kilo,
            charged_microdollars, reason, updated_at)
        VALUES (?, 'engine-test', 'vendor/alpha', '', 0, 'case-a', 'done', 0, 20000, NULL, ?)`
      )
      .run(REQUEST_ID, AT);
    seedReadyProfile('vendor/alpha', 'run-ready');
    seedOutbox(`pins:${REQUEST_ID}`);
    // The first drain pins and crashes before its delivered write; the replay sees the pin it
    // already wrote. `unchanged` is adoption, so the intent still closes as delivered.
    await drainPaidBillingOutbox(env(), { limit: 5, now: 0 });
    sqlite
      .prepare(
        `UPDATE paid_benchmark_billing_outbox SET status = 'pending', delivered_at = NULL
        WHERE id = ?`
      )
      .run(`pins:${REQUEST_ID}`);
    const replay = await drainPaidBillingOutbox(env(), { limit: 5, now: 10 * 60 * 1000 });
    expect(replay).toEqual({ delivered: 1, retried: 0, abandoned: 0, pinned: 0 });
    expect(outboxStatus(`pins:${REQUEST_ID}`)).toBe('delivered');
  });

  it('delivers a pin intent whose alias was superseded by a newer confirmation', async () => {
    seedRequest('completed');
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_request_cases
          (request_id, engine_identity, model, variant, rep, case_id, status, covered_by_kilo,
            charged_microdollars, reason, updated_at)
        VALUES (?, 'engine-test', 'vendor/alpha', '', 0, 'case-a', 'done', 0, 20000, NULL, ?)`
      )
      .run(REQUEST_ID, AT);
    seedReadyProfile('vendor/alpha', 'run-ready');
    seedOutbox(`pins:${REQUEST_ID}`);
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!requestUrl(input).includes('/api/internal/auto-routing/pool-pins'))
        throw new Error('unexpected url');
      const parsed = CustomRouterPoolPinsRequestSchema.parse(
        typeof init?.body === 'string' ? JSON.parse(init.body) : null
      );
      return json({
        routerId: parsed.routerId,
        poolUnchanged: true,
        applied: [],
        skipped: parsed.aliases.map(alias => ({ model: alias.model, reason: 'superseded' })),
      });
    }) as typeof fetch;
    const summary = await drainPaidBillingOutbox(env(), { limit: 5, fetchImpl, now: 0 });
    expect(summary).toEqual({ delivered: 1, retried: 0, abandoned: 0, pinned: 0 });
    expect(outboxStatus(`pins:${REQUEST_ID}`)).toBe('delivered');
  });

  it('abandons a pin intent that the web never answered for one alias', async () => {
    const first = PLAN.pairs[0];
    if (!first) throw new Error('fixture plan lost its pair');
    // Two confirmed aliases, so a partially complete answer is distinguishable from an empty
    // one: the second alias is simply missing from both lists.
    const twoAlias: PaidBenchmarkPlan = {
      ...PLAN,
      pairs: [first],
      aliases: [
        { model: '~vendor/latest', target: 'vendor/alpha' },
        { model: '~vendor/other', target: 'vendor/alpha' },
      ],
    };
    seedRequest('completed');
    sqlite.prepare('UPDATE paid_benchmark_quotes SET plan = ?').run(JSON.stringify(twoAlias));
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_request_cases
          (request_id, engine_identity, model, variant, rep, case_id, status, covered_by_kilo,
            charged_microdollars, reason, updated_at)
        VALUES (?, 'engine-test', 'vendor/alpha', '', 0, 'case-a', 'done', 0, 20000, NULL, ?)`
      )
      .run(REQUEST_ID, AT);
    seedReadyProfile('vendor/alpha', 'run-ready');
    seedOutbox(`pins:${REQUEST_ID}`);
    // `decideServingPins` answers for every alias it was sent, so a non-empty answer that skips
    // one alias is not adoption evidence for that alias. Counting it as delivered would drop the
    // omission silently — for a pin-only request, the whole effect of the click.
    const partial = (async () =>
      json({
        routerId: ROUTER_ID,
        poolUnchanged: true,
        applied: [{ model: '~vendor/latest', target: 'vendor/alpha', pinnedAt: AT }],
        skipped: [],
      })) as typeof fetch;
    const summary = await drainPaidBillingOutbox(env(), { limit: 5, fetchImpl: partial, now: 0 });
    expect(summary).toEqual({ delivered: 0, retried: 0, abandoned: 1, pinned: 1 });
    expect(outboxStatus(`pins:${REQUEST_ID}`)).toBe('abandoned');
    const row = sqlite
      .prepare('SELECT last_error FROM paid_benchmark_billing_outbox WHERE id = ?')
      .get(`pins:${REQUEST_ID}`) as { last_error: string | null };
    expect(row.last_error).toBe('pin_delivery_unaccounted:~vendor/other');
    expect(billing).toHaveLength(0);
  });

  it('reports a refused pin-only move instead of leaving the request complete', async () => {
    const first = PLAN.pairs[0];
    if (!first) throw new Error('fixture plan lost its pair');
    // A move-only plan: nothing was measured, so `completed` is the claim that the pool now
    // serves the confirmed target.
    const pinOnly: PaidBenchmarkPlan = {
      ...PLAN,
      pairs: [{ ...first, serving: true, missing: btoa('\0'), cost: [0] }],
      counts: { reused: 3, covered: 0, shared: 0, exclusive: 0 },
      estimateMicrodollars: 0,
      maximumMicrodollars: 0,
    };
    seedRequest('completed');
    sqlite.prepare('UPDATE paid_benchmark_quotes SET plan = ?').run(JSON.stringify(pinOnly));
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_request_cases
          (request_id, engine_identity, model, variant, rep, case_id, status, covered_by_kilo,
            charged_microdollars, reason, updated_at)
        VALUES (?, 'engine-test', 'vendor/alpha', '', 0, 'case-a', 'reused', 0, 0, NULL, ?)`
      )
      .run(REQUEST_ID, AT);
    seedOutbox(`pins:${REQUEST_ID}`);

    // The ready evidence is gone, so the click's only effect cannot be applied.
    const summary = await drainPaidBillingOutbox(env(), { limit: 5, now: 0 });
    expect(summary).toEqual({ delivered: 0, retried: 0, abandoned: 1, pinned: 0 });
    const request = sqlite
      .prepare(
        `SELECT status, failure_reason, failure_retryable FROM paid_benchmark_requests
        WHERE id = ?`
      )
      .get(REQUEST_ID) as {
      status: string;
      failure_reason: string | null;
      failure_retryable: number;
    };
    // The console and the owner read this row, so the false success is withdrawn with fixed
    // user-facing copy and a retryable flag that points at a fresh estimate.
    expect(request).toEqual({
      status: 'failed',
      failure_reason: PAID_PIN_NOT_APPLIED_REASON,
      failure_retryable: 1,
    });
    expect(pins).toHaveLength(0);
    expect(billing).toHaveLength(0);
    // No work, charge or automatic re-estimate follows from the report.
    const runs = sqlite
      .prepare(
        "SELECT COUNT(*) AS count FROM benchmark_case_runs WHERE status IN ('queued','running')"
      )
      .get() as { count: number };
    expect(runs.count).toBe(0);
    const modelRequests = sqlite
      .prepare('SELECT COUNT(*) AS count FROM paid_model_requests')
      .get() as { count: number };
    expect(modelRequests.count).toBe(0);
    // The quote stays unconsumed for a retried confirmation, and no new one is created.
    const quotes = sqlite.prepare('SELECT COUNT(*) AS count FROM paid_benchmark_quotes').get() as {
      count: number;
    };
    expect(quotes.count).toBe(1);
  });

  it('leaves a completed mixed request alone when only its pin bookkeeping is lost', async () => {
    // A mixed plan really did measure and charge, so a refused pin is bookkeeping, not a failed
    // request: the row must keep reporting completion.
    seedRequest('completed');
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_request_cases
          (request_id, engine_identity, model, variant, rep, case_id, status, covered_by_kilo,
            charged_microdollars, reason, updated_at)
        VALUES (?, 'engine-test', 'vendor/alpha', '', 0, 'case-a', 'done', 0, 20000, NULL, ?)`
      )
      .run(REQUEST_ID, AT);
    seedReadyProfile('vendor/alpha', 'run-ready');
    seedOutbox(`pins:${REQUEST_ID}`);
    const summary = await drainPaidBillingOutbox(env(), {
      limit: 5,
      fetchImpl: refusedPins('pool_changed'),
      now: 0,
    });
    expect(summary).toEqual({ delivered: 0, retried: 0, abandoned: 1, pinned: 0 });
    expect(
      sqlite
        .prepare('SELECT status, failure_reason FROM paid_benchmark_requests WHERE id = ?')
        .get(REQUEST_ID)
    ).toEqual({ status: 'completed', failure_reason: null });
  });

  it('keeps both effort variants of one target, publishing while either is ready', async () => {
    const first = PLAN.pairs[0];
    if (!first) throw new Error('fixture plan lost its pair');
    // Two effort variants of the same model: a map keyed by model would keep only one, so a
    // ready high variant could be lost behind a still-finalizing low one (or the reverse).
    const twoVariants: PaidBenchmarkPlan = {
      ...PLAN,
      pairs: [
        { ...first, serving: true, missing: btoa('\0'), cost: [0] },
        { ...first, variant: 'high', serving: true, missing: btoa('\0'), cost: [0] },
      ],
    };
    seedRequest('completed');
    sqlite.prepare('UPDATE paid_benchmark_quotes SET plan = ?').run(JSON.stringify(twoVariants));
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_request_cases
          (request_id, engine_identity, model, variant, rep, case_id, status, covered_by_kilo,
            charged_microdollars, updated_at)
        VALUES (?, 'engine-test', 'vendor/alpha', '', 0, 'case-a', 'reused', 0, 0, ?)`
      )
      .run(REQUEST_ID, AT);
    // The default variant is ready; the high variant is mid-finalization. A target is decided
    // once, so the ready variant pins it whether or not the other is still in flight.
    seedReadyProfile('vendor/alpha', 'run-default', '');
    seedRun('run-high', 'running');
    seedRunningProfile('vendor/alpha', 'run-high', 'high');
    const request = await readPaidBenchmarkRequest(db, REQUEST_ID);
    if (!request) throw new Error('request missing');

    // The ready variant publishes the alias; the pending variant must not clobber it, and an
    // already-publishable target is not held open by its other variant.
    expect(await publishPaidPoolPins(env(), request)).toEqual({ outcome: 'delivered', applied: 1 });
    expect(pins).toHaveLength(1);
    expect(CustomRouterPoolPinsRequestSchema.parse(pins[0]).aliases).toEqual([
      { model: '~vendor/latest', target: 'vendor/alpha' },
    ]);
  });

  it('keeps custom-router readiness fingerprint, table assembly and status aligned for unranked ready rows', async () => {
    invalidateCustomRouterCatalogCache();
    const route = 'implementation/code_generation';
    const currentEngine = computeEngineIdentity('decider', 'efficient');
    const oldEngine = 'efficient:v0:old';
    const config: BenchmarkConfig = {
      router: 'efficient',
      accuracyNoiseBand: 0.05,
      classifierModels: ['typesafe/jev-1.13'],
      deciderModels: [{ id: 'vendor/alpha' }],
      minAccuracy: 0.7,
      productionTokenProfile: null,
      switchHorizonTurns: null,
      benchmarkUserId: null,
      benchmarkOrgId: null,
      updatedAt: null,
      updatedBy: null,
    };
    const context: CustomRouterBenchmarkContext = {
      ownerType: 'user',
      ownerId: 'owner-1',
      baseRouter: 'efficient',
      entries: [{ kind: 'gateway', model: 'vendor/alpha' }],
      clientEvalEntryKeys: [],
    };
    const source = {
      catalogEnv: { KILO_WEB_API_BASE_URL: 'https://example.test' },
      fetchImpl: async () =>
        Response.json({
          data: [{ id: 'vendor/alpha', pricing: { prompt: '0.000001', completion: '0.000002' } }],
        }),
      now: new Date('2026-10-16T12:00:00.000Z'),
    };
    const insertSummary = (runId: string, accuracy: number) =>
      sqlite
        .prepare(
          `INSERT INTO model_summaries (run_id, model, variant, route_key, accuracy, avg_cost_usd,
            avg_latency_ms, p50_latency_ms, cases, errors, p95_latency_ms, timeouts)
           VALUES (?, 'vendor/alpha', '', ?, ?, 0.001, 800, 800, 20, 0, 900, 0)`
        )
        .run(runId, route, accuracy);

    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles (router, model, variant, engine_identity, repetitions,
          status, run_id, requested_at, updated_at, completed_at, platform_requested, user_requested)
         VALUES ('efficient', 'vendor/alpha', '', ?, 3, 'ready', 'run-old', '2026-10-01',
           '2026-10-01', '2026-10-01', 0, 1)`
      )
      .run(oldEngine);
    insertSummary('run-old', 0.95);

    const before = await computeCustomRouterReadinessVersion(db, config, context, source);
    const rankedBefore = await assembleCustomRouterTable(db, config, context, source);
    expect(rankedBefore.table?.routes[route]).toEqual([
      expect.objectContaining({ model: 'vendor/alpha', accuracy: 0.95, stale: true }),
    ]);

    // A current-engine ready row with a NULL or empty run_id is not serving evidence: fingerprint,
    // table assembly and status must all ignore it and keep serving the older stale measurement.
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles (router, model, variant, engine_identity, repetitions,
          status, run_id, requested_at, updated_at, completed_at, platform_requested, user_requested)
         VALUES ('efficient', 'vendor/alpha', '', ?, 3, 'ready', NULL, '2026-10-02',
           '2026-10-02', '2026-10-02', 0, 1)`
      )
      .run(currentEngine);
    expect(await computeCustomRouterReadinessVersion(db, config, context, source)).toBe(before);
    expect(
      (await assembleCustomRouterTable(db, config, context, source)).table?.routes[route]
    ).toEqual([expect.objectContaining({ model: 'vendor/alpha', accuracy: 0.95, stale: true })]);
    expect(
      (await lookupCustomRouterStatuses(db, config, context, source)).entries[0]?.variants[0]
        ?.status
    ).toBe('stale');

    sqlite
      .prepare(`UPDATE benchmark_profiles SET run_id = '' WHERE engine_identity = ?`)
      .run(currentEngine);
    expect(await computeCustomRouterReadinessVersion(db, config, context, source)).toBe(before);
    expect(
      (await assembleCustomRouterTable(db, config, context, source)).table?.routes[route]
    ).toEqual([expect.objectContaining({ model: 'vendor/alpha', accuracy: 0.95, stale: true })]);
    expect(
      (await lookupCustomRouterStatuses(db, config, context, source)).entries[0]?.variants[0]
        ?.status
    ).toBe('stale');

    // Once the current-engine ready row names a measuring run, both fingerprint and table advance.
    insertSummary('run-current', 0.98);
    sqlite
      .prepare(`UPDATE benchmark_profiles SET run_id = 'run-current' WHERE engine_identity = ?`)
      .run(currentEngine);
    expect(await computeCustomRouterReadinessVersion(db, config, context, source)).not.toBe(before);
    const rankedAfter = await assembleCustomRouterTable(db, config, context, source);
    expect(rankedAfter.table?.routes[route]).toEqual([
      expect.objectContaining({ model: 'vendor/alpha', accuracy: 0.98 }),
    ]);
    expect(rankedAfter.table?.routes[route]?.[0]?.stale).toBeFalsy();
    expect(
      (await lookupCustomRouterStatuses(db, config, context, source)).entries[0]?.variants[0]
        ?.status
    ).toBe('ready');
    invalidateCustomRouterCatalogCache();
  });
});

describe('paid pool-pin telemetry', () => {
  const MISSING_REQUEST_ID = '44444444-4444-4444-8444-444444444444';

  function captureWarnings(): {
    events: Record<string, unknown>[];
    restore: () => void;
  } {
    const events: Record<string, unknown>[] = [];
    const spy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      for (const arg of args) {
        if (typeof arg !== 'string') continue;
        try {
          const parsed: unknown = JSON.parse(arg);
          if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed))
            events.push(parsed as Record<string, unknown>);
        } catch {
          // Non-JSON warnings are not structured telemetry.
        }
      }
    });
    return { events, restore: () => spy.mockRestore() };
  }

  function drainWithTrace(
    options: {
      fetchImpl?: typeof fetch;
      envOverride?: PaidBillingEnv;
      now?: number;
    } = {}
  ): Promise<Awaited<ReturnType<typeof drainPaidBillingOutbox>>> {
    return runWithTraceContext(parseInboundHeaders({ traceparent: TRACEPARENT }), () =>
      drainPaidBillingOutbox(options.envOverride ?? env(), {
        limit: 5,
        ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
        now: options.now ?? 0,
      })
    );
  }

  function lastError(id = `pins:${REQUEST_ID}`): string | null {
    const row = sqlite
      .prepare('SELECT last_error FROM paid_benchmark_billing_outbox WHERE id = ?')
      .get(id) as { last_error: string | null };
    return row.last_error;
  }

  function eventsNamed(events: Record<string, unknown>[], name: string): Record<string, unknown>[] {
    return events.filter(event => event.event === name);
  }

  it('emits no structured warning for a clean delivery', async () => {
    seedDeliverablePinIntent();
    const { events, restore } = captureWarnings();
    try {
      const summary = await drainWithTrace();
      expect(summary).toEqual({ delivered: 1, retried: 0, abandoned: 0, pinned: 1 });
      expect(events).toEqual([]);
    } finally {
      restore();
    }
  });

  it.each([
    {
      name: 'fetch_failed',
      fetchImpl: (async () => {
        throw new Error('network down');
      }) as typeof fetch,
      expected: { reason: 'fetch_failed', aliasCount: 1, error: 'network down' },
      stored: 'network down',
    },
    {
      name: 'http_error',
      fetchImpl: (async () => new Response('unavailable', { status: 503 })) as typeof fetch,
      expected: { reason: 'http_error', aliasCount: 1, status: 503 },
      stored: 'pool pins HTTP 503',
    },
    {
      name: 'invalid_json',
      fetchImpl: (async () =>
        new Response('{not-json', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch,
      expected: { reason: 'invalid_json', aliasCount: 1 },
      stored: 'pool pins response shape is invalid',
    },
    {
      name: 'stream_failure',
      fetchImpl: (async () =>
        ({
          ok: true,
          status: 200,
          json: async () => {
            throw new TypeError('stream aborted');
          },
        }) as unknown as Response) as typeof fetch,
      expected: { reason: 'fetch_failed', aliasCount: 1, error: 'stream aborted' },
      stored: 'pool pins response shape is invalid',
    },
    {
      name: 'invalid_response',
      fetchImpl: (async () => json({ routerId: ROUTER_ID })) as typeof fetch,
      expected: { reason: 'invalid_response', aliasCount: 1 },
      stored: 'pool pins response shape is invalid',
    },
  ])(
    'emits a bounded delivery failure event for $name with the trace id',
    async ({ fetchImpl, expected, stored }) => {
      seedDeliverablePinIntent();
      const { events, restore } = captureWarnings();
      try {
        const summary = await drainWithTrace({ fetchImpl, now: 1_000 });
        expect(summary.retried).toBe(1);
        const failures = eventsNamed(events, 'benchmark_paid_pool_pins_delivery_failed');
        expect(failures).toEqual([
          {
            event: 'benchmark_paid_pool_pins_delivery_failed',
            ...expected,
            traceId: TRACE_ID,
          },
        ]);
        expect(JSON.stringify(failures)).not.toContain('~vendor/latest');
        expect(JSON.stringify(failures)).not.toContain('vendor/alpha');
        expect(eventsNamed(events, 'benchmark_paid_billing_outbox_drained')).toContainEqual({
          event: 'benchmark_paid_billing_outbox_drained',
          delivered: 0,
          retried: 1,
          abandoned: 0,
          pinned: 0,
          traceId: TRACE_ID,
        });
        expect(lastError()).toBe(stored);
      } finally {
        restore();
      }
    }
  );

  it('emits a credential_unavailable event with the closed credential reason', async () => {
    seedDeliverablePinIntent();
    const { events, restore } = captureWarnings();
    try {
      const summary = await drainWithTrace({
        envOverride: { ...env(), STS_ENVIRONMENT: 'production', STS: undefined },
        now: 1_000,
      });
      expect(summary.retried).toBe(1);
      expect(eventsNamed(events, 'benchmark_paid_pool_pins_delivery_failed')).toEqual([
        {
          event: 'benchmark_paid_pool_pins_delivery_failed',
          reason: 'credential_unavailable',
          aliasCount: 1,
          credentialReason: 'sts_binding_missing',
          traceId: TRACE_ID,
        },
      ]);
      expect(lastError()).toBe('pool pins credential sts_binding_missing');
    } finally {
      restore();
    }
  });

  it.each([
    {
      name: 'request_missing',
      reason: 'request_missing',
      stored: 'benchmark request row is missing',
      setup: () => seedOutbox(`pins:${MISSING_REQUEST_ID}`, MISSING_REQUEST_ID),
      fetchImpl: undefined,
    },
    {
      name: 'quote_missing',
      reason: 'quote_missing',
      stored: 'quote_missing',
      fetchImpl: undefined,
      setup: () => {
        seedRequest('completed');
        sqlite
          .prepare('UPDATE paid_benchmark_requests SET quote_id = ? WHERE id = ?')
          .run('55555555-5555-4555-8555-555555555555', REQUEST_ID);
        seedOutbox(`pins:${REQUEST_ID}`);
      },
    },
    {
      name: 'plan_invalid',
      reason: 'plan_invalid',
      stored: 'plan_invalid',
      fetchImpl: undefined,
      setup: () => {
        seedRequest('completed');
        sqlite
          .prepare('UPDATE paid_benchmark_quotes SET plan = ? WHERE id = ?')
          .run('{bad', QUOTE_ID);
        seedOutbox(`pins:${REQUEST_ID}`);
      },
    },
    {
      name: 'no_usable_targets',
      reason: 'no_usable_targets',
      stored: 'no_usable_targets',
      fetchImpl: undefined,
      setup: () => {
        seedRequest('completed');
        seedOutbox(`pins:${REQUEST_ID}`);
      },
    },
    {
      name: 'serving_evidence_gone',
      reason: 'serving_evidence_gone',
      stored: 'serving_evidence_gone',
      fetchImpl: undefined,
      setup: () => {
        seedRequest('completed');
        sqlite
          .prepare(
            `INSERT INTO paid_benchmark_request_cases
              (request_id, engine_identity, model, variant, rep, case_id, status, covered_by_kilo,
                charged_microdollars, reason, updated_at)
              VALUES (?, 'engine-test', 'vendor/alpha', '', 0, 'case-a', 'done', 0, 20000, NULL, ?)`
          )
          .run(REQUEST_ID, AT);
        seedOutbox(`pins:${REQUEST_ID}`);
      },
    },
    {
      name: 'pins_payload_invalid',
      reason: 'pins_payload_invalid',
      stored: 'pins_payload_invalid',
      fetchImpl: undefined,
      setup: () => {
        seedDeliverablePinIntent();
        sqlite
          .prepare('UPDATE paid_benchmark_requests SET pool_version = ? WHERE id = ?')
          .run('', REQUEST_ID);
      },
    },
    {
      name: 'pool_changed',
      reason: 'pool_changed',
      stored: 'pool_changed',
      setup: () => seedDeliverablePinIntent(),
      fetchImpl: refusedPins('pool_changed'),
    },
  ])(
    'emits a bounded abandonment event for $name and preserves the stored last_error',
    async ({ reason, stored, setup, fetchImpl }) => {
      setup();
      const { events, restore } = captureWarnings();
      try {
        const summary = await drainWithTrace({ fetchImpl });
        expect(summary).toMatchObject({ abandoned: 1, retried: 0 });
        expect(eventsNamed(events, 'benchmark_paid_pool_pins_delivery_failed')).toEqual([]);
        expect(eventsNamed(events, 'benchmark_paid_pool_pins_abandoned')).toEqual([
          {
            event: 'benchmark_paid_pool_pins_abandoned',
            reason,
            pinOnly: false,
            applied: 0,
            attempts: 1,
            traceId: TRACE_ID,
          },
        ]);
        expect(eventsNamed(events, 'benchmark_paid_billing_outbox_drained')).toContainEqual({
          event: 'benchmark_paid_billing_outbox_drained',
          delivered: 0,
          retried: 0,
          abandoned: 1,
          pinned: 0,
          traceId: TRACE_ID,
        });
        expect(
          lastError(
            reason === 'request_missing' ? `pins:${MISSING_REQUEST_ID}` : `pins:${REQUEST_ID}`
          )
        ).toBe(stored);
      } finally {
        restore();
      }
    }
  );

  it('validates and logs skippedReason for pin_not_adopted, never the dynamic alias', async () => {
    seedDeliverablePinIntent();
    const { events, restore } = captureWarnings();
    try {
      await drainWithTrace({ fetchImpl: refusedPins('entry_missing') });
      const abandonedEvents = eventsNamed(events, 'benchmark_paid_pool_pins_abandoned');
      expect(abandonedEvents).toEqual([
        {
          event: 'benchmark_paid_pool_pins_abandoned',
          reason: 'pin_not_adopted',
          skippedReason: 'entry_missing',
          pinOnly: false,
          applied: 0,
          attempts: 1,
          traceId: TRACE_ID,
        },
      ]);
      expect(JSON.stringify(abandonedEvents)).not.toContain('~vendor/latest');
      expect(JSON.stringify(abandonedEvents)).not.toContain('vendor/alpha');
      expect(lastError()).toBe('pin_not_adopted:entry_missing');
    } finally {
      restore();
    }
  });

  it('strips the dynamic alias from pin_delivery_unaccounted log reasons only', async () => {
    const first = PLAN.pairs[0];
    if (!first) throw new Error('fixture plan lost its pair');
    const twoAlias: PaidBenchmarkPlan = {
      ...PLAN,
      pairs: [first],
      aliases: [
        { model: '~vendor/latest', target: 'vendor/alpha' },
        { model: '~vendor/other', target: 'vendor/alpha' },
      ],
    };
    seedRequest('completed');
    sqlite
      .prepare('UPDATE paid_benchmark_quotes SET plan = ? WHERE id = ?')
      .run(JSON.stringify(twoAlias), QUOTE_ID);
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_request_cases
          (request_id, engine_identity, model, variant, rep, case_id, status, covered_by_kilo,
            charged_microdollars, reason, updated_at)
          VALUES (?, 'engine-test', 'vendor/alpha', '', 0, 'case-a', 'done', 0, 20000, NULL, ?)`
      )
      .run(REQUEST_ID, AT);
    seedReadyProfile('vendor/alpha', 'run-ready');
    seedOutbox(`pins:${REQUEST_ID}`);
    const partial = (async () =>
      json({
        routerId: ROUTER_ID,
        poolUnchanged: true,
        applied: [{ model: '~vendor/latest', target: 'vendor/alpha', pinnedAt: AT }],
        skipped: [],
      })) as typeof fetch;
    const { events, restore } = captureWarnings();
    try {
      const summary = await drainWithTrace({ fetchImpl: partial });
      expect(summary).toEqual({ delivered: 0, retried: 0, abandoned: 1, pinned: 1 });
      const abandonedEvents = eventsNamed(events, 'benchmark_paid_pool_pins_abandoned');
      expect(abandonedEvents).toEqual([
        {
          event: 'benchmark_paid_pool_pins_abandoned',
          reason: 'pin_delivery_unaccounted',
          pinOnly: false,
          applied: 1,
          attempts: 1,
          traceId: TRACE_ID,
        },
      ]);
      expect(JSON.stringify(abandonedEvents)).not.toContain('~vendor/other');
      expect(JSON.stringify(abandonedEvents)).not.toContain('~vendor/latest');
      expect(JSON.stringify(abandonedEvents)).not.toContain('vendor/alpha');
      expect(lastError()).toBe('pin_delivery_unaccounted:~vendor/other');
    } finally {
      restore();
    }
  });

  it('strips the dynamic target from pin_target_withdrawn log reasons only', async () => {
    const first = PLAN.pairs[0];
    if (!first) throw new Error('fixture plan lost its pair');
    const mixed: PaidBenchmarkPlan = {
      ...PLAN,
      pairs: [
        { ...first, serving: true, missing: btoa('\0'), cost: [0] },
        {
          model: 'vendor/beta',
          variant: '',
          serving: false,
          missing: btoa('\0'),
          covered: btoa('\0'),
          cost: [0],
        },
      ],
      aliases: [
        { model: '~vendor/latest', target: 'vendor/alpha' },
        { model: '~vendor/other', target: 'vendor/beta' },
      ],
    };
    seedRequest('completed');
    sqlite
      .prepare('UPDATE paid_benchmark_quotes SET plan = ? WHERE id = ?')
      .run(JSON.stringify(mixed), QUOTE_ID);
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_request_cases
          (request_id, engine_identity, model, variant, rep, case_id, status, covered_by_kilo,
            charged_microdollars, updated_at)
          VALUES (?, 'engine-test', 'vendor/alpha', '', 0, 'case-a', 'reused', 0, 0, ?),
                 (?, 'engine-test', 'vendor/beta', '', 0, 'case-a', 'reused', 0, 0, ?)`
      )
      .run(REQUEST_ID, AT, REQUEST_ID, AT);
    seedReadyProfile('vendor/alpha', 'run-alpha');
    seedReadyProfile('vendor/beta', null);
    sqlite
      .prepare("UPDATE benchmark_profiles SET status = 'pending' WHERE model = 'vendor/beta'")
      .run();
    seedOutbox(`pins:${REQUEST_ID}`);
    const { events, restore } = captureWarnings();
    try {
      const summary = await drainWithTrace();
      expect(summary).toEqual({ delivered: 0, retried: 0, abandoned: 1, pinned: 1 });
      const abandonedEvents = eventsNamed(events, 'benchmark_paid_pool_pins_abandoned');
      expect(abandonedEvents).toEqual([
        {
          event: 'benchmark_paid_pool_pins_abandoned',
          reason: 'pin_target_withdrawn',
          pinOnly: false,
          applied: 1,
          attempts: 1,
          traceId: TRACE_ID,
        },
      ]);
      expect(JSON.stringify(abandonedEvents)).not.toContain('vendor/beta');
      expect(JSON.stringify(abandonedEvents)).not.toContain('~vendor/latest');
      expect(lastError()).toBe('pin_target_withdrawn:vendor/beta');
    } finally {
      restore();
    }
  });

  it('maps an exhausted finalization wait to serving_evidence_pending_no_progress', async () => {
    const first = PLAN.pairs[0];
    if (!first) throw new Error('fixture plan lost its pair');
    const pinOnly: PaidBenchmarkPlan = {
      ...PLAN,
      pairs: [{ ...first, serving: true, missing: btoa('\0'), cost: [0] }],
      counts: { reused: 3, covered: 0, shared: 0, exclusive: 0 },
      estimateMicrodollars: 0,
      maximumMicrodollars: 0,
    };
    seedRequest('completed');
    sqlite
      .prepare('UPDATE paid_benchmark_quotes SET plan = ? WHERE id = ?')
      .run(JSON.stringify(pinOnly), QUOTE_ID);
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_request_cases
          (request_id, engine_identity, model, variant, rep, case_id, status, covered_by_kilo,
            charged_microdollars, reason, updated_at)
          VALUES (?, 'engine-test', 'vendor/alpha', '', 0, 'case-a', 'reused', 0, 0, NULL, ?)`
      )
      .run(REQUEST_ID, AT);
    seedRun('run-live', 'running');
    seedRunningProfile('vendor/alpha', 'run-live');
    seedOutbox(`pins:${REQUEST_ID}`);
    sqlite
      .prepare(
        `UPDATE paid_benchmark_billing_outbox
        SET attempts = 48, last_error = 'serving_evidence_pending', available_at = 0 WHERE id = ?`
      )
      .run(`pins:${REQUEST_ID}`);
    const { events, restore } = captureWarnings();
    try {
      const summary = await drainWithTrace();
      expect(summary).toEqual({ delivered: 0, retried: 0, abandoned: 1, pinned: 0 });
      expect(eventsNamed(events, 'benchmark_paid_pool_pins_abandoned')).toEqual([
        {
          event: 'benchmark_paid_pool_pins_abandoned',
          reason: 'serving_evidence_pending_no_progress',
          pinOnly: true,
          applied: 0,
          attempts: 49,
          traceId: TRACE_ID,
        },
      ]);
      expect(lastError()).toBe('serving_evidence_pending:no_progress');
    } finally {
      restore();
    }
  });

  it('emits the abandonment event once when concurrent drains close the same intent', async () => {
    seedDeliverablePinIntent();
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls += 1;
      if (calls === 2) release();
      await gate;
      if (!requestUrl(input).includes('/api/internal/auto-routing/pool-pins'))
        throw new Error('unexpected url');
      const parsed = CustomRouterPoolPinsRequestSchema.parse(
        typeof init?.body === 'string' ? JSON.parse(init.body) : null
      );
      return json({
        routerId: parsed.routerId,
        poolUnchanged: true,
        applied: [],
        skipped: parsed.aliases.map(alias => ({ model: alias.model, reason: 'link_applies' })),
      });
    }) as typeof fetch;
    const { events, restore } = captureWarnings();
    try {
      const summaries = await Promise.all([
        drainWithTrace({ fetchImpl, now: 1_000 }),
        drainWithTrace({ fetchImpl, now: 1_000 }),
      ]);
      expect(summaries.map(summary => summary.abandoned)).toEqual([1, 1]);
      expect(eventsNamed(events, 'benchmark_paid_pool_pins_abandoned')).toHaveLength(1);
      expect(lastError()).toBe('pin_not_adopted:link_applies');
    } finally {
      restore();
    }
  });
});
