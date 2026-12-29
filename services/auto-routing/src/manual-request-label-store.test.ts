import { describe, expect, it } from 'vitest';
import { ACCOUNT_ERASURE_LOCK_KEY } from '@kilocode/db/account-erasure-lock';
import { getTableName, type SQL } from 'drizzle-orm';
import { PgDialect, type PgTable } from 'drizzle-orm/pg-core';
import {
  beginManualRequest,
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
const firstUsageId = '01a36e30-0e1b-7f89-b000-000000000000';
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
      firstUsageId,
      requestClaim,
      sessionId: 'session-1',
      usageId: firstUsageId,
      requestedModel: 'model',
      stepKind: 'tool_follow_up',
    }),
    recordManualRequestLabelAttempt(database, {
      kiloUserId,
      firstUsageId,
      requestClaim,
      usageId: firstUsageId,
    }),
    writeManualRequestLabel(database, {
      kiloUserId,
      firstUsageId,
      requestClaim,
      classifierModel: 'classifier',
      classification,
    }),
    markManualRequestLabelFailed(database, {
      kiloUserId,
      firstUsageId,
      requestClaim,
      classifierModel: 'x',
    }),
  ];
}

type UserRow = {
  user_numeric_id?: number;
  blocked_at: string | null;
  blocked_reason: string | null;
};

const dialect = new PgDialect();

/**
 * A database whose user lookup returns `user`. It answers the `usage_model` and `usage_session`
 * reads with existing ids and records each label insert or update, which affects one row.
 */
function userDb(user: UserRow | undefined) {
  // The statements of each transaction, in order.
  const transactions: string[][] = [];
  function newTx(steps: string[]) {
    const write = (statement: 'insert' | 'update') => (table: PgTable) => {
      steps.push(`${statement} ${getTableName(table)}`);
      const returning = async () => [{}];
      return {
        values: () => ({ onConflictDoNothing: () => ({ returning }) }),
        set: () => ({ where: () => ({ returning }) }),
      };
    };
    return {
      execute: async (query: SQL) => {
        const { sql, params } = dialect.sqlToQuery(query);
        const statement = sql.replace(/\s+/g, ' ').trim();
        if (statement === 'SELECT pg_advisory_xact_lock_shared(hashtext($1))') {
          steps.push(`lock ${String(params[0])}`);
          return { rows: [] };
        }
        if (
          statement.startsWith("SELECT pg_advisory_xact_lock(hashtext('manual_request_labels')")
        ) {
          steps.push('lock claim');
          return { rows: [] };
        }
        if (statement.includes('FROM "usage_model" WHERE "usage_model" IN')) {
          steps.push('read usage_model');
          const wanted = JSON.parse(String(params[0])) as string[];
          return { rows: wanted.map(value => ({ id: 7, value })) };
        }
        if (statement.includes('FROM usage_session WHERE session_id = $1')) {
          steps.push('read usage_session');
          return { rows: [{ id: 9 }] };
        }
        throw new Error(`unexpected statement: ${statement}`);
      },
      select: () => ({
        from: (table: PgTable) => ({
          where: (query: SQL) => ({
            limit: () => {
              if (getTableName(table) === 'manual_request_labels') {
                steps.push('find label');
                return dialect.sqlToQuery(query).sql.includes('first_usage_id')
                  ? [{ createdAt: '2027-01-31T23:59:00.123Z' }]
                  : [];
              }
              return {
                for: async (strength: string) => {
                  steps.push(`lookup for ${strength}`);
                  return user ? [user] : [];
                },
              };
            },
          }),
        }),
      }),
      insert: write('insert'),
      update: write('update'),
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
    ['nonzero pad bits', 'A'.repeat(42) + 'B'],
  ])('rejects a %s claim in every write', async (_case, requestClaim) => {
    for (const write of allWrites(db, requestClaim)) {
      await expect(write).rejects.toThrow(/claim/);
    }
  });

  it('accepts a 43-character base64url claim', async () => {
    await expect(
      markManualRequestLabelFailed(db, {
        kiloUserId,
        firstUsageId,
        requestClaim: `-_${validClaim.slice(2)}`,
      })
    ).rejects.toThrow('database used');
  });
});

