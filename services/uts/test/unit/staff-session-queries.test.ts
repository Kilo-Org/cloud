import { UTS_BROWSER_STAFF_STEP_UP_MAX_AGE_SECONDS } from '@kilocode/uts-contracts';
import { sql, type SQLWrapper } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  browserAccountActiveSql,
  browserSessionFreshPasskeySql,
  browserSessionLiveSql,
} from '../../src/bff/session-queries';
import { IdentityStore } from '../../src/db/client';
import { readStaffSession } from '../../src/keys/revoke-store';
import type { StaffStepUpPurpose } from '../../src/signin/passkey/step-up-purpose';

const ACCOUNT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SESSION = '11111111-1111-4111-8111-111111111111';
const KID = 'kid-staff-session-test';
const PURPOSE: StaffStepUpPurpose = 'staff:uts:keys.revoke-kid';

type Query = { text: string; values: readonly unknown[] };

const dialect = new PgDialect();

function normalize(text: string): string {
  return text.replace(/\$\d+/g, '$').replace(/\s+/g, ' ').trim();
}

function compiledFragment(fragment: SQLWrapper): string {
  return normalize(dialect.sqlToQuery(sql`${fragment}`).sql);
}

function fakeClient(row: Record<string, unknown>) {
  const queries: Query[] = [];
  const client = {
    async query(
      config: string | { text?: string; values?: readonly unknown[]; rowMode?: string },
      params?: readonly unknown[]
    ) {
      const text = typeof config === 'string' ? config : (config.text ?? '');
      const values = typeof config === 'string' ? (params ?? []) : (config.values ?? params ?? []);
      const arrayMode = typeof config !== 'string' && config.rowMode === 'array';
      queries.push({ text, values });
      const rows = arrayMode ? [Object.values(row)] : [row];
      return { rows, fields: [], command: 'SELECT', rowCount: rows.length, oid: 0 };
    },
  };
  return { client: client as unknown as pg.Client, queries };
}

describe('staff session read predicates', () => {
  it('embeds the shared browser-session predicates over the bs and a aliases', async () => {
    const row = {
      accountId: ACCOUNT,
      ssoConnectionId: null,
      ssoOrganizationId: null,
      stepUpSatisfied: true,
    };
    const { client, queries } = fakeClient(row);
    const store = new IdentityStore(client);

    await expect(readStaffSession(store, SESSION, KID, null, PURPOSE)).resolves.toEqual(row);

    expect(queries).toHaveLength(1);
    const query = queries[0];
    expect(query).toBeDefined();
    const normalized = normalize(query!.text);
    expect(normalized).toContain(compiledFragment(browserSessionLiveSql));
    expect(normalized).toContain(compiledFragment(browserAccountActiveSql));
    expect(normalized).toContain(compiledFragment(browserSessionFreshPasskeySql));
    expect(normalized).toContain('"bs"."handle_step_up_purpose" = $');
    expect(normalized).toContain('is true as "step_up_satisfied"');
    expect(normalized).toMatch(/browser_sessions"\s+(?:as\s+)?"bs"/i);
    expect(normalized).toMatch(/accounts"\s+(?:as\s+)?"a"/i);
    expect(query!.values).toEqual(
      expect.arrayContaining([UTS_BROWSER_STAFF_STEP_UP_MAX_AGE_SECONDS, PURPOSE, SESSION, KID])
    );
    expect(query!.values.filter(value => value === KID)).toHaveLength(2);
  });
});
