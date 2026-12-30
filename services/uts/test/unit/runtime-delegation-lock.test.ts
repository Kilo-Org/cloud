import {
  KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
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
    leaseActive?: boolean;
  } = {}
) {
  const bindingAccountId = options.bindingAccountId ?? SUBJECT;
  const leaseAccountId = options.leaseAccountId ?? bindingAccountId;

  function respond(query: Query): unknown[] {
    const { text } = query;
    const lower = text.toLowerCase();
    if (text.includes('pg_try_advisory_xact_lock_shared')) return [{ locked: true }];
    if (text.includes('runtime_delegation_pepper_generations')) {
      return [
        {
          generation: options.pepperGeneration ?? PEPPER.generation,
          fenced: options.fenced === true,
        },
      ];
    }
    if (lower.includes('as fenced')) return [{ fenced: options.fenced === true }];
    if (lower.includes(' as active')) return [{ active: options.leaseActive !== false }];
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
      return [[bindingAccountId, null, [SUBJECT_SCOPE], null, null, null]];
    }
    if (text.includes('from "uts"."refresh_grants" "grant_row"'))
      return [
        [true, true, true, [SUBJECT_SCOPE], null, null, false, false, null, null, ['passkey']],
      ];
    if (text.includes('from "uts"."refresh_grants"') && text.includes('"device_sessions"')) {
      if (text.includes('"refresh_grants"."org_id"')) {
        return [[null, true, [SUBJECT_SCOPE], null, null, null, ['passkey']]];
      }
      return [[DEADLINE]];
    }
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
const isPepperFence = (query: Query) =>
  query.text.includes('runtime_delegation_pepper_generations');
const isLeaseSelect = (query: Query) =>
  query.text.includes('from "uts"."runtime_delegations"') &&
  query.text.toLowerCase().includes('for share');
const isLeaseUpdate = (query: Query) =>
  query.text.includes('from "uts"."runtime_delegations"') &&
  query.text.toLowerCase().includes('for update');
const isGrantRowLock = (query: Query) =>
  query.text.includes('from "uts"."refresh_grants" "grant_row"') &&
  query.text.toLowerCase().includes('for update');
const isGrantAuthority = (query: Query) =>
  query.text.includes('from "uts"."refresh_grants"') &&
  query.text.includes('"refresh_grants"."org_id"') &&
  query.text.includes('"device_sessions"');
const isLeaseAuthority = (query: Query) =>
  query.text.includes('runtime_delegation_revoked_keys') &&
  query.text.includes('clock_timestamp()');
const isSeparateSubjectRevoked = (query: Query) => /from\s+"uts"\."revocations"/i.test(query.text);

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

describe('runtime delegation organization proof', () => {
  it.each([
    ['creation', 'from "uts"."refresh_grants"'],
    ['renewal', 'from "uts"."runtime_delegations"'],
  ] as const)('reads the SSO authority a proof scope needs on %s', async (step, bindingFrom) => {
    const orgId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const { db } = fakeDatabase(query =>
      query.text.includes(bindingFrom)
        ? [[SUBJECT, orgId, [KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE], null, null]]
        : undefined
    );
    state.store = {
      drizzle: async (work: (db: UtsDb) => Promise<unknown>) => work(db),
      transaction: async () => {
        throw new Error('stop at the transaction');
      },
    } as unknown as IdentityStore;
    const sso = vi.fn(async () => ({ outcome: 'retry' as const }));
    const delegations = runtimeDelegations('postgres://unused', context, {
      orgs: async () => ({
        outcome: 'ok',
        organizations: [{ id: orgId, name: 'Org', role: 'member', ssoEnforcement: 'optional' }],
      }),
      sso,
    });

    await expect(
      step === 'creation'
        ? delegations.create({ ...createInput(), orgId })
        : delegations.renew(renewInput())
    ).rejects.toThrow('stop at the transaction');
    expect(sso).toHaveBeenCalledWith({ kind: 'organization', appOrganizationId: orgId });
  });
});

describe('runtime delegation subject locking', () => {
  it('create acquires the blocking subject lock once, fences with the pepper lock, and verifies revocation after the grant lock', async () => {
    const { queries, store: fake } = database();
    state.store = fake;
    await expect(store().create(createInput())).resolves.toMatchObject({ outcome: 'issued' });
    expect(queries).toHaveLength(8);
    const locks = queries.filter(isBlockingSubjectLock);
    expect(locks).toHaveLength(1);
    expect(locks[0].params).toContain(SUBJECT);
    expect(queries.some(isTrySubjectLock)).toBe(false);

    const lockIndex = queries.findIndex(isBlockingSubjectLock);
    const pepperFenceIndex = queries.findIndex(isPepperFence);
    expect(pepperFenceIndex).toBeGreaterThan(lockIndex);
    const fences = queries.filter(query => query.text.toLowerCase().includes('as fenced'));
    expect(fences).toHaveLength(1);
    expect(fences[0].text).toContain('runtime_delegation_pepper_generations');
    expect(fences[0].text).toContain('uts.authority_holds');
    expect(fences[0].text.toLowerCase()).toContain('for share');

    const grantLockIndex = queries.findIndex(isGrantRowLock);
    expect(grantLockIndex).toBeGreaterThan(pepperFenceIndex);
    expect(queries[grantLockIndex].text).not.toContain('uts.authority_holds');
    expect(queries[grantLockIndex].text).not.toContain('uts.subject_operations');

    const revocations = queries.filter(isLeaseAuthority);
    expect(revocations).toHaveLength(1);
    expect(queries.findIndex(isLeaseAuthority)).toBeGreaterThan(grantLockIndex);
    expect(revocations[0].text).toContain('clock_timestamp()');
    expect(revocations[0].text).toContain('uts.revocations');
    expect(revocations[0].text).toContain('uts.accounts');
    expect(revocations[0].text).toContain('revoked_before');
    expect(queries.some(isSeparateSubjectRevoked)).toBe(false);
  });

  it('create rejects a fenced subject with retryable 40001 after one subject lock before grant work', async () => {
    const { queries, store: fake } = database({ fenced: true });
    state.store = fake;
    await expect(store().create(createInput())).rejects.toMatchObject({
      failure: 'retryable',
      sqlState: '40001',
    });
    expect(queries.filter(isBlockingSubjectLock)).toHaveLength(1);
    expect(queries.some(isTrySubjectLock)).toBe(false);
    const lockIndex = queries.findIndex(isBlockingSubjectLock);
    const pepperFenceIndex = queries.findIndex(isPepperFence);
    expect(pepperFenceIndex).toBeGreaterThan(lockIndex);
    expect(queries.some(isGrantRowLock)).toBe(false);
    expect(queries.some(isLeaseAuthority)).toBe(false);
    expect(queries.length).toBe(3);
  });

  it('renew acquires the blocking subject lock once, share-locks the lease, and verifies revocation after the grant lock', async () => {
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
    expect(pepperFenceIndex).toBeGreaterThan(lockIndex);
    const fences = queries.filter(query => query.text.toLowerCase().includes('as fenced'));
    expect(fences).toHaveLength(1);
    expect(fences[0].text).toContain('runtime_delegation_pepper_generations');
    expect(fences[0].text).toContain('uts.authority_holds');
    expect(fences[0].text.toLowerCase()).toContain('for share');

    const leaseSelectIndex = queries.findIndex(isLeaseSelect);
    expect(leaseSelectIndex).toBeGreaterThan(pepperFenceIndex);
    expect(queries.some(isLeaseUpdate)).toBe(false);
    expect(queries[leaseSelectIndex].text.toLowerCase()).toContain('for share');
    expect(queries[leaseSelectIndex].text.toLowerCase()).not.toContain('for update');

    const grantLockIndex = queries.findIndex(isGrantRowLock);
    expect(grantLockIndex).toBeGreaterThan(leaseSelectIndex);
    expect(queries[grantLockIndex].text).not.toContain('uts.authority_holds');
    expect(queries[grantLockIndex].text).not.toContain('uts.subject_operations');

    const revocations = queries.filter(isLeaseAuthority);
    expect(revocations).toHaveLength(1);
    expect(queries.findIndex(isLeaseAuthority)).toBeGreaterThan(grantLockIndex);
    expect(revocations[0].text).toContain('runtime_delegation_revoked_keys');
    expect(revocations[0].text).toContain('clock_timestamp()');
    expect(revocations[0].text).toContain('uts.revocations');
    expect(revocations[0].text).toContain('uts.accounts');
    expect(queries.some(isSeparateSubjectRevoked)).toBe(false);
  });

  it('renew rejects a fenced subject with retryable 40001 after one subject lock before reading the lease', async () => {
    const { queries, store: fake } = database({ fenced: true });
    await expect(store().renew(renewInput(), fake)).rejects.toMatchObject({
      failure: 'retryable',
      sqlState: '40001',
    });
    expect(queries.filter(isBlockingSubjectLock)).toHaveLength(1);
    expect(queries.some(isTrySubjectLock)).toBe(false);
    const lockIndex = queries.findIndex(isBlockingSubjectLock);
    const pepperFenceIndex = queries.findIndex(isPepperFence);
    expect(pepperFenceIndex).toBeGreaterThan(lockIndex);
    expect(queries.some(isLeaseSelect)).toBe(false);
    expect(queries.some(isLeaseUpdate)).toBe(false);
    expect(queries.some(isGrantRowLock)).toBe(false);
    expect(queries.some(isLeaseAuthority)).toBe(false);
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
    const revocations = queries.filter(isLeaseAuthority);
    expect(revocations).toHaveLength(1);
    expect(revocations[0].params).toContain(OTHER_SUBJECT);
  });

  it('renew on a pepper mismatch still verifies lease authority before refusing', async () => {
    const { queries, store: fake } = database({ leaseActive: false });
    const proof = { ...PEPPER, generation: PEPPER.generation - 1 };
    await expect(store().renew({ ...renewInput(), pepper: proof }, fake)).resolves.toBeNull();
    expect(queries.filter(isLeaseAuthority)).toHaveLength(1);
    expect(queries.some(isGrantAuthority)).toBe(false);
    const leaseSelectIndex = queries.findIndex(isLeaseSelect);
    expect(queries.findIndex(isLeaseAuthority)).toBeGreaterThan(leaseSelectIndex);
    expect(queries).toHaveLength(5);
  });

  it('renew on a pepper mismatch checks lease authority before grant authority', async () => {
    const { queries, store: fake } = database();
    const proof = { ...PEPPER, generation: PEPPER.generation - 1 };
    await expect(store().renew({ ...renewInput(), pepper: proof }, fake)).resolves.toEqual({
      outcome: 'pepper_unavailable',
    });
    const leaseAuthorityIndex = queries.findIndex(isLeaseAuthority);
    const grantAuthorityIndex = queries.findIndex(isGrantAuthority);
    expect(leaseAuthorityIndex).toBeGreaterThan(queries.findIndex(isLeaseSelect));
    expect(grantAuthorityIndex).toBeGreaterThan(leaseAuthorityIndex);
  });
});
