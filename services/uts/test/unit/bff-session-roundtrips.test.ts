import { KILO_WEB_CLIENT_ID } from '@kilocode/uts-contracts';
import { getTableName, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import type { UtsDb } from '../../src/db/client';
import { readIssuerBrowserSession } from '../../src/bff/issuer-session';
import { exchangeWebCode } from '../../src/bff/session-exchange';
import {
  classifyBrowserSession,
  lockWebSessionForWriteWithAssertion,
  type BrowserSessionProjection,
  type BrowserSessionState,
} from '../../src/bff/session-queries';
import type { WebCodeInput } from '../../src/bff/store';

const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ACCOUNT = '22222222-2222-4222-8222-222222222222';
const SESSION = '11111111-1111-4111-8111-111111111111';
const REDIRECT = 'https://example.test/callback';
const CHALLENGE = 'challenge';
const TOKEN_HASH = new Uint8Array(32).fill(1);
const HANDLE_HASH = new Uint8Array(32).fill(2);
const ASSERTION = {
  jkt: new Uint8Array(32).fill(3),
  jti: 'jti-bff-session-roundtrips',
  expiresAt: new Date('2026-01-01T00:10:00.000Z'),
};
const AT = '2026-01-01T00:05:00.000Z';

const projection: BrowserSessionProjection = {
  id: SESSION,
  accountId: ACCOUNT,
  idleExpiresAt: '2026-01-15T00:05:00.000Z',
  expiresAt: '2026-01-31T00:05:00.000Z',
  revokedAt: null,
  revokeReason: null,
  handleIssuedAt: '2026-01-01T00:00:02.000Z',
  handleAuthTime: '2026-01-01T00:00:02.000Z',
  handleAmr: ['passkey'],
  ssoConnectionId: null,
  ssoOrganizationId: null,
  handleStepUpPurpose: null,
};

type Call = {
  kind: 'select' | 'insert' | 'execute';
  tables: string[];
  text: string;
  projection: string;
  lock: string;
  params: readonly unknown[];
};

const dialect = new PgDialect();

function sqlText(value: unknown): string {
  if (value === null || typeof value !== 'object') return '';
  if (Array.isArray(value)) return value.map(sqlText).join(' ');
  if ('getSQL' in value || 'queryChunks' in value) {
    try {
      return dialect.sqlToQuery(sql`${value as SQLWrapper}`).sql;
    } catch {
      return '';
    }
  }
  return Object.values(value).map(sqlText).join(' ');
}

function sqlParams(value: unknown): unknown[] {
  if (value === null || typeof value !== 'object') return [];
  if (Array.isArray(value)) return value.flatMap(sqlParams);
  if ('getSQL' in value || 'queryChunks' in value) {
    try {
      return [...dialect.sqlToQuery(sql`${value as SQLWrapper}`).params];
    } catch {
      return [];
    }
  }
  return Object.values(value).flatMap(sqlParams);
}

function fakeTx(respond: (call: Call) => unknown) {
  const calls: Call[] = [];
  const record = (call: Call) => {
    calls.push(call);
    return call;
  };
  const select = (fields: unknown) => {
    const tables: string[] = [];
    let text = '';
    let lock = '';
    const builder = {
      from(table: unknown) {
        tables.push(String(getTableName(table as never)));
        return builder;
      },
      innerJoin(table: unknown) {
        tables.push(String(getTableName(table as never)));
        return builder;
      },
      where(condition: SQL) {
        text = dialect.sqlToQuery(condition).sql;
        return builder;
      },
      for(mode: string, options?: { of?: unknown }) {
        const of = options?.of;
        const list = Array.isArray(of) ? of : of ? [of] : [];
        lock = `for ${mode} of ${list.map(t => String(getTableName(t as never))).join(',')}`;
        return builder;
      },
      then(onFulfilled?: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) {
        const call = record({
          kind: 'select',
          tables,
          text,
          projection: sqlText(fields),
          lock,
          params: sqlParams(fields),
        });
        return Promise.resolve(respond(call) ?? []).then(onFulfilled, onRejected);
      },
    };
    return builder;
  };
  const insert = (table: unknown) => {
    const name = String(getTableName(table as never));
    const builder = {
      values() {
        return builder;
      },
      onConflictDoNothing() {
        return builder;
      },
      returning() {
        return builder;
      },
      then(onFulfilled?: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) {
        const call = record({
          kind: 'insert',
          tables: [name],
          text: name,
          projection: '',
          lock: '',
          params: [],
        });
        return Promise.resolve(respond(call) ?? []).then(onFulfilled, onRejected);
      },
    };
    return builder;
  };
  const execute = async (query: SQL) => {
    const compiled = dialect.sqlToQuery(query);
    const call = record({
      kind: 'execute',
      tables: [],
      text: compiled.sql,
      projection: '',
      lock: '',
      params: compiled.params,
    });
    return (respond(call) ?? { rows: [], rowCount: 0 }) as never;
  };
  return { tx: { select, insert, execute } as unknown as UtsDb, calls };
}

const selectedIssuerRow = {
  fenced: false,
  session_id: SESSION,
  account_id: ACCOUNT,
  primary_email: 'user@example.test',
  auth_time: '2026-01-01T00:00:01.000Z',
  proven_auth_time: null,
  amr: ['oauth'],
  sso_connection_id: null,
  sso_organization_id: null,
  refresh: false,
  has_handle: true,
};

describe('selected-organization issuer browser-session read', () => {
  it('takes the shared lock with the lookup and combines fence and snapshot in two statements', async () => {
    let selects = 0;
    const { tx, calls } = fakeTx(call => {
      if (call.kind === 'select') {
        selects++;
        if (selects === 1) return [{ subject: ACCOUNT, locked: true }];
        return [
          {
            sessionId: SESSION,
            accountId: ACCOUNT,
            primaryEmail: 'user@example.test',
            authTime: '2026-01-01T00:00:01.000Z',
            amr: ['oauth'],
            ssoConnectionId: null,
            ssoOrganizationId: null,
            refresh: false,
            hasHandle: true,
          },
        ];
      }
      if (call.text.includes('session_id')) return { rows: [selectedIssuerRow], rowCount: 1 };
      if (call.text.includes('pg_try_advisory_xact_lock_shared'))
        return { rows: [{ locked: true }] };
      if (call.text.includes('AS fenced')) return { rows: [{ fenced: false }] };
      return { rows: [selectedIssuerRow], rowCount: 1 };
    });

    const session = await readIssuerBrowserSession(
      tx,
      TOKEN_HASH,
      { organizationId: ORG, requireSso: false },
      null,
      { renew: false }
    );

    expect(session).toMatchObject({ sessionId: SESSION, accountId: ACCOUNT });
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ kind: 'select' });
    expect(calls[0]?.projection).toContain('pg_try_advisory_xact_lock_shared');
    expect(calls[1]).toMatchObject({ kind: 'execute' });
    expect(calls[1]?.text).toContain('authority_holds');
    expect(calls[1]?.text).toContain('browser_sessions');
    expect(calls[1]?.text).toMatch(/\)\s+and uts\.accounts\.status = 'active'/);
  });

  it('refuses a contended shared lock without reading holds or accounts', async () => {
    const { tx, calls } = fakeTx(call => {
      if (call.kind === 'select') return [{ subject: ACCOUNT, locked: false }];
      return { rows: [{ locked: false }] };
    });

    await expect(
      readIssuerBrowserSession(tx, TOKEN_HASH, { organizationId: ORG, requireSso: false }, null, {
        renew: false,
      })
    ).rejects.toMatchObject({ name: 'IdentityStoreError', failure: 'retryable' });
    expect(calls).toHaveLength(1);
    expect(calls.some(call => call.text.includes('authority_holds'))).toBe(false);
  });

  it('still answers retryable for a prepared hold when the account snapshot is blocked', async () => {
    const { tx, calls } = fakeTx(call => {
      if (call.kind === 'select') return [{ subject: ACCOUNT, locked: true }];
      if (call.text.includes('authority_holds')) {
        return {
          rows: [
            {
              fenced: true,
              session_id: null,
              account_id: null,
              primary_email: null,
              auth_time: null,
              amr: null,
              sso_connection_id: null,
              sso_organization_id: null,
              refresh: null,
              has_handle: null,
            },
          ],
          rowCount: 1,
        };
      }
      return { rows: [{ locked: true }] };
    });

    await expect(
      readIssuerBrowserSession(tx, TOKEN_HASH, { organizationId: ORG, requireSso: false }, null, {
        renew: false,
      })
    ).rejects.toMatchObject({ name: 'IdentityStoreError', failure: 'retryable' });
    expect(calls).toHaveLength(2);
    expect(calls[1]?.text).toContain('authority_holds');
  });
});

