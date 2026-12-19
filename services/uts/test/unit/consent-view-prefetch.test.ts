import type { UtsOrgsListResponse } from '@kilocode/uts-contracts';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import { IdentityStoreError, type IdentityStore } from '../../src/db/client';
import type { OrgsDirectory } from '../../src/sso-authority/ports';
import { identityStoreThirdParty } from '../../src/third-party/store';

/**
 * The consent screen's read path: one coalesced Postgres statement for the requested subqueries,
 * started concurrently with the live organizations directory lookup.
 */

const dialect = new PgDialect();
const ORG_ID = '11111111-1111-4111-8111-111111111111';

type ViewRow = {
  last_organization?: string | null;
  has_fresh_gate_step_up?: boolean;
  has_passkey?: boolean | null;
  exact_consented_organizations?: (string | null)[] | null;
};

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

function orgsList(): UtsOrgsListResponse {
  return {
    outcome: 'ok',
    organizations: [{ id: ORG_ID, name: 'Acme', role: 'member', ssoEnforcement: 'optional' }],
  };
}

function fakeStore(options: {
  events?: string[];
  queries?: string[];
  rows?: ViewRow;
  queryGate?: Promise<void>;
  queryError?: unknown;
}) {
  let drizzleCalls = 0;
  let executeCalls = 0;
  let active = 0;
  const db = {
    execute: async (query: SQL) => {
      executeCalls++;
      options.queries?.push(dialect.sqlToQuery(query).sql);
      options.events?.push('query:start');
      active++;
      try {
        if (options.queryGate !== undefined) await options.queryGate;
        if (options.queryError !== undefined) throw options.queryError;
        return { rows: [options.rows ?? {}], rowCount: 1 };
      } finally {
        active--;
        options.events?.push('query:end');
      }
    },
  };
  const store = {
    drizzle: async (work: (db: unknown) => Promise<unknown>) => {
      drizzleCalls++;
      return await work(db);
    },
    transaction: async () => {
      throw new Error('readConsentView must not open a transaction');
    },
  } as unknown as IdentityStore;
  return {
    store,
    drizzleCalls: () => drizzleCalls,
    executeCalls: () => executeCalls,
    active: () => active,
  };
}

const input = (overrides: Record<string, unknown> = {}) => ({
  accountId: 'acc-1',
  clientId: 'client-1',
  browserSessionId: 'session-1',
  rpId: 'app.kilo.ai',
  scopes: ['kilo-mcp:catalog.read'],
  organizations: true,
  freshGateStepUp: true,
  passkey: true,
  exactConsentedOrganizations: true,
  ...overrides,
});

