import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import type { IdentityStore } from '../../src/db/client';
import {
  accountActiveSql,
  preparedHoldAccountMaskSql,
  refreshGrantLiveSql,
} from '../../src/db/predicates';
import { accounts, deviceSessions, refreshGrants } from '../../src/db/schema';
import { widgetGrantStates } from '../../src/widget-grant-status';

const dialect = new PgDialect();

function compiled(query: SQL): string {
  return dialect.sqlToQuery(query).sql.replace(/\s+/g, ' ');
}

describe('authorization predicates', () => {
  it('defines refresh-grant liveness with active grant and device session and both deadlines', () => {
    const text = compiled(refreshGrantLiveSql(refreshGrants, deviceSessions));
    expect(text).toMatch(/refresh_grants"\."status" = 'active'/);
    expect(text).toMatch(/device_sessions"\."status" = 'active'/);
    expect(text).toMatch(/refresh_grants"\."expires_at" > now\(\)/);
    expect(text).toMatch(/refresh_grants"\."idle_expires_at" > now\(\)/);
  });

  it('defines account active standing and the prepared-hold mask only for active-origin holds', () => {
    expect(compiled(accountActiveSql(accounts.status))).toMatch(/accounts"\."status" = 'active'/);

    const mask = compiled(preparedHoldAccountMaskSql(accounts.status, accounts.id));
    expect(mask).toMatch(/accounts"\."status" = 'blocked'/);
    expect(mask).toContain('uts.authority_holds');
    expect(mask).toContain("h.state = 'prepared'");
    expect(mask).toContain("h.saved_status = 'active'");
  });

  it('widgetGrantStates builds its query from the shared predicates and preserves its mapping', async () => {
    const live = '11111111-1111-4111-8111-111111111111';
    const held = '22222222-2222-4222-8222-222222222222';
    const revoked = '33333333-3333-4333-8333-333333333333';
    const statements: { text: string; values: readonly unknown[] }[] = [];
    const store = {
      async rows(
        statement: { text: string; values: readonly unknown[] },
        _schema: unknown
      ): Promise<unknown[]> {
        statements.push(statement);
        return [
          { id: live, state: 'live' },
          { id: held, state: 'held' },
          { id: revoked, state: 'revoked' },
        ];
      },
    } as unknown as IdentityStore;

    await expect(widgetGrantStates(store, [live, held, revoked])).resolves.toEqual({
      revoked: [revoked],
      held: [held],
    });

    expect(statements).toHaveLength(1);
    const text = statements[0]!.text.replace(/\s+/g, ' ');
    expect(statements[0]!.values).toEqual([[live, held, revoked]]);
    expect(text).toContain('g.parent_grant_id IS NOT NULL');
    expect(text).toContain("g.status = 'active'");
    expect(text).toContain("d.status = 'active'");
    expect(text).toContain('g.expires_at > now()');
    expect(text).toContain('g.idle_expires_at > now()');
    expect(text).toContain("a.status = 'active'");
    expect(text).toContain("h.state = 'prepared'");
    expect(text).toContain("h.saved_status = 'active'");
  });
});
