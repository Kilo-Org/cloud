/**
 * Adversarial SQLite suite for the paid case store.
 *
 * The store decides who may measure a model request and which account pays it, so these
 * tests run the real statements against real SQLite (the same migration set the Worker
 * applies) instead of stubs. Billing is just-in-time: usage arrives as a receipt keyed by
 * a native usage id and D1 never sends a charge.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyBenchmarkMigrations, sqliteD1 } from '../test/sqlite-d1';
import type { PaidCaseKey, PaidCaseRunRow, PaidCreditOwner } from './paid-case-store';
import {
  completePaidCaseStatements,
  deferPaidCancellation,
  listPendingPaidCancellations,
  markPaidCancellationDelivered,
  queuePaidCancellationIntentStatements,
} from './db';
import { PARKED_REQUESTED_AT } from './db-schema';
import {
  CASE_INFERENCE_MAX_REQUESTS,
  CASE_INFERENCE_MAX_SPEND_MICRODOLLARS,
  PAID_CASE_UNUSABLE_REASON,
  acceptPaidAttemptUsageStatements,
  activatePaidBenchmarkRequestStatements,
  advanceStagedSlotsStatement,
  admitPaidModelRequestStatements,
  cancelPaidCaseStatements,
  claimPaidBillingOutbox,
  claimPaidCaseStatements,
  completePaidBenchmarkRequestStatements,
  createPaidBenchmarkQuote,
  deleteExpiredPaidBenchmarkQuotes,
  drainPaidDisplayBackfill,
  enqueuePaidCaseBatchStatements,
  enqueuePaidCaseStatements,
  enqueuePaidPoolPinsStatement,
  failPaidBillingOutbox,
  failUnreconciledServingPairStatements,
  markPaidBillingOutboxDelivered,
  markPaidCasesReusedBatchStatements,
  paidCaseBudgetStatement,
  paidCaseClaimOutcome,
  paidCaseEnqueueOutcome,
  paidModelRequestAdmission,
  paidUnfundedStopOutcome,
  pausePaidUnfundedCaseStatements,
  paidModelRequestOutcome,
  PAID_CASE_BATCH_LIMIT,
  pausePaidBenchmarkRequestStatements,
  platformCoverageStatements,
  readActiveRequestLiveness,
  readActiveRequestLivenessBatch,
  readPaidBenchmarkProgress,
  readPaidBenchmarkRequest,
  readPaidCaseBudget,
  readPaidCasePayers,
  readPaidCaseRun,
  readPoolRequestActorUserId,
  readPaidModelRequest,
  refusePaidModelRequestStatements,
  releasePaidCaseGenerationStatements,
  selectPaidModelRequestPayerStatements,
  startPaidBenchmarkRequestStatements,
  syncPaidRequestCaseDisplayStatements,
  terminalizeCaseGenerationStatements,
} from './paid-case-store';

const ENGINE = 'engine-test';
const MODEL = 'openai/gpt-test';
const CASE = 'case-1';

const POOL_PROJECT_ID = 'Auto-routing benchmarks / user/pool/router-1';
const PLATFORM_PROJECT_ID = 'Auto-routing benchmarks / platform';
const UUID_1 = '11111111-1111-4111-8111-111111111111';
const UUID_2 = '22222222-2222-4222-8222-222222222222';
const UUID_3 = '33333333-3333-4333-8333-333333333333';
const ASSIGNMENT_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ASSIGNMENT_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const USAGE_1 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const USAGE_2 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

const alice: PaidCreditOwner = { ownerType: 'user', ownerId: 'alice' };
const bob: PaidCreditOwner = { ownerType: 'user', ownerId: 'bob' };
const acme: PaidCreditOwner = { ownerType: 'organization', ownerId: 'acme' };

function key(overrides: Partial<PaidCaseKey> = {}): PaidCaseKey {
  return {
    engineIdentity: ENGINE,
    model: MODEL,
    variant: '',
    rep: 0,
    caseId: CASE,
    ...overrides,
  };
}

function seedExecutedModelRequest(
  sqlite: DatabaseSync,
  input: { id?: string; generation: number; state?: string; caseKey?: PaidCaseKey }
): string {
  const id = input.id ?? crypto.randomUUID();
  const caseKey = input.caseKey ?? key();
  sqlite
    .prepare(
      `INSERT INTO paid_model_requests
        (id, engine_identity, model, variant, rep, case_id, generation, state, created_at,
          updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`
    )
    .run(
      id,
      caseKey.engineIdentity,
      caseKey.model,
      caseKey.variant,
      caseKey.rep,
      caseKey.caseId,
      input.generation,
      input.state ?? 'admitted'
    );
  return id;
}

function seedModelRequestUsage(
  sqlite: DatabaseSync,
  modelRequestId: string,
  microdollars: number,
  input: { generation: number; caseKey?: PaidCaseKey }
): void {
  const caseKey = input.caseKey ?? key();
  sqlite
    .prepare(
      `INSERT INTO paid_attempt_usage
        (usage_id, model_request_id, request_id, engine_identity, model, variant, rep, case_id,
          generation, owner_type, owner_id, microdollars, platform_covered, created_at)
      VALUES (?, ?, '', ?, ?, ?, ?, ?, ?, 'user', 'alice', ?, 0,
        '2026-01-01T00:00:00.000Z')`
    )
    .run(
      crypto.randomUUID(),
      modelRequestId,
      caseKey.engineIdentity,
      caseKey.model,
      caseKey.variant,
      caseKey.rep,
      caseKey.caseId,
      input.generation,
      microdollars
    );
}

type BatchResult = { results: Record<string, unknown>[]; meta: { changes: number } };

function lastRow<T>(results: unknown[]): T | null {
  const last = results[results.length - 1] as BatchResult;
  return (last.results[0] as T | undefined) ?? null;
}

function outbox(sqlite: DatabaseSync) {
  return sqlite.prepare(`SELECT * FROM paid_benchmark_billing_outbox ORDER BY seq`).all() as Array<
    Record<string, unknown>
  >;
}

function usageOf(sqlite: DatabaseSync) {
  return sqlite.prepare(`SELECT * FROM paid_attempt_usage ORDER BY usage_id`).all() as Array<
    Record<string, unknown>
  >;
}

async function seedRequest(
  db: D1Database,
  id: string,
  owner: PaidCreditOwner,
  planCases = 1,
  maximumMicrodollars = 10_000_000,
  routerId = `router-${id}`,
  projectId = POOL_PROJECT_ID
) {
  await createPaidBenchmarkQuote(db, {
    id: `quote-${id}`,
    owner,
    router: 'efficient',
    routerId,
    poolVersion: 'v1',
    engineIdentity: ENGINE,
    context: '{}',
    plan: JSON.stringify({ projectId }),
    estimateMicrodollars: maximumMicrodollars,
    maximumMicrodollars,
    planCases,
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
  });
  await db.batch(
    startPaidBenchmarkRequestStatements(db, {
      quoteId: `quote-${id}`,
      requestId: id,
      actorUserId: 'actor-1',
    })
  );
}

function seedRun(sqlite: DatabaseSync, runId: string, status = 'running') {
  sqlite
    .prepare(
      `INSERT INTO benchmark_runs (
        id, kind, status, started_at, min_accuracy, switch_cost_factor, max_concurrency,
        engine_identity, repetitions, purpose, measurement_revision
      ) VALUES (?, 'decider', ?, '2026-01-01T00:00:00.000Z', 0.7, 0.5, 4, ?, 1, 'user', 3)`
    )
    .run(runId, status, ENGINE);
}

function seedChunk(
  sqlite: DatabaseSync,
  input: {
    chunkId: string;
    runId: string;
    token: string;
    slot: number;
    caseId?: string;
    status?: string;
    leaseUntil?: number;
  }
) {
  sqlite
    .prepare(
      `INSERT INTO scheduler_chunks (
        id, run_id, model, variant, providers, rep, chunk, case_ids, status, token, slot,
        lease_until, available_at, attempts
      ) VALUES (?, ?, ?, '', '[]', 0, 0, ?, ?, ?, ?, ?, 0, 0)`
    )
    .run(
      input.chunkId,
      input.runId,
      MODEL,
      JSON.stringify([input.caseId ?? CASE]),
      input.status ?? 'active',
      input.token,
      input.slot,
      input.leaseUntil ?? Date.now() + 600_000
    );
}

async function claim(
  db: D1Database,
  input: { key?: PaidCaseKey; runId: string; token: string; platform?: boolean }
) {
  const caseKey = input.key ?? key();
  const executor = { runId: input.runId, token: input.token };
  const results = await db.batch(
    claimPaidCaseStatements(db, { key: caseKey, executor, platform: input.platform })
  );
  return paidCaseClaimOutcome(lastRow<PaidCaseRunRow>(results), executor);
}

/** Stage one case and activate the request (a one-slot plan unless a test stages more). */
async function enqueue(db: D1Database, requestId: string) {
  const results = await db.batch(enqueuePaidCaseStatements(db, { key: key(), requestId }));
  await db.batch(activatePaidBenchmarkRequestStatements(db, { requestId }));
  return paidCaseEnqueueOutcome(lastRow<PaidCaseRunRow>(results));
}

async function stage(db: D1Database, requestId: string, caseKey = key()) {
  const results = await db.batch(enqueuePaidCaseStatements(db, { key: caseKey, requestId }));
  return paidCaseEnqueueOutcome(lastRow<PaidCaseRunRow>(results));
}

async function selectModelRequest(
  db: D1Database,
  input: {
    key?: PaidCaseKey;
    generation: number;
    modelRequestId: string;
    assignmentId?: string;
    usageId?: string;
    platformOrganizationId?: string | null;
  }
) {
  const results = await db.batch(
    selectPaidModelRequestPayerStatements(db, {
      key: input.key ?? key(),
      generation: input.generation,
      modelRequestId: input.modelRequestId,
      assignmentId: input.assignmentId ?? ASSIGNMENT_1,
      api: 'chat/completions',
      executorUserId: 'actor-1',
      usageId: input.usageId ?? USAGE_1,
      platformOrganizationId: input.platformOrganizationId,
    })
  );
  const selected = paidModelRequestOutcome(results);
  if (!selected) throw new Error('expected a stored selection');
  return selected;
}

async function admitModelRequest(
  db: D1Database,
  input: {
    key?: PaidCaseKey;
    generation: number;
    modelRequestId: string;
    assignmentId: string;
  }
) {
  const caseKey = input.key ?? key();
  const run = await caseRun(db, caseKey);
  if (run.executor_run_id === null) throw new Error('expected an executor run');
  const verified = await readPaidModelRequest(db, input.modelRequestId);
  if (!verified) throw new Error('expected a stored selection');
  const results = await db.batch(
    admitPaidModelRequestStatements(db, {
      key: caseKey,
      generation: input.generation,
      runId: run.executor_run_id,
      modelRequestId: input.modelRequestId,
      assignmentId: input.assignmentId,
      verified,
    })
  );
  return lastRow<Record<string, unknown>>(results);
}

async function caseRun(db: D1Database, caseKey: PaidCaseKey = key()) {
  const run = await readPaidCaseRun(db, caseKey);
  expect(run).not.toBeNull();
  return run as PaidCaseRunRow;
}

async function acceptUsage(
  db: D1Database,
  input: {
    assignmentId: string;
    usageId: string;
    owner: PaidCreditOwner;
    microdollars: number;
    generation: number;
    projectId?: string | null;
    platformOrganizationId?: string | null;
  }
) {
  await db.batch(
    acceptPaidAttemptUsageStatements(db, {
      assignmentId: input.assignmentId,
      usageId: input.usageId,
      microdollars: input.microdollars,
      expected: {
        owner: input.owner,
        model: MODEL,
        variant: '',
        caseId: CASE,
        generation: input.generation,
        projectId: input.projectId ?? POOL_PROJECT_ID,
        platformOrganizationId: input.platformOrganizationId,
      },
    })
  );
}

async function progressSpend(db: D1Database, requestId: string): Promise<number> {
  const progress = await readPaidBenchmarkProgress(db, { requestId });
  if (progress.status === 'empty') throw new Error('expected progress');
  return progress.chargedMicrodollars;
}

function capturingPrepareD1(db: D1Database) {
  const prepared: { sql: string; params: unknown[] }[] = [];
  const wrapped = new Proxy(db, {
    get(target, property, receiver) {
      if (property !== 'prepare') {
        const value = Reflect.get(target, property, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      }
      return (sql: string) => {
        const record = { sql, params: [] as unknown[] };
        prepared.push(record);
        const statement = target.prepare(sql);
        return new Proxy(statement, {
          get(inner, key) {
            if (key === 'bind') {
              return (...values: unknown[]) => {
                record.params = values;
                return inner.bind(...(values as never[]));
              };
            }
            const value = Reflect.get(inner, key);
            return typeof value === 'function' ? value.bind(inner) : value;
          },
        });
      };
    },
  });
  return { db: wrapped as D1Database, prepared };
}

function explainQueryPlan(sqlite: DatabaseSync, sql: string, bindCount: number): string[] {
  const rows = sqlite
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all(...Array.from({ length: bindCount }, () => null)) as { detail: string }[];
  return rows.map(row => row.detail);
}

/** Select and admit one model request; returns its stored assignment identity. */
async function payModelRequest(
  db: D1Database,
  input: {
    generation: number;
    modelRequestId: string;
    assignmentId?: string;
    usageId?: string;
    platformOrganizationId?: string | null;
  }
) {
  const assignmentId = input.assignmentId ?? ASSIGNMENT_1;
  const selected = await selectModelRequest(db, { ...input, assignmentId });
  expect(selected?.state).toBe('selecting');
  await admitModelRequest(db, {
    generation: input.generation,
    modelRequestId: input.modelRequestId,
    assignmentId,
  });
  return { assignmentId, row: await readPaidModelRequest(db, input.modelRequestId) };
}

describe('case-run claim fence', () => {
  let sqlite: DatabaseSync;
  let db: D1Database;

  beforeEach(() => {
    sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    db = sqliteD1(sqlite);
    seedRun(sqlite, 'run-1');
    seedRun(sqlite, 'run-2');
  });

  it('starts one generation and attaches the second run without inferring', async () => {
    await seedRequest(db, 'request-a', alice);
    await enqueue(db, 'request-a');
    seedChunk(sqlite, { chunkId: 'chunk-1', runId: 'run-1', token: 'token-1', slot: 1 });
    const first = await claim(db, { runId: 'run-1', token: 'token-1' });
    expect(first.outcome).toBe('started');

    seedChunk(sqlite, { chunkId: 'chunk-2', runId: 'run-2', token: 'token-2', slot: 2 });
    const second = await claim(db, { runId: 'run-2', token: 'token-2' });
    expect(second.outcome).toBe('attached');

    const run = await caseRun(db);
    expect(run.status).toBe('running');
    expect(run.generation).toBe(2);
    expect(run.executor_run_id).toBe('run-1');
    const execution = sqlite.prepare(`SELECT * FROM scheduler_executions`).all() as Array<
      Record<string, unknown>
    >;
    expect(execution).toHaveLength(1);
    expect(execution[0].run_id).toBe('run-1');
  });

  it('fences a claim whose chunk guard no longer holds', async () => {
    await seedRequest(db, 'request-a', alice);
    await enqueue(db, 'request-a');
    seedChunk(sqlite, { chunkId: 'chunk-1', runId: 'run-1', token: 'token-1', slot: 1 });

    const lost = await claim(db, { runId: 'run-1', token: 'stale-token' });
    expect(lost.outcome).toBe('fenced');
    expect(lost.run?.status).toBe('queued');
  });

  it('does not start a case whose lane already dead-lettered', async () => {
    await seedRequest(db, 'request-a', alice);
    await enqueue(db, 'request-a');
    seedChunk(sqlite, { chunkId: 'chunk-1', runId: 'run-1', token: 'token-1', slot: 1 });
    sqlite
      .prepare(
        `INSERT INTO run_lane_failures (run_id, model, variant, rep, chunk, shard, failed_at)
        VALUES ('run-1', ?, '', 0, 0, 0, '2026-01-01T00:00:00.000Z')`
      )
      .run(MODEL);

    const result = await claim(db, { runId: 'run-1', token: 'token-1' });
    expect(result.outcome).toBe('fenced');
  });

  it('reuses a settled case and never starts another inference', async () => {
    await seedRequest(db, 'request-a', alice);
    await enqueue(db, 'request-a');
    seedChunk(sqlite, { chunkId: 'chunk-1', runId: 'run-1', token: 'token-1', slot: 1 });
    await claim(db, { runId: 'run-1', token: 'token-1' });
    const run = await caseRun(db);
    await db.batch(
      completePaidCaseStatements(db, {
        key: key(),
        generation: { runId: 'run-1', token: 'token-1', generation: run.generation },
        resultUsable: true,
        settlementId: 'settle-1',
      })
    );

    seedChunk(sqlite, { chunkId: 'chunk-2', runId: 'run-2', token: 'token-2', slot: 2 });
    const second = await claim(db, { runId: 'run-2', token: 'token-2' });
    expect(second.outcome).toBe('reused');
    expect(await caseRun(db)).toMatchObject({ status: 'settled', result_usable: 1 });
  });

  it('releases a known-unbilled generation back to queued without touching payers', async () => {
    await seedRequest(db, 'request-a', alice);
    await enqueue(db, 'request-a');
    seedChunk(sqlite, { chunkId: 'chunk-1', runId: 'run-1', token: 'token-1', slot: 1 });
    await claim(db, { runId: 'run-1', token: 'token-1' });
    const run = await caseRun(db);

    await db.batch(
      releasePaidCaseGenerationStatements(db, {
        key: key(),
        generation: { runId: 'run-1', token: 'token-1', generation: run.generation },
      })
    );
    expect(await caseRun(db)).toMatchObject({
      status: 'queued',
      generation: run.generation,
      executor_run_id: null,
    });

    const reclaim = await claim(db, { runId: 'run-1', token: 'token-1' });
    expect(reclaim.outcome).toBe('started');
    expect((await caseRun(db)).generation).toBe(run.generation + 1);
  });

  it('never releases a generation that already admitted a native model request', async () => {
    await seedRequest(db, 'request-a', alice);
    await enqueue(db, 'request-a');
    seedChunk(sqlite, { chunkId: 'chunk-1', runId: 'run-1', token: 'token-1', slot: 1 });
    await claim(db, { runId: 'run-1', token: 'token-1' });
    const run = await caseRun(db);
    await payModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
      assignmentId: ASSIGNMENT_1,
    });
    expect(await readPaidModelRequest(db, UUID_1)).toMatchObject({ state: 'admitted' });

    // The provider may have run, so an "unbilled" heuristic must not reopen the slot.
    await db.batch(
      releasePaidCaseGenerationStatements(db, {
        key: key(),
        generation: { runId: 'run-1', token: 'token-1', generation: run.generation },
      })
    );
    expect(await caseRun(db)).toMatchObject({
      status: 'running',
      generation: run.generation,
      executor_run_id: 'run-1',
      result_usable: 0,
    });
    expect(await readPaidModelRequest(db, UUID_1)).toMatchObject({ state: 'admitted' });
  });

  it('still releases a generation that never selected a payer', async () => {
    await seedRequest(db, 'request-a', alice);
    await enqueue(db, 'request-a');
    seedChunk(sqlite, { chunkId: 'chunk-1', runId: 'run-1', token: 'token-1', slot: 1 });
    await claim(db, { runId: 'run-1', token: 'token-1' });
    const run = await caseRun(db);

    await db.batch(
      releasePaidCaseGenerationStatements(db, {
        key: key(),
        generation: { runId: 'run-1', token: 'token-1', generation: run.generation },
      })
    );
    expect(await caseRun(db)).toMatchObject({
      status: 'queued',
      generation: run.generation,
      executor_run_id: null,
    });
  });

  it('does not let an old generation settle a newer attempt', async () => {
    await seedRequest(db, 'request-a', alice);
    await enqueue(db, 'request-a');
    seedChunk(sqlite, { chunkId: 'chunk-1', runId: 'run-1', token: 'token-1', slot: 1 });
    await claim(db, { runId: 'run-1', token: 'token-1' });
    const run = await caseRun(db);

    await db.batch(
      completePaidCaseStatements(db, {
        key: key(),
        generation: { runId: 'run-1', token: 'wrong', generation: run.generation },
        resultUsable: true,
        settlementId: 'settle-old',
      })
    );
    expect(await caseRun(db)).toMatchObject({ status: 'running', result_usable: 0 });
  });
});

