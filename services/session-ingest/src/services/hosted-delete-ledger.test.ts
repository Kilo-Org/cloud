import { DrizzleQueryError } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {},
  WorkerEntrypoint: class WorkerEntrypoint {
    env: unknown;
    ctx: unknown;

    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: vi.fn(),
}));

const lifecycle = vi.hoisted(() => ({ tombstone: vi.fn() }));
vi.mock('./session-sync-hosted-lifecycle', () => ({
  tombstoneSessionSyncSession: lifecycle.tombstone,
}));

import { getWorkerDb } from '@kilocode/db/client';
import {
  hostedDeleteOperationKey,
  parseHostedDeleteOperationKey,
} from '@kilocode/db/operation-ledger';
import type { Env } from '../env';
import { loggedText } from '../test-fixtures/console-capture';
import { replayHostedDeletes } from './hosted-delete-ledger';

const env = { HYPERDRIVE: { connectionString: 'postgres://unused' } } as unknown as Env;

/** A Drizzle query builder stand-in: chainable and awaitable at any terminal method. */
function thenable(run: () => Promise<unknown>): Record<string, unknown> {
  const chain: Record<string, unknown> = {};
  for (const method of ['from', 'where', 'orderBy', 'limit', 'set', 'returning']) {
    chain[method] = () => chain;
  }
  chain.then = (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) =>
    Promise.resolve().then(run).then(resolve, reject);
  return chain;
}

function queuedDb(selects: Array<unknown[] | Error>, updates: Array<unknown | Error> = []) {
  const selectQueue = [...selects];
  const updateQueue = [...updates];
  return {
    select: () => {
      const next = selectQueue.shift() ?? [];
      return thenable(async () => {
        if (next instanceof Error) throw next;
        return next;
      });
    },
    update: () => {
      const next = updateQueue.shift() ?? null;
      return thenable(async () => {
        if (next instanceof Error) throw next;
        return next;
      });
    },
  };
}

