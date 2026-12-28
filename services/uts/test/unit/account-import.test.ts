import { AccountImportRequestSchema, type AccountImportRequest } from '@kilocode/uts-contracts';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import type { UtsDb } from '../../src/db/client';
import {
  accounts,
  authorityHolds,
  credentialRemovalFences,
  passkeyCredentials,
  pendingMailboxMoves,
  REVOKING_TOMBSTONE_OPERATIONS,
  signInMethods,
  subjectTombstones,
  webAuthorityReadiness,
} from '../../src/db/schema';
import {
  abortedImport,
  importAccountRows,
  tombstoneRevocationCutoff,
} from '../../src/subjects/account-import';
import type { ImportAuthority } from '../../src/subjects/account-import';
import { identityRef, importBytes } from '../../src/subjects/credential-authority';
import type { OrgAuthority } from '../../src/sso-authority/ports';

const dialect = new PgDialect();
const SUBJECT = '11111111-1111-4111-8111-111111111111';
const EMAIL = 'alice@example.test';
const DOMAIN = 'example.test';
const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const READY = { environment: 'development' };
const OTHER_SUBJECT = '22222222-2222-4222-8222-222222222222';
const PASSKEY_ID = Buffer.alloc(32, 1).toString('base64url');
const PASSKEY_HEX = Buffer.from(PASSKEY_ID, 'base64url').toString('hex');
const IDENTITY_REF_HEX = identityRef('github', 'provider-subject-1').toString('hex');

type FixtureOptions = {
  existing?: boolean;
  existingEmail?: string;
  held?: boolean;
  readiness?: unknown[][];
  pending?: unknown[];
  known?: unknown[];
  passkeys?: unknown[];
  fences?: unknown[];
  holder?: boolean;
  otherMethod?: boolean;
  tombstones?: unknown[];
};

type RecordedQuery = { sql: string; params: unknown[] };

const compactSql = (value: string) => value.replace(/\s+/g, ' ').trim();

