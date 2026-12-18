import {
  AuthorizationServerMetadataSchema,
  OpenIdProviderMetadataSchema,
  UTS_CLIENT_ASSERTION_TYPE,
  UTS_PAR_REQUEST_URI_PREFIX,
} from '@kilocode/uts-contracts';
import { Buffer } from 'node:buffer';
import { SignJWT, calculateJwkThumbprint, exportJWK, generateKeyPair } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { webClientKeys } from '../../src/bff/client-auth';
import type { GrantStore, GrantsAccess } from '../../src/grants/store';
import {
  authorizationServerMetadata,
  openIdProviderMetadata,
} from '../../src/metadata/authorization-server';
import type { AuthorizationHandoff, PendingAuthorization } from '../../src/oauth/authorize';
import { type OAuthDeps, type SecretDeps, handleOAuthRequest } from '../../src/oauth/routes';
import {
  errorOf,
  fakeGrants,
  formRequest,
  oauthDeps,
  storeFailure,
  unexpectedStore,
} from './oauth-support';
import { config, noSignInMethods } from './test-env';

/**
 * RFC 9126 pushed authorization requests: `POST /par` checks a request as `/authorize` does and
 * answers a sealed one-time `request_uri`, which `/authorize` resolves for the same client.
 */

const ISSUER = config.endpoints.issuer;
const SEAL_KEY = crypto.getRandomValues(new Uint8Array(32));
const CLI_REDIRECT = 'http://127.0.0.1:4100/callback';
const WEB_REDIRECT = 'http://localhost:3000/api/auth/uts/callback';
const JKT = Buffer.alloc(32, 7).toString('base64url');

const cliPush = {
  response_type: 'code',
  client_id: 'kilo-cli',
  redirect_uri: CLI_REDIRECT,
  code_challenge: Buffer.alloc(32, 1).toString('base64url'),
  code_challenge_method: 'S256',
  scope: 'kilo-chat:messages.read gateway:models.read',
  state: 'state-1',
  dpop_jkt: JKT,
};

const approve: AuthorizationHandoff = async () => ({
  status: 'approved',
  approval: {
    accountId: 'oauth/user',
    browserSessionId: null,
    authTime: new Date(),
    amr: ['passkey'],
    orgId: null,
    clientKind: 'first_party',
  },
});

/** A grant store whose `consumeJti` keeps a real single-use ledger and that issues codes. */
function ledgerGrants(implementation: Partial<GrantStore> = {}) {
  const used = new Set<string>();
  return fakeGrants({
    consumeJti: async ({ jkt, jti }) => {
      const id = `${Buffer.from(jkt).toString('hex')}:${jti}`;
      if (used.has(id)) return false;
      used.add(id);
      return true;
    },
    issueCode: async () => ({ outcome: 'issued', orgRole: null }),
    ...implementation,
  });
}

/**
 * Endpoint deps whose sign-in settings hold the seal key (null: not configured, so no `/par`;
 * `unavailable`: configured, but STS gave no usable bundle).
 */
function parDeps(
  grants: GrantsAccess,
  overrides: Partial<OAuthDeps & SecretDeps> = {},
  key: Uint8Array | null | 'unavailable' = SEAL_KEY
): OAuthDeps {
  const unavailable = { status: 'unavailable' as const };
  const methods =
    key === null
      ? noSignInMethods
      : key === 'unavailable'
        ? {
            ...noSignInMethods,
            settings: { ...noSignInMethods.settings, emailHashKey: unavailable },
          }
        : { ...noSignInMethods, emailHashKey: key };
  return oauthDeps(grants, {
    signIn: { config, signIn: unexpectedStore, methods },
    handoff: approve,
    ...overrides,
  });
}

async function call(request: Request, deps: OAuthDeps): Promise<Response> {
  const response = await handleOAuthRequest(request, new URL(request.url).pathname, deps);
  if (response === null) throw new Error('not served');
  return response;
}

