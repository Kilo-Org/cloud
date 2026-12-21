import type { UtsSsoResolveResponse } from '@kilocode/uts-contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IdentityStore, UtsDb } from '../../src/db/client';
import { accounts, signInMethods } from '../../src/db/schema';
import type { SsoAuthority } from '../../src/sso-authority/ports';
import { accountEmailAndUnmirroredWorkosOf } from '../../src/subjects/credential-authority';
import {
  identityStoreSubjects,
  type CredentialRemovalInput,
  type EmailSyncInput,
} from '../../src/subjects/store';

/**
 * Subject syncs perform their pre-transaction reads in one combined query and run independent
 * authority lookups concurrently, preserving the original settlement and error precedence.
 */

const ACCOUNT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const EMAIL = 'user@acme.test';
const CONNECTION = 'conn_live';
const OTHER_CONNECTION = 'conn_other';

const mocks = vi.hoisted(() => ({
  syncCredentialRemoval: vi.fn(),
  syncPrimaryEmail: vi.fn(),
}));

vi.mock('../../src/subjects/credential-removal', () => ({
  syncCredentialRemoval: mocks.syncCredentialRemoval,
}));

vi.mock('../../src/subjects/mailbox-sync', () => ({
  syncPrimaryEmail: mocks.syncPrimaryEmail,
}));

type QueryRecord = {
  fields: Record<string, unknown>;
  from: unknown;
  leftJoins: unknown[];
  innerJoins: unknown[];
};

function fakeDb(answer: (record: QueryRecord) => unknown[]) {
  const queries: QueryRecord[] = [];
  const db = {
    select(fields: Record<string, unknown>) {
      const record: QueryRecord = { fields, from: null, leftJoins: [], innerJoins: [] };
      const query = {
        from(table: unknown) {
          record.from = table;
          return query;
        },
        leftJoin(table: unknown) {
          record.leftJoins.push(table);
          return query;
        },
        innerJoin(table: unknown) {
          record.innerJoins.push(table);
          return query;
        },
        where() {
          queries.push(record);
          return Promise.resolve(answer(record));
        },
      };
      return query;
    },
  };
  return { db: db as unknown as UtsDb, queries };
}

