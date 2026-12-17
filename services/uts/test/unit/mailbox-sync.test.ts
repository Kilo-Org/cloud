import { randomUUID } from 'node:crypto';
import { sql as drizzleSql } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { writeAuditEvent, writeAuditEvents } from '../../src/audit/write';
import type { UtsDb } from '../../src/db/client';
import {
  accounts,
  authorizationCodes,
  browserSessions,
  ciTrustPolicies,
  deviceCodes,
  deviceSessions,
  emailCodes,
  orgBotKeys,
  pendingMailboxMoves,
  personalAccessTokens,
  refreshGrants,
  revocations,
  sandboxGrants,
  signInMethods,
  thirdPartyConsents,
  thirdPartyGrantFamilies,
  workflowGrants,
} from '../../src/db/schema';
import { syncPrimaryEmail } from '../../src/subjects/mailbox-sync';

vi.mock('../../src/audit/write', () => ({
  auditClientId: vi.fn(async (clientId: string) => clientId),
  writeAuditEvent: vi.fn(async () => 'event-id'),
  writeAuditEvents: vi.fn(async (_tx: unknown, inputs: unknown[]) => inputs.map(() => 'event-id')),
}));

vi.mock('../../src/subjects/authority-locks', () => ({
  lockSubject: vi.fn(async () => undefined),
  lockSsoDomain: vi.fn(async () => undefined),
}));

vi.mock('../../src/subjects/credential-authority', () => ({
  containCredentialRecovery: vi.fn(async () => undefined),
  lockMailboxes: vi.fn(async () => undefined),
  mailboxDomain: (email: string) => email.slice(email.indexOf('@') + 1),
  remainingMethods: vi.fn(async () => ({ usable: true })),
}));

vi.mock('../../src/subjects/held-effects', () => ({
  authorityEffectDigest: vi.fn(() => 'digest'),
  beginAuthorityEffect: vi.fn(async () => ({ kind: 'unheld' })),
  rejectAuthorityEffect: vi.fn((code: string) => {
    throw Object.assign(new Error(code), { sqlState: code });
  }),
  restoreHeldAccount: vi.fn(async () => undefined),
  settleAuthorityEffect: vi.fn(async () => undefined),
}));

vi.mock('../../src/subjects/operation-receipts', () => ({
  repeatedOperation: vi.fn(async () => null),
  recordOperation: vi.fn(async () => undefined),
}));

vi.mock('../../src/revocation/store', () => ({
  feedEntriesOfTransaction: vi.fn(async () => []),
}));

const knownTables = [
  accounts,
  authorizationCodes,
  browserSessions,
  ciTrustPolicies,
  deviceCodes,
  deviceSessions,
  emailCodes,
  orgBotKeys,
  pendingMailboxMoves,
  personalAccessTokens,
  refreshGrants,
  revocations,
  sandboxGrants,
  signInMethods,
  thirdPartyConsents,
  thirdPartyGrantFamilies,
  workflowGrants,
] as const;

type GrantFixture = {
  id: string;
  accountId?: string;
  deviceSessionId?: string;
  parentGrantId?: string | null;
  clientId?: string;
  auditEnvironment?: string | null;
  matched?: boolean;
  needsFeed?: boolean;
};

type DeviceSessionFixture = { id: string; amr: string[] };

type Fixture = {
  account?: { email: string; version: string };
  grants?: GrantFixture[];
  deviceSessions?: DeviceSessionFixture[];
  consents?: { id: string }[];
  families?: { id: string; accountId: string; amr: string[]; consentId?: string | null }[];
  browsers?: { isEmail: boolean }[];
  deviceCodes?: { isEmail: boolean }[];
  authCodes?: { isEmail: boolean }[];
  workflows?: { id: string }[];
  pats?: { id: string; hash: Uint8Array }[];
  nonSsoPats?: { id: string; hash: Uint8Array }[];
  botKeys?: { id: string; org: string; tokenHash: Uint8Array }[];
};

