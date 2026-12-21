import {
  KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_API_UTS_SCOPES,
  KILO_EXTENSION_CLIENT_ID,
  KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  UTS_SIGNIN_CHOICE_PARAM,
  type UtsSsoResolveResponse,
} from '@kilocode/uts-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SelectedOrganizationSession } from '../../src/bff/issuer-session';
import type { IdentityStore } from '../../src/db/client';
import { readConfig, type Env } from '../../src/env';
import type { PendingAuthorization } from '../../src/oauth/authorize';
import { signInHandoff } from '../../src/signin/handoff';
import type { SignInDeps } from '../../src/signin/deps';
import type { SignInMethods } from '../../src/signin/flows';
import type * as FlowStoreModule from '../../src/signin/providers/flow-store';
import { readSignInConfig } from '../../src/signin/providers/config';
import type { ProviderSignInStore, StartFlowInput } from '../../src/signin/providers/store';
import { identityStoreProviderSignIn } from '../../src/signin/providers/store';
import { idpConfirmationBinding } from '../../src/signin/requests';
import { SESSION_COOKIE } from '../../src/signin/session';
import type {
  BrowserSession,
  CliOrgPreflight,
  SignInAccess,
  SignInStore,
} from '../../src/signin/store';
import {
  type OrgAuthority,
  type OrgAuthorityAnswer,
  type OrgsDirectory,
  type SsoAuthority,
  ssoAuthorityForConnection,
} from '../../src/sso-authority/ports';
import { signInInput } from '../secrets-support';

const flowStartSpy = vi.hoisted(() => vi.fn());

vi.mock('../../src/signin/providers/flow-store', async importOriginal => {
  const actual = await importOriginal<typeof FlowStoreModule>();
  return { ...actual, startFlow: flowStartSpy };
});

const ORG_ID = '4a091774-1b6e-49c9-9e13-899dffac2452';
const ACTIVATION = '33333333-3333-4333-8333-333333333333';
const SESSION_ID = '22222222-2222-4222-8222-222222222222';
const COOKIE = `${SESSION_COOKIE}=${'B'.repeat(43)}`;
const HASH_KEY = 'A'.repeat(43);

const config = readConfig({
  UTS_ENVIRONMENT: 'production',
  DO_JURISDICTION: 'eu',
  PAT_LOOKUP_CONNECTIONS: '10',
  WEBAUTHN_RP_ID: 'app.kilo.ai',
  WEBAUTHN_ORIGINS: 'https://app.kilo.ai',
} as unknown as Env);

const settings = readSignInConfig(
  signInInput({
    SIGNIN_WORKOS_CLIENT_ID: 'client_workos',
    SIGNIN_WORKOS_API_KEY: 'sk_test',
    SIGNIN_EMAIL_HASH_KEY: HASH_KEY,
  }),
  config
);

const session: BrowserSession = {
  sessionId: SESSION_ID,
  accountId: 'oauth/account-1',
  amr: ['passkey'],
  authTime: new Date(),
};

function methods(
  store: SignInMethods['store'] = work => work({} as ProviderSignInStore)
): SignInMethods {
  return {
    config,
    settings,
    store,
    email: { status: 'off' },
  };
}

function pending(overrides: Partial<PendingAuthorization> = {}): PendingAuthorization {
  return {
    client: {
      kind: 'first_party',
      redirectKind: 'loopback',
      clientClass: 'desktop',
      clientId: 'kilo-cli',
      name: 'Kilo CLI',
    },
    redirectUri: 'https://app.kilo.ai/callback',
    orgHint: null,
    scopes: ['openid'],
    audiences: ['kilo-api'],
    ...overrides,
  };
}

function request(
  path: string,
  options: { method?: 'GET' | 'POST'; body?: string; cookie?: string } = {}
): Request {
  return new Request(new URL(path, config.endpoints.issuer), {
    method: options.method ?? 'GET',
    headers: {
      ...(options.cookie === undefined ? {} : { Cookie: options.cookie }),
      ...(options.method === 'POST' ? { Origin: config.endpoints.issuer } : {}),
      'CF-Connecting-IP': '203.0.113.10',
    },
    ...(options.body === undefined ? {} : { body: options.body }),
  });
}

