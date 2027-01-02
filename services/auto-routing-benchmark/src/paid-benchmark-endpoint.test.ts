import type { HonoEnv } from './paid-benchmark-test-harness';
import { reconcilePaidPayerReceipts } from './paid-benchmark';
import { describe, it, expect, vi } from 'vitest';
import {
  LOCAL_STS_ISSUER,
  Hono,
  stsBinding,
  BENCHMARK_PLATFORM_PROJECT_ID,
  CustomRouterPoolPinsRequestSchema,
  PAID_BENCHMARK_PATH,
  benchmarkProjectId,
  BenchmarkUsageReceiptRequestSchema,
  PaidBenchmarkQuoteSchema,
  openPaidDatabase,
  pauseUnfundedPaidRequests,
  reconcilePaidBenchmarkRequests,
  reconcilePaidUsageReceipts,
  registerPaidBenchmarkRoutes,
  SERVING_EVIDENCE_GONE_REASON,
  parseTraceContext,
  runWithTraceContext,
  CATALOG,
  ENGINE,
  CASES,
  REPS,
  SLOTS,
  ROUTER_ID,
  CONTEXT,
  db,
  sqlite,
  billing,
  pins,
  parseBody,
  json,
  paidBindings,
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
  setCatalog,
  setDb,
  setupPaidBenchmarkHarness,
} from './paid-benchmark-test-harness';

setupPaidBenchmarkHarness();