type SqlInfo = {
  text: string;
  tables: Set<unknown>;
  columns: Set<string>;
  arrayParams: unknown[][];
};

type StatementRecord = {
  kind: 'execute' | 'select' | 'update' | 'delete';
  table?: unknown;
  info: SqlInfo;
  setColumns?: string[];
};

function inspectSql(
  value: unknown,
  out: SqlInfo = { text: '', tables: new Set(), columns: new Set(), arrayParams: [] },
  seen = new Set<object>()
): SqlInfo {
  if (value === null || value === undefined) return out;
  if (typeof value === 'string') {
    out.text += value;
    return out;
  }
  if (typeof value !== 'object') return out;
  if (value instanceof Query) {
    const nested = inspectQuery(value);
    out.text += nested.text;
    for (const table of nested.tables) out.tables.add(table);
    for (const column of nested.columns) out.columns.add(column);
    out.arrayParams.push(...nested.arrayParams);
    return out;
  }
  if (seen.has(value)) return out;
  seen.add(value);
  for (const table of knownTables) if (value === table) out.tables.add(table);
  const anyValue = value as {
    table?: unknown;
    name?: unknown;
    value?: unknown;
    queryChunks?: unknown[];
    chunks?: unknown[];
  };
  if (anyValue.table !== undefined) {
    out.tables.add(anyValue.table);
    if (typeof anyValue.name === 'string') out.columns.add(anyValue.name);
  }
  if (Array.isArray(anyValue.queryChunks)) {
    for (const chunk of anyValue.queryChunks) inspectSql(chunk, out, seen);
  }
  if (Array.isArray(anyValue.chunks)) {
    for (const chunk of anyValue.chunks) inspectSql(chunk, out, seen);
  }
  if (typeof anyValue.value === 'string') out.text += anyValue.value;
  else if (anyValue.constructor?.name === 'StringChunk' && Array.isArray(anyValue.value))
    out.text += anyValue.value.join('');
  else if (Array.isArray(anyValue.value)) out.arrayParams.push(anyValue.value);
  return out;
}

function inspectQuery(query: Query): SqlInfo {
  const info: SqlInfo = { text: '', tables: new Set(), columns: new Set(), arrayParams: [] };
  inspectSql(query.whereSql, info);
  if (
    query.returningSelection !== undefined &&
    query.returningSelection !== null &&
    typeof query.returningSelection === 'object'
  ) {
    for (const value of Object.values(query.returningSelection)) inspectSql(value, info);
  }
  if (
    query.setValues !== undefined &&
    query.setValues !== null &&
    typeof query.setValues === 'object'
  ) {
    for (const value of Object.values(query.setValues)) inspectSql(value, info);
  }
  return info;
}

function project(rows: Record<string, unknown>[], selection: unknown): Record<string, unknown>[] {
  if (selection === undefined || selection === null || typeof selection !== 'object') return rows;
  const keys = Object.keys(selection);
  if (keys.length === 0) return rows;
  return rows.map(row => Object.fromEntries(keys.map(key => [key, row[key]])));
}

class Query {
  whereSql: unknown;
  returningSelection: unknown;
  setValues: unknown;

  constructor(
    readonly db: FakeDb,
    readonly kind: 'select' | 'update' | 'delete',
    public table?: unknown,
    public selection?: unknown
  ) {}

  from(table: unknown) {
    this.table = table;
    return this;
  }

  set(values: unknown) {
    this.setValues = values;
    return this;
  }

  where(value: unknown) {
    this.whereSql = value;
    return this;
  }

  orderBy() {
    return this;
  }

  for() {
    return this;
  }

  limit() {
    return this;
  }

  innerJoin() {
    return this;
  }

  returning(selection: unknown) {
    this.returningSelection = selection;
    return this;
  }

  getSQL() {
    return drizzleSql`SELECT 1`;
  }

