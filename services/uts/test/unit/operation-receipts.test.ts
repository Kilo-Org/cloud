import { Buffer } from 'node:buffer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { UtsDb } from '../../src/db/client';
import { replayCredentialOperation } from '../../src/subjects/operation-receipts';

const hoisted = vi.hoisted(() => ({
  rejects: [] as string[],
  settled: [] as Record<string, unknown>[],
}));

vi.mock('../../src/revocation/store', () => ({
  verifiedFeedEntries: (_tx: unknown, entries: unknown) => entries,
}));

vi.mock('../../src/subjects/held-effects', () => ({
  rejectAuthorityEffect: (code: string) => {
    hoisted.rejects.push(code);
    throw new Error(`rejected:${code}`);
  },
  settleAuthorityEffect: async (_tx: unknown, input: Record<string, unknown>) => {
    hoisted.settled.push(input);
  },
}));

type Row = Record<string, unknown>;

const SUBJECT = 'acct-1';
const VERSION = 7;
const REF = Buffer.alloc(8, 1);
const DIGEST = Buffer.alloc(32, 2);

function builder(rows: Row[]) {
  const query = {
    from() {
      return query;
    },
    where() {
      return query;
    },
    then(onFulfilled?: (rows: Row[]) => unknown, onRejected?: (reason: unknown) => unknown) {
      return Promise.resolve(rows).then(onFulfilled, onRejected);
    },
  };
  return query;
}

function fakeDb(receipt: Row, options: { operation?: string; entries?: Row[] } = {}) {
  const selects: Record<string, unknown>[] = [];
  const tx = {
    select(fields: Record<string, unknown>) {
      selects.push(fields);
      if ('entries' in fields) {
        return builder([
          {
            operation: options.operation ?? 'credential_removal_sync',
            target: SUBJECT,
            sourceVersion: String(VERSION),
            entries: options.entries ?? [],
          },
        ]);
      }
      return builder([receipt]);
    },
  } as unknown as UtsDb;
  return { tx, selects };
}

const input = {
  effect: { kind: 'unheld' } as const,
  effectKind: 'credential-removal',
  ref: REF,
} satisfies Parameters<typeof replayCredentialOperation>[5];

