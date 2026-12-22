import {
  KILO_GATEWAY_INFERENCE_SCOPE,
  UTS_RUNTIME_DELEGATION_ACTOR,
} from '@kilocode/uts-contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DbClientModule from '../../src/db/client';
import type { IdentityStore, UtsDb } from '../../src/db/client';
import { runtimeDelegations } from '../../src/exchange/delegations';
import { fakeDatabase, type Query } from '../fake-database-support';

const state = vi.hoisted(() => ({
  store: null as unknown as IdentityStore,
}));

vi.mock('../../src/db/client', async importOriginal => {
  const actual = await importOriginal<typeof DbClientModule>();
  return {
    ...actual,
    withIdentityStore: async (
      _connection: string,
      _context: unknown,
      work: (store: IdentityStore) => Promise<unknown>
    ) => work(state.store),
  };
});

const SUBJECT = 'account-1';
const OTHER_SUBJECT = 'account-2';
const GRANT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const LEASE_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const SUBJECT_TOKEN_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const SUBJECT_SCOPE = 'kilo-api:cloud-agent.sessions.write';
const SUBJECT_KID = `uts-token-04-${'K'.repeat(43)}`;
const NOW = '2026-12-17T00:00:00.000Z';
const DEADLINE = '2026-12-17T00:05:00.000Z';
const PEPPER = { generation: 7, tag: new Uint8Array(32).fill(3) };
const context = { waitUntil: () => undefined };

function database(
  options: {
    fenced?: boolean;
    bindingAccountId?: string;
    leaseAccountId?: string;
    pepperGeneration?: number;
  } = {}
) {
  const bindingAccountId = options.bindingAccountId ?? SUBJECT;
  const leaseAccountId = options.leaseAccountId ?? bindingAccountId;

  function respond(query: Query): unknown[] {
    const { text } = query;
    const lower = text.toLowerCase();
    if (text.includes('pg_try_advisory_xact_lock_shared')) return [{ locked: true }];
    if (text.includes('from "uts"."runtime_delegation_pepper_generations"')) {
      const generation = options.pepperGeneration ?? PEPPER.generation;
      if (text.includes('uts.authority_holds')) return [[generation, options.fenced === true]];
      return [[generation]];
    }
    if (text.includes('AS fenced')) return [{ fenced: options.fenced === true }];
    if (lower.includes(' as active')) return [{ active: true }];
    if (lower.includes('insert into "uts"."audit_events"')) return [];
    if (lower.startsWith('insert into "uts"."runtime_delegations"')) return [];
    if (text.includes('pg_advisory_xact_lock_shared')) return [];
    if (text.includes('from "uts"."runtime_delegations"')) {
      if (lower.includes('for share') || lower.includes('for update'))
        return [
          [
            leaseAccountId,
            'kilo-cli',
            GRANT_ID,
            null,
            SUBJECT_SCOPE,
            NOW,
            SUBJECT_TOKEN_ID,
            SUBJECT_KID,
            KILO_GATEWAY_INFERENCE_SCOPE,
            DEADLINE,
            300,
            true,
          ],
        ];
      return [[bindingAccountId, null, null, null]];
    }
    if (text.includes('from "uts"."refresh_grants" "grant_row"'))
      return [[true, true, true, [SUBJECT_SCOPE], null, null, false, false]];
    if (
      text.includes('from "uts"."refresh_grants"') &&
      text.includes('device_sessions') &&
      text.includes('"uts"."accounts"')
    )
      return [[null, true, true, null, null, null]];
    if (text.includes('from "uts"."refresh_grants"') && text.includes('device_sessions'))
      return [[DEADLINE]];
    if (text.includes('from "uts"."refresh_grants"'))
      return [[SUBJECT, null, [SUBJECT_SCOPE], null, null]];
    if (text.includes('from "uts"."revocations"')) return [];
    throw new Error(`Unexpected query: ${text}`);
  }

  const { db, queries } = fakeDatabase(respond);
  const store = {
    drizzle: async <Result>(work: (db: UtsDb) => Promise<Result>) => work(db),
    transaction: async <Result>(work: (db: UtsDb) => Promise<Result>) => work(db),
  } as unknown as IdentityStore;
  return { db, queries, store };
}

