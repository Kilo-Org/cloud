import { BENCHMARK_CASE_INFERENCE_PATH } from '@kilocode/auto-routing-contracts';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_BENCHMARK_ORG_ID } from '@kilocode/auto-routing-contracts';
import {
  KILO_GATEWAY_AUDIENCE,
  KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE,
} from '@kilocode/uts-contracts';
import { mintingStsBinding, utsBotToken, utsBotTokenAnswer } from './test-support/uts-bot-token';
import { applyBenchmarkMigrations, sqliteD1 } from '../test/sqlite-d1';
import {
  BENCHMARK_CASE_HEADER,
  BENCHMARK_CASE_RESULT_HEADER,
  verifyCaseInferenceCapability,
  verifyCaseResultCapability,
} from './case-inference-capability';
import { DECIDER_CASES } from './datasets/decider-cases';
import { DeciderGraderRetryError } from './grading';
import {
  acceptContainerCaseResult,
  computeEngineIdentity,
  PAID_OUTPUT_WAIT_MS,
  processJob,
  type BenchmarkJobMessage,
} from './run';
import {
  claimScheduledChunks,
  scheduleRunChunks,
  schedulerConfig,
  type PaidExecutionKey,
  type SchedulerClaim,
} from './scheduler';

const NOW = Date.parse('2026-10-16T12:00:00.000Z');
const RUN_ID = 'canceled-invocation';
const SLOTS = JSON.stringify({ slots: 1 });
/** The dedicated key that signs a case capability; the shared key must never sign one. */
const CAPABILITY_SECRET = 'case-capability-secret';
const LEGACY_INTERNAL_SECRET = 'case-inference-secret';

type Sent = { body: BenchmarkJobMessage; delaySeconds?: number };