function fakeStore(db: UtsDb) {
  let drizzleCalls = 0;
  let transactionCalls = 0;
  const store = {
    drizzle: async (work: (db: UtsDb) => PromiseLike<unknown>) => {
      drizzleCalls++;
      return await work(db);
    },
    transaction: async (work: (tx: unknown) => PromiseLike<unknown>) => {
      transactionCalls++;
      return await work({});
    },
  };
  return {
    store: store as unknown as IdentityStore,
    drizzleCalls: () => drizzleCalls,
    transactionCalls: () => transactionCalls,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

function authority(
  overrides: Partial<Extract<UtsSsoResolveResponse, { outcome: 'ok' }>> = {}
): UtsSsoResolveResponse {
  return {
    outcome: 'ok' as const,
    appOrganizationId: ACCOUNT,
    orgName: 'Acme',
    workosOrganizationId: 'org_1',
    workosConnectionIds: [CONNECTION],
    workosConnectionId: CONNECTION,
    verifiedDomains: ['acme.test'],
    enforcement: 'off' as const,
    ...overrides,
  };
}

const removalInput: CredentialRemovalInput = {
  environment: 'production',
  workload: 'test',
  request: {
    subject: ACCOUNT,
    operation_id: '00000000-0000-4000-8000-000000000001',
    actor: 'system:test',
    source_version: 1,
    credential: { kind: 'identity', provider: 'github', provider_subject: 'provider-subject-1' },
    assurance: { kind: 'not_attested' },
  },
};

const emailInput: EmailSyncInput = {
  environment: 'production',
  workload: 'test',
  operationId: '00000000-0000-4000-8000-000000000002',
  actor: 'system:test',
  sourceVersion: 1,
  subject: ACCOUNT,
  primaryEmail: EMAIL,
};

describe('subject sync pre-transaction prefetch', () => {
  beforeEach(() => {
    for (const mock of Object.values(mocks)) mock.mockReset();
    mocks.syncCredentialRemoval.mockResolvedValue({ outcome: 'applied', feedEntries: [] });
    mocks.syncPrimaryEmail.mockResolvedValue({ outcome: 'applied', feedEntries: [] });
  });

  it('reads the account email and distinct WorkOS connections in one LEFT JOIN query', async () => {
    const { db, queries } = fakeDb(() => [
      { email: EMAIL, connectionId: CONNECTION },
      { email: EMAIL, connectionId: CONNECTION },
      { email: EMAIL, connectionId: OTHER_CONNECTION },
    ]);

    await expect(accountEmailAndUnmirroredWorkosOf(db, ACCOUNT)).resolves.toEqual({
      email: EMAIL,
      connections: [CONNECTION, OTHER_CONNECTION],
    });
    expect(queries).toHaveLength(1);
    expect(queries[0]?.from).toBe(accounts);
    expect(queries[0]?.leftJoins).toHaveLength(1);
    expect(queries[0]?.leftJoins[0]).toBe(signInMethods);
    expect(queries[0]?.innerJoins).toEqual([]);
    expect(Object.keys(queries[0]?.fields ?? {}).sort()).toEqual(['connectionId', 'email']);
  });

  it('returns an empty connection list for a missing account or one without WorkOS methods', async () => {
    const missing = fakeDb(() => []);
    await expect(accountEmailAndUnmirroredWorkosOf(missing.db, ACCOUNT)).resolves.toEqual({
      email: null,
      connections: [],
    });
    expect(missing.queries).toHaveLength(1);

    const noWorkos = fakeDb(() => [{ email: EMAIL, connectionId: null }]);
    await expect(accountEmailAndUnmirroredWorkosOf(noWorkos.db, ACCOUNT)).resolves.toEqual({
      email: EMAIL,
      connections: [],
    });
    expect(noWorkos.queries).toHaveLength(1);
  });

  it('syncCredentialRemoval reads once and runs connection and domain lookups concurrently', async () => {
    const connection = deferred<UtsSsoResolveResponse>();
    const domain = deferred<UtsSsoResolveResponse>();
    const kinds: string[] = [];
    const sso: SsoAuthority = request => {
      kinds.push(request.kind);
      return request.kind === 'domain' ? domain.promise : connection.promise;
    };
    const { db, queries } = fakeDb(() => [{ email: EMAIL, connectionId: CONNECTION }]);
    const { store, transactionCalls } = fakeStore(db);

    const pending = identityStoreSubjects(store, undefined, undefined, false, {
      sso,
    }).syncCredentialRemoval(removalInput);
    await flush();

    expect(queries).toHaveLength(1);
    expect(queries[0]?.from).toBe(accounts);
    expect(queries[0]?.leftJoins).toHaveLength(1);
    expect(queries[0]?.leftJoins[0]).toBe(signInMethods);
    expect(kinds.sort()).toEqual(['connection', 'domain']);
    expect(transactionCalls()).toBe(0);

    connection.resolve(authority());
    domain.resolve(authority({ enforcement: 'off' }));
    await pending;

    expect(transactionCalls()).toBe(1);
    expect(mocks.syncCredentialRemoval).toHaveBeenCalledTimes(1);
    const args = mocks.syncCredentialRemoval.mock.calls[0] ?? [];
    expect(args[3]).toEqual({ kind: 'not_required' });
    expect(args[4]).toBeInstanceOf(Map);
    expect((args[4] as Map<string, unknown>).get(CONNECTION)).toMatchObject({ kind: 'ok' });
    expect(args[6]).toBe(EMAIL);
  });

  it('syncCredentialRemoval skips lookups for a missing account and handles no WorkOS methods', async () => {
    const missingSso = vi.fn<SsoAuthority>(async () => authority());
    const missing = fakeStore(fakeDb(() => []).db);
    await identityStoreSubjects(missing.store, undefined, undefined, false, {
      sso: missingSso,
    }).syncCredentialRemoval(removalInput);
    expect(missingSso).not.toHaveBeenCalled();
    expect(missing.transactionCalls()).toBe(1);
    const missingArgs = mocks.syncCredentialRemoval.mock.calls[0] ?? [];
    expect(missingArgs[3]).toEqual({ kind: 'not_required' });
    expect((missingArgs[4] as Map<string, unknown>).size).toBe(0);
    expect(missingArgs[6]).toBeNull();

    mocks.syncCredentialRemoval.mockClear();
    const domainOnly = vi.fn<SsoAuthority>(async request => {
      expect(request.kind).toBe('domain');
      return authority({ enforcement: 'off' });
    });
    const noWorkos = fakeStore(fakeDb(() => [{ email: EMAIL, connectionId: null }]).db);
    await identityStoreSubjects(noWorkos.store, undefined, undefined, false, {
      sso: domainOnly,
    }).syncCredentialRemoval(removalInput);
    expect(domainOnly).toHaveBeenCalledTimes(1);
    expect(noWorkos.transactionCalls()).toBe(1);
    const noWorkosArgs = mocks.syncCredentialRemoval.mock.calls[0] ?? [];
    expect((noWorkosArgs[4] as Map<string, unknown>).size).toBe(0);
    expect(noWorkosArgs[6]).toBe(EMAIL);
  });

  it('syncCredentialRemoval settles both lookups and keeps unmirrored rejection precedence', async () => {
    const connection = deferred<UtsSsoResolveResponse>();
    const domain = deferred<UtsSsoResolveResponse>();
    const sso: SsoAuthority = request =>
      request.kind === 'domain' ? domain.promise : connection.promise;
    const { db } = fakeDb(() => [{ email: EMAIL, connectionId: CONNECTION }]);
    const { store, transactionCalls } = fakeStore(db);
    const domainError = new Error('domain failed');
    const connectionError = new Error('connection failed');

    let settled = false;
    const pending = identityStoreSubjects(store, undefined, undefined, false, {
      sso,
    }).syncCredentialRemoval(removalInput);
    pending.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );
    await flush();

    domain.reject(domainError);
    await flush();
    expect(settled).toBe(false);

    connection.reject(connectionError);
    await expect(pending).rejects.toBe(connectionError);
    expect(transactionCalls()).toBe(0);
  });

  it('syncPrimaryEmail starts its lookups concurrently and preserves policy refusal precedence', async () => {
    const connection = deferred<UtsSsoResolveResponse>();
    const domain = deferred<UtsSsoResolveResponse>();
    const kinds: string[] = [];
    const sso: SsoAuthority = request => {
      kinds.push(request.kind);
      return request.kind === 'domain' ? domain.promise : connection.promise;
    };
    const { db } = fakeDb(() => [{ connectionId: CONNECTION }]);
    const { store, drizzleCalls, transactionCalls } = fakeStore(db);

    const concurrent = identityStoreSubjects(store, undefined, undefined, false, {
      sso,
    }).syncPrimaryEmail(emailInput);
    await flush();

    expect(drizzleCalls()).toBe(1);
    expect(kinds.sort()).toEqual(['connection', 'domain']);
    expect(transactionCalls()).toBe(0);

    domain.resolve(authority({ enforcement: 'off' }));
    connection.resolve(authority());
    await concurrent;
    expect(transactionCalls()).toBe(1);
    const args = mocks.syncPrimaryEmail.mock.calls[0] ?? [];
    expect(args[2]).toEqual({ kind: 'not_required' });
    expect((args[3] as Map<string, unknown>).get(CONNECTION)).toMatchObject({ kind: 'ok' });

    mocks.syncPrimaryEmail.mockClear();
    const refusalDomain = deferred<UtsSsoResolveResponse>();
    const refusalConnection = deferred<UtsSsoResolveResponse>();
    const refusalSso: SsoAuthority = request =>
      request.kind === 'domain' ? refusalDomain.promise : refusalConnection.promise;
    const refusal = fakeStore(fakeDb(() => [{ connectionId: CONNECTION }]).db);
    const connectionError = new Error('connection failed');

    let settled = false;
    const pending = identityStoreSubjects(refusal.store, undefined, undefined, false, {
      sso: refusalSso,
    }).syncPrimaryEmail(emailInput);
    pending.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );
    await flush();

    refusalConnection.reject(connectionError);
    await flush();
    expect(settled).toBe(false);

    refusalDomain.resolve({ outcome: 'retry' });
    await expect(pending).rejects.toMatchObject({
      name: 'IdentityStoreError',
      failure: 'retryable',
      sqlState: '40001',
    });
    expect(refusal.transactionCalls()).toBe(0);
  });

  it('syncPrimaryEmail keeps a required policy rejection before an unmirrored rejection', async () => {
    const domainError = new Error('domain failed');
    const connectionError = new Error('connection failed');
    const sso: SsoAuthority = async request => {
      throw request.kind === 'domain' ? domainError : connectionError;
    };
    const { store, transactionCalls } = fakeStore(fakeDb(() => [{ connectionId: CONNECTION }]).db);

    await expect(
      identityStoreSubjects(store, undefined, undefined, false, { sso }).syncPrimaryEmail(
        emailInput
      )
    ).rejects.toBe(domainError);
    expect(transactionCalls()).toBe(0);
  });
});
