import { describe, expect, it } from '@jest/globals';
import { GATEWAY_HEADER_VALUE_MAX_LENGTH } from '@kilocode/usage-contracts';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { USAGE_SESSION_MAX_LENGTH, resolveUsageSessionId } from './lookup-ids';
import { microdollarUsageV2CTEs } from './microdollar-usage-v2';

const dialect = new PgDialect();

type Result = { rows: { id: string | number }[] };

function fakeTx(results: Result[]) {
  const statements: string[] = [];
  let index = 0;
  const tx = {
    execute: async (query: SQL) => {
      const { sql } = dialect.sqlToQuery(query);
      statements.push(sql.replace(/\s+/g, ' ').trim());
      const result = results[index++];
      if (!result) throw new Error('unexpected statement');
      return result;
    },
  } as unknown as Parameters<typeof resolveUsageSessionId>[0];
  return { statements, tx };
}

describe('resolveUsageSessionId', () => {
  it('returns an existing session id without inserting', async () => {
    const { tx, statements } = fakeTx([{ rows: [{ id: '42' }] }]);
    expect(await resolveUsageSessionId(tx, 'session-1')).toBe(42);
    expect(statements).toHaveLength(1);
    expect(statements[0]).toContain('SELECT session_numeric_id');
  });

  it('inserts a new session without requiring UPDATE privilege', async () => {
    const { tx, statements } = fakeTx([{ rows: [] }, { rows: [{ id: 7 }] }]);
    expect(await resolveUsageSessionId(tx, 'session-1')).toBe(7);
    expect(statements).toHaveLength(2);
    expect(statements[1]).toContain('ON CONFLICT (session_id) DO NOTHING');
    expect(statements[1]).not.toContain('DO UPDATE');
  });

  it('reads the id of a row inserted by a concurrent transaction', async () => {
    const { tx, statements } = fakeTx([{ rows: [] }, { rows: [] }, { rows: [{ id: '9' }] }]);
    expect(await resolveUsageSessionId(tx, 'session-1')).toBe(9);
    expect(statements).toHaveLength(3);
  });

  it('retries the insert when a conflicting row is deleted before the re-read', async () => {
    const { tx, statements } = fakeTx([
      { rows: [] },
      { rows: [] },
      { rows: [] },
      { rows: [{ id: 11 }] },
    ]);
    expect(await resolveUsageSessionId(tx, 'session-1')).toBe(11);
    expect(statements).toHaveLength(4);
  });

  it('throws when the session cannot be resolved after a persistent conflict', async () => {
    const { tx, statements } = fakeTx([{ rows: [] }, { rows: [] }, { rows: [] }, { rows: [] }]);
    await expect(resolveUsageSessionId(tx, 'session-1')).rejects.toThrow(
      'usage_session lookup resolution failed'
    );
    expect(statements).toHaveLength(4);
  });
});

describe('usage session length cap', () => {
  it('derives the session cap from the shared gateway header limit', () => {
    expect(USAGE_SESSION_MAX_LENGTH).toBe(GATEWAY_HEADER_VALUE_MAX_LENGTH);
  });

  it('binds the session cap in every headerKey truncation', () => {
    const { sql: query, params } = dialect.sqlToQuery(microdollarUsageV2CTEs);
    const matches = [...query.matchAll(/nullif\(left\([^,]+, (\$\d+)\)/g)];
    expect(matches).toHaveLength(6);
    for (const [, placeholder] of matches) {
      const index = Number(placeholder.slice(1)) - 1;
      expect(params[index]).toBe(USAGE_SESSION_MAX_LENGTH);
    }
  });
});