const isBlockingSubjectLock = (query: Query) => query.text.includes('pg_advisory_xact_lock_shared');
const isTrySubjectLock = (query: Query) => query.text.includes('pg_try_advisory_xact_lock_shared');
const isFence = (query: Query) => query.text.includes('AS fenced');
const isPepperFence = (query: Query) =>
  query.text.includes('from "uts"."runtime_delegation_pepper_generations"') &&
  query.text.includes('uts.authority_holds');
const isLeaseSelect = (query: Query) =>
  query.text.includes('from "uts"."runtime_delegations"') &&
  (query.text.toLowerCase().includes('for share') ||
    query.text.toLowerCase().includes('for update'));
const isGrantLock = (query: Query) =>
  query.text.includes('from "uts"."refresh_grants" "grant_row"') &&
  query.text.toLowerCase().includes('for update');
const isLeaseAuthorityCheck = (query: Query) =>
  query.text.toLowerCase().includes(' as active') &&
  query.text.includes('runtime_delegation_revoked_keys');

const createInput = () => ({
  environment: 'development' as const,
  clientKind: 'first_party' as const,
  accountId: SUBJECT,
  clientId: 'kilo-cli',
  grantId: GRANT_ID,
  orgId: null,
  subjectScope: SUBJECT_SCOPE,
  subjectIssuedAt: new Date(NOW),
  subjectTokenId: SUBJECT_TOKEN_ID,
  subjectKid: SUBJECT_KID,
  scope: KILO_GATEWAY_INFERENCE_SCOPE,
  actor: UTS_RUNTIME_DELEGATION_ACTOR,
  lifetimeSeconds: 300,
  id: LEASE_ID,
  deadline: new Date(DEADLINE),
  pepper: PEPPER,
  tokenExpiresAt: new Date('2026-12-17T00:03:00.000Z'),
});

const renewInput = () => ({
  environment: 'development' as const,
  actor: UTS_RUNTIME_DELEGATION_ACTOR,
  id: LEASE_ID,
  pepper: PEPPER,
  issuedAt: new Date(NOW),
  maxLifetimeSeconds: 600,
});

const store = () =>
  runtimeDelegations('postgres://unused', context, {} as Parameters<typeof runtimeDelegations>[2]);

beforeEach(() => {
  state.store = null as unknown as IdentityStore;
});

