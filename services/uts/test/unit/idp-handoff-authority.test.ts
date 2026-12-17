import { describe, expect, it } from 'vitest';
import { UTS_ENDPOINTS } from '@kilocode/uts-contracts';
import { readConfig } from '../../src/env';
import type { IdentityStore } from '../../src/db/client';
import type { PendingAuthorization } from '../../src/oauth/authorize';
import type { SignInDeps } from '../../src/signin/deps';
import type { SignInMethods } from '../../src/signin/flows';
import { signInHandoff } from '../../src/signin/handoff';
import { readSignInConfig } from '../../src/signin/providers/config';
import { ssoConnectionCardOf } from '../../src/signin/providers/flow-store';
import {
  identityStoreProviderSignIn,
  type ProviderSignInStore,
  type StartFlowInput,
} from '../../src/signin/providers/store';
import type { OrgAuthority, SsoAuthority } from '../../src/sso-authority/ports';
import { signInInput } from '../secrets-support';

const CONNECTION = 'conn_01E4ZCR3C56J083X43JQXF3JK5';
const DOMAIN = 'corp.example';
const APP_ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const config = readConfig({
  UTS_ENVIRONMENT: 'production',
  DO_JURISDICTION: 'eu',
  PAT_LOOKUP_CONNECTIONS: '5',
  WEBAUTHN_RP_ID: 'kiloapps.io',
  WEBAUTHN_ORIGINS: UTS_ENDPOINTS.production.issuer,
} as never);
const settings = readSignInConfig(
  signInInput({
    SIGNIN_WORKOS_CLIENT_ID: 'client_workos',
    SIGNIN_WORKOS_API_KEY: 'sk_test',
  }),
  config
);
const ISSUER = config.endpoints.issuer;
const REDIRECT_URI = `${ISSUER}/api/auth/uts/callback`;

const authority: Extract<OrgAuthority, { kind: 'ok' }> = {
  kind: 'ok',
  appOrganizationId: APP_ORG,
  orgName: 'Example',
  workosOrganizationId: 'org_1',
  workosConnectionIds: [CONNECTION],
  workosConnectionId: CONNECTION,
  verifiedDomains: [DOMAIN],
  enforcement: 'required',
};

const changedAuthority: Extract<OrgAuthority, { kind: 'ok' }> = {
  ...authority,
  workosOrganizationId: 'org_2',
  verifiedDomains: ['new.example'],
};

const pending: PendingAuthorization = {
  client: { kind: 'confidential_web', clientId: 'kilo-web', name: 'Kilo' },
  redirectUri: REDIRECT_URI,
  scopes: [],
  audiences: [],
  orgHint: null,
  ssoConnectionId: CONNECTION,
};

function authorizeUrl(): string {
  return `${ISSUER}/authorize?${new URLSearchParams({
    client_id: 'kilo-web',
    redirect_uri: REDIRECT_URI,
    connection_id: CONNECTION,
  }).toString()}`;
}

function getRequest(ip: string): Request {
  return new Request(authorizeUrl(), { headers: { 'CF-Connecting-IP': ip } });
}

function postRequest(ip: string, binding: string): Request {
  return new Request(authorizeUrl(), {
    method: 'POST',
    headers: {
      Origin: ISSUER,
      'Content-Type': 'application/x-www-form-urlencoded',
      'CF-Connecting-IP': ip,
    },
    body: new URLSearchParams({ confirmation: binding }).toString(),
  });
}

function handoffWith(ssoAuthorityOf: (connectionId: string) => Promise<OrgAuthority | null>): {
  handoff: ReturnType<typeof signInHandoff>;
  starts: StartFlowInput[];
} {
  const starts: StartFlowInput[] = [];
  const store: Partial<ProviderSignInStore> = {
    startFlow: async input => {
      starts.push(input);
      return { outcome: 'started', workosConnectionId: CONNECTION };
    },
  };
  const methods: SignInMethods = {
    config,
    settings,
    store: work => work(store as ProviderSignInStore),
    email: { status: 'off' },
    ssoAuthorityOf,
  };
  const deps: SignInDeps = {
    config,
    signIn: async () => {
      throw new Error('unexpected session read');
    },
    methods,
  };
  return { handoff: signInHandoff(deps, null), starts };
}

