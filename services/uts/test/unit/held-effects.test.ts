import { Buffer } from 'node:buffer';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import type { UtsDb } from '../../src/db/client';
import { beginAuthorityEffect, settleAuthorityEffect } from '../../src/subjects/held-effects';
import { replayCredentialOperation } from '../../src/subjects/operation-receipts';

type Hold = { subject: string; state: 'prepared' | 'committed' | 'aborted' };

type Statement = { selection: Record<string, unknown>; sql: string; params: unknown[] };

const HOLD_STATES = new Set(['prepared', 'committed', 'aborted']);

/**
 * Minimal query-builder double for `beginAuthorityEffect`: records each condition and answers the
 * planned lookup and the partial-index hold fence from in-memory rows.
 */
function fakeDb(options: { planned?: unknown[]; holds?: Hold[] } = {}) {
  const dialect = new PgDialect();
  const statements: Statement[] = [];
  const planned = options.planned ?? [];
  const holds = options.holds ?? [];

  function rowsFor(sql: string, params: unknown[], selection: Record<string, unknown>) {
    if ('intentId' in selection) return planned;
    const subject = typeof params[0] === 'string' ? params[0] : undefined;
    const literalStates = [...sql.matchAll(/"state" = '(prepared|committed|aborted)'/g)].map(
      match => match[1]
    );
    const parameterStates = params.filter(
      (param): param is string => typeof param === 'string' && HOLD_STATES.has(param)
    );
    const states = new Set([...literalStates, ...parameterStates]);
    return holds
      .filter(hold => hold.subject === subject && states.has(hold.state))
      .map(hold => ({ subject: hold.subject }));
  }

  class Query implements PromiseLike<unknown[]> {
    joined = false;
    condition: SQL | undefined;
    selection: Record<string, unknown> = {};
    unions: Query[] = [];
    limitCount: number | undefined;

    from() {
      return this;
    }

    innerJoin() {
      this.joined = true;
      return this;
    }

    where(condition: SQL) {
      this.condition = condition;
      const rendered = dialect.sqlToQuery(condition);
      statements.push({ selection: this.selection, sql: rendered.sql, params: rendered.params });
      return this;
    }

    unionAll(other: Query) {
      this.unions.push(other);
      return this;
    }

    limit(count: number) {
      this.limitCount = count;
      return this;
    }

    rows(): unknown[] {
      if (this.joined) return planned;
      const rendered = this.condition ? dialect.sqlToQuery(this.condition) : undefined;
      if (!rendered) return [];
      let rows = rowsFor(rendered.sql, rendered.params, this.selection);
      if (this.unions.length > 0) rows = [...rows, ...this.unions.flatMap(union => union.rows())];
      return rows;
    }

    then<TResult1 = unknown[], TResult2 = never>(
      onFulfilled?: ((value: unknown[]) => TResult1 | PromiseLike<TResult1>) | null,
      onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
    ): Promise<TResult1 | TResult2> {
      let rows = this.rows();
      if (this.limitCount !== undefined) rows = rows.slice(0, this.limitCount);
      return Promise.resolve(rows).then(onFulfilled, onRejected);
    }
  }

  const db = {
    select(selection: Record<string, unknown> = {}) {
      const query = new Query();
      query.selection = selection;
      return query;
    },
    async execute(query: SQL) {
      const rendered = dialect.sqlToQuery(query);
      statements.push({
        selection: { subject: undefined },
        sql: rendered.sql,
        params: rendered.params,
      });
      return { rows: rowsFor(rendered.sql, rendered.params, {}).slice(0, 1) };
    },
  };
  return { db: db as unknown as UtsDb, statements };
}

const baseInput = {
  operationId: '0190f6c2-0000-7000-8000-000000000001',
  subject: 'user-1',
  workload: 'web',
  kind: 'credential-removal',
  body: {},
} satisfies Parameters<typeof beginAuthorityEffect>[1];

const signOutInput = {
  ...baseInput,
  kind: 'end-browser-sessions',
  body: { source_version: 0, reason: 'sign_out' },
} satisfies Parameters<typeof beginAuthorityEffect>[1];

