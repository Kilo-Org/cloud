import type { UtsOrgsListResponse, UtsSsoResolveResponse } from '@kilocode/uts-contracts';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createIdentityStoreSession,
  type IdentityStoreSession,
  type WaitUntil,
} from '../../src/db/client';
import { thirdPartyAccess, type ThirdPartyAccess } from '../../src/third-party/store';
import type { OrgsDirectory, SsoAuthority } from '../../src/sso-authority/ports';

type QueryRecord = { clientId: number; text: string };
type PgResult = { command: string; rowCount: number | null; rows: unknown[]; fields: [] };

let clients: { id: number; ended: boolean }[] = [];
let queries: QueryRecord[] = [];
let nextClientId = 0;
let failNextQuery = false;
let queryResponder: ((text: string) => PgResult | undefined) | undefined;

function queryText(arg: unknown): string {
  if (typeof arg === 'string') return arg;
  return (arg as { text?: string }).text ?? '';
}

function resetPgState(): void {
  clients = [];
  queries = [];
  nextClientId = 0;
  failNextQuery = false;
  queryResponder = undefined;
}

function sessionTargetRow(text: string, connection: string | null): PgResult | undefined {
  if (
    !text.includes('"sso_connection_id"') ||
    !text.includes('from "uts"."browser_sessions"') ||
    text.includes('inner join')
  ) {
    return undefined;
  }
  return { command: 'SELECT', rowCount: 1, rows: [['acc-1', connection]], fields: [] };
}

function waitUntilCollector(): { context: WaitUntil; promises: Promise<unknown>[] } {
  const promises: Promise<unknown>[] = [];
  return { context: { waitUntil: promise => void promises.push(promise) }, promises };
}

async function drain(promises: Promise<unknown>[]): Promise<void> {
  while (promises.length > 0) {
    const batch = promises.splice(0);
    await Promise.all(batch);
  }
}

function harness(): {
  session: IdentityStoreSession;
  context: WaitUntil;
  promises: Promise<unknown>[];
} {
  const { context, promises } = waitUntilCollector();
  const session = createIdentityStoreSession('unused', context);
  return { session, context, promises };
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0));
const ORG_ID = '11111111-1111-4111-8111-111111111111';
const sessionTokenHash = new Uint8Array(32).fill(1);

