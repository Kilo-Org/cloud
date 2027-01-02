import type { PaidBenchmarkProgress } from './paid-benchmark-test-harness';
import { describe, it, expect, vi } from 'vitest';
import {
  PaidBenchmarkQuoteSchema,
  sqliteD1,
  PAID_RUN_TERMINAL_INCOMPLETE_REASON,
  finishPaidBenchmarkRequest,
  reconcilePaidBenchmarkRequests,
  selectPaidModelRequestPayerStatements,
  completePaidCaseStatements,
  failPaidCasesForUnavailablePairStatements,
  paidRunIdForRequest,
  CATALOG,
  ENGINE,
  CASES,
  SLOTS,
  ROUTER_ID,
  CONTEXT,
  db,
  sqlite,
  pins,
  parseBody,
  json,
  catalog,
  paidBindings,
  post,
  quote,
  startRequest,
  progressRequest,
  startResult,
  startedRequestId,
  progressBody,
  countRows,
  requestRow,
  paidRequestRow,
  setCatalog,
  setupPaidBenchmarkHarness,
} from './paid-benchmark-test-harness';

setupPaidBenchmarkHarness();

describe('permanent launch refusal', () => {
  /**
   * A second, genuinely launchable request on its own saved pool: its own quote carrying the
   * unchanged frozen plan, its own router id, and a real staged slot. It exists so a failure
   * of the first request can be proven not to touch funded sibling work.
   */
  function seedLaunchableSibling(planJson: string) {
    const requestId = 'sibling-request';
    const quoteId = 'sibling-quote';
    const at = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_quotes
          (id, owner_type, owner_id, organization_id, router, router_id, pool_version,
            engine_identity, context, plan, estimate_microdollars, maximum_microdollars,
            plan_cases, expires_at, started_request_id, created_at, updated_at)
        VALUES (?, 'user', 'user-2', NULL, 'efficient', ?, 'pool-v1', ?, '{}', ?, 100, 100, 0,
          '2027-01-01T00:00:00.000Z', ?, ?, ?)`
      )
      .run(quoteId, '22222222-2222-4222-8222-222222222222', ENGINE, planJson, requestId, at, at);
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_requests
          (id, owner_type, owner_id, organization_id, router, router_id, pool_version,
            engine_identity, status, quote_id, estimate_microdollars, maximum_microdollars,
            charged_microdollars, plan_cases, staged_cases, pause_reason, actor_user_id,
            context, created_at, updated_at, activated_at)
        VALUES (?, 'user', 'user-2', NULL, 'efficient', ?, 'pool-v1', ?, 'active', ?, 100, 100,
          0, 0, 0, NULL, 'user-2', '{}', ?, ?, ?)`
      )
      .run(requestId, '22222222-2222-4222-8222-222222222222', ENGINE, quoteId, at, at, at);
    return requestId;
  }

  it('fails only the refused request and leaves a funded sibling untouched', async () => {
    const quoted = await quote();
    if (quoted.status !== 'ready') throw new Error('quote not ready');
    const started = await startResult(await post(startRequest(quoted.id)));
    if (started.status !== 'started' || started.request.status === 'empty')
      throw new Error('start refused');
    const requestId = started.request.id;
    const planJson = (
      sqlite.prepare('SELECT plan FROM paid_benchmark_quotes WHERE id = ?').get(quoted.id) as {
        plan: string;
      }
    ).plan;
    const siblingId = seedLaunchableSibling(planJson);
    // Freeze a plan the engine will refuse: 1 repetition while it now runs 3.
    const plan = JSON.parse(planJson) as Record<string, unknown>;
    sqlite
      .prepare('UPDATE paid_benchmark_quotes SET plan = ? WHERE id = ?')
      .run(JSON.stringify({ ...plan, repetitions: 1 }), quoted.id);
    sqlite
      .prepare(`UPDATE paid_benchmark_requests SET status = 'active', updated_at = ? WHERE id = ?`)
      .run('2026-01-01T00:00:00.000Z', requestId);
    // A valid bot identity, so the refusal below is THIS plan's, not a deployment-wide config
    // error (which stays retryable by design and is asserted separately).
    sqlite.prepare(`UPDATE benchmark_config SET benchmark_user_id = 'bot-internal-1'`).run();

    const summary = await reconcilePaidBenchmarkRequests(paidBindings(db));
    expect(summary.failed).toEqual([requestId]);
    const refused = sqlite
      .prepare(
        'SELECT status, failure_reason, failure_retryable FROM paid_benchmark_requests WHERE id = ?'
      )
      .get(requestId) as { status: string; failure_reason: string; failure_retryable: number };
    expect(refused.status).toBe('failed');
    expect(refused.failure_reason).toMatch(/confirmed for 1 repetitions but the engine now runs/);
    expect(refused.failure_retryable).toBe(0);

    // The sibling is untouched: still active, no charge, and it got its own run.
    const sibling = sqlite
      .prepare('SELECT status, charged_microdollars FROM paid_benchmark_requests WHERE id = ?')
      .get(siblingId) as { status: string; charged_microdollars: number };
    expect(sibling).toEqual({ status: 'active', charged_microdollars: 0 });
    expect(countRows('SELECT COUNT(*) AS count FROM paid_attempt_usage')).toBe(0);
    expect(
      sqlite.prepare('SELECT COUNT(*) AS count FROM benchmark_runs WHERE purpose = ?').get('user')
    ).not.toEqual({ count: 0 });
  });

  it('keeps a request active on a transient configuration fault', async () => {
    const quoted = await quote();
    if (quoted.status !== 'ready') throw new Error('quote not ready');
    const started = await startResult(await post(startRequest(quoted.id)));
    if (started.status !== 'started' || started.request.status === 'empty')
      throw new Error('start refused');
    const requestId = started.request.id;
    sqlite
      .prepare(`UPDATE paid_benchmark_requests SET status = 'active', updated_at = ? WHERE id = ?`)
      .run('2026-01-01T00:00:00.000Z', requestId);
    // A deployment-wide fault (non-bot executor override), not this request's plan: the request
    // must stay active and retry, never be failed by a launch classification.
    sqlite.prepare(`UPDATE benchmark_config SET benchmark_user_id = 'bench-user'`).run();

    const summary = await reconcilePaidBenchmarkRequests(paidBindings(db));
    expect(summary.failed).toEqual([]);
    const request = sqlite
      .prepare('SELECT status, failure_reason FROM paid_benchmark_requests WHERE id = ?')
      .get(requestId) as { status: string; failure_reason: string | null };
    expect(request).toEqual({ status: 'active', failure_reason: null });

    // And once the fault is fixed the same request launches, so nothing was stranded.
    sqlite.prepare(`UPDATE benchmark_config SET benchmark_user_id = 'bot-internal-1'`).run();
    const retry = await reconcilePaidBenchmarkRequests(paidBindings(db));
    expect(retry.failed).toEqual([]);
    expect(
      sqlite.prepare('SELECT status FROM paid_benchmark_requests WHERE id = ?').get(requestId)
    ).toEqual({ status: 'active' });
  });
});

