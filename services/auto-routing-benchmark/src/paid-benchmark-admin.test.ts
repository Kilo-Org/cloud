/**
 * Admin console reads over the paid-request tables against real SQLite: the shapes the
 * console renders (requester, spend, per-case counts, payer split) and the pause control
 * must match what the store actually wrote.
 */
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { applyBenchmarkMigrations, sqliteD1 } from '../test/sqlite-d1';
import type { PaidBillingEnv } from './paid-billing';
import {
  admitPaidModelRequestStatements,
  paidCoveragePairsCteSql,
  paidModelRequestOutcome,
  readPaidBenchmarkProgress,
  selectPaidModelRequestPayerStatements,
  type PaidCaseKey,
} from './paid-case-store';
import {
  listPaidBenchmarkAdminRequests,
  pausePaidBenchmarkAdminRequest,
  readPaidBenchmarkAdminProgress,
} from './paid-benchmark-admin';

const ENGINE = 'engine-admin-test';
const REQUEST = '11111111-1111-4111-8111-111111111111';
const QUOTE = '33333333-3333-4333-8333-333333333333';
const ROUTER_ID = '22222222-2222-4222-8222-222222222222';

let sqlite: DatabaseSync;
let db: D1Database;

function insertRequest(
  overrides: Partial<{
    id: string;
    ownerType: 'user' | 'organization';
    ownerId: string;
    status: 'preparing' | 'active' | 'paused' | 'completed' | 'failed';
    charged: number;
    pauseReason: 'no_funds' | 'owner' | null;
    router: string;
    routerId: string;
    updatedAt: string;
  }> = {}
) {
  const id = overrides.id ?? REQUEST;
  const at = overrides.updatedAt ?? '2026-11-20T12:00:00.000Z';
  sqlite
    .prepare(
      `INSERT INTO paid_benchmark_requests (
        id, owner_type, owner_id, organization_id, router, router_id, pool_version,
        engine_identity, status, quote_id, estimate_microdollars, maximum_microdollars,
        charged_microdollars, pause_reason, actor_user_id, context, created_at, updated_at
      ) VALUES (?, ?, ?, NULL, ?, ?, 'pool-1', ?, ?, ?, 1000000, 1200000, ?, ?,
        'actor-1', '{"ownerType":"user","ownerId":"u1","baseRouter":"efficient","entries":[],"clientEvalEntryKeys":[]}',
        ?, ?)`
    )
    .run(
      id,
      overrides.ownerType ?? 'user',
      overrides.ownerId ?? 'u1',
      overrides.router ?? 'efficient',
      overrides.routerId ?? ROUTER_ID,
      ENGINE,
      overrides.status ?? 'active',
      QUOTE,
      overrides.charged ?? 0,
      overrides.pauseReason ?? null,
      at,
      at
    );
}

function insertCase(
  requestId: string,
  caseId: string,
  status: string,
  options: { covered?: number; charged?: number; generation?: number } = {}
) {
  sqlite
    .prepare(
      `INSERT INTO paid_benchmark_request_cases (
        request_id, engine_identity, model, variant, rep, case_id, status, generation,
        covered_by_kilo, charged_microdollars, reason, updated_at
      ) VALUES (?, ?, 'openai/gpt-test', '', 0, ?, ?, ?, ?, ?, NULL, '2026-11-20T12:00:00.000Z')`
    )
    .run(
      requestId,
      ENGINE,
      caseId,
      status,
      options.generation ?? 1,
      options.covered ?? 0,
      options.charged ?? 0
    );
  // A staged case always has its case run: the store cannot write a covered receipt
  // without one, and the admin reads align Kilo cover to the run's current generation.
  sqlite
    .prepare(
      `INSERT INTO benchmark_case_runs (
        engine_identity, model, variant, rep, case_id, status, generation, platform_covered,
        result_usable, created_at, updated_at
      ) VALUES (?, 'openai/gpt-test', '', 0, ?, 'running', ?, ?, 0, ?, ?)
      ON CONFLICT DO NOTHING`
    )
    .run(
      ENGINE,
      caseId,
      options.generation ?? 1,
      options.covered ?? 0,
      '2026-11-20T12:00:00.000Z',
      '2026-11-20T12:00:00.000Z'
    );
}

/** One native model request: the one-time assignment of one case run to one account. */
function insertModelRequest(
  modelRequestId: string,
  caseId: string,
  options: {
    ownerType?: 'user' | 'organization';
    ownerId?: string;
    platformCovered?: boolean;
    state?: 'selecting' | 'admitted' | 'refused' | 'completed';
    /** The pool request that pays this call; defaults to the fixture's main request. */
    requestId?: string;
  } = {}
) {
  sqlite
    .prepare(
      `INSERT INTO paid_model_requests (
        id, engine_identity, model, variant, rep, case_id, generation, pool_request_id,
        state, assignment_id, owner_type, owner_id, platform_covered, reason, created_at,
        updated_at
      ) VALUES (?, ?, 'openai/gpt-test', '', 0, ?, 1, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`
    )
    .run(
      modelRequestId,
      ENGINE,
      caseId,
      options.platformCovered ? null : (options.requestId ?? REQUEST),
      options.state ?? 'completed',
      options.ownerId ? `assignment-${modelRequestId}` : null,
      options.platformCovered ? null : (options.ownerType ?? 'user'),
      options.platformCovered ? null : (options.ownerId ?? 'u1'),
      options.platformCovered ? 1 : 0,
      '2026-11-20T12:00:00.000Z',
      '2026-11-20T12:00:00.000Z'
    );
}

/** A refused candidate: the auditable detach reason another account was tried. */
function insertRefusedAttempt(
  modelRequestId: string,
  assignmentId: string,
  options: { ownerId?: string; ownerType?: 'user' | 'organization'; reason?: string } = {}
) {
  sqlite
    .prepare(
      `INSERT INTO paid_model_request_attempts (
        model_request_id, assignment_id, owner_type, owner_id, pool_request_id, status,
        reason, ordinal, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'refused', ?, 0, ?, ?)`
    )
    .run(
      modelRequestId,
      assignmentId,
      options.ownerType ?? 'user',
      options.ownerId ?? 'u9',
      REQUEST,
      options.reason ?? 'insufficient_balance',
      '2026-11-20T12:00:00.000Z',
      '2026-11-20T12:00:00.000Z'
    );
}

/** One accepted native usage receipt, the row native billing wrote for a model request. */
function insertUsage(
  usageId: string,
  modelRequestId: string,
  caseId: string,
  options: {
    microdollars: number;
    platformCovered?: boolean;
    ownerType?: 'user' | 'organization';
    ownerId?: string;
    requestId?: string;
  }
) {
  sqlite
    .prepare(
      `INSERT INTO paid_attempt_usage (
        usage_id, model_request_id, request_id, engine_identity, model, variant, rep,
        case_id, generation, owner_type, owner_id, microdollars, platform_covered, created_at
      ) VALUES (?, ?, ?, ?, 'openai/gpt-test', '', 0, ?, 1, ?, ?, ?, ?, '2026-11-20T12:00:00.000Z')`
    )
    .run(
      usageId,
      modelRequestId,
      options.requestId ?? REQUEST,
      ENGINE,
      caseId,
      options.ownerType ?? 'user',
      options.ownerId ?? 'u1',
      options.microdollars,
      options.platformCovered ? 1 : 0
    );
}

