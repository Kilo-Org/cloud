import { describe, expect, it, vi } from 'vitest';
import { claimLiveRoster } from './live-roster';

type ClaimRow = { sessionId: string; fence: string; incarnation: string | null };

function makeDb(rows: ClaimRow[] = []) {
  const execute = vi.fn(async (_query: unknown) => ({ rows }));
  const dbExecute = vi.fn(async (_query: unknown) => ({ rows: [] as ClaimRow[] }));
  const transaction = vi.fn(async (callback: (tx: { execute: typeof execute }) => unknown) =>
    callback({ execute })
  );
  return { db: { execute: dbExecute, transaction } as never, execute, dbExecute, transaction };
}

const base = {
  kiloUserId: 'usr_1',
  organizationId: null,
  incarnation: 'conn-1',
};

describe('claimLiveRoster statement shape', () => {
  it('executes no SQL when there are no claims to write or release', async () => {
    const { db, execute, dbExecute, transaction } = makeDb();

    await expect(
      claimLiveRoster(db, { ...base, sessionIds: [], releaseSessionIds: [] })
    ).resolves.toEqual({ claimed: [], refused: [] });
    expect(execute).not.toHaveBeenCalled();
    expect(dbExecute).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
  });

  it('claims and renews in one statement inside a bounded transaction', async () => {
    const { db, execute, dbExecute, transaction } = makeDb([
      { sessionId: 'ses_keep', fence: 'fence-keep', incarnation: 'conn-1' },
    ]);

    const result = await claimLiveRoster(db, { ...base, sessionIds: ['ses_keep'] });
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(dbExecute).not.toHaveBeenCalled();
    expect(result).toEqual({
      claimed: [{ sessionId: 'ses_keep', fence: 'fence-keep' }],
      refused: [],
    });
  });

  it('collapses dropped releases into the same single statement', async () => {
    const { db, execute, dbExecute, transaction } = makeDb([
      { sessionId: 'ses_keep', fence: 'fence-keep', incarnation: 'conn-1' },
      { sessionId: 'ses_drop', fence: 'fence-drop', incarnation: null },
    ]);

    const result = await claimLiveRoster(db, {
      ...base,
      sessionIds: ['ses_keep', 'ses_refused'],
      releaseSessionIds: ['ses_drop'],
    });

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(dbExecute).not.toHaveBeenCalled();
    expect(result).toEqual({
      claimed: [{ sessionId: 'ses_keep', fence: 'fence-keep' }],
      refused: ['ses_refused'],
    });
  });

  it('releases dropped claims without reporting them as claimed', async () => {
    const { db, execute, dbExecute, transaction } = makeDb([
      { sessionId: 'ses_drop', fence: 'fence-drop', incarnation: null },
    ]);

    const result = await claimLiveRoster(db, {
      ...base,
      sessionIds: [],
      releaseSessionIds: ['ses_drop'],
    });
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(dbExecute).not.toHaveBeenCalled();
    expect(result).toEqual({ claimed: [], refused: [] });
  });
});
