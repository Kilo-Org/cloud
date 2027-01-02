import { getWorkerDb } from '@kilocode/db/client';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import {
  analysisAttemptState,
  hashToken,
  remediationAttemptState,
  verifyAnalysisCallbackAttempt,
} from './callback-attempt.js';
import { analysisCallbackFindingSelection } from './db/finding-selection.js';

vi.mock('@kilocode/db/client', () => ({ getWorkerDb: vi.fn() }));

const ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PROOF = '0b7e4c1a-2d3f-4a5b-8c6d-7e8f9a0b1c2d';
const OTHER_PROOF = '1b7e4c1a-2d3f-4a5b-8c6d-7e8f9a0b1c2d';
const env = { HYPERDRIVE: { connectionString: 'postgres://unused' } } as unknown as CloudflareEnv;

type Reads = { selections: Array<Record<string, unknown>>; limit: Mock };

function database(rows: unknown[]): Reads {
  const selections: Array<Record<string, unknown>> = [];
  const limit = vi.fn(async () => rows);
  const query = { from: () => query, innerJoin: () => query, where: () => query, limit };
  vi.mocked(getWorkerDb).mockReturnValue({
    select: (fields: Record<string, unknown>) => {
      selections.push(fields);
      return query;
    },
  } as never);
  return { selections, limit };
}

function expectOneLiveRead({ selections, limit }: Reads) {
  expect(limit).toHaveBeenCalledTimes(1);
  expect(selections).toHaveLength(1);
  expect(new PgDialect().sqlToQuery(selections[0]!.liveRead as SQL).sql).toBe('clock_timestamp()');
}

beforeEach(() => vi.clearAllMocks());

describe('analysisAttemptState', () => {
  it.each([
    ['running', PROOF, 'running'],
    ['running', OTHER_PROOF, 'inactive'],
    ['running', null, 'inactive'],
    ['pending', PROOF, 'not-yet-running'],
    ['pending', OTHER_PROOF, 'inactive'],
    ['pending', null, 'inactive'],
  ])('queue %s, claim %s -> %s', async (queueStatus, claim, state) => {
    const db = database([{ queueStatus, claimToken: claim }]);
    await expect(analysisAttemptState(env, ID, PROOF)).resolves.toBe(state);
    expectOneLiveRead(db);
    expect(db.selections[0]).not.toHaveProperty('finding');
  });

  it('treats a missing attempt as inactive', async () => {
    const db = database([]);
    await expect(analysisAttemptState(env, ID, PROOF)).resolves.toBe('inactive');
    expectOneLiveRead(db);
  });

  it.each(['', `manual-restart:${ID}`, 'not-a-proof'])(
    'refuses a missing or deterministic proof %j without reading',
    async proof => {
      await expect(analysisAttemptState(env, ID, proof)).resolves.toBe('inactive');
      expect(getWorkerDb).not.toHaveBeenCalled();
    }
  );
});

describe('verifyAnalysisCallbackAttempt', () => {
  const finding = {
    id: ID,
    session_id: 'cloud-agent-1',
    cli_session_id: null,
    ignored_reason: null,
    analysis_status: 'running',
  };

  it('returns the verified db, finding, and active attempt token from one live read', async () => {
    const db = database([{ queueStatus: 'running', claimToken: PROOF, finding }]);
    const verified = await verifyAnalysisCallbackAttempt(env, ID, PROOF);
    expect(verified).toEqual({
      status: 'running',
      db: expect.anything(),
      finding,
      activeAttemptToken: PROOF,
    });
    expectOneLiveRead(db);
    const projection = db.selections[0]!.finding as Record<string, unknown>;
    expect(projection).toBe(analysisCallbackFindingSelection);
    const projectedColumns = Object.keys(projection);
    expect(projectedColumns).toHaveLength(18);
    expect(projectedColumns).not.toContain('raw_data');
    expect(projectedColumns).not.toContain('description');
  });

  it('authorizes from canonical queue status even when the finding projection lags', async () => {
    const laggingFinding = { ...finding, analysis_status: 'pending' };
    const db = database([{ queueStatus: 'running', claimToken: PROOF, finding: laggingFinding }]);
    await expect(verifyAnalysisCallbackAttempt(env, ID, PROOF)).resolves.toEqual({
      status: 'running',
      db: expect.anything(),
      finding: laggingFinding,
      activeAttemptToken: PROOF,
    });
    expectOneLiveRead(db);
  });

  it('does not expose finding or claim token for a non-running attempt', async () => {
    const db = database([{ queueStatus: 'pending', claimToken: PROOF, finding }]);
    await expect(verifyAnalysisCallbackAttempt(env, ID, PROOF)).resolves.toEqual({
      status: 'not-yet-running',
    });
    expectOneLiveRead(db);
  });

  it('rejects a mismatched or deterministic proof without exposing state', async () => {
    const db = database([
      {
        queueStatus: 'running',
        claimToken: PROOF,
        finding: { ...finding, analysis_status: 'running' },
      },
    ]);
    await expect(verifyAnalysisCallbackAttempt(env, ID, OTHER_PROOF)).resolves.toEqual({
      status: 'inactive',
    });
    expectOneLiveRead(db);
    vi.clearAllMocks();
    await expect(verifyAnalysisCallbackAttempt(env, ID, `manual-restart:${ID}`)).resolves.toEqual({
      status: 'inactive',
    });
    expect(getWorkerDb).not.toHaveBeenCalled();
  });
});

describe('remediationAttemptState', () => {
  it('accepts only a running attempt with the matching proof hash', async () => {
    const db = database([{ status: 'running', tokenHash: await hashToken(PROOF) }]);
    await expect(remediationAttemptState(env, ID, PROOF)).resolves.toBe('running');
    expectOneLiveRead(db);
  });

  it.each(['queued', 'launching', 'succeeded', 'failed', 'cancelled'])(
    'treats a %s attempt as inactive',
    async status => {
      const db = database([{ status, tokenHash: await hashToken(PROOF) }]);
      await expect(remediationAttemptState(env, ID, PROOF)).resolves.toBe('inactive');
      expectOneLiveRead(db);
    }
  );

  it.each([
    [
      'another proof hash',
      async () => [{ status: 'running', tokenHash: await hashToken(OTHER_PROOF) }],
    ],
    ['a cleared proof hash', async () => [{ status: 'running', tokenHash: null }]],
    ['no attempt', async () => []],
  ])('treats %s as inactive', async (_case, rows) => {
    const db = database(await rows());
    await expect(remediationAttemptState(env, ID, PROOF)).resolves.toBe('inactive');
    expectOneLiveRead(db);
  });

  it('refuses a non-random proof without reading', async () => {
    await expect(remediationAttemptState(env, ID, `manual-restart:${ID}`)).resolves.toBe(
      'inactive'
    );
    expect(getWorkerDb).not.toHaveBeenCalled();
  });
});
