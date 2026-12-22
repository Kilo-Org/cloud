import {
  KILO_GATEWAY_INFERENCE_SCOPE,
  UTS_ACCESS_TOKEN_TYPE_URN,
  UTS_GRANT_TYPES,
  UTS_ID_TOKEN_TYPE_URN,
  UTS_REFRESH_TOKEN_TYPE_URN,
  firstPartyClient,
} from '@kilocode/uts-contracts';
import { describe, expect, it } from 'vitest';
import type { ExchangeCodeInput, IssueCodeInput } from '../../src/grants/store';
import type { AuthorizationHandoff } from '../../src/oauth/authorize';
import { verifyDpopProof } from '../../src/oauth/dpop';
import { s256Challenge } from '../../src/oauth/pkce';
import { handleOAuthRequest, type OAuthDeps } from '../../src/oauth/routes';
import { handleDeviceAuthorization } from '../../src/signin/device/authorization';
import { randomCredential } from '../../src/token/credentials';
import {
  TOKEN_URL,
  dpopKey,
  dpopProof,
  errorOf,
  fakeGrants,
  formRequest,
  minted,
  oauthDeps,
  testScopes,
  unexpectedStore,
} from './oauth-support';
import { fakeSignIn } from './signin-support';
import { config, noSignInMethods } from './test-env';

const THIRD_PARTY = 'https://client.example.com/oauth/metadata.json';
const VERIFIER = 'verifier-of-at-least-43-unreserved-characters-for-pkce';
const CONSENT_ID = crypto.randomUUID();

const MOBILE_REDIRECT = 'com.kilocode.kiloapp:/oauth/callback';

/** An `/authorize` GET URL; a field given as a list repeats. */
const authorizeUrl = (fields: Record<string, string | string[]>): string => {
  const url = new URL(`${config.endpoints.issuer}/authorize`);
  for (const [name, value] of Object.entries(fields)) {
    for (const item of Array.isArray(value) ? value : [value]) url.searchParams.append(name, item);
  }
  return url.toString();
};

const locationOf = (response: Response): URL => {
  expect(response.status).toBe(302);
  return new URL(response.headers.get('Location') ?? '');
};

const call = async (request: Request, deps: OAuthDeps): Promise<Response> => {
  const response = await handleOAuthRequest(request, new URL(request.url).pathname, deps);
  if (response === null) throw new Error(`route not served: ${request.url}`);
  return response;
};

const approveThirdParty: AuthorizationHandoff = async () => ({
  status: 'approved',
  approval: {
    clientKind: 'third_party',
    accountId: 'oauth/runtime-user',
    browserSessionId: null,
    authTime: new Date(Date.now() - 30_000),
    amr: ['passkey'],
    orgId: null,
    consentId: CONSENT_ID,
  },
});

const approveFirstParty: AuthorizationHandoff = async () => ({
  status: 'approved',
  approval: {
    clientKind: 'first_party',
    accountId: 'oauth/runtime-user',
    browserSessionId: null,
    authTime: new Date(Date.now() - 30_000),
    amr: ['passkey'],
    orgId: null,
  },
});

