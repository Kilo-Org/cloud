import { describe, expect, it, vi } from 'vitest';
import { issueWebSessionTicket } from '../../src/bff/session-tickets';
import type { IssueTicketInput } from '../../src/bff/store';
import type { OrgAuthorityAnswer } from '../../src/sso-authority/ports';
import { fakeDatabase, type Query } from '../fake-database-support';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const ACCOUNT_ID = '22222222-2222-4222-8222-222222222222';
const SESSION_ID = '33333333-3333-4333-8333-333333333333';
const HANDLE_HASH = new Uint8Array(32).fill(1);
const TICKET_HASH = new Uint8Array(32).fill(2);
const TICKET_EXPIRY = '2026-12-20T00:01:00.000Z';
const AUTH_TIME = '2026-12-20T00:00:00.000Z';
const IDLE_DEADLINE = '2026-12-20T00:20:00.000Z';
const ABSOLUTE_DEADLINE = '2026-12-20T01:00:00.000Z';

const personalInput: IssueTicketInput = {
  environment: 'development',
  handleHash: HANDLE_HASH,
  assertion: {
    jkt: new Uint8Array(32).fill(3),
    jti: 'jti-session-tickets-test',
    expiresAt: new Date('2026-12-20T00:01:00.000Z'),
  },
  ticketHash: TICKET_HASH,
  purpose: 'stream',
  audience: 'cloud-agent-stream',
  resource: 'stream:session-1',
  scope: 'cloud-agent-next:stream',
  orgId: null,
};

function snapshot(
  overrides: Partial<{
    session_live: boolean;
    account_active: boolean;
    account_held: boolean;
    proof_accepted: boolean;
    sso_connection_id: string | null;
    sso_organization_id: string | null;
  }> = {}
) {
  return {
    id: SESSION_ID,
    account_id: ACCOUNT_ID,
    idle_expires_at: IDLE_DEADLINE,
    expires_at: ABSOLUTE_DEADLINE,
    revoked_at: null,
    revoke_reason: null,
    handle_issued_at: AUTH_TIME,
    handle_auth_time: AUTH_TIME,
    handle_amr: ['passkey'],
    sso_connection_id: null,
    sso_organization_id: null,
    handle_step_up_purpose: null,
    session_live: true,
    account_active: true,
    account_held: false,
    at: AUTH_TIME,
    needs_touch: false,
    fresh_passkey: false,
    proof_accepted: true,
    ...overrides,
  };
}

function memberAuthority(authorityVersion: number): OrgAuthorityAnswer {
  return {
    kind: 'member',
    organization: {
      id: ORG_ID,
      name: 'Acme',
      role: 'member',
      ssoEnforcement: 'off',
    },
    sso: { kind: 'not_checked' },
    authorityVersion,
  };
}

function normalized(query: Query) {
  return query.text.replace(/\s+/g, ' ').trim().toLowerCase();
}

const isSnapshot = (query: Query) => normalized(query).includes('with state as');
const isAdvisoryLock = (query: Query) =>
  normalized(query).includes('pg_try_advisory_xact_lock_shared');
const isFenceProbe = (query: Query) => {
  const text = normalized(query);
  return text.includes('from uts.authority_holds') && text.includes('as fenced');
};
const isSessionLock = (query: Query) =>
  normalized(query).includes('from "uts"."browser_sessions"') &&
  normalized(query).endsWith('for share');
const isTicketInsert = (query: Query) =>
  normalized(query).startsWith('insert into "uts"."tickets"');
const isAuditInsert = (query: Query) =>
  normalized(query).startsWith('insert into "uts"."audit_events"');

async function expectRetryable(promise: Promise<unknown>) {
  await expect(promise).rejects.toMatchObject({
    name: 'IdentityStoreError',
    failure: 'retryable',
    sqlState: '40001',
  });
}