  then<TResult1 = unknown, TResult2 = never>(
    onfulfilled?: ((value: unknown) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
  ) {
    return Promise.resolve()
      .then(() => this.db.resolve(this))
      .then(onfulfilled, onrejected);
  }
}

class FakeDb {
  readonly statements: StatementRecord[] = [];
  readonly updateCalls = new Map<unknown, number>();

  constructor(readonly fixture: Fixture) {}

  tx(): UtsDb {
    return {
      execute: async (query: unknown) => {
        const info = inspectSql(query);
        this.statements.push({ kind: 'execute', info });
        return this.executeResult(info);
      },
      select: (selection?: unknown) => new Query(this, 'select', undefined, selection),
      update: (table: unknown) => new Query(this, 'update', table),
      delete: (table: unknown) => new Query(this, 'delete', table),
    } as unknown as UtsDb;
  }

  private executeResult(info: SqlInfo) {
    const result = (rows: Record<string, unknown>[]) => ({
      rows,
      rowCount: rows.length,
      command: 'SELECT',
    });
    if (info.text.includes('has_column_privilege')) return result([{ allowed: true }]);
    if (info.text.includes('stops_at')) return result([{ stops_at: '2026-01-08T00:00:00Z' }]);
    if (info.text.includes('WITH RECURSIVE matched')) {
      const sessions = new Map(
        (this.fixture.deviceSessions ?? []).map(session => [session.id, session.amr])
      );
      return result(
        (this.fixture.grants ?? []).map(grant => {
          const deviceSessionId = grant.deviceSessionId ?? 'session-1';
          return {
            id: grant.id,
            account_id: grant.accountId ?? 'web:subject',
            device_session_id: deviceSessionId,
            parent_grant_id: grant.parentGrantId ?? null,
            client_id: grant.clientId ?? 'client-1',
            audit_environment: grant.auditEnvironment ?? null,
            matched: grant.matched ?? true,
            needs_feed: grant.needsFeed ?? true,
            device_amr: sessions.get(deviceSessionId) ?? [],
          };
        })
      );
    }
    if (info.tables.has(refreshGrants) && info.text.includes('FOR UPDATE')) {
      return result(
        (this.fixture.grants ?? [])
          .filter(grant => grant.matched !== false)
          .map(grant => ({ id: grant.id }))
      );
    }
    if (info.tables.has(revocations) || info.tables.has(deviceSessions)) return result([]);
    return result([]);
  }

  resolve(query: Query) {
    const setColumns =
      query.setValues !== undefined &&
      query.setValues !== null &&
      typeof query.setValues === 'object'
        ? Object.keys(query.setValues)
        : undefined;
    this.statements.push({
      kind: query.kind,
      table: query.table,
      info: inspectQuery(query),
      ...(setColumns === undefined ? {} : { setColumns }),
    });
    const rows = this.rowsFor(query);
    if (query.kind === 'select') return project(rows, query.selection);
    if (query.returningSelection !== undefined) {
      return project(rows, query.returningSelection);
    }
    return { rowCount: rows.length };
  }

