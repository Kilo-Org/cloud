import type { UtsOrgsListResponse } from '@kilocode/uts-contracts';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import {
  IdentityStoreError,
  type IdentityStore,
  type IdentityStoreSession,
  type UtsDb,
} from '../../src/db/client';
import type { OrgsDirectory } from '../../src/sso-authority/ports';
import { grantConsent } from '../../src/third-party/consent-store';
import { identityStoreThirdParty, thirdPartyAccess } from '../../src/third-party/store';

/**
 * The consent screen's read path: one coalesced Postgres statement for the requested subqueries,
 * started concurrently with the live organizations directory lookup.
 */

const dialect = new PgDialect();
const ORG_ID = '11111111-1111-4111-8111-111111111111';

type SelectStub = {
  from(): SelectStub;
  where(): SelectStub;
  orderBy(): SelectStub;
  limit(): SelectStub;
  then(
    onFulfilled?: (rows: unknown[]) => unknown,
    onRejected?: (reason: unknown) => unknown
  ): Promise<unknown>;
};

type ViewRow = {
  last_organization?: string | null;
  has_fresh_gate_step_up?: boolean;
  has_passkey?: boolean | null;
  exact_consented_organizations?: (string | null)[] | null;
  reusable_consent_id?: string | null;
  id?: string | null;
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
  const wheres: { sql: string; params: unknown[] }[] = [];
  const runQuery = async () => {
    options.events?.push('query:start');
    active++;
    try {
      if (options.queryGate !== undefined) await options.queryGate;
      if (options.queryError !== undefined) throw options.queryError;
      return [options.rows ?? {}];
    } finally {
      active--;
      options.events?.push('query:end');
    }
  };
  const db = {
    execute: async (query: SQL) => {
      executeCalls++;
      options.queries?.push(dialect.sqlToQuery(query).sql);
      return { rows: await runQuery(), rowCount: 1 };
    },
    select: () => {
      const select: SelectStub = {
        from() {
          return select;
        },
        where(condition?: SQL) {
          if (condition !== undefined) wheres.push(dialect.sqlToQuery(condition));
          return select;
        },
        orderBy() {
          return select;
        },
        limit() {
          return select;
        },
        then(
          onFulfilled?: (rows: unknown[]) => unknown,
          onRejected?: (reason: unknown) => unknown
        ) {
          return runQuery().then(onFulfilled, onRejected);
        },
      };
      return select;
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
    wheres,
  };
}

function releaseSession(store: IdentityStore) {
  const releases: string[] = [];
  const session = {
    scope: async <Result>(work: () => Promise<Result>) => await work(),
    access: async <Result>(work: (store: IdentityStore) => Promise<Result>) => await work(store),
    track: <Result>(work: Promise<Result>) => work,
    release: () => {
      releases.push('release');
    },
  } as unknown as IdentityStoreSession;
  return { session, releases: () => releases.length };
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
    const exactSubquery = queries[0]!.slice(queries[0]!.indexOf('jsonb_agg'));
    expect(exactSubquery).toContain('"requires_review" = false');
  });

  it('excludes review-bound consents from exact consented organizations', async () => {
    const fake = fakeStore({});
    const thirdParty = identityStoreThirdParty(fake.store, null, null);

    await thirdParty.exactConsentedOrganizations('acc-1', 'client-1', ['kilo-mcp:catalog.read']);

    expect(fake.wheres).toHaveLength(1);
    const [where] = fake.wheres;
    expect(where?.sql).toContain('"requires_review"');
    expect(where?.params).toContain(false);
    expect(where?.sql).toContain('"selected_sso_activation" is null');
    expect(where?.sql).toContain('"service_account_id" is null');
    expect(where?.sql).toContain('"status"');
    expect(where?.params).toContain('active');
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

  it('returns a reusable consent from the single view query when the directory is unavailable', async () => {
    const queries: string[] = [];
    const orgs = vi.fn<OrgsDirectory>(async () => ({ outcome: 'retry' as const }));
    const fake = fakeStore({ queries, rows: { reusable_consent_id: 'consent-1' } });
    const thirdParty = identityStoreThirdParty(fake.store, orgs, null);

    const view = await thirdParty.readConsentView(
      input({ reusableConsent: { orgId: null }, exactConsentedOrganizations: false })
    );

    expect(view.reusableConsentId).toBe('consent-1');
    expect(view.organizations).toEqual([]);
    expect(fake.executeCalls()).toBe(1);
    expect(queries[0]).toContain('reusable_consent_id');
    expect(queries[0]).toContain('"scopes" @>');
    expect(queries[0]).toContain('"selected_sso_activation" IS NULL');
    expect(orgs).not.toHaveBeenCalled();
  });

  it('returns a reusable consent when the directory is unconfigured', async () => {
    const fake = fakeStore({ rows: { reusable_consent_id: 'consent-1' } });
    const thirdParty = identityStoreThirdParty(fake.store, null, null);

    const view = await thirdParty.readConsentView(input({ reusableConsent: { orgId: null } }));

    expect(view.reusableConsentId).toBe('consent-1');
    expect(fake.executeCalls()).toBe(1);
  });

  it('surfaces a failed view query instead of an unavailable directory for a reusable read', async () => {
    const queryError = new IdentityStoreError('retryable', {
      sqlState: '57P01',
      constraint: undefined,
      table: undefined,
      systemCode: undefined,
    });
    const orgs = vi.fn<OrgsDirectory>(async () => ({ outcome: 'retry' as const }));
    const fake = fakeStore({ queryError });
    const thirdParty = identityStoreThirdParty(fake.store, orgs, null);

    await expect(
      thirdParty.readConsentView(input({ reusableConsent: { orgId: null } }))
    ).rejects.toBe(queryError);
    expect(orgs).not.toHaveBeenCalled();

    const unconfigured = identityStoreThirdParty(fake.store, null, null);
    await expect(
      unconfigured.readConsentView(input({ reusableConsent: { orgId: null } }))
    ).rejects.toBe(queryError);
  });

  it('loads the directory only after no reusable consent is found and releases first', async () => {
    const events: string[] = [];
    const queryGate = deferred<void>();
    const orgsGate = deferred<UtsOrgsListResponse>();
    const orgs = vi.fn<OrgsDirectory>(() => {
      events.push('orgs:start');
      return orgsGate.promise;
    });
    const fake = fakeStore({ events, queryGate: queryGate.promise });
    const { session, releases } = releaseSession(fake.store);
    const access = thirdPartyAccess('unused', { waitUntil: () => {} }, orgs, null, session);

    let settled = false;
    const pending = access(store =>
      store.readConsentView(input({ reusableConsent: { orgId: null } }))
    );
    void pending.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );
    await flush();
    expect(events).toEqual(['query:start']);
    expect(releases()).toBe(0);
    expect(orgs).not.toHaveBeenCalled();

    queryGate.resolve();
    await flush();
    expect(releases()).toBe(1);
    expect(events).toEqual(['query:start', 'query:end', 'orgs:start']);
    expect(settled).toBe(false);

    orgsGate.resolve(orgsList());
    const view = await pending;
    expect(view.reusableConsentId).toBeNull();
    expect(view.organizations).toEqual([{ id: ORG_ID, name: 'Acme', lastConsented: false }]);
  });

  it('prefers a failed view query over a failed directory lookup', async () => {
    const queryError = new IdentityStoreError('permanent', {
      sqlState: '23514',
      constraint: undefined,
      table: undefined,
      systemCode: undefined,
    });
    const orgs = vi.fn<OrgsDirectory>(async () => ({ outcome: 'retry' as const }));
    const fake = fakeStore({ queryError });
    const thirdParty = identityStoreThirdParty(fake.store, orgs, null);

    await expect(thirdParty.readConsentView(input())).rejects.toBe(queryError);
  });

  it('overlaps the view query with the directory and releases on query settlement', async () => {
    const events: string[] = [];
    const queryGate = deferred<void>();
    const orgsGate = deferred<UtsOrgsListResponse>();
    const orgs = vi.fn<OrgsDirectory>(() => {
      events.push('orgs:start');
      return orgsGate.promise;
    });
    const fake = fakeStore({ events, queryGate: queryGate.promise, rows: { has_passkey: true } });
    const { session, releases } = releaseSession(fake.store);
    const access = thirdPartyAccess('unused', { waitUntil: () => {} }, orgs, null, session);

    let settled = false;
    const pending = access(store => store.readConsentView(input()));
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
    expect(releases()).toBe(0);
    queryGate.resolve();
    await flush();
    expect(releases()).toBe(1);
    expect(settled).toBe(false);

    orgsGate.resolve(orgsList());
    const view = await pending;
    expect(view.hasPasskey).toBe(true);
  });

  it('overlaps the organization picker query with the directory and releases on query settlement', async () => {
    const events: string[] = [];
    const queryGate = deferred<void>();
    const orgsGate = deferred<UtsOrgsListResponse>();
    const orgs = vi.fn<OrgsDirectory>(() => {
      events.push('orgs:start');
      return orgsGate.promise;
    });
    const fake = fakeStore({ events, queryGate: queryGate.promise, rows: { id: ORG_ID } });
    const { session, releases } = releaseSession(fake.store);
    const access = thirdPartyAccess('unused', { waitUntil: () => {} }, orgs, null, session);

    let settled = false;
    const pending = access(store => store.consentOrganizations('acc-1', 'client-1'));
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
    expect(releases()).toBe(0);
    queryGate.resolve();
    await flush();
    expect(releases()).toBe(1);
    expect(settled).toBe(false);

    orgsGate.resolve(orgsList());
    await expect(pending).resolves.toEqual([{ id: ORG_ID, name: 'Acme', lastConsented: true }]);
  });
});

