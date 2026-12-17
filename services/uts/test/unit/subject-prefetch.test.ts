import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import type { IdentityStore } from '../../src/db/client';
import { accounts } from '../../src/db/schema';
import type { SsoAuthority } from '../../src/sso-authority/ports';
import { credentialAuthorityPrefetchOf } from '../../src/subjects/credential-authority';
import {
  identityStoreSubjects,
  type CredentialRemovalInput,
  type EmailSyncInput,
} from '../../src/subjects/store';

const STOP = new Error('stop before transaction work');
const ORG_ID = '11111111-1111-4111-8111-111111111111';

type PrefetchRow = { email: string | null; connectionId: string | null };

type QueryRecord = {
  table: unknown;
  leftJoined: boolean;
  leftJoinTable: unknown;
  leftJoinCondition: SQL | undefined;
  whereCondition: SQL | undefined;
};

function fakeDb(queries: QueryRecord[], rowsFor: (query: QueryRecord) => unknown[]) {
  return {
    select() {
      const query = {
        table: undefined as unknown,
        leftJoined: false,
        leftJoinTable: undefined as unknown,
        leftJoinCondition: undefined as SQL | undefined,
        whereCondition: undefined as SQL | undefined,
        from(table: unknown) {
          query.table = table;
          return query;
        },
        leftJoin(table: unknown, condition: SQL) {
          query.leftJoined = true;
          query.leftJoinTable = table;
          query.leftJoinCondition = condition;
          return query;
        },
        where(condition: SQL) {
          query.whereCondition = condition;
          const record = {
            table: query.table,
            leftJoined: query.leftJoined,
            leftJoinTable: query.leftJoinTable,
            leftJoinCondition: query.leftJoinCondition,
            whereCondition: query.whereCondition,
          };
          queries.push(record);
          return Promise.resolve(rowsFor(record));
        },
      };
      return query;
    },
  };
}