function sessionReads() {
  const calls: string[] = [];
  const signIn: SignInAccess = work =>
    work({
      readSession: async () => {
        calls.push('readSession');
        return session;
      },
    } as unknown as SignInStore);
  return { calls, signIn };
}

afterEach(() => {
  vi.clearAllMocks();
});

describe('sign-in hand-off session skips', () => {
  const choicePath = `/authorize?client_id=kilo-cli&${UTS_SIGNIN_CHOICE_PARAM}=1`;

  it('renders an explicit-choice GET without loading the browser session', async () => {
    const { calls, signIn } = sessionReads();
    const handoff = signInHandoff({ config, signIn, methods: methods() }, null);

    const result = await handoff(request(choicePath, { cookie: COOKIE }), pending());

    if (result.status !== 'interaction') throw new Error('expected the sign-in page');
    expect(calls).toEqual([]);
    expect(await result.response.text()).toContain('Sign in');
  });

  it('answers login_required for prompt=none explicit-choice GETs without loading a session', async () => {
    const { calls, signIn } = sessionReads();
    const handoff = signInHandoff({ config, signIn, methods: methods() }, null);
    const promptNone = pending({ oidc: { promptNone: true, nonce: null } });

    expect(await handoff(request(choicePath, { cookie: COOKIE }), promptNone)).toEqual({
      status: 'refused',
      error: 'login_required',
    });
    expect(calls).toEqual([]);
  });

  it('still loads the session for explicit-choice POSTs', async () => {
    const { calls, signIn } = sessionReads();
    const handoff = signInHandoff({ config, signIn, methods: methods() }, null);

    const result = await handoff(
      request(choicePath, { method: 'POST', cookie: COOKIE, body: '' }),
      pending()
    );

    expect(result.status).toBe('interaction');
    expect(calls).toEqual(['readSession']);
  });

  it('renders a first-party SSO-hint GET without a named connection without loading the session', async () => {
    const { calls, signIn } = sessionReads();
    const handoff = signInHandoff({ config, signIn, methods: methods() }, null);
    const hinted = pending({ signInHint: { kind: 'sso', domain: 'acme.example' } });

    const result = await handoff(
      request('/authorize?client_id=kilo-cli&sso=true&domain=acme.example', {
        cookie: COOKIE,
      }),
      hinted
    );

    if (result.status !== 'interaction') throw new Error('expected the sign-in page');
    expect(calls).toEqual([]);
    expect(await result.response.text()).toContain('acme.example');
  });

  it('keeps loading the session when the SSO hint names a connection or is not first-party', async () => {
    const named = sessionReads();
    const namedHandoff = signInHandoff({ config, signIn: named.signIn, methods: methods() }, null);
    const namedResult = await namedHandoff(
      request('/authorize?client_id=kilo-cli&sso=true', { cookie: COOKIE }),
      pending({
        signInHint: { kind: 'sso', domain: null },
        ssoConnectionId: 'conn_named',
      })
    );
    expect(namedResult.status).toBe('interaction');
    expect(named.calls).toEqual(['readSession']);

    const thirdParty = sessionReads();
    const webHandoff = signInHandoff(
      { config, signIn: thirdParty.signIn, methods: methods() },
      null
    );
    const webResult = await webHandoff(
      request('/authorize?client_id=kilo-web&sso=true&domain=acme.example', {
        cookie: COOKIE,
      }),
      pending({
        client: { kind: 'confidential_web', clientId: 'kilo-web', name: 'Kilo Web' },
        redirectUri: 'https://app.kilo.ai/api/auth/uts/callback',
        signInHint: { kind: 'sso', domain: 'acme.example' },
      })
    );
    expect(webResult).toMatchObject({ status: 'approved' });
    expect(thirdParty.calls).toEqual(['readSession']);
  });
});

