import { getWorkerDb } from '@kilocode/db/client';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { analysisAttemptState, hashToken, remediationAttemptState } from './callback-attempt.js';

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
    ['running', 'running', PROOF, 'running'],
    ['running', 'running', OTHER_PROOF, 'inactive'],
    ['running', 'running', null, 'inactive'],
    ['running', 'pending', PROOF, 'inactive'],
    ['running', 'completed', PROOF, 'inactive'],
    ['running', 'failed', PROOF, 'inactive'],
    ['pending', 'pending', PROOF, 'not-yet-running'],
    ['pending', 'pending', OTHER_PROOF, 'inactive'],
    ['pending', 'pending', null, 'inactive'],
  ])('queue %s, finding %s, claim %s -> %s', async (queueStatus, findingStatus, claim, state) => {
    const db = database([{ queueStatus, findingStatus, claimToken: claim }]);
    await expect(analysisAttemptState(env, ID, PROOF)).resolves.toBe(state);
    expectOneLiveRead(db);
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
