import { drizzle } from 'drizzle-orm/node-postgres';
import { PgDialect } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { freshPasskeySql, readWebSessionWithAssertion } from '../../src/bff/session-queries';
import type { IdentityStore, UtsDb } from '../../src/db/client';
import { browserSessions } from '../../src/db/schema';
import { readStaffSession } from '../../src/keys/revoke-store';
import { browserSessionLivenessSql } from '../../src/subjects/predicates';

const dialect = new PgDialect();

/** Serialize SQL to text with parameter placeholders collapsed so fragments can be compared. */
function canonical(fragment: ReturnType<typeof sql>): string {
  return dialect.sqlToQuery(fragment).sql.replace(/\s+/g, ' ').replace(/\$\d+/g, '$');
}

/** The statement a call sends. The mock driver has no connection, so the send itself fails. */
async function statementOf(send: (db: UtsDb) => Promise<unknown>) {
  const statements: string[] = [];
  const db = drizzle.mock({ logger: { logQuery: query => statements.push(query) } });
  await send(db).catch(() => undefined);
  expect(statements).toHaveLength(1);
  return statements[0] ?? '';
}

const normalize = (text: string) => text.replace(/\s+/g, ' ').replace(/\$\d+/g, '$');

const livenessFragment = canonical(
  browserSessionLivenessSql({
    status: browserSessions.status,
    idleExpiresAt: browserSessions.idleExpiresAt,
    expiresAt: browserSessions.expiresAt,
    accountId: browserSessions.accountId,
    issuedAt: browserSessions.handleIssuedAt,
  })
);
const staffPasskeyFragment = canonical(
  freshPasskeySql(browserSessions.handleAmr, browserSessions.handleAuthTime)
);
const snapshotPasskeyFragment = canonical(
  freshPasskeySql(sql`bs.handle_amr`, sql`bs.handle_auth_time`)
);

describe('staff-session predicates', () => {
  it('readStaffSession reuses the canonical liveness and passkey helpers', async () => {
    const statements: string[] = [];
    const db = drizzle.mock({ logger: { logQuery: query => statements.push(query) } });
    const store = {
      drizzle: <T>(run: (db: UtsDb) => Promise<T>) => run(db),
    } as unknown as IdentityStore;
    await readStaffSession(
      store,
      '00000000-0000-4000-8000-000000000001',
      'kid-1',
      null,
      'staff:uts:keys.revoke-kid'
    ).catch(() => undefined);
    expect(statements).toHaveLength(1);
    const statement = normalize(statements[0] ?? '');
    expect(statement).toContain(normalize(livenessFragment));
    expect(statement).toContain(normalize(staffPasskeyFragment));
    expect(statement).toContain('"handle_step_up_purpose" = $) is true) is true');
  });

  it('readWebSessionWithAssertion reuses the canonical passkey helper', async () => {
    const statement = normalize(
      await statementOf(db =>
        readWebSessionWithAssertion(db, new Uint8Array(32), {
          jkt: new Uint8Array(32),
          jti: 'jti',
          expiresAt: new Date(0),
        })
      )
    );
    expect(statement).toContain(normalize(snapshotPasskeyFragment));
  });
});