describe('selected-organization SSO proof', () => {
  function selectionReads() {
    const selections: (SelectedOrganizationSession | undefined)[] = [];
    const signIn: SignInAccess = work =>
      work({
        readSession: async (
          _hash: Uint8Array,
          selectedOrganization?: SelectedOrganizationSession
        ) => {
          selections.push(selectedOrganization);
          return session;
        },
      } as unknown as SignInStore);
    return { selections, signIn };
  }

  it('requires SSO proof for mobile/MCP scopes and not for extension-only organization hints', async () => {
    const extension = selectionReads();
    await signInHandoff({ config, signIn: extension.signIn, methods: methods() }, null)(
      request('/authorize?client_id=extension&org=org-1', { cookie: COOKIE }),
      pending({
        client: {
          kind: 'first_party',
          redirectKind: 'loopback',
          clientClass: 'desktop',
          clientId: KILO_EXTENSION_CLIENT_ID,
          name: 'Kilo Extension',
        },
        orgHint: ORG_ID,
        scopes: ['openid'],
      })
    );
    expect(extension.selections).toEqual([{ organizationId: ORG_ID, requireSso: false }]);

    for (const scope of [
      KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
      KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
    ]) {
      const extensionScope = selectionReads();
      await signInHandoff({ config, signIn: extensionScope.signIn, methods: methods() }, null)(
        request('/authorize?client_id=extension&org=org-1', { cookie: COOKIE }),
        pending({
          client: {
            kind: 'first_party',
            redirectKind: 'loopback',
            clientClass: 'desktop',
            clientId: KILO_EXTENSION_CLIENT_ID,
            name: 'Kilo Extension',
          },
          orgHint: ORG_ID,
          scopes: ['openid', scope],
        })
      );
      expect(extensionScope.selections).toEqual([{ organizationId: ORG_ID, requireSso: true }]);
    }

    const web = selectionReads();
    await signInHandoff({ config, signIn: web.signIn, methods: methods() }, null)(
      request('/authorize?client_id=kilo-web&org=org-1', { cookie: COOKIE }),
      pending({
        client: { kind: 'confidential_web', clientId: 'kilo-web', name: 'Kilo Web' },
        redirectUri: 'https://app.kilo.ai/api/auth/uts/callback',
        orgHint: ORG_ID,
        scopes: ['openid'],
      })
    );
    expect(web.selections).toEqual([undefined]);
  });
});