describe('per-model request payer selection', () => {
  let sqlite: DatabaseSync;
  let db: D1Database;

  beforeEach(async () => {
    sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    db = sqliteD1(sqlite);
    seedRun(sqlite, 'run-1');
    seedChunk(sqlite, { chunkId: 'chunk-1', runId: 'run-1', token: 'token-1', slot: 1 });
    await seedRequest(db, 'request-a', alice);
    await enqueue(db, 'request-a');
    await claim(db, { runId: 'run-1', token: 'token-1' });
  });

  it('admits and books only the exact stored case, generation, executor and assignment', async () => {
    const run = await caseRun(db);
    const otherKey = key({ caseId: 'case-2' });
    await seedRequest(db, 'request-b', bob);
    await stage(db, 'request-b', otherKey);
    await db.batch(activatePaidBenchmarkRequestStatements(db, { requestId: 'request-b' }));
    seedChunk(sqlite, {
      chunkId: 'chunk-2',
      runId: 'run-1',
      token: 'token-2',
      slot: 2,
      caseId: otherKey.caseId,
    });
    const other = await claim(db, { key: otherKey, runId: 'run-1', token: 'token-2' });
    expect(other.outcome).toBe('started');
    expect((await caseRun(db, otherKey)).generation).toBe(run.generation);
    const target = {
      key: key(),
      generation: run.generation,
      runId: 'run-1',
      modelRequestId: UUID_1,
      assignmentId: ASSIGNMENT_1,
    };
    const exact = { ...target, verified: await selectModelRequest(db, target) };
    const snapshot = () => ({
      model: sqlite.prepare('SELECT * FROM paid_model_requests').all(),
      attempts: sqlite.prepare('SELECT * FROM paid_model_request_attempts').all(),
      payers: sqlite.prepare('SELECT * FROM benchmark_case_payers').all(),
    });
    const before = snapshot();
    expect(before.model[0]).toMatchObject({ state: 'selecting' });
    expect(before.attempts[0]).toMatchObject({ status: 'selected' });
    expect(before.payers).toEqual([]);

    for (const mismatch of [
      { key: otherKey },
      { generation: run.generation + 1 },
      { runId: 'another-run' },
      { assignmentId: ASSIGNMENT_2 },
    ]) {
      const results = await db.batch(
        admitPaidModelRequestStatements(db, { ...exact, ...mismatch })
      );
      expect(paidModelRequestAdmission(results)).toEqual({ changed: false, row: null });
      expect(snapshot()).toEqual(before);
    }

    const results = await db.batch(admitPaidModelRequestStatements(db, exact));
    expect(paidModelRequestAdmission(results)).toMatchObject({
      changed: true,
      row: { state: 'admitted', case_id: CASE, owner_id: 'alice' },
    });
    const after = snapshot();
    expect(after.attempts).toMatchObject([{ assignment_id: ASSIGNMENT_1, status: 'accepted' }]);
    expect(after.payers).toMatchObject([
      { case_id: CASE, request_id: 'request-a', owner_id: 'alice', status: 'accepted' },
    ]);

    const duplicate = await db.batch(
      admitPaidModelRequestStatements(db, { ...exact, now: Date.now() + 1000 })
    );
    expect(paidModelRequestAdmission(duplicate).changed).toBe(false);
    expect(snapshot()).toEqual(after);
  });

  it.each(['pool', 'platform'] as const)(
    'refuses a changed %s funding selection without touching the attempt or payer',
    async funding => {
      const run = await caseRun(db);
      if (funding === 'platform') await db.batch(platformCoverageStatements(db, { key: key() }));
      const input = {
        key: key(),
        generation: run.generation,
        runId: 'run-1',
        modelRequestId: UUID_1,
        assignmentId: ASSIGNMENT_1,
      };
      const verified = await selectModelRequest(db, {
        ...input,
        platformOrganizationId: funding === 'platform' ? 'org-benchmark' : null,
      });
      const snapshot = () => ({
        model: sqlite.prepare('SELECT * FROM paid_model_requests').get(),
        attempts: sqlite.prepare('SELECT * FROM paid_model_request_attempts').all(),
        payers: sqlite.prepare('SELECT * FROM benchmark_case_payers').all(),
      });
      // Keep the case, run, generation and assignment unchanged while the funding row changes.
      if (funding === 'platform') {
        sqlite
          .prepare('UPDATE paid_model_requests SET platform_organization_id = ? WHERE id = ?')
          .run('other-org', UUID_1);
      } else {
        sqlite
          .prepare('UPDATE paid_model_requests SET project_id = ? WHERE id = ?')
          .run('other-project', UUID_1);
      }
      const changed = snapshot();
      expect(changed.model).toMatchObject({ state: 'selecting', assignment_id: ASSIGNMENT_1 });
      expect(changed.attempts).toMatchObject([{ status: 'selected' }]);
      expect(changed.payers).toEqual([]);
      const statements = admitPaidModelRequestStatements(db, { ...input, verified });
      expect(paidModelRequestAdmission(await db.batch(statements))).toEqual({
        changed: false,
        row: null,
      });
      expect(snapshot()).toEqual(changed);

      sqlite
        .prepare(
          'UPDATE paid_model_requests SET project_id = ?, platform_organization_id = ? WHERE id = ?'
        )
        .run(verified.project_id, verified.platform_organization_id, UUID_1);
      expect(paidModelRequestAdmission(await db.batch(statements)).changed).toBe(true);
      expect(snapshot()).toMatchObject({
        model: { state: 'admitted' },
        attempts: [{ status: 'accepted' }],
        payers: funding === 'pool' ? [{ status: 'accepted', request_id: 'request-a' }] : [],
      });
    }
  );

  it('alternates A/B/A across three model requests of one case', async () => {
    await seedRequest(db, 'request-b', bob);
    await stage(db, 'request-b');
    await db.batch(activatePaidBenchmarkRequestStatements(db, { requestId: 'request-b' }));
    const run = await caseRun(db);

    const first = await payModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
      assignmentId: ASSIGNMENT_1,
    });
    expect(first.row).toMatchObject({ state: 'admitted', owner_id: 'alice' });
    await acceptUsage(db, {
      assignmentId: first.assignmentId,
      usageId: USAGE_1,
      owner: alice,
      microdollars: 10,
      generation: run.generation,
    });

    const second = await payModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_2,
    });
    expect(second.row).toMatchObject({ state: 'admitted', owner_id: 'bob' });
    await acceptUsage(db, {
      assignmentId: second.assignmentId,
      usageId: USAGE_2,
      owner: bob,
      microdollars: 12,
      generation: run.generation,
    });

    const third = await payModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_3,
    });
    expect(third.row).toMatchObject({ state: 'admitted', owner_id: 'alice' });
  });

  it('lets the platform take over a later model request in the same case', async () => {
    const run = await caseRun(db);
    const first = await payModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
    });
    expect(first.row).toMatchObject({ owner_id: 'alice' });
    await acceptUsage(db, {
      assignmentId: first.assignmentId,
      usageId: USAGE_1,
      owner: alice,
      microdollars: 10,
      generation: run.generation,
    });

    await db.batch(platformCoverageStatements(db, { key: key() }));
    const second = await payModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_2,
      assignmentId: ASSIGNMENT_2,
      platformOrganizationId: 'org-benchmark',
    });
    expect(second.row).toMatchObject({
      state: 'admitted',
      assignment_id: ASSIGNMENT_2,
      platform_covered: 1,
    });
    expect(await progressSpend(db, 'request-a')).toBe(10);
  });

  it('never selects a platform-covered call without the paying organization', async () => {
    const run = await caseRun(db);
    await db.batch(platformCoverageStatements(db, { key: key() }));
    const selected = await selectModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
      assignmentId: ASSIGNMENT_1,
    });
    // No paying org was supplied, so the row must stay signable-by-nobody rather than
    // carrying a half-built platform assignment the gateway would throw on.
    expect(selected).toMatchObject({ state: 'selecting' });
    expect(selected?.platform_organization_id ?? null).toBeNull();
    expect(selected?.pool_request_id ?? null).toBeNull();
    // Admission then refuses too: nothing can be signed.
    const admitted = await db.batch(
      admitPaidModelRequestStatements(db, {
        key: key(),
        generation: run.generation,
        runId: 'run-1',
        modelRequestId: UUID_1,
        assignmentId: ASSIGNMENT_1,
        verified: selected,
      })
    );
    expect(paidModelRequestAdmission(admitted).changed).toBe(false);
  });

  it('refuses admission after the selected account was detached', async () => {
    const run = await caseRun(db);
    const selected = await selectModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
      assignmentId: ASSIGNMENT_1,
    });
    expect(selected?.owner_id).toEqual(expect.any(String));

    // A trusted payment refusal detaches that account before any upstream call.
    await db.batch(
      refusePaidModelRequestStatements(db, {
        key: key(),
        generation: run.generation,
        modelRequestId: UUID_1,
        assignmentId: ASSIGNMENT_1,
        reason: 'payment_refused',
      })
    );
    // Re-create the same selection state the gateway would still be holding, so only the
    // detach guard can stop the admit.
    sqlite
      .prepare(
        `UPDATE paid_model_requests SET state = 'selecting', reason = NULL
        WHERE id = ?`
      )
      .run(UUID_1);
    const admitted = await db.batch(
      admitPaidModelRequestStatements(db, {
        key: key(),
        generation: run.generation,
        runId: 'run-1',
        modelRequestId: UUID_1,
        assignmentId: ASSIGNMENT_1,
        verified: selected,
      })
    );
    expect(paidModelRequestAdmission(admitted).changed).toBe(false);
    expect(await readPaidModelRequest(db, UUID_1)).toMatchObject({ state: 'selecting' });
  });

  it('blocks admission when the pool request pauses between selection and admission', async () => {
    const run = await caseRun(db);
    const selected = await selectModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
    });
    const assignmentId = selected?.assignment_id as string;
    expect(assignmentId).toBe(ASSIGNMENT_1);
    expect(selected?.owner_id).toBe('alice');

    await db.batch(
      pausePaidBenchmarkRequestStatements(db, { requestId: 'request-a', reason: 'owner' })
    );
    const admitted = await admitModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
      assignmentId,
    });
    expect(admitted).toBeNull();
    expect(await readPaidModelRequest(db, UUID_1)).toMatchObject({
      state: 'selecting',
      assignment_id: ASSIGNMENT_1,
      owner_id: 'alice',
    });
    expect(usageOf(sqlite)).toHaveLength(0);
  });

  it('admits once when two deliveries of the same model request race', async () => {
    const run = await caseRun(db);
    const selected = await selectModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
    });
    const assignmentId = selected?.assignment_id as string;

    const [first, second] = await Promise.all([
      admitModelRequest(db, {
        generation: run.generation,
        modelRequestId: UUID_1,
        assignmentId,
      }),
      admitModelRequest(db, {
        generation: run.generation,
        modelRequestId: UUID_1,
        assignmentId,
      }),
    ]);
    // Both deliveries may observe the same committed admission (that is the idempotent
    // answer), but exactly one assignment is ever accepted.
    expect(first).toMatchObject({ assignment_id: assignmentId });
    expect(second).toMatchObject({ assignment_id: assignmentId });
    const attempts = sqlite
      .prepare(`SELECT status, assignment_id FROM paid_model_request_attempts`)
      .all() as Array<Record<string, unknown>>;
    expect(attempts).toEqual([{ status: 'accepted', assignment_id: assignmentId }]);
  });

  it('moves from an unfunded A to B, then refuses to admit when nobody is funded', async () => {
    await seedRequest(db, 'request-b', bob);
    await stage(db, 'request-b');
    await db.batch(activatePaidBenchmarkRequestStatements(db, { requestId: 'request-b' }));
    const run = await caseRun(db);

    const selectedA = await selectModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
    });
    const assignmentA = selectedA?.assignment_id as string;
    await db.batch(
      refusePaidModelRequestStatements(db, {
        key: key(),
        generation: run.generation,
        modelRequestId: UUID_1,
        assignmentId: assignmentA,
        reason: 'insufficient funds',
      })
    );
    const selectedB = await selectModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
      assignmentId: ASSIGNMENT_2,
    });
    expect(selectedB?.state).toBe('selecting');
    // The candidate is B now; the assignment stays the gateway's UUID.
    expect(selectedB?.owner_id).toBe('bob');

    // Billing failure for B leaves no eligible account for this generation.
    await db.batch(
      refusePaidModelRequestStatements(db, {
        key: key(),
        generation: run.generation,
        modelRequestId: UUID_1,
        assignmentId: ASSIGNMENT_2,
        reason: 'insufficient funds',
      })
    );
    const selectedNone = await selectModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
    });
    // Both accounts are detached, so this delivery cannot be admitted; it keeps the
    // last gateway assignment so the refusal is answerable, and stays retryable.
    expect(selectedNone).toMatchObject({ state: 'refused' });
    const detached = sqlite
      .prepare(
        `SELECT owner_id FROM benchmark_case_payers WHERE status = 'detached' ORDER BY owner_id`
      )
      .all() as Array<Record<string, unknown>>;
    expect(detached).toEqual([{ owner_id: 'alice' }, { owner_id: 'bob' }]);
  });

  it('never pauses or gates admission on the advisory review amount', async () => {
    // Forecast at the threshold; the forecast is advisory, so the model request still
    // admits. Only the native payer's own refusal can stop a call.
    sqlite
      .prepare(
        `UPDATE paid_benchmark_requests SET charged_microdollars = 100,
          maximum_microdollars = 100 WHERE id = 'request-a'`
      )
      .run();
    const run = await caseRun(db);
    const paid = await payModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
    });
    expect(paid.row).toMatchObject({ state: 'admitted', owner_id: 'alice' });
    expect((await readPaidBenchmarkRequest(db, 'request-a'))?.status).toBe('active');
  });

  it('refuses a second admission while one native receipt is outstanding', async () => {
    const run = await caseRun(db);
    const first = await payModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
    });

    const selected = await selectModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_2,
    });
    const admitted = await admitModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_2,
      assignmentId: selected?.assignment_id as string,
    });
    expect(admitted).toBeNull();

    await acceptUsage(db, {
      assignmentId: first.assignmentId,
      usageId: USAGE_1,
      owner: alice,
      microdollars: 5,
      generation: run.generation,
    });
    expect(
      await admitModelRequest(db, {
        generation: run.generation,
        modelRequestId: UUID_2,
        assignmentId: selected?.assignment_id as string,
      })
    ).toMatchObject({ state: 'admitted' });
  });

  it('blocks another pool of the same owner until the first native receipt settles', async () => {
    const secondCase = key({ caseId: 'case-2' });
    const secondProject = 'Auto-routing benchmarks / user/other-pool/router-2';
    seedRun(sqlite, 'run-2');
    seedChunk(sqlite, {
      chunkId: 'chunk-2',
      runId: 'run-2',
      token: 'token-2',
      slot: 2,
      caseId: secondCase.caseId,
    });
    await seedRequest(db, 'request-b', alice, 1, 100, 'router-2', secondProject);
    await stage(db, 'request-b', secondCase);
    await db.batch(activatePaidBenchmarkRequestStatements(db, { requestId: 'request-b' }));
    await claim(db, { key: secondCase, runId: 'run-2', token: 'token-2' });

    const first = await payModelRequest(db, {
      generation: (await caseRun(db)).generation,
      modelRequestId: UUID_1,
    });
    expect(first.row).toMatchObject({ state: 'admitted', project_id: POOL_PROJECT_ID });
    const second = {
      key: secondCase,
      generation: (await caseRun(db, secondCase)).generation,
      modelRequestId: UUID_2,
      assignmentId: ASSIGNMENT_2,
      usageId: USAGE_2,
    };
    expect(await selectModelRequest(db, second)).toMatchObject({
      state: 'selecting',
      project_id: secondProject,
    });
    expect(await admitModelRequest(db, second)).toBeNull();

    await acceptUsage(db, {
      assignmentId: first.assignmentId,
      usageId: USAGE_1,
      owner: alice,
      microdollars: 5,
      generation: (await caseRun(db)).generation,
    });
    expect(await admitModelRequest(db, second)).toMatchObject({
      state: 'admitted',
      project_id: secondProject,
    });
  });

  it('reads generation budget metrics while excluding only the given request id', async () => {
    const run = await caseRun(db);
    const bookedCompleted = seedExecutedModelRequest(sqlite, {
      id: UUID_1,
      generation: run.generation,
      state: 'completed',
    });
    seedModelRequestUsage(sqlite, bookedCompleted, 4_000_000, { generation: run.generation });
    const bookedAdmitted = seedExecutedModelRequest(sqlite, {
      id: UUID_2,
      generation: run.generation,
      state: 'admitted',
    });
    seedModelRequestUsage(sqlite, bookedAdmitted, 1_000_000, { generation: run.generation });
    const unbooked = seedExecutedModelRequest(sqlite, {
      id: UUID_3,
      generation: run.generation,
      state: 'admitted',
    });
    seedExecutedModelRequest(sqlite, { generation: run.generation, state: 'refused' });
    const otherGeneration = seedExecutedModelRequest(sqlite, {
      generation: run.generation + 1,
      state: 'completed',
    });
    seedModelRequestUsage(sqlite, otherGeneration, 9_000_000, {
      generation: run.generation + 1,
    });

    expect(
      await readPaidCaseBudget(db, {
        key: key(),
        generation: run.generation,
        excludeModelRequestId: unbooked,
      })
    ).toEqual({
      executedRequests: 2,
      spendMicrodollars: 5_000_000,
      reservedMicrodollars: 0,
    });
    expect(
      await readPaidCaseBudget(db, {
        key: key(),
        generation: run.generation,
        excludeModelRequestId: UUID_1,
      })
    ).toEqual({
      executedRequests: 2,
      spendMicrodollars: 5_000_000,
      reservedMicrodollars: 2_000_000,
    });
    expect(
      await readPaidCaseBudget(db, {
        key: key(),
        generation: run.generation + 1,
        excludeModelRequestId: otherGeneration,
      })
    ).toEqual({
      executedRequests: 0,
      spendMicrodollars: 9_000_000,
      reservedMicrodollars: 0,
    });
    expect(
      await readPaidCaseBudget(db, {
        key: key(),
        generation: run.generation + 2,
        excludeModelRequestId: UUID_1,
      })
    ).toEqual({
      executedRequests: 0,
      spendMicrodollars: 0,
      reservedMicrodollars: 0,
    });
  });

  it('evaluates case budgets with one paid_model_requests case-index scan', async () => {
    const run = await caseRun(db);
    const budget = capturingPrepareD1(db);
    await paidCaseBudgetStatement(budget.db, {
      key: key(),
      generation: run.generation,
      excludeModelRequestId: UUID_1,
    }).first();
    expect(budget.prepared).toHaveLength(1);
    const budgetPlan = explainQueryPlan(
      sqlite,
      budget.prepared[0].sql,
      budget.prepared[0].params.length
    );
    expect(
      budgetPlan.filter(detail => detail.includes('IX_paid_model_requests_case'))
    ).toHaveLength(1);
    expect(budgetPlan.some(detail => detail.includes('UQ_paid_attempt_usage_model_request'))).toBe(
      true
    );

    const selection = capturingPrepareD1(db);
    await selection.db.batch(
      selectPaidModelRequestPayerStatements(selection.db, {
        key: key(),
        generation: run.generation,
        modelRequestId: UUID_1,
        assignmentId: ASSIGNMENT_1,
        api: 'chat/completions',
        executorUserId: 'actor-1',
        usageId: USAGE_1,
      })
    );
    const budgetStatements = selection.prepared.filter(
      entry =>
        entry.sql.includes('paid_model_requests AS prior') &&
        entry.sql.includes('paid_attempt_usage AS usage') &&
        !entry.sql.includes("'case_request_limit_exceeded'")
    );
    expect(budgetStatements.length).toBeGreaterThan(0);
    for (const entry of budgetStatements) {
      const plan = explainQueryPlan(sqlite, entry.sql, entry.params.length);
      expect(
        plan.filter(
          detail => detail.includes('IX_paid_model_requests_case') && detail.includes('prior')
        )
      ).toHaveLength(1);
    }
  });

  it('refuses pool selection once the generation exhausted its request cap', async () => {
    const run = await caseRun(db);
    for (let index = 0; index < CASE_INFERENCE_MAX_REQUESTS; index += 1)
      seedExecutedModelRequest(sqlite, { generation: run.generation });
    const selected = await selectModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
    });
    expect(selected).toMatchObject({
      state: 'refused',
      reason: 'case_request_limit_exceeded',
    });
    expect(selected?.pool_request_id).toBeNull();
  });

  it('refuses platform selection once the generation exhausted its spend cap', async () => {
    const run = await caseRun(db);
    await db.batch(platformCoverageStatements(db, { key: key() }));
    const prior = seedExecutedModelRequest(sqlite, { generation: run.generation });
    seedModelRequestUsage(sqlite, prior, CASE_INFERENCE_MAX_SPEND_MICRODOLLARS, {
      generation: run.generation,
    });
    const selected = await selectModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
      platformOrganizationId: 'org-benchmark',
    });
    expect(selected).toMatchObject({
      state: 'refused',
      reason: 'case_spend_limit_exceeded',
      owner_type: null,
      owner_id: null,
      pool_request_id: null,
      platform_covered: 0,
      platform_organization_id: null,
      project_id: null,
    });
  });

  it('reserves estimated spend for admitted-but-unbooked requests', async () => {
    const run = await caseRun(db);
    await db.batch(platformCoverageStatements(db, { key: key() }));
    const spent = seedExecutedModelRequest(sqlite, { generation: run.generation });
    seedModelRequestUsage(sqlite, spent, CASE_INFERENCE_MAX_SPEND_MICRODOLLARS - 3_000_000, {
      generation: run.generation,
    });
    const first = await selectModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
      platformOrganizationId: 'org-benchmark',
    });
    expect(first).toMatchObject({ state: 'selecting', platform_covered: 1 });
    expect(
      await admitModelRequest(db, {
        generation: run.generation,
        modelRequestId: UUID_1,
        assignmentId: ASSIGNMENT_1,
      })
    ).toMatchObject({ state: 'admitted' });

    const second = await selectModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_2,
      assignmentId: ASSIGNMENT_2,
      usageId: USAGE_2,
      platformOrganizationId: 'org-benchmark',
    });
    expect(second).toMatchObject({ state: 'refused', reason: 'case_spend_limit_exceeded' });
    expect(second.platform_covered).toBe(0);
  });

  it('refuses pool admission at the request cap after selection', async () => {
    const run = await caseRun(db);
    const verified = await selectModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
    });
    expect(verified?.state).toBe('selecting');
    for (let index = 0; index < CASE_INFERENCE_MAX_REQUESTS; index += 1)
      seedExecutedModelRequest(sqlite, { generation: run.generation });
    const results = await db.batch(
      admitPaidModelRequestStatements(db, {
        key: key(),
        generation: run.generation,
        runId: 'run-1',
        modelRequestId: UUID_1,
        assignmentId: ASSIGNMENT_1,
        verified,
      })
    );
    expect(paidModelRequestAdmission(results)).toEqual({ changed: false, row: null });
    expect(await readPaidModelRequest(db, UUID_1)).toMatchObject({ state: 'selecting' });
  });

  it('refuses platform admission at the spend cap after selection', async () => {
    const run = await caseRun(db);
    await db.batch(platformCoverageStatements(db, { key: key() }));
    const verified = await selectModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
      platformOrganizationId: 'org-benchmark',
    });
    expect(verified).toMatchObject({ state: 'selecting', platform_covered: 1 });
    const prior = seedExecutedModelRequest(sqlite, { generation: run.generation });
    seedModelRequestUsage(sqlite, prior, CASE_INFERENCE_MAX_SPEND_MICRODOLLARS, {
      generation: run.generation,
    });
    const results = await db.batch(
      admitPaidModelRequestStatements(db, {
        key: key(),
        generation: run.generation,
        runId: 'run-1',
        modelRequestId: UUID_1,
        assignmentId: ASSIGNMENT_1,
        verified,
      })
    );
    expect(paidModelRequestAdmission(results)).toEqual({ changed: false, row: null });
    expect(await readPaidModelRequest(db, UUID_1)).toMatchObject({
      state: 'selecting',
      platform_covered: 1,
    });
  });
});

