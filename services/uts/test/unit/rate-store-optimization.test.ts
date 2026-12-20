import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import type { UtsDb } from '../../src/db/client';
import { chargeEmailCodeEntry, checkUserCode } from '../../src/signin/rate-store';

/**
 * Sign-in rate-limit helpers must read and lock the counter rows directly instead of paying
 * savepoint/rollback round trips or sequential per-table upserts on every entry.
 */

const dialect = new PgDialect();
const ACCOUNT = '11111111-1111-4111-8111-111111111111';

type Compiled = { sql: string; params: unknown[] };
type InsertCall = {
  values: Record<string, unknown>;
  conflict: { target?: unknown; set?: Record<string, unknown>; setWhere?: SQL };
};

type FixtureOptions = {
  execute?: (sql: string, params: unknown[], call: number) => unknown[];
  insert?: () => unknown[];
};

function fixture(options: FixtureOptions = {}) {
  const queries: Compiled[] = [];
  const inserts: InsertCall[] = [];
  const events: string[] = [];
  let executes = 0;

  const tx = {
    execute: async (query: SQL) => {
      const compiled = dialect.sqlToQuery(query);
      queries.push(compiled);
      events.push(`execute:${compiled.sql}`);
      const rows = options.execute?.(compiled.sql, compiled.params, ++executes) ?? [];
      return { rows, fields: [], rowCount: rows.length, command: 'SELECT' };
    },
    insert: () => {
      const call: InsertCall = { values: {}, conflict: {} };
      const builder = {
        values(values: Record<string, unknown>) {
          call.values = values;
          return builder;
        },
        onConflictDoUpdate(conflict: InsertCall['conflict']) {
          call.conflict = conflict;
          return builder;
        },
        returning() {
          inserts.push(call);
          events.push('insert');
          return Promise.resolve(options.insert?.() ?? []);
        },
      };
      return builder;
    },
  } as unknown as UtsDb;

  return { tx, queries, inserts, events };
}