describe('CLI organization hand-off reuse', () => {
  const cliPending = pending({
    client: {
      kind: 'first_party',
      redirectKind: 'loopback',
      clientClass: 'desktop',
      clientId: 'kilo-cli',
      name: 'Kilo CLI',
    },
    orgHint: ORG_ID,
    scopes: [KILO_API_UTS_SCOPES.permissionPolicyRead],
    audiences: ['kilo-api'],
  });
  const path = `/authorize?${new URLSearchParams({
    client_id: 'kilo-cli',
    org: ORG_ID,
    scope: KILO_API_UTS_SCOPES.permissionPolicyRead,
    state: 'cli-state',
  }).toString()}`;

  function fixture(preflight: CliOrgPreflight) {
    const records: { op: string; scopeDepth: number }[] = [];
    const startInputs: StartFlowInput[] = [];
    let scopeDepth = 0;
    let scopeCalls = 0;
    const signIn: SignInAccess = work =>
      work({
        cliOrgPreflight: async () => {
          records.push({ op: 'preflight', scopeDepth });
          return preflight;
        },
      } as unknown as SignInStore);
    const providerStore = {
      startFlow: async (input: StartFlowInput) => {
        records.push({ op: 'startFlow', scopeDepth });
        startInputs.push(input);
        return { outcome: 'started' as const, workosConnectionId: 'conn_target' };
      },
    } as unknown as ProviderSignInStore;
    const deps: SignInDeps = {
      config,
      signIn,
      methods: methods(work => work(providerStore)),
      withStoreScope: async work => {
        scopeCalls++;
        scopeDepth++;
        try {
          return await work();
        } finally {
          scopeDepth--;
        }
      },
    };
    return { deps, records, startInputs, scopeCalls: () => scopeCalls };
  }

  it('reads the confirmation body before opening the reuse scope', async () => {
    const f = fixture({ kind: 'needs_sso', session, activation: ACTIVATION });
    const order: string[] = [];
    const handoff = signInHandoff(f.deps, null);
    const rendered = await handoff(request(path, { cookie: COOKIE }), cliPending);
    if (rendered.status !== 'interaction') throw new Error('expected the SSO confirmation card');
    const confirmation = /name="confirmation" value="([^"]+)"/.exec(
      await rendered.response.text()
    )?.[1];
    if (confirmation === undefined) throw new Error('missing confirmation binding');

    const encoded = new TextEncoder().encode(new URLSearchParams({ confirmation }).toString());
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        order.push('body');
        controller.enqueue(encoded);
        controller.close();
      },
    });
    const deps: SignInDeps = {
      ...f.deps,
      withStoreScope: async work => {
        order.push('scope');
        return await work();
      },
    };
    const post = new Request(new URL(path, config.endpoints.issuer), {
      method: 'POST',
      headers: {
        Cookie: COOKIE,
        Origin: config.endpoints.issuer,
        'CF-Connecting-IP': '203.0.113.10',
      },
      body,
      duplex: 'half',
    } as RequestInit);

    const started = await signInHandoff(deps, null)(post, cliPending);

    expect(started.status).toBe('interaction');
    expect(order).toEqual(['body', 'scope']);
  });

  it('shares one reuse scope and omits an absent preflight authority', async () => {
    const f = fixture({ kind: 'needs_sso', session, activation: ACTIVATION });
    const handoff = signInHandoff(f.deps, null);
    const rendered = await handoff(request(path, { cookie: COOKIE }), cliPending);
    if (rendered.status !== 'interaction') throw new Error('expected the SSO confirmation card');
    const confirmation = /name="confirmation" value="([^"]+)"/.exec(
      await rendered.response.text()
    )?.[1];
    if (confirmation === undefined) throw new Error('missing confirmation binding');

    f.records.length = 0;
    const before = f.scopeCalls();
    const started = await handoff(
      request(path, {
        method: 'POST',
        cookie: COOKIE,
        body: new URLSearchParams({ confirmation }).toString(),
      }),
      cliPending
    );

    expect(started.status).toBe('interaction');
    expect(f.scopeCalls() - before).toBe(1);
    expect(f.records.filter(record => record.op === 'preflight')).toMatchObject([
      { op: 'preflight', scopeDepth: 1 },
    ]);
    expect(f.records.filter(record => record.op === 'startFlow')).toMatchObject([
      { op: 'startFlow', scopeDepth: 1 },
    ]);
    expect(f.startInputs).toHaveLength(1);
    expect(f.startInputs[0]).toMatchObject({
      intent: {
        kind: 'sign_in',
        cliOrgSso: { orgId: ORG_ID, sessionId: SESSION_ID, activation: ACTIVATION },
      },
    });
    expect(f.startInputs[0]?.cliAuthority).toBeUndefined();
  });

  it('forwards a preflight authority when the preflight carries one', async () => {
    const preflight: CliOrgPreflight = {
      kind: 'needs_sso',
      session,
      activation: ACTIVATION,
      authority: {
        kind: 'member',
        organization: {
          id: ORG_ID,
          name: 'Acme',
          role: 'member',
          ssoEnforcement: 'required',
        },
        sso: {
          kind: 'ok',
          appOrganizationId: ORG_ID,
          orgName: 'Acme',
          workosOrganizationId: 'org_workos',
          workosConnectionIds: ['conn_sso'],
          workosConnectionId: 'conn_sso',
          verifiedDomains: ['acme.example'],
          enforcement: 'required',
        },
      },
    };
    const withAuthority = fixture(preflight);
    const handoff = signInHandoff(withAuthority.deps, null);
    const rendered = await handoff(request(path, { cookie: COOKIE }), cliPending);
    if (rendered.status !== 'interaction') throw new Error('expected the SSO confirmation card');
    const confirmation = /name="confirmation" value="([^"]+)"/.exec(
      await rendered.response.text()
    )?.[1];
    if (confirmation === undefined) throw new Error('missing confirmation binding');

    await handoff(
      request(path, {
        method: 'POST',
        cookie: COOKIE,
        body: new URLSearchParams({ confirmation }).toString(),
      }),
      cliPending
    );

    expect(withAuthority.startInputs).toHaveLength(1);
    expect(withAuthority.startInputs[0]?.cliAuthority).toEqual(preflight.authority);
  });
});

