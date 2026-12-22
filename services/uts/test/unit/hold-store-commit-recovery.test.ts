import type { AuthorityHoldReference } from '@kilocode/uts-contracts';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IdentityStore, UtsDb } from '../../src/db/client';
import { authorityHoldEffects, authorityHolds } from '../../src/db/schema';
import { authorityHold } from '../../src/subjects/hold-store';

const mocked = vi.hoisted(() => ({ contain: vi.fn() }));

vi.mock('../../src/subjects/credential-authority', () => ({
  containCredentialRecovery: mocked.contain,
}));

const dialect = new PgDialect();
const SUBJECT = '11111111-1111-4111-8111-111111111111';
const INTENT = '22222222-2222-4222-8222-222222222222';
const DIGEST = Buffer.alloc(32, 0xab);

type HeldRow = {
  state: string;
  count: number;
  status: string | null;
  lastVersion: string;
  predecessorVersion: string;
};

type UpdateCall = { table: unknown; values: Record<string, unknown> };

function reference(): AuthorityHoldReference {
  return {
    intent_id: INTENT,
    subject: SUBJECT,
    batch_digest: DIGEST.toString('hex'),
  };
}

function fixture(required: boolean) {
  const events: string[] = [];
  const updates: UpdateCall[] = [];
  const executed: { sql: string; params: unknown[] }[] = [];
  let recoveryResolved = false;
  const held: HeldRow = {
    state: 'prepared',
    count: 1,
    status: 'active',
    lastVersion: '2',
    predecessorVersion: '1',
  };

  const tx = {
    async execute(query: SQL) {
      const rendered = dialect.sqlToQuery(query);
      const text = rendered.sql;
      const lower = text.trim().toLowerCase();
      executed.push({ sql: text, params: rendered.params });
      if (lower.includes('pg_advisory_xact_lock')) {
        events.push('lock');
        return { rows: [] };
      }
      if (lower.startsWith('select') && text.includes('recovery_required')) {
        events.push('recovery-resolution-check');
        return { rows: [{ recovery_required: recoveryResolved }] };
      }
      if (lower.startsWith('select') && text.includes('credential_import_version')) {
        events.push('recovery-check');
        return { rows: [{ required }] };
      }
      if (lower.startsWith('update')) {
        events.push('execute-update');
        return { rowCount: 1, rows: [] };
      }
      if (lower.startsWith('insert')) {
        events.push('audit');
        if (
          rendered.params.some(
            param =>
              typeof param === 'string' &&
              param.includes('recoveryRequired') &&
              param.includes('"recoveryRequired":true')
          )
        ) {
          recoveryResolved = true;
        }
        return { rows: [] };
      }
      throw new Error(`unexpected execute: ${text}`);
    },
    select() {
      events.push('select-hold');
      const builder = {
        from() {
          return builder;
        },
        where() {
          return Promise.resolve([held]);
        },
      };
      return builder;
    },
    update(table: unknown) {
      const call: UpdateCall = { table, values: {} };
      const builder = {
        set(values: Record<string, unknown>) {
          call.values = values;
          updates.push(call);
          events.push(table === authorityHolds ? 'update-hold' : 'update-effects');
          if (table === authorityHolds && typeof values.state === 'string') {
            held.state = values.state;
          }
          return builder;
        },
        where() {
          return Promise.resolve({ rowCount: 1 });
        },
      };
      return builder;
    },
  } as unknown as UtsDb;

  const store = {
    transaction: async <T>(work: (db: UtsDb) => Promise<T>) => await work(tx),
  } as unknown as IdentityStore;

  return { store, events, updates, executed };
}

function commit(store: IdentityStore) {
  return authorityHold(
    store,
    {
      environment: 'development',
      workload: 'web',
      action: 'commit',
      request: reference(),
    },
    false
  );
}

describe('authority hold commit credential recovery', () => {
  beforeEach(() => {
    mocked.contain.mockReset();
  });

  it('quarantines the account and resolves the hold before refusing for recovery', async () => {
    const { store, events, updates, executed } = fixture(true);
    mocked.contain.mockImplementation(async () => {
      events.push('quarantine');
    });

    await expect(commit(store)).resolves.toEqual({
      outcome: 'refused',
      error: 'credential_recovery_required',
    });

    expect(mocked.contain).toHaveBeenCalledOnce();
    expect(events.indexOf('quarantine')).toBeLessThan(events.indexOf('update-hold'));

    const holdUpdate = updates.find(call => call.table === authorityHolds);
    expect(holdUpdate?.values).toMatchObject({
      state: 'committed',
      savedStatus: null,
      savedBlockedAt: null,
    });
    const effectsUpdate = updates.find(call => call.table === authorityHoldEffects);
    expect(effectsUpdate).toBeDefined();

    const audit = executed.find(entry => entry.sql.toLowerCase().includes('audit_events'));
    expect(audit).toBeDefined();
    const event = audit?.params.find(
      param => typeof param === 'string' && param.includes('recoveryRequired')
    );
    expect(event).toBeDefined();
    expect(JSON.parse(event as string)).toMatchObject({
      data: { attributes: { recoveryRequired: true } },
    });
  });

  it('still refuses a retried commit after the recovery quarantine resolved the hold', async () => {
    const { store, updates } = fixture(true);
    mocked.contain.mockResolvedValue(undefined);

    await expect(commit(store)).resolves.toEqual({
      outcome: 'refused',
      error: 'credential_recovery_required',
    });
    await expect(commit(store)).resolves.toEqual({
      outcome: 'refused',
      error: 'credential_recovery_required',
    });

    expect(updates.filter(call => call.table === authorityHolds)).toHaveLength(1);
  });

  it('commits without quarantining when a remaining credential keeps the account usable', async () => {
    const { store, updates } = fixture(false);

    await expect(commit(store)).resolves.toEqual({
      outcome: 'committed',
      intent_id: INTENT,
      batch_digest: DIGEST.toString('hex'),
      applied_count: 1,
    });

    expect(mocked.contain).not.toHaveBeenCalled();
    const holdUpdate = updates.find(call => call.table === authorityHolds);
    expect(holdUpdate?.values).toMatchObject({
      state: 'committed',
      savedStatus: null,
      savedBlockedAt: null,
    });
  });
});
