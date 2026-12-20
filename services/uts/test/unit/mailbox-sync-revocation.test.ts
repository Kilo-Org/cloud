import { eq, getTableName, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { UtsDb } from '../../src/db/client';
import { refreshGrants } from '../../src/db/schema';
import type * as GrantsEnd from '../../src/grants/end';
import type * as RevokeStoreModule from '../../src/subjects/revoke-store';
import { revokeMailboxAccess } from '../../src/subjects/mailbox-sync';

const mocks = vi.hoisted(() => ({
  revokeEmailCredentials: vi.fn(),
  revokePats: vi.fn(),
  revokeFirstPartyGrants: vi.fn(),
  revokeThirdPartyFamilies: vi.fn(),
}));

vi.mock('../../src/subjects/revoke-store', async importOriginal => ({
  ...(await importOriginal<typeof RevokeStoreModule>()),
  revokeEmailCredentials: mocks.revokeEmailCredentials,
  revokePats: mocks.revokePats,
}));

vi.mock('../../src/grants/end', async importOriginal => ({
  ...(await importOriginal<typeof GrantsEnd>()),
  revokeFirstPartyGrants: mocks.revokeFirstPartyGrants,
  revokeThirdPartyFamilies: mocks.revokeThirdPartyFamilies,
}));

const SUBJECT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORGANIZATION = 'org_required';
const dialect = new PgDialect();

type Compiled = { text: string; params: unknown[] };
type Statement =
  | { kind: 'execute'; text: string; params: unknown[] }
  | { kind: 'update'; table: string; text: string; params: unknown[] };
type ExecuteResponse = { match: RegExp; rows: Record<string, unknown>[] };

const state = {
  statements: [] as Statement[],
  updates: new Map<string, { rows?: unknown[]; rowCount?: number }>(),
  executes: [] as ExecuteResponse[],
};

beforeEach(() => {
  state.statements.length = 0;
  state.updates.clear();
  state.executes.length = 0;
  mocks.revokeEmailCredentials.mockReset();
  mocks.revokePats.mockReset();
  mocks.revokeFirstPartyGrants.mockReset();
  mocks.revokeThirdPartyFamilies.mockReset();
  mocks.revokeEmailCredentials.mockResolvedValue({
    revokedEmailPats: 2,
    flaggedEmailBotKeys: 1,
    revokedEmailCiTrustPolicies: 1,
    revokedEmailConsents: 1,
  });
  mocks.revokePats.mockResolvedValue(3);
  mocks.revokeFirstPartyGrants.mockResolvedValue([]);
  mocks.revokeThirdPartyFamilies.mockResolvedValue([]);
});

function fakeTx() {
  const execute = async (query: SQL) => {
    const compiled = dialect.sqlToQuery(query);
    state.statements.push({ kind: 'execute', text: compiled.sql, params: compiled.params });
    const response = state.executes.find(entry => entry.match.test(compiled.sql));
    return { rows: response?.rows ?? [], rowCount: response?.rows.length ?? 0 } as never;
  };
  const update = (table: unknown) => {
    const name = String(getTableName(table as never));
    let where: Compiled = { text: '', params: [] };
    const builder = {
      set() {
        return builder;
      },
      where(condition: SQL) {
        const compiled = dialect.sqlToQuery(condition);
        where = { text: compiled.sql, params: compiled.params };
        return builder;
      },
      returning() {
        return builder;
      },
      then<Result = unknown>(
        onFulfilled?: (value: unknown) => Result,
        onRejected?: (reason: unknown) => unknown
      ) {
        state.statements.push({ kind: 'update', table: name, ...where });
        const configured = state.updates.get(name);
        const value =
          configured?.rows !== undefined
            ? configured.rows
            : { rowCount: configured?.rowCount ?? 0 };
        return Promise.resolve(value).then(onFulfilled, onRejected);
      },
    };
    return builder;
  };
  return { tx: { execute, update } as unknown as UtsDb, execute };
}

function auditInserts(): Compiled[] {
  return state.statements.filter(
    statement =>
      statement.kind === 'execute' && /insert\s+into\s+"uts"\."audit_events"/i.test(statement.text)
  ) as Compiled[];
}

function statementsForTable(table: string): Statement[] {
  return state.statements.filter(statement => {
    if (statement.kind === 'update') return statement.table === table;
    return new RegExp(`(?:UPDATE|DELETE FROM) "uts"\\."${table}"`, 'i').test(statement.text);
  });
}

function configureRequiredSweep() {
  state.updates.set('browser_sessions', { rows: [{ email: true }, { email: false }] });
  state.updates.set('device_sessions', { rowCount: 1 });
  state.updates.set('workflow_grants', {
    rows: [{ id: 'workflow-1' }, { id: 'workflow-2' }, { id: 'workflow-3' }],
  });
  state.updates.set('sandbox_grants', { rowCount: 4 });
  state.executes.push(
    {
      match: /UPDATE "uts"\."device_codes"/,
      rows: [{ email_match: true }, { email_match: false }],
    },
    {
      match: /DELETE FROM "uts"\."authorization_codes"/,
      rows: [{ email_match: true }, { email_match: false }],
    }
  );
  mocks.revokeFirstPartyGrants.mockResolvedValue([
    { id: 'grant-email', root: true, sessionAmr: ['email_code'] },
    { id: 'grant-non-sso', root: true, sessionAmr: ['sso'] },
    { id: 'grant-widget', root: false, sessionAmr: ['email_code'] },
  ]);
  mocks.revokeThirdPartyFamilies.mockResolvedValue([
    { id: 'family-email', accountId: SUBJECT, amr: ['email_code'] },
    { id: 'family-non-sso', accountId: SUBJECT, amr: ['sso'] },
  ]);
}

describe('mailbox sync revocation sweep', () => {
  it('sweeps each credential table once on an SSO-required move and splits counts', async () => {
    configureRequiredSweep();
    const { tx } = fakeTx();

    const counts = await revokeMailboxAccess(
      tx,
      SUBJECT,
      'production',
      'credential',
      ORGANIZATION,
      true
    );

    expect(counts).toMatchObject({
      endedEmailSessions: 1,
      endedNonSsoSessions: 1,
      endedEmailDeviceGrants: 1,
      endedNonSsoGrants: 1,
      endedEmailThirdPartyFamilies: 1,
      endedNonSsoFamilies: 1,
      deniedEmailDeviceCodes: 1,
      deniedNonSsoDeviceCodes: 1,
      removedEmailAuthorizationCodes: 1,
      removedNonSsoAuthorizationCodes: 1,
      endedWorkflowGrants: 3,
      endedSandboxGrants: 4,
      revokedEmailPats: 2,
      revokedNonSsoPats: 3,
    });

    expect(statementsForTable('browser_sessions')).toHaveLength(1);
    expect(statementsForTable('device_sessions')).toHaveLength(1);
    expect(statementsForTable('device_codes')).toHaveLength(1);
    expect(statementsForTable('authorization_codes')).toHaveLength(1);
    expect(statementsForTable('workflow_grants')).toHaveLength(1);
    expect(statementsForTable('sandbox_grants')).toHaveLength(1);
    expect(mocks.revokeFirstPartyGrants).toHaveBeenCalledTimes(1);
    expect(mocks.revokeFirstPartyGrants).toHaveBeenCalledWith(
      tx,
      expect.anything(),
      'scim_mailbox_move',
      'credential'
    );
    expect(mocks.revokeThirdPartyFamilies).toHaveBeenCalledTimes(1);
    expect(mocks.revokeThirdPartyFamilies).toHaveBeenCalledWith(
      tx,
      expect.anything(),
      'scim_mailbox_move',
      'credential'
    );

    const deviceCodeSweep = statementsForTable('device_codes')[0];
    expect(deviceCodeSweep?.text).toMatch(/WITH matched/);
    expect(deviceCodeSweep?.text).toMatch(/FOR UPDATE/);
    expect(deviceCodeSweep?.text).toMatch(/amr = NULL/);
    expect(deviceCodeSweep?.text).toContain("'sso'");
    expect(deviceCodeSweep?.text).toContain('IS DISTINCT FROM');

    const browserSweep = statementsForTable('browser_sessions')[0];
    expect(browserSweep?.text).toContain("'sso'");
    expect(browserSweep?.text).toContain('IS DISTINCT FROM');
    expect(browserSweep?.text).toContain('email_link');

    const familyMatch = dialect.sqlToQuery(
      mocks.revokeThirdPartyFamilies.mock.calls[0]?.[1] as SQL
    ).sql;
    expect(familyMatch).toMatch(/NOT EXISTS/);
    expect(familyMatch).toContain('"third_party_consents"');
    expect(familyMatch).toContain('"gate_passes"');
  });

  it('batches workflow grant audit events into one multi-row insert', async () => {
    configureRequiredSweep();
    const { tx } = fakeTx();

    await revokeMailboxAccess(tx, SUBJECT, 'production', 'credential', ORGANIZATION, true);

    const audits = auditInserts();
    expect(audits).toHaveLength(1);
    expect(audits[0]?.text.match(/::jsonb/g)).toHaveLength(3);
    expect(audits[0]?.text).not.toContain('jsonb_set(');
    expect(audits[0]?.params).toContain('ai.kilo.uts.workflow_grant.revoked');
    expect(
      audits[0]?.params.some(
        param => typeof param === 'string' && param.includes('"grantId":"workflow-3"')
      )
    ).toBe(true);
  });

  it('keeps query count constant as revoked grant and family rows grow', async () => {
    configureRequiredSweep();
    const one = fakeTx();
    await revokeMailboxAccess(one.tx, SUBJECT, 'production', 'credential', ORGANIZATION, true);
    const baseline = state.statements.length;

    state.statements.length = 0;
    configureRequiredSweep();
    state.updates.set('workflow_grants', {
      rows: Array.from({ length: 12 }, (_, index) => ({ id: `workflow-${index}` })),
    });
    mocks.revokeFirstPartyGrants.mockResolvedValue(
      Array.from({ length: 12 }, (_, index) => ({
        id: `grant-${index}`,
        root: true,
        sessionAmr: ['email_code'],
      }))
    );
    mocks.revokeThirdPartyFamilies.mockResolvedValue(
      Array.from({ length: 12 }, (_, index) => ({
        id: `family-${index}`,
        accountId: SUBJECT,
        amr: ['email_code'],
      }))
    );
    const many = fakeTx();
    await revokeMailboxAccess(many.tx, SUBJECT, 'production', 'credential', ORGANIZATION, true);

    expect(state.statements.length).toBe(baseline);
  });

  it('executes non-revocation-feed writes before browser-session and revocation inserts', async () => {
    configureRequiredSweep();
    const { tx } = fakeTx();

    await revokeMailboxAccess(tx, SUBJECT, 'production', 'credential', ORGANIZATION, true);

    const browserIndex = state.statements.findIndex(
      statement => statement.kind === 'update' && statement.table === 'browser_sessions'
    );
    const firstFeedIndex = state.statements.findIndex(statement =>
      /INSERT INTO "uts"\."revocations"/i.test(statement.text)
    );
    expect(browserIndex).toBeGreaterThan(-1);
    expect(firstFeedIndex).toBeGreaterThan(browserIndex);
    for (const table of ['device_codes', 'authorization_codes']) {
      const index = state.statements.findIndex(
        statement =>
          statement.kind === 'execute' &&
          new RegExp(`(?:UPDATE|DELETE FROM) "uts"\\."${table}"`, 'i').test(statement.text)
      );
      expect(index, table).toBeGreaterThan(-1);
      expect(index, table).toBeLessThan(browserIndex);
      expect(index, table).toBeLessThan(firstFeedIndex);
    }
  });

  it('ends sandbox grants after browser-session and other revocation writes', async () => {
    configureRequiredSweep();
    const order: string[] = [];
    mocks.revokeEmailCredentials.mockImplementation(async () => {
      order.push('revokeEmailCredentials');
      return {
        revokedEmailPats: 2,
        flaggedEmailBotKeys: 1,
        revokedEmailCiTrustPolicies: 1,
        revokedEmailConsents: 1,
      };
    });
    mocks.revokePats.mockImplementation(async () => {
      order.push('revokePats');
      return 3;
    });
    const { tx } = fakeTx();
    const baseUpdate = tx.update.bind(tx);
    tx.update = ((table: unknown) => {
      const name = String(getTableName(table as never));
      order.push(`update:${name}`);
      return baseUpdate(table as never);
    }) as typeof tx.update;

    await revokeMailboxAccess(tx, SUBJECT, 'production', 'credential', ORGANIZATION, true);

    const indexOfUpdate = (table: string) =>
      state.statements.findIndex(
        statement => statement.kind === 'update' && statement.table === table
      );
    const browserIndex = indexOfUpdate('browser_sessions');
    const deviceIndex = indexOfUpdate('device_sessions');
    const workflowIndex = indexOfUpdate('workflow_grants');
    const sandboxIndex = indexOfUpdate('sandbox_grants');
    const firstFeedIndex = state.statements.findIndex(statement =>
      /INSERT INTO "uts"\."revocations"/i.test(statement.text)
    );
    expect(browserIndex).toBeGreaterThan(-1);
    expect(deviceIndex).toBeGreaterThan(browserIndex);
    expect(workflowIndex).toBeGreaterThan(deviceIndex);
    expect(firstFeedIndex).toBeGreaterThan(workflowIndex);
    expect(sandboxIndex).toBe(state.statements.length - 1);
    expect(sandboxIndex).toBeGreaterThan(firstFeedIndex);
    expect(order.indexOf('update:sandbox_grants')).toBeGreaterThan(
      order.indexOf('revokeEmailCredentials')
    );
    expect(order.indexOf('update:sandbox_grants')).toBeGreaterThan(order.indexOf('revokePats'));
  });

  it('keeps active email-proven-consent families for revokeEmailCredentials on SSO-required moves', async () => {
    configureRequiredSweep();
    const { tx } = fakeTx();

    await revokeMailboxAccess(tx, SUBJECT, 'production', 'conservative', ORGANIZATION, true);

    expect(mocks.revokeThirdPartyFamilies).toHaveBeenCalledWith(
      tx,
      expect.anything(),
      'scim_mailbox_move',
      'conservative'
    );
    const compiled = dialect.sqlToQuery(mocks.revokeThirdPartyFamilies.mock.calls[0]?.[1] as SQL);
    expect(compiled.sql).toContain('NOT EXISTS');
    expect(compiled.sql).toContain(
      'WHERE consent.id = "uts"."third_party_grant_families"."consent_id"'
    );
    expect(compiled.sql).toContain("AND consent.status = 'active'");
    expect(compiled.sql).toContain('"uts"."gate_passes" AS gp');
    expect(compiled.sql).toMatch(
      /"amr" && ARRAY\['email_link', 'email_code'\]::uts\.auth_method\[\]\s+or\s+\(/i
    );
    expect(compiled.params).toContain(SUBJECT);
    expect(mocks.revokeEmailCredentials).toHaveBeenCalledWith(tx, SUBJECT, 'production');
  });

  it('keeps the email-only predicate on ordinary moves without non-SSO counts', async () => {
    configureRequiredSweep();
    const { tx } = fakeTx();

    const counts = await revokeMailboxAccess(tx, SUBJECT, 'production', 'credential');

    expect(counts).not.toHaveProperty('endedNonSsoSessions');
    expect(counts).not.toHaveProperty('endedNonSsoGrants');
    expect(counts).not.toHaveProperty('revokedNonSsoPats');
    const browserSweep = statementsForTable('browser_sessions')[0];
    expect(browserSweep?.text).not.toContain("'sso'");
    expect(mocks.revokePats).not.toHaveBeenCalled();
    const familyMatch = dialect.sqlToQuery(
      mocks.revokeThirdPartyFamilies.mock.calls[0]?.[1] as SQL
    ).sql;
    expect(familyMatch).not.toMatch(/NOT EXISTS/);
    expect(familyMatch).not.toContain('"third_party_consents"');
  });

  it('passes conservative feed mode to batched grant revocation', async () => {
    configureRequiredSweep();
    const { tx } = fakeTx();

    await revokeMailboxAccess(tx, SUBJECT, 'production', 'conservative');

    expect(mocks.revokeFirstPartyGrants).toHaveBeenCalledWith(
      tx,
      expect.anything(),
      'scim_mailbox_move',
      'conservative'
    );
    expect(mocks.revokeThirdPartyFamilies).toHaveBeenCalledWith(
      tx,
      expect.anything(),
      'scim_mailbox_move',
      'conservative'
    );
  });
});

describe('revokeFirstPartyGrants', () => {
  type Row = {
    id: string;
    parent_grant_id: string | null;
    account_id: string;
    client_id: string;
    audit_environment: string | null;
    device_session_id: string;
    needs_feed: boolean;
    matched: boolean;
    session_amr: string[];
  };

  async function run(rows: Row[], feedMode: 'credential' | 'conservative') {
    const actual = await vi.importActual<typeof GrantsEnd>('../../src/grants/end');
    const queries: Compiled[] = [];
    const tx = {
      execute: async (query: SQL) => {
        const compiled = dialect.sqlToQuery(query);
        queries.push({ text: compiled.sql, params: compiled.params });
        if (/WITH RECURSIVE/i.test(compiled.sql)) return { rows, rowCount: rows.length } as never;
        if (/idle_expires_at/.test(compiled.sql)) {
          const live = rows.filter(row => row.needs_feed).map(row => ({ id: row.id }));
          return { rows: live, rowCount: live.length } as never;
        }
        return { rows: [], rowCount: 0 } as never;
      },
    } as unknown as UtsDb;
    const result = await actual.revokeFirstPartyGrants(
      tx,
      eq(refreshGrants.accountId, SUBJECT),
      'scim_mailbox_move',
      feedMode
    );
    return { result, queries };
  }

  const rows: Row[] = [
    {
      id: 'parent',
      parent_grant_id: null,
      account_id: SUBJECT,
      client_id: 'https://client.test/app',
      audit_environment: null,
      device_session_id: 'session-1',
      needs_feed: true,
      matched: true,
      session_amr: ['email_code'],
    },
    {
      id: 'widget',
      parent_grant_id: 'parent',
      account_id: SUBJECT,
      client_id: 'kilo-widget',
      audit_environment: 'production',
      device_session_id: 'session-1',
      needs_feed: false,
      matched: true,
      session_amr: ['email_code'],
    },
    {
      id: 'other',
      parent_grant_id: null,
      account_id: SUBJECT,
      client_id: 'https://client.test/other',
      audit_environment: null,
      device_session_id: 'session-2',
      needs_feed: true,
      matched: true,
      session_amr: ['sso'],
    },
    {
      id: 'orphan-widget',
      parent_grant_id: 'inactive-parent',
      account_id: SUBJECT,
      client_id: 'kilo-widget-2',
      audit_environment: 'production',
      device_session_id: 'session-2',
      needs_feed: false,
      matched: true,
      session_amr: ['sso'],
    },
  ];

  it('locks parents before widgets, batches cascade audits, and writes one feed insert', async () => {
    const { result, queries } = await run(rows, 'credential');

    const revoke = queries.find(query => /WITH RECURSIVE/i.test(query.text));
    expect(revoke?.text).toMatch(/ORDER BY grant_row\.parent_grant_id NULLS FIRST, grant_row\.id/);
    expect(revoke?.text).toMatch(/FOR NO KEY UPDATE OF grant_row/);
    expect(revoke?.text).toContain('session.amr::text[] AS session_amr');
    expect(queries.some(query => query.text.includes('idle_expires_at'))).toBe(true);

    expect(result).toEqual([
      { id: 'parent', accountId: SUBJECT, root: true, sessionAmr: ['email_code'] },
      { id: 'widget', accountId: SUBJECT, root: false, sessionAmr: ['email_code'] },
      { id: 'other', accountId: SUBJECT, root: true, sessionAmr: ['sso'] },
      { id: 'orphan-widget', accountId: SUBJECT, root: true, sessionAmr: ['sso'] },
    ]);

    const audits = queries.filter(query =>
      /insert\s+into\s+"uts"\."audit_events"/i.test(query.text)
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]?.text.match(/::jsonb/g)).toHaveLength(1);
    expect(audits[0]?.text).not.toContain('jsonb_set(');
    expect(audits[0]?.params).toContain('ai.kilo.uts.grant.revoked');
    expect(
      audits[0]?.params.some(
        param => typeof param === 'string' && param.includes('"grantId":"widget"')
      )
    ).toBe(true);
    expect(
      audits[0]?.params.some(
        param => typeof param === 'string' && param.includes('"grantId":"orphan-widget"')
      )
    ).toBe(false);

    const sessionUpdates = queries.filter(query =>
      /UPDATE "uts"\."device_sessions"/i.test(query.text)
    );
    expect(sessionUpdates).toHaveLength(1);
    expect(sessionUpdates[0]?.text).toContain('NOT EXISTS');

    const feedInserts = queries.filter(query =>
      /INSERT INTO "uts"\."revocations"/i.test(query.text)
    );
    expect(feedInserts).toHaveLength(1);
    expect(JSON.stringify(feedInserts[0]?.params)).toContain('parent');
    expect(JSON.stringify(feedInserts[0]?.params)).toContain('other');
    expect(JSON.stringify(feedInserts[0]?.params)).not.toContain('widget');
  });

  it('locks the matched seeds in an earlier statement than the recursive cascade', async () => {
    const { queries } = await run(rows, 'credential');

    const lockIndex = queries.findIndex(
      query => !/WITH RECURSIVE/i.test(query.text) && /FOR NO KEY UPDATE/i.test(query.text)
    );
    const cascadeIndex = queries.findIndex(query => /WITH RECURSIVE/i.test(query.text));
    expect(lockIndex).toBeGreaterThanOrEqual(0);
    expect(cascadeIndex).toBeGreaterThan(lockIndex);

    const lock = queries[lockIndex]!;
    expect(lock.text).toMatch(/SELECT[\s\S]*FROM "uts"\."refresh_grants"/i);
    expect(lock.text).toMatch(/ORDER BY .*"parent_grant_id" NULLS FIRST/);
    expect(lock.text).toMatch(/FOR NO KEY UPDATE\s*$/i);
    expect(lock.params).toContain(SUBJECT);
  });

  it('never reads idle_expires_at in conservative feed mode', async () => {
    const { queries } = await run(rows, 'conservative');
    expect(queries.some(query => query.text.includes('idle_expires_at'))).toBe(false);
  });
});
