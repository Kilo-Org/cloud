import { describe, expect, it } from 'vitest';
import { ACCOUNT_ERASURE_LOCK_KEY } from '@kilocode/db/account-erasure-lock';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  claimManualRequestLabel,
  markManualRequestLabelFailed,
  recordManualRequestLabelAttempt,
  writeManualRequestLabel,
} from './manual-request-label-store';

// Any query fails the test: an invalid claim must be rejected before the database is used.
const db = new Proxy({} as Parameters<typeof claimManualRequestLabel>[0], {
  get() {
    throw new Error('database used');
  },
});

const kiloUserId = 'user-1';
const validClaim = 'A'.repeat(43);
const classification = {
  taskType: 'debugging',
  subtaskType: 'bug_fixing',
  contextComplexity: 'medium',
  reasoningComplexity: 'high',
  riskLevel: 'low',
  executionMode: 'code_change',
  requiresTools: true,
  confidence: 0.5,
} as const;

function allWrites(database: typeof db, requestClaim: string) {
  return [
    claimManualRequestLabel(database, {
      kiloUserId,
      requestClaim,
      sessionId: 'session-1',
      usageId: '00000000-0000-4000-8000-000000000000',
      requestedModel: 'model',
      stepKind: 'tool_follow_up',
    }),
    recordManualRequestLabelAttempt(database, {
      kiloUserId,
      requestClaim,
      usageId: '00000000-0000-4000-8000-000000000000',
    }),
    writeManualRequestLabel(database, {
      kiloUserId,
      requestClaim,
      classifierModel: 'classifier',
      classification,
    }),
    markManualRequestLabelFailed(database, { kiloUserId, requestClaim, classifierModel: 'x' }),
  ];
}

type UserRow = {
  user_numeric_id?: number;
  blocked_at: string | null;
  blocked_reason: string | null;
};

const dialect = new PgDialect();

/** A database whose user lookup returns `user`; any label write fails the test. */
function userDb(user: UserRow | undefined) {
  // The statements of each transaction, in order.
  const transactions: string[][] = [];
  const written = () => {
    throw new Error('label written');
  };
  function newTx(steps: string[]) {
    return {
      execute: async (query: SQL) => {
        const { sql, params } = dialect.sqlToQuery(query);
        if (sql !== 'SELECT pg_advisory_xact_lock_shared(hashtext($1))') written();
        steps.push(`lock ${String(params[0])}`);
      },
      select: () => ({
        from: () => ({
          where: () => ({
            limit: () => ({
              for: async (strength: string) => {
                steps.push(`lookup for ${strength}`);
                return user ? [user] : [];
              },
            }),
          }),
        }),
      }),
      insert: written,
      update: written,
      transaction: async (fn: (t: object) => Promise<boolean>): Promise<boolean> => {
        steps.push('savepoint');
        return fn(newTx(steps));
      },
    };
  }
  const database = {
    transaction: async (fn: (t: ReturnType<typeof newTx>) => Promise<boolean>) => {
      const steps: string[] = [];
      transactions.push(steps);
      return fn(newTx(steps));
    },
  } as unknown as typeof db;
  return { database, transactions };
}

describe('manual request claim validation', () => {
  it.each([
    ['too short', 'A'.repeat(42)],
    ['too long', 'A'.repeat(44)],
    ['padded', `${'A'.repeat(42)}=`],
    ['standard base64', `${'A'.repeat(42)}+`],
    ['hex', 'a'.repeat(64)],
  ])('rejects a %s claim in every write', async (_case, requestClaim) => {
    for (const write of allWrites(db, requestClaim)) {
      await expect(write).rejects.toThrow('Manual request claim must be 43 base64url characters');
    }
  });

  it('accepts a 43-character base64url claim', async () => {
    await expect(
      markManualRequestLabelFailed(db, { kiloUserId, requestClaim: `${validClaim.slice(2)}-_` })
    ).rejects.toThrow('database used');
  });
});

describe('manual request label user guard', () => {
  it.each<[string, UserRow | undefined]>([
    ['a missing user', undefined],
    ['a blocked user', { blocked_at: '2026-01-01T00:00:00Z', blocked_reason: 'abuse' }],
    ['a blocked user with no reason', { blocked_at: '2026-01-01T00:00:00Z', blocked_reason: null }],
    ['a soft-deleted user', { blocked_at: null, blocked_reason: 'soft-deleted at 2026-01-01' }],
    [
      'a user being deleted',
      { blocked_at: null, blocked_reason: 'deletion-in-progress at 2026-01-01' },
    ],
    [
      'a user with another reason and no block time',
      { blocked_at: null, blocked_reason: 'review' },
    ],
  ])('skips every write for %s after taking the shared erasure lock', async (_case, user) => {
    const { database, transactions } = userDb(user);
    for (const write of allWrites(database, validClaim)) {
      await expect(write).resolves.toBe(false);
    }
    expect(transactions).toEqual(
      Array(4).fill([`lock ${ACCOUNT_ERASURE_LOCK_KEY}`, 'lookup for share'])
    );
  });

  it('writes for a live user in a savepoint after the lock and the lookup', async () => {
    const { database, transactions } = userDb({
      user_numeric_id: 41,
      blocked_at: null,
      blocked_reason: null,
    });
    for (const write of allWrites(database, validClaim)) {
      await expect(write).rejects.toThrow('label written');
    }
    expect(transactions.map(steps => steps.slice(0, 3))).toEqual(
      Array(4).fill([`lock ${ACCOUNT_ERASURE_LOCK_KEY}`, 'lookup for share', 'savepoint'])
    );
  });
});