async function push(deps: OAuthDeps, fields: Record<string, string | string[]> = cliPush) {
  const response = await call(formRequest('/par', fields), deps);
  expect(response.status).toBe(201);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  const body: unknown = await response.json();
  if (
    typeof body !== 'object' ||
    body === null ||
    !('request_uri' in body) ||
    typeof body.request_uri !== 'string'
  ) {
    throw new Error('no request_uri');
  }
  expect(body).toEqual({ request_uri: body.request_uri, expires_in: 90 });
  return body.request_uri;
}

function authorizeWith(
  fields: Record<string, string>,
  headers: Record<string, string> = {}
): Request {
  const url = new URL(`${ISSUER}/authorize`);
  for (const [name, value] of Object.entries(fields)) url.searchParams.set(name, value);
  return new Request(url, { headers });
}

/** `kilo-web`'s signing key and the key set UTS verifies its client assertions with. */
const webKeyPair = await generateKeyPair('EdDSA', { extractable: true });
const { x: webKeyX } = await exportJWK(webKeyPair.publicKey);
if (webKeyX === undefined) throw new Error('no public key');
const WEB_THUMBPRINT = await calculateJwkThumbprint({ kty: 'OKP', crv: 'Ed25519', x: webKeyX });
const WEB_KID = `kilo-web-${WEB_THUMBPRINT}`;
const WEB_JWKS = JSON.stringify({
  keys: [{ kty: 'OKP', crv: 'Ed25519', alg: 'EdDSA', use: 'sig', kid: WEB_KID, x: webKeyX }],
});

