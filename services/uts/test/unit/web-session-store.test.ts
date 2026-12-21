import type { UtsOrgsListItem, UtsSsoResolveResponse } from '@kilocode/uts-contracts';
import { drizzle } from 'drizzle-orm/node-postgres';
import { describe, expect, it, vi } from 'vitest';
import {
  identityStoreWebSessions,
  type IssueTicketInput,
  type MintInput,
  type WebCodeInput,
} from '../../src/bff/store';
import type { IdentityStore, UtsDb } from '../../src/db/client';
import type { AuthorityPorts } from '../../src/sso-authority/ports';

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

const ssoAuthority = (): UtsSsoResolveResponse => ({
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

describe('identityStoreWebSessions exchangeCode prefetch', () => {
  it('reads the code binding once without joining accounts', async () => {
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
    expect(statement).not.toContain('"accounts"');
    for (const column of [
      '"account_id"',
      '"org_id"',
      '"sso_connection_id"',
      '"sso_organization_id"',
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
});