describe('sign-in rate-limit statement consolidation', () => {
  it('checks a correct email-code entry with one read-only row-locking select', async () => {
    const { tx, queries, inserts, events } = fixture({
      execute: () => [{ allowed: true }],
    });

    await expect(chargeEmailCodeEntry(tx, '198.51.100.7', true)).resolves.toBe(true);

    expect(queries).toHaveLength(1);
    expect(inserts).toEqual([]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatch(/^execute:/);
    const [query] = queries;
    expect(query.sql).toMatch(/^\s*with failure as materialized/i);
    expect(query.sql).toMatch(/select failures, window_started_at/i);
    expect(query.sql).toMatch(/from uts\.network_email_code_failures/i);
    expect(query.sql).toMatch(/where client_network =/i);
    expect(query.sql).toMatch(/for share/i);
    expect(query.sql).toMatch(/coalesce/i);
    expect(query.sql).toContain('true');
    expect(query.sql).toMatch(/window_started_at <= now\(\) - interval '1 hour'/i);
    expect(query.sql).toMatch(/failures < \$\d+/i);
    expect(query.params).toContain('198.51.100.7');
    expect(query.params).toContain(30);
    expect(query.sql).not.toMatch(/savepoint|rollback|release/i);
    expect(query.sql).not.toMatch(/\b(insert|update|delete)\b/i);
  });

  it('refuses a correct email-code entry once the network window is at its cap', async () => {
    const { tx, queries, events } = fixture({ execute: () => [{ allowed: false }] });

    await expect(chargeEmailCodeEntry(tx, null, true)).resolves.toBe(false);

    expect(queries).toHaveLength(1);
    expect(events).toEqual([expect.stringMatching(/^execute:/)]);
    expect(queries[0].sql).toMatch(/for share/i);
    expect(queries[0].params).toContain('0.0.0.0/32');
    expect(queries[0].sql).not.toMatch(/savepoint|rollback|release/i);
  });

  it('keeps the single wrong-entry upsert and reports its cap', async () => {
    const { tx, queries, inserts } = fixture({ insert: () => [] });

    await expect(chargeEmailCodeEntry(tx, null, false)).resolves.toBe(false);

    expect(queries).toEqual([]);
    expect(inserts).toHaveLength(1);
    const [insert] = inserts;
    expect(insert.values).toMatchObject({ clientNetwork: '0.0.0.0/32', failures: 1 });
    expect(insert.conflict.setWhere).toBeDefined();
    const setWhere = dialect.sqlToQuery(insert.conflict.setWhere as SQL);
    expect(setWhere.sql).toMatch(/window_started_at"?\s*<=\s*now\(\) - interval '1 hour'/i);
    expect(setWhere.sql).toMatch(/failures"?\s*<\s*\$\d+/i);
    expect(setWhere.params).toContain(30);

    const allowed = fixture({ insert: () => [{ failures: 2 }] });
    await expect(chargeEmailCodeEntry(allowed.tx, '198.51.100.7', false)).resolves.toBe(true);
    expect(allowed.queries).toEqual([]);
    expect(allowed.inserts).toHaveLength(1);
  });

  it('refuses a capped user code in one locking check without lookup or writes', async () => {
    const { tx, queries, inserts, events } = fixture({ execute: () => [{ allowed: false }] });
    let lookups = 0;

    const result = await checkUserCode(tx, ACCOUNT, '203.0.113.10', async () => {
      lookups++;
      return [{ id: 'row-1' }];
    });

    expect(result).toEqual({ outcome: 'too_many_attempts' });
    expect(lookups).toBe(0);
    expect(queries).toHaveLength(1);
    expect(inserts).toEqual([]);
    expect(queries.length + lookups).toBe(1);
    expect(events).toEqual([expect.stringMatching(/^execute:/)]);
    const [check] = queries;
    expect(check.sql).toMatch(/with account_failure as materialized/i);
    expect(check.sql).toMatch(/with account_failure[\s\S]*network_failure as materialized/i);
    expect(check.sql.match(/for no key update/gi)).toHaveLength(2);
    expect(check.sql).toMatch(/where account_id =/i);
    expect(check.sql).toMatch(/where client_network =/i);
    expect(check.sql).toMatch(/window_started_at > now\(\) - interval '1 hour'/i);
    expect(check.sql).not.toMatch(/savepoint|rollback|release/i);
    expect(check.sql).not.toMatch(/\b(insert|delete)\b|do update/i);
    expect(check.params).toContain(ACCOUNT);
    expect(check.params).toContain(10);
    expect(check.params).toContain(30);
    const accountAt = check.sql.indexOf('account_user_code_failures');
    const networkAt = check.sql.indexOf('network_user_code_failures');
    expect(accountAt).toBeGreaterThanOrEqual(0);
    expect(networkAt).toBeGreaterThan(accountAt);
  });

  it('finds a user code after one lock check and one lookup without counter writes', async () => {
    const { tx, queries, inserts } = fixture({ execute: () => [{ allowed: true }] });
    let lookups = 0;

    const result = await checkUserCode(tx, ACCOUNT, '203.0.113.10', async () => {
      lookups++;
      return [{ id: 'row-1' }];
    });

    expect(result).toEqual({ outcome: 'found', row: { id: 'row-1' } });
    expect(lookups).toBe(1);
    expect(queries).toHaveLength(1);
    expect(inserts).toEqual([]);
    expect(queries.length + lookups).toBe(2);
    expect(queries[0].sql).not.toMatch(/savepoint|rollback|release|\binsert\b/i);
  });

  it('charges both counters in one consolidated statement on a miss', async () => {
    const { tx, queries, inserts } = fixture({
      execute: (_sql, _params, call) => (call === 1 ? [{ allowed: true }] : [{ charged: true }]),
    });
    let lookups = 0;

    const result = await checkUserCode(tx, ACCOUNT, '203.0.113.10', async () => {
      lookups++;
      return [];
    });

    expect(result).toEqual({ outcome: 'unknown_code' });
    expect(lookups).toBe(1);
    expect(queries).toHaveLength(2);
    expect(inserts).toEqual([]);
    expect(queries.length + lookups).toBe(3);
    const [check, miss] = queries;
    expect(check.sql).toMatch(/for no key update/i);
    expect(miss.sql).toMatch(/with account_failure as materialized/i);
    expect(miss.sql.match(/for no key update/gi)).toHaveLength(2);
    expect(miss.sql.match(/insert into uts\.account_user_code_failures/gi)).toHaveLength(1);
    expect(miss.sql.match(/insert into uts\.network_user_code_failures/gi)).toHaveLength(1);
    expect(miss.sql.match(/on conflict/gi)).toHaveLength(2);
    expect(miss.sql).toMatch(/from gate where allowed/i);
    expect(miss.sql).toMatch(/from account_charged/i);
    expect(miss.sql).toMatch(/window_started_at <= now\(\) - interval '1 hour'/i);
    expect(miss.sql).toMatch(/failures < \$\d+/i);
    expect(miss.params).toContain(10);
    expect(miss.params).toContain(30);
    expect(miss.sql).not.toMatch(/savepoint|rollback|release/i);
    const accountAt = miss.sql.indexOf('account_user_code_failures');
    const networkAt = miss.sql.indexOf('network_user_code_failures');
    expect(accountAt).toBeLessThan(networkAt);
  });

  it('reports too_many_attempts when the miss gate finds a cap was reached', async () => {
    const { tx, queries } = fixture({
      execute: (_sql, _params, call) => (call === 1 ? [{ allowed: true }] : [{ charged: false }]),
    });

    const result = await checkUserCode(tx, ACCOUNT, '203.0.113.10', async () => []);

    expect(result).toEqual({ outcome: 'too_many_attempts' });
    expect(queries).toHaveLength(2);
    expect(queries[1].sql.match(/insert into uts\./gi)).toHaveLength(2);
    expect(queries[1].sql).not.toMatch(/savepoint|rollback|release/i);
  });

  it('types the network key as inet for null and IPv6 client addresses', async () => {
    for (const ip of [null, '2001:db8:1:2::1'] as const) {
      const entry = fixture({ execute: () => [{ allowed: true }] });
      await expect(chargeEmailCodeEntry(entry.tx, ip, true)).resolves.toBe(true);
      const [query] = entry.queries;
      expect(query.sql).toContain('::inet');
      if (ip === null) {
        expect(query.params).toContain('0.0.0.0/32');
      } else {
        expect(query.params).toContain(ip);
        expect(query.sql).toMatch(/network\(set_masklen/i);
        expect(query.sql).toMatch(/::inet::inet/);
      }

      const miss = fixture({
        execute: (_sql, _params, call) => (call === 1 ? [{ allowed: true }] : [{ charged: true }]),
      });
      await expect(checkUserCode(miss.tx, ACCOUNT, ip, async () => [])).resolves.toEqual({
        outcome: 'unknown_code',
      });
      const missSql = miss.queries[1].sql;
      expect((missSql.match(/::inet/gi) ?? []).length).toBeGreaterThanOrEqual(2);
      expect(miss.queries[1].params).toContain(ip ?? '0.0.0.0/32');
    }
  });
});