describe('paid benchmark endpoint', () => {
  it('quotes the exact missing repetition slots and stages them before activating', async () => {
    const quoted = await quote();
    expect(quoted.status).toBe('ready');
    if (quoted.status !== 'ready') return;
    expect(quoted.cases).toEqual({ reused: 0, covered: 0, shared: 0, exclusive: SLOTS });
    expect(quoted.estimateMicrodollars).toBe(quoted.maximumMicrodollars);
    expect(quoted.maximumMicrodollars).toBeGreaterThan(0);

    const started = await startResult(await post(startRequest(quoted.id)));
    expect(started.status).toBe('started');
    // No hold, no charge: the click only writes D1 rows. Usage charges happen per model later.
    expect(billing).toHaveLength(0);
    expect(requestRow()?.maximum_microdollars).toBe(quoted.maximumMicrodollars);
    if (started.status !== 'started') return;
    // Staging is paged: the click may only have staged the first slices.
    expect(['preparing', 'active']).toContain(started.request.status);

    let progress = started.request;
    for (let attempt = 0; attempt < 20 && progress.status === 'preparing'; attempt += 1)
      progress = await progressBody(await post(progressRequest()));
    if (progress.status !== 'active')
      throw new Error(`expected an active request, got ${progress.status}`);
    expect(progress.counts.queued).toBe(SLOTS);
    expect(requestRow()?.status).toBe('active');
    expect(billing).toHaveLength(0);
  });

  it('active progress polls and cron ticks skip reading quote plan JSON', async () => {
    const quoted = await quote();
    if (quoted.status !== 'ready') throw new Error('quote not ready');
    const started = await startResult(await post(startRequest(quoted.id)));
    if (started.status !== 'started') throw new Error('start refused');
    let progress = started.request;
    for (let attempt = 0; attempt < 20 && progress.status === 'preparing'; attempt += 1)
      progress = await progressBody(await post(progressRequest()));
    if (progress.status !== 'active') throw new Error(`expected active, got ${progress.status}`);

    const captured: string[] = [];
    const base = db;
    setDb(
      new Proxy(base, {
        get(target, property) {
          if (property === 'prepare')
            return (sql: string) => {
              captured.push(sql);
              return target.prepare(sql);
            };
          const value = Reflect.get(target, property);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) as D1Database
    );

    const readsQuotePlan = (sql: string) =>
      !/^\s*DELETE\b/i.test(sql) && /\bFROM\s+paid_benchmark_quotes\b/i.test(sql);

    const polled = await progressBody(await post(progressRequest()));
    expect(polled.status).toBe('active');
    expect(captured.some(readsQuotePlan)).toBe(false);

    captured.length = 0;
    await reconcilePaidBenchmarkRequests(paidBindings(db));
    expect(captured.some(readsQuotePlan)).toBe(false);
  });

  it('reaps expired unstarted quotes on scheduled reconciliation', async () => {
    const expired = new Date(Date.now() - 60_000).toISOString();
    const live = new Date(Date.now() + 600_000).toISOString();
    const insert = sqlite.prepare(
      `INSERT INTO paid_benchmark_quotes (
        id, owner_type, owner_id, organization_id, router, router_id, pool_version,
        engine_identity, context, plan, estimate_microdollars, maximum_microdollars,
        plan_cases, expires_at, started_request_id, created_at, updated_at
      ) VALUES (?, 'user', ?, NULL, 'efficient', ?, 'v1', ?, '{}', '{}', 100, 100, 0, ?, ?, ?, ?)`
    );
    insert.run('quote-expired-one', 'user-1', 'router-1', ENGINE, expired, null, expired, expired);
    insert.run('quote-expired-two', 'user-2', 'router-2', ENGINE, expired, null, expired, expired);
    insert.run(
      'quote-started',
      'user-1',
      'router-3',
      ENGINE,
      expired,
      'request-1',
      expired,
      expired
    );
    insert.run('quote-live', 'user-1', 'router-4', ENGINE, live, null, live, live);

    await reconcilePaidBenchmarkRequests(paidBindings(db));

    expect(
      (
        sqlite.prepare('SELECT id FROM paid_benchmark_quotes ORDER BY id').all() as {
          id: string;
        }[]
      ).map(row => row.id)
    ).toEqual(['quote-live', 'quote-started']);
  });

  it('is idempotent when the same click is retried', async () => {
    const quoted = await quote();
    if (quoted.status !== 'ready') throw new Error('quote not ready');
    const first = await startResult(await post(startRequest(quoted.id)));
    const second = await startResult(await post(startRequest(quoted.id)));
    if (first.status !== 'started' || second.status !== 'started')
      throw new Error(`start refused: ${first.status} / ${second.status}`);
    expect(startedRequestId(second.request)).toBe(startedRequestId(first.request));
    expect(countRows('SELECT COUNT(*) AS count FROM paid_benchmark_requests')).toBe(1);
    expect(billing).toHaveLength(0);
  });

  it('pauses a live request immediately and stays paused', async () => {
    const quoted = await quote();
    if (quoted.status !== 'ready') throw new Error('quote not ready');
    const started = await startResult(await post(startRequest(quoted.id)));
    if (started.status !== 'started') throw new Error('start refused');
    const paused = await progressBody(await post(pauseRequest(startedRequestId(started.request))));
    expect(paused.status).toBe('paused');
    expect(requestRow()?.status).toBe('paused');
    // A paused request is no longer live: the fence reports nothing left to pause.
    const again = await progressBody(await post(pauseRequest(startedRequestId(started.request))));
    expect(again.status).toBe('empty');
    expect(billing).toHaveLength(0);
  });

  it('refuses a progress or pause call from another owner', async () => {
    const quoted = await quote();
    if (quoted.status !== 'ready') throw new Error('quote not ready');
    const started = await startResult(await post(startRequest(quoted.id)));
    if (started.status !== 'started') throw new Error('start refused');
    const foreignProgress = await progressBody(
      await post({ ...progressRequest(), ownerId: 'user-2' })
    );
    expect(foreignProgress.status).toBe('empty');
    const foreignPause = await progressBody(
      await post(pauseRequest(startedRequestId(started.request), 'user-2'))
    );
    expect(foreignPause.status).toBe('empty');
  });

  it('rejects a start whose pool changed after the quote', async () => {
    const quoted = await quote();
    if (quoted.status !== 'ready') throw new Error('quote not ready');
    const result = await startResult(
      await post(startRequest(quoted.id, { poolVersion: 'pool-v2' }))
    );
    expect(result.status).toBe('quote_mismatch');
    expect(countRows('SELECT COUNT(*) AS count FROM paid_benchmark_requests')).toBe(0);
  });

  it('accepts a pin-only context change when the pool identity is unchanged', async () => {
    // A settlement published a serving pin between quote and start: the context now carries
    // it, but the measurement identity (and so `pool_version`) did not change. That must not
    // invalidate a valid quote.
    const quoted = await quote();
    if (quoted.status !== 'ready') throw new Error('quote not ready');
    const withPin = {
      ...CONTEXT,
      entries: [
        {
          kind: 'gateway' as const,
          model: 'vendor/alpha',
          servingPin: {
            model: 'vendor/alpha',
            pinnedAt: '2026-01-01T00:00:00.000Z',
            confirmedAt: '2026-01-01T00:00:00.000Z',
          },
        },
      ],
    };
    const started = await startResult(
      await post(startRequest(quoted.id, { context: withPin as typeof CONTEXT }))
    );
    expect(started.status).toBe('started');
    expect(countRows('SELECT COUNT(*) AS count FROM paid_benchmark_requests')).toBe(1);
  });

  it('rejects an expired quote', async () => {
    const quoted = await quote();
    if (quoted.status !== 'ready') throw new Error('quote not ready');
    sqlite
      .prepare('UPDATE paid_benchmark_quotes SET expires_at = ?')
      .run('2020-01-01T00:00:00.000Z');
    expect((await startResult(await post(startRequest(quoted.id)))).status).toBe('quote_expired');
  });

  it('never benchmarks a second time when the same instant clicks twice', async () => {
    const quoted = await quote();
    if (quoted.status !== 'ready') throw new Error('quote not ready');
    const [first, second] = await Promise.all([
      startResult(await post(startRequest(quoted.id))),
      startResult(await post(startRequest(quoted.id))),
    ]);
    // One click wins; the loser reconciles the winner's request or is told the quote is used.
    for (const result of [first, second])
      expect(['started', 'quote_mismatch']).toContain(result.status);
    expect([first, second].filter(result => result.status === 'started').length).toBeGreaterThan(0);
    expect(countRows('SELECT COUNT(*) AS count FROM paid_benchmark_requests')).toBe(1);
  });
});

describe('paid benchmark reuse', () => {
  it('quotes a fully reused pool at zero, activates it, and completes without a charge', async () => {
    sqlite
      .prepare(
        `INSERT INTO benchmark_runs
          (id, router, kind, status, started_at, engine_identity, repetitions,
            measurement_revision, min_accuracy, switch_cost_factor, max_concurrency)
        VALUES ('run-seed', 'efficient', 'decider', 'completed', ?, ?, 3, 3, 0.7, 1, 80)`
      )
      .run('2026-01-01T00:00:00.000Z', ENGINE);
    const insert = sqlite.prepare(
      `INSERT INTO case_results
        (run_id, model, variant, case_id, score, latency_ms, cost_usd, rep, timed_out,
          exit_code, prompt_revision)
      VALUES ('run-seed', 'vendor/alpha', 'high', ?, 1, 10, 0.01, ?, 0, 0, 3)`
    );
    for (const benchCase of CASES)
      for (let rep = 0; rep < REPS; rep += 1) insert.run(benchCase.id, rep);

    const quoted = await quote();
    expect(quoted.status).toBe('ready');
    if (quoted.status !== 'ready') return;
    expect(quoted.cases).toEqual({ reused: SLOTS, covered: 0, shared: 0, exclusive: 0 });
    expect(quoted.maximumMicrodollars).toBe(0);
    expect(quoted.estimateMicrodollars).toBe(0);

    const started = await startResult(await post(startRequest(quoted.id)));
    expect(started.status).toBe('started');
    if (started.status !== 'started') return;
    let progress = started.request;
    for (let attempt = 0; attempt < 20 && progress.status === 'preparing'; attempt += 1)
      progress = await progressBody(await post(progressRequest()));
    if (progress.status !== 'completed')
      throw new Error(`expected a completed request, got ${progress.status}`);
    expect(progress.chargedMicrodollars).toBe(0);
    expect(progress.counts.reused).toBe(SLOTS);
    expect(billing).toHaveLength(0);
  });

  it('quotes zero to move a saved pin onto a ready shared target', async () => {
    const ALIAS = '~vendor/latest';
    const OLD_TARGET = 'vendor/old-target';
    const NEW_TARGET = 'vendor/alpha';
    // The alias moved to vendor/alpha and another pool's shared result already readied it;
    // this pool still pins the old target, so its only remaining decision is that move.
    setCatalog({
      data: [...CATALOG.data, { id: ALIAS, alias_target: NEW_TARGET, pricing: null }],
    });
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles
          (router, model, variant, engine_identity, repetitions, status, run_id, requested_at,
            updated_at)
        VALUES ('efficient', 'vendor/alpha', 'high', ?, 3, 'ready', 'run-ready',
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`
      )
      .run(ENGINE);
    const context = {
      ...CONTEXT,
      entries: [
        {
          kind: 'gateway' as const,
          model: ALIAS,
          servingPin: { model: OLD_TARGET, pinnedAt: '2026-01-01T00:00:00.000Z' },
        },
      ],
    };
    const quoteResponse = await post({
      action: 'quote',
      ownerType: 'user',
      ownerId: 'user-1',
      routerId: ROUTER_ID,
      poolVersion: 'pool-v1',
      poolSlug: 'pool-one',
      context,
    });
    expect(quoteResponse.status).toBe(200);
    const quoted = await parseBody(quoteResponse, PaidBenchmarkQuoteSchema);
    expect(quoted.status).toBe('ready');
    if (quoted.status !== 'ready') return;
    // A zero-dollar ready quote: every slot is a free reuse of the already measured target.
    expect(quoted.estimateMicrodollars).toBe(0);
    expect(quoted.maximumMicrodollars).toBe(0);
    expect(quoted.cases).toEqual({ reused: SLOTS, covered: 0, shared: 0, exclusive: 0 });
    expect(quoted.aliases).toEqual([{ model: ALIAS, target: NEW_TARGET }]);

    // Nothing runs or is queued before the owner explicitly clicks.
    expect(countRows('SELECT COUNT(*) AS count FROM paid_benchmark_requests')).toBe(0);
    expect(countRows('SELECT COUNT(*) AS count FROM paid_benchmark_request_cases')).toBe(0);
    expect(countRows('SELECT COUNT(*) AS count FROM benchmark_case_runs')).toBe(0);
    expect(countRows('SELECT COUNT(*) AS count FROM paid_model_requests')).toBe(0);
    expect(billing).toHaveLength(0);
    expect(pins).toHaveLength(0);

    const started = await startResult(await post(startRequest(quoted.id, { context })));
    if (started.status !== 'started') throw new Error('start refused');
    let progress = started.request;
    for (let attempt = 0; attempt < 20 && progress.status === 'preparing'; attempt += 1)
      progress = await progressBody(await post(progressRequest()));
    expect(progress.status).toBe('completed');
    if (progress.status !== 'completed') return;
    expect(progress.chargedMicrodollars).toBe(0);
    expect(progress.counts.reused).toBe(SLOTS);
    // Reuse only: no benchmark case run, permit or usage exists for the move.
    expect(countRows('SELECT COUNT(*) AS count FROM benchmark_case_runs')).toBe(0);
    expect(countRows('SELECT COUNT(*) AS count FROM paid_model_requests')).toBe(0);
    expect(billing).toHaveLength(0);

    // The real drain publishes the exact alias and target the owner confirmed.
    await reconcilePaidBenchmarkRequests(paidBindings(db));
    expect(pins).toHaveLength(1);
    const pinsBody = CustomRouterPoolPinsRequestSchema.parse(pins[0]?.body);
    expect(pinsBody).toMatchObject({
      routerId: ROUTER_ID,
      ownerType: 'user',
      ownerId: 'user-1',
      poolVersion: 'pool-v1',
      aliases: [{ model: ALIAS, target: NEW_TARGET }],
    });
    expect(pinsBody.requestId).toBe(startedRequestId(progress));
    expect(
      countRows(
        "SELECT COUNT(*) AS count FROM paid_benchmark_billing_outbox WHERE status = 'delivered'"
      )
    ).toBe(1);

    // Replaying the same confirmation delivers nothing again and spends nothing.
    const replay = await startResult(await post(startRequest(quoted.id, { context })));
    expect(replay.status).toBe('started');
    await reconcilePaidBenchmarkRequests(paidBindings(db));
    expect(pins).toHaveLength(1);
    expect(countRows('SELECT COUNT(*) AS count FROM paid_benchmark_requests')).toBe(1);
    expect(countRows('SELECT COUNT(*) AS count FROM benchmark_case_runs')).toBe(0);
    expect(billing).toHaveLength(0);

    // Once the saved pin names the current target there is nothing left to ask for.
    const settled = await post({
      action: 'quote',
      ownerType: 'user',
      ownerId: 'user-1',
      routerId: ROUTER_ID,
      poolVersion: 'pool-v1',
      poolSlug: 'pool-one',
      context: {
        ...CONTEXT,
        entries: [
          {
            kind: 'gateway' as const,
            model: ALIAS,
            servingPin: { model: NEW_TARGET, pinnedAt: '2026-01-02T00:00:00.000Z' },
          },
        ],
      },
    });
    expect(await parseBody(settled, PaidBenchmarkQuoteSchema)).toEqual({ status: 'empty' });
  });

  it('completes and pins a mixed quote when its new target readies before the click', async () => {
    const ALIAS = '~vendor/latest';
    setCatalog({
      data: [...CATALOG.data, { id: ALIAS, alias_target: 'vendor/alpha', pricing: null }],
    });
    // The launcher resolves the run identity before it reads the plan, and the shared fixture
    // seeds a saved override the bot-token mint refuses. A real deployment runs an internal
    // bot user, so install one to reach the branch under test instead of failing on config.
    sqlite.prepare(`UPDATE benchmark_config SET benchmark_user_id = 'bot-internal-1'`).run();
    // The serving alias target is already measured; the new concrete target is not.
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles
          (router, model, variant, engine_identity, repetitions, status, run_id, requested_at,
            updated_at)
        VALUES ('efficient', 'vendor/alpha', 'high', ?, 3, 'ready', 'run-ready',
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`
      )
      .run(ENGINE);
    const context = {
      ...CONTEXT,
      entries: [
        { kind: 'gateway' as const, model: ALIAS },
        { kind: 'gateway' as const, model: 'vendor/cheap' },
      ],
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
    expect(quoted.status).toBe('ready');
    if (quoted.status !== 'ready') return;
    // Only the new target is demand; the alias target is a free reuse.
    expect(quoted.cases).toEqual({ reused: SLOTS, covered: 0, shared: 0, exclusive: SLOTS });
    expect(quoted.aliases).toEqual([{ model: ALIAS, target: 'vendor/alpha' }]);

    // Another measurement readies the new target before this owner clicks. The launch then
    // finds every non-serving quoted pair ready and completes without claiming a run.
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles
          (router, model, variant, engine_identity, repetitions, status, run_id, requested_at,
            updated_at)
        VALUES ('efficient', 'vendor/cheap', '', ?, 3, 'ready', 'run-ready',
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`
      )
      .run(ENGINE);

    const started = await startResult(await post(startRequest(quoted.id, { context })));
    if (started.status !== 'started') throw new Error('start refused');
    let progress = started.request;
    for (let attempt = 0; attempt < 20 && progress.status === 'preparing'; attempt += 1)
      progress = await progressBody(await post(progressRequest()));
    expect(progress.status).toBe('completed');
    if (progress.status !== 'completed') return;
    // Nothing was measured or charged: every target already serves, so completion cancels the
    // staged placeholder rows and claims no run.
    expect(progress.chargedMicrodollars).toBe(0);
    expect(
      countRows(
        "SELECT COUNT(*) AS count FROM benchmark_case_runs WHERE status IN ('queued', 'running')"
      )
    ).toBe(0);
    expect(countRows('SELECT COUNT(*) AS count FROM benchmark_runs')).toBe(0);
    expect(countRows('SELECT COUNT(*) AS count FROM paid_model_requests')).toBe(0);
    expect(billing).toHaveLength(0);

    // The completion batch carried the pin intent; the real drain delivers the confirmed alias.
    await reconcilePaidBenchmarkRequests(paidBindings(db));
    expect(pins).toHaveLength(1);
    const pinsBody = CustomRouterPoolPinsRequestSchema.parse(pins[0]?.body);
    expect(pinsBody.aliases).toEqual([{ model: ALIAS, target: 'vendor/alpha' }]);
    expect(pinsBody.requestId).toBe(startedRequestId(progress));
    expect(
      countRows(
        "SELECT COUNT(*) AS count FROM paid_benchmark_billing_outbox WHERE status = 'delivered'"
      )
    ).toBe(1);

    const caseRunsBeforeReplay = countRows('SELECT COUNT(*) AS count FROM benchmark_case_runs');
    // A replay neither starts a run nor delivers a second pin.
    const replay = await startResult(await post(startRequest(quoted.id, { context })));
    expect(replay.status).toBe('started');
    await reconcilePaidBenchmarkRequests(paidBindings(db));
    expect(pins).toHaveLength(1);
    expect(countRows('SELECT COUNT(*) AS count FROM paid_benchmark_requests')).toBe(1);
    expect(countRows('SELECT COUNT(*) AS count FROM benchmark_case_runs')).toBe(
      caseRunsBeforeReplay
    );
    expect(billing).toHaveLength(0);
  });

  it('refuses a pin move whose ready evidence is gone, before consuming', async () => {
    const ALIAS = '~vendor/latest';
    const OLD_TARGET = 'vendor/old-target';
    const NEW_TARGET = 'vendor/alpha';
    setCatalog({
      data: [...CATALOG.data, { id: ALIAS, alias_target: NEW_TARGET, pricing: null }],
    });
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles
          (router, model, variant, engine_identity, repetitions, status, run_id, requested_at,
            updated_at)
        VALUES ('efficient', 'vendor/alpha', 'high', ?, 3, 'ready', 'run-ready',
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`
      )
      .run(ENGINE);
    const context = {
      ...CONTEXT,
      entries: [
        {
          kind: 'gateway' as const,
          model: ALIAS,
          servingPin: { model: OLD_TARGET, pinnedAt: '2026-01-01T00:00:00.000Z' },
        },
      ],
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
    expect(quoted.status).toBe('ready');
    if (quoted.status !== 'ready') return;
    expect(quoted.maximumMicrodollars).toBe(0);

    // The ready profile behind the quote is removed before the owner clicks.
    sqlite
      .prepare("DELETE FROM benchmark_profiles WHERE model = 'vendor/alpha' AND status = 'ready'")
      .run();

    const started = await startResult(await post(startRequest(quoted.id, { context })));
    expect(started).toEqual({
      status: 'blocked',
      reason: SERVING_EVIDENCE_GONE_REASON,
      retryable: true,
    });
    // Nothing was consumed, staged, measured or pinned.
    expect(countRows('SELECT COUNT(*) AS count FROM paid_benchmark_requests')).toBe(0);
    expect(countRows('SELECT COUNT(*) AS count FROM paid_benchmark_request_cases')).toBe(0);
    expect(countRows('SELECT COUNT(*) AS count FROM benchmark_case_runs')).toBe(0);
    expect(countRows('SELECT COUNT(*) AS count FROM paid_model_requests')).toBe(0);
    expect(countRows('SELECT COUNT(*) AS count FROM paid_benchmark_billing_outbox')).toBe(0);
    const quoteRow = sqlite
      .prepare('SELECT started_request_id FROM paid_benchmark_quotes')
      .get() as { started_request_id: string | null };
    expect(quoteRow.started_request_id).toBeNull();
    expect(pins).toHaveLength(0);
    expect(billing).toHaveLength(0);

    // A re-inserted `ready` row with no measuring run is still not serving evidence: the same
    // quote refuses while it points nowhere, and confirms once provenance returns.
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles
          (router, model, variant, engine_identity, repetitions, status, run_id, requested_at,
            updated_at)
        VALUES ('efficient', 'vendor/alpha', 'high', ?, 3, 'ready', NULL,
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`
      )
      .run(ENGINE);
    expect(await startResult(await post(startRequest(quoted.id, { context })))).toEqual({
      status: 'blocked',
      reason: SERVING_EVIDENCE_GONE_REASON,
      retryable: true,
    });
    expect(countRows('SELECT COUNT(*) AS count FROM paid_benchmark_requests')).toBe(0);
    sqlite
      .prepare("UPDATE benchmark_profiles SET run_id = 'run-ready' WHERE model = 'vendor/alpha'")
      .run();
    const retried = await startResult(await post(startRequest(quoted.id, { context })));
    expect(retried.status).toBe('started');
    expect(countRows('SELECT COUNT(*) AS count FROM paid_benchmark_requests')).toBe(1);
    expect(countRows('SELECT COUNT(*) AS count FROM benchmark_case_runs')).toBe(0);
    expect(billing).toHaveLength(0);
  });
});

describe('unfunded pause', () => {
  const KEY = {
    engineIdentity: 'engine-test',
    model: 'vendor/alpha',
    variant: 'high',
    rep: 0,
  };

  function seedRunningCase(
    target: ReturnType<typeof openPaidDatabase>['sqlite'],
    input: { caseId: string; generation?: number }
  ) {
    target
      .prepare(
        `INSERT INTO benchmark_case_runs
          (engine_identity, model, variant, rep, case_id, status, generation, executor_run_id,
            executor_token, platform_covered, result_usable, created_at, updated_at, started_at)
        VALUES (?, ?, ?, ?, ?, 'running', ?, 'run-1', 'token-1', 0, 0, ?, ?, ?)`
      )
      .run(
        KEY.engineIdentity,
        KEY.model,
        KEY.variant,
        KEY.rep,
        input.caseId,
        input.generation ?? 1,
        '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z'
      );
  }

  function seedPlan(
    target: ReturnType<typeof openPaidDatabase>['sqlite'],
    input: { requestId: string; owner: string; routerId: string; caseIds: string[] }
  ) {
    target
      .prepare(
        `INSERT INTO paid_benchmark_requests
          (id, owner_type, owner_id, router, router_id, pool_version, engine_identity, status,
            quote_id, estimate_microdollars, maximum_microdollars, charged_microdollars,
            plan_cases, staged_cases, actor_user_id, context, created_at, updated_at)
        VALUES (?, 'user', ?, 'efficient', ?, 'pool-v1', 'engine-test', 'active', 'q',
          20000, 20000, 500, ?, ?, ?, '{}', ?, ?)`
      )
      .run(
        input.requestId,
        input.owner,
        input.routerId,
        input.caseIds.length,
        input.caseIds.length,
        input.owner,
        '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z'
      );
    for (const caseId of input.caseIds)
      target
        .prepare(
          `INSERT INTO paid_benchmark_request_cases
            (request_id, engine_identity, model, variant, rep, case_id, status,
              covered_by_kilo, charged_microdollars, reason, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, 'running', 0, 0, NULL, ?)`
        )
        .run(
          input.requestId,
          KEY.engineIdentity,
          KEY.model,
          KEY.variant,
          KEY.rep,
          caseId,
          '2026-01-01T00:00:00.000Z'
        );
  }

  it('pauses the exact slot through the store transition and leaves a funded plan alone', async () => {
    const { db, sqlite } = openPaidDatabase();
    seedRunningCase(sqlite, { caseId: 'case-a' });
    seedRunningCase(sqlite, { caseId: 'case-b' });
    // user-a only ever had case-a (the refused slot); user-b still has case-b live.
    seedPlan(sqlite, {
      requestId: '11111111-1111-4111-8111-11111111110a',
      owner: 'user-a',
      routerId: '11111111-1111-4111-8111-11111111111a',
      caseIds: ['case-a'],
    });
    seedPlan(sqlite, {
      requestId: '11111111-1111-4111-8111-11111111110b',
      owner: 'user-b',
      routerId: '11111111-1111-4111-8111-11111111111b',
      caseIds: ['case-b'],
    });

    const result = await pauseUnfundedPaidRequests(paidBindings(db), {
      refusedCases: [
        {
          ...KEY,
          caseId: 'case-a',
          funderRequestId: '11111111-1111-4111-8111-11111111110a',
        },
      ],
      reason: 'no_payer',
    });
    // The store paused the request whose only live case was the refused slot.
    expect(result.paused).toEqual(['11111111-1111-4111-8111-11111111110a']);
    expect(result.kept).toEqual([]);
    const paused = sqlite
      .prepare(
        "SELECT status, pause_reason, charged_microdollars FROM paid_benchmark_requests WHERE owner_id = 'user-a'"
      )
      .get() as { status: string; pause_reason: string | null; charged_microdollars: number };
    expect(paused).toEqual({
      status: 'paused',
      pause_reason: 'no_funds',
      charged_microdollars: 500,
    });
    // The exact slot carries the caller's typed reason; the funded plan is untouched.
    const slot = sqlite
      .prepare(
        "SELECT status, reason FROM paid_benchmark_request_cases WHERE request_id = '11111111-1111-4111-8111-11111111110a'"
      )
      .get() as { status: string; reason: string | null };
    // The store's canonical pause reason; the runner's typed code is only a diagnostic.
    expect(slot).toEqual({ status: 'paused', reason: 'no_funds' });
    const funded = sqlite
      .prepare(
        "SELECT status, pause_reason, charged_microdollars FROM paid_benchmark_requests WHERE owner_id = 'user-b'"
      )
      .get() as { status: string; pause_reason: string | null; charged_microdollars: number };
    expect(funded).toEqual({ status: 'active', pause_reason: null, charged_microdollars: 500 });
    // Nothing is queued for a refund; JIT has no hold to return.
    expect(countRows('SELECT COUNT(*) AS count FROM paid_benchmark_billing_outbox')).toBe(0);
  });

  it('keeps a shared case running when another funded plan still pays it', async () => {
    const { db, sqlite } = openPaidDatabase();
    seedRunningCase(sqlite, { caseId: 'case-shared' });
    seedPlan(sqlite, {
      requestId: '11111111-1111-4111-8111-11111111110a',
      owner: 'user-a',
      routerId: '11111111-1111-4111-8111-11111111111a',
      caseIds: ['case-shared'],
    });
    // A second active plan also stages the same case: the slot is shared, not exclusive.
    seedPlan(sqlite, {
      requestId: '11111111-1111-4111-8111-11111111110b',
      owner: 'user-b',
      routerId: '11111111-1111-4111-8111-11111111111b',
      caseIds: ['case-shared'],
    });
    const result = await pauseUnfundedPaidRequests(paidBindings(db), {
      refusedCases: [
        {
          ...KEY,
          caseId: 'case-shared',
          funderRequestId: '11111111-1111-4111-8111-11111111110a',
        },
      ],
      reason: 'no_payer',
    });
    expect(result.paused).toEqual([]);
    const runStatus = sqlite
      .prepare("SELECT status FROM benchmark_case_runs WHERE case_id = 'case-shared'")
      .get() as { status: string };
    expect(runStatus.status).toBe('running');
    expect(
      (
        sqlite
          .prepare("SELECT status FROM paid_benchmark_requests WHERE owner_id = 'user-b'")
          .get() as { status: string }
      ).status
    ).toBe('active');
  });
});

describe('quote and staging fences', () => {
  it('returns the winner for a retried click and refuses a competing live quote', async () => {
    const quoted = await quote();
    if (quoted.status !== 'ready') throw new Error('quote not ready');
    const first = await startResult(await post(startRequest(quoted.id)));
    if (first.status !== 'started') throw new Error('start refused');
    // A retry of the same click returns the same request, never a second one.
    const retry = await startResult(await post(startRequest(quoted.id)));
    expect(retry.status).toBe('started');
    if (retry.status !== 'started') return;
    expect(startedRequestId(retry.request)).toBe(startedRequestId(first.request));
    expect(countRows('SELECT COUNT(*) AS count FROM paid_benchmark_requests')).toBe(1);
  });

  it('records serving pairs in the plan so staging writes only free reuses for them', async () => {
    // The pair is already ready at this engine: the quote is empty and nothing is staged.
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
    expect(quoted.status).toBe('empty');
    expect(countRows('SELECT COUNT(*) AS count FROM paid_benchmark_requests')).toBe(0);
  });

  it('does not create a new measured job for a serving pair in a mixed pool', async () => {
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles
          (router, model, variant, engine_identity, repetitions, status, run_id, requested_at,
            updated_at)
        VALUES ('efficient', 'vendor/alpha', 'high', ?, 3, 'ready', 'run-ready',
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`
      )
      .run(ENGINE);
    const response = await post({
      action: 'quote',
      ownerType: 'user',
      ownerId: 'user-1',
      routerId: ROUTER_ID,
      poolVersion: 'pool-v1',
      poolSlug: 'pool-one',
      context: {
        ...CONTEXT,
        entries: [
          { kind: 'gateway' as const, model: 'vendor/alpha' },
          { kind: 'gateway' as const, model: 'vendor/cheap' },
        ],
      },
    });
    const rawBody = await response.clone().text();
    const quoted = PaidBenchmarkQuoteSchema.parse(JSON.parse(rawBody));
    expect({
      http: response.status,
      status: quoted.status,
      body: rawBody.slice(0, 200),
    }).toMatchObject({
      http: 200,
      status: 'ready',
    });
    if (quoted.status !== 'ready') return;
    // Only the new target is demand.
    expect(quoted.cases.reused).toBe(SLOTS);
    expect(quoted.cases.exclusive).toBe(SLOTS);
    const mixedContext = {
      ...CONTEXT,
      entries: [
        { kind: 'gateway' as const, model: 'vendor/alpha' },
        { kind: 'gateway' as const, model: 'vendor/cheap' },
      ],
    };
    const started = await startResult(
      await post(startRequest(quoted.id, { context: mixedContext }))
    );
    if (started.status !== 'started') throw new Error('start refused');
    // Staging is paged: drive it to completion so every slot is recorded.
    let progress = started.request;
    for (let attempt = 0; attempt < 40 && progress.status === 'preparing'; attempt += 1)
      progress = await progressBody(await post(progressRequest()));
    expect(progress.status === 'active' || progress.status === 'completed').toBe(true);
    // The serving pair's slots are all reuse: no queued case exists for vendor/alpha.
    expect(
      countRows(
        "SELECT COUNT(*) AS count FROM paid_benchmark_request_cases WHERE model = 'vendor/alpha' AND status = 'queued'"
      )
    ).toBe(0);
    expect(
      countRows(
        "SELECT COUNT(*) AS count FROM paid_benchmark_request_cases WHERE model = 'vendor/cheap' AND status = 'queued'"
      )
    ).toBeGreaterThan(0);
  });
});

describe('pause durability', () => {
  it('keeps the committed pause when runner-cancel delivery fails', async () => {
    const quoted = await quote();
    if (quoted.status !== 'ready') throw new Error('quote not ready');
    const started = await startResult(await post(startRequest(quoted.id)));
    if (started.status !== 'started') throw new Error('start refused');

    // The narrow cancellation delivery throws after the pause batch commits: the pause must
    // still be committed and reported, and no run may be launched by the failure path.
    let cancellationListings = 0;
    const failingDb = new Proxy(db, {
      get(target, property) {
        if (property === 'prepare')
          return (sql: string) => {
            if (sql.includes('FROM paid_benchmark_cancellations AS cancellation')) {
              cancellationListings += 1;
              throw new Error('cancellation listing failed');
            }
            return target.prepare(sql);
          };
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as D1Database;
    const failingApp = new Hono<HonoEnv>();
    registerPaidBenchmarkRoutes(failingApp);
    const response = await failingApp.request(
      `https://bench.example.com${PAID_BENCHMARK_PATH}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(pauseRequest(startedRequestId(started.request))),
      },
      paidBindings(failingDb),
      { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
    );
    const raw = (await response.clone().json()) as { status?: string };
    expect(raw.status).toBe('paused');
    expect(cancellationListings).toBeGreaterThan(0);
    expect(requestRow()?.status).toBe('paused');
    // This request paused before any case run was claimed, so there is no running generation
    // to cancel: the delivery attempt fails for its own reason and the committed pause stands
    // with nothing to redeliver. No intent is invented for a generation that never started.
    expect(
      countRows(
        "SELECT COUNT(*) AS count FROM paid_benchmark_cancellations WHERE status = 'pending'"
      )
    ).toBe(0);
  });

  it('pauses the latest live request without a request id and never stages on the read path', async () => {
    const quoted = await quote();
    if (quoted.status !== 'ready') throw new Error('quote not ready');
    const started = await startResult(await post(startRequest(quoted.id)));
    if (started.status !== 'started') throw new Error('start refused');
    const before = countRows('SELECT COUNT(*) AS count FROM paid_benchmark_request_cases');
    const response = await post({
      action: 'pause',
      ownerType: 'user',
      ownerId: 'user-1',
      routerId: ROUTER_ID,
    });
    const body = (await response.clone().json()) as { status?: string; error?: unknown };
    expect({ status: body.status, error: body.error }).toEqual({
      status: 'paused',
      error: undefined,
    });
    // No staging happened on the pause read path.
    expect(countRows('SELECT COUNT(*) AS count FROM paid_benchmark_request_cases')).toBe(before);
    // A second fence call finds nothing live and answers empty without touching D1 plans.
    const againResponse = await post({
      action: 'pause',
      ownerType: 'user',
      ownerId: 'user-1',
      routerId: ROUTER_ID,
    });
    const againBody = (await againResponse.json()) as { status?: string; error?: unknown };
    expect({ status: againResponse.status, body: againBody }).toEqual({
      status: 200,
      body: { status: 'empty' },
    });
  });
});

describe('receipt reconciliation', () => {
  const MIXED_CASE_MODEL = 'Vendor/AlphaTurbo';
  const RECEIPT_PATH = '/api/internal/usage/receipts';

  /** One admitted model request with its stamped assignment/project. */
  function seedAdmitted(input: {
    id: string;
    usageId: string;
    assignmentId: string;
    model: string;
    projectId: string;
    updatedAt: string;
  }) {
    sqlite
      .prepare(
        `INSERT INTO paid_model_requests
          (id, engine_identity, model, variant, rep, case_id, generation, pool_request_id,
            state, assignment_id, owner_type, owner_id, platform_covered, reason, api,
            executor_user_id, project_id, usage_id, platform_organization_id,
            created_at, updated_at)
        VALUES (?, 'engine-test', ?, 'high', 0, 'case-a', 1, 'pool-request-1', 'admitted', ?,
          'user', 'user-1', 0, NULL, 'chat/completions', 'bench-user', ?, ?, NULL, ?, ?)`
      )
      .run(
        input.id,
        input.model,
        input.assignmentId,
        input.projectId,
        input.usageId,
        input.updatedAt,
        input.updatedAt
      );
  }

  function receipt(usageId: string, requestedModel: string) {
    return {
      usageId,
      status: 'recorded',
      microdollars: 1234,
      payerType: 'user',
      payerId: 'user-1',
      projectId: benchmarkProjectId({
        scope: 'user',
        slug: 'pool-one',
        routerId: ROUTER_ID,
      }),
      requestedModel,
      model: requestedModel,
      createdAt: '2026-01-01T00:00:00.000Z',
    };
  }

  it('matches the gateway\u2019s lower-cased requested_model and books the raw signed model', async () => {
    const projectId = benchmarkProjectId({ scope: 'user', slug: 'pool-one', routerId: ROUTER_ID });
    seedAdmitted({
      id: 'w1',
      usageId: 'aaaa1111-1111-4111-8111-111111111111',
      assignmentId: 'bbbb2222-2222-4222-8222-222222222222',
      model: MIXED_CASE_MODEL,
      projectId,
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    const seen: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      if (request.url.includes(RECEIPT_PATH)) {
        const body = BenchmarkUsageReceiptRequestSchema.parse(await request.json());
        return new Response(
          JSON.stringify({
            receipts: body.usageIds.map(id => receipt(id, MIXED_CASE_MODEL.toLowerCase())),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      seen.push(request.url);
      return new Response('{}', { status: 200 });
    };

    const summary = await reconcilePaidUsageReceipts(paidBindings(db), { fetchImpl });
    expect(summary.recorded).toBe(1);
    expect(summary.mismatched).toBe(0);
    // The booked receipt keeps the signed casing, not the writer's lower-cased form.
    const usage = sqlite.prepare('SELECT usage_id, model FROM paid_attempt_usage').get() as {
      usage_id: string;
      model: string;
    };
    expect(usage.model).toBe('Vendor/AlphaTurbo');
    // No provider or other upstream was contacted.
    expect(seen).toHaveLength(0);
  });

  it('flushes validated receipt writes in one bounded D1 batch instead of one per row', async () => {
    const projectId = benchmarkProjectId({ scope: 'user', slug: 'pool-one', routerId: ROUTER_ID });
    const rows = [
      ['batch-r1', 'a1111111-1111-4111-8111-111111111111', 'b1111111-1111-4111-8111-111111111111'],
      ['batch-r2', 'a2222222-2222-4222-8222-222222222222', 'b2222222-2222-4222-8222-222222222222'],
      ['batch-r3', 'a3333333-3333-4333-8333-333333333333', 'b3333333-3333-4333-8333-333333333333'],
    ] as const;
    for (const [index, [id, usageId, assignmentId]] of rows.entries())
      seedAdmitted({
        id,
        usageId,
        assignmentId,
        model: 'vendor/alpha',
        projectId,
        updatedAt: `2026-01-01T00:00:0${index}.000Z`,
      });
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      if (request.url.includes(RECEIPT_PATH)) {
        const body = BenchmarkUsageReceiptRequestSchema.parse(await request.json());
        return new Response(
          JSON.stringify({ receipts: body.usageIds.map(id => receipt(id, 'vendor/alpha')) }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('{}', { status: 200 });
    };
    let batches = 0;
    const counting = new Proxy(db, {
      get(target, property) {
        if (property === 'batch')
          return async (statements: D1PreparedStatement[]) => {
            batches += 1;
            return target.batch(statements);
          };
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as D1Database;

    const summary = await reconcilePaidUsageReceipts(paidBindings(counting), { fetchImpl });
    expect(summary).toEqual({ recorded: 3, pending: 0, mismatched: 0 });
    // All three independent receipt statement groups are flushed in a single D1 batch.
    expect(batches).toBe(1);
  });

  it('books a platform-covered receipt through the reconciler and credits no owner', async () => {
    // A covered call has no paying pool request; the reconciler must still book it (its
    // native read reports the run's benchmark organization) and must not add to any owner's
    // charged total.
    const platformOrg = 'org-benchmark-platform';
    sqlite
      .prepare(
        `INSERT INTO paid_model_requests
          (id, engine_identity, model, variant, rep, case_id, generation, pool_request_id,
            state, assignment_id, owner_type, owner_id, platform_covered, reason, api,
            executor_user_id, project_id, usage_id, platform_organization_id,
            created_at, updated_at)
        VALUES ('cov-1', 'engine-test', ?, '', 0, 'case-a', 1, NULL, 'admitted', ?,
          'user', 'user-1', 1, NULL, 'chat/completions', 'bot-internal-1', ?, ?, ?, ?, ?)`
      )
      .run(
        MIXED_CASE_MODEL,
        'ffff9999-9999-4999-8999-999999999999',
        BENCHMARK_PLATFORM_PROJECT_ID,
        'aaaa8888-8888-4888-8888-888888888888',
        platformOrg,
        '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z'
      );
    // Two owners each staged this exact case, so the receipt has real round-trip owners it
    // could be miscredited to. Any arbitrary-owner fallback would move one of these totals.
    // Each owner saves their own pool, so each request carries its own active router id.
    for (const [requestId, owner, routerId] of [
      ['owner-req', 'user-1', '33333333-3333-4333-8333-333333333331'],
      ['owner-req-2', 'user-2', '33333333-3333-4333-8333-333333333332'],
    ]) {
      sqlite
        .prepare(
          `INSERT INTO paid_benchmark_requests
            (id, owner_type, owner_id, organization_id, router, router_id, pool_version,
              engine_identity, status, quote_id, estimate_microdollars, maximum_microdollars,
              charged_microdollars, plan_cases, staged_cases, pause_reason, actor_user_id,
              context, created_at, updated_at, activated_at)
          VALUES (?, 'user', ?, NULL, 'efficient', ?, 'v',
            'engine-test', 'active', 'q', 100, 100, 0, 1, 1, NULL, ?, '{}',
            '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
            '2026-01-01T00:00:00.000Z')`
        )
        .run(requestId, owner, routerId, owner);
      sqlite
        .prepare(
          `INSERT INTO paid_benchmark_request_cases
            (request_id, engine_identity, model, variant, rep, case_id, status,
              covered_by_kilo, charged_microdollars, reason, updated_at)
          VALUES (?, 'engine-test', ?, '', 0, 'case-a', 'running', 0, 0, NULL,
            '2026-01-01T00:00:00.000Z')`
        )
        .run(requestId, MIXED_CASE_MODEL);
    }
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const body = BenchmarkUsageReceiptRequestSchema.parse(await request.json());
      return new Response(
        JSON.stringify({
          receipts: body.usageIds.map(usageId => ({
            usageId,
            status: 'recorded',
            microdollars: 90,
            payerType: 'organization',
            payerId: platformOrg,
            projectId: BENCHMARK_PLATFORM_PROJECT_ID,
            requestedModel: MIXED_CASE_MODEL.toLowerCase(),
            model: MIXED_CASE_MODEL,
            createdAt: '2026-01-01T00:00:00.000Z',
          })),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };

    const summary = await reconcilePaidUsageReceipts(paidBindings(db), { fetchImpl });
    expect(summary).toMatchObject({ recorded: 1, mismatched: 0, pending: 0 });
    const usage = sqlite
      .prepare(
        'SELECT usage_id, request_id, platform_covered, microdollars FROM paid_attempt_usage'
      )
      .all() as Array<Record<string, unknown>>;
    expect(usage).toEqual([
      {
        usage_id: 'aaaa8888-8888-4888-8888-888888888888',
        request_id: '',
        platform_covered: 1,
        microdollars: 90,
      },
    ]);
    // Neither linked owner is credited: Kilo paid it, and the covered receipt carries no
    // owning request at all.
    expect(
      sqlite
        .prepare('SELECT id, charged_microdollars FROM paid_benchmark_requests ORDER BY id')
        .all()
    ).toEqual([
      { id: 'owner-req', charged_microdollars: 0 },
      { id: 'owner-req-2', charged_microdollars: 0 },
    ]);
    expect(
      sqlite
        .prepare(
          'SELECT request_id, charged_microdollars FROM paid_benchmark_request_cases ORDER BY request_id'
        )
        .all()
    ).toEqual([
      { request_id: 'owner-req', charged_microdollars: 0 },
      { request_id: 'owner-req-2', charged_microdollars: 0 },
    ]);
  });

  it('scans least-recently-checked first so older pending receipts are not starved', async () => {
    const projectId = benchmarkProjectId({ scope: 'user', slug: 'pool-one', routerId: ROUTER_ID });
    const oldUsage = 'cccc3333-3333-4333-8333-333333333333';
    seedAdmitted({
      id: 'old',
      usageId: oldUsage,
      assignmentId: 'dddd4444-4444-4444-8444-444444444444',
      model: 'vendor/alpha',
      projectId,
      updatedAt: '2025-12-01T00:00:00.000Z',
    });
    // More newer rows than one pass can inspect.
    for (let index = 0; index < 12; index += 1)
      seedAdmitted({
        id: `new-${index}`,
        usageId: `eeee5555-5555-4555-8555-5555555555${String(index).padStart(2, '0')}`,
        assignmentId: `ffff6666-6666-4666-8666-6666666666${String(index).padStart(2, '0')}`,
        model: 'vendor/alpha',
        projectId,
        updatedAt: '2026-01-01T00:00:00.000Z',
      });

    // The old receipt is pending on the first pass; the newer ones are booked.
    let oldLanded = false;
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      if (!request.url.includes(RECEIPT_PATH)) return new Response('{}', { status: 200 });
      const body = BenchmarkUsageReceiptRequestSchema.parse(await request.json());
      return new Response(
        JSON.stringify({
          receipts: body.usageIds.map(id =>
            id === oldUsage && !oldLanded
              ? {
                  ...receipt(id, 'vendor/alpha'),
                  status: 'pending',
                  microdollars: null,
                  payerType: null,
                  payerId: null,
                  projectId: null,
                  requestedModel: null,
                  model: null,
                  createdAt: null,
                }
              : receipt(id, 'vendor/alpha')
          ),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };
    const paidEnv = paidBindings(db);

    // Pass 1 (limit 5): the oldest pending row is inspected first.
    const first = await reconcilePaidUsageReceipts(paidEnv, { limit: 5, fetchImpl });
    expect(first.pending).toBeGreaterThanOrEqual(1);
    expect(
      countRows(
        "SELECT COUNT(*) AS count FROM paid_attempt_usage WHERE usage_id = '" + oldUsage + "'"
      )
    ).toBe(0);
    // Its inspection clock advanced, so it no longer heads the queue.
    const oldUpdated = sqlite
      .prepare('SELECT updated_at FROM paid_model_requests WHERE id = ?')
      .get('old') as { updated_at: string };
    expect(oldUpdated.updated_at).not.toBe('2025-12-01T00:00:00.000Z');

    // Later the old receipt lands. Two more passes must book it: the queued-behind rows are
    // inspected first (they were least recently checked after pass 1), then the old row.
    oldLanded = true;
    for (let pass = 0; pass < 6; pass += 1) {
      const bookedOld = countRows(
        "SELECT COUNT(*) AS count FROM paid_attempt_usage WHERE usage_id = '" + oldUsage + "'"
      );
      if (bookedOld > 0) break;
      await reconcilePaidUsageReceipts(paidEnv, { limit: 5, fetchImpl });
    }
    // The older pending receipt is booked eventually, and exactly once.
    expect(
      countRows(
        "SELECT COUNT(*) AS count FROM paid_attempt_usage WHERE usage_id = '" + oldUsage + "'"
      )
    ).toBe(1);
    // No duplicate debit: each usage id has one receipt row.
    expect(countRows('SELECT COUNT(*) AS count FROM paid_attempt_usage')).toBe(
      countRows('SELECT COUNT(DISTINCT usage_id) AS count FROM paid_attempt_usage')
    );
  });

  it('fast-path retains recorded mixed receipts, retries only unresolved ids, and batches the inspection clock', async () => {
    const projectId = benchmarkProjectId({ scope: 'user', slug: 'pool-one', routerId: ROUTER_ID });
    const usageIds = [
      '00000000-0000-4000-8000-000000000001',
      '00000000-0000-4000-8000-000000000002',
      '00000000-0000-4000-8000-000000000003',
      '00000000-0000-4000-8000-000000000004',
      '00000000-0000-4000-8000-000000000005',
    ];
    for (let index = 0; index < usageIds.length; index += 1) {
      seedAdmitted({
        id: `mix-${index}`,
        usageId: usageIds[index]!,
        assignmentId: `00000000-0000-4000-8000-00000000001${index}`,
        model: 'vendor/alpha',
        projectId,
        updatedAt: `2026-01-01T00:00:0${index}.000Z`,
      });
    }
    const requested: string[][] = [];
    let reads = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      if (!request.url.includes(RECEIPT_PATH)) return new Response('{}', { status: 200 });
      const body = BenchmarkUsageReceiptRequestSchema.parse(await request.json());
      requested.push(body.usageIds);
      reads += 1;
      if (reads > 1) return new Response('unavailable', { status: 503 });
      return new Response(
        JSON.stringify({
          receipts: [
            { ...receipt(usageIds[0]!, 'vendor/alpha'), microdollars: 0 },
            receipt(usageIds[1]!, 'vendor/alpha'),
            {
              ...receipt(usageIds[2]!, 'vendor/alpha'),
              status: 'pending',
              microdollars: null,
              payerType: null,
              payerId: null,
              projectId: null,
              requestedModel: null,
              model: null,
              createdAt: null,
            },
            { ...receipt(usageIds[4]!, 'vendor/alpha'), payerId: 'user-2' },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };
    const batchSizes: number[] = [];
    const traced = new Proxy(db, {
      get(target, property) {
        if (property === 'batch')
          return async (statements: D1PreparedStatement[]) => {
            batchSizes.push(statements.length);
            return target.batch(statements);
          };
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as D1Database;
    const now = 1_767_000_000_000;
    const summary = await reconcilePaidUsageReceipts(paidBindings(traced), {
      fetchImpl,
      now,
      pollDelaysMs: [0, 0],
    });
    expect(summary).toEqual({ recorded: 2, pending: 2, mismatched: 1 });
    // The later failed read only asks for ids that were still pending or omitted.
    expect(requested).toEqual([usageIds, [usageIds[2], usageIds[3]]]);
    // Two receipt inserts (2 statements each) and the inspection clock share one batch.
    expect(batchSizes).toEqual([5]);
    expect(
      sqlite
        .prepare('SELECT usage_id, microdollars FROM paid_attempt_usage ORDER BY usage_id')
        .all()
    ).toEqual([
      { usage_id: usageIds[0], microdollars: 0 },
      { usage_id: usageIds[1], microdollars: 1234 },
    ]);
    expect(
      sqlite
        .prepare("SELECT COUNT(*) AS c FROM paid_model_requests WHERE state = 'completed'")
        .get()
    ).toEqual({ c: 2 });
    expect(
      sqlite
        .prepare(
          `SELECT COUNT(*) AS c FROM paid_model_requests
          WHERE state = 'admitted' AND updated_at = ?`
        )
        .get(new Date(now).toISOString())
    ).toEqual({ c: 3 });
  });

  it('fast-path payer reconciliation selects admitted rows once and batches the clock', async () => {
    const projectId = benchmarkProjectId({ scope: 'user', slug: 'pool-one', routerId: ROUTER_ID });
    const usageId = '00000000-0000-4000-8000-000000000021';
    seedAdmitted({
      id: 'payer-fast-1',
      usageId,
      assignmentId: '00000000-0000-4000-8000-000000000022',
      model: 'vendor/alpha',
      projectId,
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    const sqls: string[] = [];
    const batchSizes: number[] = [];
    const traced = new Proxy(db, {
      get(target, property) {
        if (property === 'prepare')
          return (sql: string) => {
            sqls.push(sql);
            return target.prepare(sql);
          };
        if (property === 'batch')
          return async (statements: D1PreparedStatement[]) => {
            batchSizes.push(statements.length);
            return target.batch(statements);
          };
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as D1Database;
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const body = BenchmarkUsageReceiptRequestSchema.parse(await request.json());
      return new Response(
        JSON.stringify({ receipts: body.usageIds.map(id => receipt(id, 'vendor/alpha')) }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };
    const summary = await reconcilePaidPayerReceipts(paidBindings(traced), {
      ownerType: 'user',
      ownerId: 'user-1',
      fetchImpl,
      now: 1_767_000_000_000,
    });
    expect(summary).toEqual({ recorded: 1, pending: 0, mismatched: 0 });
    const admissionReads = sqls.filter(
      sql =>
        sql.includes('FROM paid_model_requests') &&
        sql.includes("state = 'admitted'") &&
        sql.includes('owner_type = ?')
    );
    expect(admissionReads).toHaveLength(1);
    expect(admissionReads[0]).toContain('SELECT * FROM paid_model_requests');
    expect(sqls.some(sql => /SELECT id FROM paid_model_requests/i.test(sql))).toBe(false);
    // The receipt insert/transition group and the inspection clock share one batch.
    expect(batchSizes).toEqual([3]);
  });

  it('keeps 1+3 polling for direct reads but reads once per background tick', async () => {
    const usageId = 'aaaa1111-1111-4111-8111-111111111111';
    seedAdmitted({
      id: 'pending-1',
      usageId,
      assignmentId: 'bbbb2222-2222-4222-8222-222222222222',
      model: 'vendor/alpha',
      projectId: benchmarkProjectId({ scope: 'user', slug: 'pool-one', routerId: ROUTER_ID }),
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    let receiptPosts = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (!url.includes(RECEIPT_PATH)) return fetch(input, init);
      receiptPosts += 1;
      const body = BenchmarkUsageReceiptRequestSchema.parse(await new Request(input, init).json());
      return new Response(
        JSON.stringify({
          receipts: body.usageIds.map(id => ({
            ...receipt(id, 'vendor/alpha'),
            status: 'pending',
            microdollars: null,
            payerType: null,
            payerId: null,
            projectId: null,
            requestedModel: null,
            model: null,
            createdAt: null,
          })),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };

    const direct = await reconcilePaidUsageReceipts(paidBindings(db), { fetchImpl });
    expect(direct).toEqual({ recorded: 0, pending: 1, mismatched: 0 });
    expect(receiptPosts).toBe(4);

    receiptPosts = 0;
    const tick = await reconcilePaidBenchmarkRequests(paidBindings(db), { fetchImpl });
    expect(tick.receipts).toEqual({ recorded: 0, pending: 1, mismatched: 0 });
    expect(receiptPosts).toBe(1);
    expect(
      sqlite.prepare('SELECT state FROM paid_model_requests WHERE id = ?').get('pending-1')
    ).toEqual({ state: 'admitted' });
  }, 30_000);

  describe('receipts credential', () => {
    function seedOne(): void {
      seedAdmitted({
        id: 'w1',
        usageId: 'aaaa1111-1111-4111-8111-111111111111',
        assignmentId: 'bbbb2222-2222-4222-8222-222222222222',
        model: 'vendor/alpha',
        projectId: benchmarkProjectId({ scope: 'user', slug: 'pool-one', routerId: ROUTER_ID }),
        updatedAt: '2026-01-01T00:00:00.000Z',
      });
    }

    function receiptsFetch(seen: Headers[]): typeof fetch {
      return async (input, init) => {
        const request = new Request(input, init);
        seen.push(request.headers);
        const body = BenchmarkUsageReceiptRequestSchema.parse(await request.json());
        return new Response(
          JSON.stringify({ receipts: body.usageIds.map(id => receipt(id, 'vendor/alpha')) }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      };
    }

    it('sends the internal secret outside production and the local stack', async () => {
      seedOne();
      const seen: Headers[] = [];
      const summary = await reconcilePaidUsageReceipts(paidBindings(db), {
        fetchImpl: receiptsFetch(seen),
      });
      expect(summary.recorded).toBe(1);
      expect(seen).toHaveLength(1);
      expect(seen[0]?.get('x-internal-api-key')).toBe('secret');
      expect(seen[0]?.has('authorization')).toBe(false);
    });

    it('sends a web:usage.receipts.read STS token on the local stack, never the secret', async () => {
      seedOne();
      const seen: Headers[] = [];
      const readBundle = vi.fn();
      const minted: unknown[] = [];
      const summary = await reconcilePaidUsageReceipts(
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          ...paidBindings(db),
          STS_ISSUER: LOCAL_STS_ISSUER,
          STS: {
            ...stsBinding({ INTERNAL_API_SECRET: 'secret' }),
            getBundle: readBundle,
            async mintTokens(request) {
              minted.push(request);
              return {
                status: 'ok',
                tokens: request.tokens.map(({ audience, scope }) => ({
                  status: 'issued',
                  audience,
                  scope,
                  token: 'sts-receipts-token',
                  jti: 'jti-receipts',
                  expiresAt: Math.floor(Date.now() / 1000) + 300,
                })),
              };
            },
          },
        },
        { fetchImpl: receiptsFetch(seen) }
      );
      expect(summary.recorded).toBe(1);
      expect(seen).toHaveLength(1);
      expect(seen[0]?.get('authorization')).toBe('Bearer sts-receipts-token');
      expect(seen[0]?.has('x-internal-api-key')).toBe(false);
      expect(readBundle).not.toHaveBeenCalled();
      expect(minted).toEqual([{ tokens: [{ audience: 'web', scope: 'web:usage.receipts.read' }] }]);
    });

    it('mints the receipts token in production', async () => {
      seedOne();
      const seen: Headers[] = [];
      const readBundle = vi.fn();
      const minted: unknown[] = [];
      const summary = await reconcilePaidUsageReceipts(
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          ...paidBindings(db),
          STS_ENVIRONMENT: 'production',
          STS: {
            ...stsBinding({ INTERNAL_API_SECRET: 'secret' }),
            getBundle: readBundle,
            async mintTokens(request) {
              minted.push(request);
              return {
                status: 'ok',
                tokens: request.tokens.map(({ audience, scope }) => ({
                  status: 'issued',
                  audience,
                  scope,
                  token: 'sts-receipts-token',
                  jti: 'jti-receipts',
                  expiresAt: Math.floor(Date.now() / 1000) + 300,
                })),
              };
            },
          },
        },
        { fetchImpl: receiptsFetch(seen) }
      );
      expect(summary.recorded).toBe(1);
      expect(seen).toHaveLength(1);
      expect(seen[0]?.get('authorization')).toBe('Bearer sts-receipts-token');
      expect(seen[0]?.has('x-internal-api-key')).toBe(false);
      expect(readBundle).not.toHaveBeenCalled();
      expect(minted).toEqual([{ tokens: [{ audience: 'web', scope: 'web:usage.receipts.read' }] }]);
    });

    it('books nothing and sends nothing when production has no STS binding', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      seedOne();
      const seen: Headers[] = [];
      const summary = await reconcilePaidUsageReceipts(
        { ...paidBindings(db), STS_ENVIRONMENT: 'production', STS: undefined },
        { fetchImpl: receiptsFetch(seen) }
      );
      expect(summary.recorded).toBe(0);
      expect(seen).toHaveLength(0);
      expect(countRows('SELECT COUNT(*) AS count FROM paid_attempt_usage')).toBe(0);
    });
  });

  describe('receipt failure diagnosis', () => {
    const USAGE_ID = 'aaaa1111-1111-4111-8111-111111111111';
    const TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const TRACESTATE = 'kilo=test';
    const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';

    function seedOne(): void {
      seedAdmitted({
        id: 'w1',
        usageId: USAGE_ID,
        assignmentId: 'bbbb2222-2222-4222-8222-222222222222',
        model: 'vendor/alpha',
        projectId: benchmarkProjectId({ scope: 'user', slug: 'pool-one', routerId: ROUTER_ID }),
        updatedAt: '2026-01-01T00:00:00.000Z',
      });
    }

    const cases = [
      {
        name: 'logs and attributes a fetch rejection with trace correlation',
        respond: async () => {
          throw new Error('upstream exploded');
        },
        reason: 'fetch_failed',
        expectedLog: { reason: 'fetch_failed', usageCount: 1, traceId: TRACE_ID },
        expectedError: 'upstream exploded',
      },
      {
        name: 'logs and attributes a non-OK HTTP response status',
        respond: async () =>
          new Response('sensitive upstream body', { status: 503, statusText: 'Unavailable' }),
        reason: 'http_error',
        expectedLog: { reason: 'http_error', usageCount: 1, status: 503, traceId: TRACE_ID },
      },
      {
        name: 'logs and attributes an unparseable JSON response',
        respond: async () => new Response('not-json', { status: 200 }),
        reason: 'invalid_json',
        expectedLog: { reason: 'invalid_json', usageCount: 1, traceId: TRACE_ID },
      },
      {
        name: 'logs an aborted response body read as a failed fetch, not invalid JSON',
        respond: async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.error(new DOMException('The operation was aborted.', 'AbortError'));
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          ),
        reason: 'fetch_failed',
        expectedLog: { reason: 'fetch_failed', usageCount: 1, traceId: TRACE_ID },
        expectedError: 'aborted',
      },
      {
        name: 'logs an interrupted response body read as a failed fetch, not invalid JSON',
        respond: async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.error(new TypeError('terminated'));
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          ),
        reason: 'fetch_failed',
        expectedLog: { reason: 'fetch_failed', usageCount: 1, traceId: TRACE_ID },
        expectedError: 'terminated',
      },
      {
        name: 'logs and attributes a schema-invalid response',
        respond: async () => json({ receipts: 'not-an-array' }),
        reason: 'invalid_response',
        expectedLog: { reason: 'invalid_response', usageCount: 1, traceId: TRACE_ID },
      },
    ] as const;

    for (const testCase of cases) {
      it(testCase.name, async () => {
        seedOne();
        const logs: Record<string, unknown>[] = [];
        const warn = vi.spyOn(console, 'warn').mockImplementation(message => {
          logs.push(JSON.parse(String(message)) as Record<string, unknown>);
        });
        const seen: Headers[] = [];
        const fetchImpl: typeof fetch = async (input, init) => {
          const request = new Request(input, init);
          seen.push(request.headers);
          return testCase.respond();
        };
        try {
          const context = parseTraceContext(
            new Headers({ traceparent: TRACEPARENT, tracestate: TRACESTATE })
          );
          const summary = await runWithTraceContext(context, () =>
            reconcilePaidUsageReceipts(paidBindings(db), { fetchImpl })
          );
          // A failed read still books nothing and leaves the summary unchanged, but advances
          // the inspected row so an outage cannot pin the scan to one window.
          expect(summary).toEqual({ recorded: 0, pending: 0, mismatched: 0 });
          expect(countRows('SELECT COUNT(*) AS count FROM paid_attempt_usage')).toBe(0);
          const row = sqlite
            .prepare('SELECT state, updated_at FROM paid_model_requests WHERE id = ?')
            .get('w1') as { state: string; updated_at: string };
          expect(row.state).toBe('admitted');
          expect(row.updated_at).not.toBe('2026-01-01T00:00:00.000Z');

          expect(seen).toHaveLength(1);
          const headers = seen[0];
          expect(headers?.get('traceparent')).toBe(TRACEPARENT);
          expect(headers?.get('tracestate')).toBe(TRACESTATE);
          expect(headers?.get('content-type')).toBe('application/json');
          expect(headers?.get('x-internal-api-key')).toBe('secret');
          expect(headers?.has('authorization')).toBe(false);

          expect(logs).toHaveLength(1);
          const log = logs[0];
          expect(log).toMatchObject({
            event: 'benchmark_paid_usage_receipts_read_failed',
            ...testCase.expectedLog,
          });
          if ('expectedError' in testCase) {
            expect(String(log?.error)).toContain(testCase.expectedError);
          }
          // Logs carry attribution only: never usage ids, credentials, or raw response bodies.
          const serialized = JSON.stringify(logs);
          expect(serialized).not.toContain(USAGE_ID);
          expect(serialized).not.toContain('secret');
          expect(serialized).not.toContain('sensitive upstream body');
          expect(serialized).not.toContain('not-json');
        } finally {
          warn.mockRestore();
        }
      });
    }
  });
});