describe('runtime delegation subject locking', () => {
  it('create acquires the blocking subject lock once before the fence and exchange', async () => {
    const { queries, store: fake } = database();
    state.store = fake;
    await expect(store().create(createInput())).resolves.toMatchObject({ outcome: 'issued' });
    expect(queries).toHaveLength(10);
    const locks = queries.filter(isBlockingSubjectLock);
    expect(locks).toHaveLength(1);
    expect(locks[0].params).toContain(SUBJECT);
    expect(queries.some(isTrySubjectLock)).toBe(false);
    const lockIndex = queries.findIndex(isBlockingSubjectLock);
    const fenceIndex = queries.findIndex(isFence);
    expect(fenceIndex).toBeGreaterThan(lockIndex);
  });

  it('create rejects a fenced subject with retryable 40001 after one subject lock', async () => {
    const { queries, store: fake } = database({ fenced: true });
    state.store = fake;
    await expect(store().create(createInput())).rejects.toMatchObject({
      failure: 'retryable',
      sqlState: '40001',
    });
    expect(queries.filter(isBlockingSubjectLock)).toHaveLength(1);
    expect(queries.some(isTrySubjectLock)).toBe(false);
    const lockIndex = queries.findIndex(isBlockingSubjectLock);
    const fenceIndex = queries.findIndex(isFence);
    expect(fenceIndex).toBeGreaterThan(lockIndex);
  });

  it('renew acquires the blocking subject lock once when the lease matches the binding', async () => {
    const { queries, store: fake } = database();
    await expect(store().renew(renewInput(), fake)).resolves.toMatchObject({
      outcome: 'issued',
    });
    expect(queries).toHaveLength(7);
    const locks = queries.filter(isBlockingSubjectLock);
    expect(locks).toHaveLength(1);
    expect(locks[0].params).toContain(SUBJECT);
    expect(queries.some(isTrySubjectLock)).toBe(false);

    const lockIndex = queries.findIndex(isBlockingSubjectLock);
    const pepperFenceIndex = queries.findIndex(isPepperFence);
    const leaseIndex = queries.findIndex(isLeaseSelect);
    const grantLockIndex = queries.findIndex(isGrantLock);
    const authorityCheckIndex = queries.findIndex(isLeaseAuthorityCheck);
    expect(pepperFenceIndex).toBeGreaterThan(lockIndex);
    expect(queries[pepperFenceIndex].text.toLowerCase()).toContain('for share');
    expect(queries[pepperFenceIndex].text).toContain('uts.authority_holds');
    expect(leaseIndex).toBeGreaterThan(pepperFenceIndex);
    expect(queries[leaseIndex].text.toLowerCase()).toContain('for share');
    expect(queries[leaseIndex].text.toLowerCase()).not.toContain('for update');
    expect(grantLockIndex).toBeGreaterThan(leaseIndex);
    expect(queries[grantLockIndex].text).toContain('for update of "grant_row"');
    expect(queries.filter(isLeaseAuthorityCheck)).toHaveLength(1);
    expect(authorityCheckIndex).toBeGreaterThan(grantLockIndex);
    const authorityCheck = queries[authorityCheckIndex].text;
    expect(authorityCheck).toContain('clock_timestamp()');
    expect(authorityCheck).toContain('runtime_delegation_revoked_keys');
    expect(authorityCheck).toContain("= 'kid'");
    expect(authorityCheck).toContain("= 'subject'");
    expect(authorityCheck).toContain('revoked_before');
  });

  it('renew rejects a fenced subject with retryable 40001 after one subject lock', async () => {
    const { queries, store: fake } = database({ fenced: true });
    await expect(store().renew(renewInput(), fake)).rejects.toMatchObject({
      failure: 'retryable',
      sqlState: '40001',
    });
    expect(queries.filter(isBlockingSubjectLock)).toHaveLength(1);
    expect(queries.some(isTrySubjectLock)).toBe(false);
    const lockIndex = queries.findIndex(isBlockingSubjectLock);
    const fenceIndex = queries.findIndex(isPepperFence);
    expect(fenceIndex).toBeGreaterThan(lockIndex);
  });

  it('renew rejects a fenced subject before reading the lease', async () => {
    const { queries, store: fake } = database({ fenced: true });
    await expect(store().renew(renewInput(), fake)).rejects.toMatchObject({
      failure: 'retryable',
      sqlState: '40001',
    });
    expect(queries.some(isPepperFence)).toBe(true);
    expect(queries.some(isLeaseSelect)).toBe(false);
  });

  it('renew locks the lease subject when it differs from the bound subject', async () => {
    const { queries, store: fake } = database({
      bindingAccountId: SUBJECT,
      leaseAccountId: OTHER_SUBJECT,
    });
    await expect(store().renew(renewInput(), fake)).resolves.toMatchObject({
      outcome: 'issued',
    });
    const locks = queries.filter(isBlockingSubjectLock);
    expect(locks).toHaveLength(2);
    expect(locks[0].params).toContain(SUBJECT);
    expect(locks[1].params).toContain(OTHER_SUBJECT);
    expect(queries.some(isTrySubjectLock)).toBe(false);
    const leaseSelectIndex = queries.findIndex(isLeaseSelect);
    const leaseLockIndex = queries.findIndex(
      query => isBlockingSubjectLock(query) && query.params.includes(OTHER_SUBJECT)
    );
    expect(leaseLockIndex).toBeGreaterThan(leaseSelectIndex);
    expect(queries.filter(isLeaseAuthorityCheck)).toHaveLength(1);
  });

  it('renew checks lease authority before grant authority on a pepper generation mismatch', async () => {
    const { queries, store: fake } = database({ pepperGeneration: PEPPER.generation - 1 });
    await expect(store().renew(renewInput(), fake)).resolves.toEqual({
      outcome: 'pepper_unavailable',
    });
    const authorityCheckIndex = queries.findIndex(isLeaseAuthorityCheck);
    const grantAuthorityIndex = queries.findIndex(query =>
      query.text.includes('from "uts"."refresh_grants"')
    );
    expect(authorityCheckIndex).toBeGreaterThan(queries.findIndex(isLeaseSelect));
    expect(grantAuthorityIndex).toBeGreaterThan(authorityCheckIndex);
  });
});
