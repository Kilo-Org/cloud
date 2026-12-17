import {
  KILO_GATEWAY_INFERENCE_SCOPE,
  UTS_ACCESS_TOKEN_TYPE_URN,
  UTS_GRANT_TYPES,
  UTS_ID_TOKEN_TYPE_URN,
  UTS_REFRESH_TOKEN_TYPE_URN,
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
      oauthDeps(grants.access)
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

    const goodResource = await handleDeviceAuthorization(
      formRequest('/device_authorization', {
        client_id: 'kilo-cli',
        scope: KILO_GATEWAY_INFERENCE_SCOPE,
        resource: 'http://localhost:3010',
      }),
      deviceDeps
    );
    expect(goodResource.status).toBe(200);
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
});