beforeEach(() => {
  sqlite = new DatabaseSync(':memory:');
  applyBenchmarkMigrations(sqlite);
  db = sqliteD1(sqlite);
});

async function readAdminRequest(id: string) {
  const listed = await listPaidBenchmarkAdminRequests(db, { router: 'efficient' });
  return listed.requests.find(request => request.id === id);
}

describe('admin request reads', () => {
  it('reports billed model requests, spend and the payer split from usage receipts', async () => {
    insertRequest();
    insertCase(REQUEST, 'case-1', 'done');
    insertCase(REQUEST, 'case-2', 'reused');
    insertCase(REQUEST, 'case-3', 'running', { covered: 1 });
    // Two model requests billed to the owner, one accepted by a second concurrent payer,
    // one Kilo covered after it joined, and one carried by a payer that later lost funds.
    insertModelRequest('model-request-1', 'case-1', { ownerId: 'u1' });
    insertModelRequest('model-request-2', 'case-3', { ownerId: 'u1' });
    insertModelRequest('model-request-3', 'case-1', { ownerId: 'u2' });
    insertModelRequest('model-request-4', 'case-3', { platformCovered: true, state: 'completed' });
    insertModelRequest('model-request-5', 'case-2', { ownerId: 'u9' });
    // A later candidate on the same model request was refused for no funds: the reason an
    // admin sees next to the spend u9 already carried on that request.
    insertRefusedAttempt('model-request-5', 'assignment-refused-1', {
      ownerId: 'u9',
      reason: 'insufficient_balance',
    });
    insertUsage('usage-1', 'model-request-1', 'case-1', { microdollars: 400 });
    insertUsage('usage-2', 'model-request-2', 'case-3', { microdollars: 100 });
    insertUsage('usage-3', 'model-request-3', 'case-1', {
      microdollars: 600,
      ownerId: 'u2',
    });
    insertUsage('usage-4', 'model-request-4', 'case-3', {
      microdollars: 250,
      platformCovered: true,
    });
    insertUsage('usage-5', 'model-request-5', 'case-2', { microdollars: 50, ownerId: 'u9' });

    const listed = await listPaidBenchmarkAdminRequests(db, { router: 'efficient' });
    expect(listed.requests).toHaveLength(1);
    const [request] = listed.requests;
    expect(request.requester).toEqual({
      kind: 'user',
      ownerId: 'u1',
      actorUserId: 'actor-1',
      ownerLabel: null,
    });
    expect(request.counts).toEqual({
      queued: 0,
      running: 1,
      reused: 1,
      done: 1,
      failed: 0,
      paused: 0,
    });
    expect(request.maximumMicrodollars).toBe(1_200_000);
    expect(request.poolName).toBeNull();
    // Spend counts every non-platform receipt of the request; Kilo's cover is reported apart.
    expect(request.billedModelRequests).toBe(4);
    expect(request.chargedMicrodollars).toBe(1_150);
    expect(request.kiloCoveredModelRequests).toBe(1);
    expect(request.kiloCoveredMicrodollars).toBe(250);
    expect(request.pauseReason).toBeNull();
    // Payer rows name billed requests, not cases, and a detached payer keeps its reason.
    expect(request.payers).toEqual(
      expect.arrayContaining([
        {
          kind: 'user',
          ownerId: 'u1',
          billedModelRequests: 2,
          chargedMicrodollars: 500,
          detachReason: null,
          ownerLabel: null,
        },
        {
          kind: 'user',
          ownerId: 'u2',
          billedModelRequests: 1,
          chargedMicrodollars: 600,
          detachReason: null,
          ownerLabel: null,
        },
        {
          kind: 'user',
          ownerId: 'u9',
          billedModelRequests: 1,
          chargedMicrodollars: 50,
          detachReason: 'insufficient_balance',
          ownerLabel: null,
        },
        { kind: 'platform', kiloCoveredModelRequests: 1, kiloCoveredMicrodollars: 250 },
      ])
    );
    expect(request.payers).toHaveLength(4);
  });

  it('keeps pre-join owner charges when Kilo covers the rest of the case', async () => {
    // A request paused because a payer lost funds: the owner keeps every charge billed
    // before Kilo joined, and only the covered receipt is reported as Kilo's.
    insertRequest({ status: 'paused', pauseReason: 'no_funds' });
    insertCase(REQUEST, 'case-1', 'paused', { covered: 1 });
    insertModelRequest('model-request-1', 'case-1', { ownerId: 'u1' });
    insertModelRequest('model-request-2', 'case-1', { platformCovered: true, state: 'completed' });
    insertUsage('usage-1', 'model-request-1', 'case-1', { microdollars: 900 });
    insertUsage('usage-2', 'model-request-2', 'case-1', {
      microdollars: 300,
      platformCovered: true,
    });

    const listed = await listPaidBenchmarkAdminRequests(db, { router: 'efficient' });
    const [request] = listed.requests;
    expect(request.status).toBe('paused');
    expect(request.pauseReason).toBe('no_funds');
    // The pre-join charge stays with its owner; the covered receipt does not erase it.
    expect(request.chargedMicrodollars).toBe(900);
    expect(request.billedModelRequests).toBe(1);
    expect(request.kiloCoveredModelRequests).toBe(1);
    expect(request.kiloCoveredMicrodollars).toBe(300);
    expect(request.payers).toEqual(
      expect.arrayContaining([
        {
          kind: 'user',
          ownerId: 'u1',
          billedModelRequests: 1,
          chargedMicrodollars: 900,
          detachReason: null,
          ownerLabel: null,
        },
        { kind: 'platform', kiloCoveredModelRequests: 1, kiloCoveredMicrodollars: 300 },
      ])
    );
  });

  it('scopes a shared case to each payer and reports Kilo cover apart', async () => {
    // Three requests: A and B share one case, C is unrelated and must stay untouched. A
    // pays for its own call BEFORE Kilo joins the case, then Kilo covers a later call. The
    // admin row for a sharer must show its own user debit exactly once, and Kilo's cover as
    // a separate platform row that never enters `chargedMicrodollars`.
    insertRequest();
    insertRequest({ id: 'request-b', ownerId: 'u2', routerId: 'router-2' });
    insertRequest({ id: 'request-c', ownerId: 'u3', routerId: 'router-3' });
    insertCase(REQUEST, 'case-shared', 'running');
    insertCase('request-b', 'case-shared', 'running');
    insertCase('request-c', 'case-other', 'done');
    // Pre-join user calls: A owns one on the shared case, B one on the same case, and C
    // bills an unrelated case it does not share with anyone.
    insertModelRequest('model-request-a', 'case-shared', { ownerId: 'u1' });
    insertModelRequest('model-request-b', 'case-shared', {
      ownerId: 'u2',
      requestId: 'request-b',
    });
    insertModelRequest('model-request-c', 'case-other', {
      ownerId: 'u3',
      requestId: 'request-c',
    });
    insertUsage('usage-a', 'model-request-a', 'case-shared', {
      microdollars: 400,
      ownerId: 'u1',
    });
    insertUsage('usage-b', 'model-request-b', 'case-shared', {
      microdollars: 70,
      ownerId: 'u2',
      requestId: 'request-b',
    });
    insertUsage('usage-c', 'model-request-c', 'case-other', {
      microdollars: 900,
      ownerId: 'u3',
      requestId: 'request-c',
    });
    // Post-join: Kilo covered two calls of the SHARED case. A covered receipt carries no
    // paying pool request, so it is found by the exact case key, not by `request_id`.
    insertModelRequest('model-request-cov1', 'case-shared', {
      platformCovered: true,
      state: 'completed',
    });
    insertModelRequest('model-request-cov2', 'case-shared', {
      platformCovered: true,
      state: 'completed',
    });
    insertUsage('usage-cov1', 'model-request-cov1', 'case-shared', {
      microdollars: 250,
      platformCovered: true,
      requestId: '',
    });
    insertUsage('usage-cov2', 'model-request-cov2', 'case-shared', {
      microdollars: 150,
      platformCovered: true,
      requestId: '',
    });
    // A third covered call on the UNRELATED case must not leak onto a sharer.
    insertModelRequest('model-request-cov3', 'case-other', {
      platformCovered: true,
      state: 'completed',
    });
    insertUsage('usage-cov3', 'model-request-cov3', 'case-other', {
      microdollars: 1_000,
      platformCovered: true,
      requestId: '',
    });

    const listed = await listPaidBenchmarkAdminRequests(db, { router: 'efficient' });
    const a = listed.requests.find(entry => entry.id === REQUEST);
    const b = listed.requests.find(entry => entry.id === 'request-b');
    const c = listed.requests.find(entry => entry.id === 'request-c');
    if (!a || !b || !c) throw new Error('expected all three requests');

    // A: its own 400 once, plus the shared case's genuine Kilo cover (non-zero).
    expect(a.chargedMicrodollars).toBe(400);
    expect(a.billedModelRequests).toBe(1);
    expect(a.kiloCoveredModelRequests).toBe(2);
    expect(a.kiloCoveredMicrodollars).toBe(400);
    expect(a.payers.filter(payer => payer.kind === 'user')).toHaveLength(1);
    expect(a.payers.find(payer => payer.kind === 'user')).toMatchObject({
      ownerId: 'u1',
      chargedMicrodollars: 400,
    });
    // The platform row is the request-level Kilo cover, reported apart from the charge.
    expect(a.payers.find(payer => payer.kind === 'platform')).toMatchObject({
      kiloCoveredModelRequests: 2,
      kiloCoveredMicrodollars: 400,
    });

    // B: its own 70 once, and the SAME shared cover visible from its side.
    expect(b.chargedMicrodollars).toBe(70);
    expect(b.billedModelRequests).toBe(1);
    expect(b.kiloCoveredModelRequests).toBe(2);
    expect(b.kiloCoveredMicrodollars).toBe(400);
    expect(b.payers.filter(payer => payer.kind === 'user')).toHaveLength(1);
    expect(b.payers.find(payer => payer.kind === 'user')).toMatchObject({
      ownerId: 'u2',
      chargedMicrodollars: 70,
    });

    // C: unrelated. Its own 900 only, and its own case's cover only (never the sharers').
    expect(c.chargedMicrodollars).toBe(900);
    expect(c.billedModelRequests).toBe(1);
    expect(c.kiloCoveredModelRequests).toBe(1);
    expect(c.kiloCoveredMicrodollars).toBe(1_000);
    expect(c.payers.find(payer => payer.kind === 'user')).toMatchObject({
      ownerId: 'u3',
      chargedMicrodollars: 900,
    });
    expect(c.payers.find(payer => payer.kind === 'platform')).toMatchObject({
      kiloCoveredModelRequests: 1,
      kiloCoveredMicrodollars: 1_000,
    });

    // The single-request progress read agrees with the list read.
    for (const expected of [a, b, c]) {
      const progress = await readPaidBenchmarkAdminProgress(db, { requestId: expected.id });
      expect(progress.request).toEqual(expected);
    }
  });

  it('reports no Kilo cover for a case whose only result was reused', async () => {
    // A reused row is a historical result, not live coverage: the owner progress reader
    // excludes it, and the admin reads must agree so a settled case never shows as covered.
    insertRequest();
    insertCase(REQUEST, 'case-shared', 'reused');
    insertModelRequest('model-request-cov', 'case-shared', {
      platformCovered: true,
      state: 'completed',
    });
    insertUsage('usage-cov', 'model-request-cov', 'case-shared', {
      microdollars: 250,
      platformCovered: true,
      requestId: '',
    });

    const request = await readAdminRequest(REQUEST);
    expect(request?.kiloCoveredModelRequests).toBe(0);
    expect(request?.kiloCoveredMicrodollars).toBe(0);
    expect(request?.chargedMicrodollars).toBe(0);
  });

  it('shared coverage CTE returns the same live pairs for single and listed filters', async () => {
    insertRequest();
    insertRequest({ id: 'request-b', ownerId: 'u2', routerId: 'router-2' });
    insertCase(REQUEST, 'case-live', 'running', { covered: 1 });
    insertCase(REQUEST, 'case-reused', 'reused');
    insertCase('request-b', 'case-live', 'done', { covered: 1 });
    insertModelRequest('model-request-cov', 'case-live', {
      platformCovered: true,
      state: 'completed',
    });
    insertUsage('usage-cov', 'model-request-cov', 'case-live', {
      microdollars: 250,
      platformCovered: true,
      requestId: '',
    });

    const pairs = async (filter: string, ...params: string[]) =>
      (
        await db
          .prepare(
            `${paidCoveragePairsCteSql(filter)}
            SELECT request_id, engine_identity, model, variant
            FROM covered_pairs
            ORDER BY request_id`
          )
          .bind(...params)
          .all<{ request_id: string; engine_identity: string; model: string; variant: string }>()
      ).results;
    expect(await pairs('r.id = ?1', REQUEST)).toEqual([
      { request_id: REQUEST, engine_identity: ENGINE, model: 'openai/gpt-test', variant: '' },
    ]);
    expect(await pairs('r.id IN (?1, ?2)', REQUEST, 'request-b')).toEqual([
      { request_id: REQUEST, engine_identity: ENGINE, model: 'openai/gpt-test', variant: '' },
      {
        request_id: 'request-b',
        engine_identity: ENGINE,
        model: 'openai/gpt-test',
        variant: '',
      },
    ]);
  });

  it('ties a detach reason to the request that was refused, not the later winner', async () => {
    // A model request was first tried for request-b (refused for no funds) and only then
    // won by u1 for the main request. The trail must stay with request-b, where the payer
    // set shrank; the main request keeps its accepted payer only.
    insertRequest();
    insertRequest({ id: 'request-b', ownerId: 'u2', routerId: 'router-2' });
    insertCase(REQUEST, 'case-shared', 'done');
    insertCase('request-b', 'case-shared', 'done');
    insertModelRequest('model-request-won', 'case-shared', { ownerId: 'u1' });
    insertUsage('usage-won', 'model-request-won', 'case-shared', { microdollars: 400 });
    sqlite
      .prepare(
        `INSERT INTO paid_model_request_attempts (
          model_request_id, assignment_id, owner_type, owner_id, pool_request_id, status,
          reason, ordinal, created_at, updated_at
        ) VALUES ('model-request-won', 'assignment-refused', 'user', 'u2', 'request-b',
          'refused', 'insufficient_balance', 0, ?, ?)`
      )
      .run('2026-11-20T12:00:00.000Z', '2026-11-20T12:00:00.000Z');

    const a = await readAdminRequest(REQUEST);
    const b = await readAdminRequest('request-b');
    // The winner's request shows no detach trail: nothing of its own was refused.
    expect(a?.payers).toEqual([
      expect.objectContaining({ kind: 'user', ownerId: 'u1', chargedMicrodollars: 400 }),
    ]);
    // The refused request carries the reason though it billed nothing.
    expect(b?.payers).toEqual([
      expect.objectContaining({
        kind: 'user',
        ownerId: 'u2',
        chargedMicrodollars: 0,
        detachReason: 'insufficient_balance',
      }),
    ]);
    expect(b?.chargedMicrodollars).toBe(0);
  });

  it("never reports a reclaimed generation's Kilo cover on the newer user generation", async () => {
    // The exact edge: Kilo covered generation 1 and its admitted call was billed to Kilo,
    // then the slot was paused and RECLAIMED as generation 2, which a user request now
    // pays exclusively. Generation 1's covered receipt must not appear as cover (or spend)
    // on the request paying generation 2.
    insertRequest();
    // The run is currently on generation 2 and is no longer platform covered.
    insertCase(REQUEST, 'case-shared', 'running', { generation: 2 });
    // Generation 1: a Kilo-covered receipt (no paying request).
    insertModelRequest('model-request-old', 'case-shared', {
      platformCovered: true,
      state: 'completed',
    });
    sqlite
      .prepare(`UPDATE paid_model_requests SET generation = 1 WHERE id = 'model-request-old'`)
      .run();
    insertUsage('usage-old', 'model-request-old', 'case-shared', {
      microdollars: 500,
      platformCovered: true,
      requestId: '',
    });
    sqlite
      .prepare(`UPDATE paid_attempt_usage SET generation = 1 WHERE usage_id = 'usage-old'`)
      .run();
    // Generation 2: this request's own billed call on the same slot.
    insertModelRequest('model-request-new', 'case-shared', { ownerId: 'u1', requestId: REQUEST });
    sqlite
      .prepare(`UPDATE paid_model_requests SET generation = 2 WHERE id = 'model-request-new'`)
      .run();
    insertUsage('usage-new', 'model-request-new', 'case-shared', {
      microdollars: 120,
      ownerId: 'u1',
      requestId: REQUEST,
    });
    sqlite
      .prepare(`UPDATE paid_attempt_usage SET generation = 2 WHERE usage_id = 'usage-new'`)
      .run();

    const request = await readAdminRequest(REQUEST);
    // Only its own generation-2 charge; the cancelled generation's Kilo spend is not cover.
    expect(request?.chargedMicrodollars).toBe(120);
    expect(request?.billedModelRequests).toBe(1);
    expect(request?.kiloCoveredModelRequests).toBe(0);
    expect(request?.kiloCoveredMicrodollars).toBe(0);
    expect(request?.payers.map(payer => payer.kind)).toEqual(['user']);
  });

  it('keeps an earlier user refusal visible after the same request reselects platform', async () => {
    // A model request was refused for u2 while trying request-b, then the SAME row was
    // reselected as platform-covered. Scoping the trail by `m.platform_covered = 0` would
    // erase that earlier detachment; the refusal's own signed account scope is valid
    // evidence and must still show on request-b at zero charge.
    insertRequest();
    insertRequest({ id: 'request-b', ownerId: 'u2', routerId: 'router-2' });
    insertCase(REQUEST, 'case-shared', 'done');
    insertCase('request-b', 'case-shared', 'running');
    insertModelRequest('model-request-flip', 'case-shared', {
      platformCovered: true,
      state: 'admitted',
    });
    sqlite
      .prepare(
        `INSERT INTO paid_model_request_attempts (
          model_request_id, assignment_id, owner_type, owner_id, pool_request_id, status,
          reason, ordinal, created_at, updated_at
        ) VALUES ('model-request-flip', 'assignment-refused', 'user', 'u2', 'request-b',
          'refused', 'insufficient_balance', 0, ?, ?)`
      )
      .run('2026-11-20T12:00:00.000Z', '2026-11-20T12:00:00.000Z');
    const b = await readAdminRequest('request-b');
    // The earlier detachment is the only payer evidence for b, and it bills nothing.
    expect(b?.payers).toEqual([
      expect.objectContaining({
        kind: 'user',
        ownerId: 'u2',
        chargedMicrodollars: 0,
        detachReason: 'insufficient_balance',
      }),
    ]);
    expect(b?.chargedMicrodollars).toBe(0);
  });

  it("never reports a reclaimed generation's Kilo cover on the old paused request", async () => {
    // The exact reclaim shape: A's row joined generation 1 and paused there; the run moved
    // on and generation 3 is Kilo covered. The old request must not show that cover, while
    // the request that joined generation 3 must.
    insertRequest();
    insertRequest({ id: 'request-b', ownerId: 'u2', routerId: 'router-2' });
    insertCase(REQUEST, 'case-shared', 'paused', { generation: 1 });
    insertCase('request-b', 'case-shared', 'running', { generation: 3, covered: 1 });
    insertModelRequest('model-request-cov', 'case-shared', {
      platformCovered: true,
      state: 'completed',
    });
    sqlite
      .prepare(`UPDATE paid_model_requests SET generation = 3 WHERE id = 'model-request-cov'`)
      .run();
    insertUsage('usage-cov', 'model-request-cov', 'case-shared', {
      microdollars: 90,
      platformCovered: true,
      requestId: '',
    });
    sqlite
      .prepare(`UPDATE paid_attempt_usage SET generation = 3 WHERE usage_id = 'usage-cov'`)
      .run();

    const a = await readAdminRequest(REQUEST);
    const b = await readAdminRequest('request-b');
    expect(a?.kiloCoveredModelRequests).toBe(0);
    expect(a?.kiloCoveredMicrodollars).toBe(0);
    expect(a?.chargedMicrodollars).toBe(0);
    expect(a?.payers).toEqual([]);
    expect(b?.kiloCoveredModelRequests).toBe(1);
    expect(b?.kiloCoveredMicrodollars).toBe(90);
    expect(b?.chargedMicrodollars).toBe(0);
  });

  it('never reports a receipt for a generation the request did not join', async () => {
    // Mirror guard: the receipt belongs to generation 1 and this request joined 2, so the
    // per-generation join excludes it even though the case key matches exactly.
    insertRequest();
    insertCase(REQUEST, 'case-shared', 'running', { generation: 2 });
    insertModelRequest('model-request-cov', 'case-shared', {
      platformCovered: true,
      state: 'completed',
    });
    sqlite
      .prepare(`UPDATE paid_model_requests SET generation = 1 WHERE id = 'model-request-cov'`)
      .run();
    insertUsage('usage-cov', 'model-request-cov', 'case-shared', {
      microdollars: 90,
      platformCovered: true,
      requestId: '',
    });
    sqlite
      .prepare(`UPDATE paid_attempt_usage SET generation = 1 WHERE usage_id = 'usage-cov'`)
      .run();

    const request = await readAdminRequest(REQUEST);
    expect(request?.kiloCoveredModelRequests).toBe(0);
    expect(request?.kiloCoveredMicrodollars).toBe(0);
    // The list read agrees.
    const listed = await listPaidBenchmarkAdminRequests(db, { router: 'efficient' });
    expect(listed.requests[0]?.kiloCoveredModelRequests).toBe(0);
    // The owner progress read agrees too.
    const progress = await readPaidBenchmarkProgress(db, { requestId: REQUEST });
    if (progress.status === 'empty') throw new Error('expected progress');
    expect(progress.kiloCoveredModelRequests).toBe(0);
    expect(progress.kiloCoveredMicrodollars).toBe(0);
  });

  it('reports the cover a request shares on the generation it joined', async () => {
    // Positive control for the same join: both rows joined generation 2 and the cover is
    // for generation 2, so both see it (mid-run join and first-staged cases).
    insertRequest();
    insertRequest({ id: 'request-b', ownerId: 'u2', routerId: 'router-2' });
    insertCase(REQUEST, 'case-shared', 'running', { generation: 2, covered: 1 });
    insertCase('request-b', 'case-shared', 'queued', { generation: 2, covered: 1 });
    insertModelRequest('model-request-cov', 'case-shared', {
      platformCovered: true,
      state: 'completed',
    });
    sqlite
      .prepare(`UPDATE paid_model_requests SET generation = 2 WHERE id = 'model-request-cov'`)
      .run();
    insertUsage('usage-cov', 'model-request-cov', 'case-shared', {
      microdollars: 90,
      platformCovered: true,
      requestId: '',
    });
    sqlite
      .prepare(`UPDATE paid_attempt_usage SET generation = 2 WHERE usage_id = 'usage-cov'`)
      .run();

    for (const id of [REQUEST, 'request-b']) {
      const request = await readAdminRequest(id);
      expect(request?.kiloCoveredModelRequests).toBe(1);
      expect(request?.kiloCoveredMicrodollars).toBe(90);
      expect(request?.chargedMicrodollars).toBe(0);
    }
  });

  it('maps an organization owner to the shared org kind', async () => {
    insertRequest({ ownerType: 'organization', ownerId: 'org-7' });
    const listed = await listPaidBenchmarkAdminRequests(db, { router: 'efficient' });
    expect(listed.requests[0].requester).toMatchObject({ kind: 'org', ownerId: 'org-7' });
  });

  it('filters by router and status and pages newest first by keyset', async () => {
    // One live request per saved pool is a unique constraint, so each row of the page is a
    // different pool; the paging reader keys on updated_at, not on pool identity.
    insertRequest({
      id: 'aaaaaaaa-1111-4111-8111-111111111111',
      routerId: 'aaaaaaaa-0000-4000-8000-000000000001',
      updatedAt: '2026-11-20T10:00:00.000Z',
    });
    insertRequest({
      id: 'bbbbbbbb-2222-4222-8222-222222222222',
      routerId: 'bbbbbbbb-0000-4000-8000-000000000002',
      updatedAt: '2026-11-20T11:00:00.000Z',
    });
    insertRequest({
      id: 'cccccccc-3333-4333-8333-333333333333',
      routerId: 'cccccccc-0000-4000-8000-000000000003',
      updatedAt: '2026-11-20T12:00:00.000Z',
      status: 'paused',
    });
    insertRequest({
      id: 'dddddddd-4444-4444-8444-444444444444',
      routerId: 'dddddddd-0000-4000-8000-000000000004',
      updatedAt: '2026-11-20T13:00:00.000Z',
      router: 'frontier',
    });

    const first = await listPaidBenchmarkAdminRequests(db, { router: 'efficient', limit: 2 });
    expect(first.requests.map(request => request.id)).toEqual([
      'cccccccc-3333-4333-8333-333333333333',
      'bbbbbbbb-2222-4222-8222-222222222222',
    ]);
    expect(first.nextCursor).not.toBeNull();

    const second = await listPaidBenchmarkAdminRequests(db, {
      router: 'efficient',
      limit: 2,
      cursor: first.nextCursor ?? undefined,
    });
    expect(second.requests.map(request => request.id)).toEqual([
      'aaaaaaaa-1111-4111-8111-111111111111',
    ]);
    expect(second.nextCursor).toBeNull();

    const paused = await listPaidBenchmarkAdminRequests(db, {
      router: 'efficient',
      statuses: ['paused'],
    });
    expect(paused.requests.map(request => request.id)).toEqual([
      'cccccccc-3333-4333-8333-333333333333',
    ]);
  });

  it('bounds the default list page to 10 requests and pages the remainder by cursor', async () => {
    for (let i = 1; i <= 11; i++) {
      const hex = i.toString(16).padStart(2, '0');
      insertRequest({
        id: `111111${hex}-1111-4111-8111-111111111111`,
        routerId: `222222${hex}-2222-4222-8222-222222222222`,
        status: 'paused',
        updatedAt: `2026-11-20T10:${String(i).padStart(2, '0')}:00.000Z`,
      });
    }

    const first = await listPaidBenchmarkAdminRequests(db, { router: 'efficient' });
    expect(first.requests).toHaveLength(10);
    expect(first.nextCursor).not.toBeNull();

    const second = await listPaidBenchmarkAdminRequests(db, {
      router: 'efficient',
      cursor: first.nextCursor ?? undefined,
    });
    expect(second.requests).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
  });

  it('aggregates Kilo cover across multiple models, variants, and engine identities while handling empty requests', async () => {
    insertRequest({ id: REQUEST, routerId: ROUTER_ID, status: 'paused' });
    insertRequest({
      id: 'request-empty',
      routerId: 'router-empty',
      status: 'paused',
      updatedAt: '2026-11-20T11:00:00.000Z',
    });

    const pairs = [
      { engine: ENGINE, model: 'anthropic/claude', variant: 'high', caseId: 'c1', spend: 110 },
      { engine: ENGINE, model: 'anthropic/claude', variant: 'low', caseId: 'c2', spend: 220 },
      { engine: ENGINE, model: 'openai/gpt-test', variant: '', caseId: 'c3', spend: 330 },
      { engine: 'engine-other', model: 'z/model', variant: 'fast', caseId: 'c4', spend: 440 },
    ] as const;

    for (const [idx, entry] of pairs.entries()) {
      sqlite
        .prepare(
          `INSERT INTO paid_benchmark_request_cases (
            request_id, engine_identity, model, variant, rep, case_id, status, generation,
            covered_by_kilo, charged_microdollars, reason, updated_at
          ) VALUES (?, ?, ?, ?, 0, ?, 'done', 1, 1, 0, NULL, '2026-11-20T12:00:00.000Z')`
        )
        .run(REQUEST, entry.engine, entry.model, entry.variant, entry.caseId);
      sqlite
        .prepare(
          `INSERT INTO paid_attempt_usage (
            usage_id, model_request_id, request_id, engine_identity, model, variant, rep,
            case_id, generation, owner_type, owner_id, microdollars, platform_covered, created_at
          ) VALUES (?, ?, '', ?, ?, ?, 0, ?, 1, 'organization', 'platform-org', ?, 1, '2026-11-20T12:00:00.000Z')`
        )
        .run(
          `usage-multi-${idx}`,
          `mr-multi-${idx}`,
          entry.engine,
          entry.model,
          entry.variant,
          entry.caseId,
          entry.spend
        );
    }

    const listed = await listPaidBenchmarkAdminRequests(db, { router: 'efficient' });
    const main = listed.requests.find(entry => entry.id === REQUEST);
    const empty = listed.requests.find(entry => entry.id === 'request-empty');
    expect(main?.kiloCoveredModelRequests).toBe(4);
    expect(main?.kiloCoveredMicrodollars).toBe(1100);
    expect(empty?.kiloCoveredModelRequests).toBe(0);
    expect(empty?.kiloCoveredMicrodollars).toBe(0);

    expect((await readPaidBenchmarkAdminProgress(db, { requestId: REQUEST })).request).toEqual(
      main
    );
  });

  it('rejects a cursor that is not this reader’s keyset', async () => {
    await expect(
      listPaidBenchmarkAdminRequests(db, { router: 'efficient', cursor: 'not-a-cursor' })
    ).rejects.toThrow(/cursor/);
  });
});

