import { randomBytes, randomUUID } from 'node:crypto';
import type { WebMirrorImportRequest } from '@kilocode/uts-contracts';
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { UtsDb } from '../../src/db/client';
import {
  accounts,
  authorityHolds,
  credentialRemovalFences,
  passkeyCredentials,
  revocations,
  signInMethods,
  webAccountMirrors,
} from '../../src/db/schema';
import { identityRef } from '../../src/subjects/credential-authority';
import { removeMirroredCredentials } from '../../src/subjects/credential-removal';
import type * as RevokeStore from '../../src/subjects/revoke-store';
import { type MirrorAuthority, reconcileWebAccount } from '../../src/subjects/web-account-mirror';

const hoisted = vi.hoisted(() => ({ revokeCalls: 0 }));

vi.mock('../../src/subjects/revoke-store', async importOriginal => {
  const actual = await importOriginal<typeof RevokeStore>();
  return {
    ...actual,
    revokeEverything: async () => {
      hoisted.revokeCalls += 1;
      return {};
    },
    blockInFeed: async () => ({ rows: [], rowCount: 0 }),
  };
});

const dialect = new PgDialect();
const SUBJECT = '11111111-1111-4111-8111-111111111111';
const EMAIL = 'alice@example.test';
const LINKED_AT = '2024-01-01T00:00:00.000Z';
const RP_ID = 'example.test';
const AUTHORITY: MirrorAuthority = {
  required: { kind: 'not_required' },
  connection: null,
  unmirrored: new Map(),
};

type MethodRow = {
  id: string;
  accountId: string;
  provider: 'email' | 'github' | 'google' | 'workos';
  providerSubject: string;
  legacyCredentialRef: Buffer | null;
  verifiedEmail: string | null;
  workosConnectionId: string | null;
};

type FenceRow = {
  version: string;
  ref: Buffer;
  effectiveRef: Buffer | null;
  legacyClass: string | null;
};

type KeyRow = {
  id: string;
  accountId: string;
  credentialId: Buffer;
  publicKey: Buffer;
  userHandle: Buffer;
  rpId: string;
  importedAt: string | null;
};

type Fixture = {
  version: number;
  methods: MethodRow[];
  keys?: KeyRow[];
  deletedMethods?: {
    provider: string;
    providerSubject: string;
    legacyRef: Buffer | null;
    workosConnectionId?: string | null;
    verifiedEmail?: string | null;
  }[];
  deletedKeys?: Buffer[];
  account?: Partial<ReturnType<typeof accountRow>>;
  fences?: FenceRow[];
  remaining?: { passkey: boolean; method: boolean; sso?: boolean; ssoRequired?: boolean };
};

const compactSql = (value: string) => value.replace(/\s+/g, ' ').trim();

function accountRow(version: number) {
  const importedAt = '2024-01-01T00:00:00.000Z';
  const previous = String(version - 1);
  return {
    id: SUBJECT,
    status: 'active',
    primaryEmail: EMAIL,
    statusVersion: previous,
    emailVersion: previous,
    credentialImportVersion: previous,
    unblockWait: 0,
    credentialRecoveryRequired: false,
    importedAt,
    email: EMAIL,
    imported: importedAt,
    version: previous,
    recovery: false,
  };
}