function fakeSettleDb() {
  const updates: Record<string, unknown>[] = [];
  const db = {
    async execute() {
      return { rows: [] };
    },
    update() {
      return {
        set(values: Record<string, unknown>) {
          return {
            async where() {
              updates.push(values);
            },
          };
        },
      };
    },
  };
  return { db: db as unknown as UtsDb, updates };
}

const settleHold = { intentId: '0190f6c2-0000-7000-8000-000000000099', position: 1 };
const settleBase = {
  subject: 'user-1',
  operationId: '0190f6c2-0000-7000-8000-000000000001',
  hold: settleHold,
};

describe('settleAuthorityEffect settlement gate', () => {
  it('keeps a held membership-removed no_subject effect unsettled', async () => {
    const { db, updates } = fakeSettleDb();
    await settleAuthorityEffect(db, {
      ...settleBase,
      effectKind: 'membership-removed',
      result: { outcome: 'no_subject', feedEntries: [] },
    });
    // Only maskHeldAccount's account update ran; no settled_result or applied_count write.
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ status: 'blocked' });
  });

  it('settles no_subject for every other hold effect kind', async () => {
    for (const effectKind of [
      'revoke',
      'email',
      'credential-removal',
      'credential-reset',
      'workos-relink',
    ] as const) {
      const { db, updates } = fakeSettleDb();
      await settleAuthorityEffect(db, {
        ...settleBase,
        effectKind,
        result: { outcome: 'no_subject', feedEntries: [] },
      });
      expect(updates.some(values => 'settledResult' in values)).toBe(true);
      expect(updates.some(values => 'appliedCount' in values)).toBe(true);
    }
  });

  it('settles refused effects only for recovery-required and account-deleted errors', async () => {
    for (const error of ['credential_recovery_required', 'account_deleted'] as const) {
      const { db, updates } = fakeSettleDb();
      await settleAuthorityEffect(db, {
        ...settleBase,
        effectKind: 'credential-removal',
        result: { outcome: 'refused', error, feedEntries: [] },
      });
      expect(updates.some(values => 'settledResult' in values)).toBe(true);
    }
    const { db, updates } = fakeSettleDb();
    await settleAuthorityEffect(db, {
      ...settleBase,
      effectKind: 'credential-removal',
      result: { outcome: 'refused', error: 'reason_not_allowed', feedEntries: [] },
    });
    expect(updates).toHaveLength(1);
  });

  it('keeps a replayed held membership-removed receipt unsettled end to end', async () => {
    const ref = Buffer.alloc(8, 1);
    const updates: Record<string, unknown>[] = [];
    const replayDb = (operation: string) => {
      updates.length = 0;
      const planned = [
        {
          intentId: settleHold.intentId,
          subject: settleBase.subject,
          state: 'prepared',
          appliedCount: 0,
          position: 1,
          matches: true,
          settled: null,
        },
      ];
      const query = (rows: unknown[]) => {
        const q = {
          from: () => q,
          innerJoin: () => q,
          where: () => q,
          then: <T1 = unknown[], T2 = never>(
            onFulfilled?: ((value: unknown[]) => T1 | PromiseLike<T1>) | null,
            onRejected?: ((reason: unknown) => T2 | PromiseLike<T2>) | null
          ) => Promise.resolve(rows).then(onFulfilled, onRejected),
        };
        return q;
      };
      return {
        select(fields: Record<string, unknown>) {
          if ('intentId' in fields) return query(planned);
          if ('entries' in fields)
            return query([
              { operation, target: settleBase.subject, sourceVersion: '9', entries: [] },
            ]);
          return query([{ ref, recovery: false }]);
        },
        execute: async () => ({ rows: [] }),
        update: () => ({
          set: (values: Record<string, unknown>) => ({
            where: async () => {
              updates.push(values);
            },
          }),
        }),
      } as unknown as UtsDb;
    };

    const membershipTx = replayDb('membership_sync');
    const membershipEffect = await beginAuthorityEffect(membershipTx, {
      ...baseInput,
      operationId: settleBase.operationId,
      subject: settleBase.subject,
      kind: 'membership-removed',
    });
    expect(membershipEffect).toEqual({ kind: 'held', ...settleHold });
    const membershipReplay = await replayCredentialOperation(
      membershipTx,
      settleBase.operationId,
      'membership_sync',
      settleBase.subject,
      9,
      {
        effect: membershipEffect,
        effectKind: 'membership-removed',
        ref,
        filterBlocked: false,
      }
    );
    expect(membershipReplay).toEqual({ outcome: 'no_subject', feedEntries: [] });
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ status: 'blocked' });

    const removalTx = replayDb('credential_removal_sync');
    const removalEffect = await beginAuthorityEffect(removalTx, {
      ...baseInput,
      operationId: settleBase.operationId,
      subject: settleBase.subject,
      kind: 'credential-removal',
    });
    expect(removalEffect).toEqual({ kind: 'held', ...settleHold });
    const removalReplay = await replayCredentialOperation(
      removalTx,
      settleBase.operationId,
      'credential_removal_sync',
      settleBase.subject,
      9,
      {
        effect: removalEffect,
        effectKind: 'credential-removal',
        ref,
        filterBlocked: false,
      }
    );
    expect(removalReplay).toEqual({ outcome: 'already_applied', feedEntries: [] });
    expect(updates.some(values => 'settledResult' in values)).toBe(true);
    expect(updates.some(values => 'appliedCount' in values)).toBe(true);
  });
});