describe('admin progress', () => {
  it('serves the request row with one page of case detail', async () => {
    insertRequest();
    insertCase(REQUEST, 'case-1', 'done');
    insertCase(REQUEST, 'case-2', 'failed');

    insertModelRequest('model-request-1', 'case-1', { ownerId: 'u1' });
    insertUsage('usage-1', 'model-request-1', 'case-1', { microdollars: 700 });

    const progress = await readPaidBenchmarkAdminProgress(db, { requestId: REQUEST, limit: 1 });
    expect(progress.status).toBe('active');
    expect(progress.request?.id).toBe(REQUEST);
    expect(progress.cases).toHaveLength(1);
    expect(progress.cases[0]).toMatchObject({
      caseId: 'case-1',
      billedModelRequests: 1,
      chargedMicrodollars: 700,
    });
    expect(progress.nextCursor).not.toBeNull();

    const next = await readPaidBenchmarkAdminProgress(db, {
      requestId: REQUEST,
      limit: 1,
      cursor: progress.nextCursor ?? undefined,
    });
    expect(next.cases).toHaveLength(1);
    expect(next.nextCursor).toBeNull();
  });

  it('returns the empty state for an unknown request', async () => {
    const progress = await readPaidBenchmarkAdminProgress(db, {
      requestId: '99999999-9999-4999-8999-999999999999',
    });
    expect(progress).toEqual({ status: 'empty', request: null, cases: [], nextCursor: null });
  });

  it('derives live running and terminal case status and reason from canonical runs', async () => {
    insertRequest();
    insertCase(REQUEST, 'case-1', 'queued');
    sqlite
      .prepare(
        `UPDATE benchmark_case_runs SET status = 'running'
        WHERE engine_identity = ? AND case_id = 'case-1'`
      )
      .run(ENGINE);

    const listed = await listPaidBenchmarkAdminRequests(db, { router: 'efficient' });
    const [request] = listed.requests;
    expect(request.counts).toEqual({
      queued: 0,
      running: 1,
      reused: 0,
      done: 0,
      failed: 0,
      paused: 0,
    });
    const running = await readPaidBenchmarkAdminProgress(db, { requestId: REQUEST });
    expect(running.cases[0]).toMatchObject({ caseId: 'case-1', status: 'running' });

    sqlite
      .prepare(
        `UPDATE benchmark_case_runs
        SET status = 'settled', result_usable = 0, failure_reason = 'no result'
        WHERE engine_identity = ? AND case_id = 'case-1'`
      )
      .run(ENGINE);
    const failed = await readPaidBenchmarkAdminProgress(db, { requestId: REQUEST });
    expect(failed.request?.counts).toEqual({
      queued: 0,
      running: 0,
      reused: 0,
      done: 0,
      failed: 1,
      paused: 0,
    });
    expect(failed.cases[0]).toMatchObject({
      caseId: 'case-1',
      status: 'failed',
      reason: 'no result',
    });
  });

  it('keeps a cancelled canonical failure failed and a closed request on its recorded counts', async () => {
    insertRequest();
    insertCase(REQUEST, 'case-1', 'failed');
    sqlite
      .prepare(
        `UPDATE benchmark_case_runs
        SET status = 'cancelled', failure_reason = 'per-case limit'
        WHERE engine_identity = ? AND case_id = 'case-1'`
      )
      .run(ENGINE);
    sqlite
      .prepare(
        `UPDATE paid_benchmark_request_cases SET reason = 'per-case limit'
        WHERE request_id = ? AND case_id = 'case-1'`
      )
      .run(REQUEST);
    const failed = await readPaidBenchmarkAdminProgress(db, { requestId: REQUEST });
    expect(failed.request?.counts).toMatchObject({ failed: 1, paused: 0 });
    expect(failed.cases[0]).toMatchObject({ status: 'failed', reason: 'per-case limit' });

    insertRequest({
      id: '99999999-9999-4999-8999-999999999999',
      status: 'completed',
      routerId: 'router-closed',
      updatedAt: '2026-11-21T12:00:00.000Z',
    });
    insertCase('99999999-9999-4999-8999-999999999999', 'case-1', 'queued');
    const listed = await listPaidBenchmarkAdminRequests(db, { router: 'efficient' });
    const closed = listed.requests.find(
      entry => entry.id === '99999999-9999-4999-8999-999999999999'
    );
    expect(closed?.counts).toMatchObject({ queued: 1, running: 0 });
  });

  it('ignores drifted denormalized spend columns when reporting admin progress', async () => {
    insertRequest({ charged: 99_999 });
    insertCase(REQUEST, 'case-1', 'done', { charged: 88_888 });
    insertModelRequest('model-request-1', 'case-1', { ownerId: 'u1' });
    insertUsage('usage-1', 'model-request-1', 'case-1', { microdollars: 700 });

    expect((await readAdminRequest(REQUEST))?.chargedMicrodollars).toBe(700);
    const progress = await readPaidBenchmarkAdminProgress(db, { requestId: REQUEST });
    expect(progress.request?.chargedMicrodollars).toBe(700);
    expect(progress.cases[0]?.chargedMicrodollars).toBe(700);
  });

  it('reads the whole admin progress in one D1 batch of six statements', async () => {
    insertRequest({ status: 'paused', pauseReason: 'no_funds' });
    insertCase(REQUEST, 'case-1', 'paused', { covered: 1 });
    insertCase(REQUEST, 'case-2', 'done');
    sqlite
      .prepare(`UPDATE paid_benchmark_request_cases SET reason = ? WHERE case_id = ?`)
      .run('no_funds', 'case-1');
    sqlite
      .prepare(`UPDATE paid_benchmark_request_cases SET reason = ? WHERE case_id = ?`)
      .run('serving_reuse', 'case-2');
    insertModelRequest('model-request-1', 'case-1', { ownerId: 'u1' });
    insertModelRequest('model-request-2', 'case-1', {
      platformCovered: true,
      state: 'completed',
    });
    insertModelRequest('model-request-3', 'case-2', { ownerId: 'u1' });
    insertRefusedAttempt('model-request-3', 'assignment-refused-1', {
      ownerId: 'u9',
      reason: 'insufficient_balance',
    });
    insertUsage('usage-1', 'model-request-1', 'case-1', { microdollars: 500 });
    insertUsage('usage-2', 'model-request-2', 'case-1', {
      microdollars: 250,
      platformCovered: true,
      requestId: '',
    });
    insertUsage('usage-3', 'model-request-3', 'case-2', { microdollars: 700 });

    let roundTrips = 0;
    let prepared = 0;
    const base = sqliteD1(sqlite, () => {
      roundTrips += 1;
    });
    const counted = {
      prepare(sql: string) {
        prepared += 1;
        return base.prepare(sql);
      },
      batch(statements: D1PreparedStatement[]) {
        return base.batch(statements);
      },
      exec(sql: string) {
        return base.exec(sql);
      },
    } as unknown as D1Database;

    const first = await readPaidBenchmarkAdminProgress(counted, {
      requestId: REQUEST,
      limit: 1,
    });
    expect(roundTrips).toBe(1);
    expect(prepared).toBe(6);
    expect(first.status).toBe('paused');
    // Request-level totals cover the whole request regardless of the case page limit.
    expect(first.request).toMatchObject({
      id: REQUEST,
      status: 'paused',
      billedModelRequests: 2,
      chargedMicrodollars: 1200,
      kiloCoveredModelRequests: 1,
      kiloCoveredMicrodollars: 250,
      counts: { queued: 0, running: 0, reused: 0, done: 1, failed: 0, paused: 1 },
    });
    expect(first.request?.payers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'user',
          ownerId: 'u1',
          billedModelRequests: 2,
          chargedMicrodollars: 1200,
        }),
        expect.objectContaining({
          kind: 'platform',
          kiloCoveredModelRequests: 1,
          kiloCoveredMicrodollars: 250,
        }),
        expect.objectContaining({
          kind: 'user',
          ownerId: 'u9',
          billedModelRequests: 0,
          chargedMicrodollars: 0,
          detachReason: 'insufficient_balance',
        }),
      ])
    );
    expect(first.cases).toEqual([
      expect.objectContaining({
        caseId: 'case-1',
        status: 'paused',
        coveredByKilo: true,
        billedModelRequests: 1,
        chargedMicrodollars: 500,
        reason: 'no_funds',
      }),
    ]);
    expect(first.nextCursor).not.toBeNull();

    roundTrips = 0;
    prepared = 0;
    const second = await readPaidBenchmarkAdminProgress(counted, {
      requestId: REQUEST,
      limit: 1,
      cursor: first.nextCursor ?? undefined,
    });
    expect(roundTrips).toBe(1);
    expect(prepared).toBe(6);
    expect(second.request).toMatchObject({
      billedModelRequests: 2,
      chargedMicrodollars: 1200,
      kiloCoveredModelRequests: 1,
      kiloCoveredMicrodollars: 250,
    });
    expect(second.cases).toEqual([
      expect.objectContaining({
        caseId: 'case-2',
        coveredByKilo: false,
        billedModelRequests: 1,
        chargedMicrodollars: 700,
        reason: null,
      }),
    ]);
    expect(second.nextCursor).toBeNull();

    // A malformed cursor on an unknown request still answers empty, while a known request
    // rejects the cursor as a client error.
    await expect(
      readPaidBenchmarkAdminProgress(counted, {
        requestId: '99999999-9999-4999-8999-999999999999',
        cursor: 'not-a-cursor',
      })
    ).resolves.toEqual({ status: 'empty', request: null, cases: [], nextCursor: null });
    await expect(
      readPaidBenchmarkAdminProgress(counted, { requestId: REQUEST, cursor: 'not-a-cursor' })
    ).rejects.toThrow(/cursor/);
  });
});

