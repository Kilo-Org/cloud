import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import type { MintInput } from '../../src/bff/store';
import { IdentityStoreError, type UtsDb } from '../../src/db/client';
import type { OrgAuthorityAnswer } from '../../src/sso-authority/ports';
import { mintBrowserToken } from '../../src/token/browser-store';

const ACCOUNT = 'oauth/test-user';
const SESSION_ID = '0190f6c2-0000-7000-8000-000000000001';
const ORG_ID = '3d594650-3436-4d3f-9c1d-0f7b6f9a1f2e';
const HANDLE_HASH = new Uint8Array(32).fill(7);
const DEADLINE = '2026-12-18T00:00:00.000Z';
const REFRESHED_DEADLINE = '2026-12-19T00:00:00.000Z';

const dialect = new PgDialect();

type Statement = { text: string; params: readonly unknown[] };
type Row = Record<string, unknown>;

type Scenario = {
  snapshot?: Row | null;
  lock?: Row | null;
  touched?: Row | null;
};

function sessionStateRow(overrides: Row = {}): Row {
  return {
    id: SESSION_ID,
    account_id: ACCOUNT,
    idle_expires_at: DEADLINE,
    expires_at: '2027-01-01T00:00:00.000Z',
    revoked_at: null,
    revoke_reason: null,
    handle_issued_at: '2026-12-17T00:00:00.000Z',
    handle_auth_time: '2026-12-17T00:00:00.000Z',
    handle_amr: ['passkey'],
    sso_connection_id: null,
    sso_organization_id: null,
    handle_step_up_purpose: null,
    session_live: true,
    account_active: true,
    account_held: false,
    at: '2026-12-17T12:30:00.000Z',
    needs_touch: false,
    fresh_passkey: false,
    proof_accepted: true,
    subject_lock_blocked: false,
    ...overrides,
  };
}

function lockRow(overrides: Row = {}): Row {
  return {
    stale: false,
    deadline: DEADLINE,
    refreshed_deadline: DEADLINE,
    held: false,
    version_fenced: false,
    ...overrides,
  };
}

function fakeDb(scenario: Scenario = {}) {
  const snapshot = scenario.snapshot === undefined ? sessionStateRow() : scenario.snapshot;
  const lock = scenario.lock === undefined ? lockRow() : scenario.lock;
  const touched =
    scenario.touched === undefined ? { deadline: REFRESHED_DEADLINE } : scenario.touched;
  const statements: Statement[] = [];
  const tx = {
    execute: async (query: SQL) => {
      const { sql: text, params } = dialect.sqlToQuery(query);
      statements.push({ text, params });
      if (text.includes('WITH state AS')) {
        return { rows: snapshot === null ? [] : [snapshot] };
      }
      if (text.includes('UPDATE uts.browser_sessions')) {
        return { rows: touched === null ? [] : [touched] };
      }
      if (text.includes('FROM uts.browser_sessions AS bs')) {
        return { rows: lock === null ? [] : [lock] };
      }
      if (text.includes('audit_events')) return { rows: [] };
      throw new Error(`unexpected statement: ${text}`);
    },
  };
  return { tx: tx as unknown as UtsDb, statements };
}

function mintInput(overrides: Partial<MintInput> = {}): MintInput {
  return {
    environment: 'development',
    handleHash: HANDLE_HASH,
    assertion: {
      jkt: new Uint8Array(32).fill(9),
      jti: 'jti-1',
      expiresAt: new Date('2026-12-17T13:00:00.000Z'),
    },
    scope: 'test:read',
    stepUp: false,
    orgId: null,
    ...overrides,
  };
}

const memberAuthority: OrgAuthorityAnswer = {
  kind: 'member',
  organization: { id: ORG_ID, name: 'Acme', role: 'admin', ssoEnforcement: 'off' },
  sso: { kind: 'not_checked' },
  authorityVersion: 7,
};

async function expectsRetryable(promise: Promise<unknown>) {
  const error = await promise.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(IdentityStoreError);
  expect(error).toMatchObject({ failure: 'retryable', sqlState: '40001' });
}

const hasStatement = (statements: readonly Statement[], needle: string) =>
  statements.some(statement => statement.text.includes(needle));