describe('beginAuthorityEffect unplanned hold fence', () => {
  it('fences both prepared and committed holds for web operations', async () => {
    for (const state of ['prepared', 'committed'] as const) {
      const { db } = fakeDb({ holds: [{ subject: 'user-1', state }] });
      await expect(beginAuthorityEffect(db, baseInput)).rejects.toMatchObject({
        failure: 'retryable',
        sqlState: '40001',
      });
    }
  });

  it('does not fence aborted holds or holds for other subjects', async () => {
    for (const holds of [
      [{ subject: 'user-1', state: 'aborted' as const }],
      [{ subject: 'user-2', state: 'prepared' as const }],
      [{ subject: 'user-2', state: 'committed' as const }],
    ]) {
      const { db } = fakeDb({ holds });
      await expect(beginAuthorityEffect(db, baseInput)).resolves.toEqual({ kind: 'unheld' });
    }
  });

  it('fences only prepared holds for sign-out, reconciliation, and non-web work', async () => {
    const inputs = [
      signOutInput,
      { ...signOutInput, body: { source_version: 0, reason: 'staff_signout' } },
      { ...baseInput, mirrorReconciliation: true },
      { ...baseInput, workload: 'import' },
    ];
    for (const input of inputs) {
      const prepared = fakeDb({ holds: [{ subject: 'user-1', state: 'prepared' }] });
      await expect(beginAuthorityEffect(prepared.db, input)).rejects.toMatchObject({
        sqlState: '40001',
      });
      for (const state of ['committed', 'aborted'] as const) {
        const other = fakeDb({ holds: [{ subject: 'user-1', state }] });
        await expect(beginAuthorityEffect(other.db, input)).resolves.toEqual({ kind: 'unheld' });
      }
    }
  });

  it('uses literal single-state predicates and UNION ALL for partial-index selection', async () => {
    const { db, statements } = fakeDb();

    await beginAuthorityEffect(db, baseInput);

    // First statement is the planned-effect lookup; the second is the hold fence.
    const fence = statements.slice(1);
    expect(fence).toHaveLength(1);
    expect(fence[0]?.sql).toContain(`"state" = 'prepared'`);
    expect(fence[0]?.sql).toContain('union all');
    expect(fence[0]?.sql).toContain(`"state" = 'committed'`);
    expect(fence[0]?.sql).not.toMatch(/"state"\s+in\s*\(/i);
    expect(fence[0]?.sql).toContain('"subject"');

    const preparedOnly = fakeDb();
    await beginAuthorityEffect(preparedOnly.db, signOutInput);
    expect(preparedOnly.statements).toHaveLength(2);
    expect(preparedOnly.statements[1]?.sql).toContain(`"state" = 'prepared'`);
    expect(preparedOnly.statements[1]?.sql).not.toContain('committed');
    expect(preparedOnly.statements[1]?.sql).not.toMatch(/"state"\s+in\s*\(/i);
  });
});
