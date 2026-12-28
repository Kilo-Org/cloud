import { drizzle } from 'drizzle-orm/node-postgres';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { ROW_MAINTENANCE_BATCH, errorFields } from '../../src/audit/maintenance';
import { ROW_MAINTENANCE_KINDS, maintainRows } from '../../src/audit/outbox';
import { ROW_MAINTENANCE_BATCH as CANONICAL_BATCH } from '../../src/audit/row-maintenance';
import { IdentityStoreError, type IdentityStore, type UtsDb } from '../../src/db/client';

describe('row-maintenance contract', () => {
  it('derives the cron step list from the handler map in the stable order', () => {
    expect(ROW_MAINTENANCE_KINDS).toEqual([
      'oauth_rows',
      'sign_in_rows',
      'provider_sign_in_rows',
      'subject_operation_rows',
      'attestation_rows',
      'third_party_client_rows',
      'runtime_delegations',
      'bot_runtime_delegations',
      'workspace_grants',
    ]);
  });

  it('re-exports the single batch constant used by the deleters', () => {
    expect(ROW_MAINTENANCE_BATCH).toBe(CANONICAL_BATCH);
  });

  it('evicts expired sidebar grants and preserves their tombstones in one atomic statement', async () => {
    const queries: { text: string; values: unknown[] }[] = [];
    const client = {
      query: async (config: string | { text: string; values?: unknown[] }, params?: unknown[]) => {
        const text = typeof config === 'string' ? config : config.text;
        const values = params ?? (typeof config === 'string' ? [] : (config.values ?? []));
        queries.push({ text, values });
        if (/pg_try_advisory_xact_lock/i.test(text))
          return {
            rows: [{ id: 'a' }, { id: 'b' }],
            fields: [],
            command: 'SELECT',
            rowCount: 2,
            oid: 0,
          };
        if (/select id from uts\.workspace_sidebar_grants/i.test(text))
          return {
            rows: [{ id: 'b' }, { id: 'a' }],
            fields: [],
            command: 'SELECT',
            rowCount: 2,
            oid: 0,
          };
        return { rows: [], fields: [], command: 'DELETE', rowCount: 2, oid: 0 };
      },
    };
    const db = drizzle({ client: client as unknown as pg.Client }) as unknown as UtsDb;
    const store = {
      async transaction<Result>(work: (tx: UtsDb) => PromiseLike<Result>): Promise<Result> {
        return work(db);
      },
    } as unknown as IdentityStore;

    const steps = await maintainRows(store, 'workspace_grants');

    expect(steps).toEqual([
      { kind: 'worktree_runtime_grants', deleted: 2 },
      { kind: 'workspace_sidebar_grants', deleted: 2 },
    ]);
    expect(queries).toHaveLength(4);
    const [worktree, candidates, locks, sidebar] = queries;
    expect(worktree?.text).toMatch(/delete from uts\.worktree_runtime_grants/i);
    expect(candidates?.text).toMatch(/select id from uts\.workspace_sidebar_grants/i);
    expect(candidates?.text).toMatch(/order by expires_at/i);
    expect(locks?.text).toMatch(/pg_try_advisory_xact_lock/i);
    expect(locks?.text).toMatch(/workspace_sidebar_grant:/i);
    expect(locks?.text).toMatch(/unnest\(\$\d+::uuid\[\]\)/i);
    expect(locks?.values).toEqual([['a', 'b']]);
    expect(sidebar?.text).toMatch(/with expired as/i);
    expect(sidebar?.text).toMatch(/insert into uts\.workspace_sidebar_grant_revocations/i);
    expect(sidebar?.text).toMatch(/select id, parent_binding from expired/i);
    expect(sidebar?.text).toMatch(/where ended_at is not null/i);
    expect(sidebar?.text).toMatch(/on conflict \(id\) do nothing/i);
    expect(sidebar?.text).toMatch(
      /delete from uts\.workspace_sidebar_grants as grant_row\s+using expired/i
    );
    expect(sidebar?.text).toMatch(/for update skip locked/i);
    expect(sidebar?.text).toMatch(/id = any\(\$\d+::uuid\[\]\)/i);
    expect(sidebar?.values).toEqual(expect.arrayContaining([['a', 'b']]));
    const expiryGuard =
      /expires_at <= now\(\) and \([\s\S]*?parent_binding -> 'deadline'[\s\S]*?<= now\(\)/i;
    expect(candidates?.text).toMatch(expiryGuard);
    expect(sidebar?.text).toMatch(expiryGuard);
  });
});

describe('maintenance errorFields', () => {
  it('keeps the connection system code beside the SQLSTATE details', () => {
    const error = new IdentityStoreError('retryable', {
      sqlState: undefined,
      constraint: undefined,
      table: undefined,
      systemCode: 'ETIMEDOUT',
    });
    expect(errorFields(error)).toEqual({
      error: 'IdentityStoreError',
      failure: 'retryable',
      sqlState: undefined,
      constraint: undefined,
      table: undefined,
      systemCode: 'ETIMEDOUT',
    });
  });
});