beforeEach(() => {
  resetPgState();
  vi.spyOn(pg.Client.prototype, 'connect').mockImplementation(async function (this: pg.Client) {
    const id = ++nextClientId;
    (this as unknown as { connectionId: number }).connectionId = id;
    clients.push({ id, ended: false });
  });
  vi.spyOn(pg.Client.prototype, 'end').mockImplementation(async function (this: pg.Client) {
    const id = (this as unknown as { connectionId?: number }).connectionId;
    const client = clients.find(entry => entry.id === id);
    if (client !== undefined) client.ended = true;
  });
  vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
    this: pg.Client,
    arg: unknown
  ) {
    const clientId = (this as unknown as { connectionId?: number }).connectionId ?? 0;
    const text = queryText(arg);
    queries.push({ clientId, text });
    if (failNextQuery) {
      failNextQuery = false;
      return Promise.reject(new Error('connection failed'));
    }
    const responded = queryResponder?.(text);
    if (responded !== undefined) return Promise.resolve(responded);
    if (/^\s*BEGIN\b/i.test(text)) {
      return Promise.resolve({ command: 'BEGIN', rowCount: null, rows: [], fields: [] });
    }
    if (/^\s*COMMIT\b/i.test(text)) {
      return Promise.resolve({ command: 'COMMIT', rowCount: null, rows: [], fields: [] });
    }
    if (/^\s*ROLLBACK\b/i.test(text)) {
      return Promise.resolve({ command: 'ROLLBACK', rowCount: null, rows: [], fields: [] });
    }
    return Promise.resolve({ command: 'SELECT', rowCount: 0, rows: [], fields: [] });
  } as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

function accessFor(
  context: WaitUntil,
  session: IdentityStoreSession,
  orgs: OrgsDirectory | null = null,
  sso: SsoAuthority | null = null
): ThirdPartyAccess {
  return thirdPartyAccess('unused', context, orgs, sso, session);
}

function connectionAuthority(connection: string): UtsSsoResolveResponse {
  return {
    outcome: 'ok',
    appOrganizationId: ORG_ID,
    orgName: 'Acme',
    workosOrganizationId: 'org_identity',
    workosConnectionIds: [connection],
    workosConnectionId: connection,
    verifiedDomains: ['acme.example'],
    enforcement: 'optional',
  };
}

describe('third-party identity-store connection reuse', () => {
  it('opens no connection when a method returns or throws before a statement', async () => {
    const { session, context, promises } = harness();
    const access = accessFor(context, session);

    const view = await access(store =>
      store.readConsentView({
        accountId: 'acc-1',
        clientId: 'client-1',
        browserSessionId: 'session-1',
        rpId: 'app.kilo.ai',
        scopes: ['openid'],
        organizations: false,
        freshGateStepUp: false,
        passkey: false,
        exactConsentedOrganizations: false,
      })
    );
    expect(view.organizations).toEqual([]);
    await expect(
      access(store => store.consentOrganizations('acc-1', 'client-1'))
    ).rejects.toThrow();

    await drain(promises);
    expect(clients).toEqual([]);
    expect(queries).toEqual([]);
  });

  it('reuses one connection for sequential operations inside a request reuse scope', async () => {
    const { session, context, promises } = harness();
    const access = accessFor(context, session);

    await session.scope(async () => {
      await access(store => store.hasPasskey('acc-1', 'app.kilo.ai'));
      await access(store => store.hasFreshGateStepUp('acc-1', 'session-1'));
    });
    await drain(promises);

    expect(clients.map(client => client.id)).toEqual([1]);
    expect(queries.map(query => query.clientId)).toEqual([1, 1]);
    expect(clients[0]?.ended).toBe(true);
  });

  it('releases the held connection while the orgs directory call is still in flight', async () => {
    const { session, context, promises } = harness();
    let resolveOrgs!: (value: UtsOrgsListResponse) => void;
    const orgs: OrgsDirectory = () =>
      new Promise<UtsOrgsListResponse>(resolve => {
        resolveOrgs = resolve;
      });
    const access = accessFor(context, session, orgs);

    const pending = access(store => store.consentOrganizations('acc-1', 'client-1'));
    for (let i = 0; i < 10 && clients[0]?.ended !== true; i++) await flush();

    expect(clients.map(client => client.id)).toEqual([1]);
    expect(queries).toHaveLength(1);
    expect(clients[0]?.ended).toBe(true);

    resolveOrgs({ outcome: 'ok', organizations: [] });
    await expect(pending).resolves.toEqual([]);
    await drain(promises);
  });

  it('discards a failed connection so the next operation starts fresh', async () => {
    const { session, context, promises } = harness();
    const access = accessFor(context, session);

    await session.scope(async () => {
      failNextQuery = true;
      await expect(access(store => store.hasPasskey('acc-1', 'app.kilo.ai'))).rejects.toThrow();
      await expect(access(store => store.hasPasskey('acc-1', 'app.kilo.ai'))).resolves.toBe(false);
    });
    await drain(promises);

    expect(clients.map(client => client.id)).toEqual([1, 2]);
    expect(queries.map(query => query.clientId)).toEqual([1, 2]);
    expect(clients.every(client => client.ended)).toBe(true);
  });

  it('reuses one connection for a non-SSO session lookup and withdrawal when sso is configured', async () => {
    const { session, context, promises } = harness();
    const sso = vi.fn<SsoAuthority>();
    const access = accessFor(context, session, null, sso);
    queryResponder = text => sessionTargetRow(text, null);

    await expect(
      access(store =>
        store.withdrawConsent({
          environment: 'development',
          sessionTokenHash,
          consentId: 'consent-1',
        })
      )
    ).resolves.toEqual({ outcome: 'no_session' });
    await drain(promises);

    expect(sso).not.toHaveBeenCalled();
    expect(clients.map(client => client.id)).toEqual([1]);
    expect(new Set(queries.map(query => query.clientId))).toEqual(new Set([1]));
    expect(clients[0]?.ended).toBe(true);
  });

  it('reuses one connection for a personal consent prefetch and grant when sso is configured', async () => {
    const { session, context, promises } = harness();
    const sso = vi.fn<SsoAuthority>();
    const access = accessFor(context, session, null, sso);
    queryResponder = text => sessionTargetRow(text, null);

    await expect(
      access(store =>
        store.grantConsent({
          environment: 'development',
          sessionTokenHash,
          clientId: 'client-1',
          orgId: null,
          scopes: ['openid'],
        })
      )
    ).resolves.toEqual({ outcome: 'no_session' });
    await drain(promises);

    expect(sso).not.toHaveBeenCalled();
    expect(clients.map(client => client.id)).toEqual([1]);
    expect(new Set(queries.map(query => query.clientId))).toEqual(new Set([1]));
    expect(clients[0]?.ended).toBe(true);
  });

  it('releases before the session connection authority call and uses fresh for the transaction', async () => {
    const { session, context, promises } = harness();
    const events: boolean[] = [];
    const sso: SsoAuthority = async request => {
      events.push(clients[0]?.ended === true);
      expect(request).toEqual({ kind: 'connection', workosConnectionId: 'conn-1' });
      return connectionAuthority('conn-1');
    };
    const access = accessFor(context, session, null, sso);
    queryResponder = text => sessionTargetRow(text, 'conn-1');

    await expect(
      access(store =>
        store.withdrawConsent({
          environment: 'development',
          sessionTokenHash,
          consentId: 'consent-1',
        })
      )
    ).resolves.toEqual({ outcome: 'no_session' });
    await drain(promises);

    expect(events).toEqual([true]);
    expect(clients.map(client => client.id)).toEqual([1, 2]);
    expect(clients.every(client => client.ended)).toBe(true);
  });

  it('releases before the organization authority call and uses fresh for the transaction', async () => {
    const { session, context, promises } = harness();
    const events: boolean[] = [];
    const orgs: OrgsDirectory = async () => {
      events.push(clients[0]?.ended === true);
      return {
        outcome: 'ok',
        organizations: [{ id: ORG_ID, name: 'Acme', role: 'member', ssoEnforcement: 'optional' }],
      };
    };
    const sso = vi.fn<SsoAuthority>();
    const access = accessFor(context, session, orgs, sso);
    queryResponder = text => sessionTargetRow(text, null);

    await expect(
      access(store =>
        store.grantConsent({
          environment: 'development',
          sessionTokenHash,
          clientId: 'client-1',
          orgId: ORG_ID,
          scopes: ['openid'],
        })
      )
    ).resolves.toEqual({ outcome: 'no_session' });
    await drain(promises);

    expect(events).toEqual([true]);
    expect(sso).not.toHaveBeenCalled();
    expect(clients.map(client => client.id)).toEqual([1, 2]);
    expect(clients.every(client => client.ended)).toBe(true);
  });

  it('releases before the consent prefetch connection authority call in checkOrgConsentSso', async () => {
    const { session, context, promises } = harness();
    const events: boolean[] = [];
    const sso: SsoAuthority = async () => {
      events.push(clients[0]?.ended === true);
      return connectionAuthority('conn-1');
    };
    const access = accessFor(context, session, null, sso);
    queryResponder = text => sessionTargetRow(text, 'conn-1');

    await expect(
      access(store => store.checkOrgConsentSso!(sessionTokenHash, ORG_ID))
    ).resolves.toBe('no_session');
    await drain(promises);

    expect(events).toEqual([true]);
    expect(clients.map(client => client.id)).toEqual([1, 2]);
    expect(clients.every(client => client.ended)).toBe(true);
  });
});