/** Collects scalar bind values from a Drizzle SQL condition tree. */
function conditionStrings(condition: unknown): string[] {
  const found: string[] = [];
  const seen = new Set<unknown>();
  const visit = (value: unknown): void => {
    if (typeof value === 'string') {
      found.push(value);
      return;
    }
    if (typeof value !== 'object' || value === null || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    const record = value as Record<string, unknown>;
    if ('value' in record) visit(record.value);
    if ('queryChunks' in record) visit(record.queryChunks);
  };
  visit(condition);
  return found;
}

/** A query-builder stand-in that keeps each select/update `where` condition for inspection. */
function capturingWhereDb(selects: Array<unknown[] | Error>, updates: Array<unknown | Error> = []) {
  const selectQueue = [...selects];
  const updateQueue = [...updates];
  const whereConditions: unknown[][] = [];
  const updateWhereConditions: unknown[][] = [];
  return {
    whereConditions,
    updateWhereConditions,
    select: () => {
      const next = selectQueue.shift() ?? [];
      const conditions: unknown[] = [];
      whereConditions.push(conditions);
      const chain: Record<string, unknown> = {};
      for (const method of ['from', 'orderBy', 'limit']) chain[method] = () => chain;
      chain.where = (condition: unknown) => {
        conditions.push(condition);
        return chain;
      };
      chain.then = (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) =>
        Promise.resolve()
          .then(() => {
            if (next instanceof Error) throw next;
            return next;
          })
          .then(resolve, reject);
      return chain;
    },
    update: () => {
      const next = updateQueue.shift() ?? null;
      const conditions: unknown[] = [];
      updateWhereConditions.push(conditions);
      const chain: Record<string, unknown> = {};
      for (const method of ['set', 'returning']) chain[method] = () => chain;
      chain.where = (condition: unknown) => {
        conditions.push(condition);
        return chain;
      };
      chain.then = (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) =>
        Promise.resolve()
          .then(() => {
            if (next instanceof Error) throw next;
            return next;
          })
          .then(resolve, reject);
      return chain;
    },
  };
}

const owner = 'user-1';
const sessionId = 'ses_11111111111111111111111111';
const otherOwner = 'user-2';
const otherSessionId = 'ses_22222222222222222222222222';
const cloudAgentSessionId = 'workspace_22222222-2222-4222-8222-222222222222';

beforeEach(() => {
  vi.clearAllMocks();
  lifecycle.tombstone.mockResolvedValue('deleted');
});

describe('replayHostedDeletes diagnostics', () => {
  it('logs a safe reason and keeps the sweep running when the due query fails', async () => {
    const failure = new DrizzleQueryError(
      'select kilo_user_id, operation_key from operation_ledgers where kilo_user_id = $1 and session_id = $2',
      [owner, sessionId],
      new Error(`ledger read failed for ${owner} ${sessionId}`)
    );
    vi.mocked(getWorkerDb).mockReturnValue(queuedDb([failure]) as never);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      await expect(replayHostedDeletes(env, Date.now() + 1_000)).resolves.toBeUndefined();

      expect(errorSpy.mock.calls).toStrictEqual([
        [
          'hosted_delete_tombstone_pending',
          { route: 'scheduled_replay_hosted_deletes', reason: 'ledger_query_failed' },
        ],
      ]);
      const logged = loggedText(errorSpy.mock.calls as unknown[][]);
      expect(logged).not.toContain(owner);
      expect(logged).not.toContain(sessionId);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('logs only the fixed unknown reason for a non-database failure', async () => {
    vi.mocked(getWorkerDb).mockReturnValue(queuedDb([new Error(`failed for ${owner}`)]) as never);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      await expect(replayHostedDeletes(env, Date.now() + 1_000)).resolves.toBeUndefined();

      expect(errorSpy.mock.calls).toStrictEqual([
        [
          'hosted_delete_tombstone_pending',
          { route: 'scheduled_replay_hosted_deletes', reason: 'unknown' },
        ],
      ]);
      expect(loggedText(errorSpy.mock.calls as unknown[][])).not.toContain(owner);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('replays a prefixed hosted-delete row using the parsed session id', async () => {
    const binding = { kiloSessionId: sessionId, organizationId: 'org-1', cloudAgentSessionId };
    const db = capturingWhereDb(
      [[{ kiloUserId: owner, operationKey: hostedDeleteOperationKey(sessionId) }], []],
      [[{ status: 'admitted', canonical_result: { hostedBindings: [binding] } }], null]
    );
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    await expect(replayHostedDeletes(env, Date.now() + 1_000)).resolves.toBeUndefined();

    expect(lifecycle.tombstone).toHaveBeenCalledWith(
      expect.objectContaining({
        kiloUserId: owner,
        organizationId: 'org-1',
        kiloSessionId: sessionId,
        cloudAgentSessionId,
      })
    );
    const claimWhere = db.updateWhereConditions[0] ?? [];
    const claimValues = claimWhere.flatMap(conditionStrings);
    expect(claimValues).toContain(owner);
    expect(claimValues).toContain(hostedDeleteOperationKey(sessionId));
    expect(claimValues).not.toContain(
      hostedDeleteOperationKey(hostedDeleteOperationKey(sessionId))
    );
    expect(parseHostedDeleteOperationKey(hostedDeleteOperationKey(sessionId))).toBe(sessionId);
    expect(parseHostedDeleteOperationKey(sessionId)).toBe(sessionId);
    expect(db.whereConditions).toHaveLength(2);
    expect(db.updateWhereConditions).toHaveLength(2);
  });

  it('skips a row that a concurrent sweep already claimed', async () => {
    const db = queuedDb(
      [[{ kiloUserId: owner, operationKey: hostedDeleteOperationKey(sessionId) }], []],
      [[]]
    );
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      await expect(replayHostedDeletes(env, Date.now() + 1_000)).resolves.toBeUndefined();

      expect(lifecycle.tombstone).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('leaves a failed tombstone pending and replayable without settling', async () => {
    const binding = { kiloSessionId: sessionId, organizationId: null, cloudAgentSessionId };
    lifecycle.tombstone.mockResolvedValue('failed');
    const db = capturingWhereDb(
      [[{ kiloUserId: owner, operationKey: hostedDeleteOperationKey(sessionId) }], []],
      [[{ status: 'admitted', canonical_result: { hostedBindings: [binding] } }]]
    );
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    await expect(replayHostedDeletes(env, Date.now() + 1_000)).resolves.toBeUndefined();

    expect(lifecycle.tombstone).toHaveBeenCalledTimes(1);
    expect(db.updateWhereConditions).toHaveLength(1);
  });

  it('does not let one failing record abort the rest of the batch', async () => {
    const failing = new DrizzleQueryError(
      'update operation_ledgers set status = $1 where session_id = $2',
      ['reconcile_pending', sessionId]
    );
    const binding = {
      kiloSessionId: otherSessionId,
      organizationId: null,
      cloudAgentSessionId,
    };
    const db = queuedDb(
      [
        [
          { kiloUserId: owner, operationKey: `delete_hosted:${sessionId}` },
          { kiloUserId: otherOwner, operationKey: `delete_hosted:${otherSessionId}` },
        ],
        [],
      ],
      [failing, [{ status: 'admitted', canonical_result: { hostedBindings: [binding] } }], null]
    );
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      await expect(replayHostedDeletes(env, Date.now() + 1_000)).resolves.toBeUndefined();

      expect(lifecycle.tombstone).toHaveBeenCalledTimes(1);
      expect(lifecycle.tombstone).toHaveBeenCalledWith(
        expect.objectContaining({
          kiloUserId: otherOwner,
          kiloSessionId: otherSessionId,
          cloudAgentSessionId,
        })
      );
      expect(errorSpy).toHaveBeenCalledTimes(1);
      const logged = loggedText(errorSpy.mock.calls as unknown[][]);
      for (const excluded of [owner, sessionId, otherOwner, otherSessionId, cloudAgentSessionId]) {
        expect(logged).not.toContain(excluded);
      }
    } finally {
      errorSpy.mockRestore();
    }
  });
});