function fixture(options: Fixture) {
  const statements: string[] = [];
  const executed: string[] = [];
  const executedQueries: { text: string; params: unknown[] }[] = [];
  const account = { ...accountRow(options.version), ...options.account };

  const tableName = (table: unknown) => {
    if (table === accounts) return 'accounts';
    if (table === signInMethods) return 'sign_in_methods';
    if (table === passkeyCredentials) return 'passkey_credentials';
    if (table === credentialRemovalFences) return 'credential_removal_fences';
    if (table === authorityHolds) return 'authority_holds';
    if (table === revocations) return 'revocations';
    if (table === webAccountMirrors) return 'web_account_mirrors';
    return 'unknown';
  };

  const selectBuilder = (fields: Record<string, unknown>) => {
    let table: unknown;
    const builder = {
      from(value: unknown) {
        table = value;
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
      innerJoin() {
        return builder;
      },
      getSQL() {
        return sql`(select 1)`;
      },
      then(onFulfilled?: (value: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) {
        return (async () => {
          const name = tableName(table);
          statements.push(`select:${name}`);
          if (table === accounts) return [account];
          if (table === credentialRemovalFences) return options.fences ?? [];
          if (table === authorityHolds) return [];
          if (table === revocations) return [];
          if (table === signInMethods) {
            if ('providerSubject' in fields) return options.methods;
            return [];
          }
          if (table === passkeyCredentials) {
            if ('credentialId' in fields) return options.keys ?? [];
            return [];
          }
          return [];
        })().then(onFulfilled, onRejected);
      },
    };
    return builder;
  };

  const tx = {
    async execute(query: SQL) {
      const { sql: raw, params } = dialect.sqlToQuery(query);
      const text = compactSql(raw);
      executed.push(text);
      executedQueries.push({ text, params });
      statements.push('execute');
      if (text.includes('floorVersion')) {
        return {
          rows: [
            {
              floorVersion: '0',
              previousVersion: null,
              previousHashHex: null,
              previousDeleted: null,
              previousFeedEntries: null,
              tombstones: [],
            },
          ],
          rowCount: 1,
        };
      }
      if (text.includes('otherPending')) {
        return {
          rows: [{ otherPending: false, anyPending: false, holder: false, otherMethod: false }],
          rowCount: 1,
        };
      }
      if (/AS\s+"?passkey"?/.test(text)) {
        const remaining = options.remaining ?? { passkey: false, method: true };
        const sso = remaining.sso ?? false;
        const ssoRequired = remaining.ssoRequired ?? false;
        const usable = sso || (!ssoRequired && (remaining.passkey || remaining.method));
        return { rows: [{ ...remaining, sso, ssoRequired, usable }], rowCount: 1 };
      }
      if (/^DELETE FROM/i.test(text) && text.includes('passkey_credentials')) {
        // node-postgres decodes a built-in bytea to Buffer, but a custom domain such as
        // uts.sha256 comes back as a hex string unless the query casts it to bytea.
        const cast = /credential_id\s*::\s*bytea/.test(text);
        return {
          rows: (options.deletedKeys ?? []).map(credentialId => ({
            credentialId: cast ? credentialId : `\\x${credentialId.toString('hex')}`,
          })),
          rowCount: options.deletedKeys?.length ?? 0,
        };
      }
      if (/^DELETE FROM/i.test(text) && text.includes('sign_in_methods')) {
        const cast = /legacy_credential_ref\s*::\s*bytea/.test(text);
        return {
          rows: (options.deletedMethods ?? []).map(row => ({
            ...row,
            legacyRef:
              row.legacyRef === null
                ? null
                : cast
                  ? row.legacyRef
                  : `\\x${row.legacyRef.toString('hex')}`,
          })),
          rowCount: options.deletedMethods?.length ?? 0,
        };
      }
      return { rows: [], rowCount: 0 };
    },
    select(fields: Record<string, unknown>) {
      return selectBuilder(fields);
    },
    insert(table: unknown) {
      const builder = {
        values() {
          return builder;
        },
        onConflictDoUpdate() {
          return builder;
        },
        returning() {
          return builder;
        },
        then(onFulfilled?: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) {
          return (async () => {
            statements.push(`insert:${tableName(table)}`);
            return [];
          })().then(onFulfilled, onRejected);
        },
      };
      return builder;
    },
    update(table: unknown) {
      const builder = {
        set() {
          return builder;
        },
        where() {
          return builder;
        },
        returning() {
          return builder;
        },
        then(onFulfilled?: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) {
          return (async () => {
            statements.push(`update:${tableName(table)}`);
            return { rowCount: 1, rows: [] };
          })().then(onFulfilled, onRejected);
        },
      };
      return builder;
    },
    delete(table: unknown) {
      const builder = {
        where() {
          return builder;
        },
        returning() {
          return builder;
        },
        then(onFulfilled?: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) {
          return (async () => {
            statements.push(`delete:${tableName(table)}`);
            return { rowCount: 0, rows: [] };
          })().then(onFulfilled, onRejected);
        },
      };
      return builder;
    },
  } as unknown as UtsDb;

  return {
    tx,
    statements,
    executed,
    count: (prefix: string) => statements.filter(statement => statement.startsWith(prefix)).length,
    executesMatching: (needle: string) =>
      executed.filter(statement => statement.includes(needle)).length,
    auditEvents: () =>
      executedQueries
        .filter(
          query => /^INSERT INTO/i.test(query.text) && query.text.includes('"uts"."audit_events"')
        )
        .flatMap(query => {
          const events: {
            type?: string;
            data?: { attributes?: Record<string, unknown> };
          }[] = [];
          for (let index = 0; index + 3 < query.params.length; index += 4) {
            const event = query.params[index + 3];
            if (typeof event === 'string') events.push(JSON.parse(event));
          }
          return events;
        }),
    subjectOperations: () =>
      executedQueries
        .filter(
          query =>
            /^INSERT INTO/i.test(query.text) && query.text.includes('"uts"."subject_operations"')
        )
        .flatMap(query => {
          const rows: { operationId: string; recoveryRequired: boolean }[] = [];
          for (let index = 0; index + 5 < query.params.length; index += 6) {
            rows.push({
              operationId: query.params[index] as string,
              recoveryRequired: query.params[index + 5] as boolean,
            });
          }
          return rows;
        }),
  };
}

type Snapshot = Exclude<WebMirrorImportRequest, { status: 'deleted' }>;

function snapshot(
  version: number,
  identities: Snapshot['verified_identities']
): WebMirrorImportRequest {
  return {
    mode: 'web_mirror',
    app_user_id: SUBJECT,
    primary_email: EMAIL,
    rp_id: RP_ID,
    status: 'active',
    source_version: version,
    passkeys: [],
    sso_authority: null,
    verified_identities: identities,
  } as WebMirrorImportRequest;
}

function identity(
  provider: 'email' | 'github' | 'google',
  providerSubject: string,
  verifiedEmail: string | null,
  legacyProviderSubject?: string
) {
  return {
    provider,
    provider_subject: providerSubject,
    ...(legacyProviderSubject === undefined
      ? {}
      : { legacy_provider_subject: legacyProviderSubject }),
    linked_at: LINKED_AT,
    verified_email: verifiedEmail,
    workos_connection_id: null,
  };
}

beforeEach(() => {
  hoisted.revokeCalls = 0;
});

describe('web account mirror batching', () => {
  it('updates adopted and refreshed sign-in methods in constant statements as the count grows', async () => {
    const run = async (count: number) => {
      const adopted = Array.from({ length: count }, (_, index) => ({
        id: randomUUID(),
        accountId: SUBJECT,
        provider: 'github' as const,
        providerSubject: `adopt-${index}`,
        legacyCredentialRef: null,
        verifiedEmail: null,
        workosConnectionId: null,
      }));
      const refreshed = Array.from({ length: count }, (_, index) => ({
        id: randomUUID(),
        accountId: SUBJECT,
        provider: 'google' as const,
        providerSubject: `refresh-${index}`,
        legacyCredentialRef: identityRef('google', `refresh-${index}`),
        verifiedEmail: null,
        workosConnectionId: null,
      }));
      const email = {
        id: randomUUID(),
        accountId: SUBJECT,
        provider: 'email' as const,
        providerSubject: EMAIL,
        legacyCredentialRef: identityRef('email', EMAIL),
        verifiedEmail: EMAIL,
        workosConnectionId: null,
      };
      const result = fixture({ version: 100, methods: [email, ...adopted, ...refreshed] });
      const request = snapshot(100, [
        identity('email', EMAIL, EMAIL),
        ...adopted.map(row => identity('github', row.providerSubject, EMAIL)),
        ...refreshed.map(row => identity('google', row.providerSubject, EMAIL)),
      ]);
      const row = await reconcileWebAccount(result.tx, request, 'development', RP_ID, AUTHORITY);
      expect(row.outcome).toBe('imported');
      return result;
    };

    const small = await run(1);
    const large = await run(6);
    expect(large.statements.length).toBe(small.statements.length);
    // One set-based update for adopted methods and one for refreshed values, not per row.
    const methodUpdates = large.executed.filter(text => /^UPDATE .*sign_in_methods/i.test(text));
    expect(methodUpdates).toHaveLength(2);
  });

  it('removes mirrored identities and passkeys in constant statements as the count grows', async () => {
    const run = async (count: number) => {
      const email = {
        id: randomUUID(),
        accountId: SUBJECT,
        provider: 'email' as const,
        providerSubject: EMAIL,
        legacyCredentialRef: identityRef('email', EMAIL),
        verifiedEmail: EMAIL,
        workosConnectionId: null,
      };
      const removed = Array.from({ length: count }, (_, index) => ({
        id: randomUUID(),
        accountId: SUBJECT,
        provider: 'github' as const,
        providerSubject: `remove-${index}`,
        legacyCredentialRef: identityRef('github', `remove-${index}`),
        verifiedEmail: EMAIL,
        workosConnectionId: null,
      }));
      const keys = Array.from({ length: count }, () => {
        const credentialId = randomBytes(32);
        return {
          id: randomUUID(),
          accountId: SUBJECT,
          credentialId,
          publicKey: Buffer.from([1, 2, 3]),
          userHandle: randomBytes(32),
          rpId: RP_ID,
          importedAt: LINKED_AT,
        };
      });
      const result = fixture({
        version: 100,
        methods: [email, ...removed],
        keys,
        deletedMethods: removed.map(row => ({
          provider: row.provider,
          providerSubject: row.providerSubject,
          legacyRef: row.legacyCredentialRef,
        })),
        deletedKeys: keys.map(row => row.credentialId),
        remaining: { passkey: false, method: true },
      });
      const row = await reconcileWebAccount(
        result.tx,
        snapshot(100, [identity('email', EMAIL, EMAIL)]),
        'development',
        RP_ID,
        AUTHORITY
      );
      expect(row.outcome).toBe('imported');
      return result;
    };

    const small = await run(1);
    const large = await run(6);
    expect(large.statements.length).toBe(small.statements.length);
    expect(hoisted.revokeCalls).toBe(2);
    expect(large.executesMatching('DELETE FROM "uts"."sign_in_methods"')).toBe(1);
    expect(large.executesMatching('DELETE FROM "uts"."passkey_credentials"')).toBe(1);
    expect(large.executesMatching('INSERT INTO "uts"."credential_removal_fences"')).toBe(1);
    expect(large.executesMatching('INSERT INTO "uts"."notices"')).toBe(1);
    expect(large.executesMatching('INSERT INTO "uts"."subject_operations"')).toBe(1);
    // One batched removal audit statement plus the mirror's single import audit event.
    expect(large.executesMatching('INSERT INTO "uts"."audit_events"')).toBe(2);
    const removalAudits = large
      .auditEvents()
      .filter(event => event.type === 'ai.kilo.uts.credential_removal.synced');
    expect(removalAudits).toHaveLength(12);
    expect(
      removalAudits.filter(event => event.data?.attributes?.method === 'passkey')
    ).toHaveLength(6);
  });

  it('attributes recovery only to the removal that empties the usable methods', async () => {
    const credentialId = randomBytes(32);
    const first = identityRef('github', 'first');
    const second = identityRef('github', 'second');
    const result = fixture({
      version: 100,
      methods: [],
      deletedMethods: [
        { provider: 'github', providerSubject: 'first', legacyRef: first },
        { provider: 'github', providerSubject: 'second', legacyRef: second },
      ],
      deletedKeys: [credentialId],
      remaining: { passkey: false, method: false },
    });
    const recovery = await removeMirroredCredentials(result.tx, {
      environment: 'development',
      subject: SUBJECT,
      actor: 'system:web',
      email: EMAIL,
      sourceVersion: 100,
      required: { kind: 'not_required' },
      unmirrored: new Map(),
      feedMode: 'credential',
      methods: [
        { provider: 'github', providerSubject: 'first', legacyCredentialRef: first },
        { provider: 'github', providerSubject: 'second', legacyCredentialRef: second },
      ],
      keys: [{ credentialId }],
    });
    expect(recovery).toBe(true);
    const audits = result
      .auditEvents()
      .filter(event => event.type === 'ai.kilo.uts.credential_removal.synced');
    expect(audits).toHaveLength(3);
    expect(audits.map(event => event.data?.attributes?.recoveryRequired ?? false)).toEqual([
      false,
      false,
      true,
    ]);
    const operations = result.subjectOperations();
    expect(operations.map(operation => operation.recoveryRequired)).toEqual([false, false, true]);
  });

  it('attributes strongestClassLost only to the WorkOS removal that ends SSO', async () => {
    const first = identityRef('workos', 'first');
    const second = identityRef('workos', 'second');
    const result = fixture({
      version: 100,
      methods: [],
      deletedMethods: [
        {
          provider: 'workos',
          providerSubject: 'first',
          legacyRef: first,
          workosConnectionId: 'connection-1',
          verifiedEmail: EMAIL,
        },
        {
          provider: 'workos',
          providerSubject: 'second',
          legacyRef: second,
          workosConnectionId: 'connection-1',
          verifiedEmail: EMAIL,
        },
      ],
      remaining: { passkey: false, method: false, ssoRequired: true },
    });
    const recovery = await removeMirroredCredentials(result.tx, {
      environment: 'development',
      subject: SUBJECT,
      actor: 'system:web',
      email: EMAIL,
      sourceVersion: 100,
      required: { kind: 'required', orgId: 'org-1', workosOrganizationId: 'org-workos-1' },
      unmirrored: new Map([
        [
          'connection-1',
          {
            kind: 'ok',
            appOrganizationId: 'org-1',
            workosOrganizationId: 'org-workos-1',
            verifiedDomains: new Set(['example.test']),
          },
        ],
      ]),
      feedMode: 'credential',
      methods: [
        { provider: 'workos', providerSubject: 'first', legacyCredentialRef: first },
        { provider: 'workos', providerSubject: 'second', legacyCredentialRef: second },
      ],
      keys: [],
    });
    expect(recovery).toBe(true);
    const audits = result
      .auditEvents()
      .filter(event => event.type === 'ai.kilo.uts.credential_removal.synced');
    expect(audits).toHaveLength(2);
    expect(audits.map(event => event.data?.attributes?.strongestClassLost ?? null)).toEqual([
      null,
      'sso',
    ]);
    expect(audits.map(event => event.data?.attributes?.recoveryRequired ?? false)).toEqual([
      false,
      true,
    ]);
    const operations = result.subjectOperations();
    expect(operations.map(operation => operation.recoveryRequired)).toEqual([false, true]);
  });

  it('defers an unblock while the database cooldown wait is positive', async () => {
    const email = {
      id: randomUUID(),
      accountId: SUBJECT,
      provider: 'email' as const,
      providerSubject: EMAIL,
      legacyCredentialRef: identityRef('email', EMAIL),
      verifiedEmail: EMAIL,
      workosConnectionId: null,
    };
    const result = fixture({
      version: 100,
      methods: [email],
      account: { status: 'blocked', unblockWait: 30 },
    });
    const row = await reconcileWebAccount(
      result.tx,
      snapshot(100, [identity('email', EMAIL, EMAIL)]),
      'development',
      RP_ID,
      AUTHORITY
    );
    expect(row).toEqual({ outcome: 'unavailable' });
    expect(
      result.statements.filter(statement => /^(insert|update|delete):/.test(statement))
    ).toEqual([]);
  });

  it('refuses a snapshot carrying a legacy alias when the same-version fence names the canonical subject', async () => {
    const canonical = 'canonical-subject';
    const legacy = 'legacy-subject';
    const email = {
      id: randomUUID(),
      accountId: SUBJECT,
      provider: 'email' as const,
      providerSubject: EMAIL,
      legacyCredentialRef: identityRef('email', EMAIL),
      verifiedEmail: EMAIL,
      workosConnectionId: null,
    };
    for (const fence of [
      { ref: identityRef('google', canonical), effectiveRef: null },
      {
        ref: identityRef('google', 'unrelated-subject'),
        effectiveRef: identityRef('google', canonical),
      },
    ]) {
      const result = fixture({
        version: 100,
        methods: [email],
        fences: [{ version: '100', legacyClass: null, ...fence }],
      });
      const row = await reconcileWebAccount(
        result.tx,
        snapshot(100, [
          identity('email', EMAIL, EMAIL),
          identity('google', canonical, EMAIL, legacy),
        ]),
        'development',
        RP_ID,
        AUTHORITY
      );
      expect(row).toEqual({ outcome: 'refused', error: 'stale' });
      expect(result.executesMatching('INSERT INTO "uts"."sign_in_methods"')).toBe(0);
    }
  });

  it('still refuses a snapshot when the same-version fence uses its legacy alias', async () => {
    const canonical = 'canonical-subject';
    const legacy = 'legacy-subject';
    const email = {
      id: randomUUID(),
      accountId: SUBJECT,
      provider: 'email' as const,
      providerSubject: EMAIL,
      legacyCredentialRef: identityRef('email', EMAIL),
      verifiedEmail: EMAIL,
      workosConnectionId: null,
    };
    const result = fixture({
      version: 100,
      methods: [email],
      fences: [
        {
          version: '100',
          ref: identityRef('google', legacy),
          effectiveRef: null,
          legacyClass: null,
        },
      ],
    });
    const row = await reconcileWebAccount(
      result.tx,
      snapshot(100, [
        identity('email', EMAIL, EMAIL),
        identity('google', canonical, EMAIL, legacy),
      ]),
      'development',
      RP_ID,
      AUTHORITY
    );
    expect(row).toEqual({ outcome: 'refused', error: 'stale' });
  });

  it('imports a snapshot carrying a legacy alias when no same-version fence matches', async () => {
    const canonical = 'canonical-subject';
    const legacy = 'legacy-subject';
    const email = {
      id: randomUUID(),
      accountId: SUBJECT,
      provider: 'email' as const,
      providerSubject: EMAIL,
      legacyCredentialRef: identityRef('email', EMAIL),
      verifiedEmail: EMAIL,
      workosConnectionId: null,
    };
    const cases: FenceRow[][] = [
      [],
      [
        {
          version: '100',
          ref: identityRef('google', 'unrelated-subject'),
          effectiveRef: null,
          legacyClass: null,
        },
      ],
      [
        {
          version: '99',
          ref: identityRef('google', canonical),
          effectiveRef: null,
          legacyClass: null,
        },
      ],
    ];
    for (const fences of cases) {
      const result = fixture({ version: 100, methods: [email], fences });
      const row = await reconcileWebAccount(
        result.tx,
        snapshot(100, [
          identity('email', EMAIL, EMAIL),
          identity('google', canonical, EMAIL, legacy),
        ]),
        'development',
        RP_ID,
        AUTHORITY
      );
      expect(row.outcome).toBe('imported');
    }
  });
});
