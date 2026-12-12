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
import type { Env } from '../env';
import { replayHostedDeletes } from './hosted-delete-ledger';

const env = { HYPERDRIVE: { connectionString: 'postgres://unused' } } as unknown as Env;

/** A Drizzle query builder stand-in: chainable and awaitable at any terminal method. */
function thenable(run: () => Promise<unknown>): Record<string, unknown> {
  const chain: Record<string, unknown> = {};
  for (const method of ['from', 'where', 'orderBy', 'limit', 'set']) {
    chain[method] = () => chain;
  }
  chain.then = (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) =>
    Promise.resolve().then(run).then(resolve, reject);
  return chain;
}

function queuedDb(selects: Array<unknown[] | Error>, updates: Array<null | Error> = []) {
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
        return undefined;
      });
    },
  };
}

function loggedText(calls: unknown[][]): string {
  return calls
    .flat()
    .map(value => {
      if (value instanceof Error) return `${value.name}: ${value.message}\n${value.stack ?? ''}`;
      if (typeof value === 'string') return value;
      return JSON.stringify(value);
    })
    .join('\n');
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
        [{ status: 'admitted', canonical_result: { hostedBindings: [binding] } }],
        [{ kiloUserId: owner, operationKey: `delete_hosted:${sessionId}` }],
      ],
      [failing, null, null]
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