describe('provider sign-in CLI authority reuse', () => {
  function fakeStore() {
    let drizzleCalls = 0;
    let txCalls = 0;
    const tx = {};
    const db = {
      select() {
        const query = {
          from() {
            return query;
          },
          where() {
            return Promise.resolve([{ accountId: 'acct-1', connection: null }]);
          },
        };
        return query;
      },
    };
    const store = {
      drizzle: async (work: (db: unknown) => Promise<unknown>) => {
        drizzleCalls++;
        return await work(db);
      },
      transaction: async (work: (tx: unknown) => Promise<unknown>) => {
        txCalls++;
        return await work(tx);
      },
    } as unknown as IdentityStore;
    return { store, drizzleCalls: () => drizzleCalls, txCalls: () => txCalls, tx };
  }

  function input(cliAuthority?: OrgAuthorityAnswer | null): StartFlowInput {
    return {
      environment: 'development',
      stateHash: new Uint8Array(32).fill(1),
      binderHash: new Uint8Array(32).fill(2),
      provider: 'workos',
      intent: {
        kind: 'sign_in',
        cliOrgSso: {
          sessionId: SESSION_ID,
          orgId: ORG_ID,
          activation: ACTIVATION,
          sessionTokenHash: new Uint8Array(32).fill(3),
        },
      },
      ssoDomain: null,
      ssoConnectionId: null,
      ssoConfirmed: null,
      returnTo: `/authorize?client_id=kilo-cli&org=${ORG_ID}`,
      ...(cliAuthority === undefined ? {} : { cliAuthority }),
    };
  }

  it('skips the session target query and live authority reads when the preflight authority is supplied', async () => {
    const { store, drizzleCalls, txCalls, tx } = fakeStore();
    const orgs = vi.fn<OrgsDirectory>();
    const sso = vi.fn<SsoAuthority>();
    const authority: OrgAuthorityAnswer = {
      kind: 'member',
      organization: {
        id: ORG_ID,
        name: 'Acme',
        role: 'member',
        ssoEnforcement: 'required',
      },
      sso: {
        kind: 'ok',
        appOrganizationId: ORG_ID,
        orgName: 'Acme',
        workosOrganizationId: 'org_workos',
        workosConnectionIds: ['conn_sso'],
        workosConnectionId: 'conn_sso',
        verifiedDomains: ['acme.example'],
        enforcement: 'required',
      },
    };
    flowStartSpy.mockResolvedValue({ outcome: 'started', workosConnectionId: 'conn_1' });
    const provider = identityStoreProviderSignIn(store, sso, { freshSso: sso, orgs });

    const result = await provider.startFlow(input(authority));

    expect(result).toEqual({ outcome: 'started', workosConnectionId: 'conn_1' });
    expect(drizzleCalls()).toBe(0);
    expect(orgs).not.toHaveBeenCalled();
    expect(sso).not.toHaveBeenCalled();
    expect(txCalls()).toBe(1);
    expect(flowStartSpy).toHaveBeenCalledWith(tx, expect.anything(), null, authority);
  });

  it('resolves the authority live when the preflight does not carry one', async () => {
    const { store, drizzleCalls } = fakeStore();
    const organization = {
      id: ORG_ID,
      name: 'Acme',
      role: 'member' as const,
      ssoEnforcement: 'off' as const,
    };
    const orgs = vi.fn<OrgsDirectory>(async () => ({
      outcome: 'ok',
      organizations: [organization],
    }));
    const sso = vi.fn<SsoAuthority>();
    flowStartSpy.mockResolvedValue({ outcome: 'started', workosConnectionId: 'conn_1' });
    const provider = identityStoreProviderSignIn(store, null, { freshSso: sso, orgs });

    const result = await provider.startFlow(input());

    expect(result).toEqual({ outcome: 'started', workosConnectionId: 'conn_1' });
    expect(drizzleCalls()).toBe(1);
    expect(orgs).toHaveBeenCalledWith({ appUserId: 'acct-1', appOrganizationId: ORG_ID });
    expect(flowStartSpy).toHaveBeenCalledWith(expect.anything(), expect.anything(), null, {
      kind: 'member',
      organization,
      sso: { kind: 'not_checked' },
    });
  });
});