describe('plain issuer browser-session read', () => {
  it('derives refresh staleness from the shared touch interval', async () => {
    const { tx, calls } = fakeTx(call => {
      if (call.kind === 'select') {
        return [
          {
            sessionId: SESSION,
            accountId: ACCOUNT,
            primaryEmail: 'user@example.test',
            authTime: '2026-01-01T00:00:01.000Z',
            provenAuthTime: null,
            amr: ['oauth'],
            ssoConnectionId: null,
            ssoOrganizationId: null,
            refresh: false,
            hasHandle: true,
          },
        ];
      }
      return { rows: [], rowCount: 0 };
    });

    const session = await readIssuerBrowserSession(tx, TOKEN_HASH, undefined, null, {
      renew: false,
    });

    expect(session).toMatchObject({ sessionId: SESSION, accountId: ACCOUNT });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.projection).toContain('make_interval(secs => $1)');
    expect(calls[0]?.projection).not.toContain("interval '5 minutes'");
    expect(calls[0]?.params).toContain(300);
  });
});

const codeInput: WebCodeInput = {
  environment: 'development',
  codeHash: new Uint8Array(32).fill(4),
  clientId: KILO_WEB_CLIENT_ID,
  redirectUri: REDIRECT,
  codeChallenge: CHALLENGE,
  assertion: ASSERTION,
  handleHash: HANDLE_HASH,
  scopes: null,
  resources: null,
};