class SelectQuery implements PromiseLike<unknown[]> {
  readonly #rows: unknown[];
  readonly #onFor: (() => void) | undefined;
  constructor(rows: unknown[], onFor?: () => void) {
    this.#rows = rows;
    this.#onFor = onFor;
  }
  from() {
    return this;
  }
  innerJoin() {
    return this;
  }
  where() {
    return this;
  }
  for() {
    this.#onFor?.();
    return Promise.resolve(this.#rows);
  }
  then<TResult1 = unknown[], TResult2 = never>(
    onfulfilled?: ((value: unknown[]) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
  ): Promise<TResult1 | TResult2> {
    return Promise.resolve(this.#rows).then(onfulfilled, onrejected);
  }
}

describe('grant consent folded statements', () => {
  const ACCOUNT_ID = 'account-1';
  const SESSION_ID = '11111111-1111-4111-8111-111111111111';
  const grantInput = {
    environment: 'development' as const,
    sessionTokenHash: new Uint8Array(32).fill(1),
    clientId: 'client-1',
    orgId: null,
    scopes: ['kilo-mcp:catalog.read'],
  };

  function fakeTx(options: { existingConsentId?: string | null } = {}) {
    const selects: string[] = [];
    const statements: { text: string; params: unknown[] }[] = [];
    const sessionRow = {
      id: SESSION_ID,
      accountId: ACCOUNT_ID,
      primaryEmail: 'user@example.test',
      authTime: new Date('2026-01-01T00:00:00Z'),
      ssoConnectionId: null,
      ssoOrganizationId: null,
      clientActive: true,
    };
    const tx = {
      select(fields: Record<string, unknown>) {
        const isSession = Object.hasOwn(fields, 'clientActive');
        if (isSession) selects.push('session');
        return new SelectQuery(
          isSession ? [sessionRow] : [{ id: ACCOUNT_ID, status: 'active' }],
          () => {
            if (!isSession) selects.push('lock');
          }
        );
      },
      async execute(query: SQL) {
        const rendered = dialect.sqlToQuery(query);
        const text = rendered.sql;
        statements.push({ text, params: rendered.params });
        if (text.includes('pg_try_advisory_xact_lock_shared')) return { rows: [{ locked: true }] };
        if (text.includes('AS fenced')) return { rows: [{ fenced: false }] };
        if (text.includes('WITH live_session AS MATERIALIZED')) {
          return {
            rows: [
              {
                session_active: true,
                client_active: true,
                existing_consent_id: options.existingConsentId ?? null,
                recent: true,
                passkey: false,
              },
            ],
          };
        }
        if (text.includes('WITH pass AS')) return { rows: [{ id: 'gate-pass-1' }] };
        if (text.includes('WITH audit_event AS')) return { rows: [] };
        throw new Error(`unexpected statement: ${text}`);
      },
    };
    return { tx: tx as unknown as UtsDb, selects, statements };
  }

  it('reuses an existing active consent from the folded check with a single-row subquery', async () => {
    const fake = fakeTx({ existingConsentId: 'existing-consent' });
    const result = await grantConsent(fake.tx, grantInput, null);

    expect(result).toEqual({ outcome: 'granted', consentId: 'existing-consent' });
    expect(fake.selects).toEqual(['session', 'lock']);
    expect(fake.statements).toHaveLength(3);
    const combined = fake.statements.find(statement =>
      statement.text.includes('WITH live_session AS MATERIALIZED')
    );
    expect(combined?.text).toContain('live_session AS MATERIALIZED');
    expect(combined?.text).toContain('live_client AS MATERIALIZED');
    expect(combined?.text).toContain('existing_consent AS MATERIALIZED');
    expect(combined?.text).toContain('(SELECT id FROM existing_consent LIMIT 1)');
    expect(combined?.text).toContain('EXISTS (SELECT 1 FROM live_session) AS session_active');
    expect(combined?.text).toContain('EXISTS (SELECT 1 FROM live_client) AS client_active');
    expect(combined?.text).toContain('FOR SHARE');
    expect(fake.statements.some(statement => statement.text.includes('WITH pass AS'))).toBe(false);
  });

  it('folds the gate pass and consent inserts and the audit event and notice inserts', async () => {
    const fake = fakeTx();
    const result = await grantConsent(fake.tx, grantInput, null);

    expect(result.outcome).toBe('granted');
    expect(fake.selects).toEqual(['session', 'lock']);
    expect(fake.statements).toHaveLength(5);
    expect(fake.statements[2]?.text).toContain('(SELECT id FROM existing_consent LIMIT 1)');

    const passStatement = fake.statements.find(statement =>
      statement.text.includes('WITH pass AS')
    );
    expect(passStatement?.text).toContain('INSERT INTO "uts"."gate_passes"');
    expect(passStatement?.text).toContain('INSERT INTO "uts"."third_party_consents"');

    const auditStatement = fake.statements.find(statement =>
      statement.text.includes('WITH audit_event AS')
    );
    expect(auditStatement?.text).toContain('INSERT INTO "uts"."audit_events"');
    expect(auditStatement?.text).toContain('INSERT INTO "uts"."notices"');
    expect(auditStatement?.text).toContain('::uts.notice_kind');
    expect(auditStatement?.params).toContain('third_party_client_approved');
  });
});
