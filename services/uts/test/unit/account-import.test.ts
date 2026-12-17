import type { AccountImportRequest } from '@kilocode/uts-contracts';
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
  signInMethods,
  subjectTombstones,
  webAuthorityReadiness,
} from '../../src/db/schema';
import { abortedImport, importAccountRows } from '../../src/subjects/account-import';
import type { ImportAuthority } from '../../src/subjects/account-import';
import type { OrgAuthority } from '../../src/sso-authority/ports';

const dialect = new PgDialect();
const SUBJECT = '11111111-1111-4111-8111-111111111111';
const EMAIL = 'alice@example.test';
const DOMAIN = 'example.test';
const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const READY = { environment: 'development' };

type FixtureOptions = {
  existing?: boolean;
  held?: boolean;
  readiness?: unknown[][];
  known?: unknown[];
};

/** A recording transaction whose select results are shaped per table. */
function fixture(options: FixtureOptions = {}) {
  const locks: string[] = [];
  const events: string[] = [];
  const readiness = [...(options.readiness ?? [])];
  let writes = 0;

  const tx = {
    execute: async (query: SQL) => {
      const { sql } = dialect.sqlToQuery(query);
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
            if (table === accounts)
              return options.existing ? [{ id: SUBJECT, primaryEmail: EMAIL }] : [];
            if (table === subjectTombstones) return [];
            if (table === authorityHolds) return options.held ? [{ id: 'hold-1' }] : [];
            if (table === pendingMailboxMoves) return [];
            if (table === signInMethods) return options.known ?? [];
            if (table === passkeyCredentials) return [];
            if (table === credentialRemovalFences) return [];
            if (table === webAuthorityReadiness) {
              events.push('readiness');
              return readiness.shift() ?? [READY];
            }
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
    writes: () => writes,
    readinessQueries: () => events.filter(event => event === 'readiness').length,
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
    const { tx, locks, events, readinessQueries, writes } = fixture();

    expect(await importAccountRows(tx, input(request()), true, notRequired)).toEqual({
      outcome: 'imported',
    });
    expect(locks).toEqual(['subject', 'sso_domain', 'primary_email']);
    expect(readinessQueries()).toBe(2);
    expect(writes()).toBeGreaterThan(0);
    expect(events.lastIndexOf('readiness')).toBeGreaterThan(events.lastIndexOf('write'));
  });

  it('acquires each advisory lock once and checks readiness only at entry for a bulk existing import', async () => {
    const { tx, locks, readinessQueries } = fixture({
      existing: true,
      known: [{ subject: SUBJECT, provider: 'github', key: 'provider-subject-1', ref: null }],
    });

    expect(await importAccountRows(tx, input(request()), true, notRequired)).toEqual({
      outcome: 'already_imported',
    });
    expect(locks).toEqual(['subject', 'sso_domain', 'primary_email']);
    expect(readinessQueries()).toBe(1);
  });

  it.each([true, false])(
    'acquires the SSO domain lock once and never checks readiness for a non-bulk import (enforceSsoPolicy=%s)',
    async enforceSsoPolicy => {
      const req = enforceSsoPolicy ? ssoRequest() : request();
      const authority = enforceSsoPolicy ? requiredAuthority : notRequired;
      const { tx, locks, readinessQueries } = fixture();

      expect(await importAccountRows(tx, input(req, enforceSsoPolicy), false, authority)).toEqual({
        outcome: 'imported',
      });
      expect(locks).toEqual(['subject', 'sso_domain', 'primary_email']);
      expect(readinessQueries()).toBe(0);
    }
  );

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