const codeRow = {
  accountId: ACCOUNT,
  browserSessionId: SESSION,
  clientId: KILO_WEB_CLIENT_ID,
  clientKind: 'first_party',
  redirectUri: REDIRECT,
  codeChallenge: CHALLENGE,
  scopes: ['uts:browser-session.read'],
  orgId: null,
  authTime: '2026-01-01T00:00:01.000Z',
  createdAt: '2026-01-01T00:00:02.000Z',
  expiresAt: '2026-01-01T00:10:00.000Z',
  status: 'consumed',
  amr: ['pwd'],
  dpopJkt: null,
};

describe('browser authorization-code exchange round trips', () => {
  it('pre-validates recovery in one joined lock statement before spending the assertion', async () => {
    const { tx, calls } = fakeTx(call => {
      if (call.kind === 'select') return [];
      return { rows: [{ locked: true }] };
    });

    const result = await exchangeWebCode(
      tx,
      {
        ...codeInput,
        recovery: { subject: ACCOUNT, freshAfter: new Date('2026-01-01T00:00:00.000Z') },
      },
      null
    );

    expect(result).toEqual({ outcome: 'invalid_grant' });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.kind).toBe('select');
    expect(calls[0]?.tables).toEqual(
      expect.arrayContaining(['authorization_codes', 'browser_sessions'])
    );
    expect(calls[0]?.tables).not.toContain('accounts');
    expect(calls[0]?.lock).toContain('authorization_codes');
    expect(calls[0]?.lock).toContain('browser_sessions');
    expect(calls.some(call => call.kind === 'insert')).toBe(false);
  });

  it('returns assertion_replay for a recovery replay without re-locking either row', async () => {
    const { tx, calls } = fakeTx(call => {
      if (call.kind === 'select') {
        return [
          {
            code: codeRow,
            session: projection,
            at: AT,
            handleNewerThanCode: false,
            sessionLive: true,
            handleMatches: true,
          },
        ];
      }
      if (call.kind === 'insert') return [];
      return { rows: [], rowCount: 0 };
    });

    const result = await exchangeWebCode(
      tx,
      {
        ...codeInput,
        recovery: { subject: ACCOUNT, freshAfter: new Date('2026-01-01T00:00:00.000Z') },
      },
      null
    );

    expect(result).toEqual({ outcome: 'assertion_replay' });
    expect(calls).toHaveLength(2);
    expect(calls[0]?.tables).toEqual(
      expect.arrayContaining(['authorization_codes', 'browser_sessions'])
    );
    expect(calls[1]).toMatchObject({ kind: 'insert', tables: ['dpop_proofs'] });
    expect(calls.some(call => call.text.includes('UPDATE uts.authorization_codes'))).toBe(false);
  });

  it('reads standing and step-up after the session lock and updates both rows in one CTE', async () => {
    let selects = 0;
    const updatedRows = [
      {
        id: SESSION,
        account_id: ACCOUNT,
        idle_expires_at: projection.idleExpiresAt,
        expires_at: projection.expiresAt,
        revoked_at: null,
        revoke_reason: null,
        handle_issued_at: AT,
        handle_auth_time: '2026-01-01T00:00:03.000Z',
        handle_amr: ['pwd', 'passkey'],
        sso_connection_id: null,
        sso_organization_id: null,
        handle_step_up_purpose: null,
      },
    ];
    const { tx, calls } = fakeTx(call => {
      if (call.kind === 'insert') return [{ jti: ASSERTION.jti }];
      if (call.kind === 'execute') {
        if (call.text.includes('pg_try_advisory_xact_lock_shared')) {
          return { rows: [{ locked: true }], rowCount: 1 };
        }
        if (call.text.includes('WITH consumed_code')) return { rows: updatedRows, rowCount: 1 };
        return { rows: [], rowCount: 0 };
      }
      if (call.kind === 'select') {
        selects++;
        if (selects === 1) return [{ ...codeRow, status: 'issued' }];
        if (selects === 2)
          return [
            {
              session: {
                ...projection,
                handleAuthTime: '2026-01-01T00:00:01.000Z',
              },
              at: AT,
              handleNewerThanCode: false,
            },
          ];
        return [
          {
            accountActive: true,
            accountHeld: false,
            preparedHold: false,
            stepAt: '2026-01-01T00:00:03.000Z',
          },
        ];
      }
      if (call.text.includes('WITH consumed_code')) return { rows: updatedRows, rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });

    const result = await exchangeWebCode(tx, codeInput, null);

    expect(result).toMatchObject({ outcome: 'issued', amr: ['pwd', 'passkey'] });
    const selectCalls = calls.filter(call => call.kind === 'select');
    const sessionSelect = selectCalls[1];
    const standingSelect = selectCalls[2];
    expect(sessionSelect?.lock).toContain('browser_sessions');
    expect(sessionSelect?.projection).not.toContain('step_ups');
    expect(sessionSelect?.projection).not.toContain('authority_holds');
    const subjectLock = calls.find(
      call => call.kind === 'execute' && call.text.includes('pg_try_advisory_xact_lock_shared')
    );
    expect(subjectLock?.params).toContain(ACCOUNT);
    expect(calls.indexOf(subjectLock!)).toBeLessThan(calls.indexOf(sessionSelect!));
    expect(standingSelect?.tables).toEqual(['accounts']);
    expect(standingSelect?.projection).toContain('step_ups');
    expect(standingSelect?.projection).toContain('authority_holds');
    expect(standingSelect?.lock).toBe('');
    expect(selectCalls.indexOf(standingSelect!)).toBeGreaterThan(
      selectCalls.indexOf(sessionSelect!)
    );
    const cte = calls.find(
      call => call.kind === 'execute' && call.text.includes('WITH consumed_code')
    );
    expect(cte?.text).toContain('UPDATE uts.authorization_codes');
    expect(cte?.text).toContain('UPDATE uts.browser_sessions');
    expect(cte?.params.some(value => JSON.stringify(value)?.includes('passkey') === true)).toBe(
      true
    );
    const sessionUpdates = calls
      .filter(call => call.kind === 'execute')
      .map(call => call.text)
      .filter(text => text.includes('UPDATE uts.browser_sessions'));
    expect(sessionUpdates).toHaveLength(1);
  });
});