describe('OAuth 2.1 standards compliance', () => {
  it('supports POST /authorize with form-urlencoded body and presents it as GET to handoff', async () => {
    const challenge = await s256Challenge(VERIFIER);
    const grants = fakeGrants({ issueCode: async () => ({ outcome: 'issued', orgRole: null }) });
    let seenMethod: string | null = null;
    let seenClientId: string | null = null;
    const response = await call(
      formRequest('/authorize', {
        client_id: THIRD_PARTY,
        redirect_uri: 'https://client.example.com/callback',
        response_type: 'code',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        scope: 'gateway:models.read',
        state: 'post-state-1',
      }),
      oauthDeps(grants.access, {
        clients: async clientId => ({
          kind: 'client',
          client: {
            clientId,
            name: 'Example',
            redirectUris: ['https://client.example.com/callback'],
            authorizationCode: true,
            deviceGrant: false,
          },
        }),
        handoff: async request => {
          seenMethod = request.method;
          seenClientId = new URL(request.url).searchParams.get('client_id');
          return approveThirdParty(request, {} as never);
        },
      })
    );
    expect(seenMethod).toBe('GET');
    expect(seenClientId).toBe(THIRD_PARTY);
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get('Location') ?? '');
    expect(location.origin).toBe('https://client.example.com');
    expect(location.searchParams.get('code')).not.toBeNull();
    expect(location.searchParams.get('state')).toBe('post-state-1');
    expect(location.searchParams.get('iss')).toBe(config.endpoints.issuer);

    const wrongType = await call(
      new Request(`${config.endpoints.issuer}/authorize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_id: THIRD_PARTY }),
      }),
      oauthDeps(fakeGrants().access)
    );
    expect(wrongType.status).toBe(400);
    expect(await errorOf(wrongType)).toBe('invalid_request');
  });

  it('matches ephemeral loopback ports for CIMD clients and renders a no-referrer bounce page on POST to [::1]', async () => {
    const challenge = await s256Challenge(VERIFIER);
    const grants = fakeGrants({ issueCode: async () => ({ outcome: 'issued', orgRole: null }) });
    const cimdClients = async (clientId: string) => ({
      kind: 'client' as const,
      client: {
        clientId,
        name: 'Loopback MCP',
        redirectUris: ['http://127.0.0.1/callback', 'http://[::1]/callback'],
        authorizationCode: true,
        deviceGrant: false,
      },
    });

    // IPv4 ephemeral port matches registered http://127.0.0.1/callback.
    const ipv4 = new URL(`${config.endpoints.issuer}/authorize`);
    ipv4.search = new URLSearchParams({
      client_id: THIRD_PARTY,
      redirect_uri: 'http://127.0.0.1:54321/callback',
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      scope: 'gateway:models.read',
      state: 'loopback-v4',
    }).toString();
    const v4Resp = await call(
      new Request(ipv4),
      oauthDeps(grants.access, { clients: cimdClients, handoff: approveThirdParty })
    );
    expect(v4Resp.status).toBe(302);
    expect(new URL(v4Resp.headers.get('Location') ?? '').origin).toBe('http://127.0.0.1:54321');

    // IPv6 POST confirmation returns a no-referrer, no-store bounce page instead of 302.
    const ipv6 = new URL(`${config.endpoints.issuer}/authorize`);
    ipv6.search = new URLSearchParams({
      client_id: THIRD_PARTY,
      redirect_uri: 'http://[::1]:54321/callback',
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      scope: 'gateway:models.read',
      state: 'loopback-v6',
    }).toString();
    const v6Post = await call(
      new Request(ipv6, { method: 'POST' }),
      oauthDeps(grants.access, { clients: cimdClients, handoff: approveThirdParty })
    );
    expect(v6Post.status).toBe(200);
    expect(v6Post.headers.get('Location')).toBeNull();
    expect(v6Post.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(v6Post.headers.get('Cache-Control')).toBe('no-store');
    expect(v6Post.headers.get('Pragma')).toBe('no-cache');
    expect(v6Post.headers.get('Content-Security-Policy')).toContain("form-action 'none'");
    const html = await v6Post.text();
    expect(html).toContain('http-equiv="refresh"');
    expect(html).toContain('http://[::1]:54321/callback?');
    expect(html).toContain('state=loopback-v6');
    expect(html).toContain('iss=');

    // Non-http [::1] redirect URIs (https or private-use scheme) keep normal 302 redirects on POST.
    const httpsV6 = new URL(`${config.endpoints.issuer}/authorize`);
    httpsV6.search = new URLSearchParams({
      client_id: THIRD_PARTY,
      redirect_uri: 'https://[::1]/callback',
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      scope: 'gateway:models.read',
      state: 'https-v6',
    }).toString();
    const httpsV6Resp = await call(
      new Request(httpsV6, { method: 'POST' }),
      oauthDeps(grants.access, {
        clients: async clientId => ({
          kind: 'client',
          client: {
            clientId,
            name: 'HTTPS IPv6',
            redirectUris: ['https://[::1]/callback'],
            authorizationCode: true,
            deviceGrant: false,
          },
        }),
        handoff: approveThirdParty,
      })
    );
    expect(httpsV6Resp.status).toBe(302);
    expect(httpsV6Resp.headers.get('Location')).toMatch(/^https:\/\/\[::1\]\/callback\?/);
  });

  it('allows omitting redirect_uri for single-URI CIMD clients at /authorize and /token, but not multi-URI clients', async () => {
    const challenge = await s256Challenge(VERIFIER);
    const grants = fakeGrants({
      issueCode: async () => ({ outcome: 'issued', orgRole: null }),
      exchangeCode: async () => ({
        outcome: 'issued',
        ...minted({ scopes: ['gateway:models.read'] }),
        refreshExpiresAt: new Date(Date.now() + 600_000),
      }),
    });
    const soleRedirect = 'https://single.example.com/callback';
    const singleUrl = new URL(`${config.endpoints.issuer}/authorize`);
    singleUrl.search = new URLSearchParams({
      client_id: THIRD_PARTY,
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      scope: 'gateway:models.read',
      state: 'single-uri',
    }).toString();

    const singleResp = await call(
      new Request(singleUrl),
      oauthDeps(grants.access, {
        clients: async clientId => ({
          kind: 'client',
          client: {
            clientId,
            name: 'Single URI',
            redirectUris: [soleRedirect],
            authorizationCode: true,
            deviceGrant: false,
          },
        }),
        handoff: approveThirdParty,
      })
    );
    expect(singleResp.status).toBe(302);
    expect(new URL(singleResp.headers.get('Location') ?? '').origin).toBe(
      'https://single.example.com'
    );
    expect((grants.calls[0].input as IssueCodeInput).redirectUri).toBe(soleRedirect);

    // Multi-URI CIMD client must supply redirect_uri.
    const multiResp = await call(
      new Request(singleUrl),
      oauthDeps(fakeGrants().access, {
        clients: async clientId => ({
          kind: 'client',
          client: {
            clientId,
            name: 'Multi URI',
            redirectUris: [soleRedirect, 'https://single.example.com/other'],
            authorizationCode: true,
            deviceGrant: false,
          },
        }),
        handoff: approveThirdParty,
      })
    );
    expect(multiResp.status).toBe(400);
    expect(await errorOf(multiResp)).toBe('invalid_request');

    // Token exchange passes redirectUri: null to the store when omitted by a third-party client.
    const tokenResp = await call(
      formRequest('/token', {
        grant_type: UTS_GRANT_TYPES.authorizationCode,
        client_id: THIRD_PARTY,
        code: randomCredential(),
        code_verifier: VERIFIER,
      }),
      oauthDeps(grants.access, {
        sign: async (_grantId, claims) => ({
          status: 'signed',
          tokens: claims.map(() => 'signed-access-token'),
        }),
      })
    );
    expect(tokenResp.status).toBe(200);
    expect((grants.calls[1].input as ExchangeCodeInput).redirectUri).toBeNull();
  });

  it('rejects DPoP proofs whose htu contains a query or fragment per RFC 9449 section 4.3', async () => {
    const key = await dpopKey();
    const now = Math.floor(Date.now() / 1000);
    const withQuery = new Request(TOKEN_URL, {
      method: 'POST',
      headers: { DPoP: await dpopProof(key, `${TOKEN_URL}?extra=1`) },
    });
    expect(await verifyDpopProof(withQuery, 'POST', TOKEN_URL, now)).toEqual({
      status: 'invalid',
      reason: 'htu',
    });

    const withFragment = new Request(TOKEN_URL, {
      method: 'POST',
      headers: { DPoP: await dpopProof(key, `${TOKEN_URL}#frag`) },
    });
    expect(await verifyDpopProof(withFragment, 'POST', TOKEN_URL, now)).toEqual({
      status: 'invalid',
      reason: 'htu',
    });
  });

  it('validates RFC 8707 resource parameters on POST /device_authorization', async () => {
    const store = fakeSignIn({
      createDeviceCode: async () => ({
        outcome: 'created',
        expiresAt: new Date(Date.now() + 600_000),
        interval: 5,
      }),
    });
    const deviceDeps = {
      config,
      signIn: store.deps.signIn,
      methods: noSignInMethods,
      userCodeSecret: 'A'.repeat(43),
      scopes: testScopes,
      thirdParty: {
        clients: async () => {
          throw new Error('unexpected third-party lookup');
        },
        store: unexpectedStore,
      },
    };
    const badResource = await handleDeviceAuthorization(
      formRequest('/device_authorization', {
        client_id: 'kilo-cli',
        scope: KILO_GATEWAY_INFERENCE_SCOPE,
        resource: 'http://localhost:3000',
      }),
      deviceDeps
    );
    expect(badResource.status).toBe(400);
    expect(await errorOf(badResource)).toBe('invalid_target');

    const capturedInputs: Array<{
      resources?: readonly string[] | null;
      authorizationDetails?: unknown;
    }> = [];
    const capturingDeviceDeps = {
      ...deviceDeps,
      signIn: async <T>(
        fn: (s: {
          createDeviceCode: (input: {
            resources?: readonly string[] | null;
            authorizationDetails?: unknown;
          }) => Promise<{ outcome: 'created'; expiresAt: Date; interval: number }>;
        }) => Promise<T>
      ) =>
        fn({
          createDeviceCode: async input => {
            capturedInputs.push({
              resources: input.resources,
              authorizationDetails: input.authorizationDetails,
            });
            return { outcome: 'created', expiresAt: new Date(Date.now() + 600_000), interval: 5 };
          },
        }),
    };

    const goodResource = await handleDeviceAuthorization(
      formRequest('/device_authorization', {
        client_id: 'kilo-cli',
        scope: KILO_GATEWAY_INFERENCE_SCOPE,
        resource: 'http://localhost:3010',
      }),
      capturingDeviceDeps as never
    );
    expect(goodResource.status).toBe(200);
    expect(capturedInputs.at(-1)).toEqual({
      resources: ['http://localhost:3010'],
      authorizationDetails: undefined,
    });

    // RFC 9396: first-party clients cannot send authorization_details on /device_authorization.
    const firstPartyRar = await handleDeviceAuthorization(
      formRequest('/device_authorization', {
        client_id: 'kilo-cli',
        scope: KILO_GATEWAY_INFERENCE_SCOPE,
        authorization_details: JSON.stringify([{ type: 'kilo_mcp_tool', server: 'github' }]),
      }),
      capturingDeviceDeps as never
    );
    expect(firstPartyRar.status).toBe(400);
    expect(await errorOf(firstPartyRar)).toBe('invalid_authorization_details');

    // RFC 9396 + RFC 8707: third-party device clients persist both resources and authorization_details.
    const thirdPartyClientId = 'https://app.example.com/client.json';
    const thirdPartyDeviceDeps = {
      ...capturingDeviceDeps,
      thirdParty: {
        clients: async () => ({
          kind: 'client' as const,
          client: {
            clientId: thirdPartyClientId,
            name: 'Example App',
            deviceGrant: true,
            redirectUris: [],
            refreshable: true,
          },
        }),
        store: unexpectedStore,
      },
    };
    const badThirdPartyRar = await handleDeviceAuthorization(
      formRequest('/device_authorization', {
        client_id: thirdPartyClientId,
        scope: KILO_GATEWAY_INFERENCE_SCOPE,
        authorization_details: JSON.stringify([{ type: 'unsupported_type' }]),
      }),
      thirdPartyDeviceDeps as never
    );
    expect(badThirdPartyRar.status).toBe(400);
    expect(await errorOf(badThirdPartyRar)).toBe('invalid_authorization_details');

    const goodThirdPartyRar = await handleDeviceAuthorization(
      formRequest('/device_authorization', {
        client_id: thirdPartyClientId,
        scope: KILO_GATEWAY_INFERENCE_SCOPE,
        resource: 'http://localhost:3010',
        authorization_details: JSON.stringify([
          { type: 'kilo_mcp_tool', server: 'github', actions: ['issues.read'] },
        ]),
      }),
      thirdPartyDeviceDeps as never
    );
    expect(goodThirdPartyRar.status).toBe(200);
    expect(capturedInputs.at(-1)).toEqual({
      resources: ['http://localhost:3010'],
      authorizationDetails: [{ type: 'kilo_mcp_tool', server: 'github', actions: ['issues.read'] }],
    });
  });

  it('rejects repeated authorization_details parameters on POST /device_authorization', async () => {
    const store = fakeSignIn();
    const thirdPartyClientId = 'https://app.example.com/client.json';
    const deviceDeps = {
      config,
      signIn: store.deps.signIn,
      methods: noSignInMethods,
      userCodeSecret: 'A'.repeat(43),
      scopes: testScopes,
      thirdParty: {
        clients: async () => ({
          kind: 'client' as const,
          client: {
            clientId: thirdPartyClientId,
            name: 'Example App',
            deviceGrant: true,
            redirectUris: [],
            refreshable: true,
          },
        }),
        store: unexpectedStore,
      },
    };
    const repeated = [
      JSON.stringify([{ type: 'kilo_mcp_tool', server: 'github' }]),
      JSON.stringify([{ type: 'kilo_mcp_tool', server: 'linear' }]),
    ];

    for (const clientId of ['kilo-cli', thirdPartyClientId]) {
      const response = await handleDeviceAuthorization(
        formRequest('/device_authorization', {
          client_id: clientId,
          scope: KILO_GATEWAY_INFERENCE_SCOPE,
          authorization_details: repeated,
        }),
        deviceDeps as never
      );
      expect(response.status).toBe(400);
      expect(await errorOf(response)).toBe('invalid_request');
    }

    expect(store.calls.filter(call => call.method === 'createDeviceCode')).toEqual([]);
  });

  it('validates requested_token_type, resource, and audience on Workload OIDC token exchange', async () => {
    const deps = oauthDeps(fakeGrants().access, {
      workloadOidc: async () => {
        throw new Error('validation should fail before touching the store');
      },
    });
    const base = {
      grant_type: UTS_GRANT_TYPES.tokenExchange,
      subject_token: 'eyJ.eyJ.sig',
      subject_token_type: UTS_ID_TOKEN_TYPE_URN,
      service_account_id: 'bot-sa-00000000-0000-4000-8000-000000000001',
    };

    const badType = await call(
      formRequest('/token', { ...base, requested_token_type: UTS_REFRESH_TOKEN_TYPE_URN }),
      deps
    );
    expect(badType.status).toBe(400);
    expect(await errorOf(badType)).toBe('invalid_request');

    const badResource = await call(
      formRequest('/token', {
        ...base,
        requested_token_type: UTS_ACCESS_TOKEN_TYPE_URN,
        resource: 'http://localhost:3000',
      }),
      deps
    );
    expect(badResource.status).toBe(400);
    expect(await errorOf(badResource)).toBe('invalid_target');

    const badAudience = await call(formRequest('/token', { ...base, audience: 'kilo-api' }), deps);
    expect(badAudience.status).toBe(400);
    expect(await errorOf(badAudience)).toBe('invalid_target');
  });

  it('turns a post-commit signer 503 into 400 invalid_grant for first-party single-use codes', async () => {
    const key = await dpopKey();
    const grants = fakeGrants({
      exchangeCode: async () => ({
        outcome: 'issued',
        ...minted({ scopes: ['gateway:models.read'] }),
        refreshExpiresAt: new Date(Date.now() + 600_000),
      }),
    });
    const response = await call(
      formRequest(
        '/token',
        {
          grant_type: UTS_GRANT_TYPES.authorizationCode,
          client_id: 'kilo-cli',
          code: randomCredential(),
          redirect_uri: 'http://127.0.0.1:4100/callback',
          code_verifier: VERIFIER,
        },
        { DPoP: await dpopProof(key) }
      ),
      oauthDeps(grants.access, {
        handoff: approveFirstParty,
        sign: async () => ({ status: 'unavailable' }),
      })
    );
    expect(response.status).toBe(400);
    expect(await errorOf(response)).toBe('invalid_grant');
  });

  it('sends every authorization redirect with Referrer-Policy no-referrer and accepts loopback port 80', async () => {
    const challenge = await s256Challenge(VERIFIER);
    const jkt = (await dpopKey()).thumbprint.toString('base64url');
    const cli = (redirectUri: string) =>
      authorizeUrl({
        client_id: 'kilo-cli',
        redirect_uri: redirectUri,
        response_type: 'code',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        scope: 'gateway:models.read',
        dpop_jkt: jkt,
        state: 'loopback-80',
      });
    for (const [redirectUri, origin] of [
      ['http://127.0.0.1:80/callback', 'http://127.0.0.1'],
      ['http://[::1]:80/callback', 'http://[::1]'],
    ]) {
      const grants = fakeGrants({ issueCode: async () => ({ outcome: 'issued', orgRole: null }) });
      const response = await call(
        new Request(cli(redirectUri)),
        oauthDeps(grants.access, { handoff: approveFirstParty })
      );
      expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      const location = locationOf(response);
      expect(`${location.origin}${location.pathname}`).toBe(`${origin}/callback`);
      expect(location.searchParams.get('code')).not.toBeNull();
      expect(location.searchParams.get('state')).toBe('loopback-80');
      expect((grants.calls[0].input as IssueCodeInput).redirectUri).toBe(redirectUri);
    }

    // An error redirect carries the same header.
    const plain = new URL(cli('http://127.0.0.1:4100/callback'));
    plain.searchParams.set('code_challenge_method', 'plain');
    const refused = await call(new Request(plain), oauthDeps(fakeGrants().access));
    expect(refused.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(locationOf(refused).searchParams.get('error')).toBe('invalid_request');

    // The port stays explicit, and no other spelling of port 80 passes.
    for (const redirectUri of [
      'http://127.0.0.1/callback',
      'http://127.0.0.1:080/callback',
      'http://[::1]:80/other',
    ]) {
      const response = await call(new Request(cli(redirectUri)), oauthDeps(fakeGrants().access));
      expect(response.status, redirectUri).toBe(400);
      expect(response.headers.get('Location'), redirectUri).toBeNull();
      expect(await errorOf(response), redirectUri).toBe('invalid_request');
    }
  });

  it('reads the form body of POST /authorize beside its query, and refuses a parameter sent in both', async () => {
    const challenge = await s256Challenge(VERIFIER);
    const fields = {
      client_id: THIRD_PARTY,
      redirect_uri: 'https://client.example.com/callback',
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      scope: 'gateway:models.read',
      state: 'post-query-state',
    };
    const clients: OAuthDeps['clients'] = async clientId => ({
      kind: 'client',
      client: {
        clientId,
        name: 'Example',
        redirectUris: ['https://client.example.com/callback'],
        authorizationCode: true,
        deviceGrant: false,
      },
    });
    const grants = fakeGrants({ issueCode: async () => ({ outcome: 'issued', orgRole: null }) });
    let seen = { method: '', url: '' };
    const response = await call(
      formRequest('/authorize?x=1', fields),
      oauthDeps(grants.access, {
        clients,
        handoff: async (request, pending) => {
          seen = { method: request.method, url: request.url };
          return approveThirdParty(request, pending);
        },
      })
    );
    const location = locationOf(response);
    expect(location.searchParams.get('code')).not.toBeNull();
    expect(location.searchParams.get('state')).toBe('post-query-state');
    expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
    // The initiation reaches the hand-off as a GET naming every parameter.
    expect(seen.method).toBe('GET');
    const handedOffParams = new URL(seen.url).searchParams;
    expect(handedOffParams.get('x')).toBe('1');
    expect(handedOffParams.get('client_id')).toBe(THIRD_PARTY);
    expect(handedOffParams.get('state')).toBe('post-query-state');

    // A parameter in both the query and the body repeats.
    for (const name of ['client_id', 'state', 'scope'] as const) {
      let handed = false;
      const repeated = await call(
        formRequest(
          `/authorize?${new URLSearchParams({ [name]: fields[name] }).toString()}`,
          fields
        ),
        oauthDeps(fakeGrants().access, {
          clients,
          handoff: async () => {
            handed = true;
            return { status: 'denied' };
          },
        })
      );
      expect(repeated.status, name).toBe(400);
      expect(repeated.headers.get('Location'), name).toBeNull();
      expect(await errorOf(repeated), name).toBe('invalid_request');
      expect(handed, name).toBe(false);
    }

    // A hand-off page's own submission to the full query stays a POST with its body unread.
    let confirm: { method: string; decision: string | null } | null = null;
    const confirmed = await call(
      formRequest(`/authorize?${new URLSearchParams(fields).toString()}`, { decision: 'deny' }),
      oauthDeps(fakeGrants().access, {
        clients,
        handoff: async request => {
          confirm = {
            method: request.method,
            decision: new URLSearchParams(await request.text()).get('decision'),
          };
          return { status: 'denied' };
        },
      })
    );
    expect(confirm).toEqual({ method: 'POST', decision: 'deny' });
    expect(locationOf(confirmed).searchParams.get('error')).toBe('access_denied');
  });

  it('defaults an omitted redirect_uri to the sole registered URI of kilo-mobile and kilo-web only', async () => {
    const challenge = await s256Challenge(VERIFIER);
    const jkt = (await dpopKey()).thumbprint.toString('base64url');

    const mobileGrants = fakeGrants({
      issueCode: async () => ({ outcome: 'issued', orgRole: null }),
    });
    let mobilePending: string | null = null;
    const mobile = await call(
      new Request(
        authorizeUrl({
          client_id: 'kilo-mobile',
          response_type: 'code',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          scope: 'kilo-api:profile.read',
          dpop_jkt: jkt,
          state: 'mobile-default',
        })
      ),
      oauthDeps(mobileGrants.access, {
        handoff: async (request, pending) => {
          mobilePending = pending.redirectUri;
          return approveFirstParty(request, pending);
        },
      })
    );
    expect(mobilePending).toBe(MOBILE_REDIRECT);
    const mobileLocation = locationOf(mobile);
    expect(mobile.headers.get('Location')).toMatch(/^com\.kilocode\.kiloapp:\/oauth\/callback\?/);
    expect(mobileLocation.searchParams.get('code')).not.toBeNull();
    expect(mobileLocation.searchParams.get('state')).toBe('mobile-default');
    expect((mobileGrants.calls[0].input as IssueCodeInput).redirectUri).toBe(MOBILE_REDIRECT);

    const web = firstPartyClient('kilo-web');
    if (web?.kind !== 'confidential_web') throw new Error('kilo-web is confidential');
    const [webRedirect] = web.redirectUris[config.environment];
    const webGrants = fakeGrants({ issueCode: async () => ({ outcome: 'issued', orgRole: null }) });
    const webDeps = oauthDeps(webGrants.access, {
      handoff: async () => ({
        status: 'approved',
        approval: {
          clientKind: 'first_party',
          accountId: 'oauth/runtime-user',
          browserSessionId: 'session-1',
          authTime: new Date(Date.now() - 30_000),
          amr: ['passkey'],
          orgId: null,
        },
      }),
    });
    webDeps.web = { ...webDeps.web, keys: async () => ({ status: 'ready', keys: new Map() }) };
    const webResponse = await call(
      new Request(
        authorizeUrl({
          client_id: 'kilo-web',
          response_type: 'code',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          scope: 'uts:browser-session.read',
          state: 'web-default',
        })
      ),
      webDeps
    );
    const webLocation = locationOf(webResponse);
    expect(`${webLocation.origin}${webLocation.pathname}`).toBe(webRedirect);
    expect(webLocation.searchParams.get('code')).not.toBeNull();
    expect(webLocation.searchParams.get('state')).toBe('web-default');
    expect((webGrants.calls[0].input as IssueCodeInput).redirectUri).toBe(webRedirect);

    // A loopback client names its port, so its redirect_uri stays required.
    const cli = await call(
      new Request(
        authorizeUrl({
          client_id: 'kilo-cli',
          response_type: 'code',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          scope: 'gateway:models.read',
          dpop_jkt: jkt,
        })
      ),
      oauthDeps(fakeGrants().access)
    );
    expect(cli.status).toBe(400);
    expect(cli.headers.get('Location')).toBeNull();
    expect(await errorOf(cli)).toBe('invalid_request');
  });

  it('redirects an attestation refusal and an unavailable kilo-web key set once the redirect is trusted', async () => {
    const challenge = await s256Challenge(VERIFIER);
    const jkt = (await dpopKey()).thumbprint.toString('base64url');
    const mobileFields = {
      client_id: 'kilo-mobile',
      redirect_uri: MOBILE_REDIRECT,
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      scope: 'kilo-api:profile.read',
      dpop_jkt: jkt,
      state: 'attest-state',
    };
    const grants = fakeGrants();
    const attestation = await call(
      new Request(authorizeUrl(mobileFields)),
      oauthDeps(grants.access, { attestation: { kind: 'refused', problems: [] } })
    );
    expect(attestation.headers.get('Location')).toMatch(
      /^com\.kilocode\.kiloapp:\/oauth\/callback\?/
    );
    const attestationLocation = locationOf(attestation);
    expect(attestationLocation.searchParams.get('error')).toBe('unauthorized_client');
    expect(attestationLocation.searchParams.get('state')).toBe('attest-state');
    expect(attestationLocation.searchParams.get('iss')).toBe(config.endpoints.issuer);
    expect(grants.calls).toEqual([]);

    // An unregistered redirect is never trusted, attestation or not.
    const untrusted = await call(
      new Request(authorizeUrl({ ...mobileFields, redirect_uri: 'kiloapp:/oauth/callback' })),
      oauthDeps(fakeGrants().access, { attestation: { kind: 'refused', problems: [] } })
    );
    expect(untrusted.status).toBe(400);
    expect(untrusted.headers.get('Location')).toBeNull();
    expect(await errorOf(untrusted)).toBe('invalid_request');

    const web = firstPartyClient('kilo-web');
    if (web?.kind !== 'confidential_web') throw new Error('kilo-web is confidential');
    const [webRedirect] = web.redirectUris[config.environment];
    // oauthDeps serves kilo-web with an unconfigured key set.
    const unavailable = await call(
      new Request(
        authorizeUrl({
          client_id: 'kilo-web',
          redirect_uri: webRedirect,
          response_type: 'code',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          scope: 'uts:browser-session.read',
          state: 'web-keys',
        })
      ),
      oauthDeps(fakeGrants().access)
    );
    const unavailableLocation = locationOf(unavailable);
    expect(`${unavailableLocation.origin}${unavailableLocation.pathname}`).toBe(webRedirect);
    expect(unavailableLocation.searchParams.get('error')).toBe('temporarily_unavailable');
    expect(unavailableLocation.searchParams.get('state')).toBe('web-keys');
    expect(unavailableLocation.searchParams.get('iss')).toBe(config.endpoints.issuer);
    expect(unavailable.headers.get('Referrer-Policy')).toBe('no-referrer');
  });

  it.each([
    ['a missing response_type', { response_type: [] }, 'invalid_request'],
    ['a repeated response_type', { response_type: ['code', 'code'] }, 'invalid_request'],
    ['another response_type', { response_type: ['token'] }, 'unsupported_response_type'],
    [
      'a repeated scope',
      { scope: ['gateway:models.read', 'gateway:models.read'] },
      'invalid_request',
    ],
    ['a missing scope', { scope: [] }, 'invalid_scope'],
    ['an unknown scope', { scope: ['gateway:unknown.read'] }, 'invalid_scope'],
  ])('redirects %s back with its error', async (_name, change: Record<string, string[]>, error) => {
    const response = await call(
      new Request(
        authorizeUrl({
          client_id: 'kilo-cli',
          redirect_uri: 'http://127.0.0.1:4100/callback',
          response_type: 'code',
          code_challenge: await s256Challenge(VERIFIER),
          code_challenge_method: 'S256',
          scope: 'gateway:models.read',
          dpop_jkt: (await dpopKey()).thumbprint.toString('base64url'),
          state: 'error-codes',
          ...change,
        })
      ),
      oauthDeps(fakeGrants().access)
    );
    const location = locationOf(response);
    expect(location.searchParams.get('error')).toBe(error);
    expect(location.searchParams.get('state')).toBe('error-codes');
    expect(location.searchParams.get('iss')).toBe(config.endpoints.issuer);
  });

  it('answers 200 without revoking for another client token (no oracle) and for an unknown token', async () => {
    const mismatch = fakeGrants({
      revoke: async () => ({ outcome: 'client_mismatch', feedEntries: [] }),
    });
    const crossClient = await call(
      formRequest('/revoke', { token: randomCredential(), client_id: 'kilo-cli' }),
      oauthDeps(mismatch.access)
    );
    expect(crossClient.status).toBe(200);
    expect(await crossClient.text()).toBe('');
    expect(mismatch.calls.map(item => item.method)).toEqual(['revoke']);

    const unknown = await call(
      formRequest('/revoke', { token: randomCredential(), client_id: 'kilo-cli' }),
      oauthDeps(
        fakeGrants({ revoke: async () => ({ outcome: 'unknown', feedEntries: [] }) }).access
      )
    );
    expect(unknown.status).toBe(200);
  });

  it('answers Basic-only client authentication at /token with 401 and two methods with 400', async () => {
    const basic = `Basic ${Buffer.from('kilo-cli:').toString('base64')}`;
    const fields = {
      grant_type: UTS_GRANT_TYPES.authorizationCode,
      code: randomCredential(),
      redirect_uri: 'http://127.0.0.1:4100/callback',
      code_verifier: VERIFIER,
    };
    const basicOnlyGrants = fakeGrants();
    const basicOnly = await call(
      formRequest('/token', fields, { Authorization: basic }),
      oauthDeps(basicOnlyGrants.access)
    );
    expect(basicOnly.status).toBe(401);
    expect(basicOnly.headers.get('WWW-Authenticate')).toBe('Basic realm="uts"');
    expect(await errorOf(basicOnly)).toBe('invalid_client');
    expect(basicOnlyGrants.calls).toEqual([]);

    const dualGrants = fakeGrants();
    const dual = await call(
      formRequest('/token', { ...fields, client_id: 'kilo-cli' }, { Authorization: basic }),
      oauthDeps(dualGrants.access)
    );
    expect(dual.status).toBe(401);
    expect(dual.headers.get('WWW-Authenticate')).toBe('Basic realm="uts"');
    expect(await errorOf(dual)).toBe('invalid_client');
    expect(dualGrants.calls).toEqual([]);
  });

  it('refuses client credentials on the ID-JAG jwt-bearer grant, which authenticates by its DPoP proof', async () => {
    const fields = {
      grant_type: UTS_GRANT_TYPES.jwtBearer,
      assertion: 'a.b.c',
      client_id: 'bot-sa-22222222-2222-4222-8222-222222222222',
    };
    const basic = await call(
      formRequest('/token', fields, {
        Authorization: `Basic ${Buffer.from('bot:secret').toString('base64')}`,
      }),
      oauthDeps(fakeGrants().access)
    );
    expect(basic.status).toBe(401);
    expect(await errorOf(basic)).toBe('invalid_client');

    const secret = await call(
      formRequest('/token', { ...fields, client_secret: 'secret' }),
      oauthDeps(fakeGrants().access)
    );
    expect(secret.status).toBe(400);
    expect(await errorOf(secret)).toBe('invalid_client');
  });
});
