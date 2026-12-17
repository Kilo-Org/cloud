import type { UtsSsoResolveResponse } from '@kilocode/uts-contracts';
import { describe, expect, it, vi } from 'vitest';
import { IdentityStoreError, type IdentityStore } from '../../src/db/client';
import { type SsoAuthority } from '../../src/sso-authority/ports';
import { identityStoreThirdParty } from '../../src/third-party/store';

/**
 * `/signin/apps` consent listing: one read-only query per call, with the session's SSO connection
 * authority resolved from that query's projection only after the query has completed.
 */

const SESSION_TOKEN_HASH = new Uint8Array(32).fill(3);
const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111';

function okAuthority(
  connection: string | null,
  organization: string | null
): UtsSsoResolveResponse {
  return {
    outcome: 'ok',
    appOrganizationId: '22222222-2222-4222-8222-222222222222',
    orgName: 'Acme',
    workosOrganizationId: organization ?? 'org_acme',
    workosConnectionIds: connection === null ? ['conn_acme'] : [connection],
    workosConnectionId: connection ?? 'conn_acme',
    verifiedDomains: ['acme.example'],
    enforcement: 'required',
  };
}

function consentRow(index: number, session: Record<string, unknown> = {}) {
  const grantedAt = `2026-01-01T00:00:00.${String(index).padStart(6, '0')}Z`;
  return {
    accountId: ACCOUNT_ID,
    primaryEmail: 'user@acme.example',
    ssoConnectionId: null,
    ssoOrganizationId: null,
    ...session,
    consent: {
      consentId: `33333333-3333-4333-8333-${String(index).padStart(12, '0')}`,
      clientId: 'client-1',
      clientName: 'Client',
      scopes: ['openid'],
      orgId: null,
      grantedAt,
    },
  };
}

interface FakeQuery {
  from(): FakeQuery;
  innerJoin(): FakeQuery;
  leftJoin(): FakeQuery;
  where(): FakeQuery;
  orderBy(): FakeQuery;
  as(): FakeQuery;
  limit(): Promise<unknown[]>;
  then(
    onFulfilled?: (value: unknown) => unknown,
    onRejected?: (reason: unknown) => unknown
  ): Promise<unknown>;
}