  private rowsFor(query: Query): Record<string, unknown>[] {
    const f = this.fixture;
    if (query.kind === 'select') {
      if (query.table === accounts) {
        const keys =
          query.selection && typeof query.selection === 'object'
            ? Object.keys(query.selection)
            : [];
        return keys.includes('version') && f.account ? [f.account] : [];
      }
      if (query.table === refreshGrants) {
        const keys =
          query.selection && typeof query.selection === 'object'
            ? Object.keys(query.selection)
            : [];
        return keys.includes('id') ? (f.grants ?? []).map(row => ({ id: row.id })) : [];
      }
      if (query.table === thirdPartyGrantFamilies) {
        const families = f.families ?? [];
        const info = inspectQuery(query);
        if (!info.columns.has('consent_id')) return families;
        const consentIds = info.arrayParams.find(
          (values): values is string[] =>
            values.length > 0 && values.every(value => typeof value === 'string')
        );
        return families.filter(
          row => row.consentId != null && (!consentIds || consentIds.includes(row.consentId))
        );
      }
      if (query.table === thirdPartyConsents) return f.consents ?? [];
      return [];
    }
    if (query.kind === 'delete') {
      if (query.table === authorizationCodes) return f.authCodes ?? [];
      if (query.table === signInMethods) return [{}];
      return [];
    }
    if (query.table === accounts) return [{}];
    if (query.table === browserSessions) return f.browsers ?? [];
    if (query.table === thirdPartyGrantFamilies) return f.families ?? [];
    if (query.table === personalAccessTokens) {
      const calls = (this.updateCalls.get(personalAccessTokens) ?? 0) + 1;
      this.updateCalls.set(personalAccessTokens, calls);
      return calls === 1 ? (f.pats ?? []) : (f.nonSsoPats ?? []);
    }
    if (query.table === orgBotKeys) return f.botKeys ?? [];
    if (query.table === workflowGrants) return f.workflows ?? [];
    if (query.table === deviceCodes) {
      const calls = (this.updateCalls.get(deviceCodes) ?? 0) + 1;
      this.updateCalls.set(deviceCodes, calls);
      return (f.deviceCodes ?? []).filter(row => (calls === 1 ? row.isEmail : !row.isEmail));
    }
    if (query.table === deviceSessions) return [];
    return [];
  }
}

const required = { kind: 'required' as const, orgId: 'org-1', workosOrganizationId: 'workos-1' };
const notRequired = { kind: 'not_required' as const };

function request() {
  return {
    environment: 'development' as const,
    workload: 'scim',
    actor: 'system:scim',
    operationId: randomUUID(),
    subject: 'web:subject',
    sourceVersion: 2,
    primaryEmail: 'new@example.test',
  };
}

async function settle(
  fixture: Fixture,
  requirement:
    | { kind: 'required'; orgId: string; workosOrganizationId: string | null }
    | { kind: 'not_required' } = notRequired,
  feedMode: 'credential' | 'conservative' = 'credential'
) {
  const db = new FakeDb({
    account: { email: 'old@example.test', version: '1' },
    deviceSessions: [{ id: 'session-1', amr: ['email_code'] }],
    ...fixture,
  });
  const result = await syncPrimaryEmail(db.tx(), request(), requirement, new Map(), feedMode);
  return { db, result };
}

function events(type: string) {
  return vi
    .mocked(writeAuditEvents)
    .mock.calls.flatMap(call => call[1])
    .filter(event => event.type === type);
}

function sessionAudit() {
  return vi
    .mocked(writeAuditEvent)
    .mock.calls.map(call => call[1])
    .find(event => event.type === 'ai.kilo.uts.primary_email.sessions_revoked');
}

function sqlText(info: SqlInfo) {
  return info.text.replace(/\s+/g, ' ').trim();
}

beforeEach(() => {
  vi.mocked(writeAuditEvent).mockClear();
  vi.mocked(writeAuditEvents).mockClear();
});

describe('mailbox sync settlement', () => {
  it('uses O(1) statements and batched audit inserts as related row counts grow', async () => {
    const small = await settle({
      grants: [{ id: 'grant-1' }],
      families: [{ id: 'family-1', accountId: 'web:subject', amr: ['email_code'] }],
      workflows: [{ id: 'workflow-1' }],
      pats: [{ id: 'pat-1', hash: new Uint8Array([1]) }],
      botKeys: [{ id: 'bot-1', org: 'org-1', tokenHash: new Uint8Array([2]) }],
    });
    expect(small.result.outcome).toBe('applied');
    const smallStatements = small.db.statements.length;
    expect(vi.mocked(writeAuditEvents).mock.calls).toHaveLength(3);
    expect(vi.mocked(writeAuditEvents).mock.calls.map(call => call[1])).toEqual([
      [expect.objectContaining({ type: 'ai.kilo.uts.pat.revoked' })],
      [expect.objectContaining({ type: 'ai.kilo.uts.bot_key.flagged' })],
      [expect.objectContaining({ type: 'ai.kilo.uts.workflow_grant.revoked' })],
    ]);
    vi.mocked(writeAuditEvent).mockClear();
    vi.mocked(writeAuditEvents).mockClear();

    const large = await settle({
      grants: Array.from({ length: 6 }, (_, i) => ({ id: `grant-${i}` })),
      families: Array.from({ length: 6 }, (_, i) => ({
        id: `family-${i}`,
        accountId: 'web:subject',
        amr: ['email_code'],
      })),
      workflows: Array.from({ length: 6 }, (_, i) => ({ id: `workflow-${i}` })),
      pats: Array.from({ length: 6 }, (_, i) => ({
        id: `pat-${i}`,
        hash: new Uint8Array([i]),
      })),
      botKeys: Array.from({ length: 6 }, (_, i) => ({
        id: `bot-${i}`,
        org: 'org-1',
        tokenHash: new Uint8Array([i]),
      })),
    });
    expect(large.result.outcome).toBe('applied');
    expect(large.db.statements.length).toBe(smallStatements);

    expect(
      small.db.statements.filter(
        s => s.kind === 'execute' && s.info.text.includes('WITH RECURSIVE matched')
      )
    ).toHaveLength(1);
    expect(events('ai.kilo.uts.workflow_grant.revoked')).toHaveLength(6);
    expect(events('ai.kilo.uts.pat.revoked')).toHaveLength(6);
    expect(events('ai.kilo.uts.bot_key.flagged')).toHaveLength(6);
    for (const type of [
      'ai.kilo.uts.workflow_grant.revoked',
      'ai.kilo.uts.pat.revoked',
      'ai.kilo.uts.bot_key.flagged',
    ]) {
      const batches = vi
        .mocked(writeAuditEvents)
        .mock.calls.map(call => call[1])
        .filter(inputs => inputs.some(input => input.type === type));
      expect(batches).toHaveLength(1);
      expect(batches[0]).toHaveLength(6);
    }
    expect(
      vi
        .mocked(writeAuditEvent)
        .mock.calls.filter(call =>
          [
            'ai.kilo.uts.workflow_grant.revoked',
            'ai.kilo.uts.pat.revoked',
            'ai.kilo.uts.bot_key.flagged',
          ].includes(call[1].type)
        )
    ).toHaveLength(0);
  });

  it('sweeps each table once and classifies both counts on an SSO-required move', async () => {
    const { db, result } = await settle(
      {
        browsers: [{ isEmail: true }, { isEmail: false }, { isEmail: false }],
        deviceSessions: [
          { id: 'session-email', amr: ['email_code'] },
          { id: 'session-sso', amr: ['sso'] },
        ],
        grants: [
          {
            id: 'parent-grant',
            deviceSessionId: 'session-email',
            matched: true,
          },
          {
            id: 'widget-grant',
            deviceSessionId: 'session-email',
            parentGrantId: 'parent-grant',
            matched: true,
            auditEnvironment: 'development',
            clientId: 'kilo-widget',
          },
          {
            id: 'non-sso-parent-grant',
            deviceSessionId: 'session-sso',
            matched: true,
          },
          {
            id: 'non-sso-widget-grant',
            deviceSessionId: 'session-sso',
            parentGrantId: 'non-sso-parent-grant',
            matched: true,
            auditEnvironment: 'development',
            clientId: 'kilo-widget-sso',
          },
          {
            id: 'non-sso-standalone-grant',
            deviceSessionId: 'session-sso',
            matched: true,
          },
        ],
        families: [
          { id: 'family-email', accountId: 'web:subject', amr: ['email_code'] },
          { id: 'family-sso', accountId: 'web:subject', amr: ['oauth'] },
          { id: 'family-sso-2', accountId: 'web:subject', amr: ['passkey'] },
        ],
        pats: [{ id: 'email-pat', hash: new Uint8Array([1]) }],
        nonSsoPats: [
          { id: 'non-sso-pat-1', hash: new Uint8Array([2]) },
          { id: 'non-sso-pat-2', hash: new Uint8Array([3]) },
        ],
        deviceCodes: [{ isEmail: true }, { isEmail: false }, { isEmail: false }],
        authCodes: [{ isEmail: true }, { isEmail: false }, { isEmail: false }],
      },
      required
    );
    expect(result.outcome).toBe('applied');

    expect(sessionAudit()?.attributes).toMatchObject({
      endedEmailSessions: 1,
      endedEmailDeviceGrants: 1,
      endedEmailThirdPartyFamilies: 1,
      deniedEmailDeviceCodes: 1,
      removedEmailAuthorizationCodes: 1,
      endedNonSsoSessions: 2,
      endedNonSsoGrants: 2,
      endedNonSsoFamilies: 2,
      deniedNonSsoDeviceCodes: 2,
      removedNonSsoAuthorizationCodes: 2,
      revokedEmailPats: 1,
      revokedNonSsoPats: 2,
    });

    const widgets = events('ai.kilo.uts.grant.revoked');
    expect(widgets).toHaveLength(2);
    expect(widgets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          accountId: 'web:subject',
          attributes: {
            grantId: 'widget-grant',
            parentGrantId: 'parent-grant',
            clientId: 'kilo-widget',
            clientKind: 'first_party',
            reason: 'scim_mailbox_move',
          },
        }),
        expect.objectContaining({
          accountId: 'web:subject',
          attributes: {
            grantId: 'non-sso-widget-grant',
            parentGrantId: 'non-sso-parent-grant',
            clientId: 'kilo-widget-sso',
            clientKind: 'first_party',
            reason: 'scim_mailbox_move',
          },
        }),
      ])
    );