describe('usage receipts', () => {
  let sqlite: DatabaseSync;
  let db: D1Database;

  beforeEach(async () => {
    sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    db = sqliteD1(sqlite);
    seedRun(sqlite, 'run-1');
    seedChunk(sqlite, { chunkId: 'chunk-1', runId: 'run-1', token: 'token-1', slot: 1 });
    await seedRequest(db, 'request-a', alice);
    await enqueue(db, 'request-a');
    await claim(db, { runId: 'run-1', token: 'token-1' });
  });

  it('records usage once per stored native usage id and totals it by delta', async () => {
    const run = await caseRun(db);
    const paid = await payModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
    });
    await acceptUsage(db, {
      assignmentId: paid.assignmentId,
      usageId: USAGE_1,
      owner: alice,
      microdollars: 40,
      generation: run.generation,
    });
    // Same metadata: no second receipt, no double count.
    await acceptUsage(db, {
      assignmentId: paid.assignmentId,
      usageId: USAGE_1,
      owner: alice,
      microdollars: 40,
      generation: run.generation,
    });
    expect(usageOf(sqlite)).toHaveLength(1);
    expect(await progressSpend(db, 'request-a')).toBe(40);
    expect(outbox(sqlite)).toHaveLength(0);
  });

  it('charges a used request receipt once without changing its lifecycle state', async () => {
    const run = await caseRun(db);
    const paid = await payModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
    });
    sqlite.prepare(`UPDATE paid_model_requests SET state = 'used' WHERE id = ?`).run(UUID_1);
    await acceptUsage(db, {
      assignmentId: paid.assignmentId,
      usageId: USAGE_1,
      owner: alice,
      microdollars: 40,
      generation: run.generation,
    });
    // The newly inserted receipt is charged once, while the lifecycle state transition
    // keeps its original admitted -> completed semantics.
    expect((await readPaidModelRequest(db, UUID_1))?.state).toBe('used');
    expect(await progressSpend(db, 'request-a')).toBe(40);

    await acceptUsage(db, {
      assignmentId: paid.assignmentId,
      usageId: USAGE_1,
      owner: alice,
      microdollars: 40,
      generation: run.generation,
    });
    expect(await progressSpend(db, 'request-a')).toBe(40);
  });

  it('does not re-charge a historical used receipt that was already applied', async () => {
    const run = await caseRun(db);
    const paid = await payModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
    });
    sqlite.prepare(`UPDATE paid_model_requests SET state = 'used' WHERE id = ?`).run(UUID_1);
    sqlite
      .prepare(
        `INSERT INTO paid_attempt_usage (
          usage_id, model_request_id, request_id, engine_identity, model, variant, rep,
          case_id, generation, owner_type, owner_id, microdollars, platform_covered, created_at
        ) VALUES (?, ?, 'request-a', ?, ?, '', 0, ?, ?, 'user', 'alice', 40, 0,
          '2026-11-20T00:00:00.000Z')`
      )
      .run(USAGE_1, UUID_1, ENGINE, MODEL, CASE, run.generation);
    sqlite
      .prepare(
        `UPDATE paid_benchmark_requests SET charged_microdollars = 40 WHERE id = 'request-a'`
      )
      .run();
    await acceptUsage(db, {
      assignmentId: paid.assignmentId,
      usageId: USAGE_1,
      owner: alice,
      microdollars: 40,
      generation: run.generation,
    });
    expect(await progressSpend(db, 'request-a')).toBe(40);
  });

  it('ignores a receipt whose native identity does not match the admission', async () => {
    const run = await caseRun(db);
    const paid = await payModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
    });
    // Wrong owner and wrong usage id: both are refusals, not accounting.
    await acceptUsage(db, {
      assignmentId: paid.assignmentId,
      usageId: 'usage-mismatched',
      owner: bob,
      microdollars: 999,
      generation: run.generation,
    });
    expect(usageOf(sqlite)).toHaveLength(0);
    // A different usage id for an already-receipted request does not add a row either.
    await acceptUsage(db, {
      assignmentId: paid.assignmentId,
      usageId: USAGE_1,
      owner: alice,
      microdollars: 20,
      generation: run.generation,
    });
    await acceptUsage(db, {
      assignmentId: paid.assignmentId,
      usageId: USAGE_2,
      owner: alice,
      microdollars: 30,
      generation: run.generation,
    });
    expect(usageOf(sqlite)).toHaveLength(1);
    expect(await progressSpend(db, 'request-a')).toBe(20);
  });

  it('counts a late receipt after the pool request paused', async () => {
    const run = await caseRun(db);
    const paid = await payModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
    });
    await db.batch(
      pausePaidBenchmarkRequestStatements(db, { requestId: 'request-a', reason: 'owner' })
    );
    await acceptUsage(db, {
      assignmentId: paid.assignmentId,
      usageId: USAGE_1,
      owner: alice,
      microdollars: 30,
      generation: run.generation,
    });
    expect(usageOf(sqlite)).toHaveLength(1);
    expect(await progressSpend(db, 'request-a')).toBe(30);
  });

  it('rejects a receipt for an assignment that was never admitted', async () => {
    const run = await caseRun(db);
    await acceptUsage(db, {
      assignmentId: 'never-admitted',
      usageId: USAGE_2,
      owner: alice,
      microdollars: 999,
      generation: run.generation,
    });
    expect(usageOf(sqlite)).toHaveLength(0);
  });

  it('counts admitted model requests without a receipt, even after a pause', async () => {
    const run = await caseRun(db);
    await payModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
    });
    const progress = await readPaidBenchmarkProgress(db, { requestId: 'request-a' });
    if (progress.status !== 'active') throw new Error('expected active progress');
    expect(progress.pendingModelRequests).toBe(1);

    await db.batch(
      pausePaidBenchmarkRequestStatements(db, { requestId: 'request-a', reason: 'owner' })
    );
    const paused = await readPaidBenchmarkProgress(db, { requestId: 'request-a' });
    if (paused.status !== 'paused') throw new Error('expected paused progress');
    expect(paused.pendingModelRequests).toBe(1);

    const paid = await caseRun(db);
    await acceptUsage(db, {
      assignmentId: ASSIGNMENT_1,
      usageId: USAGE_1,
      owner: alice,
      microdollars: 25,
      generation: paid.generation,
    });
    const settled = await readPaidBenchmarkProgress(db, { requestId: 'request-a' });
    if (settled.status !== 'paused') throw new Error('expected paused progress');
    expect(settled.pendingModelRequests).toBe(0);
    expect(settled.billedModelRequests).toBe(1);
    expect(settled.chargedMicrodollars).toBe(25);
  });

  it('keeps platform-covered usage out of the owner billed count', async () => {
    const run = await caseRun(db);
    await db.batch(platformCoverageStatements(db, { key: key() }));
    // Platform path of the two-step API: the payer row is stored covered and the usage
    // receipt carries the stored platform flag.
    const paid = await payModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
      assignmentId: ASSIGNMENT_2,
      usageId: USAGE_1,
      platformOrganizationId: 'org-benchmark',
    });
    expect(paid.row).toMatchObject({
      state: 'admitted',
      platform_covered: 1,
      platform_organization_id: 'org-benchmark',
      assignment_id: ASSIGNMENT_2,
    });
    await acceptUsage(db, {
      assignmentId: ASSIGNMENT_2,
      usageId: USAGE_1,
      owner: alice,
      microdollars: 90,
      generation: run.generation,
      projectId: PLATFORM_PROJECT_ID,
      platformOrganizationId: 'org-benchmark',
    });
    const progress = await readPaidBenchmarkProgress(db, { requestId: 'request-a' });
    if (progress.status !== 'active') throw new Error('expected active progress');
    expect(progress).toMatchObject({
      kiloCoveredModelRequests: 1,
      kiloCoveredMicrodollars: 90,
      billedModelRequests: 0,
    });
  });
});