/** A recording transaction whose select results are shaped per table. */
function fixture(options: FixtureOptions = {}) {
  const locks: string[] = [];
  const events: string[] = [];
  const captured: RecordedQuery[] = [];
  const readiness = [...(options.readiness ?? [])];
  let writes = 0;
  let reads = 0;
  let preWriteReads = 0;

  const recordRead = (event?: string) => {
    reads++;
    if (writes === 0) preWriteReads++;
    if (event !== undefined) events.push(event);
  };

  const tx = {
    execute: async (query: SQL) => {
      const { sql: rawSql, params } = dialect.sqlToQuery(query);
      const sql = compactSql(rawSql);
      if (sql.includes("'uts.subject:'")) {
        locks.push('subject');
        events.push('lock:subject');
      } else if (sql.includes("'uts.sso_domain:'")) {
        locks.push('sso_domain');
        events.push('lock:sso_domain');
      } else if (sql.includes("'uts.primary_email:'")) {
        locks.push('primary_email');
        events.push('lock:primary_email');
      }
      if (/^\s*(insert|update|delete)\b/i.test(sql)) {
        writes++;
        events.push('write');
      } else if (sql.includes('AS "tombstones"')) {
        recordRead();
        captured.push({ sql, params: [...params] });
        return {
          rows: [
            {
              existing: options.existing ?? false,
              email: options.existing ? (options.existingEmail ?? EMAIL) : null,
              tombstones: options.tombstones ?? [],
            },
          ],
          rowCount: 1,
        };
      } else if (sql.includes('AS "pending"') && sql.includes('AS "known"')) {
        recordRead();
        captured.push({ sql, params: [...params] });
        const hasFences = sql.includes('AS "fences"');
        const hasHolder = sql.includes('AS "holder"');
        if (hasFences !== hasHolder) throw new Error('partial post-lock state query');
        return {
          rows: [
            hasFences
              ? {
                  pending: options.pending ?? [],
                  known: options.known ?? [],
                  passkeys: options.passkeys ?? [],
                  fences: options.fences ?? [],
                  holder: options.holder ?? false,
                  otherMethod: options.otherMethod ?? false,
                }
              : {
                  pending: options.pending ?? [],
                  known: options.known ?? [],
                  passkeys: options.passkeys ?? [],
                },
          ],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    },
    select(_fields: unknown) {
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
        then(
          onFulfilled?: (value: unknown[]) => unknown,
          onRejected?: (reason: unknown) => unknown
        ) {
          return (async () => {
            recordRead(table === webAuthorityReadiness ? 'readiness' : undefined);
            if (table === accounts)
              return options.existing ? [{ id: SUBJECT, primaryEmail: EMAIL }] : [];
            if (table === subjectTombstones) return [];
            if (table === authorityHolds) return options.held ? [{ id: 'hold-1' }] : [];
            if (table === pendingMailboxMoves) return [];
            if (table === signInMethods) return options.known ?? [];
            if (table === passkeyCredentials) return [];
            if (table === credentialRemovalFences) return [];
            if (table === webAuthorityReadiness) return readiness.shift() ?? [READY];
            return [];
          })().then(onFulfilled, onRejected);
        },
      };
      return builder;
    },
    delete() {
      return {
        where: async () => {
          writes++;
          events.push('write');
          return { rowCount: 0 };
        },
      };
    },
  } as unknown as UtsDb;

  return {
    tx,
    locks,
    events,
    captured: () => captured,
    reads: () => reads,
    preWriteReads: () => preWriteReads,
    writes: () => writes,
    readinessQueries: () => events.filter(event => event === 'readiness').length,
  };
}

function passkey() {
  return {
    credential_id: PASSKEY_ID,
    public_key: 'AQID',
    sign_count: 0,
    transports: ['internal'],
    backup_eligible: false,
    backed_up: false,
    aaguid: null,
    name: 'Test passkey',
    user_handle: Buffer.alloc(32, 2).toString('base64url'),
    created_at: '2026-01-01T00:00:00Z',
  };
}

function request(overrides: Partial<AccountImportRequest> = {}): AccountImportRequest {
  return {
    app_user_id: SUBJECT,
    primary_email: EMAIL,
    status: 'active',
    verified_identities: [
      {
        provider: 'github',
        provider_subject: 'provider-subject-1',
        verified_email: EMAIL,
        workos_connection_id: null,
        linked_at: '2026-01-01T00:00:00Z',
      },
    ],
    passkeys: [],
    sso_authority: null,
    source_version: 1,
    ...overrides,
  };
}

function ssoRequest(): AccountImportRequest {
  return request({
    verified_identities: [
      {
        provider: 'workos',
        provider_subject: 'workos-subject-1',
        verified_email: EMAIL,
        workos_connection_id: 'conn_1',
        linked_at: '2026-01-01T00:00:00Z',
      },
    ],
    sso_authority: {
      app_organization_id: ORG,
      workos_organization_id: 'org_1',
      workos_connection_id: 'conn_1',
      role: 'member',
    },
  });
}

const liveAuthority: OrgAuthority = {
  kind: 'ok',
  appOrganizationId: ORG,
  orgName: 'Example',
  workosOrganizationId: 'org_1',
  workosConnectionIds: ['conn_1'],
  workosConnectionId: 'conn_1',
  verifiedDomains: [DOMAIN],
  enforcement: 'required',
};

const notRequired: ImportAuthority = { required: { kind: 'not_required' }, authority: null };
const requiredAuthority: ImportAuthority = {
  required: { kind: 'required', orgId: ORG, workosOrganizationId: 'org_1' },
  authority: liveAuthority,
};

const input = (req: AccountImportRequest, enforceSsoPolicy?: boolean) => ({
  environment: 'development' as const,
  workload: 'web',
  request: req,
  rpId: 'app.example.test',
  ...(enforceSsoPolicy === undefined ? {} : { enforceSsoPolicy }),
});

describe('account import transaction locks and readiness queries', () => {
  it('acquires each advisory lock once and checks readiness only at entry and after writes for a bulk new import', async () => {
    const { tx, locks, events, readinessQueries, preWriteReads, writes } = fixture();

    expect(await importAccountRows(tx, input(request()), true, notRequired)).toEqual({
      outcome: 'imported',
    });
    expect(locks).toEqual(['subject', 'sso_domain', 'primary_email']);
    expect(preWriteReads()).toBe(4);
    expect(readinessQueries()).toBe(2);
    expect(writes()).toBeGreaterThan(0);
    expect(events.lastIndexOf('readiness')).toBeGreaterThan(events.lastIndexOf('write'));
  });

  it('acquires each advisory lock once and checks readiness only at entry for a bulk existing import', async () => {
    const { tx, locks, readinessQueries, preWriteReads } = fixture({
      existing: true,
      known: [{ subject: SUBJECT, provider: 'github', key: 'provider-subject-1', ref: null }],
    });

    expect(await importAccountRows(tx, input(request()), true, notRequired)).toEqual({
      outcome: 'already_imported',
    });
    expect(locks).toEqual(['subject', 'sso_domain', 'primary_email']);
    expect(preWriteReads()).toBe(4);
    expect(readinessQueries()).toBe(1);
  });

  it('matches stored identities and passkeys for an existing account from the consolidated check', async () => {
    const { tx, locks } = fixture({
      existing: true,
      known: [{ subject: SUBJECT, provider: 'github', key: 'provider-subject-1', ref: null }],
      passkeys: [{ accountId: SUBJECT, credentialId: PASSKEY_HEX }],
    });

    expect(
      await importAccountRows(tx, input(request({ passkeys: [passkey()] })), false, notRequired)
    ).toEqual({ outcome: 'already_imported' });
    expect(locks).toEqual(['subject', 'sso_domain', 'primary_email']);
  });

  it.each([
    [
      'another subject pending move',
      { pending: [{ subject: OTHER_SUBJECT, email: EMAIL, version: '1' }] },
      { outcome: 'refused', error: 'email_taken' },
    ],
    [
      'existing primary email holder',
      { holder: true },
      { outcome: 'refused', error: 'email_taken' },
    ],
    [
      'email sign-in method held by another account',
      { otherMethod: true },
      { outcome: 'refused', error: 'email_taken' },
    ],
    [
      'newer pre-lock tombstone',
      {
        tombstones: [
          { operation: 'revoke', reason: null, version: '2', createdAt: '2026-01-02T00:00:00Z' },
        ],
      },
      { outcome: 'refused', error: 'stale' },
    ],
    [
      'same-version removal fence',
      {
        fences: [{ version: '1', legacyClass: null, ref: IDENTITY_REF_HEX, effectiveRef: null }],
      },
      { outcome: 'refused', error: 'stale' },
    ],
    [
      'same-version effective removal fence',
      {
        fences: [
          {
            version: '1',
            legacyClass: null,
            ref: '00'.repeat(32),
            effectiveRef: IDENTITY_REF_HEX,
          },
        ],
      },
      { outcome: 'refused', error: 'stale' },
    ],
    [
      'identity collision',
      { known: [{ subject: OTHER_SUBJECT, provider: 'github', key: 'x', ref: null }] },
      { outcome: 'refused', error: 'identity_taken' },
    ],
    [
      'email sign-in method collision ahead of identity collision',
      {
        otherMethod: true,
        known: [{ subject: OTHER_SUBJECT, provider: 'github', key: 'x', ref: null }],
      },
      { outcome: 'refused', error: 'email_taken' },
    ],
    [
      'passkey collision',
      { passkeys: [{ accountId: OTHER_SUBJECT, credentialId: PASSKEY_HEX }] },
      { outcome: 'refused', error: 'passkey_taken' },
    ],
  ])('refuses a new import on %s', async (name, options, expected) => {
    const { tx } = fixture(options as FixtureOptions);
    const req = name === 'passkey collision' ? request({ passkeys: [passkey()] }) : request();

    expect(await importAccountRows(tx, input(req), false, notRequired)).toEqual(expected);
  });

  it.each([
    [
      'newer removal fence',
      { fences: [{ version: '2', legacyClass: null, ref: IDENTITY_REF_HEX, effectiveRef: null }] },
      { outcome: 'refused', error: 'stale' },
    ],
    [
      'same-version non-matching removal fence',
      { fences: [{ version: '1', legacyClass: null, ref: '00'.repeat(32), effectiveRef: null }] },
      { outcome: 'imported' },
    ],
    [
      'older removal fence',
      { fences: [{ version: '0', legacyClass: null, ref: IDENTITY_REF_HEX, effectiveRef: null }] },
      { outcome: 'imported' },
    ],
  ])('handles a %s', async (_name, options, expected) => {
    const { tx } = fixture(options as FixtureOptions);

    expect(await importAccountRows(tx, input(request()), false, notRequired)).toEqual(expected);
  });

  it.each([
    [
      'canonical fence ref',
      { version: '1', legacyClass: null, ref: IDENTITY_REF_HEX, effectiveRef: null },
      { outcome: 'refused', error: 'stale' },
    ],
    [
      'canonical fence effectiveRef',
      {
        version: '1',
        legacyClass: null,
        ref: '00'.repeat(32),
        effectiveRef: IDENTITY_REF_HEX,
      },
      { outcome: 'refused', error: 'stale' },
    ],
    [
      'unrelated same-version removal fence',
      { version: '1', legacyClass: null, ref: '00'.repeat(32), effectiveRef: null },
      { outcome: 'imported' },
    ],
  ])('checks a legacy-aliased identity against a %s', async (_name, fence, expected) => {
    const { tx } = fixture({ fences: [fence] });
    const req = request({
      verified_identities: [
        {
          provider: 'github',
          provider_subject: 'provider-subject-1',
          legacy_provider_subject: 'legacy-subject',
          verified_email: EMAIL,
          workos_connection_id: null,
          linked_at: '2026-01-01T00:00:00Z',
        },
      ],
    });

    expect(await importAccountRows(tx, input(req), false, notRequired)).toEqual(expected);
  });

  it('refuses an account deleted tombstone after acquiring the locks', async () => {
    const { tx, locks } = fixture({
      tombstones: [
        {
          operation: 'unblock',
          reason: 'account_deleted',
          version: '1',
          createdAt: '2026-01-02T00:00:00Z',
        },
      ],
    });

    expect(await importAccountRows(tx, input(request()), false, notRequired)).toEqual({
      outcome: 'refused',
      error: 'deleted',
    });
    expect(locks).toEqual(['subject', 'sso_domain', 'primary_email']);
  });

  it.each([true, false])(
    'acquires the SSO domain lock once and never checks readiness for a non-bulk import (enforceSsoPolicy=%s)',
    async enforceSsoPolicy => {
      const req = enforceSsoPolicy ? ssoRequest() : request();
      const authority = enforceSsoPolicy ? requiredAuthority : notRequired;
      const { tx, locks, readinessQueries, preWriteReads } = fixture();

      expect(await importAccountRows(tx, input(req, enforceSsoPolicy), false, authority)).toEqual({
        outcome: 'imported',
      });
      expect(locks).toEqual(['subject', 'sso_domain', 'primary_email']);
      expect(preWriteReads()).toBe(3);
      expect(readinessQueries()).toBe(0);
    }
  );

  it('refuses an SSO tie to an organization that did not verify the primary email domain', async () => {
    const { tx, writes } = fixture();

    expect(
      await importAccountRows(tx, input(ssoRequest()), false, {
        required: { kind: 'not_required' },
        authority: { ...liveAuthority, verifiedDomains: ['other.test'] },
      })
    ).toEqual({ outcome: 'refused', error: 'sso_authority_mismatch' });
    expect(writes()).toBe(0);
  });

  it('returns a bulk in-memory refusal before acquiring domain or mailbox locks', async () => {
    const { tx, locks, readinessQueries } = fixture();

    expect(
      await importAccountRows(tx, input(request({ verified_identities: [] })), true, notRequired)
    ).toEqual({ outcome: 'refused', error: 'unverified_primary_email' });
    expect(locks).toEqual(['subject']);
    expect(readinessQueries()).toBe(1);
  });

  it('keeps the required SSO policy refusal ahead of the prepared authority hold fence', async () => {
    const { tx, locks } = fixture({ held: true });

    expect(await importAccountRows(tx, input(request(), true), false, requiredAuthority)).toEqual({
      outcome: 'refused',
      error: 'sso_authority_mismatch',
    });
    expect(locks).toEqual(['subject']);
  });

  it('rejects a prepared authority hold with a retryable 40001 after acquiring the locks', async () => {
    const { tx, locks } = fixture({ held: true });

    await expect(
      importAccountRows(tx, input(ssoRequest()), false, requiredAuthority)
    ).rejects.toMatchObject({
      failure: 'retryable',
      sqlState: '40001',
    });
    expect(locks).toEqual(['subject', 'sso_domain']);
  });

  it('rolls back with not_ready when readiness expires after writes', async () => {
    const { tx, readinessQueries, writes } = fixture({
      readiness: [[READY], []],
    });
    let thrown: unknown;
    try {
      await importAccountRows(tx, input(request()), true, notRequired);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeDefined();
    expect(abortedImport(thrown)).toEqual({ outcome: 'not_ready' });
    expect(readinessQueries()).toBe(2);
    expect(writes()).toBeGreaterThan(0);
  });
});

describe('base64url import decoding', () => {
  const canonicalId = 'AAAAAAAAAAAAAAAAAAAAAA';
  const nonCanonicalId = 'AAAAAAAAAAAAAAAAAAAAAB';
  const importError = (value: string) => {
    try {
      importBytes(value);
    } catch (error) {
      return error;
    }
    return undefined;
  };

  it('round-trips canonical unpadded base64url inputs and is injective over accepted strings', () => {
    for (const bytes of [
      Buffer.alloc(0),
      Buffer.alloc(1),
      Buffer.from([0xff]),
      Buffer.alloc(16),
      Buffer.alloc(16, 0xff),
      Buffer.alloc(32, 1),
    ]) {
      const value = bytes.toString('base64url');
      expect(importBytes(value)).toEqual(bytes);
      expect(importBytes(value).toString('base64url')).toBe(value);
    }
    expect(importBytes(canonicalId)).toEqual(Buffer.alloc(16));
    expect(importError(canonicalId)).toBeUndefined();
    expect(importError(nonCanonicalId)).toMatchObject({ failure: 'permanent', sqlState: '22023' });
  });

  it.each([
    ['non-zero trailing pad bits (length % 4 === 2)', 'AAAAAAAAAAAAAAAAAAAAAB'],
    ['non-zero trailing pad bits (length % 4 === 3)', 'AAAAAAAAAAAAAAAAAAAAAAB'],
    ['padding', 'AAAAAAAAAAAAAAAAAAAAAA=='],
    ['standard base64 characters', 'AAAAAAAAAAAAAAAAAAAAA+'],
    ['whitespace', 'AAAAAAAAAAAAAAAAAAAA A'],
    ['invalid alphabet character', 'AAAAAAAAAAAAAAAAAAAAA!'],
    ['one-character final group', 'AAAAAAAAAAAAAAAAAAAAA'],
  ])('rejects %s with SQLSTATE 22023', (_name, value) => {
    expect(importError(value)).toMatchObject({ failure: 'permanent', sqlState: '22023' });
  });

  it('rejects a schema-valid import whose distinct passkey IDs are the minimal non-canonical collision', async () => {
    const requestWithCollidingIds = AccountImportRequestSchema.parse(
      request({
        passkeys: [
          { ...passkey(), credential_id: canonicalId },
          { ...passkey(), credential_id: nonCanonicalId },
        ],
      })
    );
    const { tx } = fixture();

    await expect(
      importAccountRows(tx, input(requestWithCollidingIds), false, notRequired)
    ).rejects.toMatchObject({ failure: 'permanent', sqlState: '22023' });
  });
});

describe('account import consolidated pre-write queries', () => {
  const matchingKnown = [
    { subject: SUBJECT, provider: 'github', key: 'provider-subject-1', ref: null },
  ];

  it('reads the subject account and its tombstones in one pre-lock CTE query', async () => {
    const { tx, captured } = fixture({
      tombstones: [
        { operation: 'revoke', reason: null, version: '1', createdAt: '2026-01-02 00:00:00+00' },
      ],
    });

    expect(await importAccountRows(tx, input(request()), false, notRequired)).toEqual({
      outcome: 'imported',
    });
    const prelock = captured().filter(query => query.sql.includes('AS "tombstones"'));
    expect(prelock).toHaveLength(1);
    const [{ sql, params }] = prelock;
    expect(sql).toContain('WITH subject_account AS');
    expect(sql).toContain('FROM "uts"."accounts"');
    expect(sql).toContain('WHERE "uts"."accounts"."id" = $1');
    expect(sql).toContain('FROM "uts"."subject_tombstones"');
    expect(sql).toContain('"uts"."subject_tombstones"."subject" = $2');
    expect(sql).toContain('AND NOT EXISTS (SELECT 1 FROM subject_account)');
    expect(sql).toContain(
      'ORDER BY "uts"."subject_tombstones"."source_version" DESC, "uts"."subject_tombstones"."id" DESC'
    );
    expect(params).toEqual([SUBJECT, SUBJECT]);
  });

  it('reads every new-account post-lock check in one consolidated query', async () => {
    const passkeyBytes = Buffer.from(PASSKEY_ID, 'base64url');
    const { tx, captured } = fixture();

    expect(
      await importAccountRows(tx, input(request({ passkeys: [passkey()] })), false, notRequired)
    ).toEqual({ outcome: 'imported' });
    const postlock = captured().filter(query => query.sql.includes('AS "pending"'));
    expect(postlock).toHaveLength(1);
    const [{ sql, params }] = postlock;
    expect(sql).toContain(
      'FROM "uts"."pending_mailbox_moves" WHERE "uts"."pending_mailbox_moves"."subject" = $1 OR "uts"."pending_mailbox_moves"."primary_email" = $2'
    );
    expect(sql).toContain('FROM "uts"."sign_in_methods"');
    expect(sql).toContain(
      '("uts"."sign_in_methods"."provider" = $3 AND "uts"."sign_in_methods"."provider_subject" = $4)'
    );
    expect(sql).toContain('"uts"."passkey_credentials"."credential_id" = ANY($5::bytea[])');
    expect(sql).toContain(
      'FROM "uts"."credential_removal_fences" WHERE "uts"."credential_removal_fences"."subject" = $6'
    );
    expect(sql).toContain(
      'SELECT 1 FROM "uts"."accounts" WHERE "uts"."accounts"."primary_email" = $7'
    );
    expect(sql).toContain(
      'SELECT 1 FROM "uts"."sign_in_methods" WHERE "uts"."sign_in_methods"."provider" = \'email\' AND "uts"."sign_in_methods"."provider_subject" = $8'
    );
    expect(sql).toContain('AS "otherMethod"');
    expect(params).toEqual([
      SUBJECT,
      EMAIL,
      'github',
      'provider-subject-1',
      [passkeyBytes],
      SUBJECT,
      EMAIL,
      EMAIL,
    ]);
  });

  it('reads only pending, identity and passkey checks for an existing account', async () => {
    const passkeyBytes = Buffer.from(PASSKEY_ID, 'base64url');
    const { tx, captured } = fixture({
      existing: true,
      known: matchingKnown,
      passkeys: [{ accountId: SUBJECT, credentialId: PASSKEY_HEX }],
    });

    expect(
      await importAccountRows(tx, input(request({ passkeys: [passkey()] })), false, notRequired)
    ).toEqual({ outcome: 'already_imported' });
    const postlock = captured().filter(query => query.sql.includes('AS "pending"'));
    expect(postlock).toHaveLength(1);
    const [{ sql, params }] = postlock;
    expect(sql).not.toContain('credential_removal_fences');
    expect(sql).not.toContain('AS "fences"');
    expect(sql).not.toContain('AS "holder"');
    expect(sql).not.toContain('AS "otherMethod"');
    expect(params).toEqual([SUBJECT, EMAIL, 'github', 'provider-subject-1', [passkeyBytes]]);
  });

  it.each([
    [
      'wrong primary email',
      { existing: true, existingEmail: 'other@example.test', known: matchingKnown },
      request(),
      { outcome: 'refused', error: 'stale' },
    ],
    [
      'missing identity',
      { existing: true, known: [] },
      request(),
      { outcome: 'refused', error: 'stale' },
    ],
    [
      'identity belonging to another account',
      { existing: true, known: [{ ...matchingKnown[0], subject: OTHER_SUBJECT }] },
      request(),
      { outcome: 'refused', error: 'stale' },
    ],
    [
      'identity with another provider subject',
      { existing: true, known: [{ ...matchingKnown[0], key: 'other-subject' }] },
      request(),
      { outcome: 'refused', error: 'stale' },
    ],
    [
      'legacy identity with another stored ref',
      { existing: true, known: [{ ...matchingKnown[0], ref: '00'.repeat(32) }] },
      request({
        verified_identities: [
          {
            provider: 'github',
            provider_subject: 'provider-subject-1',
            legacy_provider_subject: 'legacy-subject',
            verified_email: EMAIL,
            workos_connection_id: null,
            linked_at: '2026-01-01T00:00:00Z',
          },
        ],
      }),
      { outcome: 'refused', error: 'stale' },
    ],
    [
      'legacy identity with its matching stored ref',
      {
        existing: true,
        known: [
          {
            ...matchingKnown[0],
            ref: identityRef('github', 'legacy-subject').toString('hex'),
          },
        ],
      },
      request({
        verified_identities: [
          {
            provider: 'github',
            provider_subject: 'provider-subject-1',
            legacy_provider_subject: 'legacy-subject',
            verified_email: EMAIL,
            workos_connection_id: null,
            linked_at: '2026-01-01T00:00:00Z',
          },
        ],
      }),
      { outcome: 'already_imported' },
    ],
    [
      'missing passkey',
      { existing: true, known: matchingKnown, passkeys: [] },
      request({ passkeys: [passkey()] }),
      { outcome: 'refused', error: 'stale' },
    ],
    [
      'passkey stored on another account',
      {
        existing: true,
        known: matchingKnown,
        passkeys: [{ accountId: OTHER_SUBJECT, credentialId: PASSKEY_HEX }],
      },
      request({ passkeys: [passkey()] }),
      { outcome: 'refused', error: 'stale' },
    ],
    [
      'another stored passkey id',
      {
        existing: true,
        known: matchingKnown,
        passkeys: [{ accountId: SUBJECT, credentialId: '00'.repeat(32) }],
      },
      request({ passkeys: [passkey()] }),
      { outcome: 'refused', error: 'stale' },
    ],
  ])(
    'matches an existing account snapshot strictly on %s',
    async (_name, options, req, expected) => {
      const { tx } = fixture(options as FixtureOptions);

      expect(await importAccountRows(tx, input(req), false, notRequired)).toEqual(expected);
    }
  );

  it.each([
    [
      'own pending move with another email',
      { pending: [{ subject: SUBJECT, email: 'other@example.test', version: '1' }] },
      request(),
      { outcome: 'refused', error: 'stale' },
    ],
    [
      'own pending move with a newer version',
      { pending: [{ subject: SUBJECT, email: EMAIL, version: '2' }] },
      request(),
      { outcome: 'refused', error: 'stale' },
    ],
    [
      'own pending move with an email identity',
      { pending: [{ subject: SUBJECT, email: EMAIL, version: '1' }] },
      request({
        verified_identities: [
          {
            provider: 'email',
            provider_subject: EMAIL,
            verified_email: EMAIL,
            workos_connection_id: null,
            linked_at: '2026-01-01T00:00:00Z',
          },
        ],
      }),
      { outcome: 'refused', error: 'credential_recovery_required' },
    ],
    [
      'imported email identity whose provider_subject does not match primary_email',
      {},
      request({
        verified_identities: [
          {
            provider: 'email',
            provider_subject: 'victim@example.test',
            verified_email: EMAIL,
            workos_connection_id: null,
            linked_at: '2026-01-01T00:00:00Z',
          },
        ],
      }),
      { outcome: 'refused', error: 'unverified_primary_email' },
    ],
    [
      'imported email identity whose verified_email does not match primary_email',
      {},
      request({
        verified_identities: [
          {
            provider: 'email',
            provider_subject: EMAIL,
            verified_email: 'other@example.test',
            workos_connection_id: null,
            linked_at: '2026-01-01T00:00:00Z',
          },
        ],
      }),
      { outcome: 'refused', error: 'unverified_primary_email' },
    ],
    [
      'own pending move without replacement credentials',
      { pending: [{ subject: SUBJECT, email: EMAIL, version: '1' }] },
      request({ verified_identities: [] }),
      { outcome: 'refused', error: 'credential_recovery_required' },
    ],
    [
      'own pending move with matching replacement credentials',
      { pending: [{ subject: SUBJECT, email: EMAIL, version: '1' }] },
      request(),
      { outcome: 'imported' },
    ],
    [
      'an absent account with a removal fence and no replacement method',
      {
        fences: [{ version: '0', legacyClass: null, ref: '00'.repeat(32), effectiveRef: null }],
      },
      request({ verified_identities: [] }),
      { outcome: 'refused', error: 'credential_recovery_required' },
    ],
    [
      'an equal-version tombstone',
      {
        tombstones: [
          { operation: 'revoke', reason: null, version: '1', createdAt: '2026-01-02 00:00:00+00' },
        ],
      },
      request(),
      { outcome: 'imported' },
    ],
  ])('keeps refusal precedence for %s', async (_name, options, req, expected) => {
    const { tx } = fixture(options as FixtureOptions);

    expect(await importAccountRows(tx, input(req), false, notRequired)).toEqual(expected);
  });
});

describe('tombstoneRevocationCutoff', () => {
  it('keeps the latest timestamp among the shared revoking operations only', () => {
    const tombstones = [
      ...REVOKING_TOMBSTONE_OPERATIONS.map((operation, index) => ({
        operation,
        createdAt: `2026-01-0${index + 1}T00:00:00Z`,
      })),
      { operation: 'membership_sync', createdAt: '2026-02-01T00:00:00Z' },
      { operation: 'unblock', createdAt: '2026-02-02T00:00:00Z' },
    ];

    expect(tombstoneRevocationCutoff(tombstones)).toBe(
      `2026-01-0${REVOKING_TOMBSTONE_OPERATIONS.length}T00:00:00Z`
    );
    const nonRevoking = { operation: 'email_sync', createdAt: '2026-01-01T00:00:00Z' };
    expect(tombstoneRevocationCutoff([nonRevoking])).toBeNull();
  });
});
