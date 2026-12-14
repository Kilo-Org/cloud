import { drizzle } from 'drizzle-orm/node-postgres';
import { describe, expect, it } from 'vitest';
import { currentHandleSession } from '../../src/bff/session-exchange';
import {
  type BrowserSessionProjection,
  readWebSessionWithAssertion,
  webSessionState,
} from '../../src/bff/session-queries';
import type { UtsDb } from '../../src/db/client';

/** The `BrowserSessionProjection` columns, as SQL names. */
const PROJECTED = [
  'id',
  'account_id',
  'idle_expires_at',
  'expires_at',
  'revoked_at',
  'revoke_reason',
  'handle_issued_at',
  'handle_auth_time',
  'handle_amr',
  'sso_connection_id',
  'sso_organization_id',
  'handle_step_up_purpose',
];
/** Columns the snapshot's consumers never read, so no snapshot statement may name them. */
const UNPROJECTED = ['token_hash', 'user_agent', 'client_ip', 'created_at'];

/**
 * The statement a snapshot sends. The mock driver has no connection: Drizzle logs the statement,
 * then the send itself fails, which the caller ignores.
 */
async function statementOf(send: (db: UtsDb) => Promise<unknown>) {
  const statements: string[] = [];
  const db = drizzle.mock({ logger: { logQuery: query => statements.push(query) } });
  await send(db).catch(() => undefined);
  expect(statements).toHaveLength(1);
  return statements[0] ?? '';
}

describe('browser-session snapshot SQL', () => {
  it('the assertion snapshot selects exactly the projected session columns', async () => {
    const statement = await statementOf(db =>
      readWebSessionWithAssertion(db, new Uint8Array(32), {
        jkt: new Uint8Array(32),
        jti: 'jti',
        expiresAt: new Date(0),
      })
    );
    const selectList = statement.slice(
      statement.indexOf('WITH state AS ('),
      statement.indexOf("(bs.status = 'active'")
    );
    expect([...selectList.matchAll(/\bbs\.([a-z_]+)/g)].map(match => match[1]).sort()).toEqual(
      [...PROJECTED].sort()
    );
    expect(selectList).not.toContain('*');
    for (const column of UNPROJECTED) expect(statement).not.toContain(column);
  });

  it('the plain snapshot selects the projected session columns and no others', async () => {
    const statement = await statementOf(db => webSessionState(db, new Uint8Array(32)));
    for (const column of PROJECTED) expect(statement).toContain(`"session_row"."${column}"`);
    for (const column of UNPROJECTED) expect(statement).not.toContain(`"${column}"`);
  });
});

/**
 * The narrowed browser-session projection (src/bff/session-queries.ts): the read path's
 * `currentHandleSession` builds the WebSession from only the projected columns, so a row
 * carrying exactly those fields (the SQL projection's output) parses unchanged.
 */
describe('browser-session projection', () => {
  it('builds the handle session from only the projected columns', () => {
    const row: BrowserSessionProjection = {
      id: '0190f6c2-0000-7000-8000-000000000001',
      accountId: 'oauth/test-user',
      idleExpiresAt: '2026-12-20T00:00:00.000Z',
      expiresAt: '2027-01-01T00:00:00.000Z',
      revokedAt: null,
      revokeReason: null,
      handleIssuedAt: '2026-12-13T00:00:00.000Z',
      handleAuthTime: '2026-12-13T00:00:00.000Z',
      handleAmr: ['passkey'],
      ssoConnectionId: null,
      ssoOrganizationId: null,
      handleStepUpPurpose: null,
    };
    expect(currentHandleSession(row)).toEqual({
      sessionId: row.id,
      subject: 'oauth/test-user',
      authTime: new Date('2026-12-13T00:00:00.000Z'),
      amr: ['passkey'],
      sso: null,
      issuedAt: new Date('2026-12-13T00:00:00.000Z'),
      idleExpiresAt: new Date('2026-12-20T00:00:00.000Z'),
      expiresAt: new Date('2027-01-01T00:00:00.000Z'),
    });
  });

  it('carries the SSO proof from the projected columns', () => {
    const row: BrowserSessionProjection = {
      id: '0190f6c2-0000-7000-8000-000000000002',
      accountId: 'oauth/test-user',
      idleExpiresAt: '2026-12-20T00:00:00.000Z',
      expiresAt: '2027-01-01T00:00:00.000Z',
      revokedAt: null,
      revokeReason: null,
      handleIssuedAt: '2026-12-13T00:00:00.000Z',
      handleAuthTime: '2026-12-13T00:00:00.000Z',
      handleAmr: ['sso'],
      ssoConnectionId: 'conn-1',
      ssoOrganizationId: 'org-1',
      handleStepUpPurpose: 'staff',
    };
    expect(currentHandleSession(row).sso).toEqual({
      connection: 'conn-1',
      organization: 'org-1',
    });
  });
});
