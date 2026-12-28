import { KILO_WEB_CLIENT_ID, UTS_BROWSER_SESSION_READ_SCOPE } from '@kilocode/uts-contracts';
import { getTableName, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import { exchangeWebCode } from '../../src/bff/session-exchange';
import type { WebCodeInput } from '../../src/bff/store';
import type { UtsDb } from '../../src/db/client';
import type { OrgAuthorityAnswer } from '../../src/sso-authority/ports';

const ORGANIZATION = 'org-test-1';
const ACCOUNT = 'account-test-1';
const SESSION = 'session-test-1';
const REDIRECT = 'https://example.test/callback';
const CHALLENGE = 'challenge';
const HANDLE_HASH = new Uint8Array(32).fill(2);
const ASSERTION = {
  jkt: new Uint8Array(32).fill(3),
  jti: 'jti-session-exchange',
  expiresAt: new Date('2026-01-01T00:10:00.000Z'),
};
const AT = '2026-01-01T00:05:00.000Z';
const FRESH_AFTER = new Date('2026-01-01T00:00:00.000Z');

const projection = {
  id: SESSION,
  accountId: ACCOUNT,
  idleExpiresAt: '2026-01-15T00:05:00.000Z',
  expiresAt: '2026-01-31T00:05:00.000Z',
  revokedAt: null,
  revokeReason: null,
  handleIssuedAt: '2026-01-01T00:00:02.000Z',
  handleAuthTime: '2026-01-01T00:00:02.000Z',
  handleAmr: ['pwd'],
  ssoConnectionId: null,
  ssoOrganizationId: null,
  handleStepUpPurpose: null,
};

const updatedSessionRow = {
  id: SESSION,
  account_id: ACCOUNT,
  idle_expires_at: projection.idleExpiresAt,
  expires_at: projection.expiresAt,
  revoked_at: null,
  revoke_reason: null,
  handle_issued_at: AT,
  handle_auth_time: '2026-01-01T00:00:03.000Z',
  handle_amr: ['pwd'],
  sso_connection_id: null,
  sso_organization_id: null,
  handle_step_up_purpose: null,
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
  status: 'issued',
  amr: ['pwd'],
  dpopJkt: null,
};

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

type Call = {
  kind: 'select' | 'insert' | 'execute';
  tables: string[];
  text: string;
  projection: string;
  projectionFields: Record<string, string>;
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

function fakeTx(respond: (call: Call) => unknown) {
  const calls: Call[] = [];
  const record = (call: Call) => {
    calls.push(call);
    return call;
  };
  const select = (fields: unknown) => {
    const tables: string[] = [];
    let text = '';
    let params: readonly unknown[] = [];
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
        const compiled = dialect.sqlToQuery(condition);
        text = compiled.sql;
        params = compiled.params;
        return builder;
      },
      for(mode: string, options?: { of?: unknown }) {
        const of = options?.of;
        const list = Array.isArray(of) ? of : of ? [of] : [];
        lock = `for ${mode} of ${list.map(t => String(getTableName(t as never))).join(',')}`;
        return builder;
      },
      then(onFulfilled?: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) {
        const projectionFields: Record<string, string> = {};
        if (fields !== null && typeof fields === 'object' && !Array.isArray(fields)) {
          for (const [key, value] of Object.entries(fields)) {
            projectionFields[key] = sqlText(value);
          }
        }
        const call = record({
          kind: 'select',
          tables,
          text,
          projection: sqlText(fields),
          projectionFields,
          lock,
          params,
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
          projectionFields: {},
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
      projectionFields: {},
      lock: '',
      params: compiled.params,
    });
    return (respond(call) ?? { rows: [], rowCount: 0 }) as never;
  };
  return { tx: { select, insert, execute } as unknown as UtsDb, calls };
}

function validExchangeResponder(options: {
  lock?: boolean;
  account?: Record<string, unknown>;
  extra?: (call: Call) => unknown;
}) {
  let selects = 0;
  return (call: Call) => {
    const extra = options.extra?.(call);
    if (extra !== undefined) return extra;
    if (call.kind === 'insert') return [{ jti: ASSERTION.jti }];
    if (call.kind === 'execute') {
      if (call.text.includes('pg_try_advisory_xact_lock_shared')) {
        return { rows: [{ locked: options.lock ?? true }], rowCount: 1 };
      }
      if (call.text.includes('WITH consumed_code')) {
        return { rows: [updatedSessionRow], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }
    selects++;
    if (selects === 1) return [codeRow];
    if (selects === 2) {
      return [{ session: projection, at: AT, handleNewerThanCode: false }];
    }
    return [
      {
        accountActive: true,
        accountHeld: false,
        preparedHold: false,
        stepAt: null,
        ...options.account,
      },
    ];
  };
}

const memberAuthority: OrgAuthorityAnswer = {
  kind: 'member',
  organization: {
    id: ORGANIZATION,
    name: 'example',
    role: 'member',
    ssoEnforcement: 'off',
  },
  sso: { kind: 'not_checked' },
  authorityVersion: 7,
};

describe('personal authorization-code exchange authority fence', () => {
  it('refuses retryably when the shared subject lock is contended and mutates nothing', async () => {
    const { tx, calls } = fakeTx(validExchangeResponder({ lock: false }));

    await expect(exchangeWebCode(tx, codeInput, null)).rejects.toMatchObject({
      name: 'IdentityStoreError',
      failure: 'retryable',
      sqlState: '40001',
    });

    const codeSelect = calls.find(
      call => call.kind === 'select' && call.tables.includes('authorization_codes')
    );
    const lock = calls.find(
      call => call.kind === 'execute' && call.text.includes('pg_try_advisory_xact_lock_shared')
    );
    expect(codeSelect).toBeDefined();
    expect(lock).toBeDefined();
    expect(calls.indexOf(lock!)).toBeGreaterThan(calls.indexOf(codeSelect!));
    expect(lock?.params).toContain(ACCOUNT);
    expect(calls.some(call => call.text.includes('UPDATE uts.authorization_codes'))).toBe(false);
    expect(calls.some(call => call.text.includes('UPDATE uts.browser_sessions'))).toBe(false);
    expect(calls.some(call => call.kind === 'select' && call.tables.includes('accounts'))).toBe(
      false
    );
  });

  it('fences session liveness at creation time against both revocation cutoffs', async () => {
    const { tx, calls } = fakeTx(validExchangeResponder({ lock: true }));

    await exchangeWebCode(tx, codeInput, null);

    const session = calls.find(
      call =>
        call.kind === 'select' &&
        call.tables.includes('browser_sessions') &&
        call.lock.includes('browser_sessions')
    );
    expect(session?.text).toContain('revocations');
    expect(session?.text).toContain('subject_cutoff');
    expect(session?.text).toContain('created_at');
    expect(session?.text).not.toContain('handle_issued_at');
  });

  it('takes the shared subject lock before the session lock and standing read', async () => {
    const { tx, calls } = fakeTx(validExchangeResponder({ lock: true }));

    const result = await exchangeWebCode(tx, codeInput, null);

    expect(result).toMatchObject({ outcome: 'issued' });
    const lock = calls.find(
      call => call.kind === 'execute' && call.text.includes('pg_try_advisory_xact_lock_shared')
    );
    const session = calls.find(
      call =>
        call.kind === 'select' &&
        call.lock.includes('browser_sessions') &&
        !call.tables.includes('authorization_codes')
    );
    const standing = calls.find(call => call.kind === 'select' && call.tables.includes('accounts'));
    expect(lock).toBeDefined();
    expect(session).toBeDefined();
    expect(standing).toBeDefined();
    expect(calls.indexOf(lock!)).toBeLessThan(calls.indexOf(session!));
    expect(calls.indexOf(lock!)).toBeLessThan(calls.indexOf(standing!));
  });

  it('refuses retryably for an unmasked prepared hold on an active account', async () => {
    const { tx, calls } = fakeTx(
      validExchangeResponder({
        account: { accountActive: true, accountHeld: false, preparedHold: true },
      })
    );

    await expect(exchangeWebCode(tx, codeInput, null)).rejects.toMatchObject({
      name: 'IdentityStoreError',
      failure: 'retryable',
      sqlState: '40001',
    });

    const standing = calls.filter(
      call => call.kind === 'select' && call.tables.includes('accounts')
    );
    expect(standing).toHaveLength(1);
    expect(standing[0]?.projection).toContain('authority_holds');
    expect(standing[0]?.projection).toContain("state = 'prepared'");
    expect(calls.some(call => call.text.includes('UPDATE uts.authorization_codes'))).toBe(false);
    expect(calls.some(call => call.text.includes('UPDATE uts.browser_sessions'))).toBe(false);
  });

  it.each([
    {
      name: 'masked active hold',
      account: { accountActive: false, accountHeld: true, preparedHold: true },
      outcome: { outcome: 'account_held' },
    },
    {
      name: 'permanently blocked hold',
      account: { accountActive: false, accountHeld: false, preparedHold: true },
      outcome: { outcome: 'invalid_grant' },
    },
  ])('preserves $name outcome', async ({ account, outcome }) => {
    const { tx, calls } = fakeTx(validExchangeResponder({ account }));

    const result = await exchangeWebCode(tx, codeInput, null);

    expect(result).toEqual(outcome);
    expect(calls.some(call => call.text.includes('UPDATE uts.authorization_codes'))).toBe(false);
  });

  it('does not probe subject_operations for a personal exchange with an authority answer', async () => {
    const { tx, calls } = fakeTx(
      validExchangeResponder({
        extra: call => {
          if (call.kind === 'execute' && call.text.includes('subject_operations')) {
            return { rows: [{ fenced: false }], rowCount: 1 };
          }
          return undefined;
        },
      })
    );

    const result = await exchangeWebCode(tx, codeInput, memberAuthority);

    expect(result).toMatchObject({ outcome: 'issued', orgId: null });
    expect(calls.some(call => call.text.includes('subject_operations'))).toBe(false);
    expect(calls.some(call => call.projection.includes('subject_operations'))).toBe(false);
  });

  it('serializes browser-recovery exchange against the shared subject lock', async () => {
    let selects = 0;
    const { tx, calls } = fakeTx(call => {
      if (call.kind === 'select') {
        selects++;
        if (selects === 1) {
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
        if (selects === 2) return [{ session: projection, at: AT, handleNewerThanCode: false }];
        return [{ accountActive: true, accountHeld: false, preparedHold: false, stepAt: null }];
      }
      if (call.kind === 'insert') return [{ jti: ASSERTION.jti }];
      if (call.text.includes('pg_try_advisory_xact_lock_shared')) {
        return { rows: [{ locked: false }], rowCount: 1 };
      }
      if (call.text.includes('WITH consumed_code')) {
        return { rows: [updatedSessionRow], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });

    await expect(
      exchangeWebCode(
        tx,
        { ...codeInput, recovery: { subject: ACCOUNT, freshAfter: FRESH_AFTER } },
        null
      )
    ).rejects.toMatchObject({
      name: 'IdentityStoreError',
      failure: 'retryable',
      sqlState: '40001',
    });

    const lock = calls.find(
      call => call.kind === 'execute' && call.text.includes('pg_try_advisory_xact_lock_shared')
    );
    expect(lock?.params).toContain(ACCOUNT);
    expect(calls.some(call => call.text.includes('UPDATE uts.authorization_codes'))).toBe(false);
    expect(calls.some(call => call.text.includes('UPDATE uts.browser_sessions'))).toBe(false);
  });

  it('fences recovery session liveness at session creation time against both revocation cutoffs', async () => {
    let selects = 0;
    const { tx, calls } = fakeTx(call => {
      if (call.kind === 'select') {
        selects++;
        if (selects === 1) {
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
        return [{ accountActive: true, accountHeld: false, preparedHold: false, stepAt: null }];
      }
      if (call.kind === 'insert') return [{ jti: ASSERTION.jti }];
      if (call.text.includes('pg_try_advisory_xact_lock_shared')) {
        return { rows: [{ locked: true }], rowCount: 1 };
      }
      if (call.text.includes('WITH consumed_code')) {
        return { rows: [updatedSessionRow], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });

    const result = await exchangeWebCode(
      tx,
      { ...codeInput, recovery: { subject: ACCOUNT, freshAfter: FRESH_AFTER } },
      null
    );

    expect(result).toMatchObject({ outcome: 'issued' });
    const recoverySelect = calls.find(
      call =>
        call.kind === 'select' &&
        call.tables.includes('authorization_codes') &&
        call.tables.includes('browser_sessions') &&
        call.lock.includes('browser_sessions')
    );
    expect(recoverySelect).toBeDefined();
    expect(recoverySelect?.params).toContain(UTS_BROWSER_SESSION_READ_SCOPE);
    const sessionLive = recoverySelect?.projectionFields.sessionLive ?? '';
    expect(sessionLive).toContain('revocations');
    expect(sessionLive).toContain('subject_cutoff');
    expect(sessionLive).toContain('"browser_sessions"."created_at"');
    expect(sessionLive).not.toContain('handle_issued_at');
    expect(sessionLive).not.toContain('authorization_codes');
  });

  it('rejects a non-live recovery session after spending the assertion and subject lock without mutating', async () => {
    const { tx, calls } = fakeTx(call => {
      if (call.kind === 'select') {
        return [
          {
            code: codeRow,
            session: projection,
            at: AT,
            handleNewerThanCode: false,
            sessionLive: false,
            handleMatches: true,
          },
        ];
      }
      if (call.kind === 'insert') return [{ jti: ASSERTION.jti }];
      if (call.text.includes('pg_try_advisory_xact_lock_shared')) {
        return { rows: [{ locked: true }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });

    const result = await exchangeWebCode(
      tx,
      { ...codeInput, recovery: { subject: ACCOUNT, freshAfter: FRESH_AFTER } },
      null
    );

    expect(result).toEqual({ outcome: 'invalid_grant' });
    expect(calls.some(call => call.kind === 'insert')).toBe(true);
    const lock = calls.find(
      call => call.kind === 'execute' && call.text.includes('pg_try_advisory_xact_lock_shared')
    );
    expect(lock).toBeDefined();
    expect(lock?.params).toContain(ACCOUNT);
    expect(calls.some(call => call.kind === 'select' && call.tables.includes('accounts'))).toBe(
      false
    );
    expect(calls.some(call => call.text.includes('UPDATE uts.authorization_codes'))).toBe(false);
    expect(calls.some(call => call.text.includes('UPDATE uts.browser_sessions'))).toBe(false);
  });

  it('refuses a recovery whose session a revocation ended before the subject lock', async () => {
    const { tx, calls } = fakeTx(call => {
      if (call.kind === 'select' && call.tables.includes('authorization_codes')) {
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
      if (call.kind === 'select') {
        // The account is already unblocked again; only the revocation cutoff moved.
        return [
          {
            sessionEnded: true,
            accountActive: true,
            accountHeld: false,
            preparedHold: false,
            stepAt: null,
          },
        ];
      }
      if (call.kind === 'insert') return [{ jti: ASSERTION.jti }];
      if (call.text.includes('pg_try_advisory_xact_lock_shared')) {
        return { rows: [{ locked: true }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });

    await expect(
      exchangeWebCode(
        tx,
        { ...codeInput, recovery: { subject: ACCOUNT, freshAfter: FRESH_AFTER } },
        null
      )
    ).resolves.toEqual({ outcome: 'invalid_grant' });

    const standing = calls.find(call => call.kind === 'select' && call.tables.includes('accounts'));
    expect(standing?.projectionFields.sessionEnded).toContain('uts.revocations');
    expect(calls.some(call => call.text.includes('UPDATE uts.authorization_codes'))).toBe(false);
  });

  it('keeps an invalid recovery session invalid_grant without taking the subject lock', async () => {
    const { tx, calls } = fakeTx(call => {
      if (call.kind === 'select') return [];
      return { rows: [], rowCount: 0 };
    });

    const result = await exchangeWebCode(
      tx,
      { ...codeInput, recovery: { subject: ACCOUNT, freshAfter: FRESH_AFTER } },
      null
    );

    expect(result).toEqual({ outcome: 'invalid_grant' });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.kind).toBe('select');
  });

  it('honors personal-domain SSO mode on personal web code exchange (observe allows with telemetry, enforce blocks)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const domainSso = {
      kind: 'ok' as const,
      appOrganizationId: ORGANIZATION,
      orgName: 'Acme',
      workosOrganizationId: 'org_workos_1',
      workosConnectionIds: ['conn_workos_1'],
      workosConnectionId: 'conn_workos_1',
      verifiedDomains: ['acme.example'],
      enforcement: 'required' as const,
    };
    const buildTx = () =>
      fakeTx(call => {
        if (call.kind === 'insert') return [{ jti: ASSERTION.jti }];
        if (call.kind === 'select' && call.tables.includes('authorization_codes')) {
          return [codeRow];
        }
        if (call.kind === 'select' && call.tables.includes('browser_sessions')) {
          return [{ session: projection, at: AT, handleNewerThanCode: false }];
        }
        if (call.kind === 'select' && call.tables.includes('accounts')) {
          return [{ accountActive: true, accountHeld: false, preparedHold: false, stepAt: null }];
        }
        if (call.text.includes('pg_try_advisory_xact_lock_shared')) {
          return { rows: [{ locked: true }], rowCount: 1 };
        }
        if (call.text.includes('UPDATE uts.authorization_codes')) {
          return { rows: [updatedSessionRow], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      });

    try {
      const observed = await exchangeWebCode(buildTx().tx, codeInput, null, null, {
        mode: 'observe',
        sessionSso: null,
        domainSso,
      });
      expect(observed.outcome).toBe('issued');
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
        event: 'uts.grant.personal_domain_sso_mismatch',
        flow: 'web_authorization_code',
        mode: 'observe',
        hasProof: false,
        orgId: ORGANIZATION,
      });

      warn.mockClear();
      const enforcedTx = buildTx();
      const enforced = await exchangeWebCode(enforcedTx.tx, codeInput, null, null, {
        mode: 'enforce',
        sessionSso: null,
        domainSso,
      });
      expect(enforced).toEqual({ outcome: 'invalid_grant' });
      expect(
        enforcedTx.calls.some(call => call.text.includes('UPDATE uts.authorization_codes'))
      ).toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
        event: 'uts.grant.personal_domain_sso_mismatch',
        flow: 'web_authorization_code',
        mode: 'enforce',
        hasProof: false,
        orgId: ORGANIZATION,
      });
    } finally {
      warn.mockRestore();
    }
  });
});