    const patUpdates = db.statements.filter(
      s => s.kind === 'update' && s.table === personalAccessTokens
    );
    expect(patUpdates).toHaveLength(2);
    expect(events('ai.kilo.uts.pat.revoked').map(event => event.attributes.patId)).toEqual(
      expect.arrayContaining(['email-pat', 'non-sso-pat-1', 'non-sso-pat-2'])
    );

    const browserUpdates = db.statements.filter(
      s => s.kind === 'update' && s.table === browserSessions
    );
    const deviceSessionUpdates = db.statements.filter(
      s => s.kind === 'update' && s.table === deviceSessions
    );
    const familyUpdates = db.statements.filter(
      s => s.kind === 'update' && s.table === thirdPartyGrantFamilies
    );
    const authDeletes = db.statements.filter(
      s => s.kind === 'delete' && s.table === authorizationCodes
    );
    const grantRevocations = db.statements.filter(
      s => s.kind === 'execute' && s.info.text.includes('WITH RECURSIVE matched')
    );
    const deviceCodeUpdates = db.statements.filter(
      s => s.kind === 'update' && s.table === deviceCodes
    );
    expect(browserUpdates).toHaveLength(1);
    expect(deviceSessionUpdates).toHaveLength(1);
    expect(familyUpdates).toHaveLength(1);
    expect(authDeletes).toHaveLength(1);
    expect(grantRevocations).toHaveLength(1);
    expect(deviceCodeUpdates).toHaveLength(2);

