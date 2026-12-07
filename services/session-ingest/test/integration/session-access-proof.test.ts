import { beforeEach, describe, expect, it, vi } from 'vitest';

const dbState = vi.hoisted(() => ({
  fail: null as Error | null,
  rows: [] as Array<{ session_id: string }>,
}));

vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: () => ({
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => {
            if (dbState.fail) throw dbState.fail;
            return dbState.rows;
          },
        }),
      }),
    }),
  }),
}));

const { confirmPersonalDiffUpload, provePersonalDiffUpload } =
  await import('../../src/services/session-access');

const env = { HYPERDRIVE: { connectionString: 'postgres://test' } } as never;
const items = [{ type: 'session_diff', orgId: null, data: [] }] as never;

beforeEach(() => {
  dbState.fail = null;
  dbState.rows = [];
});

describe('personal diff provenance', () => {
  it('reports a non-personal row as a terminal refusal', async () => {
    dbState.rows = [];
    await expect(confirmPersonalDiffUpload(env, 'usr_1', 'ses_1')).resolves.toBeUndefined();
  });

  it('confirms a personal row', async () => {
    dbState.rows = [{ session_id: 'ses_1' }];
    await expect(confirmPersonalDiffUpload(env, 'usr_1', 'ses_1')).resolves.toBe(true);
  });

  it('propagates a transient lookup failure so the queue retries', async () => {
    dbState.fail = new Error('connection refused');
    await expect(confirmPersonalDiffUpload(env, 'usr_1', 'ses_1')).rejects.toThrow(
      'connection refused'
    );
  });

  it('keeps the direct ingest best-effort when the lookup fails', async () => {
    dbState.fail = new Error('connection refused');
    await expect(provePersonalDiffUpload(env, 'usr_1', 'ses_1', items)).resolves.toBeUndefined();
  });
});