async function clientAssertion(jti = `jti-${crypto.randomUUID()}`): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const claims = { iss: 'kilo-web', sub: 'kilo-web', aud: ISSUER, iat: now, exp: now + 120, jti };
  return await new SignJWT(claims)
    .setProtectedHeader({ alg: 'EdDSA', kid: WEB_KID, typ: 'client-authentication+jwt' })
    .sign(webKeyPair.privateKey);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('POST /par', () => {
  it('answers a one-time request_uri that /authorize resolves into the pushed request', async () => {
    const grants = ledgerGrants();
    let pending: PendingAuthorization | undefined;
    let handedUrl: URL | undefined;
    const deps = parDeps(grants.access, {
      handoff: async (request, next) => {
        pending = next;
        handedUrl = new URL(request.url);
        return await approve(request, next);
      },
    });
    const pushedAt = Date.now();
    const requestUri = await push(deps);
    expect(requestUri.startsWith(UTS_PAR_REQUEST_URI_PREFIX)).toBe(true);
    // A public client authenticates by client_id alone, so pushing writes nothing.
    expect(grants.calls).toEqual([]);

    // Parameters beside the request_uri are ignored: the pushed request is the request.
    const response = await call(
      authorizeWith({ client_id: 'kilo-cli', request_uri: requestUri, state: 'other' }),
      deps
    );
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get('Location') ?? 'about:blank');
    expect(`${location.origin}${location.pathname}`).toBe(CLI_REDIRECT);
    expect(location.searchParams.get('code')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(location.searchParams.get('state')).toBe('state-1');
    expect(location.searchParams.get('iss')).toBe(ISSUER);
    expect(pending).toMatchObject({
      client: { kind: 'first_party', clientId: 'kilo-cli' },
      redirectUri: CLI_REDIRECT,
      scopes: ['gateway:models.read', 'kilo-chat:messages.read'],
    });
    // The sign-in pages return to the pushed parameters, never to the spent request_uri.
    expect(handedUrl?.searchParams.get('request_uri')).toBeNull();
    expect(handedUrl?.searchParams.get('code_challenge')).toBe(cliPush.code_challenge);
    expect(grants.calls.map(({ method }) => method)).toEqual(['consumeJti', 'issueCode']);
    expect(grants.calls[1].input).toMatchObject({ codeChallenge: cliPush.code_challenge });
    // The spent id stays in the ledger 60 seconds past the URI's 90, for clock skew.
    const kept = z.object({ expiresAt: z.date() }).parse(grants.calls[0].input).expiresAt.getTime();
    expect(kept).toBeGreaterThan(pushedAt + 148_000);
    expect(kept).toBeLessThanOrEqual(pushedAt + 151_000);
  });

  it('refuses a replayed request_uri', async () => {
    const grants = ledgerGrants();
    const deps = parDeps(grants.access);
    const requestUri = await push(deps);
    const resolve = () =>
      call(authorizeWith({ client_id: 'kilo-cli', request_uri: requestUri }), deps);
    expect((await resolve()).status).toBe(302);
    const replay = await resolve();
    expect(replay.status).toBe(400);
    expect(replay.headers.get('Location')).toBeNull();
    expect(await errorOf(replay)).toBe('invalid_request');
    expect(grants.calls.map(({ method }) => method)).toEqual([
      'consumeJti',
      'issueCode',
      'consumeJti',
    ]);
  });

  it('refuses a request_uri past its 90 seconds without spending it', async () => {
    const grants = ledgerGrants();
    const deps = parDeps(grants.access);
    const requestUri = await push(deps);
    const pushedAt = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(pushedAt + 91_000);
    const expired = await call(
      authorizeWith({ client_id: 'kilo-cli', request_uri: requestUri }),
      deps
    );
    expect(expired.status).toBe(400);
    expect(await errorOf(expired)).toBe('invalid_request');
    expect(grants.calls).toEqual([]);
  });

  it('refuses a request_uri named with another client_id, and leaves it usable by its own', async () => {
    const grants = ledgerGrants();
    const deps = parDeps(grants.access);
    const requestUri = await push(deps);
    const other = await call(
      authorizeWith({ client_id: 'kilo-extension', request_uri: requestUri }),
      deps
    );
    expect(other.status).toBe(400);
    expect(await errorOf(other)).toBe('invalid_request');
    expect(grants.calls).toEqual([]);
    const own = await call(authorizeWith({ client_id: 'kilo-cli', request_uri: requestUri }), deps);
    expect(own.status).toBe(302);
  });

  it('refuses an unknown or tampered request_uri, and one without client_id', async () => {
    const grants = ledgerGrants();
    const deps = parDeps(grants.access);
    const requestUri = await push(deps);
    const tampered = `${requestUri.slice(0, -2)}${requestUri.endsWith('AA') ? 'BB' : 'AA'}`;
    const cases: Record<string, string>[] = [
      { client_id: 'kilo-cli', request_uri: tampered },
      { client_id: 'kilo-cli', request_uri: `${UTS_PAR_REQUEST_URI_PREFIX}unknown` },
      { request_uri: requestUri },
    ];
    for (const fields of cases) {
      const response = await call(authorizeWith(fields), deps);
      expect(response.status).toBe(400);
      expect(await errorOf(response)).toBe('invalid_request');
    }
    // A request_uri pushed under another seal key is unknown here.
    const elsewhere = await push(parDeps(ledgerGrants().access, {}, new Uint8Array(32)));
    const foreign = await call(
      authorizeWith({ client_id: 'kilo-cli', request_uri: elsewhere }),
      deps
    );
    expect(await errorOf(foreign)).toBe('invalid_request');
    expect(grants.calls).toEqual([]);
  });

  it('answers 503 while the ledger is unreachable, so the client can retry', async () => {
    const grants = ledgerGrants({
      consumeJti: async () => {
        throw storeFailure('retryable');
      },
    });
    const deps = parDeps(grants.access);
    const requestUri = await push(deps);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const response = await call(
      authorizeWith({ client_id: 'kilo-cli', request_uri: requestUri }),
      deps
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('2');
    expect(errors).toHaveBeenCalled();
  });

  it.each([
    ['no PKCE challenge', { code_challenge: '' }, 'invalid_request'],
    ['plain PKCE', { code_challenge_method: 'plain' }, 'invalid_request'],
    [
      'an unregistered redirect_uri',
      { redirect_uri: 'http://127.0.0.1:4100/other' },
      'invalid_request',
    ],
    ['another response_type', { response_type: 'token' }, 'unsupported_response_type'],
    ['an unknown scope', { scope: 'nope:nothing' }, 'invalid_scope'],
    ['no DPoP key for a first-party client', { dpop_jkt: '' }, 'invalid_request'],
    ['no client_id', { client_id: '' }, 'invalid_request'],
    ['an unknown client', { client_id: 'not-a-client' }, 'invalid_client'],
    ['a request_uri', { request_uri: `${UTS_PAR_REQUEST_URI_PREFIX}x` }, 'invalid_request'],
    ['a request object', { request: 'eyJ.e30.' }, 'request_not_supported'],
    [
      'authorization details from a first-party client',
      { authorization_details: '[]' },
      'invalid_authorization_details',
    ],
  ])('refuses %s as JSON, never redirecting', async (_name, extra, error) => {
    const grants = ledgerGrants();
    const response = await call(
      formRequest(
        '/par',
        { ...cliPush, ...extra },
        // A browser-looking request still gets the JSON error of a machine endpoint.
        { Accept: 'text/html', 'Sec-Fetch-Mode': 'navigate' }
      ),
      parDeps(grants.access)
    );
    expect(response.status).toBe(400);
    expect(response.headers.get('Location')).toBeNull();
    expect(response.headers.get('Content-Type')).toContain('application/json');
    expect(await errorOf(response)).toBe(error);
    expect(grants.calls).toEqual([]);
  });

  it('refuses a pushed request over 3072 characters', async () => {
    const grants = ledgerGrants();
    const deps = parDeps(grants.access);
    const fits = await call(formRequest('/par', { ...cliPush, pad: 'a'.repeat(2500) }), deps);
    expect(fits.status).toBe(201);
    const large = await call(formRequest('/par', { ...cliPush, pad: 'a'.repeat(3072) }), deps);
    expect(large.status).toBe(400);
    expect(await errorOf(large)).toBe('invalid_request');
    expect(grants.calls).toEqual([]);
  });

  it('spends at most 60 pushed requests a minute per network, and nothing past the cap', async () => {
    const grants = ledgerGrants();
    const deps = parDeps(grants.access);
    const network = { 'CF-Connecting-IP': '198.51.100.23' };
    const resolve = async () =>
      await call(
        authorizeWith({ client_id: 'kilo-cli', request_uri: await push(deps) }, network),
        deps
      );
    for (let index = 0; index < 60; index += 1) expect((await resolve()).status).toBe(302);
    const limited = await resolve();
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect(await errorOf(limited)).toBe('temporarily_unavailable');
    expect(grants.calls.filter(({ method }) => method === 'consumeJti')).toHaveLength(60);

    // Another network keeps its own allowance.
    const other = await call(
      authorizeWith(
        { client_id: 'kilo-cli', request_uri: await push(deps) },
        { 'CF-Connecting-IP': '198.51.100.24' }
      ),
      deps
    );
    expect(other.status).toBe(302);
  });

  it('accepts only a form POST without a query', async () => {
    const deps = parDeps(ledgerGrants().access);
    const get = await call(new Request(`${ISSUER}/par`), deps);
    expect(get.status).toBe(405);
    expect(get.headers.get('Allow')).toBe('POST');
    const query = await call(
      new Request(`${ISSUER}/par?client_id=kilo-cli`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(cliPush).toString(),
      }),
      deps
    );
    expect(query.status).toBe(400);
    const json = await call(
      new Request(`${ISSUER}/par`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(cliPush),
      }),
      deps
    );
    expect(json.status).toBe(400);
    expect(await errorOf(json)).toBe('invalid_request');
  });

  it('answers a retryable 503 while STS holds back the seal key, at /par and at /authorize', async () => {
    const pushedUri = await push(parDeps(ledgerGrants().access));
    const grants = ledgerGrants();
    const outage = parDeps(grants.access, {}, 'unavailable');

    const pushed = await call(formRequest('/par', cliPush), outage);
    expect(pushed.status).toBe(503);
    expect(pushed.headers.get('Retry-After')).toBe('2');
    expect(await errorOf(pushed)).toBe('temporarily_unavailable');

    const resolved = await call(
      authorizeWith({ client_id: 'kilo-cli', request_uri: pushedUri }),
      outage
    );
    expect(resolved.status).toBe(503);
    expect(resolved.headers.get('Retry-After')).toBe('2');
    expect(await errorOf(resolved)).toBe('temporarily_unavailable');
    // Nothing was spent: the client retries the same request_uri once the bundle is back.
    expect(grants.calls).toEqual([]);
    const restored = await call(
      authorizeWith({ client_id: 'kilo-cli', request_uri: pushedUri }),
      parDeps(grants.access)
    );
    expect(restored.status).toBe(302);
  });

  it('is not served without the seal key', async () => {
    const response = await handleOAuthRequest(
      formRequest('/par', cliPush),
      '/par',
      parDeps(ledgerGrants().access, {}, null)
    );
    expect(response).toBeNull();
  });
});

