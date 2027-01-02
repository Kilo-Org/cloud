import type {
  UtsOrgsListItem,
  UtsSsoResolveRequest,
  UtsSsoResolveResponse,
} from '@kilocode/uts-contracts';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  identityStoreWebSessions,
  type IssueTicketInput,
  type MintInput,
  type WebCodeInput,
  type WebSessionStore,
  webSessionAccess,
} from '../../src/bff/store';
import type { IdentityStore, UtsDb, WaitUntil } from '../../src/db/client';
import {
  OBSERVE_PERSONAL_DOMAIN_SSO_BACKGROUND_TIMEOUT_MS,
  OBSERVE_PERSONAL_DOMAIN_SSO_CACHE_TTL_MS,
  OBSERVE_PERSONAL_DOMAIN_SSO_FAILURE_BACKOFF_MS,
  OBSERVE_PERSONAL_DOMAIN_SSO_MAX_FAILURE_BACKOFF_MS,
  OBSERVE_PERSONAL_DOMAIN_SSO_TIMEOUT_MS,
  observePersonalDomainSso,
  personalGrantRefOf,
  resetObservePersonalDomainSsoCache,
  resolvePersonalGrantSso,
} from '../../src/grants/personal-sso';
import { AUTHORITY_CALL_DEADLINE_MS, type AuthorityPorts } from '../../src/sso-authority/ports';
import type * as BrowserStoreModule from '../../src/token/browser-store';

const browserToken = vi.hoisted(() => ({
  impl: vi.fn(),
  actual: null as null | ((...args: never[]) => Promise<unknown>),
}));

vi.mock('../../src/token/browser-store', async importOriginal => {
  const actual = await importOriginal<typeof BrowserStoreModule>();
  browserToken.actual = actual.mintBrowserToken as (...args: never[]) => Promise<unknown>;
  browserToken.impl.mockImplementation((...args: never[]) => browserToken.actual?.(...args));
  return { ...actual, mintBrowserToken: browserToken.impl };
});

/**
 * The browser-session store's pre-transaction reads: one authorization-code lookup without an
 * account join, authority and session-connection reads resolved concurrently, and no authority
 * port call when the target has no organization or connection.
 */

const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CONNECTION = 'conn_target';
const WORKOS_ORGANIZATION = 'org_target';

const listed = (): UtsOrgsListItem => ({
  id: ORG,
  name: 'Target',
  role: 'member',
  ssoEnforcement: 'off',
});

const ssoAuthority = (): Extract<UtsSsoResolveResponse, { outcome: 'ok' }> => ({
  outcome: 'ok',
  appOrganizationId: ORG,
  orgName: 'Target',
  workosOrganizationId: WORKOS_ORGANIZATION,
  workosConnectionIds: [CONNECTION],
  workosConnectionId: CONNECTION,
  verifiedDomains: ['target.example'],
  enforcement: 'off',
});

const assertion = { jkt: new Uint8Array(32), jti: 'jti', expiresAt: new Date(0) };
const codeInput: WebCodeInput = {
  environment: 'development',
  codeHash: new Uint8Array(32),
  clientId: 'kilo-web',
  redirectUri: 'https://example.test/callback',
  codeChallenge: 'challenge',
  assertion,
  handleHash: new Uint8Array(32),
  scopes: null,
  resources: null,
};
const ticketInput: IssueTicketInput = {
  environment: 'development',
  handleHash: new Uint8Array(32),
  assertion,
  ticketHash: new Uint8Array(32),
  purpose: 'stream',
  audience: 'https://example.test',
  resource: null,
  scope: 'uts:browser-session.read',
  orgId: ORG,
};
const mintInput: MintInput = {
  environment: 'development',
  handleHash: new Uint8Array(32),
  assertion,
  scope: 'uts:browser-session.read',
  stepUp: false,
  orgId: ORG,
};

const portSpies = () => {
  const orgs = vi.fn(async () => ({
    outcome: 'ok' as const,
    organizations: [listed()],
  }));
  const sso = vi.fn(async () => ssoAuthority());
  return { orgs, sso, ports: { orgs, sso } satisfies AuthorityPorts };
};

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

function stubStore(drizzleWork: unknown): IdentityStore {
  return {
    drizzle: drizzleWork,
    transaction: vi.fn(async () => ({ outcome: 'issued' })),
  } as unknown as IdentityStore;
}