describe('consent view pre-read', () => {
  it('starts the organizations lookup and the single view query concurrently', async () => {
    const events: string[] = [];
    const queries: string[] = [];
    const queryGate = deferred<void>();
    const orgsGate = deferred<UtsOrgsListResponse>();
    const orgs = vi.fn<OrgsDirectory>(() => {
      events.push('orgs:start');
      return orgsGate.promise;
    });
    const fake = fakeStore({
      events,
      queries,
      queryGate: queryGate.promise,
      rows: {
        last_organization: ORG_ID,
        has_fresh_gate_step_up: false,
        has_passkey: true,
        exact_consented_organizations: [null, ORG_ID],
      },
    });
    const thirdParty = identityStoreThirdParty(fake.store, orgs, null);

    let settled = false;
    const pending = thirdParty.readConsentView(input());
    void pending.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );
    await flush();

    expect(events).toEqual(['query:start', 'orgs:start']);
    expect(fake.drizzleCalls()).toBe(1);
    expect(fake.executeCalls()).toBe(1);
    expect(settled).toBe(false);

    queryGate.resolve();
    await flush();
    expect(settled).toBe(false);
    expect(orgs).toHaveBeenCalledWith({ appUserId: 'acc-1' });

    orgsGate.resolve(orgsList());
    const view = await pending;
    expect(view).toEqual({
      organizations: [{ id: ORG_ID, name: 'Acme', lastConsented: true }],
      hasFreshGateStepUp: false,
      hasPasskey: true,
      exactConsentedOrganizations: new Set<string | null>([null, ORG_ID]),
    });
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain('WITH gate AS');
    expect(queries[0]).toContain('CASE WHEN');
    expect(queries[0]).toContain('passkey_credentials');
    expect(queries[0]).toContain('jsonb_agg');
  });

  it('returns undefined for the step-up checks a fresh gate step-up short-circuits', async () => {
    const orgs = vi.fn<OrgsDirectory>(async () => orgsList());
    const fake = fakeStore({
      rows: {
        last_organization: ORG_ID,
        has_fresh_gate_step_up: true,
        has_passkey: null,
        exact_consented_organizations: null,
      },
    });
    const thirdParty = identityStoreThirdParty(fake.store, orgs, null);

    const view = await thirdParty.readConsentView(input());

    expect(view).toEqual({
      organizations: [{ id: ORG_ID, name: 'Acme', lastConsented: true }],
      hasFreshGateStepUp: true,
      hasPasskey: undefined,
      exactConsentedOrganizations: undefined,
    });
  });

  it('evaluates only the requested subqueries in the single statement', async () => {
    const queries: string[] = [];
    const orgs = vi.fn<OrgsDirectory>();
    const fake = fakeStore({ queries, rows: { has_passkey: true } });
    const thirdParty = identityStoreThirdParty(fake.store, orgs, null);

    const view = await thirdParty.readConsentView(
      input({
        organizations: false,
        freshGateStepUp: false,
        passkey: true,
        exactConsentedOrganizations: false,
      })
    );

    expect(view).toEqual({
      organizations: [],
      hasFreshGateStepUp: false,
      hasPasskey: true,
      exactConsentedOrganizations: undefined,
    });
    expect(orgs).not.toHaveBeenCalled();
    expect(fake.drizzleCalls()).toBe(1);
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain('has_passkey');
    expect(queries[0]).not.toContain('last_organization');
    expect(queries[0]).not.toContain('has_fresh_gate_step_up');
    expect(queries[0]).not.toContain('jsonb_agg');
    expect(queries[0]).not.toContain('step_ups');
  });

  it('runs no query or directory lookup when no subquery is requested', async () => {
    const orgs = vi.fn<OrgsDirectory>();
    const fake = fakeStore({ events: [] });
    const thirdParty = identityStoreThirdParty(fake.store, orgs, null);

    const view = await thirdParty.readConsentView(
      input({
        organizations: false,
        freshGateStepUp: false,
        passkey: false,
        exactConsentedOrganizations: false,
      })
    );

    expect(view).toEqual({
      organizations: [],
      hasFreshGateStepUp: false,
      hasPasskey: undefined,
      exactConsentedOrganizations: undefined,
    });
    expect(orgs).not.toHaveBeenCalled();
    expect(fake.drizzleCalls()).toBe(0);
  });

  it('fails closed with a retryable store error when the directory is unconfigured', async () => {
    const fake = fakeStore({});
    const thirdParty = identityStoreThirdParty(fake.store, null, null);

    await expect(thirdParty.readConsentView(input())).rejects.toMatchObject({
      name: 'IdentityStoreError',
      failure: 'retryable',
    });
    expect(fake.drizzleCalls()).toBe(0);
  });

  it('waits for the in-flight query before failing on an unavailable directory', async () => {
    const events: string[] = [];
    const queryGate = deferred<void>();
    const orgsGate = deferred<UtsOrgsListResponse>();
    const orgs = vi.fn<OrgsDirectory>(() => {
      events.push('orgs:start');
      return orgsGate.promise;
    });
    const fake = fakeStore({ events, queryGate: queryGate.promise });
    const thirdParty = identityStoreThirdParty(fake.store, orgs, null);

    let settled = false;
    const pending = thirdParty.readConsentView(input({ passkey: true }));
    void pending.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );
    await flush();
    expect(events).toEqual(['query:start', 'orgs:start']);

    orgsGate.resolve({ outcome: 'retry' });
    await flush();
    expect(settled).toBe(false);
    expect(fake.active()).toBe(1);

    queryGate.resolve();
    await expect(pending).rejects.toBeInstanceOf(IdentityStoreError);
    expect(fake.active()).toBe(0);
    expect(settled).toBe(true);
  });

  it('reports a non-ok directory answer as retryable after the query settles', async () => {
    const orgs = vi.fn<OrgsDirectory>(async () => ({ outcome: 'not_found' as const }));
    const fake = fakeStore({});
    const thirdParty = identityStoreThirdParty(fake.store, orgs, null);

    await expect(thirdParty.readConsentView(input())).rejects.toMatchObject({
      failure: 'retryable',
    });
    expect(fake.drizzleCalls()).toBe(1);
    expect(fake.active()).toBe(0);
  });
});