describe('manual request identity', () => {
  const claim = {
    kiloUserId,
    requestClaim: validClaim,
    sessionId: 'session',
    firstUsageId,
    usageId: firstUsageId,
    requestedModel: 'model',
    stepKind: 'first_step',
    turnMessageId: 'msg-1',
  } as const;

  it('rejects malformed claim and usage IDs before opening a transaction', async () => {
    await expect(beginManualRequest(db, { ...claim, requestClaim: 'invalid' })).rejects.toThrow(
      /manual request claim/i
    );
    for (const overrides of [{ firstUsageId: '' }, { usageId: firstUsageId.replace('-7', '-4') }]) {
      await expect(beginManualRequest(db, { ...claim, ...overrides })).rejects.toThrow(/UUID/i);
    }
  });

  it('skips unusable user and claim identity before opening a transaction', async () => {
    for (const overrides of [
      { kiloUserId: 'user\0id' },
      { sessionId: 'session\0id' },
      { turnMessageId: '' },
      { sessionId: 'a'.repeat(499) + '😀' },
      { requestedModel: '\0'.repeat(1025) },
    ]) {
      await expect(beginManualRequest(db, { ...claim, ...overrides })).resolves.toBe(false);
    }
  });

  it.each(['bad\0id', 'bad\ud800', 'bad\udfff'])('skips malformed IDs before locking', async id => {
    await expect(claimManualRequestLabel(db, { ...claim, sessionId: id })).resolves.toBe(false);
    await expect(claimManualRequestLabel(db, { ...claim, turnMessageId: id })).resolves.toBe(false);
  });

  it.each(['', '  ', 'x'.repeat(501)])('skips an unusable first-step ID', async turnMessageId => {
    await expect(claimManualRequestLabel(db, { ...claim, turnMessageId })).resolves.toBe(false);
  });

  it('skips an undetermined over-limit model before using the database', async () => {
    const model = `${'\0'.repeat(769)}${'a'.repeat(256)}`;
    await expect(claimManualRequestLabel(db, { ...claim, requestedModel: model })).resolves.toBe(
      false
    );
    await expect(
      writeManualRequestLabel(db, {
        kiloUserId,
        firstUsageId,
        requestClaim: validClaim,
        classifierModel: model,
        classification,
      })
    ).resolves.toBe(false);
    await expect(
      markManualRequestLabelFailed(db, {
        kiloUserId,
        firstUsageId,
        requestClaim: validClaim,
        classifierModel: model,
      })
    ).resolves.toBe(false);
  });

  it.each([
    ['low surrogate', '\uDC00'],
    ['plain', 'a'],
    ['high surrogate', '\uD800'],
  ])('skips a high surrogate at the raw bound with a %s suffix', async (_case, suffix) => {
    const model = `${'\0'.repeat(768)}${'a'.repeat(255)}\uD800${suffix}`;
    await expect(claimManualRequestLabel(db, { ...claim, requestedModel: model })).resolves.toBe(
      false
    );
    await expect(
      writeManualRequestLabel(db, {
        kiloUserId,
        firstUsageId,
        requestClaim: validClaim,
        classifierModel: model,
        classification,
      })
    ).resolves.toBe(false);
    await expect(
      markManualRequestLabelFailed(db, {
        kiloUserId,
        firstUsageId,
        requestClaim: validClaim,
        classifierModel: model,
      })
    ).resolves.toBe(false);
  });

  it('does not substitute an attempt for a missing origin or accept UUIDv4', async () => {
    await expect(claimManualRequestLabel(db, { ...claim, firstUsageId: '' })).rejects.toThrow(
      /UUID/i
    );
    await expect(
      recordManualRequestLabelAttempt(db, { ...claim, usageId: firstUsageId.replace('-7', '-4') })
    ).rejects.toThrow(/UUID/i);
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

  it('runs each write statement for a live user in a savepoint after the lock and the lookup', async () => {
    const { database, transactions } = userDb({
      user_numeric_id: 41,
      blocked_at: null,
      blocked_reason: null,
    });
    for (const write of allWrites(database, validClaim)) {
      await expect(write).resolves.toBe(true);
    }
    const guard = [`lock ${ACCOUNT_ERASURE_LOCK_KEY}`, 'lookup for share', 'savepoint'];
    expect(transactions).toEqual([
      [
        ...guard,
        'lock claim',
        'find label',
        'read usage_model',
        'read usage_session',
        'insert manual_request_labels',
      ],
      [...guard, 'lock claim', 'find label', 'insert manual_request_label_attempts'],
      [...guard, 'read usage_model', 'update manual_request_labels'],
      [...guard, 'read usage_model', 'update manual_request_labels'],
    ]);
  });
});