const sessionState = (
  sessionLive: boolean,
  accountActive: boolean,
  accountHeld: boolean
): BrowserSessionState => ({
  session: projection,
  sessionLive,
  accountActive,
  accountHeld,
  at: AT,
  needsTouch: false,
  freshPasskey: false,
});

describe('browser-session admission classification', () => {
  it('classifies only a live active account as active and only a live hold mask as held', () => {
    expect(classifyBrowserSession(undefined)).toBe('invalid');
    expect(classifyBrowserSession(sessionState(false, true, false))).toBe('invalid');
    expect(classifyBrowserSession(sessionState(false, false, true))).toBe('invalid');
    expect(classifyBrowserSession(sessionState(true, false, false))).toBe('invalid');
    expect(classifyBrowserSession(sessionState(true, true, false))).toBe('active');
    expect(classifyBrowserSession(sessionState(true, true, true))).toBe('active');
    expect(classifyBrowserSession(sessionState(true, false, true))).toBe('held');
  });
});

describe('browser-session write lock with assertion', () => {
  it('locks the handle subject in statement 1 and snapshots plus proof in statement 2', async () => {
    let executes = 0;
    const { tx, calls } = fakeTx(() => {
      executes++;
      if (executes === 1) return { rows: [{ account_id: ACCOUNT, locked: null }], rowCount: 1 };
      return {
        rows: [
          {
            id: SESSION,
            account_id: ACCOUNT,
            idle_expires_at: projection.idleExpiresAt,
            expires_at: projection.expiresAt,
            revoked_at: null,
            revoke_reason: null,
            handle_issued_at: projection.handleIssuedAt,
            handle_auth_time: projection.handleAuthTime,
            handle_amr: projection.handleAmr,
            sso_connection_id: null,
            sso_organization_id: null,
            handle_step_up_purpose: null,
            session_live: true,
            account_active: false,
            account_held: true,
            at: AT,
            needs_touch: false,
            fresh_passkey: false,
            proof_accepted: false,
          },
        ],
        rowCount: 1,
      };
    });

    const result = await lockWebSessionForWriteWithAssertion(tx, HANDLE_HASH, ASSERTION);

    expect(result.state).toMatchObject({ sessionLive: true, accountHeld: true });
    expect(result.proofAccepted).toBe(false);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.text).toContain('pg_advisory_xact_lock');
    expect(calls[1]?.text).toContain('bs.account_id =');
    expect(calls[1]?.text).toContain('FOR UPDATE OF bs');
    expect(calls[1]?.text).toContain(
      'NOT EXISTS (SELECT 1 FROM state WHERE session_live AND NOT account_active AND account_held)'
    );
    expect(calls[1]?.text).toContain('INSERT INTO uts.dpop_proofs');
  });

  it('spends the assertion for an unknown handle without locking a subject', async () => {
    const { tx, calls } = fakeTx(call => {
      if (call.kind === 'insert') return [{ jti: ASSERTION.jti }];
      return { rows: [], rowCount: 0 };
    });

    const result = await lockWebSessionForWriteWithAssertion(tx, HANDLE_HASH, ASSERTION);

    expect(result).toEqual({ state: undefined, proofAccepted: true });
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ kind: 'execute' });
    expect(calls[0]?.text).toContain('pg_advisory_xact_lock');
    expect(calls[1]).toMatchObject({ kind: 'insert', tables: ['dpop_proofs'] });
  });
});