describe('IdP confirmation authority reuse', () => {
  const CONNECTION = 'conn_idp_target';
  const WORKOS_ORGANIZATION = 'org_workos';
  const DOMAIN = 'corp.example';
  const authority: OrgAuthority = {
    kind: 'ok',
    appOrganizationId: ORG_ID,
    orgName: 'Acme',
    workosOrganizationId: WORKOS_ORGANIZATION,
    workosConnectionIds: [CONNECTION],
    workosConnectionId: CONNECTION,
    verifiedDomains: [DOMAIN],
    enforcement: 'required',
  };
  const ssoResponse: UtsSsoResolveResponse = {
    outcome: 'ok',
    appOrganizationId: ORG_ID,
    orgName: 'Acme',
    workosOrganizationId: WORKOS_ORGANIZATION,
    workosConnectionIds: [CONNECTION],
    workosConnectionId: CONNECTION,
    verifiedDomains: [DOMAIN],
    enforcement: 'required',
  };

  function fakeStore() {
    const tx = {};
    const store = {
      drizzle: async () => {
        throw new Error('unexpected drizzle read');
      },
      transaction: async (work: (tx: unknown) => Promise<unknown>) => await work(tx),
    } as unknown as IdentityStore;
    return { store, tx };
  }

  const idpPending: PendingAuthorization = {
    client: { kind: 'confidential_web', clientId: 'kilo-web', name: 'Kilo' },
    redirectUri: 'https://example.test/api/auth/uts/callback',
    scopes: ['openid'],
    audiences: ['kilo-api'],
    orgHint: null,
    ssoConnectionId: CONNECTION,
  };

  it('reuses the confirmation POST authority instead of reading it a second time', async () => {
    const { store, tx } = fakeStore();
    const sso = vi.fn<SsoAuthority>(async () => ssoResponse);
    flowStartSpy.mockResolvedValue({ outcome: 'started', workosConnectionId: CONNECTION });
    const providerStore = identityStoreProviderSignIn(store, null, { freshSso: sso });
    const methods: SignInMethods = {
      config,
      settings,
      store: work => work(providerStore),
      email: { status: 'off' },
      ssoAuthorityOf: connectionId => ssoAuthorityForConnection(sso, connectionId),
    };
    const handoff = signInHandoff(
      { config, signIn: work => work({} as SignInStore), methods },
      null
    );
    const url = new URL(
      `/authorize?${new URLSearchParams({
        client_id: 'kilo-web',
        redirect_uri: 'https://example.test/api/auth/uts/callback',
        connection_id: CONNECTION,
      }).toString()}`,
      config.endpoints.issuer
    );
    const binding = await idpConfirmationBinding(
      {
        connectionId: CONNECTION,
        sessionId: 'anonymous',
        organizationId: WORKOS_ORGANIZATION,
        domains: [DOMAIN],
      },
      new Request(url)
    );
    const post = new Request(url, {
      method: 'POST',
      headers: {
        Origin: config.endpoints.issuer,
        'Content-Type': 'application/x-www-form-urlencoded',
        'CF-Connecting-IP': '203.0.113.50',
      },
      body: new URLSearchParams({ confirmation: binding }).toString(),
    });

    const result = await handoff(post, idpPending);

    expect(result.status).toBe('interaction');
    expect(sso).toHaveBeenCalledTimes(1);
    expect(flowStartSpy).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        provider: 'workos',
        ssoConnectionId: CONNECTION,
        ssoConfirmed: { organizationId: WORKOS_ORGANIZATION, domains: [DOMAIN] },
        ssoAuthority: authority,
      }),
      authority,
      null
    );
  });

  it('resolves the connection authority live when a start does not supply one', async () => {
    const { store, tx } = fakeStore();
    const sso = vi.fn<SsoAuthority>(async () => ssoResponse);
    flowStartSpy.mockResolvedValue({ outcome: 'started', workosConnectionId: CONNECTION });
    const provider = identityStoreProviderSignIn(store, null, { freshSso: sso });

    const result = await provider.startFlow({
      environment: 'development',
      stateHash: new Uint8Array(32).fill(1),
      binderHash: new Uint8Array(32).fill(2),
      provider: 'workos',
      intent: { kind: 'sign_in' },
      ssoDomain: null,
      ssoConnectionId: CONNECTION,
      ssoConfirmed: null,
      returnTo: `/authorize?client_id=kilo-web&connection_id=${CONNECTION}`,
    });

    expect(result).toEqual({ outcome: 'started', workosConnectionId: CONNECTION });
    expect(sso).toHaveBeenCalledTimes(1);
    expect(flowStartSpy).toHaveBeenCalledWith(tx, expect.anything(), authority, null);
  });
});