describe('payer rotation stress', () => {
  let sqlite: DatabaseSync;
  let db: D1Database;

  beforeEach(async () => {
    sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    db = sqliteD1(sqlite);
    seedRun(sqlite, 'run-1');
    seedChunk(sqlite, { chunkId: 'chunk-1', runId: 'run-1', token: 'token-1', slot: 1 });
    await seedRequest(db, 'request-a', alice);
    await seedRequest(db, 'request-b', bob);
    await seedRequest(db, 'request-c', acme);
    for (const id of ['request-a', 'request-b', 'request-c']) await stage(db, id);
    for (const id of ['request-a', 'request-b', 'request-c'])
      await db.batch(activatePaidBenchmarkRequestStatements(db, { requestId: id }));
    await claim(db, { runId: 'run-1', token: 'token-1' });
  });

  async function call(
    modelRequestId: string,
    assignmentId: string,
    usageId: string,
    owner: PaidCreditOwner,
    generation: number
  ) {
    const { row } = await payModelRequest(db, { generation, modelRequestId, assignmentId });
    expect(row).toMatchObject({ state: 'admitted' });
    await acceptUsage(db, {
      assignmentId,
      usageId,
      owner,
      microdollars: 10,
      generation,
    });
    return row?.owner_id as string;
  }

  it('refused A continues with B, and refused A+B continues with C', async () => {
    const run = await caseRun(db);

    const first = await selectModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
      assignmentId: ASSIGNMENT_1,
    });
    const firstOwner = first?.owner_id as string;
    expect(['alice', 'bob', 'acme']).toContain(firstOwner);
    await db.batch(
      refusePaidModelRequestStatements(db, {
        key: key(),
        generation: run.generation,
        modelRequestId: UUID_1,
        assignmentId: ASSIGNMENT_1,
        reason: 'payment_refused',
      })
    );
    const second = await selectModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
      assignmentId: ASSIGNMENT_2,
    });
    expect(second?.owner_id).not.toBe(firstOwner);
    await db.batch(
      refusePaidModelRequestStatements(db, {
        key: key(),
        generation: run.generation,
        modelRequestId: UUID_1,
        assignmentId: ASSIGNMENT_2,
        reason: 'payment_refused',
      })
    );
    const third = await selectModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
      assignmentId: UUID_3,
    });
    expect(third?.owner_id).not.toBe(firstOwner);
    expect(third?.owner_id).not.toBe(second?.owner_id);
    await admitModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
      assignmentId: UUID_3,
    });
    expect(await readPaidModelRequest(db, UUID_1)).toMatchObject({
      state: 'admitted',
      owner_id: third?.owner_id,
    });
    // Refusals leave detached rows (their receipts stay empty); exactly one account is
    // accepted, and it is the one the third selection chose.
    const payers = await readPaidCasePayers(db, key(), run.generation);
    expect(payers.filter(row => row.status === 'accepted').map(row => row.owner_id)).toEqual([
      third?.owner_id,
    ]);
    expect(payers.filter(row => row.status === 'detached')).toHaveLength(2);
  });

  it('rotates A then B across consecutive model requests of one case', async () => {
    const run = await caseRun(db);
    const first = await call(UUID_1, ASSIGNMENT_1, USAGE_1, alice, run.generation);
    const second = await call(UUID_2, ASSIGNMENT_2, USAGE_2, bob, run.generation);
    // Symmetric rotation: the second call goes to a different account than the first.
    expect(second).not.toBe(first);
  });

  it('keeps an admitted call chargeable when the payer pauses afterwards', async () => {
    const run = await caseRun(db);
    const paid = await payModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
      assignmentId: ASSIGNMENT_1,
    });
    // The receipt must name the account the rotation actually selected.
    const selectedOwner: PaidCreditOwner = {
      ownerType: paid.row?.owner_type ?? 'user',
      ownerId: paid.row?.owner_id as string,
    };
    await db.batch(
      pausePaidBenchmarkRequestStatements(db, {
        requestId: paid.row?.pool_request_id as string,
        reason: 'no_funds',
      })
    );
    await acceptUsage(db, {
      assignmentId: paid.assignmentId,
      usageId: USAGE_1,
      owner: selectedOwner,
      microdollars: 25,
      generation: run.generation,
    });
    const progress = await readPaidBenchmarkProgress(db, {
      requestId: paid.row?.pool_request_id as string,
    });
    if (progress.status !== 'paused') throw new Error('expected paused');
    expect(progress.pendingModelRequests).toBe(0);
    expect(progress.billedModelRequests).toBe(1);
    expect(progress.chargedMicrodollars).toBe(25);
  });

  it('does not let a platform join between selection and admit shift the payer', async () => {
    const run = await caseRun(db);
    const selected = await selectModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
      assignmentId: ASSIGNMENT_1,
    });
    const selectedOwner = selected?.owner_id;
    expect(selectedOwner).toEqual(expect.any(String));
    await db.batch(platformCoverageStatements(db, { key: key() }));
    // The selected pool row may no longer admit; it must never be admitted as the
    // platform's call, so no receipt can be recorded against it.
    await admitModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
      assignmentId: ASSIGNMENT_1,
    });
    const stored = await readPaidModelRequest(db, UUID_1);
    if (stored?.state === 'admitted') {
      expect(stored).toMatchObject({ platform_covered: 0, owner_id: selectedOwner });
    } else {
      expect(stored).toMatchObject({ state: 'selecting' });
    }
    expect(usageOf(sqlite)).toHaveLength(0);
  });

  it('refuses a pool admission when Kilo joined after selection, then reselects as the platform', async () => {
    const run = await caseRun(db);
    const selected = await selectModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
      assignmentId: ASSIGNMENT_1,
    });
    expect(selected?.platform_covered).toBe(0);
    expect(selected?.owner_id).toEqual(expect.any(String));

    // Kilo joins between selection and the permit.
    await db.batch(platformCoverageStatements(db, { key: key() }));
    const refused = await db.batch(
      admitPaidModelRequestStatements(db, {
        key: key(),
        generation: run.generation,
        runId: 'run-1',
        modelRequestId: UUID_1,
        assignmentId: ASSIGNMENT_1,
        verified: selected,
      })
    );
    expect(paidModelRequestAdmission(refused).changed).toBe(false);
    expect(await readPaidModelRequest(db, UUID_1)).toMatchObject({
      state: 'selecting',
      platform_covered: 0,
    });

    // Re-selecting the same logical request now takes the platform path, and admits once.
    const reselected = await selectModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
      assignmentId: ASSIGNMENT_1,
      platformOrganizationId: 'org-benchmark',
    });
    expect(reselected?.platform_covered).toBe(1);
    expect(reselected?.pool_request_id).toBeNull();
    const admitted = await db.batch(
      admitPaidModelRequestStatements(db, {
        key: key(),
        generation: run.generation,
        runId: 'run-1',
        modelRequestId: UUID_1,
        assignmentId: ASSIGNMENT_1,
        verified: reselected,
      })
    );
    expect(paidModelRequestAdmission(admitted)).toMatchObject({
      changed: true,
      row: { state: 'admitted', platform_covered: 1 },
    });
    // The second delivery of the same call performs no transition.
    const duplicate = await db.batch(
      admitPaidModelRequestStatements(db, {
        key: key(),
        generation: run.generation,
        runId: 'run-1',
        modelRequestId: UUID_1,
        assignmentId: ASSIGNMENT_1,
        verified: reselected,
      })
    );
    expect(paidModelRequestAdmission(duplicate).changed).toBe(false);
  });

  it('detaches an already-eligible payer row on a known refusal', async () => {
    const run = await caseRun(db);
    const paid = await payModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
      assignmentId: ASSIGNMENT_1,
    });
    // R15 uses the production refusal path (`refusePaidModelRequestStatements`); a real
    // eligible payer row must be detached so the next account can be assigned.
    await db.batch(
      refusePaidModelRequestStatements(db, {
        key: key(),
        generation: run.generation,
        modelRequestId: UUID_1,
        assignmentId: paid.assignmentId,
        reason: 'payment_refused',
      })
    );
    const payers = await readPaidCasePayers(db, key(), run.generation);
    expect(payers).toHaveLength(1);
    expect(payers[0]).toMatchObject({
      owner_id: paid.row?.owner_id,
      status: 'detached',
      reason: 'payment_refused',
    });
    expect(usageOf(sqlite)).toHaveLength(0);
  });

  it('records a platform receipt only for the signed platform organization', async () => {
    const run = await caseRun(db);
    await db.batch(platformCoverageStatements(db, { key: key() }));
    const paid = await payModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
      assignmentId: ASSIGNMENT_1,
      platformOrganizationId: 'org-signed',
    });
    expect(paid.row).toMatchObject({ platform_organization_id: 'org-signed' });

    // A different organization cannot claim the call.
    await db.batch(
      acceptPaidAttemptUsageStatements(db, {
        assignmentId: paid.assignmentId,
        usageId: USAGE_1,
        microdollars: 40,
        expected: {
          owner: alice,
          model: MODEL,
          variant: '',
          caseId: CASE,
          generation: run.generation,
          projectId: 'project-1',
          platformOrganizationId: 'org-other',
        },
      })
    );
    expect(usageOf(sqlite)).toHaveLength(0);
    await db.batch(
      acceptPaidAttemptUsageStatements(db, {
        assignmentId: paid.assignmentId,
        usageId: USAGE_1,
        microdollars: 40,
        expected: {
          owner: alice,
          model: MODEL,
          variant: '',
          caseId: CASE,
          generation: run.generation,
          projectId: 'project-1',
          platformOrganizationId: 'org-signed',
        },
      })
    );
    expect(usageOf(sqlite)).toHaveLength(1);
  });

  it('keeps the benchmark executor distinct from the funding actor', async () => {
    const run = await caseRun(db);
    // Production-like inputs: the run snapshot carries the bot executor, the pool request
    // carries the human actor, and the selection call passes no project.
    const paid = await payModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
      assignmentId: ASSIGNMENT_1,
    });
    const stored = await readPaidModelRequest(db, UUID_1);
    expect(stored).toMatchObject({
      state: 'admitted',
      executor_user_id: 'actor-1',
      project_id: POOL_PROJECT_ID,
    });
    expect(stored?.executor_user_id).not.toBe(paid.row?.pool_request_id);
    expect(await readPoolRequestActorUserId(db, stored?.pool_request_id as string)).toBe('actor-1');
    await acceptUsage(db, {
      assignmentId: paid.assignmentId,
      usageId: USAGE_1,
      owner: { ownerType: paid.row?.owner_type ?? 'user', ownerId: paid.row?.owner_id as string },
      microdollars: 30,
      generation: run.generation,
      projectId: POOL_PROJECT_ID,
    });
    expect(usageOf(sqlite)).toHaveLength(1);
  });

  it('stamps the platform project for a platform-covered call with no pool project', async () => {
    const run = await caseRun(db);
    await db.batch(platformCoverageStatements(db, { key: key() }));
    const paid = await payModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
      assignmentId: ASSIGNMENT_1,
      platformOrganizationId: 'org-benchmark',
    });
    expect(paid.row).toMatchObject({
      state: 'admitted',
      platform_covered: 1,
      project_id: PLATFORM_PROJECT_ID,
      pool_request_id: null,
    });
  });

  it('refuses pool admission once the pair is permanently unavailable', async () => {
    const run = await caseRun(db);
    const selected = await selectModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
      assignmentId: ASSIGNMENT_1,
    });
    expect(selected?.state).toBe('selecting');
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles (
          router, model, variant, engine_identity, repetitions, status,
          requested_at, updated_at, platform_requested, user_requested
        ) VALUES ('efficient', ?, '', ?, 2, 'unavailable',
          '2026-11-20T00:00:00.000Z', '2026-11-20T00:00:00.000Z', 0, 1)`
      )
      .run(MODEL, ENGINE);
    const refused = await db.batch(
      admitPaidModelRequestStatements(db, {
        key: key(),
        generation: run.generation,
        runId: 'run-1',
        modelRequestId: UUID_1,
        assignmentId: ASSIGNMENT_1,
        verified: selected,
      })
    );
    expect(paidModelRequestAdmission(refused).changed).toBe(false);
    expect(await readPaidModelRequest(db, UUID_1)).toMatchObject({ state: 'selecting' });
  });

  it('does not let another router or older engine permanently block this pair', async () => {
    const run = await caseRun(db);
    const selected = await selectModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
      assignmentId: ASSIGNMENT_1,
    });
    // A stale verdict on a different router and engine must not block the current pair.
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles (
          router, model, variant, engine_identity, repetitions, status,
          requested_at, updated_at, platform_requested, user_requested
        ) VALUES ('frontier', ?, '', ?, 3, 'unavailable',
          '2026-11-19T00:00:00.000Z', '2026-11-19T00:00:00.000Z', 0, 1)`
      )
      .run(MODEL, ENGINE);
    const admitted = await db.batch(
      admitPaidModelRequestStatements(db, {
        key: key(),
        generation: run.generation,
        runId: 'run-1',
        modelRequestId: UUID_1,
        assignmentId: ASSIGNMENT_1,
        verified: selected,
      })
    );
    expect(paidModelRequestAdmission(admitted).changed).toBe(true);
    // The current engine's own verdict does block it.
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles (
          router, model, variant, engine_identity, repetitions, status,
          requested_at, updated_at, platform_requested, user_requested
        ) VALUES ('efficient', ?, '', ?, 1, 'unavailable',
          '2026-11-20T00:00:00.000Z', '2026-11-20T00:00:00.000Z', 0, 1)`
      )
      .run(MODEL, ENGINE);
  });

  it('treats an unconfirmed receipt as pending, not as a payment refusal', async () => {
    const run = await caseRun(db);
    const paid = await payModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
      assignmentId: ASSIGNMENT_1,
    });
    // Pending is scoped to the request that actually owns the admitted call.
    const ownerRequest = paid.row?.pool_request_id as string;
    const progress = await readPaidBenchmarkProgress(db, { requestId: ownerRequest });
    if (progress.status !== 'active') throw new Error('expected active');
    expect(progress.pendingModelRequests).toBe(1);
    // No other request is pended for this owner's call.
    for (const other of ['request-a', 'request-b', 'request-c']) {
      if (other === ownerRequest) continue;
      const otherProgress = await readPaidBenchmarkProgress(db, { requestId: other });
      if (otherProgress.status !== 'active') throw new Error('expected active');
      expect(otherProgress.pendingModelRequests).toBe(0);
    }
    // No receipt yet, so no refusal and no detach: the account stays eligible.
    const payers = await readPaidCasePayers(db, key(), run.generation);
    expect(payers.map(row => row.status)).toEqual(['accepted']);
    expect(usageOf(sqlite)).toHaveLength(0);
  });
});

describe('settlement and cancellation', () => {
  let sqlite: DatabaseSync;
  let db: D1Database;

  beforeEach(async () => {
    sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    db = sqliteD1(sqlite);
    seedRun(sqlite, 'run-1');
    seedChunk(sqlite, { chunkId: 'chunk-1', runId: 'run-1', token: 'token-1', slot: 1 });
  });

  it('does not settle a case that has no usable result', async () => {
    await seedRequest(db, 'request-a', alice);
    await enqueue(db, 'request-a');
    await claim(db, { runId: 'run-1', token: 'token-1' });
    const run = await caseRun(db);

    await db.batch(
      completePaidCaseStatements(db, {
        key: key(),
        generation: { runId: 'run-1', token: 'token-1', generation: run.generation },
        resultUsable: false,
        settlementId: 'settle-1',
      })
    );
    expect(await caseRun(db)).toMatchObject({ status: 'settled', result_usable: 0 });
    // The canonical terminal transition propagates to the display row incrementally.
    const requestCase = sqlite
      .prepare(`SELECT status FROM paid_benchmark_request_cases WHERE request_id = 'request-a'`)
      .get() as Record<string, unknown>;
    expect(requestCase).toEqual({ status: 'failed' });
  });

  it('propagates a terminal run to live and paused rows of the matching generation', async () => {
    await seedRequest(db, 'request-a', alice);
    await seedRequest(db, 'request-b', alice);
    await seedRequest(db, 'request-c', alice);
    await seedRequest(db, 'request-d', alice);
    await enqueue(db, 'request-a');
    await enqueue(db, 'request-b');
    await enqueue(db, 'request-d');
    await claim(db, { runId: 'run-1', token: 'token-1' });
    const run = await caseRun(db);
    // request-b is paused (it may resume and must not show a stale queued row);
    // request-d is terminal and keeps its frozen display row; request-c holds a row for a
    // different generation and is not this transition's slot.
    sqlite
      .prepare(`UPDATE paid_benchmark_requests SET status = 'paused' WHERE id = 'request-b'`)
      .run();
    sqlite
      .prepare(`UPDATE paid_benchmark_requests SET status = 'completed' WHERE id = 'request-d'`)
      .run();
    sqlite
      .prepare(`UPDATE paid_benchmark_requests SET status = 'active' WHERE id = 'request-c'`)
      .run();
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_request_cases (
          request_id, engine_identity, model, variant, rep, case_id, status,
          generation, covered_by_kilo, charged_microdollars, reason, updated_at
        ) VALUES ('request-c', ?, ?, '', 0, ?, 'queued', ?, 0, 0, NULL, 'x')`
      )
      .run(ENGINE, MODEL, CASE, run.generation + 1);

    await db.batch(
      completePaidCaseStatements(db, {
        key: key(),
        generation: { runId: 'run-1', token: 'token-1', generation: run.generation },
        resultUsable: false,
        settlementId: 'settle-scope',
      })
    );

    const statuses = sqlite
      .prepare(`SELECT request_id, status FROM paid_benchmark_request_cases ORDER BY request_id`)
      .all() as Array<{ request_id: string; status: string }>;
    expect(statuses).toEqual([
      { request_id: 'request-a', status: 'failed' },
      { request_id: 'request-b', status: 'failed' },
      { request_id: 'request-c', status: 'queued' },
      { request_id: 'request-d', status: 'queued' },
    ]);
    const reason = sqlite
      .prepare(`SELECT reason FROM paid_benchmark_request_cases WHERE request_id = 'request-a'`)
      .get() as { reason: string };
    expect(reason.reason).toBe(PAID_CASE_UNUSABLE_REASON);
  });

  it('settles an older-generation display row from the newer canonical generation', async () => {
    await seedRequest(db, 'request-a', alice);
    await seedRequest(db, 'request-b', alice);
    await seedRequest(db, 'request-c', alice);
    await enqueue(db, 'request-a');
    await claim(db, { runId: 'run-1', token: 'token-1' });
    // Older generation rows from the shared canonical slot: one already failed, one still
    // queued. A newer generation row must stay untouched by this transition.
    sqlite
      .prepare(
        `UPDATE paid_benchmark_request_cases
        SET status = 'failed', generation = 1, reason = ? WHERE request_id = 'request-a'`
      )
      .run(PAID_CASE_UNUSABLE_REASON);
    const insertRow = sqlite.prepare(
      `INSERT INTO paid_benchmark_request_cases (
        request_id, engine_identity, model, variant, rep, case_id, status, generation,
        covered_by_kilo, charged_microdollars, reason, updated_at
      ) VALUES (?, ?, ?, '', 0, ?, ?, ?, 0, 0, NULL, 'x')`
    );
    insertRow.run('request-b', ENGINE, MODEL, CASE, 'queued', 1);
    insertRow.run('request-c', ENGINE, MODEL, CASE, 'queued', 3);
    sqlite
      .prepare(
        `UPDATE benchmark_case_runs
        SET status = 'running', generation = 2, executor_run_id = 'run-2',
          executor_token = 'token-2' WHERE model = ? AND variant = '' AND rep = 0 AND case_id = ?`
      )
      .run(MODEL, CASE);

    await db.batch(
      completePaidCaseStatements(db, {
        key: key(),
        generation: { runId: 'run-2', token: 'token-2', generation: 2 },
        resultUsable: true,
        settlementId: 'settle-newer',
      })
    );

    expect(
      sqlite
        .prepare(`SELECT request_id, status FROM paid_benchmark_request_cases ORDER BY request_id`)
        .all()
    ).toEqual([
      { request_id: 'request-a', status: 'done' },
      { request_id: 'request-b', status: 'done' },
      { request_id: 'request-c', status: 'queued' },
    ]);
  });

  it('revalidates stored reuse evidence in the reuse write statement', async () => {
    await seedRequest(db, 'request-a', alice);
    const completedRun = sqlite.prepare(
      `INSERT INTO benchmark_runs (
        id, kind, status, started_at, min_accuracy, switch_cost_factor, max_concurrency,
        engine_identity, repetitions, purpose, measurement_revision, router
      ) VALUES ('prior-run', 'decider', 'completed', '2026-01-01T00:00:00.000Z',
        0.7, 0.5, 4, ?, 1, 'user', 3, 'efficient')`
    );
    completedRun.run(ENGINE);
    sqlite
      .prepare(
        `INSERT INTO case_results (
          run_id, model, variant, case_id, score, latency_ms, rep, timed_out, exit_code, error,
          prompt_revision
        ) VALUES ('prior-run', ?, '', ?, 1, 10, 0, 0, 0, NULL, 3)`
      )
      .run(MODEL, CASE);
    const evidence = {
      router: 'efficient',
      engineIdentity: ENGINE,
      repetitions: 1,
      minimumRevisions: {},
    };
    const mark = (requestId: string) =>
      db.batch(
        markPaidCasesReusedBatchStatements(db, {
          requestId,
          cases: [{ key: key(), coveredByKilo: false, requireEvidence: true }],
          evidence,
        })
      );

    await mark('request-a');
    expect(
      sqlite
        .prepare(`SELECT status FROM paid_benchmark_request_cases WHERE request_id = 'request-a'`)
        .get()
    ).toEqual({ status: 'reused' });

    // A profile invalidation after the staging read suppresses the later reuse write.
    await seedRequest(db, 'request-b', alice);
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles (
          router, model, variant, engine_identity, repetitions, status, invalidated_at,
          requested_at, updated_at
        ) VALUES ('efficient', ?, '', ?, 1, 'failed', '2026-01-02T00:00:00.000Z',
          '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z')`
      )
      .run(MODEL, ENGINE);
    await mark('request-b');
    expect(
      sqlite
        .prepare(`SELECT status FROM paid_benchmark_request_cases WHERE request_id = 'request-b'`)
        .get()
    ).toBeUndefined();

    // An ungraded pending output can justify reuse, but deleting it before the write removes
    // that justification too.
    sqlite.prepare(`DELETE FROM benchmark_profiles`).run();
    await seedRequest(db, 'request-c', alice);
    sqlite.prepare(`DELETE FROM case_results`).run();
    sqlite
      .prepare(
        `INSERT INTO pending_decider_outputs (run_id, model, variant, case_id, rep, payload,
          prompt_revision) VALUES ('prior-run', ?, '', ?, 0, ?, 3)`
      )
      .run(
        MODEL,
        CASE,
        JSON.stringify({
          promptRevision: 3,
          result: { text: 'ok', exitCode: 0, timedOut: false, tools: null },
        })
      );
    await mark('request-c');
    expect(
      sqlite
        .prepare(`SELECT status FROM paid_benchmark_request_cases WHERE request_id = 'request-c'`)
        .get()
    ).toEqual({ status: 'reused' });
    await seedRequest(db, 'request-d', alice);
    sqlite.prepare(`DELETE FROM pending_decider_outputs`).run();
    await mark('request-d');
    expect(
      sqlite
        .prepare(`SELECT status FROM paid_benchmark_request_cases WHERE request_id = 'request-d'`)
        .get()
    ).toBeUndefined();
  });

  it('promotes a failed display row when a late result becomes usable, idempotently', async () => {
    await seedRequest(db, 'request-a', alice);
    await enqueue(db, 'request-a');
    await claim(db, { runId: 'run-1', token: 'token-1' });
    const run = await caseRun(db);
    await db.batch(
      completePaidCaseStatements(db, {
        key: key(),
        generation: { runId: 'run-1', token: 'token-1', generation: run.generation },
        resultUsable: false,
        settlementId: 'settle-1',
        now: Date.parse('2026-12-01T00:00:00.000Z'),
      })
    );
    expect(
      sqlite
        .prepare(
          `SELECT status, reason, updated_at FROM paid_benchmark_request_cases
          WHERE request_id = 'request-a'`
        )
        .get()
    ).toEqual({
      status: 'failed',
      reason: PAID_CASE_UNUSABLE_REASON,
      updated_at: '2026-12-01T00:00:00.000Z',
    });

    // A late gradeable result promotes the already terminal canonical run's usable flag and
    // flips the failed display row to done with the exact transition timestamp.
    await db.batch(
      completePaidCaseStatements(db, {
        key: key(),
        generation: { runId: 'run-1', token: 'token-1', generation: run.generation },
        resultUsable: true,
        settlementId: 'settle-1',
        now: Date.parse('2026-12-02T00:00:00.000Z'),
      })
    );
    expect(
      sqlite
        .prepare(
          `SELECT status, reason, updated_at FROM paid_benchmark_request_cases
          WHERE request_id = 'request-a'`
        )
        .get()
    ).toEqual({
      status: 'done',
      reason: null,
      updated_at: '2026-12-02T00:00:00.000Z',
    });

    // Replaying the same late result leaves the display row and its timestamp untouched.
    await db.batch(
      completePaidCaseStatements(db, {
        key: key(),
        generation: { runId: 'run-1', token: 'token-1', generation: run.generation },
        resultUsable: true,
        settlementId: 'settle-1',
        now: Date.parse('2026-12-03T00:00:00.000Z'),
      })
    );
    expect(
      sqlite
        .prepare(
          `SELECT status, reason, updated_at FROM paid_benchmark_request_cases
          WHERE request_id = 'request-a'`
        )
        .get()
    ).toEqual({
      status: 'done',
      reason: null,
      updated_at: '2026-12-02T00:00:00.000Z',
    });
  });

  it('does not advance the staging cursor past a partially written slice', async () => {
    await seedRequest(db, 'request-a', alice, 3);
    const first = key({ caseId: 'case-1' });
    const second = key({ caseId: 'case-2' });
    // Only the first key of a two-key slice was actually written.
    await db.batch(
      enqueuePaidCaseBatchStatements(db, {
        requestId: 'request-a',
        cases: [first],
        recount: false,
      })
    );
    const partial = await db.batch([
      advanceStagedSlotsStatement(db, {
        requestId: 'request-a',
        cases: [first, second],
        start: 0,
        now: Date.parse('2026-12-01T00:00:00.000Z'),
      }),
    ]);
    expect(partial[0]?.results?.[0]).toEqual({ staged_cases: 0 });
    expect((await readPaidBenchmarkRequest(db, 'request-a'))?.staged_cases).toBe(0);

    // Writing the missing key lets the exact same slice advance once.
    await db.batch(
      enqueuePaidCaseBatchStatements(db, {
        requestId: 'request-a',
        cases: [second],
        recount: false,
      })
    );
    const complete = await db.batch([
      advanceStagedSlotsStatement(db, {
        requestId: 'request-a',
        cases: [first, second],
        start: 0,
        now: Date.parse('2026-12-01T00:00:00.000Z'),
      }),
    ]);
    expect(complete[0]?.results?.[0]).toEqual({ staged_cases: 2 });
  });

  it('backfills pre-existing terminal display rows in migration 0046, including paused requests', async () => {
    const sqlite = new DatabaseSync(':memory:');
    const migrations = decodeURIComponent(new URL('../migrations/', import.meta.url).pathname);
    const files = readdirSync(migrations)
      .filter(name => name.endsWith('.sql') && name < '0046')
      .sort();
    for (const name of files) sqlite.exec(readFileSync(`${migrations}/${name}`, 'utf8'));
    const db = sqliteD1(sqlite);
    await seedRequest(db, 'request-paused', alice);
    await seedRequest(db, 'request-usable', alice);
    sqlite
      .prepare(`UPDATE paid_benchmark_requests SET status = 'paused' WHERE id = 'request-paused'`)
      .run();
    const insertRun = sqlite.prepare(
      `INSERT INTO benchmark_case_runs (
        engine_identity, model, variant, rep, case_id, status, generation, result_usable,
        failure_reason, created_at, updated_at
      ) VALUES (?, ?, '', 0, ?, 'settled', 1, ?, NULL, 'created', 'run-updated')`
    );
    insertRun.run(ENGINE, MODEL, 'case-a', 0);
    insertRun.run(ENGINE, MODEL, 'case-b', 1);
    const insertRequestCase = sqlite.prepare(
      `INSERT INTO paid_benchmark_request_cases (
        request_id, engine_identity, model, variant, rep, case_id, status, generation,
        covered_by_kilo, charged_microdollars, reason, updated_at
      ) VALUES (?, ?, ?, '', 0, ?, ?, 1, 0, 0, NULL, 'display-updated')`
    );
    insertRequestCase.run('request-paused', ENGINE, MODEL, 'case-a', 'queued');
    insertRequestCase.run('request-usable', ENGINE, MODEL, 'case-b', 'failed');

    sqlite.exec(readFileSync(`${migrations}/0046_d1_paid_benchmark_indexes.sql`, 'utf8'));

    // The migration only queues the candidate requests; it never scans the display table.
    expect(
      sqlite
        .prepare(`SELECT request_id FROM paid_benchmark_display_backfill ORDER BY request_id`)
        .all()
    ).toEqual([{ request_id: 'request-paused' }, { request_id: 'request-usable' }]);
    expect(
      sqlite
        .prepare(
          `SELECT status FROM paid_benchmark_request_cases WHERE request_id = 'request-paused'`
        )
        .get()
    ).toEqual({ status: 'queued' });

    // The worker drains a bounded page per call, one request per small batch.
    const now = Date.parse('2026-12-01T00:00:00.000Z');
    expect(await drainPaidDisplayBackfill(db, { limit: 1, now })).toBe(1);
    expect(sqlite.prepare(`SELECT request_id FROM paid_benchmark_display_backfill`).all()).toEqual([
      { request_id: 'request-usable' },
    ]);
    expect(
      sqlite
        .prepare(
          `SELECT status, reason, updated_at FROM paid_benchmark_request_cases
          WHERE request_id = 'request-paused'`
        )
        .get()
    ).toEqual({
      status: 'failed',
      reason: PAID_CASE_UNUSABLE_REASON,
      updated_at: '2026-12-01T00:00:00.000Z',
    });
    expect(
      sqlite
        .prepare(
          `SELECT status FROM paid_benchmark_request_cases WHERE request_id = 'request-usable'`
        )
        .get()
    ).toEqual({ status: 'failed' });

    expect(await drainPaidDisplayBackfill(db, { limit: 1, now })).toBe(1);
    expect(
      sqlite
        .prepare(
          `SELECT status, reason, updated_at FROM paid_benchmark_request_cases
          WHERE request_id = 'request-usable'`
        )
        .get()
    ).toEqual({
      status: 'done',
      reason: null,
      updated_at: '2026-12-01T00:00:00.000Z',
    });
    expect(
      sqlite.prepare(`SELECT COUNT(*) AS n FROM paid_benchmark_display_backfill`).get()
    ).toEqual({ n: 0 });
    sqlite.close();
  });

  it('keeps terminal and newer-generation display rows frozen when display sync runs', async () => {
    await seedRequest(db, 'request-live', alice);
    await seedRequest(db, 'request-terminal', alice);
    await seedRequest(db, 'request-newer', alice);
    sqlite
      .prepare(
        `UPDATE paid_benchmark_requests SET status = 'completed' WHERE id = 'request-terminal'`
      )
      .run();
    sqlite
      .prepare(
        `INSERT INTO benchmark_case_runs (
          engine_identity, model, variant, rep, case_id, status, generation, result_usable,
          created_at, updated_at
        ) VALUES (?, ?, '', 0, ?, 'settled', 2, 0, 'created', 'run-updated')`
      )
      .run(ENGINE, MODEL, CASE);
    const insertDisplay = sqlite.prepare(
      `INSERT INTO paid_benchmark_request_cases (
        request_id, engine_identity, model, variant, rep, case_id, status, generation,
        covered_by_kilo, charged_microdollars, reason, updated_at
      ) VALUES (?, ?, ?, '', 0, ?, 'queued', ?, 0, 0, NULL, 'display-updated')`
    );
    insertDisplay.run('request-live', ENGINE, MODEL, CASE, 1);
    insertDisplay.run('request-terminal', ENGINE, MODEL, CASE, 1);
    insertDisplay.run('request-newer', ENGINE, MODEL, CASE, 3);
    const display = (requestId: string) =>
      sqlite
        .prepare(
          `SELECT status, reason, updated_at FROM paid_benchmark_request_cases
          WHERE request_id = ?`
        )
        .get(requestId);

    const now = Date.parse('2026-12-01T00:00:00.000Z');
    for (const requestId of ['request-live', 'request-terminal', 'request-newer'])
      await db.batch(syncPaidRequestCaseDisplayStatements(db, { requestId, now }));

    // The live row syncs to its terminal canonical state; a request that already turned
    // terminal and a newer-generation row keep their frozen display rows.
    expect(display('request-live')).toEqual({
      status: 'failed',
      reason: PAID_CASE_UNUSABLE_REASON,
      updated_at: '2026-12-01T00:00:00.000Z',
    });
    expect(display('request-terminal')).toEqual({
      status: 'queued',
      reason: null,
      updated_at: 'display-updated',
    });
    expect(display('request-newer')).toEqual({
      status: 'queued',
      reason: null,
      updated_at: 'display-updated',
    });

    // The late-usable promotion carries the same guards: only the live older-generation
    // failed row is promoted, never the terminal or newer-generation one.
    sqlite
      .prepare(
        `UPDATE paid_benchmark_request_cases SET status = 'failed'
        WHERE request_id IN ('request-terminal', 'request-newer')`
      )
      .run();
    sqlite
      .prepare(
        `UPDATE benchmark_case_runs SET result_usable = 1
        WHERE engine_identity = ? AND model = ? AND variant = '' AND rep = 0 AND case_id = ?`
      )
      .run(ENGINE, MODEL, CASE);
    const later = Date.parse('2026-12-02T00:00:00.000Z');
    for (const requestId of ['request-live', 'request-terminal', 'request-newer'])
      await db.batch(syncPaidRequestCaseDisplayStatements(db, { requestId, now: later }));
    expect(display('request-live')).toEqual({
      status: 'done',
      reason: null,
      updated_at: '2026-12-02T00:00:00.000Z',
    });
    expect(display('request-terminal')).toEqual({
      status: 'failed',
      reason: null,
      updated_at: 'display-updated',
    });
    expect(display('request-newer')).toEqual({
      status: 'failed',
      reason: null,
      updated_at: 'display-updated',
    });
  });

  it('isolates a failing display backfill row so the rest of the page still drains', async () => {
    await seedRequest(db, 'request-a', alice);
    await seedRequest(db, 'request-b', alice);
    sqlite
      .prepare(`INSERT INTO paid_benchmark_display_backfill (request_id) VALUES (?), (?)`)
      .run('request-a', 'request-b');
    const baseDb = sqliteD1(sqlite);
    let batches = 0;
    const flakyDb = {
      prepare(sqlText: string) {
        return baseDb.prepare(sqlText);
      },
      batch(statements: D1PreparedStatement[]) {
        batches += 1;
        if (batches === 1) return Promise.reject(new Error('transient batch failure'));
        return baseDb.batch(statements);
      },
    } as unknown as D1Database;
    const logged: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((line: unknown) => {
      logged.push(String(line));
    });
    try {
      expect(await drainPaidDisplayBackfill(flakyDb, { limit: 10, now: 1 })).toBe(2);
    } finally {
      spy.mockRestore();
    }
    expect(sqlite.prepare(`SELECT request_id FROM paid_benchmark_display_backfill`).all()).toEqual([
      { request_id: 'request-a' },
    ]);
    expect(logged).toHaveLength(1);
    expect(JSON.parse(logged[0] ?? '{}')).toMatchObject({
      event: 'benchmark_paid_display_backfill_row_failed',
      requestId: 'request-a',
    });
  });

  it('closes the model request with its accounting receipt and no outbox row', async () => {
    await seedRequest(db, 'request-a', alice);
    await enqueue(db, 'request-a');
    await claim(db, { runId: 'run-1', token: 'token-1' });
    const run = await caseRun(db);
    const paid = await payModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
    });
    await acceptUsage(db, {
      assignmentId: paid.assignmentId,
      usageId: USAGE_1,
      owner: alice,
      microdollars: 75,
      generation: run.generation,
    });
    await db.batch(
      completePaidCaseStatements(db, {
        key: key(),
        generation: { runId: 'run-1', token: 'token-1', generation: run.generation },
        resultUsable: true,
        settlementId: 'settle-1',
      })
    );
    // The canonical completion settles the generation and records the accepted usage;
    // it writes no outbox row and never fabricates a charge.
    expect(await caseRun(db)).toMatchObject({ status: 'settled', result_usable: 1 });
    expect(usageOf(sqlite)).toHaveLength(1);
    expect(await progressSpend(db, 'request-a')).toBe(75);
    expect(outbox(sqlite)).toHaveLength(0);
  });

  it('preserves a late result after cancellation without recording usage', async () => {
    await seedRequest(db, 'request-a', alice);
    await enqueue(db, 'request-a');
    await claim(db, { runId: 'run-1', token: 'token-1' });
    const run = await caseRun(db);
    await db.batch(
      cancelPaidCaseStatements(db, {
        key: key(),
        generation: { runId: 'run-1', token: 'token-1', generation: run.generation },
        reason: 'last payer left',
        transitionId: 'cancel-1',
      })
    );
    expect(await caseRun(db)).toMatchObject({ status: 'cancelled', result_usable: 0 });

    // A late output uses the canonical completion: it may only restore the reuse flag.
    await db.batch(
      completePaidCaseStatements(db, {
        key: key(),
        generation: { runId: 'run-1', token: 'token-1', generation: run.generation },
        resultUsable: true,
        settlementId: 'late-1',
      })
    );
    expect(await caseRun(db)).toMatchObject({ status: 'cancelled', result_usable: 1 });
    expect(usageOf(sqlite)).toHaveLength(0);
  });

  it('records a durable cancellation intent and retries it', async () => {
    await seedRequest(db, 'request-a', alice);
    await enqueue(db, 'request-a');
    await claim(db, { runId: 'run-1', token: 'token-1' });
    const run = await caseRun(db);
    const now = Date.parse('2026-11-20T12:00:00.000Z');
    await db.batch(
      cancelPaidCaseStatements(db, {
        key: key(),
        generation: { runId: 'run-1', token: 'token-1', generation: run.generation },
        reason: 'provider_error',
        transitionId: 'fail-1',
        now,
      })
    );
    const cancellation = (
      sqlite.prepare(`SELECT * FROM paid_benchmark_cancellations`).all() as Array<
        Record<string, unknown>
      >
    )[0];
    expect(cancellation).toMatchObject({
      executor_run_id: 'run-1',
      executor_token: 'token-1',
      generation: run.generation,
      status: 'pending',
      available_at: now,
      created_at: now,
      updated_at: now,
      delivered_at: null,
    });
    const pending = await listPendingPaidCancellations(db, now, 10);
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      case_id: CASE,
      executor_run_id: 'run-1',
      executor_token: 'token-1',
      attempts: 0,
    });
  });

  it('queues cancellation intents with integer epoch-millisecond timestamps', async () => {
    await seedRequest(db, 'request-a', alice);
    await enqueue(db, 'request-a');
    await claim(db, { runId: 'run-1', token: 'token-1' });
    const run = await caseRun(db);
    sqlite
      .prepare(`UPDATE benchmark_case_runs SET status = 'cancelled' WHERE case_id = ?`)
      .run(CASE);
    const now = Date.parse('2026-11-20T12:00:00.000Z');
    await db.batch(
      queuePaidCancellationIntentStatements(
        db,
        [
          {
            key: key(),
            generation: { runId: 'run-1', token: 'token-1', generation: run.generation },
          },
        ],
        now
      )
    );
    const row = sqlite.prepare(`SELECT * FROM paid_benchmark_cancellations`).get() as Record<
      string,
      unknown
    >;
    expect(row).toMatchObject({
      status: 'pending',
      attempts: 0,
      available_at: now,
      created_at: now,
      updated_at: now,
      delivered_at: null,
    });
    expect(Number.isInteger(row.available_at)).toBe(true);
    expect(Number.isInteger(row.created_at)).toBe(true);
    expect(Number.isInteger(row.updated_at)).toBe(true);
  });

  it('delivers only pending cancellation intents and records the outcome', async () => {
    await seedRequest(db, 'request-a', alice);
    await enqueue(db, 'request-a');
    await claim(db, { runId: 'run-1', token: 'token-1' });
    const run = await caseRun(db);
    const queuedAt = Date.parse('2026-11-20T12:00:00.000Z');
    await db.batch(
      cancelPaidCaseStatements(db, {
        key: key(),
        generation: { runId: 'run-1', token: 'token-1', generation: run.generation },
        reason: 'provider_error',
        transitionId: 'fail-1',
        now: queuedAt,
      })
    );
    const [intent] = await listPendingPaidCancellations(db, queuedAt, 10);
    if (!intent) throw new Error('expected a pending cancellation intent');

    const deliveredAt = queuedAt + 5_000;
    await markPaidCancellationDelivered(db, intent, 'nothing_live', deliveredAt);
    const delivered = sqlite.prepare(`SELECT * FROM paid_benchmark_cancellations`).get() as Record<
      string,
      unknown
    >;
    expect(delivered).toMatchObject({
      status: 'delivered',
      delivered_at: deliveredAt,
      updated_at: deliveredAt,
      last_error: 'nothing_live',
    });
    expect(Number.isInteger(delivered.delivered_at)).toBe(true);
    expect(Number.isInteger(delivered.updated_at)).toBe(true);
    expect(await listPendingPaidCancellations(db, deliveredAt + 10_000, 10)).toEqual([]);

    // A delivery retirement only applies to pending rows; a delivered row keeps its outcome.
    await markPaidCancellationDelivered(db, intent, 'abandoned: late', deliveredAt + 1_000);
    const unchanged = sqlite.prepare(`SELECT * FROM paid_benchmark_cancellations`).get() as Record<
      string,
      unknown
    >;
    expect(unchanged).toMatchObject({
      status: 'delivered',
      delivered_at: deliveredAt,
      updated_at: deliveredAt,
      last_error: 'nothing_live',
    });
  });

  it('defers pending cancellations with bounded exponential backoff', async () => {
    await seedRequest(db, 'request-a', alice);
    await enqueue(db, 'request-a');
    await claim(db, { runId: 'run-1', token: 'token-1' });
    const run = await caseRun(db);
    const queuedAt = Date.parse('2026-11-20T12:00:00.000Z');
    await db.batch(
      cancelPaidCaseStatements(db, {
        key: key(),
        generation: { runId: 'run-1', token: 'token-1', generation: run.generation },
        reason: 'provider_error',
        transitionId: 'fail-1',
        now: queuedAt,
      })
    );
    const [intent] = await listPendingPaidCancellations(db, queuedAt, 10);
    if (!intent) throw new Error('expected a pending cancellation intent');

    const firstAt = queuedAt + 1_000;
    await deferPaidCancellation(db, intent, 'container unreachable', firstAt);
    let row = sqlite.prepare(`SELECT * FROM paid_benchmark_cancellations`).get() as Record<
      string,
      unknown
    >;
    expect(row).toMatchObject({
      status: 'pending',
      attempts: 1,
      available_at: firstAt + 15_000,
      updated_at: firstAt,
      last_error: 'container unreachable',
    });
    expect(Number.isInteger(row.available_at)).toBe(true);
    expect(Number.isInteger(row.updated_at)).toBe(true);
    expect(await listPendingPaidCancellations(db, firstAt + 14_999, 10)).toEqual([]);
    const retry = await listPendingPaidCancellations(db, firstAt + 15_000, 10);
    expect(retry).toHaveLength(1);
    expect(retry[0]?.attempts).toBe(1);

    sqlite.prepare(`UPDATE paid_benchmark_cancellations SET attempts = 4`).run();
    const fifthAt = firstAt + 100_000;
    await deferPaidCancellation(db, { ...intent, attempts: 4 }, 'still unreachable', fifthAt);
    row = sqlite.prepare(`SELECT * FROM paid_benchmark_cancellations`).get() as Record<
      string,
      unknown
    >;
    expect(row).toMatchObject({
      attempts: 5,
      available_at: fifthAt + 240_000,
      updated_at: fifthAt,
    });

    sqlite.prepare(`UPDATE paid_benchmark_cancellations SET attempts = 5`).run();
    const sixthAt = fifthAt + 300_000;
    await deferPaidCancellation(db, { ...intent, attempts: 5 }, 'capped', sixthAt);
    row = sqlite.prepare(`SELECT * FROM paid_benchmark_cancellations`).get() as Record<
      string,
      unknown
    >;
    expect(row).toMatchObject({
      attempts: 6,
      available_at: sixthAt + 240_000,
      updated_at: sixthAt,
    });
  });

  it('cancels a case only when its last voluntary payer leaves', async () => {
    await seedRequest(db, 'request-a', alice);
    await enqueue(db, 'request-a');
    await claim(db, { runId: 'run-1', token: 'token-1' });
    const run = await caseRun(db);

    await db.batch(
      pausePaidBenchmarkRequestStatements(db, { requestId: 'request-a', reason: 'owner' })
    );
    expect(await caseRun(db)).toMatchObject({ status: 'cancelled' });
    const remaining = await readPaidCasePayers(db, key(), run.generation);
    expect(remaining.filter(row => row.status === 'eligible')).toHaveLength(0);
  });
});

describe('staging reuse and paused reopen', () => {
  let sqlite: DatabaseSync;
  let db: D1Database;

  beforeEach(() => {
    sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    db = sqliteD1(sqlite);
    seedRun(sqlite, 'run-1');
    seedChunk(sqlite, { chunkId: 'chunk-1', runId: 'run-1', token: 'token-1', slot: 1 });
  });

  function stageKey(caseId: string): PaidCaseKey {
    return key({ caseId });
  }

  it('evaluates the reuse evidence predicate once per staged slot', () => {
    const captured: string[] = [];
    const base = sqliteD1(sqlite);
    const capturingDb = new Proxy(base, {
      get(target, property) {
        if (property === 'prepare')
          return (sqlText: string) => {
            captured.push(sqlText);
            return target.prepare(sqlText);
          };
        return Reflect.get(target, property);
      },
    }) as D1Database;
    enqueuePaidCaseBatchStatements(capturingDb, {
      requestId: 'request-a',
      cases: [stageKey('case-1'), stageKey('case-2')],
      eligibility: {
        router: 'efficient',
        engineIdentity: ENGINE,
        minimumRevisions: { 'case-1': 1, 'case-2': 1 },
      },
    });
    const insert = captured.find(sqlText =>
      sqlText.includes('INSERT INTO paid_benchmark_request_cases')
    );
    expect(insert).toBeDefined();
    expect(insert).toContain('minimum_prompt_revisions AS MATERIALIZED');
    expect(insert?.match(/minimum_prompt_revisions AS MATERIALIZED/g)).toHaveLength(1);
    expect(insert).not.toContain('json_type');
    expect(insert?.match(/case_results AS stored/g)).toHaveLength(1);

    markPaidCasesReusedBatchStatements(capturingDb, {
      requestId: 'request-a',
      cases: [{ key: stageKey('case-1'), coveredByKilo: false, requireEvidence: true }],
      evidence: {
        router: 'efficient',
        engineIdentity: ENGINE,
        repetitions: 1,
        minimumRevisions: { 'case-1': 1 },
      },
    });
    const reuseWrite = captured.find(sqlText => sqlText.includes('evidence_scope'));
    expect(reuseWrite?.match(/minimum_prompt_revisions AS MATERIALIZED/g)).toHaveLength(1);
    expect(reuseWrite).not.toContain('json_type');
  });

  it('stages reused and unusable settled slots in one batch', async () => {
    sqlite
      .prepare(
        `INSERT INTO benchmark_runs (
          id, kind, status, started_at, min_accuracy, switch_cost_factor,
          max_concurrency, engine_identity, repetitions, purpose, measurement_revision
        ) VALUES ('source-run', 'decider', 'completed', '2026-01-01T00:00:00.000Z', 0.7, 0.5, 4,
          ?, 1, 'platform', 3)`
      )
      .run(ENGINE);
    const insertRun = sqlite.prepare(
      `INSERT INTO benchmark_case_runs (
        engine_identity, model, variant, rep, case_id, status, generation,
        platform_covered, result_usable, created_at, updated_at, settled_at
      ) VALUES (?, ?, '', 0, ?, 'settled', 1, 0, ?, 'x', 'x', 'x')`
    );
    insertRun.run(ENGINE, MODEL, 'case-1', 1);
    insertRun.run(ENGINE, MODEL, 'case-2', 0);
    sqlite
      .prepare(
        `INSERT INTO case_results (
          run_id, model, variant, case_id, score, latency_ms, exit_code, rep,
          prompt_revision, error, timed_out
        ) VALUES ('source-run', ?, '', 'case-1', 1, 10, 0, 0, 3, NULL, 0)`
      )
      .run(MODEL);
    await seedRequest(db, 'request-a', alice, 2);
    await db.batch(
      enqueuePaidCaseBatchStatements(db, {
        requestId: 'request-a',
        cases: [stageKey('case-1'), stageKey('case-2')],
        eligibility: {
          router: 'efficient',
          engineIdentity: ENGINE,
          minimumRevisions: { 'case-1': 1, 'case-2': 1 },
        },
      })
    );
    const rows = sqlite
      .prepare(
        `SELECT case_id, status, reason FROM paid_benchmark_request_cases
        WHERE request_id = 'request-a' ORDER BY case_id`
      )
      .all();
    expect(rows).toEqual([
      { case_id: 'case-1', status: 'reused', reason: null },
      { case_id: 'case-2', status: 'failed', reason: PAID_CASE_UNUSABLE_REASON },
    ]);
  });

  it('never advertises a settled slot without a usable stored result as reused', async () => {
    // A settled generation whose result row is errored: the flag alone is not evidence.
    sqlite
      .prepare(
        `INSERT INTO benchmark_case_runs (
          engine_identity, model, variant, rep, case_id, status, generation,
          platform_covered, result_usable, created_at, updated_at, settled_at
        ) VALUES (?, ?, '', 0, 'case-1', 'settled', 1, 0, 1, 'x', 'x', 'x')`
      )
      .run(ENGINE, MODEL);
    sqlite
      .prepare(
        `INSERT INTO case_results (
          run_id, model, variant, case_id, score, latency_ms, exit_code, rep
        ) VALUES ('run-1', ?, '', 'case-1', 0, 10, 1, 0)`
      )
      .run(MODEL);
    await seedRequest(db, 'request-a', alice);
    await stage(db, 'request-a');
    const row = sqlite
      .prepare(`SELECT status FROM paid_benchmark_request_cases WHERE request_id = 'request-a'`)
      .get() as Record<string, unknown>;
    expect(row).toEqual({ status: 'queued' });
  });

  it('never reuses a draw below the case minimum prompt revision', async () => {
    sqlite
      .prepare(
        `INSERT INTO benchmark_case_runs (
          engine_identity, model, variant, rep, case_id, status, generation,
          platform_covered, result_usable, created_at, updated_at, settled_at
        ) VALUES (?, ?, '', 0, 'case-1', 'settled', 1, 0, 1, 'x', 'x', 'x')`
      )
      .run(ENGINE, MODEL);
    sqlite
      .prepare(
        `INSERT INTO case_results (
          run_id, model, variant, case_id, score, latency_ms, exit_code, rep,
          prompt_revision, error, timed_out
        ) VALUES ('run-1', ?, '', 'case-1', 1, 10, 0, 0, 1, NULL, 0)`
      )
      .run(MODEL);
    await seedRequest(db, 'request-a', alice);
    await db.batch(
      enqueuePaidCaseBatchStatements(db, {
        requestId: 'request-a',
        cases: [stageKey(CASE)],
        eligibility: {
          router: 'efficient',
          engineIdentity: ENGINE,
          minimumRevisions: { [CASE]: 3 },
        },
      })
    );
    const row = sqlite
      .prepare(`SELECT status FROM paid_benchmark_request_cases WHERE request_id = 'request-a'`)
      .get() as Record<string, unknown>;
    expect(row).toEqual({ status: 'queued' });
  });

  it('never reuses a draw taken before the pair was invalidated', async () => {
    sqlite
      .prepare(
        `INSERT INTO benchmark_runs (
          id, kind, status, started_at, min_accuracy, switch_cost_factor,
          max_concurrency, engine_identity, repetitions, purpose, measurement_revision
        ) VALUES ('source-run', 'decider', 'completed', '2026-01-01T00:00:00.000Z', 0.7, 0.5, 4,
          ?, 1, 'platform', 3)`
      )
      .run(ENGINE);
    sqlite
      .prepare(
        `INSERT INTO benchmark_case_runs (
          engine_identity, model, variant, rep, case_id, status, generation,
          platform_covered, result_usable, created_at, updated_at, settled_at
        ) VALUES (?, ?, '', 0, 'case-1', 'settled', 1, 0, 1, 'x', 'x', 'x')`
      )
      .run(ENGINE, MODEL);
    sqlite
      .prepare(
        `INSERT INTO case_results (
          run_id, model, variant, case_id, score, latency_ms, exit_code, rep,
          prompt_revision, error, timed_out
        ) VALUES ('source-run', ?, '', 'case-1', 1, 10, 0, 0, 3, NULL, 0)`
      )
      .run(MODEL);
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles (
          router, model, variant, engine_identity, repetitions, status,
          requested_at, updated_at, invalidated_at, platform_requested, user_requested
        ) VALUES ('efficient', ?, '', ?, 1, 'pending', '2026-11-20T00:00:00.000Z',
          '2026-11-20T00:00:00.000Z', '2026-06-01T00:00:00.000Z', 1, 0)`
      )
      .run(MODEL, ENGINE);
    await seedRequest(db, 'request-a', alice);
    await db.batch(
      enqueuePaidCaseBatchStatements(db, {
        requestId: 'request-a',
        cases: [stageKey(CASE)],
        eligibility: {
          router: 'efficient',
          engineIdentity: ENGINE,
          minimumRevisions: { [CASE]: 1 },
        },
      })
    );
    const row = sqlite
      .prepare(`SELECT status FROM paid_benchmark_request_cases WHERE request_id = 'request-a'`)
      .get() as Record<string, unknown>;
    expect(row).toEqual({ status: 'queued' });
  });

  it('reuses a draw invalidated only for another repetition count', async () => {
    sqlite
      .prepare(
        `INSERT INTO benchmark_runs (
          id, kind, status, started_at, min_accuracy, switch_cost_factor,
          max_concurrency, engine_identity, repetitions, purpose, measurement_revision
        ) VALUES ('source-run', 'decider', 'completed', '2026-01-01T00:00:00.000Z', 0.7, 0.5, 4,
          ?, 1, 'platform', 3)`
      )
      .run(ENGINE);
    sqlite
      .prepare(
        `INSERT INTO benchmark_case_runs (
          engine_identity, model, variant, rep, case_id, status, generation,
          platform_covered, result_usable, created_at, updated_at, settled_at
        ) VALUES (?, ?, '', 0, 'case-1', 'settled', 1, 0, 1, 'x', 'x', 'x')`
      )
      .run(ENGINE, MODEL);
    sqlite
      .prepare(
        `INSERT INTO case_results (
          run_id, model, variant, case_id, score, latency_ms, exit_code, rep,
          prompt_revision, error, timed_out
        ) VALUES ('source-run', ?, '', 'case-1', 1, 10, 0, 0, 3, NULL, 0)`
      )
      .run(MODEL);
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles (
          router, model, variant, engine_identity, repetitions, status,
          requested_at, updated_at, invalidated_at, platform_requested, user_requested
        ) VALUES ('efficient', ?, '', ?, 2, 'pending', '2026-11-20T00:00:00.000Z',
          '2026-11-20T00:00:00.000Z', '2026-06-01T00:00:00.000Z', 1, 0)`
      )
      .run(MODEL, ENGINE);
    await seedRequest(db, 'request-a', alice);
    await db.batch(
      enqueuePaidCaseBatchStatements(db, {
        requestId: 'request-a',
        cases: [stageKey(CASE)],
        eligibility: {
          router: 'efficient',
          engineIdentity: ENGINE,
          minimumRevisions: { [CASE]: 1 },
        },
      })
    );
    const row = sqlite
      .prepare(`SELECT status FROM paid_benchmark_request_cases WHERE request_id = 'request-a'`)
      .get() as Record<string, unknown>;
    expect(row).toEqual({ status: 'reused' });
  });

  it('reuses a usable stored draw when eligibility is omitted', async () => {
    sqlite
      .prepare(
        `INSERT INTO benchmark_runs (
          id, kind, status, started_at, min_accuracy, switch_cost_factor,
          max_concurrency, engine_identity, repetitions, purpose, measurement_revision
        ) VALUES ('source-run', 'decider', 'completed', '2026-01-01T00:00:00.000Z', 0.7, 0.5, 4,
          ?, 1, 'platform', 3)`
      )
      .run(ENGINE);
    sqlite
      .prepare(
        `INSERT INTO benchmark_case_runs (
          engine_identity, model, variant, rep, case_id, status, generation,
          platform_covered, result_usable, created_at, updated_at, settled_at
        ) VALUES (?, ?, '', 0, 'case-1', 'settled', 1, 0, 1, 'x', 'x', 'x')`
      )
      .run(ENGINE, MODEL);
    sqlite
      .prepare(
        `INSERT INTO case_results (
          run_id, model, variant, case_id, score, latency_ms, exit_code, rep,
          prompt_revision, error, timed_out
        ) VALUES ('source-run', ?, '', 'case-1', 1, 10, 0, 0, 3, NULL, 0)`
      )
      .run(MODEL);
    await seedRequest(db, 'request-a', alice);
    await db.batch(enqueuePaidCaseStatements(db, { key: stageKey(CASE), requestId: 'request-a' }));
    const row = sqlite
      .prepare(`SELECT status FROM paid_benchmark_request_cases WHERE request_id = 'request-a'`)
      .get() as Record<string, unknown>;
    expect(row).toEqual({ status: 'reused' });
  });

  it('still reuses an older compatible draw above the revision floor', async () => {
    sqlite
      .prepare(
        `INSERT INTO benchmark_runs (
          id, kind, status, started_at, min_accuracy, switch_cost_factor,
          max_concurrency, engine_identity, repetitions, purpose, measurement_revision
        ) VALUES ('source-run', 'decider', 'completed', '2026-01-01T00:00:00.000Z', 0.7, 0.5, 4,
          ?, 1, 'platform', 3)`
      )
      .run(ENGINE);
    sqlite
      .prepare(
        `INSERT INTO benchmark_case_runs (
          engine_identity, model, variant, rep, case_id, status, generation,
          platform_covered, result_usable, created_at, updated_at, settled_at
        ) VALUES (?, ?, '', 0, 'case-1', 'settled', 1, 0, 1, 'x', 'x', 'x')`
      )
      .run(ENGINE, MODEL);
    sqlite
      .prepare(
        `INSERT INTO case_results (
          run_id, model, variant, case_id, score, latency_ms, exit_code, rep,
          prompt_revision, error, timed_out
        ) VALUES ('source-run', ?, '', 'case-1', 1, 10, 0, 0, 4, NULL, 0)`
      )
      .run(MODEL);
    await seedRequest(db, 'request-a', alice);
    await db.batch(
      enqueuePaidCaseBatchStatements(db, {
        requestId: 'request-a',
        cases: [stageKey(CASE)],
        eligibility: {
          router: 'efficient',
          engineIdentity: ENGINE,
          minimumRevisions: { [CASE]: 3 },
        },
      })
    );
    const row = sqlite
      .prepare(`SELECT status FROM paid_benchmark_request_cases WHERE request_id = 'request-a'`)
      .get() as Record<string, unknown>;
    expect(row).toEqual({ status: 'reused' });
  });

  it('opens a paused unspent generation only through an explicit reclaim', async () => {
    await seedRequest(db, 'request-a', alice);
    await seedRequest(db, 'request-b', bob);
    await enqueue(db, 'request-a');
    await claim(db, { runId: 'run-1', token: 'token-1' });
    const run = await caseRun(db);
    await db.batch(
      pausePaidUnfundedCaseStatements(db, {
        key: key(),
        generation: { runId: 'run-1', token: 'token-1', generation: run.generation },
        funderRequestId: 'request-a',
        transitionId: 'stop-1',
      })
    );
    expect(await caseRun(db)).toMatchObject({ status: 'paused' });

    // Without reclaim nothing reopens it, and the display row stays paused.
    expect(await stage(db, 'request-b', key())).toBe('closed');
    await db.batch(
      enqueuePaidCaseBatchStatements(db, {
        requestId: 'request-b',
        cases: [stageKey(CASE)],
        reclaim: true,
      })
    );
    expect(await caseRun(db)).toMatchObject({
      status: 'queued',
      generation: run.generation + 1,
      result_usable: 0,
    });
    const reopened = sqlite
      .prepare(`SELECT status FROM paid_benchmark_request_cases WHERE request_id = 'request-b'`)
      .get() as Record<string, unknown>;
    expect(reopened).toEqual({ status: 'queued' });
    // The earlier non-reclaiming stage left A's own display row paused.
    const untouched = sqlite
      .prepare(`SELECT status FROM paid_benchmark_request_cases WHERE request_id = 'request-a'`)
      .get() as Record<string, unknown>;
    expect(untouched).toEqual({ status: 'paused' });
  });

  it('does not reopen a paused generation while its cancellation is unresolved', async () => {
    await seedRequest(db, 'request-a', alice);
    await seedRequest(db, 'request-b', bob);
    await enqueue(db, 'request-a');
    await claim(db, { runId: 'run-1', token: 'token-1' });
    const run = await caseRun(db);
    await db.batch(
      pausePaidUnfundedCaseStatements(db, {
        key: key(),
        generation: { runId: 'run-1', token: 'token-1', generation: run.generation },
        funderRequestId: 'request-a',
        transitionId: 'stop-1',
      })
    );
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_cancellations (
          engine_identity, model, variant, rep, case_id, generation, executor_run_id,
          executor_token, status, attempts, available_at, created_at, updated_at
        ) VALUES (?, ?, '', 0, ?, ?, 'run-1', 'token-1', 'pending', 0, 0, 0, 0)`
      )
      .run(ENGINE, MODEL, CASE, run.generation);
    await db.batch(
      enqueuePaidCaseBatchStatements(db, {
        requestId: 'request-b',
        cases: [stageKey(CASE)],
        reclaim: true,
      })
    );
    expect(await caseRun(db)).toMatchObject({ status: 'paused' });
  });
});