describe('issueWebSessionTicket personal authority-hold fence', () => {
  it('fails retryably when a concurrent hold prepare owns the exclusive subject lock', async () => {
    // Transaction A reads the active session. Transaction B's authority-hold prepare now holds
    // the exclusive subject lock, so the personal shared subject lock is contended.
    const { db, queries } = fakeDatabase(query => {
      if (isSnapshot(query)) return [snapshot()];
      if (isAdvisoryLock(query)) return [{ locked: false }];
      return undefined;
    });

    await expectRetryable(issueWebSessionTicket(db, personalInput, null));

    expect(queries.some(isSnapshot)).toBe(true);
    expect(queries.some(isAdvisoryLock)).toBe(true);
    expect(queries.some(isFenceProbe)).toBe(false);
    expect(queries.some(isTicketInsert)).toBe(false);
    expect(queries.some(isAuditInsert)).toBe(false);
  });

  it('fails retryably when a prepared hold commits after the session snapshot', async () => {
    // Transaction A's snapshot sees the active account before the hold. Transaction B commits a
    // prepared authority hold before A's fresh READ COMMITTED fence probe runs after the lock.
    const { db, queries } = fakeDatabase(query => {
      if (isSnapshot(query)) return [snapshot()];
      if (isAdvisoryLock(query)) return [{ locked: true }];
      if (isFenceProbe(query)) return [{ fenced: true }];
      return undefined;
    });

    await expectRetryable(issueWebSessionTicket(db, personalInput, null));

    expect(queries.some(isSnapshot)).toBe(true);
    expect(queries.some(isAdvisoryLock)).toBe(true);
    expect(queries.some(isFenceProbe)).toBe(true);
    expect(queries.some(isTicketInsert)).toBe(false);
    expect(queries.some(isAuditInsert)).toBe(false);
  });

  it('locks and probes only prepared holds before inserting a personal ticket', async () => {
    const { db, queries } = fakeDatabase(query => {
      if (isSnapshot(query)) return [snapshot()];
      if (isAdvisoryLock(query)) return [{ locked: true }];
      if (isFenceProbe(query)) {
        expect(normalized(query)).toContain("state = 'prepared'");
        expect(normalized(query)).not.toContain('subject_operations');
        expect(query.params).toEqual([ACCOUNT_ID]);
        return [{ fenced: false }];
      }
      if (isSessionLock(query)) return [[false]];
      if (isTicketInsert(query)) return [{ expires_at: TICKET_EXPIRY }];
      if (isAuditInsert(query)) return [];
      return undefined;
    });

    // Personal issuance never checks an organization authority version, even if a caller passes
    // an answer that carries one.
    await expect(issueWebSessionTicket(db, personalInput, memberAuthority(9))).resolves.toEqual({
      outcome: 'issued',
      expiresAt: new Date(TICKET_EXPIRY),
    });

    expect(
      queries.map(query => {
        if (isSnapshot(query)) return 'snapshot';
        if (isAdvisoryLock(query)) return 'subject-lock';
        if (isFenceProbe(query)) return 'fence';
        if (isSessionLock(query)) return 'session-lock';
        if (isTicketInsert(query)) return 'ticket-insert';
        if (isAuditInsert(query)) return 'audit';
        return 'other';
      })
    ).toEqual(['snapshot', 'subject-lock', 'fence', 'session-lock', 'ticket-insert', 'audit']);
  });

  it.each([
    ['its handle rotated or its row was revoked', []],
    ['a subject revocation ended it', [[true]]],
  ] as const)('issues no ticket when, after the snapshot, %s', async (_label, locked) => {
    const { db, queries } = fakeDatabase(query => {
      if (isSnapshot(query)) return [snapshot()];
      if (isAdvisoryLock(query)) return [{ locked: true }];
      if (isFenceProbe(query)) return [{ fenced: false }];
      if (isSessionLock(query)) return [...locked];
      return undefined;
    });

    await expect(issueWebSessionTicket(db, personalInput, null)).resolves.toEqual({
      outcome: 'invalid_session',
    });
    const lock = queries.find(isSessionLock);
    expect(lock?.params).toContainEqual(Buffer.from(HANDLE_HASH));
    expect(lock?.text).toContain('uts.revocations');
    expect(queries.some(isTicketInsert)).toBe(false);
    expect(queries.some(isAuditInsert)).toBe(false);
  });

  it('classifies held, replayed and invalid sessions before locking', async () => {
    const cases = [
      {
        label: 'prepared-hold mask',
        row: snapshot({ account_active: false, account_held: true, proof_accepted: false }),
        outcome: 'temporarily_unavailable',
      },
      {
        label: 'assertion replay',
        row: snapshot({ proof_accepted: false }),
        outcome: 'assertion_replay',
      },
      {
        label: 'invalid session',
        row: snapshot({ session_live: false }),
        outcome: 'invalid_session',
      },
    ] as const;

    for (const testCase of cases) {
      const { db, queries } = fakeDatabase(query => {
        if (isSnapshot(query)) return [testCase.row];
        throw new Error(`unexpected statement after ${testCase.label}: ${query.text}`);
      });

      await expect(issueWebSessionTicket(db, personalInput, null)).resolves.toEqual({
        outcome: testCase.outcome,
      });
      expect(queries).toHaveLength(1);
      expect(queries.some(isAdvisoryLock)).toBe(false);
      expect(queries.some(isFenceProbe)).toBe(false);
      expect(queries.some(isTicketInsert)).toBe(false);
      expect(queries.some(isAuditInsert)).toBe(false);
    }
  });

  it('keeps authorityForBoundRow and the versioned fence for org-bound tickets', async () => {
    const missingAuthority = fakeDatabase(query => {
      if (isSnapshot(query)) return [snapshot()];
      return undefined;
    });
    await expectRetryable(
      issueWebSessionTicket(missingAuthority.db, { ...personalInput, orgId: ORG_ID }, null)
    );
    expect(missingAuthority.queries).toHaveLength(1);

    const { db, queries } = fakeDatabase(query => {
      if (isSnapshot(query)) return [snapshot()];
      if (isAdvisoryLock(query)) return [{ locked: true }];
      if (isFenceProbe(query)) return [{ fenced: true }];
      return undefined;
    });
    await expectRetryable(
      issueWebSessionTicket(db, { ...personalInput, orgId: ORG_ID }, memberAuthority(7))
    );

    const fence = queries.find(isFenceProbe);
    expect(fence).toBeDefined();
    expect(normalized(fence!)).toContain('subject_operations');
    expect(fence?.params).toContain('7');
    expect(queries.some(isTicketInsert)).toBe(false);
    expect(queries.some(isAuditInsert)).toBe(false);
  });

  it('honors personal-domain SSO mode on personal web-session tickets (observe allows with telemetry, enforce blocks)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const domainSso = {
      kind: 'ok' as const,
      appOrganizationId: ORG_ID,
      orgName: 'Acme',
      workosOrganizationId: 'org_workos_1',
      workosConnectionIds: ['conn_workos_1'],
      workosConnectionId: 'conn_workos_1',
      verifiedDomains: ['acme.example'],
      enforcement: 'required' as const,
    };
    const makeDb = () =>
      fakeDatabase(query => {
        if (isSnapshot(query)) return [snapshot()];
        if (isAdvisoryLock(query)) return [{ locked: true }];
        if (isFenceProbe(query)) return [{ fenced: false }];
        if (isSessionLock(query)) return [[false]];
        if (isTicketInsert(query)) return [{ expires_at: TICKET_EXPIRY }];
        if (isAuditInsert(query)) return [];
        return undefined;
      });
    try {
      const observed = await issueWebSessionTicket(makeDb().db, personalInput, null, null, {
        mode: 'observe',
        sessionSso: null,
        domainSso,
      });
      expect(observed).toEqual({ outcome: 'issued', expiresAt: new Date(TICKET_EXPIRY) });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
        event: 'uts.grant.personal_domain_sso_mismatch',
        flow: 'web_session_ticket',
        mode: 'observe',
        hasProof: false,
        orgId: ORG_ID,
      });

      warn.mockClear();
      const enforcedDb = makeDb();
      const enforced = await issueWebSessionTicket(enforcedDb.db, personalInput, null, null, {
        mode: 'enforce',
        sessionSso: null,
        domainSso,
      });
      expect(enforced).toEqual({ outcome: 'invalid_session' });
      expect(enforcedDb.queries.some(isTicketInsert)).toBe(false);
      expect(enforcedDb.queries.some(isAuditInsert)).toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
        event: 'uts.grant.personal_domain_sso_mismatch',
        flow: 'web_session_ticket',
        mode: 'enforce',
        hasProof: false,
        orgId: ORG_ID,
      });
    } finally {
      warn.mockRestore();
    }
  });
});
