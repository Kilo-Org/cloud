import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { WebMirrorImportRequest } from '@kilocode/uts-contracts';
import { getTableName, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { UtsDb } from '../../src/db/client';
import { accounts, passkeyCredentials, signInMethods } from '../../src/db/schema';
import { identityRef } from '../../src/subjects/credential-authority';
import type * as CredentialAuthority from '../../src/subjects/credential-authority';
import {
  recordMirrorCredentialRemovalReceipts,
  syncMirrorCredentialRemovals,
} from '../../src/subjects/credential-removal';
import type * as RevocationStore from '../../src/revocation/store';
import type * as RevokeStore from '../../src/subjects/revoke-store';
import { reconcileWebAccount } from '../../src/subjects/web-account-mirror';

const mocks = vi.hoisted(() => ({
  remainingMethods: vi.fn(),
  containCredentialRecovery: vi.fn(),
  revokeEverything: vi.fn(),
  feedEntriesOfTransaction: vi.fn(),
}));

vi.mock('../../src/subjects/credential-authority', async importOriginal => ({
  ...(await importOriginal<typeof CredentialAuthority>()),
  remainingMethods: mocks.remainingMethods,
  containCredentialRecovery: mocks.containCredentialRecovery,
}));

vi.mock('../../src/subjects/revoke-store', async importOriginal => ({
  ...(await importOriginal<typeof RevokeStore>()),
  revokeEverything: mocks.revokeEverything,
}));

vi.mock('../../src/revocation/store', async importOriginal => ({
  ...(await importOriginal<typeof RevocationStore>()),
  feedEntriesOfTransaction: mocks.feedEntriesOfTransaction,
}));

const dialect = new PgDialect();
const SUBJECT = '11111111-1111-4111-8111-111111111111';
const EMAIL = 'alice@example.test';
const RPID = 'example.test';
const LINKED_AT = '2026-01-01T00:00:00.000Z';
const EMPTY_EMAIL = 'old@example.test';

type Row = Record<string, unknown>;
type Statement = {
  kind: 'execute' | 'select' | 'insert' | 'update' | 'delete';
  table?: string;
  sql: string;
  params: unknown[];
};

function compiled(query: SQL): { sql: string; params: unknown[] } {
  const result = dialect.sqlToQuery(query);
  return { sql: result.sql.replace(/\s+/g, ' '), params: [...result.params] };
}

function accountRow(overrides: Row = {}) {
  return {
    id: SUBJECT,
    status: 'active',
    primaryEmail: EMAIL,
    email: EMAIL,
    statusVersion: '0',
    emailVersion: '0',
    credentialImportVersion: '100',
    importVersion: '100',
    version: '100',
    wait: 0,
    blockedAt: null,
    credentialRecoveryRequired: false,
    recovery: false,
    importedAt: '2024-01-01T00:00:00Z',
    imported: '2024-01-01T00:00:00Z',
    ...overrides,
  };
}

function fixture(options: {
  account?: Row | null;
  methods?: Row[];
  keys?: Row[];
  deletedMethods?: Row[];
  deletedPasskeys?: { credentialId: Buffer }[];
  previousVersion?: string | null;
  previousHashHex?: string | null;
  previousDeleted?: boolean | null;
  previousFeedEntries?: unknown;
}) {
  const statements: Statement[] = [];
  const account = options.account === undefined ? accountRow() : options.account;

  const execute = async (query: SQL) => {
    const { sql, params } = compiled(query);
    statements.push({ kind: 'execute', sql, params });
    if (sql.includes('revoked_before::text') && sql.includes('cutoff')) {
      return { rows: [{ cutoff: '2026-01-01T00:00:00.000Z' }], rowCount: 1 };
    }
    if (sql.includes('has_column_privilege')) {
      return { rows: [{ allowed: true }], rowCount: 1 };
    }
    if (sql.includes('"floorVersion"')) {
      return {
        rows: [
          {
            floorVersion: '0',
            previousVersion: options.previousVersion ?? null,
            previousHashHex: options.previousHashHex ?? null,
            previousDeleted: options.previousDeleted ?? null,
            previousFeedEntries: options.previousFeedEntries ?? null,
            tombstones: [],
          },
        ],
        rowCount: 1,
      };
    }
    if (sql.includes('"otherPending"')) {
      return {
        rows: [{ otherPending: false, anyPending: false, holder: false, otherMethod: false }],
        rowCount: 1,
      };
    }
    if (sql.includes('jsonb_agg')) {
      const methods = options.methods ?? [];
      return {
        rows: [
          {
            passkey: (options.keys ?? []).length,
            method: methods.filter(row => row.provider !== 'workos').length,
            workos: methods
              .filter(row => row.provider === 'workos' && row.workosConnectionId != null)
              .map(row => ({
                id: row.id,
                connectionId: row.workosConnectionId,
                verifiedEmail: row.verifiedEmail ?? null,
              })),
          },
        ],
        rowCount: 1,
      };
    }
    return { rows: [], rowCount: 0 };
  };

  const select = () => {
    let table: unknown;
    const builder = {
      from(value: unknown) {
        table = value;
        return builder;
      },
      innerJoin() {
        return builder;
      },
      leftJoin() {
        return builder;
      },
      where() {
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
      then(onFulfilled?: (value: Row[]) => unknown, onRejected?: (reason: unknown) => unknown) {
        statements.push({
          kind: 'select',
          table: String(getTableName(table as never)),
          sql: '',
          params: [],
        });
        let rows: Row[] = [];
        if (table === accounts) rows = account === null ? [] : [account];
        else if (table === signInMethods) rows = options.methods ?? [];
        else if (table === passkeyCredentials) rows = options.keys ?? [];
        return Promise.resolve(rows).then(onFulfilled, onRejected);
      },
    };
    return builder;
  };

  const insert = (table: unknown) => {
    let pending: Promise<unknown> | undefined;
    const builder = {
      values() {
        return builder;
      },
      onConflictDoUpdate() {
        return builder;
      },
      then(onFulfilled?: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) {
        if (pending === undefined) {
          statements.push({
            kind: 'insert',
            table: String(getTableName(table as never)),
            sql: '',
            params: [],
          });
          pending = Promise.resolve({ rowCount: 0 });
        }
        return pending.then(onFulfilled, onRejected);
      },
    };
    return builder;
  };

  const update = (table: unknown) => {
    const name = String(getTableName(table as never));
    let returnsRows = false;
    const builder = {
      set() {
        return builder;
      },
      where() {
        return builder;
      },
      returning() {
        returnsRows = true;
        return builder;
      },
      then(onFulfilled?: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) {
        statements.push({ kind: 'update', table: name, sql: '', params: [] });
        const result = returnsRows ? [] : { rowCount: 1 };
        return Promise.resolve(result).then(onFulfilled, onRejected);
      },
    };
    return builder;
  };

  const remove = (table: unknown) => {
    const name = String(getTableName(table as never));
    let condition: SQL | undefined;
    const builder = {
      where(value: SQL) {
        condition = value;
        return builder;
      },
      returning() {
        const { sql, params } = condition ? compiled(condition) : { sql: '', params: [] };
        statements.push({ kind: 'delete', table: name, sql, params });
        const rows =
          name === 'sign_in_methods'
            ? (options.deletedMethods ?? [])
            : (options.deletedPasskeys ?? []);
        return Promise.resolve(rows);
      },
      then(onFulfilled?: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) {
        const { sql, params } = condition ? compiled(condition) : { sql: '', params: [] };
        statements.push({ kind: 'delete', table: name, sql, params });
        const rowCount =
          name === 'sign_in_methods'
            ? (options.deletedMethods?.length ?? 0)
            : (options.deletedPasskeys?.length ?? 0);
        return Promise.resolve({ rowCount }).then(onFulfilled, onRejected);
      },
    };
    return builder;
  };

  return {
    tx: { execute, select, insert, update, delete: remove } as unknown as UtsDb,
    statements,
  };
}

function methodRow(overrides: Row = {}): Row {
  const provider = (overrides.provider as string | undefined) ?? 'google';
  const providerSubject = (overrides.providerSubject as string | undefined) ?? randomUUID();
  return {
    id: randomUUID(),
    accountId: SUBJECT,
    provider,
    providerSubject,
    legacyCredentialRef: identityRef(provider, providerSubject),
    verifiedEmail: EMAIL,
    workosConnectionId: null,
    ...overrides,
  };
}

function keyRow(overrides: Row = {}): Row {
  return {
    id: randomUUID(),
    accountId: SUBJECT,
    credentialId: randomBytes(32),
    publicKey: Buffer.from('public-key'),
    userHandle: Buffer.from('user-handle'),
    rpId: RPID,
    importedAt: '2024-01-01T00:00:00Z',
    ...overrides,
  };
}

function emailIdentity() {
  return {
    provider: 'email' as const,
    provider_subject: EMAIL,
    linked_at: LINKED_AT,
    verified_email: EMAIL,
    workos_connection_id: null,
  };
}

type LiveRequest = Exclude<WebMirrorImportRequest, { status: 'deleted' }>;

function request(identities: LiveRequest['verified_identities']): LiveRequest {
  return {
    mode: 'web_mirror',
    app_user_id: SUBJECT,
    primary_email: EMAIL,
    rp_id: RPID,
    status: 'active',
    source_version: 200,
    passkeys: [],
    sso_authority: null,
    verified_identities: identities,
  };
}

function snapshotHashHex(req: LiveRequest) {
  const identities = req.verified_identities
    .map(({ continuity: _proof, ...identity }) => JSON.stringify(identity))
    .sort();
  const passkeys = req.passkeys
    .map(({ sign_count: _counter, backed_up: _backup, name: _name, ...key }) => JSON.stringify(key))
    .sort();
  return createHash('sha256')
    .update(
      JSON.stringify([
        req.status,
        req.primary_email,
        passkeys.length === 0 ? null : req.rp_id,
        req.sso_authority,
        identities,
        passkeys,
      ])
    )
    .digest('hex');
}

function isSignInMethodUpdate(statement: Statement) {
  return (
    (statement.kind === 'update' && statement.table === 'sign_in_methods') ||
    (statement.kind === 'execute' && /update\s+"uts"\."sign_in_methods"/i.test(statement.sql))
  );
}

function countDelete(statements: Statement[], table: string) {
  return statements.filter(statement => statement.kind === 'delete' && statement.table === table)
    .length;
}

function countExecuteContaining(statements: Statement[], needle: string) {
  return statements.filter(
    statement => statement.kind === 'execute' && statement.sql.toLowerCase().includes(needle)
  ).length;
}

function configureDefaultMocks() {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.remainingMethods.mockResolvedValue({
    passkey: true,
    method: true,
    ssoRequired: false,
    sso: false,
    usable: true,
  });
  mocks.containCredentialRecovery.mockResolvedValue(undefined);
  mocks.revokeEverything.mockResolvedValue({});
  mocks.feedEntriesOfTransaction.mockResolvedValue([]);
}

beforeEach(configureDefaultMocks);

describe('web account mirror batching', () => {
  it('updates adopted and refreshed sign-in methods with one set-based statement each, including null values', async () => {
    const adoptions = [0, 1, 2, 3].map(index => {
      const providerSubject = `adopt-${index}`;
      return {
        row: methodRow({
          providerSubject,
          legacyCredentialRef: null,
          verifiedEmail: null,
        }),
        desired: {
          provider: 'google' as const,
          provider_subject: providerSubject,
          linked_at: LINKED_AT,
          verified_email: index === 0 ? null : `adopt-${index}@example.test`,
          workos_connection_id: null,
        },
      };
    });
    const refreshes = [0, 1, 2, 3].map(index => {
      const providerSubject = `refresh-${index}`;
      return {
        row: methodRow({
          providerSubject,
          verifiedEmail: EMPTY_EMAIL,
        }),
        desired: {
          provider: 'google' as const,
          provider_subject: providerSubject,
          linked_at: LINKED_AT,
          verified_email: index === 0 ? null : `refresh-${index}@example.test`,
          workos_connection_id: null,
        },
      };
    });
    const email = methodRow({
      provider: 'email',
      providerSubject: EMAIL,
      legacyCredentialRef: identityRef('email', EMAIL),
      verifiedEmail: EMAIL,
    });
    const { tx, statements } = fixture({
      methods: [email, ...adoptions.map(item => item.row), ...refreshes.map(item => item.row)],
    });

    const result = await reconcileWebAccount(
      tx,
      request([
        emailIdentity(),
        ...adoptions.map(item => item.desired),
        ...refreshes.map(item => item.desired),
      ]),
      'development',
      RPID,
      { required: { kind: 'not_required' }, connection: null, unmirrored: new Map() }
    );

    expect(result.outcome).toBe('imported');
    const updates = statements.filter(isSignInMethodUpdate);
    expect(updates).toHaveLength(2);
    expect(updates.every(statement => statement.kind === 'execute')).toBe(true);
    expect(updates.every(statement => /from unnest\(/i.test(statement.sql))).toBe(true);
    const adoptionUpdate = updates.find(statement =>
      statement.sql.includes('legacy_credential_ref = decode')
    );
    const refreshUpdate = updates.find(statement =>
      statement.sql.includes('workos_connection_id = incoming.workos_connection_id')
    );
    expect(adoptionUpdate).toBeDefined();
    expect(refreshUpdate).toBeDefined();
    expect(JSON.stringify(adoptionUpdate!.params)).toContain('null');
    expect(JSON.stringify(refreshUpdate!.params)).toContain('null');
  });

  it('removes methods and passkeys with O(1) statements independent of the number removed', async () => {
    async function scenario(count: number) {
      configureDefaultMocks();
      const removedMethods = Array.from({ length: count }, (_, index) => {
        const providerSubject = `remove-${index}`;
        return methodRow({ providerSubject });
      });
      const removedKeys = Array.from({ length: count }, () => keyRow());
      const email = methodRow({
        provider: 'email',
        providerSubject: EMAIL,
        legacyCredentialRef: identityRef('email', EMAIL),
        verifiedEmail: EMAIL,
      });
      const { tx, statements } = fixture({
        methods: [email, ...removedMethods],
        keys: removedKeys,
        deletedMethods: removedMethods.map(row => ({
          id: row.id,
          provider: row.provider,
          providerSubject: row.providerSubject,
          legacyCredentialRef: row.legacyCredentialRef,
        })),
        deletedPasskeys: removedKeys.map(row => ({ credentialId: row.credentialId as Buffer })),
      });
      const result = await reconcileWebAccount(
        tx,
        request([emailIdentity()]),
        'development',
        RPID,
        { required: { kind: 'not_required' }, connection: null, unmirrored: new Map() }
      );
      return { result, statements };
    }

    const one = await scenario(1);
    expect(one.result.outcome).toBe('imported');
    const five = await scenario(5);
    expect(five.result.outcome).toBe('imported');

    expect(five.statements.length).toBe(one.statements.length);
    expect(countDelete(five.statements, 'sign_in_methods')).toBe(1);
    expect(countDelete(five.statements, 'passkey_credentials')).toBe(1);
    expect(countExecuteContaining(five.statements, 'credential_removal_fences')).toBe(1);
    expect(countExecuteContaining(five.statements, 'notices')).toBe(1);
    expect(countExecuteContaining(five.statements, 'subject_operations')).toBe(1);
    expect(countExecuteContaining(five.statements, 'audit_events')).toBe(2);
    const receiptInsert = five.statements.find(
      statement => statement.kind === 'execute' && statement.sql.includes('subject_operations')
    );
    expect(receiptInsert?.sql).not.toContain('request_digest');
    expect(mocks.remainingMethods).not.toHaveBeenCalled();
    expect(mocks.revokeEverything).toHaveBeenCalledTimes(1);
    expect(mocks.containCredentialRecovery).not.toHaveBeenCalled();
    expect(mocks.feedEntriesOfTransaction).toHaveBeenCalledTimes(1);
  });

  it('batches recovery audits, notices, fences and receipts for WorkOS loss and legacy aliases', async () => {
    const openaiIssuer = 'https://auth.openai.com';
    const openaiSubject = 'openai-subject';
    const openaiQualified = `${openaiIssuer}#${openaiSubject}`;
    const openaiRef = identityRef('openai', openaiSubject);
    const openaiAliasRef = identityRef('openai', openaiQualified);
    const workosRef = identityRef('workos', 'workos-subject');
    const orgId = '11111111-1111-4111-8111-111111111111';
    const openai = methodRow({
      provider: 'openai',
      providerSubject: openaiSubject,
      legacyCredentialRef: openaiRef,
    });
    const openaiAlias = methodRow({
      provider: 'openai',
      providerSubject: openaiQualified,
      legacyCredentialRef: null,
    });
    const workos = methodRow({
      provider: 'workos',
      providerSubject: 'workos-subject',
      legacyCredentialRef: workosRef,
      workosConnectionId: 'conn_1',
    });
    const email = methodRow({
      provider: 'email',
      providerSubject: EMAIL,
      legacyCredentialRef: identityRef('email', EMAIL),
      verifiedEmail: EMAIL,
    });
    const { tx, statements } = fixture({
      methods: [email, openai, openaiAlias, workos],
      deletedMethods: [
        {
          id: openai.id,
          provider: 'openai',
          providerSubject: openaiSubject,
          legacyCredentialRef: openaiRef,
        },
        {
          id: openaiAlias.id,
          provider: 'openai',
          providerSubject: openaiQualified,
          legacyCredentialRef: null,
        },
        {
          id: workos.id,
          provider: 'workos',
          providerSubject: 'workos-subject',
          legacyCredentialRef: workosRef,
        },
      ],
    });

    const result = await syncMirrorCredentialRemovals(tx, {
      environment: 'development',
      actor: 'system:web',
      subject: SUBJECT,
      sourceVersion: 200,
      account: { email: EMAIL, imported: true, recovery: false },
      requirement: { kind: 'required', orgId, workosOrganizationId: 'org_ext' },
      unmirrored: new Map([
        [
          'conn_1',
          {
            kind: 'ok' as const,
            appOrganizationId: orgId,
            workosOrganizationId: 'org_ext',
            verifiedDomains: new Set(['example.test']),
          },
        ],
      ]),
      feedMode: 'conservative',
      methods: [
        {
          provider: 'openai',
          providerSubject: openaiSubject,
          legacyCredentialRef: openaiRef,
        },
        {
          provider: 'github',
          providerSubject: 'missing-subject',
          legacyCredentialRef: identityRef('github', 'missing-subject'),
        },
        {
          provider: 'workos',
          providerSubject: 'workos-subject',
          legacyCredentialRef: workosRef,
        },
      ],
      passkeys: [],
    });

    expect(result).toEqual({ recovery: true, feedEntries: [], receipts: undefined });
    expect(mocks.remainingMethods).not.toHaveBeenCalled();
    expect(mocks.containCredentialRecovery).toHaveBeenCalledTimes(1);
    expect(mocks.revokeEverything).not.toHaveBeenCalled();
    expect(mocks.feedEntriesOfTransaction).toHaveBeenCalledTimes(1);

    const fence = statements.find(
      statement =>
        statement.kind === 'execute' && statement.sql.includes('credential_removal_fences')
    );
    expect(fence).toBeDefined();
    const fenceParams = fence!.params;
    const matchesBuffer = (value: unknown, expected: Buffer) =>
      Buffer.isBuffer(value)
        ? value.equals(expected)
        : value instanceof Uint8Array && Buffer.from(value).equals(expected);
    expect(fenceParams.some(value => matchesBuffer(value, openaiAliasRef))).toBe(true);
    expect(fenceParams.some(value => matchesBuffer(value, openaiRef))).toBe(true);
    expect(fenceParams.some(value => matchesBuffer(value, workosRef))).toBe(true);

    const removalAudit = statements.find(
      statement =>
        statement.kind === 'execute' &&
        statement.sql.includes('audit_events') &&
        JSON.stringify(statement.params).includes('credential_removal.synced')
    );
    expect(removalAudit).toBeDefined();
    const auditAttributePayloads = removalAudit!.params.filter(
      (value): value is string => typeof value === 'string' && value.includes('strongestClassLost')
    );
    const auditAttributes = auditAttributePayloads.map(
      payload => JSON.parse(payload) as Record<string, unknown>
    );
    expect(auditAttributes).toHaveLength(2);
    expect(auditAttributes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          method: 'openai',
          removed: true,
          recoveryRequired: false,
          strongestClassLost: null,
        }),
        expect.objectContaining({
          method: 'workos',
          removed: true,
          recoveryRequired: true,
          strongestClassLost: 'sso',
        }),
      ])
    );
    expect(auditAttributes.some(attributes => attributes.method === 'github')).toBe(false);

    const notices = statements.find(
      statement => statement.kind === 'execute' && statement.sql.includes('notices')
    );
    expect(notices).toBeDefined();
    expect(notices!.params).toContain(JSON.stringify({ method: 'workos', change: 'removed' }));
    expect(notices!.params).toContain(JSON.stringify({ method: 'openai', change: 'removed' }));

    const receipts = statements.find(
      statement => statement.kind === 'execute' && statement.sql.includes('subject_operations')
    );
    expect(receipts).toBeDefined();
    expect(receipts!.sql).not.toContain('request_digest');
    expect(receipts!.sql).toMatch(/from unnest\(/i);
    expect(
      receipts!.params.find(
        value =>
          Array.isArray(value) &&
          value.length === 3 &&
          value.every(item => typeof item === 'boolean')
      )
    ).toEqual([false, false, true]);
  });

  it('keeps audit recoveryRequired on the removal that quarantines and receipts recovery once reached', async () => {
    const orgId = '11111111-1111-4111-8111-111111111111';
    const workos = methodRow({
      provider: 'workos',
      providerSubject: 'workos-first',
      workosConnectionId: 'conn_first',
    });
    const openai = methodRow({
      provider: 'openai',
      providerSubject: 'openai-second',
    });
    const { tx, statements } = fixture({
      methods: [workos, openai],
      deletedMethods: [
        {
          id: workos.id,
          provider: workos.provider,
          providerSubject: workos.providerSubject,
          legacyCredentialRef: workos.legacyCredentialRef,
        },
        {
          id: openai.id,
          provider: openai.provider,
          providerSubject: openai.providerSubject,
          legacyCredentialRef: openai.legacyCredentialRef,
        },
      ],
    });

    const result = await syncMirrorCredentialRemovals(tx, {
      environment: 'development',
      actor: 'system:web',
      subject: SUBJECT,
      sourceVersion: 200,
      account: { email: EMAIL, imported: true, recovery: false },
      requirement: { kind: 'required', orgId, workosOrganizationId: 'org_ext' },
      unmirrored: new Map([
        [
          'conn_first',
          {
            kind: 'ok' as const,
            appOrganizationId: orgId,
            workosOrganizationId: 'org_ext',
            verifiedDomains: new Set(['example.test']),
          },
        ],
      ]),
      feedMode: 'conservative',
      methods: [
        {
          provider: 'workos',
          providerSubject: 'workos-first',
          legacyCredentialRef: workos.legacyCredentialRef as Buffer,
        },
        {
          provider: 'openai',
          providerSubject: 'openai-second',
          legacyCredentialRef: openai.legacyCredentialRef as Buffer,
        },
      ],
      passkeys: [],
    });

    expect(result.recovery).toBe(true);
    const removalAudit = statements.find(
      statement =>
        statement.kind === 'execute' &&
        statement.sql.includes('audit_events') &&
        JSON.stringify(statement.params).includes('credential_removal.synced')
    );
    const auditAttributes = removalAudit!.params
      .filter(
        (value): value is string =>
          typeof value === 'string' && value.includes('strongestClassLost')
      )
      .map(payload => JSON.parse(payload) as Record<string, unknown>);
    expect(
      auditAttributes.map(({ method, removed, recoveryRequired, strongestClassLost }) => ({
        method,
        removed,
        recoveryRequired,
        strongestClassLost,
      }))
    ).toEqual([
      {
        method: 'workos',
        removed: true,
        recoveryRequired: true,
        strongestClassLost: 'sso',
      },
      {
        method: 'openai',
        removed: true,
        recoveryRequired: false,
        strongestClassLost: null,
      },
    ]);

    const receipts = statements.find(
      statement => statement.kind === 'execute' && statement.sql.includes('subject_operations')
    );
    expect(
      receipts!.params.find(
        value =>
          Array.isArray(value) &&
          value.length === 2 &&
          value.every(item => typeof item === 'boolean')
      )
    ).toEqual([true, true]);
  });

  it('attributes overlapping aliases and fences each removal target/effective pair', async () => {
    const providerSubject = 'overlap-subject';
    const qualifiedSubject = `https://auth.openai.com#${providerSubject}`;
    const bareRef = identityRef('openai', providerSubject);
    const qualifiedRef = identityRef('openai', qualifiedSubject);
    const bareRow = methodRow({
      provider: 'openai',
      providerSubject,
      legacyCredentialRef: bareRef,
    });
    const qualifiedRow = methodRow({
      provider: 'openai',
      providerSubject: qualifiedSubject,
      legacyCredentialRef: qualifiedRef,
    });
    const email = methodRow({
      provider: 'email',
      providerSubject: EMAIL,
      legacyCredentialRef: identityRef('email', EMAIL),
      verifiedEmail: EMAIL,
    });
    const { tx, statements } = fixture({
      methods: [email, bareRow, qualifiedRow],
      deletedMethods: [
        { id: bareRow.id, provider: 'openai', providerSubject, legacyCredentialRef: bareRef },
        {
          id: qualifiedRow.id,
          provider: 'openai',
          providerSubject: qualifiedSubject,
          legacyCredentialRef: qualifiedRef,
        },
      ],
    });

    const result = await reconcileWebAccount(tx, request([emailIdentity()]), 'development', RPID, {
      required: { kind: 'not_required' },
      connection: null,
      unmirrored: new Map(),
    });

    expect(result.outcome).toBe('imported');
    const remove = statements.find(
      statement => statement.kind === 'delete' && statement.table === 'sign_in_methods'
    );
    expect(remove).toBeDefined();
    expect(remove!.sql.toLowerCase()).toContain('legacy_credential_ref');
    expect(remove!.sql.toLowerCase()).toContain('is null');
    expect(remove!.sql.toLowerCase()).toContain('provider_subject');
    expect(remove!.sql.toLowerCase()).toContain(' in (');
    expect(remove!.params).toContain('openai');
    expect(remove!.params).toContain(providerSubject);
    expect(remove!.params).toContain(qualifiedSubject);

    const matchesBuffer = (value: unknown, expected: Buffer) =>
      Buffer.isBuffer(value)
        ? value.equals(expected)
        : value instanceof Uint8Array && Buffer.from(value).equals(expected);
    const fence = statements.find(
      statement =>
        statement.kind === 'execute' && statement.sql.includes('credential_removal_fences')
    );
    expect(fence).toBeDefined();
    expect(fence!.params).toHaveLength(10);
    const fenceRows = Array.from({ length: 2 }, (_, index) =>
      fence!.params.slice(index * 5, index * 5 + 5)
    );
    expect(fenceRows[0]![0]).toBe(SUBJECT);
    expect(matchesBuffer(fenceRows[0]![1], bareRef)).toBe(true);
    expect(matchesBuffer(fenceRows[0]![2], bareRef)).toBe(true);
    expect(fenceRows[0]![3]).toBe(200);
    expect(fenceRows[0]![4]).toBeNull();
    expect(fenceRows[1]![0]).toBe(SUBJECT);
    expect(matchesBuffer(fenceRows[1]![1], qualifiedRef)).toBe(true);
    expect(matchesBuffer(fenceRows[1]![2], qualifiedRef)).toBe(true);
    expect(fenceRows[1]![3]).toBe(200);
    expect(fenceRows[1]![4]).toBeNull();
  });

  it('batches replay adoption updates and records import receipts on replay', async () => {
    const providerSubject = 'replay-adopt';
    const adopted = methodRow({
      provider: 'google',
      providerSubject,
      legacyCredentialRef: null,
      verifiedEmail: null,
    });
    const email = methodRow({
      provider: 'email',
      providerSubject: EMAIL,
      legacyCredentialRef: identityRef('email', EMAIL),
      verifiedEmail: EMAIL,
    });
    const replayRequest = request([
      emailIdentity(),
      {
        provider: 'google',
        provider_subject: providerSubject,
        linked_at: LINKED_AT,
        verified_email: 'replay@example.test',
        workos_connection_id: null,
      },
    ]);
    const { tx, statements } = fixture({
      methods: [email, adopted],
      previousVersion: '200',
      previousHashHex: snapshotHashHex(replayRequest),
      previousDeleted: false,
    });

    const result = await reconcileWebAccount(tx, replayRequest, 'development', RPID, {
      required: { kind: 'not_required' },
      connection: null,
      unmirrored: new Map(),
    });

    expect(result.outcome).toBe('already_imported');
    const updates = statements.filter(isSignInMethodUpdate);
    expect(updates).toHaveLength(1);
    expect(updates[0]!.kind).toBe('execute');
    expect(updates[0]!.sql).toMatch(/from unnest\(/i);
    const importReceipts = statements.filter(
      statement => statement.kind === 'execute' && statement.sql.includes('account_import_receipts')
    );
    expect(importReceipts).toHaveLength(1);
    expect(importReceipts[0]!.params).toContain('google');
    expect(importReceipts[0]!.params).toContain(providerSubject);
    expect(mocks.feedEntriesOfTransaction).not.toHaveBeenCalled();
  });

  it('reads the transaction feed once when a deferred unblock follows credential removals', async () => {
    const removed = methodRow({ provider: 'google', providerSubject: 'remove-unblock' });
    const email = methodRow({
      provider: 'email',
      providerSubject: EMAIL,
      legacyCredentialRef: identityRef('email', EMAIL),
      verifiedEmail: EMAIL,
    });
    const feedEntries = [
      {
        kind: 'unblocked_account' as const,
        id: SUBJECT,
        revokedBefore: null,
        revokedAt: 1000,
        expiresAt: 2000,
      },
    ];
    mocks.feedEntriesOfTransaction.mockResolvedValue(feedEntries);
    const { tx, statements } = fixture({
      account: accountRow({ status: 'blocked', blockedAt: '2024-01-01T00:00:00Z' }),
      methods: [email, removed],
      deletedMethods: [
        {
          id: removed.id,
          provider: removed.provider,
          providerSubject: removed.providerSubject,
          legacyCredentialRef: removed.legacyCredentialRef,
        },
      ],
    });

    const result = await reconcileWebAccount(tx, request([emailIdentity()]), 'development', RPID, {
      required: { kind: 'not_required' },
      connection: null,
      unmirrored: new Map(),
    });

    expect(result).toEqual({ outcome: 'imported', feedEntries });
    expect(mocks.feedEntriesOfTransaction).toHaveBeenCalledTimes(1);
    const removalReceipts = statements.filter(
      statement =>
        statement.kind === 'execute' &&
        statement.sql.includes('subject_operations') &&
        /from unnest\(/i.test(statement.sql)
    );
    expect(removalReceipts).toHaveLength(1);
    expect(
      removalReceipts[0]!.params.filter(
        value => typeof value === 'string' && value.includes('unblocked_account')
      )
    ).toHaveLength(1);
  });

  it('records mirror credential-removal receipts in one fixed-bind statement beyond the batch boundary', async () => {
    const { tx, statements } = fixture({});
    const receipts = Array.from({ length: 1001 }, () => ({
      operationId: randomUUID(),
      ref: randomBytes(32),
    }));
    const feedEntries = [
      {
        kind: 'subject' as const,
        id: SUBJECT,
        revokedBefore: 1,
        revokedAt: 2,
        expiresAt: 3,
      },
    ];

    await recordMirrorCredentialRemovalReceipts(tx, {
      subject: SUBJECT,
      sourceVersion: 1,
      feedEntries,
      recovery: false,
      receipts,
    });

    expect(statements).toHaveLength(1);
    const insert = statements[0]!;
    expect(insert.kind).toBe('execute');
    expect(insert.sql).toContain('subject_operations');
    expect(insert.sql).not.toContain('request_digest');
    expect(insert.sql).toMatch(/from unnest\(/i);
    expect(
      insert.params.filter(value => typeof value === 'string' && value.includes('revoked_before'))
    ).toHaveLength(1);
    expect(insert.params.some(value => Array.isArray(value) && value.length === 1001)).toBe(true);
  });

  it('rejects reserved subjects even with no removals and preserves an existing recovery state', async () => {
    const { tx, statements } = fixture({});
    await expect(
      syncMirrorCredentialRemovals(tx, {
        environment: 'development',
        actor: 'system:web',
        subject: 'uts_reserved',
        sourceVersion: 1,
        account: { email: EMAIL, imported: true, recovery: true },
        requirement: { kind: 'not_required' },
        unmirrored: new Map(),
        feedMode: 'conservative',
        methods: [],
        passkeys: [],
      })
    ).rejects.toMatchObject({ sqlState: '22023' });
    await expect(
      syncMirrorCredentialRemovals(tx, {
        environment: 'development',
        actor: 'system:web',
        subject: SUBJECT,
        sourceVersion: 1,
        account: { email: EMAIL, imported: true, recovery: true },
        requirement: { kind: 'not_required' },
        unmirrored: new Map(),
        feedMode: 'conservative',
        methods: [],
        passkeys: [],
      })
    ).resolves.toEqual({ recovery: true, feedEntries: undefined, receipts: undefined });
    expect(statements).toHaveLength(0);
  });

  it('rejects reserved subjects and invalid passkey lengths before any statement', async () => {
    const { tx } = fixture({});
    await expect(
      syncMirrorCredentialRemovals(tx, {
        environment: 'development',
        actor: 'system:web',
        subject: 'uts_reserved',
        sourceVersion: 1,
        account: null,
        requirement: { kind: 'not_required' },
        unmirrored: new Map(),
        feedMode: 'conservative',
        methods: [
          {
            provider: 'google',
            providerSubject: 'subject',
            legacyCredentialRef: identityRef('google', 'subject'),
          },
        ],
        passkeys: [],
      })
    ).rejects.toMatchObject({ sqlState: '22023' });

    await expect(
      syncMirrorCredentialRemovals(tx, {
        environment: 'development',
        actor: 'system:web',
        subject: SUBJECT,
        sourceVersion: 1,
        account: null,
        requirement: { kind: 'not_required' },
        unmirrored: new Map(),
        feedMode: 'conservative',
        methods: [],
        passkeys: [{ credentialId: Buffer.alloc(8) }],
      })
    ).rejects.toMatchObject({ sqlState: '22023' });
  });
});