describe('terminal paid run', () => {
  const SIBLING_ROUTER = '33333333-3333-4333-8333-333333333333';
  const SIBLING_REQUEST = 'sibling-request';

  /**
   * A started request whose own deterministic run exists and whose every planned slot is
   * staged. The shared fixture seeds a non-bot executor override; a real deployment runs an
   * internal bot user, so install one to reach the launch branch under test.
   */
  async function startStagedRequest(): Promise<{ requestId: string; runId: string }> {
    sqlite.prepare(`UPDATE benchmark_config SET benchmark_user_id = 'bot-internal-1'`).run();
    const quoted = await quote();
    if (quoted.status !== 'ready') throw new Error('quote not ready');
    const started = await startResult(await post(startRequest(quoted.id)));
    if (started.status !== 'started') throw new Error('start refused');
    let progress = started.request;
    for (let attempt = 0; attempt < 20 && progress.status === 'preparing'; attempt += 1)
      progress = await progressBody(await post(progressRequest()));
    if (progress.status !== 'active')
      throw new Error(`expected an active request, got ${progress.status}`);
    const requestId = startedRequestId(progress);
    const runId = paidRunIdForRequest('efficient', requestId);
    expect(countRows('SELECT COUNT(*) AS count FROM benchmark_runs WHERE id = ?', runId)).toBe(1);
    return { requestId, runId };
  }

  it('fails a request whose own run failed with cases still queued', async () => {
    const { requestId, runId } = await startStagedRequest();
    // Terminal display states already reached by measured work must survive the close.
    const terminal = sqlite.prepare(
      `UPDATE paid_benchmark_request_cases SET status = ?, reason = NULL
      WHERE request_id = ?
        AND case_id = (SELECT MIN(case_id) FROM paid_benchmark_request_cases WHERE request_id = ?)
        AND rep = ?`
    );
    terminal.run('done', requestId, requestId, 0);
    terminal.run('reused', requestId, requestId, 1);
    terminal.run('paused', requestId, requestId, 2);
    // Another funded request still owns one of the same canonical slots.
    const shared = sqlite
      .prepare(
        `SELECT model, variant, rep, case_id FROM paid_benchmark_request_cases
        WHERE request_id = ? AND status = 'queued' ORDER BY case_id, rep LIMIT 1`
      )
      .get(requestId) as { model: string; variant: string; rep: number; case_id: string };
    const quoteRow = sqlite
      .prepare('SELECT plan FROM paid_benchmark_quotes WHERE started_request_id = ?')
      .get(requestId) as { plan: string };
    const planJson = quoteRow.plan;
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_quotes
          (id, owner_type, owner_id, organization_id, router, router_id, pool_version,
            engine_identity, context, plan, estimate_microdollars, maximum_microdollars,
            plan_cases, expires_at, started_request_id, created_at, updated_at)
        VALUES ('sibling-quote', 'user', 'user-2', NULL, 'efficient', ?, 'pool-v1', ?, '{}', ?,
          100, 100, 0, '2027-01-01T00:00:00.000Z', ?, ?, ?)`
      )
      .run(
        SIBLING_ROUTER,
        ENGINE,
        planJson,
        SIBLING_REQUEST,
        '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z'
      );
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_requests
          (id, owner_type, owner_id, organization_id, router, router_id, pool_version,
            engine_identity, status, quote_id, estimate_microdollars, maximum_microdollars,
            charged_microdollars, plan_cases, staged_cases, pause_reason, actor_user_id,
            context, created_at, updated_at, activated_at)
        VALUES (?, 'user', 'user-2', NULL, 'efficient', ?, 'pool-v1', ?, 'active',
          'sibling-quote', 100, 100, 0, 0, 0, NULL, 'user-2', '{}', ?, ?, ?)`
      )
      .run(
        SIBLING_REQUEST,
        SIBLING_ROUTER,
        ENGINE,
        '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z'
      );
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_request_cases
          (request_id, engine_identity, model, variant, rep, case_id, status,
            covered_by_kilo, charged_microdollars, reason, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'queued', 0, 0, NULL, ?)`
      )
      .run(
        SIBLING_REQUEST,
        ENGINE,
        shared.model,
        shared.variant,
        shared.rep,
        shared.case_id,
        '2026-01-01T00:00:00.000Z'
      );
    // The run died at initialization, leaving its case slots queued forever.
    sqlite
      .prepare(
        `UPDATE benchmark_runs SET status = 'failed', error = ?, completed_at = ? WHERE id = ?`
      )
      .run('run initialization failed', '2026-01-01T01:00:00.000Z', runId);

    const summary = await reconcilePaidBenchmarkRequests(paidBindings(db));

    // The request is retryable-failed with the safe reason, never left `active` on dead work.
    expect(summary.failed).toEqual([requestId]);
    const failed = sqlite
      .prepare(
        `SELECT status, failure_reason, failure_retryable, charged_microdollars
        FROM paid_benchmark_requests WHERE id = ?`
      )
      .get(requestId);
    expect(failed).toEqual({
      status: 'failed',
      failure_reason: PAID_RUN_TERMINAL_INCOMPLETE_REASON,
      failure_retryable: 1,
      charged_microdollars: 0,
    });
    // Every unmeasured display slot is closed, and the terminal ones are untouched.
    expect(
      countRows(
        `SELECT COUNT(*) AS count FROM paid_benchmark_request_cases
        WHERE request_id = ? AND status IN ('queued', 'running')`,
        requestId
      )
    ).toBe(0);
    for (const status of ['done', 'reused', 'paused'])
      expect(
        countRows(
          'SELECT COUNT(*) AS count FROM paid_benchmark_request_cases WHERE status = ?',
          status
        )
      ).toBe(1);
    // The sibling's canonical slot is still live: the close only cancels what this request
    // alone paid for.
    expect(
      countRows(
        `SELECT COUNT(*) AS count FROM benchmark_case_runs
        WHERE status = 'queued' AND case_id = ? AND rep = ?`,
        shared.case_id,
        shared.rep
      )
    ).toBe(1);
    // An incomplete run pins nothing, and no close intent is a pin.
    expect(countRows('SELECT COUNT(*) AS count FROM paid_benchmark_billing_outbox')).toBe(0);
    expect(pins).toHaveLength(0);
  });

  it('fails a request whose own run completed with cases still unmeasured', async () => {
    // Dead lanes can complete a run without settling every case: the run is terminal, so the
    // remaining `queued` display rows can never be measured by this request again.
    const { requestId, runId } = await startStagedRequest();
    sqlite
      .prepare(`UPDATE benchmark_runs SET status = 'completed', completed_at = ? WHERE id = ?`)
      .run('2026-01-01T01:00:00.000Z', runId);

    const summary = await reconcilePaidBenchmarkRequests(paidBindings(db));

    expect(summary.failed).toEqual([requestId]);
    expect(
      sqlite
        .prepare('SELECT status, failure_reason, failure_retryable FROM paid_benchmark_requests')
        .get()
    ).toEqual({
      status: 'failed',
      failure_reason: PAID_RUN_TERMINAL_INCOMPLETE_REASON,
      failure_retryable: 1,
    });
    expect(
      countRows(
        `SELECT COUNT(*) AS count FROM paid_benchmark_request_cases
        WHERE status IN ('queued', 'running')`
      )
    ).toBe(0);
    expect(countRows('SELECT COUNT(*) AS count FROM paid_benchmark_billing_outbox')).toBe(0);
    expect(pins).toHaveLength(0);
  });

  it('keeps reconciling when the display backfill drain cannot read its queue', async () => {
    const { requestId } = await startStagedRequest();
    const baseDb = paidBindings(db).BENCH_DB;
    let failedDrain = false;
    const flakyDb = {
      prepare(sqlText: string) {
        if (!failedDrain && sqlText.includes('FROM paid_benchmark_display_backfill AS backfill')) {
          failedDrain = true;
          throw new Error('display backfill read failed');
        }
        return baseDb.prepare(sqlText);
      },
      batch(statements: D1PreparedStatement[]) {
        return baseDb.batch(statements);
      },
      exec(sqlText: string) {
        return baseDb.exec(sqlText);
      },
    } as unknown as D1Database;
    const logged: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((line: unknown) => {
      logged.push(String(line));
    });
    try {
      const summary = await reconcilePaidBenchmarkRequests(paidBindings(flakyDb));
      expect(failedDrain).toBe(true);
      expect(summary.failed).toEqual([]);
      expect(
        logged.some(line => line.includes('benchmark_paid_display_backfill_drain_failed'))
      ).toBe(true);
      expect(
        sqlite.prepare('SELECT status FROM paid_benchmark_requests WHERE id = ?').get(requestId)
      ).toEqual({ status: 'active' });
      expect(
        countRows(
          `SELECT COUNT(*) AS count FROM paid_benchmark_request_cases
          WHERE request_id = ? AND status = 'queued'`,
          requestId
        )
      ).toBe(SLOTS);
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps the request active while its own run is still running', async () => {
    const { requestId } = await startStagedRequest();

    const summary = await reconcilePaidBenchmarkRequests(paidBindings(db));

    expect(summary.failed).toEqual([]);
    expect(
      sqlite.prepare('SELECT status FROM paid_benchmark_requests WHERE id = ?').get(requestId)
    ).toEqual({ status: 'active' });
    expect(
      countRows(
        `SELECT COUNT(*) AS count FROM paid_benchmark_request_cases
        WHERE request_id = ? AND status = 'queued'`,
        requestId
      )
    ).toBe(SLOTS);
  });

  it('fast-path skips the launcher when prefetched run status proves the run exists', async () => {
    const { requestId } = await startStagedRequest();
    const planJson = (
      sqlite
        .prepare('SELECT plan FROM paid_benchmark_quotes WHERE id = ?')
        .get(paidRequestRow(requestId).quote_id) as { plan: string }
    ).plan;
    const siblingId = 'fast-path-sibling';
    const siblingQuote = 'fast-path-sibling-quote';
    const at = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_quotes
          (id, owner_type, owner_id, organization_id, router, router_id, pool_version,
            engine_identity, context, plan, estimate_microdollars, maximum_microdollars,
            plan_cases, expires_at, started_request_id, created_at, updated_at)
        VALUES (?, 'user', 'user-2', NULL, 'efficient', ?, 'pool-v1', ?, '{}', ?, 100, 100, 0,
          '2027-01-01T00:00:00.000Z', ?, ?, ?)`
      )
      .run(
        siblingQuote,
        '22222222-2222-4222-8222-222222222222',
        ENGINE,
        planJson,
        siblingId,
        at,
        at
      );
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_requests
          (id, owner_type, owner_id, organization_id, router, router_id, pool_version,
            engine_identity, status, quote_id, estimate_microdollars, maximum_microdollars,
            charged_microdollars, plan_cases, staged_cases, pause_reason, actor_user_id,
            context, created_at, updated_at, activated_at)
        VALUES (?, 'user', 'user-2', NULL, 'efficient', ?, 'pool-v1', ?, 'active', ?, 100, 100,
          0, 1, 1, NULL, 'user-2', '{}', ?, ?, ?)`
      )
      .run(siblingId, '22222222-2222-4222-8222-222222222222', ENGINE, siblingQuote, at, at, at);
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_request_cases
          (request_id, engine_identity, model, variant, rep, case_id, status, covered_by_kilo,
            charged_microdollars, reason, updated_at)
        VALUES (?, ?, 'vendor/alpha', 'high', 0, 'case-a', 'running', 0, 0, NULL, ?)`
      )
      .run(siblingId, ENGINE, at);
    const siblingRunId = paidRunIdForRequest('efficient', siblingId);
    sqlite
      .prepare(
        `INSERT INTO benchmark_runs
          (id, router, kind, purpose, status, started_at, min_accuracy, switch_cost_factor,
            max_concurrency, repetitions, engine_identity, benchmark_user_id, benchmark_org_id,
            admission_marker)
        VALUES (?, 'efficient', 'decider', 'platform', 'running', ?, 0.7, 1, 0, 3, ?,
          'bot-internal-1', 'bench-org', ?)`
      )
      .run(siblingRunId, at, ENGINE, crypto.randomUUID());

    const captured: string[] = [];
    const traced = new Proxy(db, {
      get(target, property) {
        if (property === 'prepare')
          return (sql: string) => {
            captured.push(sql);
            return target.prepare(sql);
          };
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as D1Database;
    const summary = await reconcilePaidBenchmarkRequests(paidBindings(traced));
    expect(summary.failed).toEqual([]);
    expect(summary.staged).toBe(2);
    expect(
      captured.filter(
        sql => sql.includes('SELECT id, status FROM benchmark_runs') && sql.includes('json_each')
      )
    ).toHaveLength(1);
    // Neither request re-entered the launcher's authoritative plan/config probes.
    expect(
      captured.some(
        sql =>
          sql.includes('SELECT * FROM paid_benchmark_requests WHERE id = ?') ||
          sql.includes('SELECT plan FROM paid_benchmark_quotes WHERE id = ?') ||
          sql.includes('FROM benchmark_config')
      )
    ).toBe(false);
  });

  it('fast-path retains the launch repair path when the run is missing', async () => {
    const siblingId = 'fast-path-missing-run';
    const siblingQuote = 'fast-path-missing-run-quote';
    const at = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_quotes
          (id, owner_type, owner_id, organization_id, router, router_id, pool_version,
            engine_identity, context, plan, estimate_microdollars, maximum_microdollars,
            plan_cases, expires_at, started_request_id, created_at, updated_at)
        VALUES (?, 'user', 'user-2', NULL, 'efficient', ?, 'pool-v1', ?, '{}', '{}', 0, 0, 0,
          '2027-01-01T00:00:00.000Z', ?, ?, ?)`
      )
      .run(siblingQuote, '22222222-2222-4222-8222-222222222222', ENGINE, siblingId, at, at);
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_requests
          (id, owner_type, owner_id, organization_id, router, router_id, pool_version,
            engine_identity, status, quote_id, estimate_microdollars, maximum_microdollars,
            charged_microdollars, plan_cases, staged_cases, pause_reason, actor_user_id,
            context, created_at, updated_at, activated_at)
        VALUES (?, 'user', 'user-2', NULL, 'efficient', ?, 'pool-v1', ?, 'active', ?, 0, 0,
          0, 1, 1, NULL, 'user-2', '{}', ?, ?, ?)`
      )
      .run(siblingId, '22222222-2222-4222-8222-222222222222', ENGINE, siblingQuote, at, at, at);
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_request_cases
          (request_id, engine_identity, model, variant, rep, case_id, status, covered_by_kilo,
            charged_microdollars, reason, updated_at)
        VALUES (?, ?, 'vendor/alpha', 'high', 0, 'case-a', 'running', 0, 0, NULL, ?)`
      )
      .run(siblingId, ENGINE, at);
    const captured: string[] = [];
    const traced = new Proxy(db, {
      get(target, property) {
        if (property === 'prepare')
          return (sql: string) => {
            captured.push(sql);
            return target.prepare(sql);
          };
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as D1Database;
    // A single active request does not batch-prefetch; with no run row the launcher must
    // still run its repair path (its request read proves it was not skipped).
    const summary = await reconcilePaidBenchmarkRequests(paidBindings(traced));
    expect(summary.failed).toEqual([]);
    expect(
      captured.some(sql => sql.includes('SELECT * FROM paid_benchmark_requests WHERE id = ?'))
    ).toBe(true);
  });

  it('completes a request whose final case settles while its run completes', async () => {
    // The count that gates the close observes live rows; the settle and the run completion
    // commit after that count and before the guarded close executes. The close's in-batch sync
    // then promotes every row to `done`, so the request completes with its pins instead of
    // failing on the stale count.
    const { requestId, runId } = await startStagedRequest();
    const baseDb = sqliteD1(sqlite);
    let raced = false;
    const racedDb = {
      prepare(sqlText: string) {
        if (!raced && sqlText.includes('SELECT status FROM benchmark_runs WHERE id = ?')) {
          raced = true;
          sqlite
            .prepare(
              `UPDATE benchmark_case_runs
              SET status = 'settled', result_usable = 1, settled_at = ?,
                settlement_id = 'settle-race'
              WHERE status IN ('queued', 'running')`
            )
            .run('2026-01-01T01:00:00.000Z');
          sqlite
            .prepare(
              `UPDATE benchmark_runs SET status = 'completed', completed_at = ? WHERE id = ?`
            )
            .run('2026-01-01T01:00:00.000Z', runId);
        }
        return baseDb.prepare(sqlText);
      },
      batch(statements: D1PreparedStatement[]) {
        return baseDb.batch(statements);
      },
      exec(sqlText: string) {
        return baseDb.exec(sqlText);
      },
    } as unknown as D1Database;

    const summary = await reconcilePaidBenchmarkRequests(paidBindings(racedDb));

    expect(raced).toBe(true);
    expect(summary.failed).toEqual([]);
    expect(summary.completed).toEqual([requestId]);
    expect(
      sqlite
        .prepare('SELECT status, failure_reason FROM paid_benchmark_requests WHERE id = ?')
        .get(requestId)
    ).toEqual({ status: 'completed', failure_reason: null });
    expect(
      countRows(
        `SELECT COUNT(*) AS count FROM paid_benchmark_request_cases
        WHERE request_id = ? AND status = 'done'`,
        requestId
      )
    ).toBe(SLOTS);
    // Completion queued the pin intent, even for a plan that moves no alias.
    expect(
      countRows(
        'SELECT COUNT(*) AS count FROM paid_benchmark_billing_outbox WHERE id = ?',
        `pins:${requestId}`
      )
    ).toBe(1);
  });

  it('keeps a request active while a live successor run owns its remaining slots', async () => {
    // Paid finalization releases incomplete profiles before marking its run completed, so a
    // successor can claim them and execute the shared canonical slots. Cancelling those while
    // it runs would strip work that can still make the slot usable.
    const { requestId, runId } = await startStagedRequest();
    sqlite
      .prepare(`UPDATE benchmark_runs SET status = 'completed', completed_at = ? WHERE id = ?`)
      .run('2026-01-01T01:00:00.000Z', runId);
    sqlite
      .prepare(
        `INSERT INTO benchmark_runs
          (id, router, kind, purpose, status, started_at, min_accuracy, switch_cost_factor,
            max_concurrency, repetitions, engine_identity, benchmark_user_id, benchmark_org_id,
            measurement_revision, admission_marker)
        VALUES ('successor-run', 'efficient', 'decider', 'platform', 'running',
          '2026-01-01T01:00:00.000Z', 0.7, 3, 0, 3, ?, 'bot-internal-1', 'bench-org', 3,
          'admitted:test')`
      )
      .run(ENGINE);
    sqlite
      .prepare(
        `UPDATE benchmark_profiles SET status = 'running', run_id = 'successor-run'
        WHERE router = 'efficient' AND engine_identity = ? AND repetitions = 3`
      )
      .run(ENGINE);

    const summary = await reconcilePaidBenchmarkRequests(paidBindings(db));

    expect(summary.failed).toEqual([]);
    expect(summary.completed).toEqual([]);
    expect(
      sqlite.prepare('SELECT status FROM paid_benchmark_requests WHERE id = ?').get(requestId)
    ).toEqual({ status: 'active' });
    expect(
      countRows(
        `SELECT COUNT(*) AS count FROM paid_benchmark_request_cases
        WHERE request_id = ? AND status IN ('queued', 'running')`,
        requestId
      )
    ).toBe(SLOTS);
    expect(
      countRows(`SELECT COUNT(*) AS count FROM benchmark_case_runs WHERE status = 'queued'`)
    ).toBe(SLOTS);
  });

  it('defers the close while a terminal run still has a recoverable pending output', async () => {
    // The recovery dispatcher can still grade this output; cancelling its canonical `running`
    // row would block the owned-generation settlement and lose a paid result.
    const { requestId, runId } = await startStagedRequest();
    const slot = sqlite
      .prepare(
        `SELECT model, variant, rep, case_id FROM paid_benchmark_request_cases
        WHERE request_id = ? AND status = 'queued' ORDER BY case_id LIMIT 1`
      )
      .get(requestId) as { model: string; variant: string; rep: number; case_id: string };
    sqlite
      .prepare(
        `UPDATE benchmark_runs SET status = 'failed', error = ?, completed_at = ? WHERE id = ?`
      )
      .run('run initialization failed', '2026-01-01T01:00:00.000Z', runId);
    sqlite
      .prepare(
        `INSERT INTO pending_decider_outputs
          (run_id, model, variant, case_id, rep, payload, prompt_revision, grading_lease_until)
        VALUES (?, ?, ?, ?, ?, '{}', 3, 0)`
      )
      .run(runId, slot.model, slot.variant, slot.case_id, slot.rep);

    const summary = await reconcilePaidBenchmarkRequests(paidBindings(db));

    expect(summary.failed).toEqual([]);
    expect(
      sqlite.prepare('SELECT status FROM paid_benchmark_requests WHERE id = ?').get(requestId)
    ).toEqual({ status: 'active' });
    expect(
      countRows(
        `SELECT COUNT(*) AS count FROM paid_benchmark_request_cases
        WHERE request_id = ? AND status IN ('queued', 'running')`,
        requestId
      )
    ).toBe(SLOTS);
    expect(
      countRows(
        `SELECT COUNT(*) AS count FROM benchmark_case_runs
        WHERE case_id = ? AND rep = ? AND status IN ('queued', 'running')`,
        slot.case_id,
        slot.rep
      )
    ).toBe(1);
  });

  it('closes a terminal request whose pending output can never be graded', async () => {
    // Recovery skips an exact unavailable-model result without deleting it. Counting it as
    // live work would defer the close forever, so it must not block (or leak past) the close.
    const { requestId, runId } = await startStagedRequest();
    const slot = sqlite
      .prepare(
        `SELECT model, variant, rep, case_id FROM paid_benchmark_request_cases
        WHERE request_id = ? AND status = 'queued' ORDER BY case_id LIMIT 1`
      )
      .get(requestId) as { model: string; variant: string; rep: number; case_id: string };
    sqlite
      .prepare(
        `UPDATE benchmark_runs SET status = 'failed', error = ?, completed_at = ? WHERE id = ?`
      )
      .run('run initialization failed', '2026-01-01T01:00:00.000Z', runId);
    sqlite
      .prepare(
        `INSERT INTO pending_decider_outputs
          (run_id, model, variant, case_id, rep, payload, prompt_revision, grading_lease_until)
        VALUES (?, ?, ?, ?, ?, ?, 3, 0)`
      )
      .run(
        runId,
        slot.model,
        slot.variant,
        slot.case_id,
        slot.rep,
        JSON.stringify({ result: { unavailableModelId: slot.model } })
      );

    const summary = await reconcilePaidBenchmarkRequests(paidBindings(db));

    expect(summary.failed).toEqual([requestId]);
    expect(
      sqlite.prepare('SELECT status FROM paid_benchmark_requests WHERE id = ?').get(requestId)
    ).toEqual({ status: 'failed' });
    expect(
      countRows(
        `SELECT COUNT(*) AS count FROM paid_benchmark_request_cases
        WHERE request_id = ? AND status IN ('queued', 'running')`,
        requestId
      )
    ).toBe(0);
  });

  it('closes a terminal request whose unavailable-model output only has wrapped provider text', async () => {
    // The legacy fallback only matches CLI catalog diagnostics anchored to a line start.
    // Wrapped provider text naming an exact unavailable model must not hold the close open.
    const { requestId, runId } = await startStagedRequest();
    const slot = sqlite
      .prepare(
        `SELECT model, variant, rep, case_id FROM paid_benchmark_request_cases
          WHERE request_id = ? AND status = 'queued' ORDER BY case_id LIMIT 1`
      )
      .get(requestId) as { model: string; variant: string; rep: number; case_id: string };
    sqlite
      .prepare(
        `UPDATE benchmark_runs SET status = 'failed', error = ?, completed_at = ? WHERE id = ?`
      )
      .run('run initialization failed', '2026-01-01T01:00:00.000Z', runId);
    sqlite
      .prepare(
        `INSERT INTO pending_decider_outputs
            (run_id, model, variant, case_id, rep, payload, prompt_revision, grading_lease_until)
          VALUES (?, ?, ?, ?, ?, ?, 3, 0)`
      )
      .run(
        runId,
        slot.model,
        slot.variant,
        slot.case_id,
        slot.rep,
        JSON.stringify({
          result: {
            text: '',
            costUsd: 0,
            timedOut: false,
            unavailableModelId: slot.model,
            stderrTail: 'Provider error: Failed to load the Kilo model catalog (network).',
          },
          retried: false,
        })
      );

    const summary = await reconcilePaidBenchmarkRequests(paidBindings(db));

    expect(summary.failed).toEqual([requestId]);
    expect(
      sqlite.prepare('SELECT status FROM paid_benchmark_requests WHERE id = ?').get(requestId)
    ).toEqual({ status: 'failed' });
    expect(
      countRows(
        `SELECT COUNT(*) AS count FROM paid_benchmark_request_cases
          WHERE request_id = ? AND status IN ('queued', 'running')`,
        requestId
      )
    ).toBe(0);
  });

  it('defers the close while a successor run retries initialization with a failed profile', async () => {
    // A case-reuse read fault leaves the successor run `running` while its profile row is
    // `failed` for the retry. That is still live ownership of the shared slot.
    const { requestId, runId } = await startStagedRequest();
    sqlite
      .prepare(`UPDATE benchmark_runs SET status = 'completed', completed_at = ? WHERE id = ?`)
      .run('2026-01-01T01:00:00.000Z', runId);
    sqlite
      .prepare(
        `INSERT INTO benchmark_runs
          (id, router, kind, purpose, status, started_at, min_accuracy, switch_cost_factor,
            max_concurrency, repetitions, engine_identity, benchmark_user_id, benchmark_org_id,
            measurement_revision, admission_marker)
        VALUES ('retry-successor', 'efficient', 'decider', 'platform', 'running',
          '2026-01-01T01:00:00.000Z', 0.7, 3, 0, 3, ?, 'bot-internal-1', 'bench-org', 3,
          'admitted:test')`
      )
      .run(ENGINE);
    sqlite
      .prepare(
        `UPDATE benchmark_profiles SET status = 'failed', run_id = 'retry-successor'
        WHERE router = 'efficient' AND engine_identity = ? AND repetitions = 3`
      )
      .run(ENGINE);

    const summary = await reconcilePaidBenchmarkRequests(paidBindings(db));

    expect(summary.failed).toEqual([]);
    expect(
      sqlite.prepare('SELECT status FROM paid_benchmark_requests WHERE id = ?').get(requestId)
    ).toEqual({ status: 'active' });
    expect(
      countRows(
        `SELECT COUNT(*) AS count FROM paid_benchmark_request_cases
        WHERE request_id = ? AND status IN ('queued', 'running')`,
        requestId
      )
    ).toBe(SLOTS);
    expect(
      countRows(`SELECT COUNT(*) AS count FROM benchmark_case_runs WHERE status = 'queued'`)
    ).toBe(SLOTS);
  });

  it('completes a request whose slots were satisfied by results copied into its run', async () => {
    // Initialization may copy a historical result into the paid run after staging and before
    // chunks execute, so the canonical case run legitimately stays queued while the row is
    // done work. The close must promote it and complete the request, not fail it.
    const { requestId, runId } = await startStagedRequest();
    sqlite
      .prepare(
        `INSERT INTO case_results
          (run_id, model, variant, case_id, score, latency_ms, cost_usd, rep, timed_out,
            exit_code, prompt_revision)
        SELECT ?, model, variant, case_id, 1, 10, 0, rep, 0, 0, 3
        FROM paid_benchmark_request_cases WHERE request_id = ?`
      )
      .run(runId, requestId);
    sqlite
      .prepare(`UPDATE benchmark_runs SET status = 'completed', completed_at = ? WHERE id = ?`)
      .run('2026-01-01T01:00:00.000Z', runId);

    const summary = await reconcilePaidBenchmarkRequests(paidBindings(db));

    expect(summary.failed).toEqual([]);
    expect(summary.completed).toEqual([requestId]);
    expect(
      sqlite
        .prepare('SELECT status, failure_reason FROM paid_benchmark_requests WHERE id = ?')
        .get(requestId)
    ).toEqual({ status: 'completed', failure_reason: null });
    expect(
      countRows(
        `SELECT COUNT(*) AS count FROM paid_benchmark_request_cases
        WHERE request_id = ? AND status = 'done'`,
        requestId
      )
    ).toBe(SLOTS);
    // The queued canonical slots are closed cleanly by the completion, never left live.
    expect(
      countRows(
        `SELECT COUNT(*) AS count FROM benchmark_case_runs
        WHERE status IN ('queued', 'running')`
      )
    ).toBe(0);
    expect(
      countRows(
        'SELECT COUNT(*) AS count FROM paid_benchmark_billing_outbox WHERE id = ?',
        `pins:${requestId}`
      )
    ).toBe(1);
  });

  it('closes a terminal request whose pending output belongs to a retired engine', async () => {
    // Recovery only scans the deployed engine, so a retired engine's output is never graded
    // and must not defer the close forever. The request and its run carry the retired
    // identity, as a confirmation made before an engine rollover does.
    const { requestId, runId } = await startStagedRequest();
    const slot = sqlite
      .prepare(
        `SELECT model, variant, rep, case_id FROM paid_benchmark_request_cases
        WHERE request_id = ? AND status = 'queued' ORDER BY case_id LIMIT 1`
      )
      .get(requestId) as { model: string; variant: string; rep: number; case_id: string };
    sqlite
      .prepare(
        `UPDATE benchmark_runs SET status = 'failed', error = ?, completed_at = ?,
          engine_identity = 'retired-engine' WHERE id = ?`
      )
      .run('run initialization failed', '2026-01-01T01:00:00.000Z', runId);
    sqlite
      .prepare(
        `UPDATE paid_benchmark_request_cases SET engine_identity = 'retired-engine'
        WHERE request_id = ?`
      )
      .run(requestId);
    // A confirmation made before an engine rollover keeps one identity across its display
    // rows and its canonical case runs.
    sqlite
      .prepare(
        `UPDATE benchmark_case_runs SET engine_identity = 'retired-engine'
        WHERE engine_identity = ?`
      )
      .run(ENGINE);
    sqlite
      .prepare(
        `INSERT INTO pending_decider_outputs
          (run_id, model, variant, case_id, rep, payload, prompt_revision, grading_lease_until)
        VALUES (?, ?, ?, ?, ?, '{}', 3, 0)`
      )
      .run(runId, slot.model, slot.variant, slot.case_id, slot.rep);

    const summary = await reconcilePaidBenchmarkRequests(paidBindings(db));

    expect(summary.failed).toEqual([requestId]);
    expect(
      sqlite
        .prepare('SELECT status, failure_retryable FROM paid_benchmark_requests WHERE id = ?')
        .get(requestId)
    ).toEqual({ status: 'failed', failure_retryable: 1 });
    expect(
      countRows(
        `SELECT COUNT(*) AS count FROM paid_benchmark_request_cases
        WHERE request_id = ? AND status IN ('queued', 'running')`,
        requestId
      )
    ).toBe(0);
  });

  it('keeps a preparing sibling request’s canonical slot queued when a terminal request closes', async () => {
    // A sibling already staged this canonical slot and counts it in `staged_cases`; closing
    // the terminal request must not cancel work the sibling is about to activate.
    const { requestId, runId } = await startStagedRequest();
    const shared = sqlite
      .prepare(
        `SELECT model, variant, rep, case_id FROM paid_benchmark_request_cases
        WHERE request_id = ? AND status = 'queued' ORDER BY case_id LIMIT 1`
      )
      .get(requestId) as { model: string; variant: string; rep: number; case_id: string };
    const quoteRow = sqlite
      .prepare('SELECT plan FROM paid_benchmark_quotes WHERE started_request_id = ?')
      .get(requestId) as { plan: string };
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_quotes
          (id, owner_type, owner_id, organization_id, router, router_id, pool_version,
            engine_identity, context, plan, estimate_microdollars, maximum_microdollars,
            plan_cases, expires_at, started_request_id, created_at, updated_at)
        VALUES ('preparing-quote', 'user', 'user-2', NULL, 'efficient', ?, 'pool-v1', ?, '{}', ?,
          100, 100, ?, '2027-01-01T00:00:00.000Z', 'preparing-sibling', ?, ?)`
      )
      .run(
        SIBLING_ROUTER,
        ENGINE,
        quoteRow.plan,
        SLOTS,
        '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z'
      );
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_requests
          (id, owner_type, owner_id, organization_id, router, router_id, pool_version,
            engine_identity, status, quote_id, estimate_microdollars, maximum_microdollars,
            charged_microdollars, plan_cases, staged_cases, pause_reason, actor_user_id,
            context, created_at, updated_at, activated_at)
        VALUES ('preparing-sibling', 'user', 'user-2', NULL, 'efficient', ?, 'pool-v1', ?,
          'preparing', 'preparing-quote', 100, 100, 0, ?, 1, NULL, 'user-2', '{}', ?, ?, NULL)`
      )
      .run(SIBLING_ROUTER, ENGINE, SLOTS, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_request_cases
          (request_id, engine_identity, model, variant, rep, case_id, status,
            covered_by_kilo, charged_microdollars, reason, updated_at)
        VALUES ('preparing-sibling', ?, ?, ?, ?, ?, 'queued', 0, 0, NULL, ?)`
      )
      .run(
        ENGINE,
        shared.model,
        shared.variant,
        shared.rep,
        shared.case_id,
        '2026-01-01T00:00:00.000Z'
      );
    // The terminal request's own run dies with its cases still queued.
    sqlite
      .prepare(
        `UPDATE benchmark_runs SET status = 'failed', error = ?, completed_at = ? WHERE id = ?`
      )
      .run('run initialization failed', '2026-01-01T01:00:00.000Z', runId);

    const progress = await progressBody(await post(progressRequest()));

    expect(progress.status).toBe('failed');
    expect(
      countRows(
        `SELECT COUNT(*) AS count FROM benchmark_case_runs
        WHERE case_id = ? AND rep = ? AND status = 'queued'`,
        shared.case_id,
        shared.rep
      )
    ).toBe(1);
    expect(
      sqlite
        .prepare('SELECT status FROM paid_benchmark_requests WHERE id = ?')
        .get('preparing-sibling')
    ).toEqual({ status: 'preparing' });
  });
});

