import type { AuthorityHoldAnswer, AuthorityHoldReference } from '@kilocode/uts-contracts';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IdentityStore, UtsDb } from '../../src/db/client';
import { authorityHoldEffects, authorityHolds } from '../../src/db/schema';
import { authorityHold } from '../../src/subjects/hold-store';

const mocks = vi.hoisted(() => ({
  maskHeldAccount: vi.fn(),
  restoreHeldAccount: vi.fn(),
  containCredentialRecovery: vi.fn(),
}));

vi.mock('../../src/subjects/held-effects', () => ({
  authorityEffectDigest: vi.fn(),
  maskHeldAccount: mocks.maskHeldAccount,
  restoreHeldAccount: mocks.restoreHeldAccount,
}));

vi.mock('../../src/subjects/credential-authority', () => ({
  containCredentialRecovery: mocks.containCredentialRecovery,
}));

const dialect = new PgDialect();
const SUBJECT = '11111111-1111-4111-8111-111111111111';
const INTENT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DIGEST = Buffer.alloc(32, 0xab).toString('hex');

function request(): AuthorityHoldReference {
  return { intent_id: INTENT, subject: SUBJECT, batch_digest: DIGEST };
}

function fixture() {
  const calls: string[] = [];
  const holdUpdates: Record<string, unknown>[] = [];

  mocks.maskHeldAccount.mockImplementation(async () => {
    calls.push('mask');
  });
  mocks.containCredentialRecovery.mockImplementation(async () => {
    calls.push('contain');
  });
  mocks.restoreHeldAccount.mockImplementation(async () => {
    calls.push('restore');
  });

  const tx = {
    async execute(query: SQL) {
      const text = dialect.sqlToQuery(query).sql.toLowerCase();
      if (text.includes('pg_advisory_xact_lock')) {
        calls.push('lock');
        return { rows: [] };
      }
      if (text.includes('credential_import_version')) {
        calls.push('recovery');
        return { rows: [{ required: true }] };
      }
      if (text.startsWith('insert')) {
        calls.push('audit');
        return { rows: [] };
      }
      throw new Error(`unexpected execute: ${text}`);
    },
    select() {
      let table: unknown;
      const builder = {
        from(value: unknown) {
          table = value;
          return builder;
        },
        where() {
          return builder;
        },
        then<TResult1 = unknown[], TResult2 = never>(
          onFulfilled?: ((value: unknown[]) => TResult1 | PromiseLike<TResult1>) | null,
          onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
        ): Promise<TResult1 | TResult2> {
          const rows =
            table === authorityHolds
              ? [
                  {
                    state: 'prepared',
                    count: 1,
                    status: 'active',
                    lastVersion: '2',
                    predecessorVersion: '1',
                    recoveryRequired: false,
                  },
                ]
              : [];
          calls.push(table === authorityHolds ? 'select-hold' : 'select');
          return Promise.resolve(rows).then(onFulfilled, onRejected);
        },
      };
      return builder;
    },
    update(table: unknown) {
      let values: Record<string, unknown> = {};
      const builder = {
        set(next: Record<string, unknown>) {
          values = next;
          return builder;
        },
        where() {
          if (table === authorityHolds) {
            holdUpdates.push(values);
            calls.push('update-hold');
          } else if (table === authorityHoldEffects) {
            calls.push('update-effects');
          } else {
            throw new Error('unexpected update');
          }
          return Promise.resolve({ rowCount: 1 });
        },
      };
      return builder;
    },
  } as unknown as UtsDb;

  const store = {
    async transaction<Result>(work: (db: UtsDb) => Promise<Result>): Promise<Result> {
      return await work(tx);
    },
  } as unknown as IdentityStore;

  return { store, calls, holdUpdates };
}

describe('authority hold recovery commit', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('masks the held account before and after the recovery writes', async () => {
    const { store, calls, holdUpdates } = fixture();

    const answer = await authorityHold(
      store,
      { environment: 'development', workload: 'web', action: 'commit', request: request() },
      false
    );

    expect(answer).toEqual({
      outcome: 'refused',
      error: 'credential_recovery_required',
    } satisfies AuthorityHoldAnswer);
    expect(calls).toEqual([
      'lock',
      'select-hold',
      'recovery',
      'mask',
      'contain',
      'mask',
      'update-hold',
      'update-effects',
      'audit',
    ]);
    expect(mocks.maskHeldAccount).toHaveBeenCalledTimes(2);
    expect(mocks.containCredentialRecovery).toHaveBeenCalledTimes(1);
    expect(mocks.restoreHeldAccount).not.toHaveBeenCalled();
    expect(holdUpdates.at(-1)).toMatchObject({
      state: 'committed',
      savedStatus: null,
      savedBlockedAt: null,
      recoveryRequired: true,
    });
  });
});