describe('POST /par for kilo-web', () => {
  const webPush = {
    response_type: 'code',
    client_id: 'kilo-web',
    redirect_uri: WEB_REDIRECT,
    code_challenge: Buffer.alloc(32, 3).toString('base64url'),
    code_challenge_method: 'S256',
    scope: 'uts:browser-session.read',
    state: 's-1',
  };
  const webParDeps = (grants: GrantsAccess): OAuthDeps => {
    const base = parDeps(grants);
    return {
      ...base,
      web: { ...base.web, keys: () => webClientKeys({ KILO_WEB_CLIENT_JWKS: WEB_JWKS }) },
    };
  };

  it('authenticates the client assertion once, and keeps it out of the pushed request', async () => {
    const grants = ledgerGrants();
    const deps = webParDeps(grants.access);
    const jti = `jti-${crypto.randomUUID()}`;
    const fields = {
      ...webPush,
      client_assertion_type: UTS_CLIENT_ASSERTION_TYPE,
      client_assertion: await clientAssertion(jti),
    };
    const requestUri = await push(deps, fields);
    expect(grants.calls).toMatchObject([{ method: 'consumeJti', input: { jti } }]);

    let handedUrl: URL | undefined;
    const response = await call(authorizeWith({ client_id: 'kilo-web', request_uri: requestUri }), {
      ...deps,
      secretDeps: async () => ({
        ...(await deps.secretDeps()),
        handoff: async request => {
          handedUrl = new URL(request.url);
          return { status: 'interaction', response: new Response('sign-in') };
        },
      }),
    });
    expect(response.status).toBe(200);
    expect(handedUrl?.searchParams.get('client_assertion')).toBeNull();
    expect(handedUrl?.searchParams.get('client_id')).toBe('kilo-web');

    // The same assertion cannot push again.
    const replay = await call(formRequest('/par', fields), deps);
    expect(replay.status).toBe(400);
    expect(await errorOf(replay)).toBe('invalid_client');
  });

  it('refuses kilo-web without a client assertion, and a public client with one', async () => {
    const grants = ledgerGrants();
    const deps = webParDeps(grants.access);
    const unauthenticated = await call(formRequest('/par', webPush), deps);
    expect(unauthenticated.status).toBe(400);
    expect(await errorOf(unauthenticated)).toBe('invalid_client');

    const borrowed = await call(
      formRequest('/par', {
        ...cliPush,
        client_assertion_type: UTS_CLIENT_ASSERTION_TYPE,
        client_assertion: await clientAssertion(),
      }),
      deps
    );
    expect(borrowed.status).toBe(400);
    expect(await errorOf(borrowed)).toBe('invalid_client');
    expect(grants.calls).toEqual([]);
  });
});

describe('discovery metadata', () => {
  const ready = { kind: 'ready' as const, deps: parDeps(ledgerGrants().access) };
  const served = { webClientReady: false, deviceServed: false };

  it('lists the pushed authorization request endpoint only where /par is served', () => {
    const listed = AuthorizationServerMetadataSchema.parse(
      authorizationServerMetadata(config, ready, { ...served, parServed: true })
    );
    expect(listed.pushed_authorization_request_endpoint).toBe(`${ISSUER}/par`);
    const oidc = OpenIdProviderMetadataSchema.parse(
      openIdProviderMetadata(config, ready, { ...served, parServed: true })
    );
    expect(oidc.pushed_authorization_request_endpoint).toBe(`${ISSUER}/par`);

    const unlisted = authorizationServerMetadata(config, ready, { ...served, parServed: false });
    expect(unlisted).not.toHaveProperty('pushed_authorization_request_endpoint');
  });
});