describe('a paid case whose queue invocation is canceled (production migrations and real SQLite)', () => {
  let sqlite: DatabaseSync;
  let env: Env;
  let sent: Sent[];
  let runRequests: Request[];
  let runStarted: PromiseWithResolvers<void>;
  let retryStarted: PromiseWithResolvers<void>;
  let runResponses: PromiseWithResolvers<Response>[];
  let claim: SchedulerClaim;
  let delivery: BenchmarkJobMessage;
  let answer: string;
  let schedulerWaits: Array<{ reason: string; errorType: string }>;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      if (typeof init?.body !== 'string') throw new Error('expected a string request body');
      const body = JSON.parse(init.body) as { audience: string; scope: string };
      return Response.json(utsBotTokenAnswer(body.audience, body.scope));
    });
    sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    sqlite
      .prepare('INSERT INTO benchmark_cutover (id, cutover_at) VALUES (1, ?)')
      .run('1970-01-01T00:00:00.000Z');
    schedulerWaits = [];
    // The paid path reports a refused or failed start as a structured scheduler wait; keep
    // the reason so a fixture break names the cause instead of a bare "never started".
    vi.spyOn(console, 'warn').mockImplementation((line: unknown) => {
      if (typeof line !== 'string') return;
      try {
        const parsed = JSON.parse(line) as {
          event?: string;
          reason?: string;
          errorType?: string;
        };
        if (parsed.event === 'benchmark_scheduler_wait' && parsed.reason) {
          schedulerWaits.push({ reason: parsed.reason, errorType: parsed.errorType ?? 'unknown' });
        }
      } catch {
        // A non-JSON warn is unrelated to the paid start.
      }
    });
    sent = [];
    runRequests = [];
    runStarted = Promise.withResolvers<void>();
    retryStarted = Promise.withResolvers<void>();
    runResponses = [];
    const container = {
      async fetch(request: Request): Promise<Response> {
        if (new URL(request.url).pathname === '/warmup') {
          return Response.json({ exitCode: 0, durationMs: 1 });
        }
        runRequests.push(request);
        const response = Promise.withResolvers<Response>();
        runResponses.push(response);
        if (runRequests.length === 1) runStarted.resolve();
        else retryStarted.resolve();
        return response.promise;
      },
    };
    env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      BENCH_DB: sqliteD1(sqlite),
      BENCH_QUEUE: {
        async send(body: BenchmarkJobMessage, options?: { delaySeconds?: number }) {
          sent.push({ body, delaySeconds: options?.delaySeconds });
        },
      },
      BENCH_RUNNER: { idFromName: (name: string) => name, get: () => container },
      BENCHMARK_SCHEDULER_CONFIG: SLOTS,
      // Every provider call goes through the case-scoped capability, which is signed only with
      // the dedicated key; the shared key stays bound to prove it is not used.
      INTERNAL_API_SECRET_PROD: { get: async () => LEGACY_INTERNAL_SECRET },
      STS: mintingStsBinding({
        BENCHMARK_CASE_CAPABILITY_SECRET: CAPABILITY_SECRET,
        INTERNAL_API_SECRET: LEGACY_INTERNAL_SECRET,
      }),
      KILO_CLI_API_URL: 'http://localhost:3000',
      BENCH_RESULT_URL: 'https://bench.test/container/case-result',
    } as unknown as Env;

    sqlite
      .prepare(`
      INSERT INTO benchmark_runs (
        id, router, kind, purpose, status, started_at, min_accuracy, switch_cost_factor,
        max_concurrency, repetitions, engine_identity, benchmark_user_id, benchmark_org_id,
        admission_marker
      ) VALUES (?, 'efficient', 'decider', 'platform', 'running', ?, 0.7, 3, 0, 1, ?, 'bot-internal-benchmark', '${DEFAULT_BENCHMARK_ORG_ID}', ?)
    `)
      .run(
        RUN_ID,
        new Date(NOW).toISOString(),
        computeEngineIdentity('decider', 'efficient'),
        crypto.randomUUID()
      );
    const models = ['lane/model', 'other/model'];
    for (const model of models) {
      sqlite
        .prepare("INSERT INTO run_models (run_id, model, variant, enqueued) VALUES (?, ?, '', 1)")
        .run(RUN_ID, model);
    }
    await scheduleRunChunks(env.BENCH_DB, {
      runId: RUN_ID,
      entries: models.map(model => ({ model, variant: null })),
      repetitions: 1,
      caseIds: DECIDER_CASES.map(benchCase => benchCase.id),
      chunkSize: 1,
    });
    const [first] = await claimScheduledChunks(env.BENCH_DB, schedulerConfig(SLOTS), NOW, 'claim');
    if (!first) throw new Error('Expected the first chunk to be claimed');
    claim = first;
    delivery = {
      runId: RUN_ID,
      kind: 'decider',
      model: claim.model,
      claimId: claim.id,
      claimToken: claim.token,
    };
    const benchCase = DECIDER_CASES.find(c => c.id === JSON.parse(claim.case_ids)[0]);
    if (benchCase?.check.kind !== 'exact') throw new Error('Expected an exactly graded case');
    answer = benchCase.check.value;
  });

  afterEach(() => {
    sqlite.close();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function storedChunk(id: string) {
    return sqlite.prepare('SELECT status, token, slot FROM scheduler_chunks WHERE id = ?').get(id);
  }

  function laneFailures() {
    return sqlite
      .prepare('SELECT model, variant, rep, chunk, failure_class FROM run_lane_failures')
      .all();
  }

  function caseResults() {
    return sqlite
      .prepare('SELECT model, case_id, score, latency_ms, exit_code FROM case_results')
      .all();
  }

  async function callbackExecution(index = 0) {
    const { resultCallback } = await runRequests[index].clone().json<{
      resultCallback: { execution: PaidExecutionKey };
    }>();
    return resultCallback.execution;
  }

  function completedOutcome(text = answer) {
    return {
      kind: 'completed',
      response: {
        exitCode: 0,
        durationMs: 4_000,
        stdoutLines: text
          ? [JSON.stringify({ type: 'text', part: { text, time: { end: 1 } } })]
          : [],
        stderrTail: '',
      },
    };
  }

  function expectedCaseResult() {
    return {
      model: claim.model,
      case_id: JSON.parse(claim.case_ids)[0],
      score: 1,
      latency_ms: 4_000,
      exit_code: 0,
    };
  }

  function outputRecoveryMessage() {
    expect(sent).toEqual([
      {
        body: {
          runId: RUN_ID,
          kind: 'decider',
          model: claim.model,
          variant: null,
          rep: claim.rep,
          caseIds: JSON.parse(claim.case_ids),
          recoverOutput: true,
        },
      },
    ]);
    const recovery = sent[0]?.body;
    if (!recovery) throw new Error('Expected an output recovery message');
    return recovery;
  }

  async function cancelDuringPaidCase() {
    // A rejection here is the real answer: the paid path stopped before the container ever
    // received the case, so surface the exact error instead of waiting out the suite timeout.
    const job = processJob(env, delivery);
    const outcome = await Promise.race([
      job.then(
        () => 'settled' as const,
        (error: unknown) => ({ error }) as const
      ),
      runStarted.promise.then(() => 'started' as const),
    ]);
    if (outcome !== 'started') {
      const reported = schedulerWaits.map(wait => `${wait.reason}/${wait.errorType}`).join(', ');
      if (outcome === 'settled')
        throw new Error(
          `processJob settled without ever starting the paid case (scheduler wait: ${reported || 'none logged'})`
        );
      throw outcome.error as Error;
    }
    await runStarted.promise;
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM scheduler_executions').get()?.n).toBe(1);
    await expectCanonicalPaidStart();
  }

  /** The canonical case run this invocation opened, plus the guarded chunk it sits under. */
  function canonicalCaseRun() {
    return sqlite
      .prepare(
        `SELECT engine_identity, model, variant, rep, case_id, status, generation,
          executor_run_id, executor_token, platform_covered, result_usable, started_at
        FROM benchmark_case_runs`
      )
      .get();
  }

  /**
   * The paid start owns one canonical generation: the case run row, the guarded chunk and
   * the capability the CLI receives all name the same tuple. Anything else would let a
   * redelivery infer a second time or bill a case nobody asked for.
   */
  async function expectCanonicalPaidStart() {
    const caseId = JSON.parse(claim.case_ids)[0] as string;
    expect(canonicalCaseRun()).toEqual({
      engine_identity: computeEngineIdentity('decider', 'efficient'),
      model: claim.model,
      variant: claim.variant,
      rep: claim.rep,
      case_id: caseId,
      status: 'running',
      generation: 1,
      executor_run_id: RUN_ID,
      executor_token: claim.token,
      platform_covered: 1,
      result_usable: 0,
      started_at: new Date(NOW).toISOString(),
    });
    expect(storedChunk(claim.id)).toEqual({
      status: 'active',
      token: claim.token,
      slot: claim.slot,
    });
    // The capability must verify against the worker secret and name this exact generation,
    // so the gateway can attribute the call and the case never spends under a general token.
    const body = await runRequests[0].clone().json<{
      inferenceProxy: {
        url: string;
        authorization: string;
        invocation: string;
        invocationHeader: string;
        catalog: { url: string; authorization: string };
      };
    }>();
    const { inferenceProxy } = body;
    expect(inferenceProxy.url).toBe(
      new URL(BENCHMARK_CASE_INFERENCE_PATH, env.BENCH_RESULT_URL).toString()
    );
    expect(inferenceProxy.authorization).toMatch(/^Bearer \S+$/);
    const headers = new Headers({
      authorization: inferenceProxy.authorization,
      [inferenceProxy.invocationHeader]: inferenceProxy.invocation,
    });
    expect(inferenceProxy.invocationHeader).toBe(BENCHMARK_CASE_HEADER);
    await expect(verifyCaseInferenceCapability([CAPABILITY_SECRET], headers, NOW)).resolves.toEqual(
      {
        engineIdentity: computeEngineIdentity('decider', 'efficient'),
        runId: RUN_ID,
        model: claim.model,
        variant: claim.variant,
        caseId,
        repetition: claim.rep,
        generation: 1,
        startedAt: NOW,
      }
    );
    // Issuance uses the split capability secret: the same token must not verify under the
    // shared internal secret.
    await expect(
      verifyCaseInferenceCapability([LEGACY_INTERNAL_SECRET], headers, NOW)
    ).resolves.toBeNull();
    // A case capability never carries the platform bot token for inference.
    expect(inferenceProxy.catalog?.authorization).toBe(
      `Bearer ${utsBotToken(KILO_GATEWAY_AUDIENCE, KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE)}`
    );
  }

  async function redeliverAt(time: number) {
    vi.setSystemTime(time);
    sent = [];
    await processJob(env, delivery);
  }

  /**
   * A CLI case mints one short-lived token per audience before its paid start; replays and
   * output recoveries reuse them, so the total stays at two.
   */
  function expectInitialLaunchMints() {
    expect(fetch).toHaveBeenCalledTimes(2);
  }

  function expectQuarantined(delaySeconds: number) {
    expect(laneFailures()).toEqual([]);
    expect(storedChunk(claim.id)).toEqual({
      status: 'active',
      token: claim.token,
      slot: claim.slot,
    });
    expect(sent).toEqual([{ body: delivery, delaySeconds }]);
    expect(runRequests).toHaveLength(1);
  }

  it('resumes on redelivery and reuses the outcome the container posts later', async () => {
    await cancelDuringPaidCase();

    await redeliverAt(NOW + 30_000);
    expectQuarantined(30);

    const { resultCallback } = await runRequests[0].json<{
      resultCallback: {
        execution: PaidExecutionKey;
        authorization: string;
        claim: string;
      };
    }>();
    await expect(
      verifyCaseResultCapability(
        [CAPABILITY_SECRET],
        new Headers({
          authorization: resultCallback.authorization,
          [BENCHMARK_CASE_RESULT_HEADER]: resultCallback.claim,
        }),
        NOW
      )
    ).resolves.toEqual({
      runId: resultCallback.execution.runId,
      model: resultCallback.execution.model,
      variant: resultCallback.execution.variant,
      rep: resultCallback.execution.rep,
      caseId: resultCallback.execution.caseId,
      token: resultCallback.execution.token,
      attemptStartedAt: resultCallback.execution.attemptStartedAt,
    });
    await expect(
      acceptContainerCaseResult(env, {
        execution: resultCallback.execution,
        outcome: {
          kind: 'completed',
          response: {
            exitCode: 0,
            durationMs: 4_000,
            stdoutLines: [
              JSON.stringify({ type: 'text', part: { text: answer, time: { end: 1 } } }),
            ],
            stderrTail: '',
          },
        },
      })
    ).resolves.toBe(true);

    await redeliverAt(NOW + 60_000);
    expect(caseResults()).toEqual([
      {
        model: claim.model,
        case_id: JSON.parse(claim.case_ids)[0],
        score: 1,
        latency_ms: 4_000,
        exit_code: 0,
      },
    ]);
    expect(laneFailures()).toEqual([]);
    expect(storedChunk(claim.id)).toEqual({ status: 'completed', token: claim.token, slot: null });
    expect(runRequests).toHaveLength(1);
    expectInitialLaunchMints();
    expect(sent).toEqual([
      { body: expect.objectContaining({ runId: RUN_ID, claimId: expect.any(String) }) },
    ]);
    expect(sent[0]?.body.claimId).not.toBe(claim.id);
  });

  it('grades output arriving after the lane deadline through its recovery message without another CLI call', async () => {
    await cancelDuringPaidCase();
    await redeliverAt(NOW + PAID_OUTPUT_WAIT_MS);
    expect(storedChunk(claim.id)).toEqual({ status: 'failed', token: claim.token, slot: null });
    expect(caseResults()).toEqual([]);
    sent = [];
    vi.setSystemTime(NOW + PAID_OUTPUT_WAIT_MS + 60_000);

    await expect(
      acceptContainerCaseResult(env, {
        execution: await callbackExecution(),
        outcome: completedOutcome(),
      })
    ).resolves.toBe(true);
    const recovery = outputRecoveryMessage();
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM pending_decider_outputs').get()?.n).toBe(1);

    await processJob(env, recovery);

    expect(caseResults()).toEqual([expectedCaseResult()]);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM pending_decider_outputs').get()?.n).toBe(0);
    expect(laneFailures()).toEqual([
      {
        model: claim.model,
        variant: claim.variant,
        rep: claim.rep,
        chunk: claim.chunk,
        failure_class: 'ambiguous_execution',
      },
    ]);
    expect(storedChunk(claim.id)).toEqual({ status: 'failed', token: claim.token, slot: null });
    expect(runRequests).toHaveLength(1);
    expectInitialLaunchMints();
  });

  it.each(['completed', 'failed'])(
    'grades late output through its recovery message after the source run is %s',
    async status => {
      await cancelDuringPaidCase();
      vi.setSystemTime(NOW + PAID_OUTPUT_WAIT_MS + 60_000);
      const completedAt = new Date().toISOString();
      sqlite
        .prepare('UPDATE benchmark_runs SET status = ?, completed_at = ? WHERE id = ?')
        .run(status, completedAt, RUN_ID);

      await expect(
        acceptContainerCaseResult(env, {
          execution: await callbackExecution(),
          outcome: completedOutcome(),
        })
      ).resolves.toBe(true);
      await processJob(env, outputRecoveryMessage());

      expect(caseResults()).toEqual([expectedCaseResult()]);
      expect(sqlite.prepare('SELECT COUNT(*) AS n FROM pending_decider_outputs').get()?.n).toBe(0);
      expect(
        sqlite.prepare('SELECT status, completed_at FROM benchmark_runs WHERE id = ?').get(RUN_ID)
      ).toEqual({ status, completed_at: completedAt });
      expect(laneFailures()).toEqual([]);
      expect(runRequests).toHaveLength(1);
      expectInitialLaunchMints();
    }
  );

  it('does not write a second measurement for concurrent or redelivered output recovery messages', async () => {
    await cancelDuringPaidCase();
    await redeliverAt(NOW + PAID_OUTPUT_WAIT_MS);
    sent = [];
    await expect(
      acceptContainerCaseResult(env, {
        execution: await callbackExecution(),
        outcome: completedOutcome(),
      })
    ).resolves.toBe(true);
    const recovery = outputRecoveryMessage();
    sqlite.exec(`
      CREATE TEMP TABLE measurement_writes (operation TEXT NOT NULL);
      CREATE TEMP TRIGGER record_measurement_insert AFTER INSERT ON case_results
      BEGIN
        INSERT INTO measurement_writes VALUES ('insert');
      END;
      CREATE TEMP TRIGGER record_measurement_update AFTER UPDATE ON case_results
      BEGIN
        INSERT INTO measurement_writes VALUES ('update');
      END;
    `);

    const deliveries = await Promise.allSettled([
      processJob(env, recovery),
      processJob(env, recovery),
    ]);
    expect(deliveries.some(result => result.status === 'fulfilled')).toBe(true);
    for (const result of deliveries) {
      if (result.status === 'rejected') {
        expect(result.reason).toBeInstanceOf(DeciderGraderRetryError);
      }
    }
    await processJob(env, recovery);

    expect(caseResults()).toEqual([expectedCaseResult()]);
    expect(sqlite.prepare('SELECT operation FROM measurement_writes').all()).toEqual([
      { operation: 'insert' },
    ]);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM pending_decider_outputs').get()?.n).toBe(0);
    expect(runRequests).toHaveLength(1);
    expectInitialLaunchMints();
  });

  it('rejects the first attempt callback after an empty-output retry advances the execution generation', async () => {
    await cancelDuringPaidCase();
    const firstExecution = await callbackExecution();
    const firstResponse = runResponses[0];
    if (!firstResponse) throw new Error('Expected the first CLI response to be pending');
    firstResponse.resolve(Response.json(completedOutcome('').response));
    await retryStarted.promise;
    const retryExecution = await callbackExecution(1);
    expect(firstExecution.attemptStartedAt).toBe(NOW);
    expect(retryExecution.attemptStartedAt).toBe(NOW + 1);
    expect(retryExecution.token).toBe(firstExecution.token);

    await expect(
      acceptContainerCaseResult(env, {
        execution: firstExecution,
        outcome: completedOutcome('stale output'),
      })
    ).resolves.toBe(false);
    await expect(
      acceptContainerCaseResult(env, {
        execution: firstExecution,
        outcome: { kind: 'not_started' },
      })
    ).resolves.toBe(false);
    expect(sqlite.prepare('SELECT started_at FROM scheduler_executions').all()).toEqual([
      { started_at: NOW + 1 },
    ]);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM pending_decider_outputs').get()?.n).toBe(0);
    expect(sent).toEqual([]);

    await expect(
      acceptContainerCaseResult(env, {
        execution: retryExecution,
        outcome: completedOutcome(),
      })
    ).resolves.toBe(true);
    await redeliverAt(NOW + 30_000);

    expect(caseResults()).toEqual([expectedCaseResult()]);
    expect(sqlite.prepare('SELECT retried FROM case_results').all()).toEqual([{ retried: 1 }]);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM pending_decider_outputs').get()?.n).toBe(0);
    expect(laneFailures()).toEqual([]);
    expect(storedChunk(claim.id)).toEqual({ status: 'completed', token: claim.token, slot: null });
    expect(runRequests).toHaveLength(2);
    expectInitialLaunchMints();
  });

  it('fails the lane only once the output deadline passes with nothing posted', async () => {
    await cancelDuringPaidCase();

    await redeliverAt(NOW + 30_000);
    expectQuarantined(30);

    await redeliverAt(NOW + PAID_OUTPUT_WAIT_MS - 1_000);
    expectQuarantined(1);

    await redeliverAt(NOW + PAID_OUTPUT_WAIT_MS);
    expect(laneFailures()).toEqual([
      {
        model: claim.model,
        variant: claim.variant,
        rep: claim.rep,
        chunk: claim.chunk,
        failure_class: 'ambiguous_execution',
      },
    ]);
    expect(storedChunk(claim.id)).toEqual({ status: 'failed', token: claim.token, slot: null });
    expect(caseResults()).toEqual([]);
    expect(runRequests).toHaveLength(1);
    expect(sent).toEqual([
      { body: expect.objectContaining({ runId: RUN_ID, claimId: expect.any(String) }) },
    ]);
    expect(sent[0]?.body.model).not.toBe(claim.model);

    await redeliverAt(NOW + PAID_OUTPUT_WAIT_MS + 24 * 60 * 60_000);
    expect(laneFailures()).toEqual([
      {
        model: claim.model,
        variant: claim.variant,
        rep: claim.rep,
        chunk: claim.chunk,
        failure_class: 'ambiguous_execution',
      },
    ]);
    expect(storedChunk(claim.id)).toEqual({ status: 'failed', token: claim.token, slot: null });
    expect(sqlite.prepare('SELECT started_at FROM scheduler_executions').all()).toEqual([
      { started_at: NOW },
    ]);
    expect(caseResults()).toEqual([]);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM pending_decider_outputs').get()?.n).toBe(0);
    expect(sent).toEqual([]);
    expect(runRequests).toHaveLength(1);
    expectInitialLaunchMints();
  });

  it.each([
    ['blank', '   ' as string | undefined],
    ['missing', undefined],
  ])(
    'refuses the paid start when the dedicated capability secret is %s',
    async (_state, capabilitySecret) => {
      // Keep only the chunk this test defers, so the reclaim below is deterministic.
      sqlite.prepare('DELETE FROM scheduler_chunks WHERE id <> ?').run(claim.id);
      env = {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        ...env,
        STS: mintingStsBinding({
          BENCHMARK_CASE_CAPABILITY_SECRET: capabilitySecret,
          INTERNAL_API_SECRET: LEGACY_INTERNAL_SECRET,
        }),
      } as unknown as Env;

      await processJob(env, delivery);

      // The shared key is present and usable, yet nothing is signed or sent: without the
      // dedicated key the case cannot be attributed to a payer, so the chunk backs off.
      expect(runRequests).toHaveLength(0);
      expect(schedulerWaits.map(wait => wait.reason)).toEqual(['infrastructure']);
      expect(storedChunk(claim.id)).toEqual({
        status: 'pending',
        token: null,
        slot: null,
      });
      expect(sent).toContainEqual({
        body: {
          runId: RUN_ID,
          kind: 'decider',
          model: claim.model,
          schedulerWake: true,
        },
        delaySeconds: expect.any(Number),
      });
      // The key is validated before anything is written, so the refusal leaves no paid start
      // for the next claim to read as an in-flight attempt.
      expect(sqlite.prepare('SELECT COUNT(*) AS n FROM scheduler_executions').get()?.n).toBe(0);
      expect(sqlite.prepare('SELECT COUNT(*) AS n FROM benchmark_case_runs').get()?.n).toBe(0);

      // Restoring the key lets the deferred chunk re-admit cleanly: it launches instead of
      // failing the lane as an ambiguous execution of our own orphaned write.
      env = {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        ...env,
        STS: mintingStsBinding({
          BENCHMARK_CASE_CAPABILITY_SECRET: CAPABILITY_SECRET,
          INTERNAL_API_SECRET: LEGACY_INTERNAL_SECRET,
        }),
      } as unknown as Env;
      const retryAt = NOW + 60_000;
      vi.setSystemTime(retryAt);
      const [reclaim] = await claimScheduledChunks(
        env.BENCH_DB,
        schedulerConfig(SLOTS),
        retryAt,
        'reclaim'
      );
      if (!reclaim) throw new Error('Expected the deferred chunk to be claimable again');
      const job = processJob(env, {
        runId: RUN_ID,
        kind: 'decider',
        model: reclaim.model,
        claimId: reclaim.id,
        claimToken: reclaim.token,
      });
      await expect(
        Promise.race([
          job.then(() => 'settled' as const),
          runStarted.promise.then(() => 'started' as const),
        ])
      ).resolves.toBe('started');
      expect(runRequests).toHaveLength(1);
      expect(laneFailures()).toEqual([]);
      expect(sqlite.prepare('SELECT COUNT(*) AS n FROM scheduler_executions').get()?.n).toBe(1);
    }
  );
});