describe('replayCredentialOperation', () => {
  beforeEach(() => {
    hoisted.rejects.length = 0;
    hoisted.settled.length = 0;
  });

  it('does not select request_digest when no digest is compared', async () => {
    const { tx, selects } = fakeDb({ ref: REF, recovery: false });
    const result = await replayCredentialOperation(
      tx,
      'op-1',
      'credential_removal_sync',
      SUBJECT,
      VERSION,
      input
    );
    expect(result).toEqual({ outcome: 'already_applied', feedEntries: [] });
    expect(selects[1]).toEqual({
      ref: expect.anything(),
      recovery: expect.anything(),
    });
  });

  it('selects and compares request_digest when a digest is supplied', async () => {
    const { tx, selects } = fakeDb({ ref: REF, recovery: false, digest: DIGEST });
    const result = await replayCredentialOperation(
      tx,
      'op-1',
      'credential_removal_sync',
      SUBJECT,
      VERSION,
      { ...input, digest: DIGEST }
    );
    expect(result).toEqual({ outcome: 'already_applied', feedEntries: [] });
    expect(Object.keys(selects[1] ?? {})).toEqual(['ref', 'recovery', 'digest']);
  });

  it('rejects a mismatched request_digest', async () => {
    const { tx } = fakeDb({ ref: REF, recovery: false, digest: Buffer.alloc(32, 3) });
    await expect(
      replayCredentialOperation(tx, 'op-1', 'credential_removal_sync', SUBJECT, VERSION, {
        ...input,
        digest: DIGEST,
      })
    ).rejects.toThrow('rejected:22023');
    expect(hoisted.rejects).toEqual(['22023']);
  });

  it('maps a refused effect replay to a credential recovery refusal by default', async () => {
    const { tx } = fakeDb({ ref: REF, recovery: false });
    const result = await replayCredentialOperation(
      tx,
      'op-1',
      'membership_sync',
      SUBJECT,
      VERSION,
      {
        ...input,
        effect: {
          kind: 'replay',
          outcome: 'refused',
          error: 'credential_recovery_required',
          feedEntries: [],
          mailboxAction: null,
        },
      }
    );
    expect(result).toEqual({
      outcome: 'refused',
      error: 'credential_recovery_required',
      feedEntries: [],
    });
  });

  it('rejects a refused effect replay when the caller rejects refused replays', async () => {
    const { tx } = fakeDb({ ref: REF, recovery: false });
    await expect(
      replayCredentialOperation(tx, 'op-1', 'membership_sync', SUBJECT, VERSION, {
        ...input,
        effect: {
          kind: 'replay',
          outcome: 'refused',
          error: 'credential_recovery_required',
          feedEntries: [],
          mailboxAction: null,
        },
        rejectRefusedReplay: true,
      })
    ).rejects.toThrow('rejected:22023');
    expect(hoisted.rejects).toEqual(['22023']);
  });

  it('rejects a recovery-required receipt replay when the caller rejects refused replays', async () => {
    const { tx } = fakeDb({ ref: REF, recovery: true });
    await expect(
      replayCredentialOperation(tx, 'op-1', 'credential_removal_sync', SUBJECT, VERSION, {
        ...input,
        rejectRefusedReplay: true,
      })
    ).rejects.toThrow('rejected:22023');
    expect(hoisted.rejects).toEqual(['22023']);
  });

  it('keeps a held membership-removed receipt no_subject on replay', async () => {
    const { tx, selects } = fakeDb({ ref: REF, recovery: false }, { operation: 'membership_sync' });
    const result = await replayCredentialOperation(
      tx,
      'op-1',
      'membership_sync',
      SUBJECT,
      VERSION,
      {
        ...input,
        effect: { kind: 'held', intentId: 'intent-1', position: 1 },
        effectKind: 'membership-removed',
        filterBlocked: false,
      }
    );
    expect(result).toEqual({ outcome: 'no_subject', feedEntries: [] });
    expect(selects).toHaveLength(2);
    expect(hoisted.settled).toEqual([
      expect.objectContaining({
        effectKind: 'membership-removed',
        result: { outcome: 'no_subject', feedEntries: [] },
      }),
    ]);
  });

  it('replays an unheld membership-removed receipt as already_applied', async () => {
    const { tx, selects } = fakeDb({ ref: REF, recovery: false }, { operation: 'membership_sync' });
    const result = await replayCredentialOperation(
      tx,
      'op-1',
      'membership_sync',
      SUBJECT,
      VERSION,
      { ...input, effectKind: 'membership-removed', filterBlocked: false }
    );
    expect(result).toEqual({ outcome: 'already_applied', feedEntries: [] });
    expect(selects).toHaveLength(2);
    expect(hoisted.settled).toEqual([]);
  });

  it('replays other held credential receipts as already_applied', async () => {
    const { tx } = fakeDb({ ref: REF, recovery: false });
    const result = await replayCredentialOperation(
      tx,
      'op-1',
      'credential_removal_sync',
      SUBJECT,
      VERSION,
      {
        ...input,
        effect: { kind: 'held', intentId: 'intent-1', position: 1 },
        effectKind: 'credential-removal',
        filterBlocked: false,
      }
    );
    expect(result).toEqual({ outcome: 'already_applied', feedEntries: [] });
    expect(hoisted.settled).toEqual([
      expect.objectContaining({
        effectKind: 'credential-removal',
        result: { outcome: 'already_applied', feedEntries: [] },
      }),
    ]);
  });

  it('drops stale blocked_account entries on settled authority-effect replays when the account is active', async () => {
    const { tx } = fakeDb({ ref: REF, recovery: false });
    const staleBlocked = {
      kind: 'blocked_account' as const,
      id: SUBJECT,
      revokedAt: 1_700_000_000,
      expiresAt: 1_700_003_600,
      revokedBefore: null,
    };
    const keepSession = {
      kind: 'session' as const,
      id: 'sess-1',
      revokedAt: 1_700_000_000,
      expiresAt: 1_700_003_600,
      revokedBefore: null,
    };
    const result = await replayCredentialOperation(
      tx,
      'op-1',
      'credential_removal_sync',
      SUBJECT,
      VERSION,
      {
        ...input,
        status: 'active',
        effect: {
          kind: 'replay',
          outcome: 'already_applied',
          error: null,
          mailboxAction: undefined,
          feedEntries: [staleBlocked, keepSession],
        },
        effectKind: 'credential-removal',
      }
    );
    expect(result).toEqual({ outcome: 'already_applied', feedEntries: [keepSession] });
  });
});