describe('webSessionAccess connection release', () => {
  let activeClients: Set<number>;

  beforeEach(() => {
    activeClients = new Set();
    let nextClientId = 0;
    vi.spyOn(pg.Client.prototype, 'connect').mockImplementation(async function (this: pg.Client) {
      const id = ++nextClientId;
      (this as unknown as { connectionId: number }).connectionId = id;
      activeClients.add(id);
    });
    vi.spyOn(pg.Client.prototype, 'end').mockImplementation(async function (this: pg.Client) {
      const id = (this as unknown as { connectionId?: number }).connectionId;
      if (id !== undefined) activeClients.delete(id);
    });
    vi.spyOn(pg.Client.prototype, 'query').mockImplementation(async function (
      this: pg.Client,
      arg: unknown,
      values?: readonly unknown[]
    ) {
      const query =
        typeof arg === 'string'
          ? { text: arg, values: values ?? [], rowMode: undefined }
          : {
              text: (arg as { text?: string }).text ?? '',
              values: (arg as { values?: readonly unknown[] }).values ?? values ?? [],
              rowMode: (arg as { rowMode?: string }).rowMode,
            };
      const isCodeTarget =
        query.text.includes('"authorization_codes"') && query.text.includes('"browser_sessions"');
      const isHandleTarget =
        query.text.includes('"browser_sessions"') &&
        query.text.includes('"sso_connection_id"') &&
        query.text.includes('"handle_hash"');
      if (isCodeTarget || isHandleTarget) {
        const row = isCodeTarget
          ? ['acct-1', ORG, CONNECTION, WORKOS_ORGANIZATION, 'user@target.example']
          : ['acct-1', CONNECTION, WORKOS_ORGANIZATION, 'user@target.example'];
        return {
          command: 'SELECT',
          rowCount: 1,
          rows: [
            query.rowMode === 'array'
              ? row
              : Object.fromEntries(row.map((value, index) => [`c${index}`, value])),
          ],
          fields: [],
        };
      }
      return { command: 'SELECT', rowCount: 0, rows: [], fields: [] };
    } as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const handleInput = {
    environment: 'development' as const,
    handleHash: new Uint8Array(32),
    assertion,
  };
  const releaseCases: Array<{
    name: string;
    run: (sessions: WebSessionStore) => Promise<unknown>;
  }> = [
    { name: 'exchangeCode', run: sessions => sessions.exchangeCode(codeInput) },
    { name: 'read', run: sessions => sessions.read(handleInput) },
    { name: 'issueTicket', run: sessions => sessions.issueTicket(ticketInput) },
    {
      name: 'openMethodAdd',
      run: sessions => sessions.openMethodAdd({ ...handleInput, provider: 'github' }),
    },
    { name: 'mint', run: sessions => sessions.mint(mintInput) },
    { name: 'listDevices', run: sessions => sessions.listDevices(handleInput) },
  ];

  for (const entry of releaseCases) {
    it(`releases the held Postgres client before an authority lookup in ${entry.name}`, async () => {
      const sentinel = new Error('authority lookup');
      const activeDuring: number[] = [];
      const record = () => {
        activeDuring.push(activeClients.size);
        throw sentinel;
      };
      const ports: AuthorityPorts = {
        orgs: async () => record(),
        sso: async () => record(),
      };
      const context: WaitUntil = { waitUntil: () => undefined };
      const access = webSessionAccess('unused', context, ports);
      await expect(access(sessions => entry.run(sessions))).rejects.toBe(sentinel);
      expect(activeDuring.length).toBeGreaterThan(0);
      expect(Math.max(...activeDuring)).toBe(0);
    });
  }
});

describe('identityStoreWebSessions exchangeCode prefetch', () => {
  it('reads the code binding and account primary email in one joined query', async () => {
    const statements: string[] = [];
    const db = drizzle.mock({
      logger: { logQuery: (query: string) => statements.push(query) },
    });
    let drizzleCalls = 0;
    const store = stubStore(async (work: (db: UtsDb) => PromiseLike<unknown>) => {
      drizzleCalls++;
      try {
        return await work(db);
      } catch {
        return null;
      }
    });
    const { ports, orgs, sso } = portSpies();
    await identityStoreWebSessions(store, ports).exchangeCode(codeInput);

    expect(drizzleCalls).toBe(1);
    expect(statements).toHaveLength(1);
    const statement = statements[0] ?? '';
    expect(statement).toContain('"authorization_codes"');
    expect(statement).toContain('"browser_sessions"');
    expect(statement).toContain('"accounts"');
    for (const column of [
      '"account_id"',
      '"org_id"',
      '"sso_connection_id"',
      '"sso_organization_id"',
      '"primary_email"',
    ]) {
      expect(statement).toContain(column);
    }
    expect(orgs).not.toHaveBeenCalled();
    expect(sso).not.toHaveBeenCalled();
  });
});

describe('identityStoreWebSessions authority lookups', () => {
  const target = {
    accountId: 'acct-1',
    orgId: ORG,
    connection: CONNECTION,
    organization: WORKOS_ORGANIZATION,
  };

  const calls: Array<{
    name: string;
    run: (sessions: ReturnType<typeof identityStoreWebSessions>) => Promise<unknown>;
  }> = [
    { name: 'exchangeCode', run: sessions => sessions.exchangeCode(codeInput) },
    { name: 'issueTicket', run: sessions => sessions.issueTicket(ticketInput) },
    { name: 'mint', run: sessions => sessions.mint(mintInput) },
  ];

  for (const entry of calls) {
    it(`${entry.name} resolves organization authority and session SSO concurrently`, async () => {
      const orgGate = deferred();
      const ssoGate = deferred();
      const started: string[] = [];
      const ports: AuthorityPorts = {
        orgs: async () => {
          started.push('orgs');
          await orgGate.promise;
          return { outcome: 'ok', organizations: [listed()] };
        },
        sso: async () => {
          started.push('sso');
          await ssoGate.promise;
          return ssoAuthority();
        },
      };
      const store = stubStore(vi.fn(async () => target));
      const sessions = identityStoreWebSessions(store, ports);
      const pending = entry.run(sessions);
      await flush();
      try {
        expect([...started].sort()).toEqual(['orgs', 'sso']);
      } finally {
        orgGate.resolve();
        ssoGate.resolve();
      }
      await pending;
    });
  }

  it('calls no remote authority port when the code has no browser session', async () => {
    const { ports, orgs, sso } = portSpies();
    const store = stubStore(vi.fn(async () => null));
    const result = await identityStoreWebSessions(store, ports).exchangeCode(codeInput);
    expect(result).toEqual({ outcome: 'issued' });
    expect(orgs).not.toHaveBeenCalled();
    expect(sso).not.toHaveBeenCalled();
  });

  it.each([
    [
      'exchangeCode',
      (sessions: ReturnType<typeof identityStoreWebSessions>) => sessions.exchangeCode(codeInput),
      null,
    ],
    [
      'read',
      (sessions: ReturnType<typeof identityStoreWebSessions>) =>
        sessions.read({ handleHash: codeInput.handleHash, assertion }),
      { accountId: 'acct-1', connection: null, organization: null },
    ],
    [
      'issueTicket',
      (sessions: ReturnType<typeof identityStoreWebSessions>) =>
        sessions.issueTicket({ ...ticketInput, orgId: null }),
      { accountId: 'acct-1', connection: null, organization: null },
    ],
    [
      'openMethodAdd',
      (sessions: ReturnType<typeof identityStoreWebSessions>) =>
        sessions.openMethodAdd({
          environment: 'development',
          handleHash: codeInput.handleHash,
          assertion,
          provider: 'github',
        }),
      { accountId: 'acct-1', connection: null, organization: null },
    ],
    [
      'mint',
      (sessions: ReturnType<typeof identityStoreWebSessions>) =>
        sessions.mint({ ...mintInput, orgId: null }),
      { accountId: 'acct-1', connection: null, organization: null },
    ],
    [
      'listDevices',
      (sessions: ReturnType<typeof identityStoreWebSessions>) =>
        sessions.listDevices({
          environment: 'development',
          handleHash: codeInput.handleHash,
          assertion,
        }),
      { accountId: 'acct-1', connection: null, organization: null },
    ],
    [
      'endAll',
      (sessions: ReturnType<typeof identityStoreWebSessions>) =>
        sessions.endAll({
          environment: 'development',
          handleHash: codeInput.handleHash,
          assertion,
        }),
      { accountId: 'acct-1', connection: null, organization: null },
    ],
    [
      'revokeDevice',
      (sessions: ReturnType<typeof identityStoreWebSessions>) =>
        sessions.revokeDevice({
          environment: 'development',
          handleHash: codeInput.handleHash,
          assertion,
          sid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        }),
      { accountId: 'acct-1', connection: null, organization: null },
    ],
  ] as const)(
    '%s keeps one connection and calls no release when no external lookup is needed',
    async (_name, run, target) => {
      const { ports, orgs, sso } = portSpies();
      const release = vi.fn();
      const drizzle = vi.fn(async () => target);
      const transaction = vi.fn(async () => ({ outcome: 'issued' }));
      const store = { drizzle, transaction } as unknown as IdentityStore;
      await run(identityStoreWebSessions(store, ports, release));
      expect(drizzle).toHaveBeenCalledTimes(1);
      expect(transaction).toHaveBeenCalledTimes(1);
      expect(release).not.toHaveBeenCalled();
      expect(orgs).not.toHaveBeenCalled();
      expect(sso).not.toHaveBeenCalled();
    }
  );

  it('does not resolve SSO when the target carries no connection', async () => {
    const { ports, orgs, sso } = portSpies();
    const store = stubStore(
      vi.fn(async () => ({ ...target, connection: null, organization: null }))
    );
    await identityStoreWebSessions(store, ports).exchangeCode(codeInput);
    expect(orgs).toHaveBeenCalledTimes(1);
    expect(sso).not.toHaveBeenCalled();
  });

  it('skips org authority when a ticket or mint binds no organization', async () => {
    for (const run of [
      (sessions: ReturnType<typeof identityStoreWebSessions>) =>
        sessions.issueTicket({ ...ticketInput, orgId: null }),
      (sessions: ReturnType<typeof identityStoreWebSessions>) =>
        sessions.mint({ ...mintInput, orgId: null }),
    ]) {
      const { ports, orgs, sso } = portSpies();
      const store = stubStore(vi.fn(async () => target));
      await run(identityStoreWebSessions(store, ports));
      expect(orgs).not.toHaveBeenCalled();
      expect(sso).toHaveBeenCalledTimes(1);
    }
  });

  it('resolves sessionSso before endAll and revokeDevice transactions when a connection is present', async () => {
    for (const run of [
      (sessions: ReturnType<typeof identityStoreWebSessions>) =>
        sessions.endAll({
          environment: 'development',
          handleHash: codeInput.handleHash,
          assertion,
        }),
      (sessions: ReturnType<typeof identityStoreWebSessions>) =>
        sessions.revokeDevice({
          environment: 'development',
          handleHash: codeInput.handleHash,
          assertion,
          sid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        }),
    ]) {
      const { ports, orgs, sso } = portSpies();
      const release = vi.fn();
      const store = stubStore(vi.fn(async () => target));
      await run(identityStoreWebSessions(store, ports, release));
      expect(orgs).not.toHaveBeenCalled();
      expect(sso).toHaveBeenCalledTimes(1);
      expect(release).toHaveBeenCalledTimes(1);
    }
  });
});

describe('identityStoreWebSessions mint observe-mode domain SSO deferral', () => {
  const sessionId = 'sess-observe-1';
  const personalMint = { ...mintInput, orgId: null };

  beforeEach(() => {
    resetObservePersonalDomainSsoCache();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    browserToken.impl.mockImplementation((...args: never[]) => browserToken.actual?.(...args));
  });

  function deferralStore(target: unknown, order: string[]) {
    const release = vi.fn(() => {
      order.push('release');
    });
    const drizzle = vi.fn(async () => target);
    const transaction = vi.fn(async (work: (tx: UtsDb) => Promise<unknown>) => {
      order.push('transaction');
      return work({} as UtsDb);
    });
    const store = { drizzle, transaction } as unknown as IdentityStore;
    return { store, release, transaction };
  }

  it('defers the observe domain lookup to waitUntil after issuing a connectionless mint', async () => {
    const order: string[] = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const gate = Promise.withResolvers<UtsSsoResolveResponse>();
    const sso = vi.fn(async () => {
      order.push('sso-domain');
      return gate.promise;
    });
    const orgs = vi.fn(async () => {
      throw new Error('orgs must not be called');
    });
    browserToken.impl.mockImplementation(async () => {
      order.push('mintBrowserToken');
      return { outcome: 'issued', sessionId };
    });
    const captured: Array<Promise<unknown>> = [];
    const waitUntil: WaitUntil = {
      waitUntil: promise => {
        captured.push(promise);
      },
    };
    const { store, release, transaction } = deferralStore(
      {
        accountId: 'acct-1',
        connection: null,
        organization: null,
        primaryEmail: 'user@target.example',
      },
      order
    );
    const sessions = identityStoreWebSessions(store, { orgs, sso }, release, {
      personalDomainSsoMode: 'observe',
      waitUntil,
    });

    const result = await sessions.mint(personalMint);

    expect(result).toMatchObject({ outcome: 'issued', sessionId });
    expect(release).not.toHaveBeenCalled();
    expect(captured).toHaveLength(1);
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(browserToken.impl).toHaveBeenCalledTimes(1);
    const mintArgs = browserToken.impl.mock.calls[0] as unknown[];
    expect(mintArgs[2]).toBeNull();
    expect(mintArgs[3]).toBeNull();
    expect(mintArgs[4]).toMatchObject({ mode: 'observe', sessionSso: null });
    const personal = mintArgs[4] as { domainSso?: unknown };
    expect(personal.domainSso).toBeUndefined();
    expect(order.indexOf('mintBrowserToken')).toBeLessThan(order.indexOf('sso-domain'));
    expect(warn).not.toHaveBeenCalled();

    gate.resolve({ ...ssoAuthority(), enforcement: 'required' });
    await captured[0];
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
      event: 'uts.grant.personal_domain_sso_mismatch',
      flow: 'browser_token',
      grantRef: personalGrantRefOf(sessionId),
    });
    warn.mockRestore();
  });

  it('schedules no waitUntil probe and calls no domain SSO on a refused mint', async () => {
    const order: string[] = [];
    const sso = vi.fn(async () => ssoAuthority());
    const orgs = vi.fn(async () => ({ outcome: 'ok' as const, organizations: [listed()] }));
    browserToken.impl.mockImplementation(async () => ({ outcome: 'invalid_session' }));
    const captured: Array<Promise<unknown>> = [];
    const waitUntil: WaitUntil = {
      waitUntil: promise => {
        captured.push(promise);
      },
    };
    const { store, release } = deferralStore(
      {
        accountId: 'acct-1',
        connection: null,
        organization: null,
        primaryEmail: 'user@target.example',
      },
      order
    );
    const sessions = identityStoreWebSessions(store, { orgs, sso }, release, {
      personalDomainSsoMode: 'observe',
      waitUntil,
    });

    await expect(sessions.mint(personalMint)).resolves.toEqual({
      outcome: 'invalid_session',
    });
    expect(captured).toHaveLength(0);
    expect(sso).not.toHaveBeenCalled();
  });

  it('releases before the synchronous connection check and probes domain SSO after issuing', async () => {
    const order: string[] = [];
    const gate = Promise.withResolvers<UtsSsoResolveResponse>();
    const sso = vi.fn(async (request: { kind: string }) => {
      if (request.kind === 'domain') {
        order.push('sso-domain');
        return gate.promise;
      }
      order.push('sso-connection');
      return ssoAuthority();
    });
    const orgs = vi.fn(async () => ({ outcome: 'ok' as const, organizations: [listed()] }));
    browserToken.impl.mockImplementation(async () => {
      order.push('mintBrowserToken');
      return { outcome: 'issued', sessionId };
    });
    const captured: Array<Promise<unknown>> = [];
    const waitUntil: WaitUntil = {
      waitUntil: promise => {
        captured.push(promise);
      },
    };
    const { store, release } = deferralStore(
      {
        accountId: 'acct-1',
        connection: CONNECTION,
        organization: WORKOS_ORGANIZATION,
        primaryEmail: 'user@target.example',
      },
      order
    );
    const sessions = identityStoreWebSessions(
      store,
      { orgs, sso } as unknown as AuthorityPorts,
      release,
      { personalDomainSsoMode: 'observe', waitUntil }
    );

    const result = await sessions.mint(personalMint);

    expect(result).toMatchObject({ outcome: 'issued' });
    expect(release).toHaveBeenCalledTimes(1);
    expect(captured).toHaveLength(1);
    expect(order.indexOf('release')).toBeLessThan(order.indexOf('sso-connection'));
    expect(order.indexOf('sso-connection')).toBeLessThan(order.indexOf('mintBrowserToken'));
    expect(order.indexOf('mintBrowserToken')).toBeLessThan(order.indexOf('sso-domain'));

    gate.resolve(ssoAuthority());
    await captured[0];
  });

  it('keeps the enforce domain lookup synchronous before the transaction', async () => {
    const order: string[] = [];
    const sso = vi.fn(async (request: { kind: string }) => {
      order.push(request.kind === 'domain' ? 'sso-domain' : 'sso-connection');
      return request.kind === 'domain'
        ? { ...ssoAuthority(), enforcement: 'required' as const }
        : ssoAuthority();
    });
    const orgs = vi.fn(async () => ({ outcome: 'ok' as const, organizations: [listed()] }));
    const release = vi.fn(() => {
      order.push('release');
    });
    const drizzle = vi.fn(async () => ({
      accountId: 'acct-1',
      connection: CONNECTION,
      organization: WORKOS_ORGANIZATION,
      primaryEmail: 'user@target.example',
    }));
    const transaction = vi.fn(async () => {
      order.push('transaction');
      return { outcome: 'issued', sessionId };
    });
    const store = { drizzle, transaction } as unknown as IdentityStore;
    const captured: Array<Promise<unknown>> = [];
    const waitUntil: WaitUntil = {
      waitUntil: promise => {
        captured.push(promise);
      },
    };
    const sessions = identityStoreWebSessions(
      store,
      { orgs, sso } as unknown as AuthorityPorts,
      release,
      { personalDomainSsoMode: 'enforce', waitUntil }
    );

    await sessions.mint(personalMint);

    expect(captured).toHaveLength(0);
    expect(release).toHaveBeenCalledTimes(1);
    expect(order.indexOf('release')).toBeLessThan(order.indexOf('sso-domain'));
    expect(order.indexOf('sso-domain')).toBeLessThan(order.indexOf('transaction'));
    expect(transaction).toHaveBeenCalledTimes(1);
  });

  it('bounds a stalled observe-mode domain SSO probe to its short deadline', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const stalled = Promise.withResolvers<UtsSsoResolveResponse>();
    const sso = vi.fn(
      (
        _request: UtsSsoResolveRequest,
        _options?: { allowCachedDomainMiss?: boolean; signal?: AbortSignal; timeoutMs?: number }
      ) => stalled.promise
    );
    const sessionId = '55555555-5555-4555-8555-555555555555';
    const captured: Array<Promise<unknown>> = [];
    const waitUntil: WaitUntil = {
      waitUntil: promise => {
        captured.push(promise);
      },
    };

    try {
      await observePersonalDomainSso(
        { sso },
        {
          primaryEmail: 'alice@target.example',
          sessionSso: null,
          proof: { connection: null, organization: null },
          meta: { flow: 'browser_token', clientKind: 'first_party', grantId: sessionId },
          timeoutMs: 10,
          waitUntil,
        }
      );

      expect(sso).toHaveBeenCalledTimes(1);
      const [request, options] = sso.mock.calls[0] ?? [];
      expect(request).toEqual({ kind: 'domain', domain: 'target.example' });
      expect(options?.timeoutMs).toBe(10);
      expect(options?.allowCachedDomainMiss).toBe(true);
      expect(options?.signal?.aborted).toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
      const line = String(warn.mock.calls[0]?.[0]);
      expect(JSON.parse(line)).toEqual({
        event: 'uts.grant.personal_domain_sso_timeout',
        flow: 'browser_token',
        mode: 'observe',
        hasProof: false,
        clientKind: 'first_party',
        timeoutMs: 10,
      });
      expect(line).not.toContain('alice@target.example');
      expect(line).not.toContain('target.example');
      expect(line).not.toContain(sessionId);
      expect(captured).toHaveLength(0);
      expect(warn).not.toHaveBeenCalledWith(
        expect.stringContaining('uts.grant.personal_domain_sso_unavailable')
      );

      stalled.resolve(ssoAuthority());
      await flush();
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      stalled.reject(new Error('late failure after timeout'));
      await Promise.resolve();
      warn.mockRestore();
    }
  });

  it('bounds a direct observe-mode probe with the short default deadline', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.useFakeTimers();
    try {
      resetObservePersonalDomainSsoCache();
      const stalled = Promise.withResolvers<UtsSsoResolveResponse>();
      const sso = vi.fn(
        (
          _request: UtsSsoResolveRequest,
          _options?: { allowCachedDomainMiss?: boolean; signal?: AbortSignal; timeoutMs?: number }
        ) => stalled.promise
      );
      let settled = false;
      const pending = observePersonalDomainSso(
        { sso },
        {
          primaryEmail: 'alice@direct-budget.example',
          sessionSso: null,
          proof: { connection: null, organization: null },
          meta: { flow: 'browser_token', clientKind: 'first_party' },
        }
      ).then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(sso).toHaveBeenCalledTimes(1);
      expect(sso.mock.calls[0]?.[1]?.timeoutMs).toBe(OBSERVE_PERSONAL_DOMAIN_SSO_TIMEOUT_MS);

      await vi.advanceTimersByTimeAsync(OBSERVE_PERSONAL_DOMAIN_SSO_TIMEOUT_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);
      await pending;
      expect(
        warn.mock.calls.filter(call =>
          String(call[0]).includes('uts.grant.personal_domain_sso_timeout')
        )
      ).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      warn.mockRestore();
    }
  });

  it('uses the configured timeout from probe start without subtracting setup time', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.useFakeTimers();
    const start = 1_000_000;
    let nowCalls = 0;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => {
      nowCalls += 1;
      return nowCalls === 1 ? start : start + 5;
    });
    try {
      resetObservePersonalDomainSsoCache();
      const stalled = Promise.withResolvers<UtsSsoResolveResponse>();
      const sso = vi.fn(
        (
          _request: UtsSsoResolveRequest,
          _options?: { allowCachedDomainMiss?: boolean; signal?: AbortSignal; timeoutMs?: number }
        ) => stalled.promise
      );
      let settled = false;
      const pending = observePersonalDomainSso(
        { sso },
        {
          primaryEmail: 'alice@setup-time.example',
          sessionSso: null,
          proof: { connection: null, organization: null },
          meta: { flow: 'browser_token', clientKind: 'first_party' },
          timeoutMs: 10,
        }
      ).then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(sso).toHaveBeenCalledTimes(1);
      expect(sso.mock.calls[0]?.[1]?.timeoutMs).toBe(10);

      await vi.advanceTimersByTimeAsync(5);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(5);
      expect(settled).toBe(true);
      await pending;
      expect(
        warn.mock.calls.filter(call =>
          String(call[0]).includes('uts.grant.personal_domain_sso_timeout')
        )
      ).toHaveLength(1);
    } finally {
      nowSpy.mockRestore();
      vi.useRealTimers();
      warn.mockRestore();
    }
  });

  it('uses the background deadline for waitUntil probes', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.useFakeTimers();
    try {
      resetObservePersonalDomainSsoCache();
      const stalled = Promise.withResolvers<UtsSsoResolveResponse>();
      const sso = vi.fn(
        (
          _request: UtsSsoResolveRequest,
          _options?: { allowCachedDomainMiss?: boolean; signal?: AbortSignal; timeoutMs?: number }
        ) => stalled.promise
      );
      let settled = false;
      const pending = observePersonalDomainSso(
        { sso },
        {
          primaryEmail: 'alice@background-budget.example',
          sessionSso: null,
          proof: { connection: null, organization: null },
          meta: { flow: 'browser_token', clientKind: 'first_party' },
          waitUntil: { waitUntil: () => undefined },
        }
      ).then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(sso).toHaveBeenCalledTimes(1);
      expect(sso.mock.calls[0]?.[1]?.timeoutMs).toBe(
        OBSERVE_PERSONAL_DOMAIN_SSO_BACKGROUND_TIMEOUT_MS
      );

      await vi.advanceTimersByTimeAsync(OBSERVE_PERSONAL_DOMAIN_SSO_TIMEOUT_MS + 100);
      expect(settled).toBe(false);
      expect(
        warn.mock.calls.filter(call =>
          String(call[0]).includes('uts.grant.personal_domain_sso_timeout')
        )
      ).toHaveLength(0);

      stalled.resolve({ ...ssoAuthority(), enforcement: 'off' });
      await pending;
      expect(settled).toBe(true);
      expect(
        warn.mock.calls.filter(call =>
          String(call[0]).includes('uts.grant.personal_domain_sso_timeout')
        )
      ).toHaveLength(0);
    } finally {
      vi.useRealTimers();
      warn.mockRestore();
    }
  });

  it('gives waitUntil observe probes the full authority call deadline', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.useFakeTimers();
    try {
      resetObservePersonalDomainSsoCache();
      const stalled = Promise.withResolvers<UtsSsoResolveResponse>();
      const sso = vi.fn(
        (
          _request: UtsSsoResolveRequest,
          _options?: { allowCachedDomainMiss?: boolean; signal?: AbortSignal; timeoutMs?: number }
        ) => stalled.promise
      );
      let settled = false;
      const pending = observePersonalDomainSso(
        { sso },
        {
          primaryEmail: 'alice@cold-authority.example',
          sessionSso: null,
          proof: { connection: null, organization: null },
          meta: { flow: 'browser_token', clientKind: 'first_party' },
          waitUntil: { waitUntil: () => undefined },
        }
      ).then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(sso).toHaveBeenCalledTimes(1);
      expect(sso.mock.calls[0]?.[1]?.timeoutMs).toBe(AUTHORITY_CALL_DEADLINE_MS);

      await vi.advanceTimersByTimeAsync(5_000);
      expect(settled).toBe(false);
      expect(
        warn.mock.calls.filter(call =>
          String(call[0]).includes('uts.grant.personal_domain_sso_timeout')
        )
      ).toHaveLength(0);

      stalled.resolve({ ...ssoAuthority(), enforcement: 'off' });
      await pending;
      expect(settled).toBe(true);
      expect(
        warn.mock.calls.filter(call =>
          String(call[0]).includes('uts.grant.personal_domain_sso_timeout')
        )
      ).toHaveLength(0);
    } finally {
      vi.useRealTimers();
      warn.mockRestore();
    }
  });

  it('classifies a thrown authority TimeoutError as a timeout instead of unavailable', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const timeout = new Error('authority timed out');
    timeout.name = 'TimeoutError';
    const sso = vi.fn(async () => {
      throw timeout;
    });

    try {
      await observePersonalDomainSso(
        { sso },
        {
          primaryEmail: 'alice@target.example',
          sessionSso: null,
          proof: { connection: null, organization: null },
          meta: { flow: 'browser_token', clientKind: 'first_party' },
          timeoutMs: 10,
        }
      );

      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toEqual({
        event: 'uts.grant.personal_domain_sso_timeout',
        flow: 'browser_token',
        mode: 'observe',
        hasProof: false,
        clientKind: 'first_party',
        timeoutMs: 10,
      });
    } finally {
      warn.mockRestore();
    }
  });

  it('still logs authority unavailability when the domain lookup answers unavailable', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const sso = vi.fn(async () => ({ outcome: 'retry' as const }));
    const captured: Array<Promise<unknown>> = [];
    const waitUntil: WaitUntil = {
      waitUntil: promise => {
        captured.push(promise);
      },
    };

    try {
      await observePersonalDomainSso(
        { sso },
        {
          primaryEmail: 'alice@target.example',
          sessionSso: null,
          proof: { connection: null, organization: null },
          meta: { flow: 'browser_token', clientKind: 'first_party' },
          timeoutMs: 10,
          waitUntil,
        }
      );

      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
        event: 'uts.grant.personal_domain_sso_unavailable',
        flow: 'browser_token',
        mode: 'observe',
        hasProof: false,
        clientKind: 'first_party',
      });
      expect(captured).toHaveLength(0);
    } finally {
      warn.mockRestore();
    }
  });

  it('caches resolved observe-mode answers by normalized domain and still logs mismatches on hits', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const required = { ...ssoAuthority(), enforcement: 'required' as const };
    const sso = vi.fn(async (_request: { kind: string }) => required);
    const input = {
      primaryEmail: 'alice@target.example',
      sessionSso: null,
      proof: { connection: null, organization: null },
      meta: { flow: 'browser_token' as const, clientKind: 'first_party' as const },
      timeoutMs: 10,
    };

    await observePersonalDomainSso({ sso }, input);
    await observePersonalDomainSso({ sso }, { ...input, primaryEmail: 'ALICE@TARGET.EXAMPLE' });

    expect(sso).toHaveBeenCalledTimes(1);
    expect(sso.mock.calls[0]?.[0]).toEqual({ kind: 'domain', domain: 'target.example' });
    expect(warn).toHaveBeenCalledTimes(2);
    for (const call of warn.mock.calls) {
      expect(JSON.parse(String(call[0]))).toEqual({
        event: 'uts.grant.personal_domain_sso_mismatch',
        flow: 'browser_token',
        mode: 'observe',
        hasProof: false,
        clientKind: 'first_party',
        orgId: ORG,
      });
    }

    now += OBSERVE_PERSONAL_DOMAIN_SSO_CACHE_TTL_MS;
    await observePersonalDomainSso({ sso }, input);

    expect(sso).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(3);
  });

  it('coalesces concurrent observe-mode probes for the same domain into one live lookup', async () => {
    const gate = Promise.withResolvers<UtsSsoResolveResponse>();
    const sso = vi.fn(async () => gate.promise);
    const input = {
      primaryEmail: 'alice@target.example',
      sessionSso: null,
      proof: { connection: null, organization: null },
      meta: { flow: 'browser_token' as const, clientKind: 'first_party' as const },
      timeoutMs: 50,
    };

    const first = observePersonalDomainSso({ sso }, input);
    const second = observePersonalDomainSso({ sso }, input);
    await second;
    expect(sso).toHaveBeenCalledTimes(1);

    gate.resolve(ssoAuthority());
    await first;

    expect(sso).toHaveBeenCalledTimes(1);
  });

  it('runs per-caller observe telemetry for coalesced callers when the shared lookup resolves', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const gate = Promise.withResolvers<UtsSsoResolveResponse>();
    const sso = vi.fn(async () => gate.promise);
    const base = {
      primaryEmail: 'alice@target.example',
      sessionSso: null,
      proof: { connection: null, organization: null },
      timeoutMs: 500,
    };

    const first = observePersonalDomainSso(
      { sso },
      { ...base, meta: { flow: 'browser_token', clientKind: 'first_party' } }
    );
    const second = observePersonalDomainSso(
      { sso },
      { ...base, meta: { flow: 'ticket', clientKind: 'first_party' } }
    );
    await second;
    expect(sso).toHaveBeenCalledTimes(1);

    gate.resolve({ ...ssoAuthority(), enforcement: 'required' });
    await first;

    const events = warn.mock.calls.map(call => JSON.parse(String(call[0])));
    expect(events).toHaveLength(2);
    expect(events.map(event => event.flow).sort()).toEqual(['browser_token', 'ticket']);
    expect(events.every(event => event.event === 'uts.grant.personal_domain_sso_mismatch')).toBe(
      true
    );
  });

  it('emits one timeout telemetry event for coalesced callers when the shared lookup times out', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const stalled = Promise.withResolvers<UtsSsoResolveResponse>();
    const sso = vi.fn(async () => stalled.promise);
    const base = {
      primaryEmail: 'alice@target.example',
      sessionSso: null,
      proof: { connection: null, organization: null },
      timeoutMs: 10,
    };

    try {
      const first = observePersonalDomainSso(
        { sso },
        { ...base, meta: { flow: 'browser_token', clientKind: 'first_party' } }
      );
      const second = observePersonalDomainSso(
        { sso },
        { ...base, meta: { flow: 'ticket', clientKind: 'third_party' } }
      );
      await second;
      expect(sso).toHaveBeenCalledTimes(1);

      await first;

      const events = warn.mock.calls.map(call => JSON.parse(String(call[0])));
      expect(events).toEqual([
        {
          event: 'uts.grant.personal_domain_sso_timeout',
          flow: 'browser_token',
          mode: 'observe',
          hasProof: false,
          clientKind: 'first_party',
          timeoutMs: 10,
        },
      ]);
    } finally {
      stalled.reject(new Error('late failure after timeout'));
      await Promise.resolve();
      warn.mockRestore();
    }
  });

  it('emits telemetry for waiters of a superseded probe without updating cache state', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let now = 3_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const gateA = Promise.withResolvers<UtsSsoResolveResponse>();
    const ssoAStarted = Promise.withResolvers<void>();
    const ssoA = vi.fn(async () => {
      ssoAStarted.resolve();
      return gateA.promise;
    });
    const ssoB = vi.fn(async () => ({ ...ssoAuthority(), enforcement: 'required' as const }));
    const base = {
      primaryEmail: 'alice@target.example',
      sessionSso: null,
      proof: { connection: null, organization: null },
      timeoutMs: 5_000,
    };

    const first = observePersonalDomainSso(
      { sso: ssoA },
      { ...base, meta: { flow: 'browser_token', clientKind: 'first_party' } }
    );
    await ssoAStarted.promise;
    await observePersonalDomainSso(
      { sso: ssoA },
      { ...base, meta: { flow: 'ticket', clientKind: 'first_party' } }
    );
    now += 5_001;
    await observePersonalDomainSso(
      { sso: ssoB },
      { ...base, meta: { flow: 'browser_token', clientKind: 'first_party' } }
    );

    gateA.resolve({ outcome: 'retry' });
    await first;

    const events = warn.mock.calls.map(call => JSON.parse(String(call[0])));
    const unavailable = events.filter(
      event => event.event === 'uts.grant.personal_domain_sso_unavailable'
    );
    expect(unavailable).toHaveLength(1);
    expect(unavailable[0]).toMatchObject({
      flow: 'ticket',
      mode: 'observe',
      hasProof: false,
      clientKind: 'first_party',
    });
  });

  it('a superseded probe cannot clear a newer cached observe answer or impose backoff', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let now = 3_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const gateA = Promise.withResolvers<UtsSsoResolveResponse>();
    const ssoAStarted = Promise.withResolvers<void>();
    const ssoA = vi.fn(async () => {
      ssoAStarted.resolve();
      return gateA.promise;
    });
    const ssoB = vi.fn(async () => ({ ...ssoAuthority(), enforcement: 'required' as const }));
    const input = {
      primaryEmail: 'alice@target.example',
      sessionSso: null,
      proof: { connection: null, organization: null },
      meta: { flow: 'browser_token' as const, clientKind: 'first_party' as const },
      timeoutMs: 5_000,
    };

    const first = observePersonalDomainSso({ sso: ssoA }, input);
    await ssoAStarted.promise;
    now += 5_001;
    await observePersonalDomainSso({ sso: ssoB }, input);
    expect(ssoB).toHaveBeenCalledTimes(1);

    gateA.resolve({ outcome: 'retry' });
    await first;

    const ssoC = vi.fn(async () => ({ ...ssoAuthority(), enforcement: 'off' as const }));
    await observePersonalDomainSso({ sso: ssoC }, input);
    expect(ssoC).not.toHaveBeenCalled();

    const events = warn.mock.calls.map(call => JSON.parse(String(call[0])));
    expect(events.some(event => event.event === 'uts.grant.personal_domain_sso_unavailable')).toBe(
      false
    );
    expect(
      events.filter(event => event.event === 'uts.grant.personal_domain_sso_mismatch')
    ).toHaveLength(2);
  });

  it('backs off after observe-mode failures and recovers after the backoff window', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let now = 2_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const timeout = new Error('authority timed out');
    timeout.name = 'TimeoutError';
    let response: UtsSsoResolveResponse | Error = timeout;
    const sso = vi.fn(async () => {
      if (response instanceof Error) throw response;
      return response;
    });
    const input = {
      primaryEmail: 'alice@target.example',
      sessionSso: null,
      proof: { connection: null, organization: null },
      meta: { flow: 'browser_token' as const, clientKind: 'first_party' as const },
      timeoutMs: 10,
    };

    await observePersonalDomainSso({ sso }, input);
    await observePersonalDomainSso({ sso }, input);
    expect(sso).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(warn.mock.calls[1]?.[0]))).toMatchObject({
      event: 'uts.grant.personal_domain_sso_unavailable',
    });

    now += OBSERVE_PERSONAL_DOMAIN_SSO_FAILURE_BACKOFF_MS;
    response = { outcome: 'retry' };
    await observePersonalDomainSso({ sso }, input);
    await observePersonalDomainSso({ sso }, input);
    expect(sso).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(3);
    expect(JSON.parse(String(warn.mock.calls[2]?.[0]))).toMatchObject({
      event: 'uts.grant.personal_domain_sso_unavailable',
    });

    now += OBSERVE_PERSONAL_DOMAIN_SSO_FAILURE_BACKOFF_MS;
    response = ssoAuthority();
    await observePersonalDomainSso({ sso }, input);
    expect(sso).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenCalledTimes(3);
  });

  it('does not repeat the global unavailable warning when a timed-out domain retries in backoff', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const timeout = new Error('authority timed out');
    timeout.name = 'TimeoutError';
    const sso = vi.fn(async () => {
      throw timeout;
    });
    const base = {
      sessionSso: null,
      proof: { connection: null, organization: null },
      meta: { flow: 'browser_token' as const, clientKind: 'first_party' as const },
      timeoutMs: 10,
    };

    await observePersonalDomainSso({ sso }, { ...base, primaryEmail: 'alice@timed-out.example' });
    await observePersonalDomainSso({ sso }, { ...base, primaryEmail: 'bob@other.example' });
    await observePersonalDomainSso({ sso }, { ...base, primaryEmail: 'alice@timed-out.example' });

    expect(sso).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls.map(call => JSON.parse(String(call[0])).event)).toEqual([
      'uts.grant.personal_domain_sso_timeout',
      'uts.grant.personal_domain_sso_unavailable',
    ]);
  });

  it('reports a timeout that follows an unavailable failure in the same streak', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let now = 5_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const timeout = new Error('authority timed out');
    timeout.name = 'TimeoutError';
    let response: UtsSsoResolveResponse | Error = { outcome: 'retry' };
    const sso = vi.fn(async () => {
      if (response instanceof Error) throw response;
      return response;
    });
    const input = {
      primaryEmail: 'alice@target.example',
      sessionSso: null,
      proof: { connection: null, organization: null },
      meta: { flow: 'browser_token' as const, clientKind: 'first_party' as const },
      timeoutMs: 10,
    };

    await observePersonalDomainSso({ sso }, input);
    await observePersonalDomainSso({ sso }, input);
    expect(sso).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls.map(call => JSON.parse(String(call[0])).event)).toEqual([
      'uts.grant.personal_domain_sso_unavailable',
    ]);

    now += OBSERVE_PERSONAL_DOMAIN_SSO_FAILURE_BACKOFF_MS;
    response = timeout;
    await observePersonalDomainSso({ sso }, input);
    expect(sso).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls.map(call => JSON.parse(String(call[0])).event)).toEqual([
      'uts.grant.personal_domain_sso_unavailable',
      'uts.grant.personal_domain_sso_timeout',
    ]);
  });

  it('does not repeat timeout warnings across distinct domains in one failure streak and resets on success', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.useFakeTimers();
    const timeout = new Error('authority timed out');
    timeout.name = 'TimeoutError';
    let response: UtsSsoResolveResponse | Error = timeout;
    const sso = vi.fn(async () => {
      if (response instanceof Error) throw response;
      return response;
    });
    const base = {
      sessionSso: null,
      proof: { connection: null, organization: null },
      meta: { flow: 'browser_token' as const, clientKind: 'first_party' as const },
      timeoutMs: 10,
    };
    const timeoutWarnings = () =>
      warn.mock.calls.filter(call =>
        String(call[0]).includes('uts.grant.personal_domain_sso_timeout')
      );
    try {
      resetObservePersonalDomainSsoCache();
      await observePersonalDomainSso({ sso }, { ...base, primaryEmail: 'alice@first.example' });
      expect(timeoutWarnings()).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(OBSERVE_PERSONAL_DOMAIN_SSO_FAILURE_BACKOFF_MS);
      await observePersonalDomainSso({ sso }, { ...base, primaryEmail: 'bob@second.example' });
      expect(sso).toHaveBeenCalledTimes(2);
      expect(timeoutWarnings()).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(OBSERVE_PERSONAL_DOMAIN_SSO_FAILURE_BACKOFF_MS);
      response = ssoAuthority();
      await observePersonalDomainSso({ sso }, { ...base, primaryEmail: 'carol@third.example' });
      expect(sso).toHaveBeenCalledTimes(3);

      response = timeout;
      await observePersonalDomainSso({ sso }, { ...base, primaryEmail: 'dave@fourth.example' });
      expect(timeoutWarnings()).toHaveLength(2);
    } finally {
      vi.useRealTimers();
      warn.mockRestore();
    }
  });

  it('reports a timeout again for the same domain after another domain success resets the streak', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.useFakeTimers();
    const timeout = new Error('authority timed out');
    timeout.name = 'TimeoutError';
    let response: UtsSsoResolveResponse | Error = timeout;
    const sso = vi.fn(async () => {
      if (response instanceof Error) throw response;
      return response;
    });
    const base = {
      sessionSso: null,
      proof: { connection: null, organization: null },
      meta: { flow: 'browser_token' as const, clientKind: 'first_party' as const },
      timeoutMs: 10,
    };
    const timeoutWarnings = () =>
      warn.mock.calls.filter(call =>
        String(call[0]).includes('uts.grant.personal_domain_sso_timeout')
      );
    try {
      resetObservePersonalDomainSsoCache();
      await observePersonalDomainSso({ sso }, { ...base, primaryEmail: 'alice@first.example' });
      expect(timeoutWarnings()).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(OBSERVE_PERSONAL_DOMAIN_SSO_FAILURE_BACKOFF_MS);
      response = ssoAuthority();
      await observePersonalDomainSso({ sso }, { ...base, primaryEmail: 'bob@second.example' });

      response = timeout;
      await observePersonalDomainSso({ sso }, { ...base, primaryEmail: 'alice@first.example' });
      expect(sso).toHaveBeenCalledTimes(3);
      expect(timeoutWarnings()).toHaveLength(2);
    } finally {
      vi.useRealTimers();
      warn.mockRestore();
    }
  });

  it('deduplicates unavailable warnings, backs off exponentially, and resets on observe success', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let now = 4_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const timeout = new Error('authority timed out');
    timeout.name = 'TimeoutError';
    let response: UtsSsoResolveResponse | Error = timeout;
    const sso = vi.fn(async () => {
      if (response instanceof Error) throw response;
      return response;
    });
    const input = {
      primaryEmail: 'alice@target.example',
      sessionSso: null,
      proof: { connection: null, organization: null },
      meta: { flow: 'browser_token' as const, clientKind: 'first_party' as const },
      timeoutMs: 10,
    };
    const warnEvents = () => warn.mock.calls.map(call => JSON.parse(String(call[0])));

    await observePersonalDomainSso({ sso }, input);
    await observePersonalDomainSso({ sso }, input);
    await observePersonalDomainSso({ sso }, input);
    expect(sso).toHaveBeenCalledTimes(1);
    expect(warnEvents().map(event => event.event)).toEqual([
      'uts.grant.personal_domain_sso_timeout',
      'uts.grant.personal_domain_sso_unavailable',
    ]);

    now += OBSERVE_PERSONAL_DOMAIN_SSO_FAILURE_BACKOFF_MS;
    await observePersonalDomainSso({ sso }, input);
    expect(sso).toHaveBeenCalledTimes(2);
    expect(warnEvents()).toHaveLength(2);

    // The second consecutive failure keeps the 10 s window; the third doubles it to 20 s.
    now += OBSERVE_PERSONAL_DOMAIN_SSO_FAILURE_BACKOFF_MS;
    await observePersonalDomainSso({ sso }, input);
    expect(sso).toHaveBeenCalledTimes(3);
    now += OBSERVE_PERSONAL_DOMAIN_SSO_FAILURE_BACKOFF_MS;
    await observePersonalDomainSso({ sso }, input);
    expect(sso).toHaveBeenCalledTimes(3);
    expect(warnEvents().map(event => event.event)).toEqual([
      'uts.grant.personal_domain_sso_timeout',
      'uts.grant.personal_domain_sso_unavailable',
      'uts.grant.personal_domain_sso_unavailable',
    ]);
    await observePersonalDomainSso({ sso }, input);
    expect(warnEvents()).toHaveLength(3);

    now += OBSERVE_PERSONAL_DOMAIN_SSO_FAILURE_BACKOFF_MS;
    await observePersonalDomainSso({ sso }, input);
    expect(sso).toHaveBeenCalledTimes(4);

    // Consecutive failures double until the backoff reaches its upper bound.
    for (const delay of [40_000, 80_000, 160_000]) {
      now += delay;
      await observePersonalDomainSso({ sso }, input);
    }
    expect(sso).toHaveBeenCalledTimes(7);
    now += OBSERVE_PERSONAL_DOMAIN_SSO_MAX_FAILURE_BACKOFF_MS - 1;
    await observePersonalDomainSso({ sso }, input);
    expect(sso).toHaveBeenCalledTimes(7);
    now += 1;
    await observePersonalDomainSso({ sso }, input);
    expect(sso).toHaveBeenCalledTimes(8);

    // A success clears the failure streak so the next outage restarts at the base window.
    now += OBSERVE_PERSONAL_DOMAIN_SSO_MAX_FAILURE_BACKOFF_MS;
    response = ssoAuthority();
    await observePersonalDomainSso({ sso }, input);
    expect(sso).toHaveBeenCalledTimes(9);
    const successesWarnCount = warn.mock.calls.length;

    now += OBSERVE_PERSONAL_DOMAIN_SSO_CACHE_TTL_MS;
    response = timeout;
    await observePersonalDomainSso({ sso }, input);
    expect(sso).toHaveBeenCalledTimes(10);
    expect(warn.mock.calls.length).toBe(successesWarnCount + 1);
    now += OBSERVE_PERSONAL_DOMAIN_SSO_FAILURE_BACKOFF_MS;
    await observePersonalDomainSso({ sso }, input);
    expect(sso).toHaveBeenCalledTimes(11);
  });

  it('keeps enforce-mode personal domain reads live instead of using the observe cache', async () => {
    const captured = ssoAuthority();
    const sso = vi.fn(async (_request: { kind: string }) => captured);
    await observePersonalDomainSso(
      { sso },
      {
        primaryEmail: 'alice@target.example',
        sessionSso: null,
        proof: { connection: null, organization: null },
        meta: { flow: 'browser_token', clientKind: 'first_party' },
        timeoutMs: 10,
      }
    );
    expect(sso).toHaveBeenCalledTimes(1);
    sso.mockClear();

    const resolved = await resolvePersonalGrantSso(
      { sso },
      { accountId: 'acct-1', orgId: null, primaryEmail: 'alice@target.example' },
      'enforce'
    );

    expect(sso).toHaveBeenCalledTimes(1);
    expect(sso.mock.calls[0]?.[0]).toEqual({ kind: 'domain', domain: 'target.example' });
    expect(resolved.domainSso).toMatchObject({ kind: 'ok', appOrganizationId: ORG });
  });

  it('backs off uncached observe-mode domains isolate-wide after a failure while cached and enforce reads continue', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let now = 6_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const timeout = new Error('authority timed out');
    timeout.name = 'TimeoutError';
    const enforced = { ...ssoAuthority(), enforcement: 'required' as const };
    const sso = vi.fn(async (request: UtsSsoResolveRequest) => {
      if (request.kind === 'domain') {
        if (request.domain === 'cached.example') return enforced;
        if (request.domain === 'enforce.example') return ssoAuthority();
        throw timeout;
      }
      throw new Error('unexpected sso request');
    });
    const base = {
      sessionSso: null,
      proof: { connection: null, organization: null },
      meta: { flow: 'browser_token' as const, clientKind: 'first_party' as const },
      timeoutMs: 10,
    };

    await observePersonalDomainSso({ sso }, { ...base, primaryEmail: 'alice@cached.example' });
    expect(sso).toHaveBeenCalledTimes(1);

    await observePersonalDomainSso({ sso }, { ...base, primaryEmail: 'alice@first.example' });
    expect(sso).toHaveBeenCalledTimes(2);

    const warnCountBeforeGlobalProbes = warn.mock.calls.length;
    await observePersonalDomainSso({ sso }, { ...base, primaryEmail: 'bob@second.example' });
    await observePersonalDomainSso({ sso }, { ...base, primaryEmail: 'bob@third.example' });
    expect(sso).toHaveBeenCalledTimes(2);

    await observePersonalDomainSso({ sso }, { ...base, primaryEmail: 'carol@cached.example' });
    expect(sso).toHaveBeenCalledTimes(2);
    const cachedEvents = warn.mock.calls
      .slice(warnCountBeforeGlobalProbes)
      .map(call => JSON.parse(String(call[0])));
    expect(cachedEvents).toContainEqual({
      event: 'uts.grant.personal_domain_sso_mismatch',
      flow: 'browser_token',
      mode: 'observe',
      hasProof: false,
      clientKind: 'first_party',
      orgId: ORG,
    });

    const resolved = await resolvePersonalGrantSso(
      { sso },
      { accountId: 'acct-1', orgId: null, primaryEmail: 'alice@enforce.example' },
      'enforce'
    );
    expect(sso).toHaveBeenCalledTimes(3);
    expect(sso.mock.calls[2]?.[0]).toEqual({ kind: 'domain', domain: 'enforce.example' });
    expect(resolved.domainSso).toMatchObject({ kind: 'ok', appOrganizationId: ORG });

    now += OBSERVE_PERSONAL_DOMAIN_SSO_FAILURE_BACKOFF_MS;
    sso.mockImplementation(async (request: UtsSsoResolveRequest) => {
      if (request.kind === 'domain' && request.domain === 'second.example') return ssoAuthority();
      throw timeout;
    });
    await observePersonalDomainSso({ sso }, { ...base, primaryEmail: 'bob@second.example' });
    expect(sso).toHaveBeenCalledTimes(4);
    await observePersonalDomainSso({ sso }, { ...base, primaryEmail: 'bob@third.example' });
    expect(sso).toHaveBeenCalledTimes(5);
  });

  it('emits one unavailable warning per isolate-wide backoff window across uncached domains', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(Date, 'now').mockImplementation(() => 7_000_000);
    const sso = vi.fn(async () => ({ outcome: 'retry' as const }));
    const base = {
      sessionSso: null,
      proof: { connection: null, organization: null },
      meta: { flow: 'browser_token' as const, clientKind: 'first_party' as const },
      timeoutMs: 10,
    };

    await observePersonalDomainSso({ sso }, { ...base, primaryEmail: 'alice@first.example' });
    await observePersonalDomainSso({ sso }, { ...base, primaryEmail: 'bob@second.example' });

    expect(sso).toHaveBeenCalledTimes(1);
    expect(
      warn.mock.calls
        .map(call => JSON.parse(String(call[0])) as { event: string })
        .filter(event => event.event === 'uts.grant.personal_domain_sso_unavailable')
    ).toHaveLength(1);
  });
});