    expect(browserUpdates[0]?.info.columns.has('sso_organization_id')).toBe(true);
    expect(sqlText(browserUpdates[0]!.info)).toContain('IS DISTINCT FROM');
    expect(familyUpdates[0]?.info.columns.has('sso_organization_id')).toBe(true);
    const grantText = sqlText(grantRevocations[0]!.info);
    expect(grantText).toContain('FOR UPDATE OF grant_row');
    expect(grantText).toContain('IN (SELECT id FROM matched)');
    expect(grantText).toContain('NULLS FIRST');

    // The import role has no SELECT grant on device_codes.id; the sweeps must use only
    // granted columns.
    for (const update of deviceCodeUpdates) {
      expect(update.info.columns.has('id')).toBe(false);
      expect(update.info.columns.has('amr')).toBe(true);
      expect(update.setColumns).toEqual(
        expect.arrayContaining([
          'status',
          'deniedAt',
          'approvedAt',
          'gatePassId',
          'authTime',
          'amr',
          'selectedSsoConnection',
          'selectedSsoOrganization',
          'selectedSsoActivation',
        ])
      );
    }
    const emailDeviceCodeText = sqlText(deviceCodeUpdates[0]!.info);
    expect(emailDeviceCodeText).toContain('&&');
    expect(emailDeviceCodeText).not.toContain('IS DISTINCT FROM');
    expect(deviceCodeUpdates[0]?.info.columns.has('selected_sso_organization')).toBe(false);
    const nonSsoDeviceCodeText = sqlText(deviceCodeUpdates[1]!.info);
    expect(nonSsoDeviceCodeText).toContain('IS DISTINCT FROM');
    expect(deviceCodeUpdates[1]?.info.columns.has('selected_sso_organization')).toBe(true);

