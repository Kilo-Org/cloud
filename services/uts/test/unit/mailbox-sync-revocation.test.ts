import { eq, getTableName, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { UtsDb } from '../../src/db/client';
import { refreshGrants } from '../../src/db/schema';
import type * as GrantsEnd from '../../src/grants/end';
import type * as HeldEffects from '../../src/subjects/held-effects';
import type * as RevokeStoreModule from '../../src/subjects/revoke-store';
import { revokeMailboxAccess, syncPrimaryEmail } from '../../src/subjects/mailbox-sync';

const mocks = vi.hoisted(() => ({
  revokeEmailCredentials: vi.fn(),
  revokePats: vi.fn(),
  flagBotKeys: vi.fn(),
  revokeCiTrustPolicies: vi.fn(),
  revokeThirdPartyConsents: vi.fn(),
  revokeFirstPartyGrants: vi.fn(),
  revokeThirdPartyFamilies: vi.fn(),
  beginAuthorityEffect: vi.fn(),
}));

vi.mock('../../src/subjects/revoke-store', async importOriginal => ({
  ...(await importOriginal<typeof RevokeStoreModule>()),
  revokeEmailCredentials: mocks.revokeEmailCredentials,
  revokePats: mocks.revokePats,
  flagBotKeys: mocks.flagBotKeys,
  revokeCiTrustPolicies: mocks.revokeCiTrustPolicies,
  revokeThirdPartyConsents: mocks.revokeThirdPartyConsents,
}));

vi.mock('../../src/grants/end', async importOriginal => ({
  ...(await importOriginal<typeof GrantsEnd>()),
  revokeFirstPartyGrants: mocks.revokeFirstPartyGrants,
  revokeThirdPartyFamilies: mocks.revokeThirdPartyFamilies,
}));

vi.mock('../../src/subjects/held-effects', async importOriginal => ({
  ...(await importOriginal<typeof HeldEffects>()),
  beginAuthorityEffect: mocks.beginAuthorityEffect,
}));

const SUBJECT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORGANIZATION = 'org_required';
const dialect = new PgDialect();

type Compiled = { text: string; params: unknown[] };
type Statement =
  | { kind: 'execute'; text: string; params: unknown[] }
  | { kind: 'update'; table: string; text: string; params: unknown[] }
  | { kind: 'delete'; table: string; text: string; params: unknown[] };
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
  mocks.flagBotKeys.mockReset();
  mocks.revokeCiTrustPolicies.mockReset();
  mocks.revokeThirdPartyConsents.mockReset();
  mocks.revokeFirstPartyGrants.mockReset();
  mocks.revokeThirdPartyFamilies.mockReset();
  mocks.revokeEmailCredentials.mockResolvedValue({
    revokedEmailPats: 2,
    flaggedEmailBotKeys: 1,
    revokedEmailCiTrustPolicies: 1,
    revokedEmailConsents: 1,
  });
  mocks.revokePats.mockResolvedValue(3);
  mocks.flagBotKeys.mockResolvedValue(2);
  mocks.revokeCiTrustPolicies.mockResolvedValue(2);
  mocks.revokeThirdPartyConsents.mockResolvedValue(2);
  mocks.revokeFirstPartyGrants.mockResolvedValue([]);
  mocks.revokeThirdPartyFamilies.mockResolvedValue([]);
  mocks.beginAuthorityEffect.mockReset();
  mocks.beginAuthorityEffect.mockResolvedValue({ kind: 'unheld' });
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
  const remove = (table: unknown) => {
    const name = String(getTableName(table as never));
    let where: Compiled = { text: '', params: [] };
    const builder = {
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
        state.statements.push({ kind: 'delete', table: name, ...where });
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
  return { tx: { execute, update, delete: remove } as unknown as UtsDb, execute };
}

function auditInserts(): Compiled[] {
  return state.statements.filter(
    statement =>
      statement.kind === 'execute' && /insert\s+into\s+"uts"\."audit_events"/i.test(statement.text)
  ) as Compiled[];
}

function revocationInserts(): Compiled[] {
  return state.statements.filter(
    statement =>
      statement.kind === 'execute' && /INSERT INTO "uts"\."revocations"/i.test(statement.text)
  ) as Compiled[];
}

function statementsForTable(table: string): Statement[] {
  return state.statements.filter(statement => {
    if (statement.kind === 'update' || statement.kind === 'delete') {
      return statement.table === table;
    }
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
  state.updates.set('session_ingest_runtime_parents', { rows: [{ id: 'runtime-parent-1' }] });
  state.updates.set('runtime_delegations', { rows: [{ id: 'runtime-delegation-1' }] });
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
      endedRuntimeLeases: 2,
      revokedEmailPats: 2,
      revokedNonSsoPats: 3,
      flaggedNonSsoBotKeys: 2,
      revokedNonSsoCiTrustPolicies: 2,
      revokedNonSsoConsents: 2,
    });

    expect(mocks.flagBotKeys).toHaveBeenCalledWith(tx, SUBJECT, 'production', 'scim_mailbox_move');
    expect(mocks.revokeCiTrustPolicies).toHaveBeenCalledWith(tx, SUBJECT);
    expect(mocks.revokeThirdPartyConsents).toHaveBeenCalledWith(
      tx,
      SUBJECT,
      undefined,
      'credential',
      ORGANIZATION
    );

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

    const runtimeParentSweep = statementsForTable('session_ingest_runtime_parents');
    expect(runtimeParentSweep).toHaveLength(1);
    expect(runtimeParentSweep[0]?.text).toContain('ended_at');
    expect(runtimeParentSweep[0]?.params).toContain(SUBJECT);
    const delegationSweep = statementsForTable('runtime_delegations');
    expect(delegationSweep).toHaveLength(1);
    expect(delegationSweep[0]).toMatchObject({ kind: 'delete', table: 'runtime_delegations' });
    expect(delegationSweep[0]?.params).toContain(SUBJECT);

    const revocationWrites = revocationInserts();
    const runtimeRevocation = revocationWrites.find(row => row.text.includes("'runtime_lease'"));
    expect(runtimeRevocation).toBeDefined();
    expect(JSON.stringify(runtimeRevocation?.params)).toContain('runtime-parent-1');
    expect(JSON.stringify(runtimeRevocation?.params)).toContain('runtime-delegation-1');
    expect(revocationWrites.some(row => /revoked_before/i.test(row.text))).toBe(false);
    expect(statementsForTable('accounts')).toHaveLength(0);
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
    state.updates.set('session_ingest_runtime_parents', {
      rows: Array.from({ length: 12 }, (_, index) => ({ id: `runtime-parent-${index}` })),
    });
    state.updates.set('runtime_delegations', {
      rows: Array.from({ length: 12 }, (_, index) => ({ id: `runtime-delegation-${index}` })),
    });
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
    const runtimeParentIndex = state.statements.findIndex(
      statement =>
        statement.kind === 'update' && statement.table === 'session_ingest_runtime_parents'
    );
    const delegationIndex = state.statements.findIndex(
      statement => statement.kind === 'delete' && statement.table === 'runtime_delegations'
    );
    expect(runtimeParentIndex).toBeGreaterThan(-1);
    expect(delegationIndex).toBeGreaterThan(runtimeParentIndex);
    expect(delegationIndex).toBeLessThan(browserIndex);
    expect(delegationIndex).toBeLessThan(firstFeedIndex);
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
    mocks.flagBotKeys.mockImplementation(async () => {
      order.push('flagBotKeys');
      return 2;
    });
    mocks.revokeCiTrustPolicies.mockImplementation(async () => {
      order.push('revokeCiTrustPolicies');
      return 2;
    });
    mocks.revokeThirdPartyConsents.mockImplementation(async () => {
      order.push('revokeThirdPartyConsents');
      return 2;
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
    const runtimeParentIndex = indexOfUpdate('session_ingest_runtime_parents');
    const delegationIndex = state.statements.findIndex(
      statement => statement.kind === 'delete' && statement.table === 'runtime_delegations'
    );
    const runtimeFeedIndex = state.statements.findIndex(
      statement => statement.kind === 'execute' && /'runtime_lease'/.test(statement.text)
    );
    const sandboxIndex = indexOfUpdate('sandbox_grants');
    const firstFeedIndex = state.statements.findIndex(statement =>
      /INSERT INTO "uts"\."revocations"/i.test(statement.text)
    );
    expect(browserIndex).toBeGreaterThan(-1);
    expect(runtimeParentIndex).toBeGreaterThan(-1);
    expect(runtimeParentIndex).toBeLessThan(browserIndex);
    expect(delegationIndex).toBeGreaterThan(runtimeParentIndex);
    expect(delegationIndex).toBeLessThan(browserIndex);
    expect(deviceIndex).toBeGreaterThan(browserIndex);
    expect(workflowIndex).toBeGreaterThan(deviceIndex);
    expect(firstFeedIndex).toBeGreaterThan(workflowIndex);
    expect(runtimeFeedIndex).toBeGreaterThan(delegationIndex);
    expect(runtimeFeedIndex).toBeGreaterThan(firstFeedIndex);
    expect(sandboxIndex).toBeGreaterThan(runtimeFeedIndex);
    expect(sandboxIndex).toBe(state.statements.length - 1);
    const sandboxOrder = order.indexOf('update:sandbox_grants');
    expect(sandboxOrder).toBeGreaterThan(-1);
    expect(order.at(-1)).toBe('update:sandbox_grants');
    expect(order.indexOf('update:session_ingest_runtime_parents')).toBeLessThan(sandboxOrder);
    expect(order.indexOf('update:session_ingest_runtime_parents')).toBeLessThan(
      order.indexOf('update:browser_sessions')
    );
    for (const event of [
      'revokeEmailCredentials',
      'revokePats',
      'flagBotKeys',
      'revokeCiTrustPolicies',
      'revokeThirdPartyConsents',
    ]) {
      expect(order.indexOf(event), event).toBeGreaterThan(-1);
      expect(sandboxOrder, event).toBeGreaterThan(order.indexOf(event));
    }
  });

  it('revokes non-email credentials and consents on SSO-required moves only', async () => {
    configureRequiredSweep();
    const order: string[] = [];
    mocks.flagBotKeys.mockImplementation(async () => {
      order.push('flagBotKeys');
      return 2;
    });
    mocks.revokeCiTrustPolicies.mockImplementation(async () => {
      order.push('revokeCiTrustPolicies');
      return 2;
    });
    mocks.revokeThirdPartyConsents.mockImplementation(async () => {
      order.push('revokeThirdPartyConsents');
      return 2;
    });
    const required = fakeTx();
    const baseUpdate = required.tx.update.bind(required.tx);
    required.tx.update = ((table: unknown) => {
      const name = String(getTableName(table as never));
      order.push(`update:${name}`);
      return baseUpdate(table as never);
    }) as typeof required.tx.update;

    await revokeMailboxAccess(
      required.tx,
      SUBJECT,
      'production',
      'conservative',
      ORGANIZATION,
      true
    );

    expect(mocks.flagBotKeys).toHaveBeenCalledWith(
      required.tx,
      SUBJECT,
      'production',
      'scim_mailbox_move'
    );
    expect(mocks.revokeCiTrustPolicies).toHaveBeenCalledWith(required.tx, SUBJECT);
    expect(mocks.revokeThirdPartyConsents).toHaveBeenCalledWith(
      required.tx,
      SUBJECT,
      undefined,
      'conservative',
      ORGANIZATION
    );
    const sandboxIndex = state.statements.findIndex(
      statement => statement.kind === 'update' && statement.table === 'sandbox_grants'
    );
    expect(sandboxIndex).toBeGreaterThan(-1);
    expect(revocationInserts().some(row => /revoked_before/i.test(row.text))).toBe(false);
    expect(statementsForTable('accounts')).toHaveLength(0);
    for (const event of ['flagBotKeys', 'revokeCiTrustPolicies', 'revokeThirdPartyConsents']) {
      expect(order.indexOf(event), event).toBeGreaterThan(-1);
      expect(order.indexOf('update:sandbox_grants'), event).toBeGreaterThan(order.indexOf(event));
    }

    state.statements.length = 0;
    mocks.flagBotKeys.mockReset();
    mocks.revokeCiTrustPolicies.mockReset();
    mocks.revokeThirdPartyConsents.mockReset();
    mocks.flagBotKeys.mockResolvedValue(2);
    mocks.revokeCiTrustPolicies.mockResolvedValue(2);
    mocks.revokeThirdPartyConsents.mockResolvedValue(2);
    configureRequiredSweep();
    const ordinary = fakeTx();

    const counts = await revokeMailboxAccess(ordinary.tx, SUBJECT, 'production', 'conservative');

    expect(mocks.flagBotKeys).not.toHaveBeenCalled();
    expect(mocks.revokeCiTrustPolicies).not.toHaveBeenCalled();
    expect(mocks.revokeThirdPartyConsents).not.toHaveBeenCalled();
    expect(counts).not.toHaveProperty('flaggedNonSsoBotKeys');
    expect(counts).not.toHaveProperty('revokedNonSsoCiTrustPolicies');
    expect(counts).not.toHaveProperty('revokedNonSsoConsents');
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
    expect(counts).not.toHaveProperty('flaggedNonSsoBotKeys');
    expect(counts).not.toHaveProperty('revokedNonSsoCiTrustPolicies');
    expect(counts).not.toHaveProperty('revokedNonSsoConsents');
    expect(mocks.flagBotKeys).not.toHaveBeenCalled();
    expect(mocks.revokeCiTrustPolicies).not.toHaveBeenCalled();
    expect(mocks.revokeThirdPartyConsents).not.toHaveBeenCalled();
    const browserSweep = statementsForTable('browser_sessions')[0];
    expect(browserSweep?.text).not.toContain("'sso'");
    expect(mocks.revokePats).not.toHaveBeenCalled();
    expect(counts.endedRuntimeLeases).toBe(2);
    expect(statementsForTable('session_ingest_runtime_parents')).toHaveLength(1);
    expect(statementsForTable('runtime_delegations')).toHaveLength(1);
    expect(revocationInserts().some(row => row.text.includes("'runtime_lease'"))).toBe(true);
    expect(revocationInserts().some(row => /revoked_before/i.test(row.text))).toBe(false);
    expect(statementsForTable('accounts')).toHaveLength(0);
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

type StoreQuery = {
  op: 'select' | 'update' | 'execute';
  table?: string;
  sql: string;
  params: unknown[];
};

function storeTx(doomed: { id: string }[], events: string[]) {
  const queries: StoreQuery[] = [];
  const tx = {
    select() {
      let from = '';
      let where = { sql: '', params: [] as unknown[] };
      const builder = {
        from(table: unknown) {
          from = String(getTableName(table as never));
          return builder;
        },
        where(condition: SQL) {
          const compiled = dialect.sqlToQuery(condition);
          where = { sql: compiled.sql, params: compiled.params };
          return builder;
        },
        then<Result = unknown>(
          onFulfilled?: (value: unknown) => Result,
          onRejected?: (reason: unknown) => unknown
        ) {
          events.push(`select:${from}`);
          queries.push({ op: 'select', table: from, ...where });
          const rows = from === 'third_party_consents' ? doomed : [];
          return Promise.resolve(rows).then(onFulfilled, onRejected);
        },
      };
      return builder;
    },
    update(table: unknown) {
      const name = String(getTableName(table as never));
      let hasReturning = false;
      let where = { sql: '', params: [] as unknown[] };
      const builder = {
        set() {
          return builder;
        },
        where(condition: SQL) {
          const compiled = dialect.sqlToQuery(condition);
          where = { sql: compiled.sql, params: compiled.params };
          return builder;
        },
        returning() {
          hasReturning = true;
          return builder;
        },
        then<Result = unknown>(
          onFulfilled?: (value: unknown) => Result,
          onRejected?: (reason: unknown) => unknown
        ) {
          events.push(`update:${name}`);
          queries.push({ op: 'update', table: name, ...where });
          let value: unknown = { rowCount: 1 };
          if (name === 'org_bot_keys' && hasReturning) {
            value = [
              {
                id: 'bot-key-1',
                org: SUBJECT,
                tokenHash: new Uint8Array(32),
                stopsAt: '2026-12-27T00:00:00Z',
              },
            ];
          } else if (name === 'third_party_consents') {
            value = { rowCount: doomed.length };
          }
          return Promise.resolve(value).then(onFulfilled, onRejected);
        },
      };
      return builder;
    },
    execute(query: SQL) {
      const compiled = dialect.sqlToQuery(query);
      queries.push({ op: 'execute', ...compiled });
      events.push('execute');
      return Promise.resolve({ rows: [], rowCount: 0 });
    },
  };
  return { tx: tx as unknown as UtsDb, queries };
}

describe('revoke-store non-email sweep primitives', () => {
  it('revokes active families before all active consents and forwards the feed mode', async () => {
    const actual = await vi.importActual<typeof RevokeStoreModule>(
      '../../src/subjects/revoke-store'
    );
    const events: string[] = [];
    const familyCalls: unknown[][] = [];
    mocks.revokeThirdPartyFamilies.mockImplementation(async (...args: unknown[]) => {
      events.push('revokeThirdPartyFamilies');
      familyCalls.push(args);
      return [];
    });
    const { tx, queries } = storeTx([{ id: 'consent-1' }, { id: 'consent-2' }], events);

    const count = await actual.revokeThirdPartyConsents(tx, SUBJECT, undefined, 'conservative');

    expect(count).toBe(2);
    expect(events).toEqual([
      'select:third_party_consents',
      'revokeThirdPartyFamilies',
      'update:third_party_consents',
    ]);
    const consentQueries = queries.filter(query => query.table === 'third_party_consents');
    expect(consentQueries).toHaveLength(2);
    for (const query of consentQueries) {
      expect(query.sql).not.toContain('gate_passes');
      expect(query.params).toContain(SUBJECT);
    }
    expect(familyCalls).toHaveLength(1);
    expect(familyCalls[0]?.[0]).toBe(tx);
    expect(familyCalls[0]?.[2]).toBe('scim_mailbox_move');
    expect(familyCalls[0]?.[3]).toBe('conservative');
    const familyWhere = dialect.sqlToQuery(familyCalls[0]?.[1] as SQL);
    expect(familyWhere.sql).toContain('"third_party_grant_families"."consent_id"');
    expect(familyWhere.params).toEqual(expect.arrayContaining(['consent-1', 'consent-2']));
  });

  it('scopes third-party consents to email-proven gate passes when requested', async () => {
    const actual = await vi.importActual<typeof RevokeStoreModule>(
      '../../src/subjects/revoke-store'
    );
    const events: string[] = [];
    mocks.revokeThirdPartyFamilies.mockResolvedValue([]);
    const { tx, queries } = storeTx([{ id: 'consent-email' }], events);

    await actual.revokeThirdPartyConsents(tx, SUBJECT, 'email');

    const consentQueries = queries.filter(query => query.table === 'third_party_consents');
    expect(consentQueries).toHaveLength(2);
    for (const query of consentQueries) {
      expect(query.sql).toContain('gate_passes');
      expect(query.sql).toContain('email_link');
      expect(query.sql).toContain('email_code');
    }
    expect(mocks.revokeThirdPartyFamilies).toHaveBeenCalledWith(
      tx,
      expect.anything(),
      'scim_mailbox_move',
      'credential'
    );
  });

  it('keeps consents approved through the named organization SSO while sweeping the rest', async () => {
    const actual = await vi.importActual<typeof RevokeStoreModule>(
      '../../src/subjects/revoke-store'
    );
    const events: string[] = [];
    mocks.revokeThirdPartyFamilies.mockResolvedValue([]);
    const { tx, queries } = storeTx([{ id: 'consent-other' }], events);

    const count = await actual.revokeThirdPartyConsents(
      tx,
      SUBJECT,
      undefined,
      'conservative',
      'org_required'
    );

    expect(count).toBe(1);
    const consentQueries = queries.filter(query => query.table === 'third_party_consents');
    expect(consentQueries).toHaveLength(2);
    for (const query of consentQueries) {
      expect(query.sql).toContain('NOT (EXISTS');
      expect(query.sql).toContain('gate_passes');
      expect(query.sql).toContain('browser_sessions');
      expect(query.sql).toContain('device_sessions');
      expect(query.sql).toContain('sso_organization_id');
      expect(query.params).toContain('org_required');
    }
    expect(mocks.revokeThirdPartyFamilies).toHaveBeenCalledWith(
      tx,
      expect.anything(),
      'scim_mailbox_move',
      'conservative'
    );
  });

  it('revokes every active CI trust policy unless email proof is requested', async () => {
    const actual = await vi.importActual<typeof RevokeStoreModule>(
      '../../src/subjects/revoke-store'
    );
    const unscoped = storeTx([], []);
    await expect(actual.revokeCiTrustPolicies(unscoped.tx, SUBJECT)).resolves.toBe(1);
    const unscopedWhere = unscoped.queries.find(query => query.table === 'ci_trust_policies');
    expect(unscopedWhere?.sql).not.toContain('gate_passes');
    expect(unscopedWhere?.params).toContain(SUBJECT);

    const scoped = storeTx([], []);
    await expect(actual.revokeCiTrustPolicies(scoped.tx, SUBJECT, 'email')).resolves.toBe(1);
    const scopedWhere = scoped.queries.find(query => query.table === 'ci_trust_policies');
    expect(scopedWhere?.sql).toContain('gate_passes');
    expect(scopedWhere?.params).toContain(SUBJECT);
  });

  it('flags only personal-creator bot keys when unscoped and audits each flag', async () => {
    const actual = await vi.importActual<typeof RevokeStoreModule>(
      '../../src/subjects/revoke-store'
    );
    const { tx, queries } = storeTx([], []);

    const count = await actual.flagBotKeys(tx, SUBJECT, 'production', 'scim_mailbox_move');

    expect(count).toBe(1);
    const update = queries.find(query => query.op === 'update' && query.table === 'org_bot_keys');
    expect(update?.sql).toMatch(/"bot_user_id"\s+is\s+null/i);
    expect(update?.sql).not.toContain('gate_passes');
    expect(update?.params).toEqual(expect.arrayContaining([SUBJECT, 'active', 'kept']));
    const audit = queries.find(
      query => query.op === 'execute' && query.params.includes('ai.kilo.uts.bot_key.flagged')
    );
    expect(audit).toBeDefined();
    expect(JSON.stringify(audit?.params)).toContain('bot-key-1');
  });
});

describe('email AMR classification', () => {
  it('derives SQL membership and AMR classification from one canonical method list', async () => {
    const { EMAIL_AMR_METHODS, emailAmr, hasEmailAmr } =
      await import('../../src/subjects/email-amr');

    expect(EMAIL_AMR_METHODS).toEqual(['email_link', 'email_code']);
    expect(dialect.sqlToQuery(emailAmr).sql).toBe(
      "ARRAY['email_link', 'email_code']::uts.auth_method[]"
    );
    for (const method of EMAIL_AMR_METHODS) {
      expect(hasEmailAmr([method])).toBe(true);
      expect(hasEmailAmr(['oauth', method])).toBe(true);
    }
    expect(hasEmailAmr(['oauth', 'sso'])).toBe(false);
  });
});

describe('mailbox sync SCIM revocation and email code consumption', () => {
  const OLD_EMAIL = 'old@example.test';
  const NEW_EMAIL = 'new@example.test';

  type SyncStatement =
    | { kind: 'execute'; text: string; params: unknown[] }
    | { kind: 'update'; table: string; text: string; params: unknown[] }
    | { kind: 'delete'; table: string; text: string; params: unknown[] };

  type SyncConfig = {
    account?: { email: string; version: string };
    tombstones?: { operation: string; reason: string; version: string }[];
    removedEmailMethods?: number;
    passkey?: boolean;
    method?: boolean;
    workos?: { connectionId: string | null; verifiedEmail: string | null }[];
  };

  function syncFakeTx(config: SyncConfig) {
    const statements: SyncStatement[] = [];
    const selectRows = (table: string): unknown[] => {
      switch (table) {
        case 'accounts':
          return config.account ? [config.account] : [];
        case 'pending_mailbox_moves':
          return [];
        case 'subject_tombstones':
          return config.tombstones ?? [];
        case 'sign_in_methods':
          return config.workos ?? [];
        case 'unconfirmed_mailbox_receipts':
        case 'subject_operations':
        case 'passkey_credentials':
        case 'revocations':
          return [];
        default:
          return [];
      }
    };
    const updateResult = (table: string, returning: boolean) => {
      if (table === 'session_ingest_runtime_parents') {
        return returning ? [{ id: 'runtime-parent-1' }] : { rowCount: 1 };
      }
      if (returning || table === 'browser_sessions' || table === 'workflow_grants') return [];
      return { rowCount: 0 };
    };
    const tx = {
      execute: async (query: SQL) => {
        const compiled = dialect.sqlToQuery(query);
        statements.push({ kind: 'execute', text: compiled.sql, params: compiled.params });
        if (/has_column_privilege/i.test(compiled.sql)) {
          return { rows: [{ allowed: true }], rowCount: 1 } as never;
        }
        if (/otherPending/.test(compiled.sql)) {
          return {
            rows: [{ otherPending: false, anyPending: false, holder: false, otherMethod: false }],
            rowCount: 1,
          } as never;
        }
        if (/AS passkey/i.test(compiled.sql)) {
          return {
            rows: [{ passkey: config.passkey ?? false, method: config.method ?? false }],
            rowCount: 1,
          } as never;
        }
        return { rows: [], rowCount: 0 } as never;
      },
      select() {
        let table = '';
        let condition: Compiled = { text: '', params: [] };
        const builder = {
          from(tableValue: unknown) {
            table = String(getTableName(tableValue as never));
            return builder;
          },
          innerJoin() {
            return builder;
          },
          where(query: SQL) {
            const compiled = dialect.sqlToQuery(query);
            condition = { text: compiled.sql, params: compiled.params };
            return builder;
          },
          orderBy() {
            return builder;
          },
          limit() {
            return builder;
          },
          for() {
            return builder;
          },
          then<Result = unknown>(
            onFulfilled?: (value: unknown) => Result,
            onRejected?: (reason: unknown) => unknown
          ) {
            void condition;
            return Promise.resolve(selectRows(table)).then(onFulfilled, onRejected);
          },
        };
        return builder;
      },
      update(tableValue: unknown) {
        const table = String(getTableName(tableValue as never));
        let returning = false;
        let condition: Compiled = { text: '', params: [] };
        const builder = {
          set() {
            return builder;
          },
          where(query: SQL) {
            const compiled = dialect.sqlToQuery(query);
            condition = { text: compiled.sql, params: compiled.params };
            return builder;
          },
          returning() {
            returning = true;
            return builder;
          },
          then<Result = unknown>(
            onFulfilled?: (value: unknown) => Result,
            onRejected?: (reason: unknown) => unknown
          ) {
            statements.push({ kind: 'update', table, ...condition });
            return Promise.resolve(updateResult(table, returning)).then(onFulfilled, onRejected);
          },
        };
        return builder;
      },
      delete(tableValue: unknown) {
        const table = String(getTableName(tableValue as never));
        let returning = false;
        let condition: Compiled = { text: '', params: [] };
        const builder = {
          where(query: SQL) {
            const compiled = dialect.sqlToQuery(query);
            condition = { text: compiled.sql, params: compiled.params };
            return builder;
          },
          returning() {
            returning = true;
            return builder;
          },
          then<Result = unknown>(
            onFulfilled?: (value: unknown) => Result,
            onRejected?: (reason: unknown) => unknown
          ) {
            statements.push({ kind: 'delete', table, ...condition });
            const rowCount = table === 'sign_in_methods' ? (config.removedEmailMethods ?? 0) : 0;
            const value =
              returning && table === 'runtime_delegations'
                ? [{ id: 'runtime-delegation-1' }]
                : { rowCount };
            return Promise.resolve(value).then(onFulfilled, onRejected);
          },
        };
        return builder;
      },
    };
    return { tx: tx as unknown as UtsDb, statements };
  }

  function emailCodeUpdates(statements: SyncStatement[]) {
    return statements.filter(
      statement => statement.kind === 'update' && statement.table === 'email_codes'
    );
  }

  function syncInput(
    overrides: Partial<Parameters<typeof syncPrimaryEmail>[1]> = {}
  ): Parameters<typeof syncPrimaryEmail>[1] {
    return {
      environment: 'production',
      workload: 'web',
      operationId: '0190f6c2-0000-7000-8000-000000000001',
      subject: SUBJECT,
      primaryEmail: NEW_EMAIL,
      actor: 'system:scim',
      sourceVersion: 2,
      ...overrides,
    };
  }

  it('fully revokes a non-SSO SCIM move even without a removed email method', async () => {
    const { tx, statements } = syncFakeTx({
      account: { email: OLD_EMAIL, version: '1' },
      removedEmailMethods: 0,
      passkey: true,
    });

    const result = await syncPrimaryEmail(tx, syncInput({ actor: 'system:scim-mailbox-move' }), {
      kind: 'not_required',
    });

    expect(result).toMatchObject({ outcome: 'applied' });
    expect(mocks.revokePats).toHaveBeenCalledWith(tx, SUBJECT, 'scim_mailbox_move', 'production');
    expect(mocks.flagBotKeys).toHaveBeenCalledWith(tx, SUBJECT, 'production', 'scim_mailbox_move');
    expect(mocks.revokeCiTrustPolicies).toHaveBeenCalledWith(tx, SUBJECT);
    expect(mocks.revokeThirdPartyConsents).toHaveBeenCalledWith(
      tx,
      SUBJECT,
      undefined,
      'credential',
      null
    );
    const updates = emailCodeUpdates(statements);
    expect(updates).toHaveLength(1);
    expect(updates[0]?.params).toEqual(expect.arrayContaining([OLD_EMAIL, NEW_EMAIL]));
    expect(
      statements.some(
        statement =>
          statement.kind === 'update' && statement.table === 'session_ingest_runtime_parents'
      )
    ).toBe(true);
    expect(
      statements.some(
        statement => statement.kind === 'delete' && statement.table === 'runtime_delegations'
      )
    ).toBe(true);
    const runtimeRevocation = statements.find(
      statement => statement.kind === 'execute' && /'runtime_lease'/.test(statement.text)
    );
    expect(runtimeRevocation).toBeDefined();
    expect(JSON.stringify(runtimeRevocation?.params)).toContain('runtime-parent-1');
    expect(JSON.stringify(runtimeRevocation?.params)).toContain('runtime-delegation-1');
    expect(
      statements.some(
        statement => statement.kind === 'execute' && /revoked_before/i.test(statement.text)
      )
    ).toBe(false);
    const runtimeParentIndex = statements.findIndex(
      statement =>
        statement.kind === 'update' && statement.table === 'session_ingest_runtime_parents'
    );
    const delegationIndex = statements.findIndex(
      statement => statement.kind === 'delete' && statement.table === 'runtime_delegations'
    );
    const firstRevocationIndex = statements.findIndex(
      statement =>
        statement.kind === 'execute' && /INSERT INTO "uts"\."revocations"/i.test(statement.text)
    );
    expect(runtimeParentIndex).toBeGreaterThan(-1);
    expect(delegationIndex).toBeGreaterThan(runtimeParentIndex);
    expect(delegationIndex).toBeLessThan(firstRevocationIndex);
  });

  it('revokes without organization SSO exemption on an SSO-required SCIM move', async () => {
    const { tx, statements } = syncFakeTx({
      account: { email: OLD_EMAIL, version: '1' },
      removedEmailMethods: 0,
      workos: [{ connectionId: 'conn_1', verifiedEmail: NEW_EMAIL }],
    });

    const result = await syncPrimaryEmail(
      tx,
      syncInput({ actor: 'system:scim-mailbox-move' }),
      { kind: 'required', orgId: ORGANIZATION, workosOrganizationId: ORGANIZATION },
      new Map([
        [
          'conn_1',
          {
            kind: 'ok' as const,
            appOrganizationId: ORGANIZATION,
            workosOrganizationId: ORGANIZATION,
            verifiedDomains: new Set(['example.test']),
          },
        ],
      ])
    );

    expect(result).toMatchObject({ outcome: 'applied' });
    expect(mocks.revokePats).toHaveBeenCalledWith(tx, SUBJECT, 'scim_mailbox_move', 'production');
    expect(mocks.flagBotKeys).toHaveBeenCalledWith(tx, SUBJECT, 'production', 'scim_mailbox_move');
    expect(mocks.revokeCiTrustPolicies).toHaveBeenCalledWith(tx, SUBJECT);
    expect(mocks.revokeThirdPartyConsents).toHaveBeenCalledWith(
      tx,
      SUBJECT,
      undefined,
      'credential',
      null
    );
    const browserSweep = statements.find(
      statement => statement.kind === 'update' && statement.table === 'browser_sessions'
    );
    expect(browserSweep?.params).not.toContain(ORGANIZATION);
    expect(browserSweep?.text).not.toContain('IS DISTINCT FROM');
  });

  it('consumes pending email codes for both addresses on a changed-destination move', async () => {
    const { tx, statements } = syncFakeTx({
      account: { email: OLD_EMAIL, version: '1' },
      removedEmailMethods: 0,
    });

    const result = await syncPrimaryEmail(tx, syncInput());

    expect(result).toMatchObject({ outcome: 'applied' });
    const updates = emailCodeUpdates(statements);
    expect(updates).toHaveLength(1);
    expect(updates[0]?.params).toEqual(expect.arrayContaining([OLD_EMAIL, NEW_EMAIL]));
  });

  it('consumes pending email codes on a same-address unconfirmed move', async () => {
    const { tx, statements } = syncFakeTx({
      account: { email: OLD_EMAIL, version: '1' },
      removedEmailMethods: 0,
      passkey: true,
    });

    const result = await syncPrimaryEmail(
      tx,
      syncInput({ primaryEmail: OLD_EMAIL, move: 'unconfirmed' })
    );

    expect(result).toMatchObject({
      outcome: 'already_applied',
      mailboxMove: 'unconfirmed',
      mailboxAction: 'confirm_with_existing_method',
    });
    const updates = emailCodeUpdates(statements);
    expect(updates).toHaveLength(1);
    expect(updates[0]?.params).toContain(OLD_EMAIL);
  });

  it('sweeps SCIM access on a same-address unconfirmed move without a removed email method', async () => {
    const { tx } = syncFakeTx({
      account: { email: OLD_EMAIL, version: '1' },
      removedEmailMethods: 0,
      passkey: true,
    });

    const result = await syncPrimaryEmail(
      tx,
      syncInput({
        actor: 'system:scim-mailbox-move',
        primaryEmail: OLD_EMAIL,
        move: 'unconfirmed',
      })
    );

    expect(result).toMatchObject({
      outcome: 'already_applied',
      mailboxMove: 'unconfirmed',
      mailboxAction: 'confirm_with_existing_method',
    });
    expect(mocks.revokePats).toHaveBeenCalledWith(tx, SUBJECT, 'scim_mailbox_move', 'production');
    expect(mocks.flagBotKeys).toHaveBeenCalledWith(tx, SUBJECT, 'production', 'scim_mailbox_move');
    expect(mocks.revokeCiTrustPolicies).toHaveBeenCalledWith(tx, SUBJECT);
    expect(mocks.revokeThirdPartyConsents).toHaveBeenCalledWith(
      tx,
      SUBJECT,
      undefined,
      'credential',
      null
    );
  });

  it('consumes pending email codes on an absent-account unconfirmed reservation', async () => {
    const { tx, statements } = syncFakeTx({ tombstones: [] });

    const result = await syncPrimaryEmail(tx, syncInput({ move: 'unconfirmed' }));

    expect(result).toMatchObject({ outcome: 'no_subject', mailboxMove: 'unconfirmed' });
    const updates = emailCodeUpdates(statements);
    expect(updates).toHaveLength(1);
    expect(updates[0]?.params).toContain(NEW_EMAIL);
  });
});
