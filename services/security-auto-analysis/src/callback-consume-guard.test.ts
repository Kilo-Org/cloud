import { getWorkerDb } from '@kilocode/db/client';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { hashToken } from './callback-attempt.js';
import { consumeAnalysisCallbackBatch } from './callbacks.js';
import { logger } from './logger.js';
import type * as RemediationModule from './remediation.js';
import { consumeRemediationCallbackBatch } from './remediation.js';

vi.mock('@kilocode/db/client', () => ({ getWorkerDb: vi.fn() }));
vi.mock('./analysis-start-lifecycle.js', () => ({
  persistSandboxAnalysisForAttempt: vi.fn(async () => ({ status: 'persisted' })),
  transitionAnalysisCallbackLifecycle: vi.fn(async () => ({ status: 'completed' })),
}));
vi.mock('./remediation.js', async importOriginal => {
  const actual = await importOriginal<typeof RemediationModule>();
  return {
    ...actual,
    dispatchSecurityLifecycleEventForFinding: vi.fn(async () => undefined),
  };
});

const ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PROOF = '0b7e4c1a-2d3f-4a5b-8c6d-7e8f9a0b1c2d';
const env = { HYPERDRIVE: { connectionString: 'postgres://unused' } } as unknown as CloudflareEnv;
const payload = {
  sessionId: 'session-1',
  cloudAgentSessionId: 'cloud-agent-1',
  executionId: 'execution-1',
  status: 'completed',
};

function database(...reads: Array<unknown[] | Error>) {
  const selections: unknown[] = [];
  const limit = vi.fn(async () => {
    const next = reads.shift() ?? [];
    if (next instanceof Error) throw next;
    return next;
  });
  const query = { from: () => query, innerJoin: () => query, where: () => query, limit };
  vi.mocked(getWorkerDb).mockReturnValue({
    select: (fields?: unknown) => {
      selections.push(fields);
      return query;
    },
  } as never);
  return { selections, limit };
}

type QueueEntry = { body: unknown; ack: Mock; retry: Mock };

function message(body: unknown): QueueEntry {
  return { body, ack: vi.fn(), retry: vi.fn() };
}

function batch(entry: QueueEntry) {
  return { messages: [entry] } as unknown as MessageBatch<unknown>;
}

let logs: () => string;

beforeEach(() => {
  vi.clearAllMocks();
  const spies = [
    vi.spyOn(console, 'warn').mockImplementation(() => {}),
    vi.spyOn(console, 'error').mockImplementation(() => {}),
    vi.spyOn(logger, 'warn').mockImplementation(() => {}),
    vi.spyOn(logger, 'error').mockImplementation(() => {}),
  ];
  logs = () => JSON.stringify(spies.map(spy => spy.mock.calls));
});
afterEach(() => vi.restoreAllMocks());