function fakeStore(mainRows: unknown[], options: { sessionRows?: unknown[] } = {}) {
  let active = 0;
  let drizzleCalls = 0;
  let queries = 0;
  const events: string[] = [];
  const makeQuery = () => {
    let main = false;
    const builder: FakeQuery = {
      from() {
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
      as() {
        return builder;
      },
      limit() {
        main = true;
        queries++;
        return Promise.resolve(mainRows);
      },
      then(
        onFulfilled?: (value: unknown) => unknown,
        onRejected?: (reason: unknown) => unknown
      ) {
        // Only awaited WHERE queries (the pre-query session target) execute here.
        const rows = main ? mainRows : (options.sessionRows ?? []);
        queries++;
        return Promise.resolve(rows).then(onFulfilled, onRejected);
      },
    };
    return builder;
  };
  const db = {
    select() {
      return makeQuery();
    },
  };
  const store = {
    drizzle: async (work: (db: unknown) => Promise<unknown>) => {
      drizzleCalls++;
      active++;
      events.push('query-start');
      try {
        return await work(db);
      } finally {
        active--;
        events.push('query-end');
      }
    },
    transaction: async () => {
      throw new Error('listConsents must not open a transaction');
    },
  } as unknown as IdentityStore;
  return {
    store,
    drizzleCalls: () => drizzleCalls,
    queries: () => queries,
    events,
    active: () => active,
  };
}

function ssoMock(
  sso: SsoAuthority,
  state: { events: string[]; active: () => number }
): SsoAuthority {
  return vi.fn<SsoAuthority>(async request => {
    state.events.push(`sso:${request.kind}`);
    if (state.active() !== 0) throw new Error('SSO authority resolved during active query');
    return await sso(request);
  });
}

describe('listConsents prefetch', () => {
  it('issues a single query and resolves a matching SSO authority after it completes', async () => {
    const row = consentRow(1, {
      ssoConnectionId: 'conn_acme',
      ssoOrganizationId: 'org_acme',
    });
    const fake = fakeStore([row]);
    const sso = ssoMock(async () => okAuthority('conn_acme', 'org_acme'), {
      events: fake.events,
      active: fake.active,
    });
    const thirdParty = identityStoreThirdParty(fake.store, null, sso);

    const result = await thirdParty.listConsents(SESSION_TOKEN_HASH, null);

    expect(fake.drizzleCalls()).toBe(1);
    expect(fake.queries()).toBe(1);
    expect(sso).toHaveBeenCalledTimes(1);
    expect(sso).toHaveBeenCalledWith({ kind: 'connection', workosConnectionId: 'conn_acme' });
    expect(fake.events.indexOf('sso:connection')).toBeGreaterThan(
      fake.events.indexOf('query-end')
    );
    expect(result).toEqual({
      accountId: ACCOUNT_ID,
      primaryEmail: 'user@acme.example',
      consents: [
        {
          consentId: row.consent.consentId,
          clientId: 'client-1',
          clientName: 'Client',
          scopes: ['openid'],
          orgId: null,
          grantedAt: new Date(row.consent.grantedAt),
        },
      ],
      nextCursor: null,
    });
  });

  it('skips SSO authority resolution for a session without an SSO connection', async () => {
    const row = consentRow(1);
    const fake = fakeStore([row]);
    const sso = vi.fn<SsoAuthority>();
    const thirdParty = identityStoreThirdParty(fake.store, null, sso);

    const result = await thirdParty.listConsents(SESSION_TOKEN_HASH, null);

    expect(result?.accountId).toBe(ACCOUNT_ID);
    expect(fake.drizzleCalls()).toBe(1);
    expect(sso).not.toHaveBeenCalled();
  });

  it('returns null without consulting SSO when no live session row is returned', async () => {
    const fake = fakeStore([]);
    const sso = vi.fn<SsoAuthority>();
    const thirdParty = identityStoreThirdParty(fake.store, null, sso);

    expect(await thirdParty.listConsents(SESSION_TOKEN_HASH, null)).toBeNull();
    expect(fake.drizzleCalls()).toBe(1);
    expect(sso).not.toHaveBeenCalled();
  });

  it('skips SSO authority resolution when no SSO port is configured', async () => {
    const row = consentRow(1, {
      ssoConnectionId: 'conn_acme',
      ssoOrganizationId: 'org_acme',
    });
    const fake = fakeStore([row]);
    const thirdParty = identityStoreThirdParty(fake.store, null, null);

    const result = await thirdParty.listConsents(SESSION_TOKEN_HASH, null);

    expect(result?.consents).toHaveLength(1);
    expect(fake.drizzleCalls()).toBe(1);
  });

  it('returns null for a disabled or rotated connection authority', async () => {
    const row = consentRow(1, {
      ssoConnectionId: 'conn_old',
      ssoOrganizationId: 'org_acme',
    });
    const fake = fakeStore([row]);
    const sso = ssoMock(async () => okAuthority('conn_rotated', 'org_acme'), {
      events: fake.events,
      active: fake.active,
    });
    const thirdParty = identityStoreThirdParty(fake.store, null, sso);

    expect(await thirdParty.listConsents(SESSION_TOKEN_HASH, null)).toBeNull();
    expect(fake.drizzleCalls()).toBe(1);
    expect(sso).toHaveBeenCalledTimes(1);
  });

  it('fails closed with a retryable error when the SSO authority is unavailable', async () => {
    const row = consentRow(1, {
      ssoConnectionId: 'conn_acme',
      ssoOrganizationId: 'org_acme',
    });
    const fake = fakeStore([row]);
    const sso = ssoMock(async () => ({ outcome: 'retry' as const }), {
      events: fake.events,
      active: fake.active,
    });
    const thirdParty = identityStoreThirdParty(fake.store, null, sso);

    const failure = await thirdParty.listConsents(SESSION_TOKEN_HASH, null).catch(error => error);

    expect(failure).toBeInstanceOf(IdentityStoreError);
    expect((failure as IdentityStoreError).failure).toBe('retryable');
    expect(fake.drizzleCalls()).toBe(1);
  });

  it('caps the page at 200 consents and preserves microsecond cursor precision', async () => {
    const rows = Array.from({ length: 201 }, (_, index) => consentRow(index));
    const fake = fakeStore(rows);
    const thirdParty = identityStoreThirdParty(fake.store, null, null);

    const result = await thirdParty.listConsents(SESSION_TOKEN_HASH, null);

    expect(result?.consents).toHaveLength(200);
    expect(result?.nextCursor).toEqual({
      grantedAt: rows[199].consent.grantedAt,
      consentId: rows[199].consent.consentId,
    });
    expect(fake.drizzleCalls()).toBe(1);
  });
});