describe('IdP-initiated SSO handoff authority', () => {
  it('reuses the single live authority read on a valid confirmation POST', async () => {
    let reads = 0;
    const { handoff, starts } = handoffWith(async () => {
      reads += 1;
      return authority;
    });
    const shown = await handoff(getRequest('203.0.113.10'), pending);
    if (shown.status !== 'interaction') throw new Error('expected the confirmation card');
    const html = await shown.response.text();
    const binding = /name="confirmation" value="([^"]+)"/.exec(html)?.[1];
    if (binding === undefined) throw new Error('expected a confirmation binding');

    reads = 0;
    const started = await handoff(postRequest('203.0.113.10', binding), pending);
    expect(started.status).toBe('interaction');
    if (started.status === 'interaction') expect(started.response.status).toBe(200);
    expect(reads).toBe(1);
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({
      provider: 'workos',
      ssoConnectionId: CONNECTION,
      ssoAuthority: authority,
      ssoConfirmed: { organizationId: 'org_1', domains: [DOMAIN] },
    });
  });

  it('re-renders the fresh card when authority changes between the GET and the POST', async () => {
    let current = authority;
    let reads = 0;
    const { handoff, starts } = handoffWith(async () => {
      reads += 1;
      return current;
    });
    const shown = await handoff(getRequest('203.0.113.11'), pending);
    if (shown.status !== 'interaction') throw new Error('expected the confirmation card');
    const html = await shown.response.text();
    const binding = /name="confirmation" value="([^"]+)"/.exec(html)?.[1];
    if (binding === undefined) throw new Error('expected a confirmation binding');

    current = changedAuthority;
    reads = 0;
    const result = await handoff(postRequest('203.0.113.11', binding), pending);
    if (result.status !== 'interaction') throw new Error('expected the fresh card');
    expect(result.response.status).toBe(200);
    const fresh = await result.response.text();
    expect(fresh).toContain('Continue with new.example SSO');
    expect(fresh).not.toContain(`Continue with ${DOMAIN} SSO`);
    expect(reads).toBe(1);
    expect(starts).toEqual([]);
  });

  const fallbackCases: [string, OrgAuthority | null][] = [
    ['absent', { kind: 'absent' }],
    ['null', null],
    ['unserved connection', { ...authority, workosConnectionIds: ['conn_other'] }],
    ['no verified domains', { ...authority, verifiedDomains: [] }],
  ];
  it.each(fallbackCases)(
    'answers the ordinary page for a %s authority',
    async (label, resultAuthority) => {
      const { handoff, starts } = handoffWith(async () => resultAuthority);
      const result = await handoff(getRequest(`203.0.113.${20 + label.length}`), pending);
      if (result.status !== 'interaction') throw new Error('expected the sign-in page');
      expect(result.response.status).toBe(200);
      const html = await result.response.text();
      expect(html).toContain('Sign in');
      expect(html).not.toContain('connection_id');
      expect(starts).toEqual([]);
    }
  );

  it('retains the exact card shape from the pure helper', () => {
    expect(ssoConnectionCardOf(authority, CONNECTION)).toEqual({
      connectionId: CONNECTION,
      organizationId: 'org_1',
      domains: [DOMAIN],
      appOrganizationId: APP_ORG,
    });
    expect(ssoConnectionCardOf({ kind: 'absent' }, CONNECTION)).toBeUndefined();
  });

  it('falls back to a live authority read when startFlow omits ssoAuthority', async () => {
    let rpcCalls = 0;
    const sso: SsoAuthority = async () => {
      rpcCalls += 1;
      return {
        outcome: 'ok',
        appOrganizationId: APP_ORG,
        orgName: 'Example',
        workosOrganizationId: 'org_1',
        workosConnectionIds: [CONNECTION],
        workosConnectionId: CONNECTION,
        verifiedDomains: [DOMAIN],
        enforcement: 'required',
      };
    };
    const store = {
      transaction: async <Result>(work: (tx: unknown) => Promise<Result>): Promise<Result> =>
        work({ execute: async () => ({ rows: [] }) }),
    } as unknown as IdentityStore;
    const providerStore = identityStoreProviderSignIn(store, sso);
    const base: StartFlowInput = {
      environment: config.environment,
      stateHash: new Uint8Array(32).fill(1),
      binderHash: new Uint8Array(32).fill(2),
      provider: 'workos',
      intent: { kind: 'sign_in' },
      ssoDomain: null,
      ssoConnectionId: CONNECTION,
      ssoConfirmed: null,
      returnTo: '/authorize?client_id=kilo-web',
    };

    expect((await providerStore.startFlow(base)).outcome).toBe('started');
    expect(rpcCalls).toBe(1);

    rpcCalls = 0;
    expect((await providerStore.startFlow({ ...base, ssoAuthority: authority })).outcome).toBe(
      'started'
    );
    expect(rpcCalls).toBe(0);
  });
});