describe('analysis callback consume guard', () => {
  const body = { findingId: ID, attemptToken: PROOF, payload, requireRunning: true };
  const running = {
    queueStatus: 'running',
    claimToken: PROOF,
    finding: { analysis_status: 'running' },
  };

  it('applies a callback whose attempt is still running', async () => {
    const reads = database([running]);
    const entry = message(body);
    const finalize = vi.fn().mockResolvedValue({ status: 'completed-finalized' });
    await consumeAnalysisCallbackBatch(batch(entry), env, finalize);
    expect(reads.limit).toHaveBeenCalledTimes(1);
    expect(finalize).toHaveBeenCalledWith(expect.objectContaining({ attemptToken: PROOF }));
    expect(entry.ack).toHaveBeenCalledTimes(1);
  });

  it('reuses the verified running attempt for finalization without extra lookups', async () => {
    const reads = database([
      {
        queueStatus: 'running',
        claimToken: PROOF,
        finding: {
          id: ID,
          session_id: 'cloud-agent-1',
          cli_session_id: null,
          ignored_reason: null,
          analysis_status: 'running',
          owned_by_organization_id: null,
          owned_by_user_id: 'user-1',
          analysis: { triggeredByUserId: 'user-1' },
        },
      },
    ]);
    const entry = message({
      findingId: ID,
      attemptToken: PROOF,
      payload: { ...payload, status: 'failed' },
      requireRunning: true,
    });
    await consumeAnalysisCallbackBatch(batch(entry), env);
    expect(reads.limit).toHaveBeenCalledTimes(1);
    expect(reads.selections).toHaveLength(1);
    expect(entry.ack).toHaveBeenCalledTimes(1);
    expect(entry.retry).not.toHaveBeenCalled();
  });

  it('drops a callback whose attempt settled between enqueue and consume', async () => {
    database([]);
    const entry = message(body);
    const finalize = vi.fn();
    await consumeAnalysisCallbackBatch(batch(entry), env, finalize);
    expect(finalize).not.toHaveBeenCalled();
    expect(entry.ack).toHaveBeenCalledTimes(1);
    expect(logs()).not.toContain(PROOF);
  });

  it('drops a binding callback that carries no attempt without reading', async () => {
    const entry = message({ findingId: ID, payload, requireRunning: true });
    const finalize = vi.fn();
    await consumeAnalysisCallbackBatch(batch(entry), env, finalize);
    expect(getWorkerDb).not.toHaveBeenCalled();
    expect(finalize).not.toHaveBeenCalled();
    expect(entry.ack).toHaveBeenCalledTimes(1);
  });

  it('applies a legacy message without the recheck', async () => {
    const entry = message({ findingId: ID, attemptToken: PROOF, payload });
    const finalize = vi.fn().mockResolvedValue({ status: 'completed-finalized' });
    await consumeAnalysisCallbackBatch(batch(entry), env, finalize);
    expect(getWorkerDb).not.toHaveBeenCalled();
    expect(finalize).toHaveBeenCalledTimes(1);
    expect(entry.ack).toHaveBeenCalledTimes(1);
  });

  it('unconditionally requires attemptToken and verifies attempt proof in production even without requireRunning', async () => {
    const prodEnv = { ...env, ENVIRONMENT: 'production' } as unknown as CloudflareEnv;
    const missingTokenEntry = message({ findingId: ID, payload });
    const finalize = vi.fn();
    await consumeAnalysisCallbackBatch(batch(missingTokenEntry), prodEnv, finalize);
    expect(getWorkerDb).not.toHaveBeenCalled();
    expect(finalize).not.toHaveBeenCalled();
    expect(missingTokenEntry.ack).toHaveBeenCalledTimes(1);

    database([]);
    const forgedTokenEntry = message({ findingId: ID, attemptToken: PROOF, payload });
    await consumeAnalysisCallbackBatch(batch(forgedTokenEntry), prodEnv, finalize);
    expect(getWorkerDb).toHaveBeenCalledTimes(1);
    expect(finalize).not.toHaveBeenCalled();
    expect(forgedTokenEntry.ack).toHaveBeenCalledTimes(1);

    database([running]);
    const validProdEntry = message({ findingId: ID, attemptToken: PROOF, payload });
    finalize.mockResolvedValue({ status: 'completed-finalized' });
    await consumeAnalysisCallbackBatch(batch(validProdEntry), prodEnv, finalize);
    expect(finalize).toHaveBeenCalledWith(expect.objectContaining({ attemptToken: PROOF }));
    expect(validProdEntry.ack).toHaveBeenCalledTimes(1);
  });

  it('retries when the recheck cannot read the attempt', async () => {
    database(new Error(`synthetic read failure ${PROOF}`));
    const entry = message(body);
    const finalize = vi.fn();
    await consumeAnalysisCallbackBatch(batch(entry), env, finalize);
    expect(finalize).not.toHaveBeenCalled();
    expect(entry.retry).toHaveBeenCalledTimes(1);
    expect(entry.ack).not.toHaveBeenCalled();
    expect(logs()).toContain('"stage":"attempt_verification"');
    expect(logs()).toContain('"action":"retry"');
    expect(logs()).not.toContain(PROOF);
  });

  it('acknowledges a deterministic attempt verification failure with safe diagnostics', async () => {
    database(
      Object.assign(new Error(`synthetic deterministic read failure ${PROOF}`), {
        name: 'PostgresError',
        code: '42P01',
      })
    );
    const entry = message(body);
    const finalize = vi.fn();
    await consumeAnalysisCallbackBatch(batch(entry), env, finalize);
    expect(finalize).not.toHaveBeenCalled();
    expect(entry.ack).toHaveBeenCalledTimes(1);
    expect(entry.retry).not.toHaveBeenCalled();
    expect(logs()).toContain('"stage":"attempt_verification"');
    expect(logs()).toContain('"reason":"database_rejected"');
    expect(logs()).toContain('"retryable":false');
    expect(logs()).toContain('"action":"ack"');
    expect(logs()).not.toContain(PROOF);
  });
});

describe('remediation callback consume guard', () => {
  const body = { attemptId: ID, attemptToken: PROOF, payload, requireRunning: true };

  it('passes a running attempt on to settlement', async () => {
    const reads = database([{ status: 'running', tokenHash: await hashToken(PROOF) }], []);
    const entry = message(body);
    await consumeRemediationCallbackBatch(batch(entry), env);
    expect(reads.limit).toHaveBeenCalledTimes(2);
    expect(reads.selections[0]).toHaveProperty('liveRead');
    expect(reads.selections[1]).toBeUndefined();
    expect(entry.ack).toHaveBeenCalledTimes(1);
  });

  it('drops an attempt that settled between enqueue and consume before settlement', async () => {
    const reads = database([{ status: 'succeeded', tokenHash: await hashToken(PROOF) }]);
    const entry = message(body);
    await consumeRemediationCallbackBatch(batch(entry), env);
    expect(reads.limit).toHaveBeenCalledTimes(1);
    expect(entry.ack).toHaveBeenCalledTimes(1);
    expect(logs()).not.toContain(PROOF);
  });

  it('settles a legacy message without the recheck', async () => {
    const reads = database([]);
    const entry = message({ attemptId: ID, attemptToken: PROOF, payload });
    await consumeRemediationCallbackBatch(batch(entry), env);
    expect(reads.limit).toHaveBeenCalledTimes(1);
    expect(reads.selections).toEqual([undefined]);
    expect(entry.ack).toHaveBeenCalledTimes(1);
  });

  it('unconditionally enforces remediation attempt proof in production even without requireRunning', async () => {
    const prodEnv = { ...env, ENVIRONMENT: 'production' } as unknown as CloudflareEnv;
    const reads = database([{ status: 'succeeded', tokenHash: await hashToken(PROOF) }]);
    const entry = message({ attemptId: ID, attemptToken: PROOF, payload });
    await consumeRemediationCallbackBatch(batch(entry), prodEnv);
    expect(reads.limit).toHaveBeenCalledTimes(1);
    expect(reads.selections[0]).toHaveProperty('liveRead');
    expect(entry.ack).toHaveBeenCalledTimes(1);
  });
});