describe('exact-slot unfunded stop', () => {
  let sqlite: DatabaseSync;
  let db: D1Database;

  beforeEach(async () => {
    sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    db = sqliteD1(sqlite);
    seedRun(sqlite, 'run-1');
    seedChunk(sqlite, { chunkId: 'chunk-1', runId: 'run-1', token: 'token-1', slot: 1 });
    await seedRequest(db, 'request-a', alice, 1, 10_000_000, 'router-a');
    await seedRequest(db, 'request-b', bob, 1, 10_000_000, 'router-b');
  });

  it('pauses only the exact unfunded slot and keeps a funded sibling active', async () => {
    // A two-case plan, of which only the measured slot is unfunded.
    sqlite
      .prepare(`UPDATE paid_benchmark_requests SET plan_cases = 2 WHERE id = 'request-a'`)
      .run();
    for (const [caseId, requestId] of [
      ['case-1', 'request-a'],
      ['case-2', 'request-a'],
    ] as const)
      await db.batch(enqueuePaidCaseStatements(db, { key: key({ caseId }), requestId }));
    await db.batch(activatePaidBenchmarkRequestStatements(db, { requestId: 'request-a' }));
    await claim(db, { runId: 'run-1', token: 'token-1' });
    const run = await caseRun(db);

    const results = await db.batch(
      pausePaidUnfundedCaseStatements(db, {
        key: key(),
        generation: { runId: 'run-1', token: 'token-1', generation: run.generation },
        funderRequestId: 'request-a',
        transitionId: 'stop-1',
      })
    );
    // The funder cannot pay this slot (it is out of funds) but still owns another live
    // case, so the request is kept and only this exact slot stops.
    expect(paidUnfundedStopOutcome(results)).toMatchObject({
      paused: [],
      kept: ['request-a'],
      caseRun: 'paused',
    });
    expect(await caseRun(db)).toMatchObject({ status: 'paused' });
    expect(await caseRun(db)).toMatchObject({
      status: 'paused',
      failure_reason: 'no_funds',
      result_usable: 0,
    });
    // Other cases, the other request and the run are untouched; nothing charged.
    const sibling = sqlite
      .prepare(
        `SELECT status FROM paid_benchmark_request_cases
        WHERE request_id = 'request-a' AND case_id = 'case-2'`
      )
      .get() as Record<string, unknown>;
    expect(sibling).toEqual({ status: 'queued' });
    expect(usageOf(sqlite)).toHaveLength(0);
    expect(sqlite.prepare(`SELECT count(*) c FROM paid_benchmark_cancellations`).get()).toEqual({
      c: 0,
    });
  });

  it('pauses a request whose only case was the stopped slot', async () => {
    await db.batch(enqueuePaidCaseStatements(db, { key: key(), requestId: 'request-a' }));
    await db.batch(activatePaidBenchmarkRequestStatements(db, { requestId: 'request-a' }));
    await claim(db, { runId: 'run-1', token: 'token-1' });
    const run = await caseRun(db);

    const results = await db.batch(
      pausePaidUnfundedCaseStatements(db, {
        key: key(),
        generation: { runId: 'run-1', token: 'token-1', generation: run.generation },
        funderRequestId: 'request-a',
        transitionId: 'stop-1',
      })
    );
    expect(paidUnfundedStopOutcome(results)).toMatchObject({
      paused: ['request-a'],
      kept: [],
      caseRun: 'paused',
    });
    expect(await readPaidBenchmarkRequest(db, 'request-a')).toMatchObject({
      status: 'paused',
      pause_reason: 'no_funds',
    });
    // The unrelated funded request on another router is untouched.
    expect(await readPaidBenchmarkRequest(db, 'request-b')).toMatchObject({
      status: 'preparing',
    });
  });

  it('reuses the picker eligibility: another funded payer keeps the slot running', async () => {
    for (const requestId of ['request-a', 'request-b'])
      await db.batch(enqueuePaidCaseStatements(db, { key: key(), requestId }));
    for (const requestId of ['request-a', 'request-b'])
      await db.batch(activatePaidBenchmarkRequestStatements(db, { requestId }));
    await claim(db, { runId: 'run-1', token: 'token-1' });
    const run = await caseRun(db);
    // A payer row exists, so this slot is not "no payer": the stop is a no-op.
    const first = await db.batch(
      pausePaidUnfundedCaseStatements(db, {
        key: key(),
        generation: { runId: 'run-1', token: 'token-1', generation: run.generation },
        funderRequestId: 'request-a',
        transitionId: 'stop-1',
      })
    );
    expect(paidUnfundedStopOutcome(first).caseRun).toBe('not_running');
    expect(await caseRun(db)).toMatchObject({ status: 'running' });
  });

  it('never pauses a newer generation from a stale executor', async () => {
    await db.batch(enqueuePaidCaseStatements(db, { key: key(), requestId: 'request-a' }));
    await db.batch(activatePaidBenchmarkRequestStatements(db, { requestId: 'request-a' }));
    await claim(db, { runId: 'run-1', token: 'token-1' });
    const run = await caseRun(db);
    const stale = await db.batch(
      pausePaidUnfundedCaseStatements(db, {
        key: key(),
        generation: { runId: 'run-1', token: 'old-token', generation: run.generation },
        transitionId: 'stop-stale',
      })
    );
    expect(paidUnfundedStopOutcome(stale).caseRun).toBe('not_running');
    expect(await caseRun(db)).toMatchObject({ status: 'running' });
  });
});