/** A worker env whose only external call is the billing ledger, answered by the stub. */
function adminEnv(options: { cancelFetch?: (request: Request) => Promise<Response> } = {}) {
  const cancelFetch =
    options.cancelFetch ??
    (async () => Response.json({ cancelled: false, state: 'not_running' }, { status: 200 }));
  return {
    env: {
      BENCH_DB: db,
      KILO_WEB_API_BASE_URL: 'https://web.test',
      INTERNAL_API_SECRET_PROD: { get: async () => 'secret' },
      BENCH_RUNNER: {
        idFromName: (name: string) => name,
        get: () => ({ fetch: cancelFetch }),
      },
    } as unknown as PaidBillingEnv & Pick<Env, 'BENCH_RUNNER'>,
    fetchImpl: (async () =>
      new Response(
        JSON.stringify({
          applied: [],
          poolUnchanged: true,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )) as typeof fetch,
  };
}

const MODEL_REQUEST = '66666666-6666-4666-8666-666666666666';
const ASSIGNMENT = '77777777-7777-4777-8777-777777777777';
const USAGE = '88888888-8888-4888-8888-888888888888';
const PROJECT = '99999999-9999-4999-8999-999999999999';
const NEXT_MODEL_REQUEST = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const NEXT_ASSIGNMENT = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const NEXT_USAGE = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

function caseKey(): PaidCaseKey {
  return {
    engineIdentity: ENGINE,
    model: 'openai/gpt-test',
    variant: '',
    rep: 0,
    caseId: 'case-1',
  };
}

/**
 * The state the store exists in when a native call is being admitted: the request is
 * active, its approved quote carries the signed project, its case is staged and the case
 * run is running under an executor. Selection and admission run through the real
 * statements, so the pause test observes genuine in-flight work rather than a fixture.
 */
async function seedAdmittingCase() {
  insertRequest();
  insertCase(REQUEST, 'case-1', 'queued');
  sqlite
    .prepare(
      `INSERT INTO paid_benchmark_quotes (
        id, owner_type, owner_id, organization_id, router, router_id, pool_version,
        engine_identity, context, plan, estimate_microdollars, maximum_microdollars,
        plan_cases, expires_at, started_request_id, created_at, updated_at
      ) VALUES (?, 'user', 'u1', NULL, 'efficient', ?, 'pool-1', ?, '{}', ?, 1000000,
        1200000, 1, '2026-11-20T13:00:00.000Z', ?, ?, ?)`
    )
    .run(
      QUOTE,
      ROUTER_ID,
      ENGINE,
      JSON.stringify({ projectId: PROJECT }),
      REQUEST,
      '2026-11-20T12:00:00.000Z',
      '2026-11-20T12:00:00.000Z'
    );
  // The fixture's case run becomes the one this admission runs under, with the executor
  // the store's claim fence expects.
  sqlite
    .prepare(
      `UPDATE benchmark_case_runs
      SET status = 'running', executor_run_id = 'exec-1', executor_token = 'token-1',
        started_at = ?
      WHERE engine_identity = ? AND model = 'openai/gpt-test' AND variant = ''
        AND rep = 0 AND case_id = 'case-1'`
    )
    .run('2026-11-20T12:00:00.000Z', ENGINE);
  const selection = await db.batch(
    selectPaidModelRequestPayerStatements(db, {
      key: caseKey(),
      generation: 1,
      modelRequestId: MODEL_REQUEST,
      assignmentId: ASSIGNMENT,
      api: 'messages',
      executorUserId: 'benchmark-bot',
      usageId: USAGE,
    })
  );
  const verified = paidModelRequestOutcome(selection);
  if (!verified) throw new Error('expected a stored selection');
  await db.batch(
    admitPaidModelRequestStatements(db, {
      key: caseKey(),
      generation: 1,
      runId: 'exec-1',
      modelRequestId: MODEL_REQUEST,
      assignmentId: ASSIGNMENT,
      verified,
    })
  );
}

describe('admin pause', () => {
  it('pauses an active request: an admitted call stays attributed until its receipt', async () => {
    await seedAdmittingCase();
    const admitted = sqlite
      .prepare('SELECT state, owner_id FROM paid_model_requests WHERE id = ?')
      .get(MODEL_REQUEST) as { state: string; owner_id: string | null };
    expect(admitted).toEqual({ state: 'admitted', owner_id: 'u1' });
    const { env, fetchImpl } = adminEnv();

    const outcome = await pausePaidBenchmarkAdminRequest(env, REQUEST, { fetchImpl });

    expect(outcome).toBe('paused');
    const row = sqlite
      .prepare('SELECT status, paused_at, pause_reason FROM paid_benchmark_requests WHERE id = ?')
      .get(REQUEST) as { status: string; paused_at: string | null; pause_reason: string | null };
    expect(row.status).toBe('paused');
    expect(row.paused_at).not.toBeNull();
    expect(row.pause_reason).toBe('owner');
    // The in-flight call already reached the provider: it must stay attributable to the
    // account that admitted it until its native receipt lands, not be rewritten here.
    const stillAdmitted = sqlite
      .prepare('SELECT state, owner_id FROM paid_model_requests WHERE id = ?')
      .get(MODEL_REQUEST) as { state: string; owner_id: string | null };
    expect(stillAdmitted).toEqual({ state: 'admitted', owner_id: 'u1' });
  });

  it('fences a new admission after the pause and keeps the charge that landed', async () => {
    await seedAdmittingCase();
    const { env, fetchImpl } = adminEnv();
    await pausePaidBenchmarkAdminRequest(env, REQUEST, { fetchImpl });

    // A caller that selects again after the pause finds no running case: the selection
    // statements write no selection or refusal for a generation that is no longer live.
    const pausedSelection = await db.batch(
      selectPaidModelRequestPayerStatements(db, {
        key: caseKey(),
        generation: 1,
        modelRequestId: NEXT_MODEL_REQUEST,
        assignmentId: NEXT_ASSIGNMENT,
        api: 'messages',
        executorUserId: 'benchmark-bot',
        usageId: NEXT_USAGE,
      })
    );
    expect(paidModelRequestOutcome(pausedSelection)).toBeNull();
    expect(
      sqlite
        .prepare('SELECT state, reason, owner_id FROM paid_model_requests WHERE id = ?')
        .get(NEXT_MODEL_REQUEST)
    ).toBeUndefined();

    // The admitted call's receipt arrives after the pause; it is still this request's
    // spend, so the console reports it instead of dropping it.
    insertUsage('usage-1', MODEL_REQUEST, 'case-1', { microdollars: 700 });
    const afterPause = await readAdminRequest(REQUEST);
    expect(afterPause?.chargedMicrodollars).toBe(700);
    expect(afterPause?.billedModelRequests).toBe(1);
  });

  it('signals a running container immediately when pausing', async () => {
    await seedAdmittingCase();
    sqlite
      .prepare(
        `INSERT INTO benchmark_runs (
          id, kind, status, started_at, min_accuracy, switch_cost_factor, max_concurrency,
          engine_identity, repetitions, purpose, measurement_revision
        ) VALUES ('exec-1', 'decider', 'running', '2026-11-20T12:00:00.000Z', 0.7, 0.5, 4, ?, 1, 'user', 3)`
      )
      .run(ENGINE);
    sqlite
      .prepare(
        `INSERT INTO scheduler_chunks (
          id, run_id, model, variant, providers, rep, chunk, case_ids, status, token, slot,
          lease_until, available_at, attempts
        ) VALUES ('chunk-1', 'exec-1', 'openai/gpt-test', '', '[]', 0, 0, '["case-1"]',
          'active', 'token-1', 7, ?, 0, 0)`
      )
      .run(Date.now() + 600_000);
    const startedAt = Date.parse('2026-11-20T12:01:00.000Z');
    sqlite
      .prepare(
        `INSERT INTO scheduler_executions (
          run_id, model, variant, rep, case_id, token, started_at
        ) VALUES ('exec-1', 'openai/gpt-test', '', 0, 'case-1', 'token-1', ?)`
      )
      .run(startedAt);
    const cancelFetch = vi.fn(async (_request: Request) =>
      Response.json({ cancelled: true, state: 'killed' }, { status: 200 })
    );
    const { env, fetchImpl } = adminEnv({ cancelFetch });

    expect(await pausePaidBenchmarkAdminRequest(env, REQUEST, { fetchImpl })).toBe('paused');

    expect(cancelFetch).toHaveBeenCalledTimes(1);
    const request = cancelFetch.mock.calls[0]?.[0];
    if (!request) throw new Error('no cancel request');
    expect(request.method).toBe('POST');
    expect(request.url).toBe('http://container/cancel');
    expect(await request.json()).toEqual({
      execution: {
        runId: 'exec-1',
        model: 'openai/gpt-test',
        variant: '',
        rep: 0,
        caseId: 'case-1',
        token: 'token-1',
        attemptStartedAt: startedAt,
      },
    });
    expect(
      sqlite
        .prepare('SELECT status FROM paid_benchmark_cancellations WHERE case_id = ?')
        .get('case-1')
    ).toEqual({ status: 'delivered' });
  });

  it('is idempotent and refuses to pause a closed request', async () => {
    const { env, fetchImpl } = adminEnv();
    insertRequest();
    insertCase(REQUEST, 'case-1', 'queued');
    insertModelRequest('model-request-1', 'case-1', { ownerId: 'u1' });
    await pausePaidBenchmarkAdminRequest(env, REQUEST, { fetchImpl });

    expect(await pausePaidBenchmarkAdminRequest(env, REQUEST, { fetchImpl })).toBe(
      'already_paused'
    );
    insertRequest({
      id: 'aaaaaaaa-1111-4111-8111-111111111111',
      routerId: 'aaaaaaaa-0000-4000-8000-000000000001',
      status: 'completed',
    });
    expect(
      await pausePaidBenchmarkAdminRequest(env, 'aaaaaaaa-1111-4111-8111-111111111111', {
        fetchImpl,
      })
    ).toBe('not_active');
    expect(
      await pausePaidBenchmarkAdminRequest(env, '99999999-9999-4999-8999-999999999999', {
        fetchImpl,
      })
    ).toBe('not_found');
  });
});