    expect(authDeletes[0]?.info.columns.has('amr')).toBe(true);
    expect(authDeletes[0]?.info.columns.has('selected_sso_organization')).toBe(true);
    const authText = sqlText(authDeletes[0]!.info);
    expect(authText).toContain('&&');
    expect(authText).toContain('coalesce(');
    expect(authText).toContain('IS DISTINCT FROM');
  });

  it('cascades to unmatched widget children without miscounting or over-auditing them', async () => {
    const { db, result } = await settle({
      deviceSessions: [{ id: 'session-email', amr: ['email_code'] }],
      grants: [
        {
          id: 'parent-email',
          deviceSessionId: 'session-email',
          matched: true,
          needsFeed: true,
        },
        {
          id: 'widget-cascaded',
          deviceSessionId: 'session-email',
          parentGrantId: 'parent-email',
          matched: false,
          auditEnvironment: 'development',
          clientId: 'kilo-widget',
          needsFeed: false,
        },
        {
          id: 'standalone-widget',
          deviceSessionId: 'session-email',
          parentGrantId: 'already-revoked-parent',
          matched: true,
          auditEnvironment: 'development',
          clientId: 'kilo-widget-2',
          needsFeed: false,
        },
      ],
    });
    expect(result.outcome).toBe('applied');
    expect(sessionAudit()?.attributes).toMatchObject({ endedEmailDeviceGrants: 2 });

    const widgets = events('ai.kilo.uts.grant.revoked');
    expect(widgets).toHaveLength(1);
    expect(widgets[0]).toMatchObject({
      accountId: 'web:subject',
      attributes: {
        grantId: 'widget-cascaded',
        parentGrantId: 'parent-email',
        clientId: 'kilo-widget',
        reason: 'scim_mailbox_move',
      },
    });

    const grantFeeds = db.statements.filter(
      s => s.kind === 'execute' && s.info.text.includes("SELECT 'grant', id")
    );
    expect(grantFeeds).toHaveLength(1);
    expect(grantFeeds[0]?.info.arrayParams).toContainEqual(['parent-email']);
  });

  it('omits NonSso audit attributes when SSO is not required', async () => {
    const { result } = await settle({}, notRequired);
    expect(result.outcome).toBe('applied');
    const audit = sessionAudit();
    expect(audit?.attributes).toMatchObject({
      endedEmailSessions: 0,
      endedEmailDeviceGrants: 0,
      endedEmailThirdPartyFamilies: 0,
      deniedEmailDeviceCodes: 0,
      removedEmailAuthorizationCodes: 0,
    });
    expect(Object.keys(audit?.attributes ?? {}).some(key => key.includes('NonSso'))).toBe(false);
  });

  it('sweeps non-SSO access when SSO is required but the requiring organization is unknown', async () => {
    const { db, result } = await settle(
      {
        browsers: [{ isEmail: true }, { isEmail: false }, { isEmail: false }],
        families: [
          { id: 'family-email', accountId: 'web:subject', amr: ['email_code'] },
          { id: 'family-sso', accountId: 'web:subject', amr: ['sso'] },
          { id: 'family-sso-2', accountId: 'web:subject', amr: ['passkey'] },
        ],
        deviceCodes: [{ isEmail: true }, { isEmail: false }, { isEmail: false }],
        authCodes: [{ isEmail: true }, { isEmail: false }, { isEmail: false }],
      },
      { kind: 'required', orgId: 'org-1', workosOrganizationId: null }
    );
    expect(result.outcome).toBe('applied');
    expect(sessionAudit()?.attributes).toMatchObject({
      endedEmailSessions: 1,
      endedEmailThirdPartyFamilies: 1,
      deniedEmailDeviceCodes: 1,
      removedEmailAuthorizationCodes: 1,
      endedNonSsoSessions: 2,
      endedNonSsoFamilies: 2,
      deniedNonSsoDeviceCodes: 2,
      removedNonSsoAuthorizationCodes: 2,
    });

    const browserUpdate = db.statements.find(
      s => s.kind === 'update' && s.table === browserSessions
    );
    expect(browserUpdate).toBeDefined();
    expect(sqlText(browserUpdate!.info)).toContain(' or ');
    expect(sqlText(browserUpdate!.info)).toContain('true');
    for (const statement of db.statements) {
      expect(statement.info.columns.has('sso_organization_id')).toBe(false);
      expect(statement.info.columns.has('selected_sso_organization')).toBe(false);
    }
  });

  it('does not classify email-consent families as non-SSO when SSO is required', async () => {
    const { result } = await settle(
      {
        families: [
          { id: 'family-email', accountId: 'web:subject', amr: ['email_code'] },
          {
            id: 'family-email-consent',
            accountId: 'web:subject',
            amr: ['oauth'],
            consentId: 'consent-email',
          },
          { id: 'family-other-sso', accountId: 'web:subject', amr: ['passkey'] },
        ],
        consents: [{ id: 'consent-email' }],
      },
      required
    );
    expect(result.outcome).toBe('applied');
    expect(sessionAudit()?.attributes).toMatchObject({
      endedEmailThirdPartyFamilies: 1,
      endedNonSsoFamilies: 1,
    });
  });

  it('never references credential-only grant columns in conservative feed mode', async () => {
    const { db } = await settle(
      {
        grants: [{ id: 'grant-1', matched: true }],
        families: [{ id: 'family-1', accountId: 'web:subject', amr: ['email_code'] }],
      },
      notRequired,
      'conservative'
    );
    const referenced = db.statements.flatMap(statement => [...statement.info.columns]);
    expect(referenced).not.toContain('idle_expires_at');
    const cte = db.statements.find(
      statement =>
        statement.kind === 'execute' && statement.info.text.includes('WITH RECURSIVE matched')
    );
    expect(cte?.info.text).toContain('ORDER BY');
    expect(cte?.info.text).toContain('FOR UPDATE');
    expect(cte?.info.text).toContain('parent_grant_id');
    expect(cte?.info.text).toContain('::text[]');
    expect(cte?.info.text).toContain('IN (SELECT id FROM matched)');
    expect(sqlText(cte!.info)).toContain('(true) AS needs_feed');
    const lock = db.statements.find(
      s =>
        s.kind === 'execute' &&
        s.info.tables.has(refreshGrants) &&
        s.info.text.includes('FOR UPDATE') &&
        !s.info.text.includes('WITH RECURSIVE matched')
    );
    expect(lock?.info.text).toContain('ORDER BY');
    expect(lock?.info.text).toContain('FOR UPDATE');
    const deviceCodeUpdates = db.statements.filter(
      s => s.kind === 'update' && s.table === deviceCodes
    );
    expect(deviceCodeUpdates).toHaveLength(1);
    expect(deviceCodeUpdates[0]?.info.columns.has('id')).toBe(false);
  });
});