function deferred<Value>() {
  let resolve!: (value: Value) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<Value>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function fakeStore(
  db: unknown,
  options: { beforeDrizzle?: () => Promise<void>; onTransaction?: () => void } = {}
) {
  let active = 0;
  let drizzleCalls = 0;
  let txCalls = 0;
  const store = {
    drizzle: async (work: (connection: unknown) => Promise<unknown>) => {
      drizzleCalls++;
      active++;
      try {
        await options.beforeDrizzle?.();
        return await work(db);
      } finally {
        active--;
      }
    },
    transaction: async () => {
      txCalls++;
      options.onTransaction?.();
      if (active !== 0)
        throw new Error('transaction started with pre-transaction queries outstanding');
      throw STOP;
    },
  } as unknown as IdentityStore;
  return {
    store,
    drizzleCalls: () => drizzleCalls,
    txCalls: () => txCalls,
    active: () => active,
  };
}

const credentialRemovalInput = (): CredentialRemovalInput => ({
  environment: 'development',
  workload: 'web',
  request: {
    operation_id: '22222222-2222-4222-8222-222222222222',
    actor: 'user:test-actor',
    source_version: 1,
    subject: 'app_user_1',
    credential: { kind: 'identity', provider: 'google', provider_subject: 'provider-subject' },
    assurance: { kind: 'not_attested' },
  },
});

const emailSyncInput = (): EmailSyncInput => ({
  environment: 'development',
  workload: 'web',
  operationId: '33333333-3333-4333-8333-333333333333',
  actor: 'user:test-actor',
  sourceVersion: 1,
  subject: 'app_user_1',
  primaryEmail: 'user@acme.example',
});

const okAuthority = {
  outcome: 'ok' as const,
  appOrganizationId: ORG_ID,
  orgName: 'Acme',
  workosOrganizationId: 'org_acme',
  workosConnectionIds: ['conn_1'],
  workosConnectionId: 'conn_1',
  verifiedDomains: ['acme.example'],
  enforcement: 'required' as const,
};

describe('credential authority prefetch', () => {
  const dialect = new PgDialect();

  it('reads email and WorkOS connections with one LEFT JOIN query', async () => {
    const queries: QueryRecord[] = [];
    const rows: PrefetchRow[] = [
      { email: 'user@acme.example', connectionId: 'conn_1' },
      { email: 'user@acme.example', connectionId: 'conn_1' },
      { email: 'user@acme.example', connectionId: 'conn_2' },
      { email: 'user@acme.example', connectionId: null },
    ];
    const db = fakeDb(queries, () => rows) as never;
    await expect(credentialAuthorityPrefetchOf(db, 'app_user_1')).resolves.toEqual({
      email: 'user@acme.example',
      connections: ['conn_1', 'conn_2'],
    });
    expect(queries).toHaveLength(1);
    const [query] = queries;
    expect(query?.table).toBe(accounts);
    expect(query?.leftJoined).toBe(true);
    const join = dialect.sqlToQuery(query!.leftJoinCondition!);
    expect(join.sql).toBe(
      '("uts"."sign_in_methods"."account_id" = $1 and "uts"."sign_in_methods"."provider" = $2 and "uts"."sign_in_methods"."workos_connection_id" is not null)'
    );
    expect(join.params).toEqual(['app_user_1', 'workos']);
    const where = dialect.sqlToQuery(query!.whereCondition!);
    expect(where.sql).toBe('"uts"."accounts"."id" = $1');
    expect(where.params).toEqual(['app_user_1']);
  });

  it('answers a missing account with null email and no connections', async () => {
    const queries: QueryRecord[] = [];
    const db = fakeDb(queries, () => []) as never;
    await expect(credentialAuthorityPrefetchOf(db, 'missing')).resolves.toEqual({
      email: null,
      connections: [],
    });
    expect(queries).toHaveLength(1);
  });

  it('keeps the email when the account has no WorkOS methods', async () => {
    const queries: QueryRecord[] = [];
    const db = fakeDb(queries, () => [{ email: 'user@acme.example', connectionId: null }]) as never;
    await expect(credentialAuthorityPrefetchOf(db, 'app_user_1')).resolves.toEqual({
      email: 'user@acme.example',
      connections: [],
    });
  });
});

describe('syncCredentialRemoval prefetch', () => {
  it('uses one query then dispatches unmirrored and domain authority lookups concurrently', async () => {
    let activeLookups = 0;
    let maxLookups = 0;
    const sso: SsoAuthority = async input => {
      activeLookups++;
      maxLookups = Math.max(maxLookups, activeLookups);
      await Promise.resolve();
      activeLookups--;
      return input.kind === 'domain' ? { outcome: 'not_found' } : { outcome: 'not_found' };
    };
    const queries: QueryRecord[] = [];
    const db = fakeDb(queries, () => [{ email: 'user@acme.example', connectionId: 'conn_1' }]);
    const fake = fakeStore(db);
    const subjects = identityStoreSubjects(fake.store, undefined, undefined, false, { sso });

    await expect(subjects.syncCredentialRemoval(credentialRemovalInput())).rejects.toBe(STOP);

    expect(fake.drizzleCalls()).toBe(1);
    expect(fake.txCalls()).toBe(1);
    expect(maxLookups).toBe(2);
  });

  it('skips the domain lookup when the account does not exist', async () => {
    const kinds: string[] = [];
    const sso: SsoAuthority = async input => {
      kinds.push(input.kind);
      return { outcome: 'not_found' };
    };
    const queries: QueryRecord[] = [];
    const db = fakeDb(queries, () => []);
    const fake = fakeStore(db);
    const subjects = identityStoreSubjects(fake.store, undefined, undefined, false, { sso });

    await expect(subjects.syncCredentialRemoval(credentialRemovalInput())).rejects.toBe(STOP);

    expect(fake.drizzleCalls()).toBe(1);
    expect(fake.txCalls()).toBe(1);
    expect(kinds).toEqual([]);
  });

  it('reports an unmirrored lookup failure before a domain lookup failure', async () => {
    const connectionError = new Error('connection authority failed');
    const domainError = new Error('domain authority failed');
    const sso: SsoAuthority = async input => {
      await Promise.resolve();
      throw input.kind === 'domain' ? domainError : connectionError;
    };
    const queries: QueryRecord[] = [];
    const db = fakeDb(queries, () => [{ email: 'user@acme.example', connectionId: 'conn_1' }]);
    const fake = fakeStore(db);
    const subjects = identityStoreSubjects(fake.store, undefined, undefined, false, { sso });

    await expect(subjects.syncCredentialRemoval(credentialRemovalInput())).rejects.toBe(
      connectionError
    );
    expect(fake.drizzleCalls()).toBe(1);
    expect(fake.txCalls()).toBe(0);
  });
});

describe('syncPrimaryEmail prefetch', () => {
  it('overlaps the domain policy lookup with the DB read and unmirrored resolution', async () => {
    let active = 0;
    let maxActive = 0;
    const sso: SsoAuthority = async input => {
      active++;
      maxActive = Math.max(maxActive, active);
      await Promise.resolve();
      active--;
      return input.kind === 'connection' ? okAuthority : { outcome: 'not_found' };
    };
    const queries: QueryRecord[] = [];
    const db = fakeDb(queries, () => [{ connectionId: 'conn_1' }]);
    const fake = fakeStore(db, {
      beforeDrizzle: async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        await Promise.resolve();
        active--;
      },
    });
    const subjects = identityStoreSubjects(fake.store, undefined, undefined, false, { sso });

    await expect(subjects.syncPrimaryEmail(emailSyncInput())).rejects.toBe(STOP);

    expect(fake.drizzleCalls()).toBe(1);
    expect(fake.txCalls()).toBe(1);
    expect(maxActive).toBe(2);
  });

  it('fails retryably without querying the DB when no SSO authority port is configured', async () => {
    const queries: QueryRecord[] = [];
    const db = fakeDb(queries, () => []);
    const fake = fakeStore(db);
    const subjects = identityStoreSubjects(fake.store, undefined, undefined, false, { sso: null });

    await expect(subjects.syncPrimaryEmail(emailSyncInput())).rejects.toMatchObject({
      failure: 'retryable',
      sqlState: '40001',
    });
    expect(fake.drizzleCalls()).toBe(0);
    expect(fake.txCalls()).toBe(0);
  });

  it('settles the DB read before refusing an unavailable required policy', async () => {
    const dbGate = deferred<void>();
    const sso: SsoAuthority = async () => ({ outcome: 'retry' });
    const queries: QueryRecord[] = [];
    const db = fakeDb(queries, () => [{ connectionId: 'conn_1' }]);
    const fake = fakeStore(db, { beforeDrizzle: () => dbGate.promise });
    const subjects = identityStoreSubjects(fake.store, undefined, undefined, false, { sso });

    let settled: 'pending' | 'resolved' | 'rejected' = 'pending';
    let failure: unknown;
    const running = subjects.syncPrimaryEmail(emailSyncInput()).then(
      () => {
        settled = 'resolved';
      },
      error => {
        settled = 'rejected';
        failure = error;
      }
    );
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(settled).toBe('pending');
    expect(fake.drizzleCalls()).toBe(1);
    expect(fake.active()).toBe(1);

    dbGate.resolve();
    await running;

    expect(settled).toBe('rejected');
    expect(failure).toMatchObject({ failure: 'retryable', sqlState: '40001' });
    expect(fake.active()).toBe(0);
    expect(fake.txCalls()).toBe(0);
  });

  it('reports an unavailable required policy before an unmirrored connection failure', async () => {
    const connectionError = new Error('connection authority failed');
    const sso: SsoAuthority = async input => {
      await Promise.resolve();
      if (input.kind === 'connection') throw connectionError;
      return { outcome: 'retry' };
    };
    const queries: QueryRecord[] = [];
    const db = fakeDb(queries, () => [{ connectionId: 'conn_1' }]);
    const fake = fakeStore(db);
    const subjects = identityStoreSubjects(fake.store, undefined, undefined, false, { sso });

    await expect(subjects.syncPrimaryEmail(emailSyncInput())).rejects.toMatchObject({
      failure: 'retryable',
      sqlState: '40001',
    });
    expect(fake.drizzleCalls()).toBe(1);
    expect(fake.txCalls()).toBe(0);
    expect(fake.active()).toBe(0);
  });
});