describe('platform coverage', () => {
  let sqlite: DatabaseSync;
  let db: D1Database;

  beforeEach(() => {
    sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    db = sqliteD1(sqlite);
    seedRun(sqlite, 'run-1');
  });

  it('covers a case the platform claims and never attaches a user afterwards', async () => {
    seedChunk(sqlite, { chunkId: 'chunk-1', runId: 'run-1', token: 'token-1', slot: 1 });
    const platform = await claim(db, { runId: 'run-1', token: 'token-1', platform: true });
    expect(platform.outcome).toBe('started');
    await seedRequest(db, 'request-a', alice);
    await stage(db, 'request-a');
    await db.batch(activatePaidBenchmarkRequestStatements(db, { requestId: 'request-a' }));

    const run = await caseRun(db);
    const attached = await payModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
      assignmentId: ASSIGNMENT_1,
      platformOrganizationId: 'org-benchmark',
    });
    expect(attached.row).toMatchObject({
      state: 'admitted',
      assignment_id: ASSIGNMENT_1,
      platform_covered: 1,
      platform_organization_id: 'org-benchmark',
    });
    expect(await readPaidCasePayers(db, key(), run.generation)).toHaveLength(0);
  });

  it('does not retroactively cover a user row already accepted', async () => {
    await seedRequest(db, 'request-a', alice);
    await enqueue(db, 'request-a');
    seedChunk(sqlite, { chunkId: 'chunk-1', runId: 'run-1', token: 'token-1', slot: 1 });
    await claim(db, { runId: 'run-1', token: 'token-1' });
    const run = await caseRun(db);
    const paid = await payModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
    });
    await acceptUsage(db, {
      assignmentId: paid.assignmentId,
      usageId: USAGE_1,
      owner: alice,
      microdollars: 20,
      generation: run.generation,
    });

    await db.batch(platformCoverageStatements(db, { key: key() }));
    expect(await caseRun(db)).toMatchObject({ platform_covered: 1 });
    const rows = await readPaidCasePayers(db, key(), run.generation);
    expect(rows.map(row => row.status)).toEqual(['accepted']);
    expect(sqlite.prepare(`SELECT state FROM paid_model_requests`).get()).toEqual({
      state: 'completed',
    });
    // The latch applies to future requests of the pair, not to this accepted row.
    expect(await progressSpend(db, 'request-a')).toBe(20);
  });

  it('cannot cover a case that already settled', async () => {
    await seedRequest(db, 'request-a', alice);
    await enqueue(db, 'request-a');
    seedChunk(sqlite, { chunkId: 'chunk-1', runId: 'run-1', token: 'token-1', slot: 1 });
    await claim(db, { runId: 'run-1', token: 'token-1' });
    const run = await caseRun(db);
    await db.batch(
      completePaidCaseStatements(db, {
        key: key(),
        generation: { runId: 'run-1', token: 'token-1', generation: run.generation },
        resultUsable: true,
        settlementId: 'settle-1',
      })
    );
    await db.batch(platformCoverageStatements(db, { key: key() }));
    expect(await caseRun(db)).toMatchObject({ platform_covered: 0, status: 'settled' });
  });
});

describe('approved Kilo-covered slots', () => {
  let sqlite: DatabaseSync;
  let db: D1Database;

  beforeEach(async () => {
    sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    db = sqliteD1(sqlite);
    seedRun(sqlite, 'run-1');
    seedChunk(sqlite, { chunkId: 'chunk-1', runId: 'run-1', token: 'token-1', slot: 1 });
    await seedRequest(db, 'request-a', alice);
    await seedRequest(db, 'request-b', bob);
  });

  it('never permits the owner of an approved-covered slot, even after removal', async () => {
    // Stage A's slot with the quote's approved covered bit; no canonical latch exists.
    await db.batch(
      enqueuePaidCaseBatchStatements(db, {
        requestId: 'request-a',
        cases: [{ ...key(), coveredByKilo: true }],
      })
    );
    await db.batch(activatePaidBenchmarkRequestStatements(db, { requestId: 'request-a' }));
    await claim(db, { runId: 'run-1', token: 'token-1' });
    const run = await caseRun(db);
    expect(
      sqlite
        .prepare(
          `SELECT covered_by_kilo FROM paid_benchmark_request_cases WHERE request_id = 'request-a'`
        )
        .get()
    ).toEqual({ covered_by_kilo: 1 });

    const selected = await selectModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
      assignmentId: ASSIGNMENT_1,
    });
    // Only the other owner's own paid request could pay; A's covered slot cannot.
    expect(selected?.owner_id).not.toBe('alice');
  });

  it('a separate owner paid-approved request may still pay that slot', async () => {
    await db.batch(
      enqueuePaidCaseBatchStatements(db, {
        requestId: 'request-a',
        cases: [{ ...key(), coveredByKilo: true }],
      })
    );
    await db.batch(activatePaidBenchmarkRequestStatements(db, { requestId: 'request-a' }));
    await db.batch(enqueuePaidCaseStatements(db, { key: key(), requestId: 'request-b' }));
    await db.batch(activatePaidBenchmarkRequestStatements(db, { requestId: 'request-b' }));
    await claim(db, { runId: 'run-1', token: 'token-1' });
    const run = await caseRun(db);

    const selected = await selectModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
      assignmentId: ASSIGNMENT_1,
    });
    expect(selected?.owner_id).toBe('bob');
  });

  it('does not admit a payer whose staged slot is approved covered', async () => {
    await db.batch(
      enqueuePaidCaseBatchStatements(db, {
        requestId: 'request-a',
        cases: [{ ...key(), coveredByKilo: true }],
      })
    );
    await db.batch(activatePaidBenchmarkRequestStatements(db, { requestId: 'request-a' }));
    await claim(db, { runId: 'run-1', token: 'token-1' });
    const run = await caseRun(db);
    // Simulate a stale selection for the covered owner.
    sqlite
      .prepare(
        `INSERT INTO paid_model_requests (
          id, engine_identity, model, variant, rep, case_id, generation, pool_request_id,
          state, assignment_id, owner_type, owner_id, platform_covered, reason,
          api, executor_user_id, project_id, usage_id, created_at, updated_at
        ) VALUES (?, ?, ?, '', 0, ?, ?, 'request-a', 'selecting', ?, 'user', 'alice', 0,
          NULL, 'chat/completions', 'actor-1', ?, ?, ?, ?)`
      )
      .run(
        UUID_1,
        ENGINE,
        MODEL,
        CASE,
        run.generation,
        ASSIGNMENT_1,
        POOL_PROJECT_ID,
        USAGE_1,
        new Date().toISOString(),
        new Date().toISOString()
      );
    const verified = await readPaidModelRequest(db, UUID_1);
    if (!verified) throw new Error('expected a stored selection');
    const admitted = await db.batch(
      admitPaidModelRequestStatements(db, {
        key: key(),
        generation: run.generation,
        runId: 'run-1',
        modelRequestId: UUID_1,
        assignmentId: ASSIGNMENT_1,
        verified,
      })
    );
    expect(paidModelRequestAdmission(admitted).changed).toBe(false);
  });
});

describe('platform membership latch ordering', () => {
  let sqlite: DatabaseSync;
  let db: D1Database;

  function seedProfile(
    platformRequested: number,
    repetitions = 1,
    options: { status?: string; requestedAt?: string; runId?: string | null } = {}
  ) {
    const status = options.status ?? 'pending';
    const runId =
      options.runId !== undefined ? options.runId : status === 'ready' ? 'run-measured' : null;
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles (
          router, model, variant, engine_identity, repetitions, status, run_id,
          requested_at, updated_at, platform_requested, user_requested
        ) VALUES ('efficient', ?, '', ?, ?, ?, ?,
          ?, '2026-11-20T00:00:00.000Z', ?, 0)
        ON CONFLICT (router, model, variant, engine_identity, repetitions)
        DO UPDATE SET platform_requested = excluded.platform_requested,
          status = excluded.status, run_id = excluded.run_id,
          requested_at = excluded.requested_at`
      )
      .run(
        MODEL,
        ENGINE,
        repetitions,
        status,
        runId,
        options.requestedAt ?? '2026-11-20T00:00:00.000Z',
        platformRequested
      );
  }

  beforeEach(async () => {
    sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    db = sqliteD1(sqlite);
    seedRun(sqlite, 'run-1');
    seedChunk(sqlite, { chunkId: 'chunk-1', runId: 'run-1', token: 'token-1', slot: 1 });
    await seedRequest(db, 'request-a', alice);
    await enqueue(db, 'request-a');
    await claim(db, { runId: 'run-1', token: 'token-1' });
  });

  const latch = (db: D1Database, repetitions = 1) =>
    platformCoverageStatements(db, {
      membership: {
        router: 'efficient',
        engineIdentity: ENGINE,
        model: MODEL,
        variant: '',
        repetitions,
      },
    });

  it('latches only while the durable membership still wants the pair', async () => {
    seedProfile(1);
    await db.batch(latch(db));
    expect(await caseRun(db)).toMatchObject({ platform_covered: 1 });
  });

  it('a stale latch after removal does not cover the case', async () => {
    seedProfile(0);
    await db.batch(latch(db));
    expect(await caseRun(db)).toMatchObject({ platform_covered: 0 });
  });

  it('a same-pair row at another repetition count cannot latch this membership', async () => {
    // The only platform_requested row is for 3 repetitions; the synced membership is 1.
    seedProfile(1, 3);
    await db.batch(latch(db, 1));
    expect(await caseRun(db)).toMatchObject({ platform_covered: 0 });
    // The exact membership does latch.
    seedProfile(1, 1);
    await db.batch(latch(db, 1));
    expect(await caseRun(db)).toMatchObject({ platform_covered: 1 });
  });

  it('a member of another router cannot latch this one', async () => {
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles (
          router, model, variant, engine_identity, repetitions, status,
          requested_at, updated_at, platform_requested, user_requested
        ) VALUES ('frontier', ?, '', ?, 1, 'pending',
          '2026-11-20T00:00:00.000Z', '2026-11-20T00:00:00.000Z', 1, 0)`
      )
      .run(MODEL, ENGINE);
    await db.batch(latch(db));
    expect(await caseRun(db)).toMatchObject({ platform_covered: 0 });
  });

  it('already-latched coverage survives a later membership removal', async () => {
    seedProfile(1);
    await db.batch(latch(db));
    seedProfile(0);
    await db.batch(latch(db));
    expect(await caseRun(db)).toMatchObject({ platform_covered: 1 });
  });

  it('does not latch a parked or pre-cutover non-ready platform row', async () => {
    sqlite
      .prepare(
        "INSERT INTO benchmark_cutover (id, cutover_at) VALUES (1, '2026-11-01T00:00:00.000Z')"
      )
      .run();
    seedProfile(1, 1, { requestedAt: PARKED_REQUESTED_AT });
    await db.batch(latch(db));
    expect(await caseRun(db)).toMatchObject({ platform_covered: 0 });

    seedProfile(1, 1, { status: 'ready', requestedAt: PARKED_REQUESTED_AT });
    await db.batch(latch(db));
    expect(await caseRun(db)).toMatchObject({ platform_covered: 0 });

    seedProfile(1, 1, { status: 'ready', requestedAt: '2026-10-15T00:00:00.000Z', runId: null });
    await db.batch(latch(db));
    expect(await caseRun(db)).toMatchObject({ platform_covered: 0 });

    seedProfile(1, 1, { requestedAt: '2026-10-15T00:00:00.000Z' });
    await db.batch(latch(db));
    expect(await caseRun(db)).toMatchObject({ platform_covered: 0 });

    seedProfile(1, 1, { requestedAt: '2026-11-15T00:00:00.000Z' });
    await db.batch(latch(db));
    expect(await caseRun(db)).toMatchObject({ platform_covered: 1 });
  });

  it('latches a ready platform row requested before the cutover', async () => {
    sqlite
      .prepare(
        "INSERT INTO benchmark_cutover (id, cutover_at) VALUES (1, '2026-11-01T00:00:00.000Z')"
      )
      .run();
    seedProfile(1, 1, { status: 'ready', requestedAt: '2026-10-15T00:00:00.000Z' });
    await db.batch(latch(db));
    expect(await caseRun(db)).toMatchObject({ platform_covered: 1 });
  });
});

describe('request lifecycle', () => {
  let sqlite: DatabaseSync;
  let db: D1Database;

  beforeEach(() => {
    sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    db = sqliteD1(sqlite);
    seedRun(sqlite, 'run-1');
  });

  it('refuses activation until every approved case is staged', async () => {
    await seedRequest(db, 'request-a', alice, 2);
    await stage(db, 'request-a');
    await db.batch(activatePaidBenchmarkRequestStatements(db, { requestId: 'request-a' }));
    expect(await readPaidBenchmarkRequest(db, 'request-a')).toMatchObject({
      status: 'preparing',
      plan_cases: 2,
      staged_cases: 1,
    });

    await stage(db, 'request-a', key({ caseId: 'case-2' }));
    await db.batch(activatePaidBenchmarkRequestStatements(db, { requestId: 'request-a' }));
    expect(await readPaidBenchmarkRequest(db, 'request-a')).toMatchObject({
      status: 'active',
      staged_cases: 2,
    });
    expect(outbox(sqlite)).toHaveLength(0);
  });

  it('stages a large plan in bounded batches', async () => {
    await seedRequest(db, 'request-a', alice, 60);
    const cases = Array.from({ length: 60 }, (_, index) => key({ caseId: `case-${index}` }));
    for (let offset = 0; offset < cases.length; offset += PAID_CASE_BATCH_LIMIT)
      await db.batch(
        enqueuePaidCaseBatchStatements(db, {
          requestId: 'request-a',
          cases: cases.slice(offset, offset + PAID_CASE_BATCH_LIMIT),
        })
      );
    await db.batch(activatePaidBenchmarkRequestStatements(db, { requestId: 'request-a' }));
    expect(await readPaidBenchmarkRequest(db, 'request-a')).toMatchObject({
      status: 'active',
      staged_cases: 60,
    });
    const progress = await readPaidBenchmarkProgress(db, { requestId: 'request-a', limit: 100 });
    if (progress.status !== 'active') throw new Error('expected active progress');
    expect(progress.cases).toHaveLength(60);
    expect(progress).toMatchObject({ billedModelRequests: 0, kiloCoveredModelRequests: 0 });
  });

  it('distinguishes a billing pause from an owner pause', async () => {
    await seedRequest(db, 'request-a', alice);
    await enqueue(db, 'request-a');
    await db.batch(
      pausePaidBenchmarkRequestStatements(db, { requestId: 'request-a', reason: 'no_funds' })
    );
    const paused = await readPaidBenchmarkProgress(db, { requestId: 'request-a' });
    if (paused.status !== 'paused') throw new Error('expected paused progress');
    expect(paused.reason).toBe('insufficient funds');
    expect((await readPaidBenchmarkRequest(db, 'request-a'))?.pause_reason).toBe('no_funds');
  });

  it('lists every paused model even when the first case page lacks it', async () => {
    // Two models on one request: the alphabetically later one is off the first page.
    await seedRequest(db, 'request-a', alice, 2);
    for (const model of [MODEL, 'zzz/later-model']) {
      await db.batch(
        enqueuePaidCaseStatements(db, {
          key: { ...key(), model, caseId: `${model}-case` },
          requestId: 'request-a',
        })
      );
    }
    await db.batch(activatePaidBenchmarkRequestStatements(db, { requestId: 'request-a' }));
    await db.batch(
      pausePaidBenchmarkRequestStatements(db, { requestId: 'request-a', reason: 'no_funds' })
    );
    const progress = await readPaidBenchmarkProgress(db, { requestId: 'request-a', limit: 1 });
    if (progress.status !== 'paused') throw new Error('expected paused progress');
    expect(progress.cases).toHaveLength(1);
    expect(progress.pausedModels).toEqual([MODEL, 'zzz/later-model']);
  });

  it('reads paused models in the same snapshot round trip without leaking another request', async () => {
    await seedRequest(db, 'request-b', bob);
    await db.batch(
      enqueuePaidCaseStatements(db, {
        key: { ...key(), model: 'only/other-request' },
        requestId: 'request-b',
      })
    );
    await db.batch(activatePaidBenchmarkRequestStatements(db, { requestId: 'request-b' }));
    await db.batch(
      pausePaidBenchmarkRequestStatements(db, { requestId: 'request-b', reason: 'owner' })
    );
    await seedRequest(db, 'request-a', alice);
    await enqueue(db, 'request-a');
    await db.batch(
      pausePaidBenchmarkRequestStatements(db, { requestId: 'request-a', reason: 'no_funds' })
    );

    let roundTrips = 0;
    const counted = sqliteD1(sqlite, () => {
      roundTrips++;
    });
    const progress = await readPaidBenchmarkProgress(counted, { requestId: 'request-a' });
    if (progress.status !== 'paused') throw new Error('expected paused progress');
    expect(progress.pausedModels).toEqual([MODEL]);
    expect(roundTrips).toBe(1);
  });

  it('records the pins effect only for a completed request', async () => {
    await seedRequest(db, 'request-a', alice);
    expect(
      (await db.batch([enqueuePaidPoolPinsStatement(db, { requestId: 'request-a' })]))[0].meta
        .changes
    ).toBe(0);

    await enqueue(db, 'request-a');
    await db.batch(completePaidBenchmarkRequestStatements(db, { requestId: 'request-a' }));
    await db.batch([enqueuePaidPoolPinsStatement(db, { requestId: 'request-a' })]);
    expect(outbox(sqlite)).toMatchObject([
      { id: 'pins:request-a', kind: 'pins', amount_microdollars: 0 },
    ]);
  });

  it('allows only one live request per saved pool across two simultaneous starts', async () => {
    for (const id of ['request-first', 'request-second']) {
      await createPaidBenchmarkQuote(db, {
        id: `quote-${id}`,
        owner: alice,
        router: 'efficient',
        routerId: 'router-shared',
        poolVersion: 'v1',
        engineIdentity: ENGINE,
        context: '{}',
        plan: '{}',
        estimateMicrodollars: 1_000,
        maximumMicrodollars: 1_000,
        planCases: 1,
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      });
    }
    await db.batch(
      startPaidBenchmarkRequestStatements(db, {
        quoteId: 'quote-request-first',
        requestId: 'request-first',
        actorUserId: 'actor-1',
      })
    );
    await db.batch(
      startPaidBenchmarkRequestStatements(db, {
        quoteId: 'quote-request-second',
        requestId: 'request-second',
        actorUserId: 'actor-1',
      })
    );
    expect(await readPaidBenchmarkRequest(db, 'request-first')).toMatchObject({
      status: 'preparing',
    });
    // The second start lost the live-request race: nothing is created for it.
    expect(await readPaidBenchmarkRequest(db, 'request-second')).toBeNull();

    // Idempotent quote replay: the same quote cannot start a second request either.
    await db.batch(
      startPaidBenchmarkRequestStatements(db, {
        quoteId: 'quote-request-first',
        requestId: 'request-first',
        actorUserId: 'actor-1',
      })
    );
    expect(await readPaidBenchmarkRequest(db, 'request-first')).toMatchObject({
      status: 'preparing',
    });
  });

  it('expires a quote and refuses a second start', async () => {
    await seedRequest(db, 'request-a', alice);
    await enqueue(db, 'request-a');
    await createPaidBenchmarkQuote(db, {
      id: 'quote-expired',
      owner: alice,
      router: 'efficient',
      routerId: 'router-expired',
      poolVersion: 'v1',
      engineIdentity: ENGINE,
      context: '{}',
      plan: '{}',
      estimateMicrodollars: 100,
      maximumMicrodollars: 100,
      planCases: 0,
      expiresAt: new Date(Date.now() - 1_000).toISOString(),
    });
    await db.batch(
      startPaidBenchmarkRequestStatements(db, {
        quoteId: 'quote-expired',
        requestId: 'request-expired',
        actorUserId: 'actor-1',
      })
    );
    expect(await readPaidBenchmarkRequest(db, 'request-expired')).toBeNull();

    await db.batch(
      startPaidBenchmarkRequestStatements(db, {
        quoteId: 'quote-request-a',
        requestId: 'request-again',
        actorUserId: 'actor-1',
      })
    );
    expect(await readPaidBenchmarkRequest(db, 'request-again')).toBeNull();
  });

  it('bounds unstarted quotes per pool and per owner', async () => {
    const at = Date.now();
    const addQuote = (id: string, routerId: string, now: number) =>
      createPaidBenchmarkQuote(db, {
        id,
        owner: alice,
        router: 'efficient',
        routerId,
        poolVersion: 'v1',
        engineIdentity: ENGINE,
        context: '{}',
        plan: '{}',
        estimateMicrodollars: 100,
        maximumMicrodollars: 100,
        planCases: 0,
        expiresAt: new Date(now + 600_000).toISOString(),
        now,
      });

    // Same-pool quotes share one timestamp: the new quote is still preserved and only the
    // newest other unstarted quote survives.
    for (const id of ['pool-z0', 'pool-z1', 'pool-z2', 'pool-z3'])
      await addQuote(id, 'router-pool', at);
    await addQuote('pool-a-new', 'router-pool', at);
    const poolIds = (
      sqlite.prepare('SELECT id FROM paid_benchmark_quotes ORDER BY id').all() as { id: string }[]
    ).map(row => row.id);
    expect(poolIds).toEqual(['pool-a-new', 'pool-z3']);

    // Across distinct pools, one owner retains only its ten newest unstarted quotes.
    for (let index = 0; index < 12; index += 1)
      await addQuote(
        `owner-${String(index).padStart(2, '0')}`,
        `router-${index}`,
        at + 1_000 + index * 1_000
      );
    const ownerIds = (
      sqlite.prepare('SELECT id FROM paid_benchmark_quotes ORDER BY id').all() as { id: string }[]
    ).map(row => row.id);
    expect(ownerIds).toEqual(
      Array.from({ length: 10 }, (_, index) => `owner-${String(index + 2).padStart(2, '0')}`)
    );
  });

  it('preserves started quotes while pruning or reaping expired unstarted quotes', async () => {
    const now = Date.now();
    const addQuote = (id: string, owner: PaidCreditOwner, routerId: string, at: number) =>
      createPaidBenchmarkQuote(db, {
        id,
        owner,
        router: 'efficient',
        routerId,
        poolVersion: 'v1',
        engineIdentity: ENGINE,
        context: '{}',
        plan: '{}',
        estimateMicrodollars: 100,
        maximumMicrodollars: 100,
        planCases: 0,
        expiresAt: new Date(at + 600_000).toISOString(),
        now: at,
      });

    await addQuote('quote-started', alice, 'router-pool', now);
    await db.batch(
      startPaidBenchmarkRequestStatements(db, {
        quoteId: 'quote-started',
        requestId: 'request-started',
        actorUserId: 'actor-1',
        now,
      })
    );
    await addQuote('quote-expired-alice', alice, 'router-expired', now);
    await addQuote('quote-live-alice', alice, 'router-live', now);
    await addQuote('quote-expired-bob', bob, 'router-bob', now);
    const expired = new Date(now - 1_000).toISOString();
    sqlite
      .prepare(
        `UPDATE paid_benchmark_quotes SET expires_at = ?
        WHERE id IN ('quote-started', 'quote-expired-alice', 'quote-expired-bob')`
      )
      .run(expired);

    for (let index = 0; index < 4; index += 1)
      await addQuote(`quote-new-${index}`, alice, 'router-pool', now + 1_000 + index);

    const ids = (
      sqlite.prepare('SELECT id FROM paid_benchmark_quotes ORDER BY id').all() as { id: string }[]
    ).map(row => row.id);
    expect(ids).toEqual([
      'quote-expired-bob',
      'quote-live-alice',
      'quote-new-2',
      'quote-new-3',
      'quote-started',
    ]);
    expect(
      sqlite
        .prepare('SELECT started_request_id FROM paid_benchmark_quotes WHERE id = ?')
        .get('quote-started')
    ).toEqual({ started_request_id: 'request-started' });
  });

  it('reaps expired unstarted quotes via the partial expiry index', async () => {
    const now = Date.now();
    const expired = new Date(now - 60_000).toISOString();
    const live = new Date(now + 600_000).toISOString();
    const insert = sqlite.prepare(
      `INSERT INTO paid_benchmark_quotes (
        id, owner_type, owner_id, organization_id, router, router_id, pool_version,
        engine_identity, context, plan, estimate_microdollars, maximum_microdollars,
        plan_cases, expires_at, started_request_id, created_at, updated_at
      ) VALUES (?, 'user', ?, NULL, 'efficient', ?, 'v1', ?, '{}', '{}', 100, 100, 0, ?, ?, ?, ?)`
    );
    insert.run('quote-expired', 'user-1', 'router-1', ENGINE, expired, null, expired, expired);
    insert.run('quote-live', 'user-1', 'router-2', ENGINE, live, null, live, live);

    const plan = sqlite
      .prepare(
        `EXPLAIN QUERY PLAN
        SELECT id FROM paid_benchmark_quotes
        WHERE expires_at <= ? AND started_request_id IS NULL LIMIT ?`
      )
      .all(expired, 500) as { detail: string }[];
    expect(
      plan.some(row => row.detail.includes('IX_paid_benchmark_quotes_expires_unstarted'))
    ).toBe(true);

    expect(await deleteExpiredPaidBenchmarkQuotes(db, { before: now, limit: 500 })).toBe(1);
    expect(
      (
        sqlite.prepare('SELECT id FROM paid_benchmark_quotes ORDER BY id').all() as {
          id: string;
        }[]
      ).map(row => row.id)
    ).toEqual(['quote-live']);
  });
});