describe('browser token mint statement plan', () => {
  it('locks subject in snapshot, fences under the row lock, then audits', async () => {
    const { tx, statements } = fakeDb();
    await expect(mintBrowserToken(tx, mintInput(), null)).resolves.toMatchObject({
      outcome: 'issued',
      sessionDeadline: new Date(DEADLINE),
    });

    expect(statements).toHaveLength(2);
    const [snapshot, fence] = statements;
    expect(snapshot.text).toContain('pg_try_advisory_xact_lock_shared');
    expect(snapshot.text).toContain("'uts.subject:'");
    expect(snapshot.text).toContain('subject_lock_blocked');
    expect(fence.text).toContain('FROM uts.browser_sessions AS bs');
    expect(fence.text).toContain('FOR SHARE');
    expect(fence.text).toContain('uts.authority_holds');
    expect(fence.text).not.toContain('uts.subject_operations');
    expect(fence.text).toContain('INSERT INTO "uts"."audit_events"');
    expect(fence.text).toContain('WHERE NOT held AND NOT version_fenced');
  });

  it('checks version fence for a versioned organization answer', async () => {
    const { tx, statements } = fakeDb();
    const minted = mintBrowserToken(tx, mintInput({ orgId: ORG_ID }), memberAuthority);
    await expect(minted).resolves.toMatchObject({ outcome: 'issued' });

    expect(statements).toHaveLength(2);
    const fence = statements[1];
    expect(fence.text).toContain('FOR SHARE');
    expect(fence.text).toContain('uts.authority_holds');
    expect(fence.text).toContain('uts.subject_operations');
    expect(fence.params).toContain('7');
    expect(fence.text).toContain('INSERT INTO "uts"."audit_events"');
  });

  it('skips version fence for an answer without authority_version', async () => {
    const legacy: OrgAuthorityAnswer = {
      kind: 'member',
      organization: { id: ORG_ID, name: 'Acme', role: 'admin', ssoEnforcement: 'off' },
      sso: { kind: 'not_checked' },
    };
    const { tx, statements } = fakeDb();
    const minted = mintBrowserToken(tx, mintInput({ orgId: ORG_ID }), legacy);
    await expect(minted).resolves.toMatchObject({ outcome: 'issued' });

    expect(statements).toHaveLength(2);
    expect(statements[1].text).not.toContain('uts.subject_operations');
  });

  it('fails fast when the shared subject lock is contended', async () => {
    const { tx, statements } = fakeDb({
      snapshot: sessionStateRow({ subject_lock_blocked: true }),
    });
    await expectsRetryable(mintBrowserToken(tx, mintInput(), null));
    expect(statements).toHaveLength(1);
    expect(statements[0].text).toContain('pg_try_advisory_xact_lock_shared');
  });

  it('rolls back on a prepared authority hold', async () => {
    const { tx, statements } = fakeDb({ lock: lockRow({ held: true }) });
    await expectsRetryable(mintBrowserToken(tx, mintInput(), null));
    expect(statements).toHaveLength(2);
    expect(statements[1].text).toContain('uts.authority_holds');
    expect(statements[1].text).toContain('AS held');
    expect(statements[1].text).toContain('WHERE NOT held AND NOT version_fenced');
    expect(hasStatement(statements, 'UPDATE uts.browser_sessions')).toBe(false);
  });

  it('rolls back on a newer subject operation', async () => {
    const { tx, statements } = fakeDb({ lock: lockRow({ version_fenced: true }) });
    await expectsRetryable(mintBrowserToken(tx, mintInput({ orgId: ORG_ID }), memberAuthority));
    expect(statements).toHaveLength(2);
    expect(statements[1].text).toContain('uts.subject_operations');
    expect(statements[1].text).toContain('AS version_fenced');
    expect(statements[1].text).toContain('WHERE NOT held AND NOT version_fenced');
    expect(hasStatement(statements, 'UPDATE uts.browser_sessions')).toBe(false);
  });

  it('returns invalid_session when the locked row is gone', async () => {
    const { tx, statements } = fakeDb({
      snapshot: sessionStateRow({ needs_touch: true }),
      lock: null,
    });
    await expect(mintBrowserToken(tx, mintInput(), null)).resolves.toEqual({
      outcome: 'invalid_session',
    });
    expect(statements).toHaveLength(2);
    expect(statements[1].text).toContain('FOR UPDATE');
  });

  it('returns invalid_session on concurrent handle rotation', async () => {
    const { tx, statements } = fakeDb({ lock: null });
    await expect(mintBrowserToken(tx, mintInput(), null)).resolves.toEqual({
      outcome: 'invalid_session',
    });
    expect(statements).toHaveLength(2);
    expect(statements[1].text).toContain('FOR SHARE');
  });

  it('skips touch after FOR UPDATE observes a refresh', async () => {
    const { tx, statements } = fakeDb({
      snapshot: sessionStateRow({ needs_touch: true }),
      lock: lockRow({ stale: false, deadline: REFRESHED_DEADLINE }),
    });
    await expect(mintBrowserToken(tx, mintInput(), null)).resolves.toMatchObject({
      outcome: 'issued',
      sessionDeadline: new Date(REFRESHED_DEADLINE),
    });
    expect(statements).toHaveLength(3);
    expect(statements[1].text).toContain('FOR UPDATE');
    expect(hasStatement(statements, 'UPDATE uts.browser_sessions')).toBe(false);
    expect(statements[2].text).toContain('audit_events');
  });

  it('updates the session when the FOR UPDATE row is stale', async () => {
    const { tx, statements } = fakeDb({
      snapshot: sessionStateRow({ needs_touch: true }),
      lock: lockRow({ stale: true, deadline: DEADLINE, refreshed_deadline: REFRESHED_DEADLINE }),
      touched: { deadline: REFRESHED_DEADLINE },
    });
    await expect(mintBrowserToken(tx, mintInput(), null)).resolves.toMatchObject({
      outcome: 'issued',
      sessionDeadline: new Date(REFRESHED_DEADLINE),
    });
    expect(statements).toHaveLength(3);
    expect(statements[2].text).toContain('UPDATE uts.browser_sessions');
    expect(statements[2].text).toContain('audit_events');
  });

  it('preserves early refusal precedence without side effects', async () => {
    const unavailable = fakeDb({
      snapshot: sessionStateRow({ account_active: false, account_held: true }),
    });
    await expect(mintBrowserToken(unavailable.tx, mintInput(), null)).resolves.toEqual({
      outcome: 'temporarily_unavailable',
    });
    expect(unavailable.statements).toHaveLength(1);

    const replay = fakeDb({ snapshot: sessionStateRow({ proof_accepted: false }) });
    await expect(mintBrowserToken(replay.tx, mintInput(), null)).resolves.toEqual({
      outcome: 'assertion_replay',
    });
    expect(replay.statements).toHaveLength(1);

    const all = [...unavailable.statements, ...replay.statements];
    expect(hasStatement(all, 'audit_events')).toBe(false);
    expect(hasStatement(all, 'UPDATE uts.browser_sessions')).toBe(false);
  });

  it('rolls back on a prepared hold before returning org_denied', async () => {
    const { tx, statements } = fakeDb({ lock: lockRow({ held: true }) });
    await expectsRetryable(
      mintBrowserToken(tx, mintInput({ orgId: ORG_ID }), {
        kind: 'not_member',
        authorityVersion: 7,
      })
    );
    expect(statements).toHaveLength(2);
    expect(statements[1].text).toContain('uts.authority_holds');
    expect(hasStatement(statements, 'audit_events')).toBe(false);
  });

  it('rolls back on a newer subject operation before returning step_up_required', async () => {
    const { tx, statements } = fakeDb({ lock: lockRow({ version_fenced: true }) });
    await expectsRetryable(
      mintBrowserToken(tx, mintInput({ orgId: ORG_ID, stepUp: true }), memberAuthority)
    );
    expect(statements).toHaveLength(2);
    expect(statements[1].text).toContain('uts.subject_operations');
    expect(hasStatement(statements, 'audit_events')).toBe(false);
  });

  it('returns invalid_session when the locked handle is gone before org_denied or step_up', async () => {
    const denied = fakeDb({ lock: null });
    await expect(
      mintBrowserToken(denied.tx, mintInput({ orgId: ORG_ID }), {
        kind: 'not_member',
        authorityVersion: 7,
      })
    ).resolves.toEqual({ outcome: 'invalid_session' });
    expect(denied.statements).toHaveLength(2);

    const stepUp = fakeDb({ lock: null });
    await expect(
      mintBrowserToken(stepUp.tx, mintInput({ orgId: ORG_ID, stepUp: true }), memberAuthority)
    ).resolves.toEqual({ outcome: 'invalid_session' });
    expect(stepUp.statements).toHaveLength(2);
    expect(hasStatement([...denied.statements, ...stepUp.statements], 'audit_events')).toBe(false);
  });
});