describe('covered slot authorisation', () => {
  const PLATFORM_MODEL = 'vendor/alpha';

  /**
   * A quote whose pair the live platform queue owns (no canonical run rows yet), started
   * through the real endpoint. Returns the started progress after staging settles.
   */
  async function startCoveredRequest(): Promise<PaidBenchmarkProgress> {
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles
          (router, model, variant, engine_identity, repetitions, status, requested_at,
            updated_at, platform_requested, user_requested)
        VALUES ('efficient', ?, 'high', ?, 3, 'pending',
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 1, 0)`
      )
      .run(PLATFORM_MODEL, ENGINE);
    const quoted = await quote();
    if (quoted.status !== 'ready') throw new Error('expected a ready covered quote');
    expect(quoted.cases).toMatchObject({ covered: SLOTS, exclusive: 0, shared: 0 });
    expect(quoted.maximumMicrodollars).toBe(0);
    const started = await startResult(await post(startRequest(quoted.id)));
    if (started.status !== 'started') throw new Error('start refused');
    let progress = started.request;
    for (let attempt = 0; attempt < 40 && progress.status === 'preparing'; attempt += 1)
      progress = await progressBody(await post(progressRequest()));
    return progress;
  }

  it('stages covered slots with the approved covered bit and no user permit', async () => {
    const progress = await startCoveredRequest();
    expect(progress.status).toBe('active');
    const rows = sqlite
      .prepare(`SELECT covered_by_kilo, status FROM paid_benchmark_request_cases`)
      .all() as { covered_by_kilo: number; status: string }[];
    expect(rows).toHaveLength(SLOTS);
    expect(rows.every(row => row.covered_by_kilo === 1)).toBe(true);
    // Staging creates the case-run rows, but none carries the canonical latch yet: coverage
    // here is the quote's approved promise, which is exactly why the bit must be persisted.
    expect(countRows('SELECT COUNT(*) AS count FROM benchmark_case_runs')).toBe(SLOTS);
    expect(
      countRows('SELECT COUNT(*) AS count FROM benchmark_case_runs WHERE platform_covered = 1')
    ).toBe(0);
    // Nothing was priced or reserved, so the request never charges the user.
    const request = requestRow();
    expect(request?.maximum_microdollars).toBe(0);
    // No user payer row can be created for a covered slot.
    expect(
      countRows(
        "SELECT COUNT(*) AS count FROM benchmark_case_payers WHERE status IN ('eligible','accepted')"
      )
    ).toBe(0);
  });

  it('keeps the covered bit after platform membership is removed before the permit', async () => {
    await startCoveredRequest();
    // The platform subscription drops the pair after staging, before any permit exists.
    sqlite
      .prepare(
        `UPDATE benchmark_profiles SET platform_requested = 0, user_requested = 1
        WHERE model = ? AND engine_identity = ?`
      )
      .run(PLATFORM_MODEL, ENGINE);
    // The slot keeps its approved covered bit.
    const rows = sqlite
      .prepare('SELECT covered_by_kilo FROM paid_benchmark_request_cases')
      .all() as { covered_by_kilo: number }[];
    expect(rows.every(row => row.covered_by_kilo === 1)).toBe(true);

    // Claim one exact fake generation for a staged slot, then run the store's real picker.
    // This must not restate the guard: the assertion is the store's own answer.
    const slot = sqlite
      .prepare(
        `SELECT engine_identity, model, variant, rep, case_id FROM paid_benchmark_request_cases LIMIT 1`
      )
      .get() as {
      engine_identity: string;
      model: string;
      variant: string;
      rep: number;
      case_id: string;
    };
    sqlite
      .prepare(
        `UPDATE benchmark_case_runs SET status = 'running', generation = 1,
          executor_run_id = 'run-1', executor_token = 'token-1'
        WHERE engine_identity = ? AND model = ? AND variant = ? AND rep = ? AND case_id = ?`
      )
      .run(slot.engine_identity, slot.model, slot.variant, slot.rep, slot.case_id);

    const key = {
      engineIdentity: slot.engine_identity,
      model: slot.model,
      variant: slot.variant,
      rep: slot.rep,
      caseId: slot.case_id,
    };
    const modelRequestId = crypto.randomUUID();
    const selected = await db.batch(
      selectPaidModelRequestPayerStatements(db, {
        key,
        generation: 1,
        modelRequestId,
        assignmentId: crypto.randomUUID(),
        api: 'chat/completions',
        executorUserId: 'bench-user',
        usageId: crypto.randomUUID(),
        platformOrganizationId: null,
      })
    );
    const picked = selected[selected.length - 1]?.results?.[0] as
      | { state?: string; owner_type?: string | null; owner_id?: string | null }
      | undefined;
    // The store's picker refuses the plan: no assignment, no payer, no permit for that owner.
    expect(picked?.state ?? 'none').not.toBe('selecting');
    expect(picked?.owner_type ?? null).toBeNull();
    expect(picked?.owner_id ?? null).toBeNull();
    expect(
      countRows(
        "SELECT COUNT(*) AS count FROM benchmark_case_payers WHERE status IN ('eligible','accepted')"
      )
    ).toBe(0);
  });
});

describe('alias movement between quote and confirm', () => {
  it('refuses the click with typed alias_moved and stages nothing for either target', async () => {
    // The alias `vendor/latest` resolves to vendor/alpha when the owner quotes.
    setCatalog({
      data: [
        ...CATALOG.data,
        {
          id: '~vendor/latest',
          alias_target: 'vendor/alpha',
          pricing: { prompt: 1e-6, completion: 2e-6 },
          opencode: { variants: { high: { reasoning: { effort: 'high' } } } },
        },
      ],
    });
    const aliasContext = {
      ...CONTEXT,
      entries: [{ kind: 'gateway' as const, model: '~vendor/latest' }],
    };
    const quoteResponse = await post({
      action: 'quote',
      ownerType: 'user',
      ownerId: 'user-1',
      routerId: ROUTER_ID,
      poolVersion: 'pool-v1',
      poolSlug: 'pool-one',
      context: aliasContext,
    });
    const rawQuoteBody = (await quoteResponse.clone().json()) as {
      status?: string;
      error?: unknown;
    };
    expect({ http: quoteResponse.status, rawQuoteBody }).toMatchObject({
      http: 200,
      rawQuoteBody: { status: 'ready' },
    });
    const quoted = await parseBody(quoteResponse, PaidBenchmarkQuoteSchema);
    if (quoted.status !== 'ready') throw new Error('expected a ready quote');
    // The quote pins the target it priced.
    expect(quoted.aliases).toEqual([{ model: '~vendor/latest', target: 'vendor/alpha' }]);

    // The alias moves to a different concrete model before the owner confirms.
    setCatalog({
      data: [
        ...CATALOG.data,
        {
          id: '~vendor/latest',
          alias_target: 'vendor/cheap',
          pricing: { prompt: 1e-6, completion: 2e-6 },
        },
      ],
    });
    const result = await startResult(
      await post(startRequest(quoted.id, { context: aliasContext }))
    );
    expect(result).toEqual({ status: 'quote_mismatch', reason: 'alias_moved' });

    // Nothing was created or staged for either target, and no permit exists.
    expect(countRows('SELECT COUNT(*) AS count FROM paid_benchmark_requests')).toBe(0);
    expect(countRows('SELECT COUNT(*) AS count FROM paid_benchmark_request_cases')).toBe(0);
    expect(countRows('SELECT COUNT(*) AS count FROM paid_model_requests')).toBe(0);
    expect(countRows('SELECT COUNT(*) AS count FROM benchmark_case_payers')).toBe(0);
    // The stored quote keeps the pin it was priced with.
    const stored = sqlite
      .prepare('SELECT plan FROM paid_benchmark_quotes WHERE id = ?')
      .get(quoted.id) as { plan: string };
    expect(JSON.parse(stored.plan)).toMatchObject({
      aliases: [{ model: '~vendor/latest', target: 'vendor/alpha' }],
    });
  });
});

describe('quote expiry at consumption', () => {
  it('refuses a quote that expires while the catalog confirms its aliases', async () => {
    setCatalog({
      data: [
        ...CATALOG.data,
        {
          id: '~vendor/latest',
          alias_target: 'vendor/alpha',
          pricing: { prompt: 1e-6, completion: 2e-6 },
          opencode: { variants: { high: { reasoning: { effort: 'high' } } } },
        },
      ],
    });
    const context = {
      ...CONTEXT,
      entries: [{ kind: 'gateway' as const, model: '~vendor/latest' }],
    };
    const quoted = await parseBody(
      await post({
        action: 'quote',
        ownerType: 'user',
        ownerId: 'user-1',
        routerId: ROUTER_ID,
        poolVersion: 'pool-v1',
        poolSlug: 'pool-one',
        context,
      }),
      PaidBenchmarkQuoteSchema
    );
    if (quoted.status !== 'ready') throw new Error('quote not ready');

    const later = Date.now() + 365 * 24 * 60 * 60 * 1000;
    const clock = vi.spyOn(Date, 'now');
    vi.stubGlobal('fetch', async () => {
      // The catalog answers only after the quote's lifetime.
      clock.mockReturnValue(later);
      return json(catalog);
    });
    try {
      const result = await startResult(await post(startRequest(quoted.id, { context })));
      expect(result.status).toBe('quote_expired');
    } finally {
      clock.mockRestore();
    }
    expect(countRows('SELECT COUNT(*) AS count FROM paid_benchmark_requests')).toBe(0);
    expect(
      countRows(
        'SELECT COUNT(*) AS count FROM paid_benchmark_quotes WHERE started_request_id IS NOT NULL'
      )
    ).toBe(0);
  });
});

describe('stage reuse eligibility', () => {
  it('does not treat a pre-invalidation or below-minimum draw as reusable at stage time', async () => {
    // A stored draw for this case exists but was taken before the pair was invalidated at
    // this engine identity, and another draw is below the case's minimum revision. Neither
    // may be advertised as free work: the slot must be staged as measurable, not reused.
    sqlite
      .prepare(
        `INSERT INTO benchmark_runs
          (id, router, kind, status, started_at, engine_identity, repetitions,
            measurement_revision, min_accuracy, switch_cost_factor, max_concurrency)
        VALUES ('stale-run', 'efficient', 'decider', 'completed', '2026-01-01T00:00:00.000Z',
          ?, 3, 3, 0.7, 1, 80)`
      )
      .run(ENGINE);
    sqlite
      .prepare(
        `INSERT INTO case_results
          (run_id, model, variant, case_id, score, latency_ms, cost_usd, rep, timed_out,
            exit_code, prompt_revision)
        VALUES ('stale-run', 'vendor/alpha', 'high', 'supp-agent-term-pwd-base', 1, 10, 0.01, 0,
          0, 0, 2)`
      )
      .run();
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles
          (router, model, variant, engine_identity, repetitions, status, invalidated_at,
            requested_at, updated_at)
        VALUES ('efficient', 'vendor/alpha', 'high', ?, 3, 'failed',
          '2026-01-02T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
          '2026-01-01T00:00:00.000Z')`
      )
      .run(ENGINE);

    const quoted = await quote();
    if (quoted.status !== 'ready') throw new Error('expected a ready quote');
    // The planner never counted those draws as reuse.
    expect(quoted.cases.reused).toBe(0);
    expect(quoted.cases.exclusive).toBe(SLOTS);

    const started = await startResult(await post(startRequest(quoted.id)));
    if (started.status !== 'started') throw new Error('start refused');
    let progress = started.request;
    for (let attempt = 0; attempt < 40 && progress.status === 'preparing'; attempt += 1)
      progress = await progressBody(await post(progressRequest()));
    // Stage agrees with the plan: nothing was silently marked reused.
    if (progress.status !== 'active') throw new Error(`expected active, got ${progress.status}`);
    expect(progress.counts.reused).toBe(0);
    expect(progress.counts.queued).toBe(SLOTS);
  });

  it('still reuses a compatible older recovered result at stage time', async () => {
    // Only a stale 1-repetition draw exists; the plan reuses that slot and stages the rest.
    sqlite
      .prepare(
        `INSERT INTO benchmark_runs
          (id, router, kind, status, started_at, engine_identity, repetitions,
            measurement_revision, min_accuracy, switch_cost_factor, max_concurrency)
        VALUES ('compatible-run', 'efficient', 'decider', 'completed',
          '2026-01-01T00:00:00.000Z', ?, 3, 3, 0.7, 1, 80)`
      )
      .run(ENGINE);
    // A real case id from the measured set, so the slot maps to a plan index.
    sqlite
      .prepare(
        `INSERT INTO case_results
          (run_id, model, variant, case_id, score, latency_ms, cost_usd, rep, timed_out,
            exit_code, prompt_revision)
        VALUES ('compatible-run', 'vendor/alpha', 'high', ?, 1, 10, 0.01, 0, 0, 0, 3)`
      )
      .run(CASES[0]?.id);
    const quoted = await quote();
    if (quoted.status !== 'ready') throw new Error('expected a ready quote');
    expect(quoted.cases.reused).toBe(1);
    const started = await startResult(await post(startRequest(quoted.id)));
    if (started.status !== 'started') throw new Error('start refused');
    let progress = started.request;
    for (let attempt = 0; attempt < 40 && progress.status === 'preparing'; attempt += 1)
      progress = await progressBody(await post(progressRequest()));
    if (progress.status !== 'active') throw new Error(`expected active, got ${progress.status}`);
    expect(progress.counts.reused).toBe(1);
    expect(progress.counts.queued).toBe(SLOTS - 1);
  });

  it('skips staging entirely for a ready serving pair', async () => {
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles
          (router, model, variant, engine_identity, repetitions, status, run_id, requested_at,
            updated_at)
        VALUES ('efficient', 'vendor/alpha', 'high', ?, 3, 'ready', 'run-ready',
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`
      )
      .run(ENGINE);
    const quoted = await quote();
    // Nothing to measure: an already-served pool produces no quote at all.
    expect(quoted.status).toBe('empty');
    expect(countRows('SELECT COUNT(*) AS count FROM paid_benchmark_requests')).toBe(0);
    expect(countRows('SELECT COUNT(*) AS count FROM paid_benchmark_request_cases')).toBe(0);
  });
});

describe('terminal unusable measurement', () => {
  /** Quote, start and advance the real staging path until the request is active. */
  async function activeRequest(): Promise<{ requestId: string; cases: number }> {
    const quoted = await quote();
    if (quoted.status !== 'ready') throw new Error('quote not ready');
    const started = await startResult(await post(startRequest(quoted.id)));
    if (started.status !== 'started') throw new Error('start refused');
    let progress = started.request;
    for (let attempt = 0; attempt < 20 && progress.status === 'preparing'; attempt += 1)
      progress = await progressBody(await post(progressRequest()));
    if (progress.status !== 'active')
      throw new Error(`expected an active request, got ${progress.status}`);
    return { requestId: progress.id, cases: SLOTS };
  }

  /**
   * Settle canonical case runs the way the measured path does for a scored, unusable
   * result: the canonical `settled` transition with `result_usable = 0` propagates the
   * failed display state in the same application-layer transition batch.
   */
  async function settleUnusable(
    error: string,
    only?: ReadonlyArray<{ model: string; variant: string; rep: number; case_id: string }>
  ): Promise<void> {
    sqlite
      .prepare(
        `INSERT INTO case_results (
          run_id, model, variant, case_id, score, latency_ms, error, exit_code, rep,
          timed_out, prompt_revision
        )
        SELECT 'exec-1', model, variant, case_id, 0, 1, ?, 1, rep, 0, 1
        FROM benchmark_case_runs`
      )
      .run(error);
    const rows = sqlite
      .prepare('SELECT model, variant, rep, case_id FROM benchmark_case_runs')
      .all() as Array<{ model: string; variant: string; rep: number; case_id: string }>;
    const named = only
      ? new Set(only.map(row => JSON.stringify([row.model, row.variant, row.rep, row.case_id])))
      : null;
    for (const row of rows) {
      if (named && !named.has(JSON.stringify([row.model, row.variant, row.rep, row.case_id])))
        continue;
      sqlite
        .prepare(
          `UPDATE benchmark_case_runs
          SET status = 'running', executor_run_id = 'exec-1', executor_token = 'token-1'
          WHERE model = ? AND variant = ? AND rep = ? AND case_id = ?`
        )
        .run(row.model, row.variant, row.rep, row.case_id);
      await db.batch(
        completePaidCaseStatements(db, {
          key: {
            engineIdentity: ENGINE,
            model: row.model,
            variant: row.variant,
            rep: row.rep,
            caseId: row.case_id,
          },
          generation: { runId: 'exec-1', token: 'token-1', generation: 1 },
          resultUsable: false,
          settlementId: 'settle-unusable',
          now: Date.parse('2026-01-02T00:00:00.000Z'),
        })
      );
    }
  }

  function insertPriorCharge(requestId: string, microdollars: number): void {
    const run = sqlite
      .prepare('SELECT model, variant, rep, case_id FROM benchmark_case_runs LIMIT 1')
      .get() as { model: string; variant: string; rep: number; case_id: string };
    sqlite
      .prepare(
        `INSERT INTO paid_model_requests (
          id, engine_identity, model, variant, rep, case_id, generation, pool_request_id,
          state, assignment_id, owner_type, owner_id, platform_covered, reason, created_at,
          updated_at
        ) VALUES ('mr-prior', ?, ?, ?, ?, ?, 1, ?, 'completed', 'assignment-prior', 'user',
          'user-1', 0, NULL, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`
      )
      .run(ENGINE, run.model, run.variant, run.rep, run.case_id, requestId);
    sqlite
      .prepare(
        `INSERT INTO paid_attempt_usage (
          usage_id, model_request_id, request_id, engine_identity, model, variant, rep,
          case_id, generation, owner_type, owner_id, microdollars, platform_covered, created_at
        ) VALUES ('usage-prior', 'mr-prior', ?, ?, ?, ?, ?, ?, 1, 'user', 'user-1', ?, 0,
          '2026-01-01T00:00:00.000Z')`
      )
      .run(requestId, ENGINE, run.model, run.variant, run.rep, run.case_id, microdollars);
    // The store's receipt batch also raises the request total; mirror it.
    sqlite
      .prepare('UPDATE paid_benchmark_requests SET charged_microdollars = ? WHERE id = ?')
      .run(microdollars, requestId);
  }

  it('terminalizes a request whose measured slots all finished unusable, once', async () => {
    // The exact fixture: every staged slot's canonical run settled with a scored
    // `admission_unavailable` and `result_usable = 0`, its display row still `queued`.
    const { requestId } = await activeRequest();
    insertPriorCharge(requestId, 250);
    await settleUnusable('admission_unavailable: The gateway could not confirm admission; retry.');
    expect(requestRow()?.status).toBe('active');

    const summary = await reconcilePaidBenchmarkRequests(paidBindings(db));
    // Visible terminal state with a clear reason, never a silent `active` row.
    expect(summary.failed).toEqual([requestId]);
    expect(requestRow()).toMatchObject({ status: 'failed' });
    const failed = sqlite
      .prepare(
        'SELECT status, failure_reason, failure_retryable FROM paid_benchmark_requests WHERE id = ?'
      )
      .get(requestId) as { status: string; failure_reason: string; failure_retryable: number };
    expect(failed.status).toBe('failed');
    expect(failed.failure_reason).toBe('No case produced a usable result.');
    // Retryable: the owner may confirm again; nothing resumes this confirmation by itself.
    expect(failed.failure_retryable).toBe(1);
    // Each display row shows the fixed request-facing copy, never the raw scored error: the
    // fixture's error text came from a shared execution and is user-facing here only through
    // the controlled reason.
    expect(
      sqlite
        .prepare(
          'SELECT DISTINCT status, reason FROM paid_benchmark_request_cases WHERE request_id = ?'
        )
        .all(requestId)
    ).toEqual([{ status: 'failed', reason: 'The measurement finished without a usable result.' }]);
    expect(
      countRows(
        "SELECT COUNT(*) AS count FROM paid_benchmark_request_cases WHERE reason LIKE '%admission_unavailable%'"
      )
    ).toBe(0);
    // The prior billed call is untouched: no retro refund, no new spend, no new run.
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM paid_attempt_usage').get()).toEqual({
      count: 1,
    });
    const runs = countRows('SELECT COUNT(*) AS count FROM benchmark_runs');
    const caseRuns = countRows('SELECT COUNT(*) AS count FROM benchmark_case_runs');

    // Already-terminal display rows are not rewritten: capture them, then prove repeated
    // passes change neither their status, reason nor `updated_at`.
    const before = sqlite
      .prepare(
        `SELECT case_id, status, reason, updated_at FROM paid_benchmark_request_cases
        WHERE request_id = ? ORDER BY case_id`
      )
      .all(requestId);

    // The same confirmation never relaunches: the next pass finds nothing live.
    const again = await reconcilePaidBenchmarkRequests(paidBindings(db));
    expect(again).toMatchObject({ failed: [], completed: [] });
    expect(requestRow()?.status).toBe('failed');
    expect(countRows('SELECT COUNT(*) AS count FROM benchmark_runs')).toBe(runs);
    expect(countRows('SELECT COUNT(*) AS count FROM benchmark_case_runs')).toBe(caseRuns);
    expect(countRows('SELECT COUNT(*) AS count FROM paid_attempt_usage')).toBe(1);
    for (let pass = 0; pass < 3; pass += 1) {
      await reconcilePaidBenchmarkRequests(paidBindings(db));
      await progressBody(await post(progressRequest()));
    }
    expect(
      sqlite
        .prepare(
          `SELECT case_id, status, reason, updated_at FROM paid_benchmark_request_cases
          WHERE request_id = ? ORDER BY case_id`
        )
        .all(requestId)
    ).toEqual(before);

    // The owner's own progress read reports the same terminal state.
    const progress = await progressBody(await post(progressRequest()));
    expect(progress.status).toBe('failed');
    if (progress.status !== 'failed') return;
    expect(progress.reason).toBe('No case produced a usable result.');
    expect(progress.retryable).toBe(true);
    expect(progress.counts.failed).toBe(SLOTS);
    expect(progress.chargedMicrodollars).toBe(250);
  });

  it('never copies a raw scored error into the request-facing reason', async () => {
    // Two slots finish unusable with different raw diagnostics, one of which looks like it
    // carries another payer's and provider's details. The display copy must not depend on
    // either: an unusable slot with no controlled reason shows one fixed safe note.
    const { requestId } = await activeRequest();
    const rows = sqlite
      .prepare(
        'SELECT model, variant, rep, case_id FROM benchmark_case_runs ORDER BY case_id LIMIT 2'
      )
      .all() as Array<{ model: string; variant: string; rep: number; case_id: string }>;
    const raw = [
      'HTTP 502 from upstream: org=acme key=sk-live-abc customer=someone@example.com',
      'admission_unavailable: The gateway could not confirm admission; retry.',
    ];
    for (const [index, row] of rows.entries()) {
      sqlite
        .prepare(
          `INSERT INTO case_results (
            run_id, model, variant, case_id, score, latency_ms, error, exit_code, rep,
            timed_out, prompt_revision
          ) VALUES ('exec-1', ?, ?, ?, 0, 1, ?, 1, ?, 0, 1)`
        )
        .run(row.model, row.variant, row.case_id, raw[index], row.rep);
      sqlite
        .prepare(
          `UPDATE benchmark_case_runs
          SET status = 'running', executor_run_id = 'exec-1', executor_token = 'token-1'
          WHERE model = ? AND variant = ? AND rep = ? AND case_id = ?`
        )
        .run(row.model, row.variant, row.rep, row.case_id);
      await db.batch(
        completePaidCaseStatements(db, {
          key: {
            engineIdentity: ENGINE,
            model: row.model,
            variant: row.variant,
            rep: row.rep,
            caseId: row.case_id,
          },
          generation: { runId: 'exec-1', token: 'token-1', generation: 1 },
          resultUsable: false,
          settlementId: 'settle-unusable',
          now: Date.parse('2026-01-02T00:00:00.000Z'),
        })
      );
    }

    await progressBody(await post(progressRequest()));
    const shown = sqlite
      .prepare(
        `SELECT DISTINCT reason FROM paid_benchmark_request_cases
        WHERE request_id = ? AND case_id IN (?, ?) AND status = 'failed'`
      )
      .all(requestId, rows[0]?.case_id, rows[1]?.case_id) as Array<{ reason: string }>;
    expect(shown).toEqual([{ reason: 'The measurement finished without a usable result.' }]);
    const leaked = sqlite
      .prepare(
        `SELECT COUNT(*) AS count FROM paid_benchmark_request_cases
        WHERE request_id = ?
          AND (reason LIKE '%sk-live%' OR reason LIKE '%acme%' OR reason LIKE '%admission_unavailable%'
            OR reason LIKE '%example.com%')`
      )
      .get(requestId) as { count: number };
    expect(leaked).toEqual({ count: 0 });

    // The raw diagnostics are still in `case_results`, where an operator can read them.
    expect(
      countRows("SELECT COUNT(*) AS count FROM case_results WHERE error LIKE '%sk-live%'")
    ).toBe(1);
  });

  it('reports a controlled canonical reason when the run recorded one', async () => {
    // A permanently unavailable pair writes its own reason on the canonical run and
    // propagates it to the display rows in the same production transition batch.
    const { requestId } = await activeRequest();
    const row = sqlite
      .prepare(
        'SELECT model, variant, rep, case_id FROM benchmark_case_runs ORDER BY case_id LIMIT 1'
      )
      .get() as { model: string; variant: string; rep: number; case_id: string };
    await db.batch(
      failPaidCasesForUnavailablePairStatements(db, {
        engineIdentity: ENGINE,
        model: row.model,
        variant: row.variant,
        reason: 'This model pair is no longer available.',
        transitionId: 'settle-unavailable',
        now: Date.parse('2026-01-02T00:00:00.000Z'),
      })
    );

    await progressBody(await post(progressRequest()));
    expect(
      sqlite
        .prepare(
          'SELECT status, reason FROM paid_benchmark_request_cases WHERE request_id = ? AND case_id = ?'
        )
        .get(requestId, row.case_id)
    ).toEqual({ status: 'failed', reason: 'This model pair is no longer available.' });
  });

  it('does not fail an active request whose staging has not reached plan_cases', async () => {
    // A partial staging snapshot is not a terminal outcome: the missing slots still owe
    // display rows, so the active settle must leave the request for the next tick.
    const { requestId } = await activeRequest();
    await settleUnusable('admission_unavailable: retry.');
    sqlite
      .prepare('UPDATE paid_benchmark_requests SET staged_cases = plan_cases - 1 WHERE id = ?')
      .run(requestId);
    const request = paidRequestRow(requestId);
    const settled = await finishPaidBenchmarkRequest(paidBindings(db), request, null, {
      now: Date.parse('2026-01-02T00:00:00.000Z'),
    });
    expect(settled?.status).toBe('active');
    expect(requestRow()?.status).toBe('active');
  });

  it('does not fail an active progress poll whose staging has not reached plan_cases', async () => {
    const { requestId } = await activeRequest();
    await settleUnusable('admission_unavailable: retry.');
    sqlite
      .prepare('UPDATE paid_benchmark_requests SET staged_cases = plan_cases - 1 WHERE id = ?')
      .run(requestId);
    const polled = await progressBody(await post(progressRequest()));
    expect(polled.status).toBe('active');
    expect(requestRow()?.status).toBe('active');
  });

  it('repairs a queued display backfill before a progress poll settles', async () => {
    const { requestId } = await activeRequest();
    await settleUnusable('admission_unavailable: retry.');
    // Simulate migration-era stale rows: one canonical run already has a usable result while
    // its display row is still failed and the request is queued for backfill.
    sqlite
      .prepare(
        `UPDATE benchmark_case_runs SET result_usable = 1
        WHERE rowid = (SELECT MIN(rowid) FROM benchmark_case_runs)`
      )
      .run();
    sqlite
      .prepare('INSERT INTO paid_benchmark_display_backfill (request_id) VALUES (?)')
      .run(requestId);
    const polled = await progressBody(await post(progressRequest()));
    expect(polled.status).toBe('completed');
    expect(requestRow()?.status).toBe('completed');
    expect(countRows('SELECT COUNT(*) AS count FROM paid_benchmark_display_backfill')).toBe(0);
  });

  it('repairs a queued display backfill before finish fails an active request', async () => {
    const { requestId } = await activeRequest();
    await settleUnusable('admission_unavailable: retry.');
    sqlite
      .prepare(
        `UPDATE benchmark_case_runs SET result_usable = 1
        WHERE rowid = (SELECT MIN(rowid) FROM benchmark_case_runs)`
      )
      .run();
    sqlite
      .prepare('INSERT INTO paid_benchmark_display_backfill (request_id) VALUES (?)')
      .run(requestId);
    const request = paidRequestRow(requestId);
    const settled = await finishPaidBenchmarkRequest(paidBindings(db), request, null, {
      now: Date.parse('2026-01-02T00:00:00.000Z'),
    });
    expect(settled?.status).toBe('completed');
    expect(requestRow()?.status).toBe('completed');
    expect(countRows('SELECT COUNT(*) AS count FROM paid_benchmark_display_backfill')).toBe(0);
  });

  it('keeps a live slot live, completes on a usable slot and promotes a late usable result', async () => {
    // Two slots behave differently: one conclusively unusable while the other is still
    // pending, so the request must NOT be terminalized yet; then the unusable slot's own
    // run proves usable late and must be promoted to done, and the request completes once
    // the last slot is terminal.
    const { requestId } = await activeRequest();
    const [first] = sqlite
      .prepare(
        'SELECT model, variant, rep, case_id FROM benchmark_case_runs ORDER BY case_id LIMIT 1'
      )
      .all() as Array<{ model: string; variant: string; rep: number; case_id: string }>;
    await settleUnusable('admission_unavailable: retry.', [first]);

    const firstPass = await progressBody(await post(progressRequest()));
    if (firstPass.status !== 'active') throw new Error(`expected active, got ${firstPass.status}`);
    expect(firstPass.counts.queued).toBe(SLOTS - 1);
    expect(firstPass.counts.failed).toBe(1);
    expect(firstPass.counts.done).toBe(0);
    expect(requestRow()?.status).toBe('active');

    // A late usable result for that same execution arrives (the run's own late-result path
    // raises `result_usable` on the terminal row). The next read promotes it, never counts
    // it as a failure.
    await db.batch(
      completePaidCaseStatements(db, {
        key: {
          engineIdentity: ENGINE,
          model: first.model,
          variant: first.variant,
          rep: first.rep,
          caseId: first.case_id,
        },
        generation: { runId: 'exec-1', token: 'token-1', generation: 1 },
        resultUsable: true,
        settlementId: 'settle-unusable',
        now: Date.parse('2026-01-03T00:00:00.000Z'),
      })
    );
    const promoted = await progressBody(await post(progressRequest()));
    if (promoted.status !== 'active') throw new Error(`expected active, got ${promoted.status}`);
    expect(promoted.counts.done).toBe(1);
    expect(promoted.counts.failed).toBe(0);
    expect(
      sqlite
        .prepare(
          'SELECT status, reason FROM paid_benchmark_request_cases WHERE request_id = ? AND case_id = ?'
        )
        .get(requestId, first.case_id)
    ).toEqual({ status: 'done', reason: null });

    // Every remaining slot finishes usable too: the request completes with its pins intent.
    const remaining = sqlite
      .prepare(
        `SELECT model, variant, rep, case_id FROM benchmark_case_runs
        WHERE status IN ('queued', 'running')`
      )
      .all() as Array<{ model: string; variant: string; rep: number; case_id: string }>;
    for (const row of remaining) {
      sqlite
        .prepare(
          `UPDATE benchmark_case_runs
          SET status = 'running', executor_run_id = 'exec-2', executor_token = 'token-2'
          WHERE model = ? AND variant = ? AND rep = ? AND case_id = ?`
        )
        .run(row.model, row.variant, row.rep, row.case_id);
      await db.batch(
        completePaidCaseStatements(db, {
          key: {
            engineIdentity: ENGINE,
            model: row.model,
            variant: row.variant,
            rep: row.rep,
            caseId: row.case_id,
          },
          generation: { runId: 'exec-2', token: 'token-2', generation: 1 },
          resultUsable: true,
          settlementId: 'settle-usable',
          now: Date.parse('2026-01-02T00:00:00.000Z'),
        })
      );
    }
    const completed = await progressBody(await post(progressRequest()));
    expect(completed.status).toBe('completed');
    if (completed.status !== 'completed') return;
    expect(completed.counts.done).toBe(SLOTS);
    expect(completed.counts.failed).toBe(0);
  });
});