describe('progress', () => {
  let sqlite: DatabaseSync;
  let db: D1Database;

  beforeEach(() => {
    sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    db = sqliteD1(sqlite);
    seedRun(sqlite, 'run-1');
  });

  it('reports every case status, bounded pages and a stable cursor', async () => {
    await seedRequest(db, 'request-a', alice, 3);
    for (let rep = 0; rep < 3; rep++)
      await stage(db, 'request-a', key({ caseId: `case-${rep}`, rep }));
    await db.batch(activatePaidBenchmarkRequestStatements(db, { requestId: 'request-a' }));

    const first = await readPaidBenchmarkProgress(db, { requestId: 'request-a', limit: 2 });
    expect(first.status).toBe('active');
    if (first.status !== 'active') throw new Error('expected active progress');
    expect(first.counts).toEqual({
      queued: 3,
      running: 0,
      reused: 0,
      done: 0,
      failed: 0,
      paused: 0,
    });
    expect(first.cases).toHaveLength(2);
    expect(first.nextCursor).toEqual(expect.any(String));

    const second = await readPaidBenchmarkProgress(db, {
      requestId: 'request-a',
      limit: 2,
      cursor: first.nextCursor ?? undefined,
    });
    if (second.status !== 'active') throw new Error('expected active progress');
    expect(second.cases).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
  });

  it('returns empty for an unknown request', async () => {
    expect(await readPaidBenchmarkProgress(db, { requestId: 'missing' })).toEqual({
      status: 'empty',
    });
  });
});

describe('review regressions', () => {
  let sqlite: DatabaseSync;
  let db: D1Database;

  beforeEach(async () => {
    sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    db = sqliteD1(sqlite);
    seedRun(sqlite, 'run-1');
    seedChunk(sqlite, { chunkId: 'chunk-1', runId: 'run-1', token: 'token-1', slot: 1 });
    await seedRequest(db, 'request-a', alice);
    await enqueue(db, 'request-a');
    await claim(db, { runId: 'run-1', token: 'token-1' });
  });

  it('books a platform-covered receipt and leaves every owner total untouched', async () => {
    const run = await caseRun(db);
    await db.batch(platformCoverageStatements(db, { key: key() }));
    const paid = await payModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
      assignmentId: ASSIGNMENT_1,
      platformOrganizationId: 'org-benchmark',
    });
    await acceptUsage(db, {
      assignmentId: paid.assignmentId,
      usageId: USAGE_1,
      owner: alice,
      microdollars: 90,
      generation: run.generation,
      projectId: PLATFORM_PROJECT_ID,
      platformOrganizationId: 'org-benchmark',
    });
    const usage = usageOf(sqlite);
    expect(usage).toHaveLength(1);
    // A covered call belongs to no pool request, so it can never credit an owner's total.
    expect(usage[0]).toMatchObject({ request_id: '', platform_covered: 1 });
    expect(
      sqlite.prepare('SELECT SUM(charged_microdollars) AS total FROM paid_benchmark_requests').get()
    ).toEqual({ total: 0 });
  });

  it('rotates the ordinal on this model request only, not other requests trails', async () => {
    const run = await caseRun(db);
    // Another model request with a long trail must not inflate this one's ordinal.
    await payModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_2,
      assignmentId: ASSIGNMENT_2,
    });
    const selected = await selectModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
      assignmentId: ASSIGNMENT_1,
    });
    expect(selected?.state).toBe('selecting');
    const trail = sqlite
      .prepare(`SELECT ordinal, status FROM paid_model_request_attempts WHERE model_request_id = ?`)
      .get(UUID_1) as Record<string, unknown>;
    // First attempt for this request: ordinal 0, regardless of the other trail.
    expect(trail).toEqual({ ordinal: 0, status: 'selected' });
  });
});

describe('coverage generation participation', () => {
  let sqlite: DatabaseSync;
  let db: D1Database;

  beforeEach(async () => {
    sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    db = sqliteD1(sqlite);
    seedRun(sqlite, 'run-1');
    seedRun(sqlite, 'run-2');
    seedChunk(sqlite, { chunkId: 'chunk-1', runId: 'run-1', token: 'token-1', slot: 1 });
    seedChunk(sqlite, { chunkId: 'chunk-2', runId: 'run-2', token: 'token-2', slot: 2 });
    await seedRequest(db, 'request-a', alice);
    await seedRequest(db, 'request-b', bob);
  });

  /** Pause A's generation as unfunded and confirm the cancel, which unblocks a reclaim. */
  async function pauseAndConfirm(requestId: string, generation: number) {
    await db.batch(
      pausePaidUnfundedCaseStatements(db, {
        key: key(),
        generation: { runId: 'run-1', token: 'token-1', generation },
        funderRequestId: requestId,
        transitionId: `stop-${requestId}`,
      })
    );
    await markPaidCancellationDelivered(db, {
      engine_identity: ENGINE,
      model: MODEL,
      variant: '',
      rep: 0,
      case_id: CASE,
      generation,
      executor_run_id: 'run-1',
      executor_token: 'token-1',
      attempts: 0,
      slot: 1,
      attempt_started_at: null,
    });
  }

  it("never reports a reclaimed generation's Kilo cover on the old paused request", async () => {
    // A measures generation 2 and is paused unfunded. B reclaims the slot, Kilo joins the
    // new generation and pays for a call on it. A must not report that cover.
    await db.batch(enqueuePaidCaseStatements(db, { key: key(), requestId: 'request-a' }));
    await db.batch(activatePaidBenchmarkRequestStatements(db, { requestId: 'request-a' }));
    const first = await claim(db, { runId: 'run-1', token: 'token-1' });
    expect(first.outcome).toBe('started');
    await pauseAndConfirm('request-a', first.run?.generation ?? 0);

    await db.batch(
      enqueuePaidCaseBatchStatements(db, {
        requestId: 'request-b',
        cases: [key()],
        reclaim: true,
      })
    );
    await db.batch(activatePaidBenchmarkRequestStatements(db, { requestId: 'request-b' }));
    const second = await claim(db, { runId: 'run-2', token: 'token-2' });
    expect(second.outcome).toBe('started');
    const coveredGeneration = second.run?.generation ?? 0;
    expect(coveredGeneration).toBeGreaterThan(first.run?.generation ?? 0);

    await db.batch(platformCoverageStatements(db, { key: key() }));
    const paid = await payModelRequest(db, {
      generation: coveredGeneration,
      modelRequestId: UUID_1,
      assignmentId: ASSIGNMENT_1,
      platformOrganizationId: 'org-benchmark',
    });
    await acceptUsage(db, {
      assignmentId: paid.assignmentId,
      usageId: USAGE_1,
      owner: alice,
      microdollars: 90,
      generation: coveredGeneration,
      projectId: PLATFORM_PROJECT_ID,
      platformOrganizationId: 'org-benchmark',
    });

    const old = await readPaidBenchmarkProgress(db, { requestId: 'request-a' });
    const current = await readPaidBenchmarkProgress(db, { requestId: 'request-b' });
    if (old.status === 'empty' || current.status === 'empty') throw new Error('expected progress');
    // The old request keeps its own generation: no cover, no spend, nothing of B's.
    expect(old.kiloCoveredModelRequests).toBe(0);
    expect(old.kiloCoveredMicrodollars).toBe(0);
    expect(old.billedModelRequests).toBe(0);
    expect(old.chargedMicrodollars).toBe(0);
    // The generation that actually ran under Kilo sees it.
    expect(current.kiloCoveredModelRequests).toBe(1);
    expect(current.kiloCoveredMicrodollars).toBe(90);
    expect(current.chargedMicrodollars).toBe(0);
  });

  it('never reports a receipt for a generation the request did not join', async () => {
    // Guard direction of the same invariant, seeded directly: a covered receipt exists for
    // generation 1 (the reclaim fence keeps that out of a real reclaim today, because an
    // admitted covered call blocks it), and request B joins generation 3. The join is by
    // recorded participation, so the older receipt is never inherited no matter what a
    // future transition allows.
    await db.batch(enqueuePaidCaseStatements(db, { key: key(), requestId: 'request-a' }));
    await db.batch(activatePaidBenchmarkRequestStatements(db, { requestId: 'request-a' }));
    const first = await claim(db, { runId: 'run-1', token: 'token-1' });
    const oldGeneration = first.run?.generation ?? 0;
    sqlite
      .prepare(
        `INSERT INTO paid_attempt_usage (
          usage_id, model_request_id, request_id, engine_identity, model, variant, rep,
          case_id, generation, owner_type, owner_id, microdollars, platform_covered, created_at
        ) VALUES (?, 'prior-covered', '', ?, ?, '', 0, ?, ?, 'organization', 'org-benchmark',
          90, 1, '2026-01-01T00:00:00.000Z')`
      )
      .run(UUID_3, ENGINE, MODEL, CASE, oldGeneration);
    // Move the canonical run on and let B join that newer generation.
    sqlite
      .prepare(
        `UPDATE benchmark_case_runs SET generation = generation + 2, status = 'running',
          executor_run_id = 'run-2', executor_token = 'token-2', platform_covered = 0`
      )
      .run();
    await db.batch(enqueuePaidCaseStatements(db, { key: key(), requestId: 'request-b' }));
    await db.batch(activatePaidBenchmarkRequestStatements(db, { requestId: 'request-b' }));

    const bravo = await readPaidBenchmarkProgress(db, { requestId: 'request-b' });
    if (bravo.status === 'empty') throw new Error('expected progress');
    expect(bravo.kiloCoveredModelRequests).toBe(0);
    expect(bravo.kiloCoveredMicrodollars).toBe(0);
    expect(bravo.chargedMicrodollars).toBe(0);
  });

  it("freezes a closed parent's stale child during a live claim", async () => {
    // A live request claims the case while a closed request still holds a `queued` child row
    // (a crash or an older write path left it behind). The claim joins the live request to
    // the new generation and must leave the closed history byte-identical.
    await db.batch(enqueuePaidCaseStatements(db, { key: key(), requestId: 'request-a' }));
    await db.batch(activatePaidBenchmarkRequestStatements(db, { requestId: 'request-a' }));
    sqlite
      .prepare(`UPDATE paid_benchmark_requests SET status = 'completed' WHERE id = 'request-b'`)
      .run();
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_request_cases (
          request_id, engine_identity, model, variant, rep, case_id, status, generation,
          covered_by_kilo, charged_microdollars, reason, updated_at
        ) VALUES ('request-b', ?, ?, '', 0, ?, 'queued', NULL, 0, 0, NULL,
          '2026-01-01T00:00:00.000Z')`
      )
      .run(ENGINE, MODEL, CASE);
    const closed = () =>
      sqlite
        .prepare(
          `SELECT status, generation, updated_at FROM paid_benchmark_request_cases
          WHERE request_id = 'request-b'`
        )
        .get();
    const before = closed();

    const claimA = await claim(db, { runId: 'run-1', token: 'token-1' });
    expect(claimA.outcome).toBe('started');
    const generation = claimA.run?.generation ?? 0;
    expect(
      sqlite
        .prepare(
          `SELECT generation FROM paid_benchmark_request_cases WHERE request_id = 'request-a'`
        )
        .get()
    ).toEqual({ generation });
    expect(closed()).toEqual(before);
  });

  it('reports Kilo cover to a request first staged onto an already running covered case', async () => {
    // The platform run owns the execution and Kilo covers it; a user request stages onto
    // that same running generation. It participates in that generation, so it sees the cover.
    await db.batch(enqueuePaidCaseStatements(db, { key: key(), requestId: 'request-a' }));
    const platformClaim = await claim(db, { runId: 'run-1', token: 'token-1', platform: true });
    expect(platformClaim.outcome).toBe('started');
    const generation = platformClaim.run?.generation ?? 0;

    const staged = await stage(db, 'request-b');
    expect(staged).toBeDefined();
    const joined = sqlite
      .prepare(
        `SELECT generation, status FROM paid_benchmark_request_cases WHERE request_id = 'request-b'`
      )
      .get() as { generation: number; status: string };
    expect(joined).toEqual({ generation, status: 'queued' });

    const paid = await payModelRequest(db, {
      generation,
      modelRequestId: UUID_1,
      assignmentId: ASSIGNMENT_1,
      platformOrganizationId: 'org-benchmark',
    });
    await acceptUsage(db, {
      assignmentId: paid.assignmentId,
      usageId: USAGE_1,
      owner: alice,
      microdollars: 90,
      generation,
      projectId: PLATFORM_PROJECT_ID,
      platformOrganizationId: 'org-benchmark',
    });

    const progress = await readPaidBenchmarkProgress(db, { requestId: 'request-b' });
    if (progress.status === 'empty') throw new Error('expected progress');
    expect(progress.kiloCoveredModelRequests).toBe(1);
    expect(progress.kiloCoveredMicrodollars).toBe(90);
    expect(progress.chargedMicrodollars).toBe(0);
  });

  it('keeps a late covered receipt for the generation a paused request participated in', async () => {
    // A joins generation 2, Kilo covers it and a call is admitted, then A is paused before
    // the receipt lands. The late receipt still belongs to A's own generation, so A sees it
    // after the pause and no other request gains it.
    await db.batch(enqueuePaidCaseStatements(db, { key: key(), requestId: 'request-a' }));
    await db.batch(activatePaidBenchmarkRequestStatements(db, { requestId: 'request-a' }));
    const claimA = await claim(db, { runId: 'run-1', token: 'token-1' });
    const generation = claimA.run?.generation ?? 0;
    await db.batch(platformCoverageStatements(db, { key: key() }));
    const paid = await payModelRequest(db, {
      generation,
      modelRequestId: UUID_1,
      assignmentId: ASSIGNMENT_1,
      platformOrganizationId: 'org-benchmark',
    });
    await db.batch(
      pausePaidBenchmarkRequestStatements(db, { requestId: 'request-a', reason: 'owner' })
    );

    await acceptUsage(db, {
      assignmentId: paid.assignmentId,
      usageId: USAGE_1,
      owner: alice,
      microdollars: 90,
      generation,
      projectId: PLATFORM_PROJECT_ID,
      platformOrganizationId: 'org-benchmark',
    });

    const paused = await readPaidBenchmarkProgress(db, { requestId: 'request-a' });
    if (paused.status !== 'paused') throw new Error(`expected paused, got ${paused.status}`);
    expect(paused.kiloCoveredModelRequests).toBe(1);
    expect(paused.kiloCoveredMicrodollars).toBe(90);
    expect(paused.chargedMicrodollars).toBe(0);
  });
});

describe('shared case progress attribution', () => {
  let sqlite: DatabaseSync;
  let db: D1Database;

  beforeEach(async () => {
    sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    db = sqliteD1(sqlite);
    seedRun(sqlite, 'run-1');
    seedChunk(sqlite, { chunkId: 'chunk-1', runId: 'run-1', token: 'token-1', slot: 1 });
    await seedRequest(db, 'request-a', alice);
    await seedRequest(db, 'request-b', bob);
    for (const id of ['request-a', 'request-b'])
      await db.batch(enqueuePaidCaseStatements(db, { key: key(), requestId: id }));
    for (const id of ['request-a', 'request-b'])
      await db.batch(activatePaidBenchmarkRequestStatements(db, { requestId: id }));
    await claim(db, { runId: 'run-1', token: 'token-1' });
  });

  it("does not bill or pend one request for another owner's call", async () => {
    const run = await caseRun(db);
    const paid = await payModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
      assignmentId: ASSIGNMENT_1,
    });
    // Alpha paid this call; Bravo shares the case and has an outstanding admitted call of
    // its own, which must not appear in Alpha's pending count and vice versa.
    await acceptUsage(db, {
      assignmentId: paid.assignmentId,
      usageId: USAGE_1,
      owner: { ownerType: paid.row?.owner_type ?? 'user', ownerId: paid.row?.owner_id as string },
      microdollars: 40,
      generation: run.generation,
    });
    const alpha = await readPaidBenchmarkProgress(db, { requestId: 'request-a' });
    const bravo = await readPaidBenchmarkProgress(db, { requestId: 'request-b' });
    if (alpha.status !== 'active' || bravo.status !== 'active')
      throw new Error('expected active progress');

    const owner = paid.row?.owner_id;
    const payer = owner === 'alice' ? alpha : bravo;
    const other = owner === 'alice' ? bravo : alpha;
    expect(payer.billedModelRequests).toBe(1);
    expect(payer.chargedMicrodollars).toBe(40);
    expect(other.billedModelRequests).toBe(0);
    expect(other.chargedMicrodollars).toBe(0);
    expect(other.pendingModelRequests).toBe(0);
  });

  it('projects exact per-case owner amounts and never charges Kilo to the owner', async () => {
    // Two cases: one is billed to this owner, the other is not. A covered receipt lands on
    // the billed case (Kilo paid a later call on it) and an admitted Kilo call has no
    // receipt yet. Only the owner's own billed amount may appear per case.
    const run = await caseRun(db);
    const secondKey = key({ caseId: 'case-2' });
    sqlite
      .prepare(
        `INSERT INTO benchmark_case_runs (
          engine_identity, model, variant, rep, case_id, status, generation, executor_run_id,
          executor_token, platform_covered, result_usable, created_at, updated_at, started_at
        ) VALUES (?, ?, '', 0, 'case-2', 'running', ?, 'run-1', 'token-1', 0, 0, ?, ?, ?)`
      )
      .run(
        ENGINE,
        MODEL,
        run.generation,
        '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z'
      );
    await db.batch(enqueuePaidCaseStatements(db, { key: secondKey, requestId: 'request-a' }));

    // The owner pays 40 for case-1 and 7 for case-2, each through the real selection,
    // admission and receipt path keyed by its own case.
    for (const [caseKey, modelRequestId, usageId, assignmentId, microdollars] of [
      [key(), UUID_1, USAGE_1, ASSIGNMENT_1, 40],
      [secondKey, UUID_2, USAGE_2, ASSIGNMENT_2, 7],
    ] as const) {
      const selected = await selectModelRequest(db, {
        key: caseKey,
        generation: run.generation,
        modelRequestId,
        assignmentId,
        usageId,
      });
      expect(selected?.state).toBe('selecting');
      await admitModelRequest(db, {
        key: caseKey,
        generation: run.generation,
        modelRequestId,
        assignmentId,
      });
      await db.batch(
        acceptPaidAttemptUsageStatements(db, {
          assignmentId,
          usageId,
          microdollars,
          expected: {
            owner: alice,
            model: MODEL,
            variant: '',
            caseId: caseKey.caseId,
            generation: run.generation,
            projectId: POOL_PROJECT_ID,
          },
        })
      );
    }

    const progress = await readPaidBenchmarkProgress(db, { requestId: 'request-a' });
    if (progress.status === 'empty') throw new Error('expected progress');
    expect(progress.chargedMicrodollars).toBe(47);
    const byCase = new Map(progress.cases.map(entry => [entry.caseId, entry]));
    expect(byCase.get('case-1')).toMatchObject({
      chargedMicrodollars: 40,
      billedModelRequests: 1,
      kiloCoveredMicrodollars: 0,
      coveredByKilo: false,
    });
    expect(byCase.get('case-2')).toMatchObject({
      chargedMicrodollars: 7,
      billedModelRequests: 1,
      kiloCoveredMicrodollars: 0,
    });

    // Kilo covers a later call on case-1 only. That amount is Kilo's, and the case is now
    // labelled covered because a covered receipt really exists for its generation.
    await db.batch(platformCoverageStatements(db, { key: key() }));
    const covered = await payModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_3,
      assignmentId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      usageId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      platformOrganizationId: 'org-benchmark',
    });
    await acceptUsage(db, {
      assignmentId: covered.assignmentId,
      usageId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      owner: alice,
      microdollars: 90,
      generation: run.generation,
      projectId: PLATFORM_PROJECT_ID,
      platformOrganizationId: 'org-benchmark',
    });

    const after = await readPaidBenchmarkProgress(db, { requestId: 'request-a' });
    if (after.status === 'empty') throw new Error('expected progress');
    const afterByCase = new Map(after.cases.map(entry => [entry.caseId, entry]));
    // The owner's charge is unchanged by Kilo's spend, and the Kilo amount is separate.
    expect(afterByCase.get('case-1')).toMatchObject({
      chargedMicrodollars: 40,
      kiloCoveredModelRequests: 1,
      kiloCoveredMicrodollars: 90,
      coveredByKilo: true,
    });
    expect(afterByCase.get('case-2')).toMatchObject({
      chargedMicrodollars: 7,
      kiloCoveredMicrodollars: 0,
      coveredByKilo: false,
    });
    expect(after.chargedMicrodollars).toBe(47);
    expect(after.kiloCoveredMicrodollars).toBe(90);
  });

  it('still shows genuine live Kilo coverage on a shared case', async () => {
    const run = await caseRun(db);
    await db.batch(platformCoverageStatements(db, { key: key() }));
    const paid = await payModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
      assignmentId: ASSIGNMENT_1,
      platformOrganizationId: 'org-benchmark',
    });
    await acceptUsage(db, {
      assignmentId: paid.assignmentId,
      usageId: USAGE_1,
      owner: alice,
      microdollars: 90,
      generation: run.generation,
      projectId: PLATFORM_PROJECT_ID,
      platformOrganizationId: 'org-benchmark',
    });
    const progress = await readPaidBenchmarkProgress(db, { requestId: 'request-b' });
    if (progress.status !== 'active') throw new Error('expected active progress');
    // Bravo shares this case, so it sees live Kilo coverage without any owner charge.
    expect(progress.kiloCoveredModelRequests).toBe(1);
    expect(progress.kiloCoveredMicrodollars).toBe(90);
    expect(progress.billedModelRequests).toBe(0);
    expect(progress.chargedMicrodollars).toBe(0);
  });

  it('does not show coverage for a case satisfied by a reused historical result', async () => {
    // A reused case is not live coverage, even if some covered receipt exists for it.
    sqlite
      .prepare(
        `UPDATE paid_benchmark_request_cases SET status = 'reused'
        WHERE request_id = 'request-b'`
      )
      .run();
    sqlite
      .prepare(
        `INSERT INTO paid_attempt_usage (
          usage_id, model_request_id, request_id, engine_identity, model, variant, rep,
          case_id, generation, owner_type, owner_id, microdollars, platform_covered, created_at
        ) VALUES ('hist-1', 'hist', 'request-a', ?, ?, '', 0, ?, 1, 'organization', 'org',
          50, 1, '2026-11-20T00:00:00.000Z')`
      )
      .run(ENGINE, MODEL, CASE);
    const progress = await readPaidBenchmarkProgress(db, { requestId: 'request-b' });
    if (progress.status !== 'active') throw new Error('expected active progress');
    expect(progress.kiloCoveredModelRequests).toBe(0);
    expect(progress.kiloCoveredMicrodollars).toBe(0);
  });
});

describe('pins outbox retry', () => {
  let sqlite: DatabaseSync;
  let db: D1Database;

  beforeEach(() => {
    sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    db = sqliteD1(sqlite);
    seedRun(sqlite, 'run-1');
  });

  it('retries instead of dead-lettering a bookkeeping intent', async () => {
    await seedRequest(db, 'request-a', alice);
    await enqueue(db, 'request-a');
    await db.batch(completePaidBenchmarkRequestStatements(db, { requestId: 'request-a' }));
    await db.batch([enqueuePaidPoolPinsStatement(db, { requestId: 'request-a' })]);

    const [pins] = await claimPaidBillingOutbox(db, { limit: 10 });
    expect(pins).toMatchObject({ kind: 'pins', amount_microdollars: 0 });
    await failPaidBillingOutbox(db, { id: pins.id, error: 'controller down' });
    expect(await claimPaidBillingOutbox(db, { limit: 10 })).toEqual([]);

    await markPaidBillingOutboxDelivered(db, { ids: [pins.id] });
    expect(await claimPaidBillingOutbox(db, { limit: 10 })).toEqual([]);
  });
});

describe('unreconciled serving-pair refusal', () => {
  let sqlite: DatabaseSync;
  let db: D1Database;

  beforeEach(() => {
    sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    db = sqliteD1(sqlite);
  });

  it('uses the shared guarded failure and keeps a preparing sibling request alive', async () => {
    await seedRequest(db, 'request-a', alice);
    await seedRequest(db, 'request-b', bob);
    const at = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare(
        `UPDATE paid_benchmark_requests
        SET status = 'active', pause_reason = 'funding', failure_retryable = 0
        WHERE id = 'request-a'`
      )
      .run();
    sqlite
      .prepare(`UPDATE paid_benchmark_requests SET status = 'preparing' WHERE id = 'request-b'`)
      .run();
    for (const requestId of ['request-a', 'request-b'])
      sqlite
        .prepare(
          `INSERT INTO paid_benchmark_request_cases (
            request_id, engine_identity, model, variant, rep, case_id, status, updated_at
          ) VALUES (?, ?, ?, '', 0, ?, 'queued', ?)`
        )
        .run(requestId, ENGINE, MODEL, CASE, at);
    sqlite
      .prepare(
        `INSERT INTO benchmark_case_runs (
          engine_identity, model, variant, rep, case_id, status, generation,
          executor_run_id, executor_token, platform_covered, created_at, updated_at
        ) VALUES (?, ?, '', 0, ?, 'running', 1, 'run-1', 'token-1', 0, ?, ?)`
      )
      .run(ENGINE, MODEL, CASE, at, at);

    await db.batch(
      failUnreconciledServingPairStatements(db, {
        requestId: 'request-a',
        pairs: [{ model: MODEL, variant: '' }],
        router: 'efficient',
        engineIdentity: ENGINE,
        repetitions: 1,
        now: Date.parse(at),
      })
    );

    expect(
      sqlite
        .prepare(
          'SELECT status, pause_reason, failure_retryable FROM paid_benchmark_requests WHERE id = ?'
        )
        .get('request-a')
    ).toEqual({ status: 'failed', pause_reason: null, failure_retryable: 1 });
    expect(
      sqlite
        .prepare(
          `SELECT status FROM benchmark_case_runs
          WHERE engine_identity = ? AND model = ? AND variant = '' AND rep = 0 AND case_id = ?`
        )
        .get(ENGINE, MODEL, CASE)
    ).toEqual({ status: 'running' });
    expect(
      sqlite
        .prepare(
          `SELECT status FROM paid_benchmark_request_cases
          WHERE request_id = 'request-a' AND engine_identity = ? AND model = ? AND case_id = ?`
        )
        .get(ENGINE, MODEL, CASE)
    ).toEqual({ status: 'failed' });
  });
});

describe('canonical spend and live case status', () => {
  let sqlite: DatabaseSync;
  let db: D1Database;

  beforeEach(async () => {
    sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    db = sqliteD1(sqlite);
    seedRun(sqlite, 'run-1');
    seedChunk(sqlite, { chunkId: 'chunk-1', runId: 'run-1', token: 'token-1', slot: 1 });
    await seedRequest(db, 'request-a', alice);
    await enqueue(db, 'request-a');
    await claim(db, { runId: 'run-1', token: 'token-1' });
  });

  it('derives progress spend from canonical receipts despite drifted mirrors', async () => {
    const run = await caseRun(db);
    const paid = await payModelRequest(db, {
      generation: run.generation,
      modelRequestId: UUID_1,
    });
    await acceptUsage(db, {
      assignmentId: paid.assignmentId,
      usageId: USAGE_1,
      owner: alice,
      microdollars: 40,
      generation: run.generation,
    });
    // Drift both denormalized spend mirrors: neither may influence any reader.
    sqlite
      .prepare(
        `UPDATE paid_benchmark_requests SET charged_microdollars = 999 WHERE id = 'request-a'`
      )
      .run();
    sqlite
      .prepare(
        `UPDATE paid_benchmark_request_cases SET charged_microdollars = 777
        WHERE request_id = 'request-a'`
      )
      .run();

    const progress = await readPaidBenchmarkProgress(db, { requestId: 'request-a' });
    if (progress.status === 'empty') throw new Error('expected progress');
    expect(progress.chargedMicrodollars).toBe(40);
    expect(progress.cases[0]?.chargedMicrodollars).toBe(40);
  });

  it('derives live running and terminal status from canonical runs while preserving closed rows', async () => {
    const run = await caseRun(db);
    // Claiming the canonical run never rewrote the display row: it is still queued.
    expect(
      sqlite
        .prepare(`SELECT status FROM paid_benchmark_request_cases WHERE request_id = 'request-a'`)
        .get()
    ).toEqual({ status: 'queued' });

    const running = await readPaidBenchmarkProgress(db, { requestId: 'request-a' });
    if (running.status === 'empty') throw new Error('expected progress');
    expect(running.status).toBe('active');
    expect(running.counts.running).toBe(1);
    expect(running.counts.queued).toBe(0);
    expect(running.cases[0]?.status).toBe('running');

    sqlite
      .prepare(
        `UPDATE benchmark_case_runs SET status = 'failed', failure_reason = 'provider down'
        WHERE generation = ?`
      )
      .run(run.generation);
    const failed = await readPaidBenchmarkProgress(db, { requestId: 'request-a' });
    if (failed.status === 'empty') throw new Error('expected progress');
    expect(failed.counts.failed).toBe(1);
    expect(failed.counts.running).toBe(0);
    expect(failed.cases[0]).toMatchObject({ status: 'failed', reason: 'provider down' });

    // A closed request keeps its recorded queued row even while the canonical run is live.
    sqlite
      .prepare(
        `UPDATE benchmark_case_runs SET status = 'running', failure_reason = NULL
        WHERE generation = ?`
      )
      .run(run.generation);
    sqlite
      .prepare(`UPDATE paid_benchmark_requests SET status = 'completed' WHERE id = 'request-a'`)
      .run();
    const closed = await readPaidBenchmarkProgress(db, { requestId: 'request-a' });
    if (closed.status === 'empty') throw new Error('expected progress');
    expect(closed.status).toBe('completed');
    expect(closed.counts.queued).toBe(1);
    expect(closed.counts.running).toBe(0);
    expect(closed.cases[0]?.status).toBe('queued');
  });

  it('derives active-request liveness from canonical runs despite stale mirrored rows', async () => {
    const run = await caseRun(db);
    expect(await readActiveRequestLiveness(db, 'request-a')).toEqual({
      live: true,
      usable: false,
      backfillQueued: false,
    });

    // The mirror is still queued while its canonical run settled with a usable result, and no
    // migration backfill row exists to repair it: raw status would report live=true/usable=false.
    sqlite
      .prepare(
        `UPDATE benchmark_case_runs SET status = 'settled', result_usable = 1
        WHERE generation = ?`
      )
      .run(run.generation);
    expect(await readActiveRequestLiveness(db, 'request-a')).toEqual({
      live: false,
      usable: true,
      backfillQueued: false,
    });
    const batch = await readActiveRequestLivenessBatch(db, ['request-a', 'request-missing']);
    expect(batch.get('request-a')).toEqual({
      live: false,
      usable: true,
      backfillQueued: false,
    });
    expect(batch.get('request-missing')).toEqual({
      live: false,
      usable: false,
      backfillQueued: false,
    });

    // A recorded failed row is usable when its canonical run proves a usable result.
    sqlite
      .prepare(
        `UPDATE paid_benchmark_request_cases SET status = 'failed'
        WHERE request_id = 'request-a'`
      )
      .run();
    expect(await readActiveRequestLiveness(db, 'request-a')).toMatchObject({
      live: false,
      usable: true,
    });
    // A recorded failed row whose canonical run is unusable is neither live nor usable.
    sqlite
      .prepare(
        `UPDATE benchmark_case_runs SET status = 'failed', result_usable = 0
        WHERE generation = ?`
      )
      .run(run.generation);
    expect(await readActiveRequestLiveness(db, 'request-a')).toMatchObject({
      live: false,
      usable: false,
    });

    // A queued mirror whose canonical run failed is no longer live even without backfill.
    sqlite
      .prepare(
        `UPDATE paid_benchmark_request_cases SET status = 'queued'
        WHERE request_id = 'request-a'`
      )
      .run();
    expect(await readActiveRequestLiveness(db, 'request-a')).toEqual({
      live: false,
      usable: false,
      backfillQueued: false,
    });
  });

  it('keeps active-request liveness scoped to canonical generations and recorded rows', async () => {
    const run = await caseRun(db);

    // A newer-generation mirror row never adopts an older run's settled status.
    sqlite
      .prepare(
        `UPDATE paid_benchmark_request_cases SET generation = ?
        WHERE request_id = 'request-a'`
      )
      .run(run.generation + 1);
    sqlite
      .prepare(
        `UPDATE benchmark_case_runs SET status = 'settled', result_usable = 1
        WHERE generation = ?`
      )
      .run(run.generation);
    expect(await readActiveRequestLiveness(db, 'request-a')).toEqual({
      live: true,
      usable: false,
      backfillQueued: false,
    });

    // A missing canonical run leaves a queued mirror live and still allows the legacy queue.
    sqlite.prepare(`DELETE FROM benchmark_case_runs WHERE generation = ?`).run(run.generation);
    sqlite
      .prepare(
        `UPDATE paid_benchmark_request_cases SET generation = ?
        WHERE request_id = 'request-a'`
      )
      .run(run.generation);
    sqlite
      .prepare(`INSERT INTO paid_benchmark_display_backfill (request_id) VALUES ('request-a')`)
      .run();
    expect(await readActiveRequestLiveness(db, 'request-a')).toEqual({
      live: true,
      usable: false,
      backfillQueued: true,
    });

    // A recorded done/reused row stays usable without a matching canonical run; a recorded
    // paused row stays neither live nor usable.
    sqlite
      .prepare(
        `UPDATE paid_benchmark_request_cases SET status = 'done'
        WHERE request_id = 'request-a'`
      )
      .run();
    expect(await readActiveRequestLiveness(db, 'request-a')).toMatchObject({
      live: false,
      usable: true,
    });
    sqlite
      .prepare(
        `UPDATE paid_benchmark_request_cases SET status = 'paused'
        WHERE request_id = 'request-a'`
      )
      .run();
    expect(await readActiveRequestLiveness(db, 'request-a')).toMatchObject({
      live: false,
      usable: false,
    });
  });

  it('treats a late usable terminal run as done with no reason', async () => {
    const run = await caseRun(db);
    sqlite
      .prepare(
        `UPDATE benchmark_case_runs
        SET status = 'failed', result_usable = 1, failure_reason = 'provider down'
        WHERE generation = ?`
      )
      .run(run.generation);
    const queued = await readPaidBenchmarkProgress(db, { requestId: 'request-a' });
    if (queued.status === 'empty') throw new Error('expected progress');
    expect(queued.counts).toMatchObject({ done: 1, failed: 0 });
    expect(queued.cases[0]).toMatchObject({ status: 'done', reason: null });

    // A recorded failed row is likewise promoted when the terminal run proves usable.
    sqlite
      .prepare(
        `UPDATE paid_benchmark_request_cases SET status = 'failed', reason = 'stale'
        WHERE request_id = 'request-a'`
      )
      .run();
    const promoted = await readPaidBenchmarkProgress(db, { requestId: 'request-a' });
    if (promoted.status === 'empty') throw new Error('expected progress');
    expect(promoted.counts).toMatchObject({ done: 1, failed: 0 });
    expect(promoted.cases[0]).toMatchObject({ status: 'done', reason: null });
  });

  it('uses the fixed unusable reason when a settled run recorded no failure reason', async () => {
    const run = await caseRun(db);
    sqlite
      .prepare(
        `UPDATE benchmark_case_runs
        SET status = 'settled', result_usable = 0, failure_reason = NULL
        WHERE generation = ?`
      )
      .run(run.generation);
    sqlite
      .prepare(
        `UPDATE paid_benchmark_request_cases SET status = 'queued', reason = 'stale reason'
        WHERE request_id = 'request-a'`
      )
      .run();
    const failed = await readPaidBenchmarkProgress(db, { requestId: 'request-a' });
    if (failed.status === 'empty') throw new Error('expected progress');
    expect(failed.counts).toMatchObject({ done: 0, failed: 1 });
    expect(failed.cases[0]).toMatchObject({
      status: 'failed',
      reason: PAID_CASE_UNUSABLE_REASON,
    });
  });

  it('preserves a failed display row under a cancelled canonical run', async () => {
    const run = await caseRun(db);
    await db.batch(
      terminalizeCaseGenerationStatements(db, {
        key: key(),
        generation: { runId: 'run-1', token: 'token-1', generation: run.generation },
        reason: 'This case reached its per-generation inference limit.',
        transitionId: 'limit-1',
      })
    );
    const progress = await readPaidBenchmarkProgress(db, { requestId: 'request-a' });
    if (progress.status === 'empty') throw new Error('expected progress');
    expect(progress.counts).toMatchObject({ failed: 1, paused: 0 });
    expect(progress.cases[0]).toMatchObject({
      status: 'failed',
      reason: 'This case reached its per-generation inference limit.',
    });
  });

  it('keeps a cancelled run paused for a recorded paused display row', async () => {
    const run = await caseRun(db);
    await db.batch(
      cancelPaidCaseStatements(db, {
        key: key(),
        generation: { runId: 'run-1', token: 'token-1', generation: run.generation },
        reason: 'Platform run cancelled by an operator.',
        transitionId: 'cancel-1',
      })
    );
    const progress = await readPaidBenchmarkProgress(db, { requestId: 'request-a' });
    if (progress.status === 'empty') throw new Error('expected progress');
    expect(progress.counts).toMatchObject({ failed: 0, paused: 1 });
    expect(progress.cases[0]).toMatchObject({
      status: 'paused',
      reason: 'Platform run cancelled by an operator.',
    });
  });

  it('aligns paused-request and legacy-generation rows with canonical terminal runs', async () => {
    const run = await caseRun(db);
    sqlite
      .prepare(`UPDATE paid_benchmark_requests SET status = 'paused' WHERE id = 'request-a'`)
      .run();
    sqlite
      .prepare(
        `UPDATE benchmark_case_runs
        SET status = 'settled', result_usable = 0, failure_reason = NULL
        WHERE generation = ?`
      )
      .run(run.generation);
    const paused = await readPaidBenchmarkProgress(db, { requestId: 'request-a' });
    if (paused.status === 'empty') throw new Error('expected progress');
    expect(paused.counts).toMatchObject({ failed: 1, queued: 0, paused: 0 });
    expect(paused.cases[0]).toMatchObject({
      status: 'failed',
      reason: PAID_CASE_UNUSABLE_REASON,
    });

    // A legacy null generation follows the canonical slot, as do older generations.
    sqlite
      .prepare(`UPDATE paid_benchmark_requests SET status = 'active' WHERE id = 'request-a'`)
      .run();
    sqlite
      .prepare(
        `UPDATE benchmark_case_runs SET status = 'failed', failure_reason = 'legacy failure'
        WHERE generation = ?`
      )
      .run(run.generation);
    sqlite
      .prepare(
        `UPDATE paid_benchmark_request_cases SET generation = NULL
        WHERE request_id = 'request-a'`
      )
      .run();
    const legacy = await readPaidBenchmarkProgress(db, { requestId: 'request-a' });
    if (legacy.status === 'empty') throw new Error('expected progress');
    expect(legacy.cases[0]).toMatchObject({ status: 'failed', reason: 'legacy failure' });

    sqlite
      .prepare(
        `UPDATE paid_benchmark_request_cases SET generation = ?
        WHERE request_id = 'request-a'`
      )
      .run(run.generation - 1);
    sqlite
      .prepare(
        `UPDATE benchmark_case_runs SET failure_reason = 'older generation'
        WHERE generation = ?`
      )
      .run(run.generation);
    const older = await readPaidBenchmarkProgress(db, { requestId: 'request-a' });
    if (older.status === 'empty') throw new Error('expected progress');
    expect(older.cases[0]).toMatchObject({ status: 'failed', reason: 'older generation' });

    // A row from a newer generation stays untouched.
    sqlite
      .prepare(
        `UPDATE paid_benchmark_request_cases SET generation = ?
        WHERE request_id = 'request-a'`
      )
      .run(run.generation + 1);
    const newer = await readPaidBenchmarkProgress(db, { requestId: 'request-a' });
    if (newer.status === 'empty') throw new Error('expected progress');
    expect(newer.counts).toMatchObject({ queued: 1, failed: 0 });
    expect(newer.cases[0]?.status).toBe('queued');
  });
});

describe('guarded request-case display transitions', () => {
  let sqlite: DatabaseSync;
  let db: D1Database;
  const at = '2026-12-01T00:00:00.000Z';

  beforeEach(() => {
    sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    db = sqliteD1(sqlite);
    sqlite
      .prepare(
        `INSERT INTO benchmark_case_runs (engine_identity, model, variant, rep, case_id, status,
          generation, executor_run_id, executor_token, platform_covered, result_usable,
          created_at, updated_at)
        VALUES (?, ?, '', 0, ?, 'running', 2, 'run-1', 'token-1', 0, 0, ?, ?)`
      )
      .run(ENGINE, MODEL, CASE, at, at);
    const rows: Array<{
      id: string;
      requestStatus: string;
      rowStatus: string;
      generation: number | null;
    }> = [
      { id: 'req-recorded-done', requestStatus: 'active', rowStatus: 'done', generation: 1 },
      { id: 'req-recorded-reused', requestStatus: 'active', rowStatus: 'reused', generation: 1 },
      { id: 'req-newer', requestStatus: 'paused', rowStatus: 'queued', generation: 5 },
      { id: 'req-frozen', requestStatus: 'completed', rowStatus: 'queued', generation: 1 },
      { id: 'req-live', requestStatus: 'active', rowStatus: 'running', generation: 1 },
      { id: 'req-legacy', requestStatus: 'paused', rowStatus: 'queued', generation: null },
    ];
    for (const row of rows) {
      sqlite
        .prepare(
          `INSERT INTO paid_benchmark_requests (id, owner_type, owner_id, router, router_id,
            pool_version, engine_identity, status, quote_id, estimate_microdollars,
            maximum_microdollars, actor_user_id, context, created_at, updated_at)
          VALUES (?, 'user', 'u', 'efficient', ?, 'v', ?, ?, 'q', 0, 0, 'u', '{}', ?, ?)`
        )
        .run(row.id, `router-${row.id}`, ENGINE, row.requestStatus, at, at);
      sqlite
        .prepare(
          `INSERT INTO paid_benchmark_request_cases (request_id, engine_identity, model, variant,
            rep, case_id, status, generation, covered_by_kilo, charged_microdollars, updated_at)
          VALUES (?, ?, ?, '', 0, ?, ?, ?, 0, 0, ?)`
        )
        .run(row.id, ENGINE, MODEL, CASE, row.rowStatus, row.generation, at);
    }
  });

  afterEach(() => sqlite.close());

  function statuses() {
    return Object.fromEntries(
      (
        sqlite
          .prepare(
            `SELECT request_id, status, reason FROM paid_benchmark_request_cases
            ORDER BY request_id`
          )
          .all() as Array<{ request_id: string; status: string; reason: string | null }>
      ).map(row => [row.request_id, row] as const)
    );
  }

  it('cancel moves only live rows of live requests at or below the canonical generation', async () => {
    await db.batch(
      cancelPaidCaseStatements(db, {
        key: key(),
        generation: { runId: 'run-1', token: 'token-1', generation: 2 },
        reason: 'cancelled',
        transitionId: 'transition-cancel',
        now: Date.parse(at),
      })
    );
    expect(statuses()).toMatchObject({
      'req-recorded-done': { status: 'done' },
      'req-recorded-reused': { status: 'reused' },
      'req-newer': { status: 'queued' },
      'req-frozen': { status: 'queued' },
      'req-live': { status: 'paused', reason: 'cancelled' },
      'req-legacy': { status: 'paused', reason: 'cancelled' },
    });
  });

  it('terminalize moves only live rows of live requests at or below the canonical generation', async () => {
    await db.batch(
      terminalizeCaseGenerationStatements(db, {
        key: key(),
        generation: { runId: 'run-1', token: 'token-1', generation: 2 },
        reason: 'limit reached',
        transitionId: 'transition-limit',
        now: Date.parse(at),
      })
    );
    expect(statuses()).toMatchObject({
      'req-recorded-done': { status: 'done' },
      'req-recorded-reused': { status: 'reused' },
      'req-newer': { status: 'queued' },
      'req-frozen': { status: 'queued' },
      'req-live': { status: 'failed', reason: 'limit reached' },
      'req-legacy': { status: 'failed', reason: 'limit reached' },
    });
  });

  it('unfunded pause moves only live rows of live requests at or below the canonical generation', async () => {
    await db.batch(
      pausePaidUnfundedCaseStatements(db, {
        key: key(),
        generation: { runId: 'run-1', token: 'token-1', generation: 2 },
        funderRequestId: 'req-live',
        transitionId: 'transition-no-funds',
        now: Date.parse(at),
      })
    );
    expect(statuses()).toMatchObject({
      'req-recorded-done': { status: 'done' },
      'req-recorded-reused': { status: 'reused' },
      'req-newer': { status: 'queued' },
      'req-frozen': { status: 'queued' },
      'req-live': { status: 'paused', reason: 'no_funds' },
      'req-legacy': { status: 'paused', reason: 'no_funds' },
    });
  });
});
