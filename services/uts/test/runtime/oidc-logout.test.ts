import { Buffer } from 'node:buffer';
import {
  KILO_CLI_CLIENT_ID,
  KILO_MOBILE_CLIENT_ID,
  KILO_MOBILE_REDIRECT_URI,
  KILO_WEB_CLIENT_ID,
  OIDC_BACKCHANNEL_LOGOUT_EVENT,
  UTS_END_SESSION_PATH,
  feedKid,
  firstPartyClient,
  tokenKid,
} from '@kilocode/uts-contracts';
import { createLocalJWKSet, decodeJwt, decodeProtectedHeader, jwtVerify } from 'jose';
import { describe, expect, it } from 'vitest';
import { getSignerStub } from '../../src/dos/stubs';
import { resolveClientRedirect } from '../../src/oauth/clients';
import { handleOAuthRequest, type OAuthDeps } from '../../src/oauth/routes';
import type { PublishOutcome } from '../../src/revocation/publish';
import type { ThirdPartyClients } from '../../src/third-party/clients';
import { randomCredential, sha256 } from '../../src/token/credentials';
import {
  idTokenSignerAccess,
  logoutTokenClaims,
  logoutTokenSignerAccess,
} from '../../src/token/mint';
import { fakeGrants, oauthDeps, recordingPublisher } from './oauth-support';
import { ORIGIN, fakeSignIn, pageForm } from './signin-support';
import { claims, fixtureRpcAuth, keySet } from './support';
import { config, env } from './test-env';

/**
 * OIDC RP-Initiated Logout 1.0 (`/logout`) and Logout Token signing against the real signer
 * objects and key-set shards of the test pool, with recording stores in place of the identity
 * store.
 */

const ISSUER = config.endpoints.issuer;
const CLIENT_ID = 'https://client.example.com/oauth/client.json';
const REDIRECT = 'https://client.example.com/after-logout';
const EVIL = 'https://evil.example/after-logout';
const ACCOUNT = 'oauth/logout-runtime-user';
const FAMILY = crypto.randomUUID();
const COOKIE = randomCredential();
const CLEARED_COOKIE = '__Host-uts_session=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax';

const now = Date.now();
const entries = [
  {
    kind: 'session' as const,
    id: crypto.randomUUID(),
    revokedBefore: null,
    revokedAt: now,
    expiresAt: now + 60_000,
  },
];

/** A discovered (CIMD) client whose document registers `REDIRECT` alone, whatever its id. */
const cimdClients: ThirdPartyClients = async clientId => ({
  kind: 'client',
  client: {
    clientId,
    name: 'Logout client',
    redirectUris: [REDIRECT],
    authorizationCode: true,
    deviceGrant: false,
  },
});

/** The same client, whose document also names `postLogoutRedirectUris`. */
const clientsWithPostLogout =
  (postLogoutRedirectUris: string[]): ThirdPartyClients =>
  async (clientId, address) => {
    const resolved = await cimdClients(clientId, address);
    return resolved.kind === 'client'
      ? { kind: 'client', client: { ...resolved.client, postLogoutRedirectUris } }
      : resolved;
  };

/** An ID Token UTS signed for `CLIENT_ID`, as `/token` returns it. */
async function idToken(options?: { alg: 'ES384' }): Promise<string> {
  const iat = Math.floor(Date.now() / 1000);
  const signed = await idTokenSignerAccess(env, config)(
    crypto.randomUUID(),
    {
      iss: ISSUER,
      sub: ACCOUNT,
      aud: CLIENT_ID,
      iat,
      exp: iat + 300,
      auth_time: iat - 60,
      amr: ['mfa', 'pop', 'user'],
      at_hash: 'A'.repeat(options === undefined ? 43 : 32),
    },
    options
  );
  if (signed.status !== 'signed') throw new Error(`signing failed: ${signed.status}`);
  return signed.token;
}

function logoutDeps(options: { outcome?: PublishOutcome; clients?: ThirdPartyClients } = {}) {
  const store = fakeSignIn({
    endSession: async () => ({ feedEntries: entries, targets: [] }),
  });
  const publisher = recordingPublisher(options.outcome);
  const deps = oauthDeps(fakeGrants().access, {
    signIn: store.deps,
    publish: publisher.publish,
    clients: options.clients ?? cimdClients,
  });
  return { deps, calls: store.calls, batches: publisher.batches };
}

/** A top-level GET of `/logout`, carrying the issuer session cookie unless `cookie` is null. */
function browserGet(fields: Record<string, string>, cookie: string | null = COOKIE): Request {
  const url = new URL(`${ISSUER}${UTS_END_SESSION_PATH}`);
  url.search = new URLSearchParams(fields).toString();
  const headers: Record<string, string> =
    cookie === null ? {} : { Cookie: `__Host-uts_session=${cookie}` };
  return new Request(url, { headers });
}

async function call(request: Request, deps: OAuthDeps): Promise<Response> {
  const response = await handleOAuthRequest(request, UTS_END_SESSION_PATH, deps);
  if (response === null) throw new Error('/logout is not served');
  return response;
}

/** The hidden fields of the confirmation form, as its same-origin post sends them back. */
function hiddenFields(html: string): Record<string, string> {
  return Object.fromEntries(
    [...html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map(match => [
      match[1] ?? '',
      match[2] ?? '',
    ])
  );
}

describe('OIDC RP-Initiated Logout: /logout', () => {
  it('asks first, then ends the session, publishes it, clears the cookie and returns with state', async () => {
    const hint = await idToken();
    const { deps, calls, batches } = logoutDeps();
    const confirm = await call(
      browserGet({ id_token_hint: hint, post_logout_redirect_uri: REDIRECT, state: 'rp-state' }),
      deps
    );
    expect(confirm.status).toBe(200);
    expect(confirm.headers.get('Content-Security-Policy')).toContain(
      "form-action 'self' https://client.example.com;"
    );
    const html = await confirm.text();
    expect(html).not.toContain(hint);
    const fields = hiddenFields(html);
    expect(fields).toEqual({
      logout_binding: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      client_id: CLIENT_ID,
      post_logout_redirect_uri: REDIRECT,
      state: 'rp-state',
    });
    expect(calls).toEqual([]);

    const done = await call(pageForm(UTS_END_SESSION_PATH, fields, { cookie: COOKIE }), deps);
    expect(done.status).toBe(303);
    expect(done.headers.get('Location')).toBe(`${REDIRECT}?state=rp-state`);
    expect(done.headers.get('Set-Cookie')).toBe(CLEARED_COOKIE);
    expect(calls).toEqual([
      { method: 'endSession', input: [config.environment, await sha256(COOKIE)] },
    ]);
    expect(batches).toEqual([entries]);
  });

  it('refuses a post_logout_redirect_uri the client did not register, and never redirects', async () => {
    const hint = await idToken();
    const { deps, calls } = logoutDeps();
    const cases: Record<string, string>[] = [
      { client_id: CLIENT_ID, post_logout_redirect_uri: EVIL },
      { id_token_hint: hint, post_logout_redirect_uri: EVIL },
      { client_id: CLIENT_ID, post_logout_redirect_uri: `${REDIRECT}/more` },
      { client_id: CLIENT_ID, post_logout_redirect_uri: `${REDIRECT}?next=${EVIL}` },
      // No client names the redirect URIs to check against.
      { post_logout_redirect_uri: REDIRECT },
      { client_id: 'not-a-client', post_logout_redirect_uri: REDIRECT },
      // The hint and `client_id` must name the same client.
      {
        client_id: 'https://other.example/client.json',
        id_token_hint: hint,
        post_logout_redirect_uri: REDIRECT,
      },
      { client_id: CLIENT_ID, post_logout_redirect_uri: REDIRECT, state: 's'.repeat(1025) },
    ];
    for (const fields of cases) {
      const response = await call(browserGet(fields), deps);
      expect(
        { status: response.status, location: response.headers.get('Location') },
        JSON.stringify(fields)
      ).toEqual({ status: 400, location: null });
      expect(response.headers.get('Set-Cookie')).toBeNull();
    }
    expect(calls).toEqual([]);
  });

  it('returns only to post_logout_redirect_uris when the document names them', async () => {
    const signedOut = 'https://client.example.com/signed-out';
    const { deps } = logoutDeps({ clients: clientsWithPostLogout([signedOut]) });
    const confirm = await call(
      browserGet({ client_id: CLIENT_ID, post_logout_redirect_uri: signedOut, state: 's' }),
      deps
    );
    expect(confirm.status).toBe(200);
    const fields = hiddenFields(await confirm.text());
    const done = await call(pageForm(UTS_END_SESSION_PATH, fields, { cookie: COOKIE }), deps);
    expect(done.status).toBe(303);
    expect(done.headers.get('Location')).toBe(`${signedOut}?state=s`);

    // `REDIRECT` is one of the document's `redirect_uris`, which no longer count; an empty list
    // registers no return at all.
    for (const registered of [[signedOut], []]) {
      const refused = await call(
        browserGet({ client_id: CLIENT_ID, post_logout_redirect_uri: REDIRECT }),
        logoutDeps({ clients: clientsWithPostLogout(registered) }).deps
      );
      expect(refused.status).toBe(400);
      expect(refused.headers.get('Location')).toBeNull();
    }
    // Without the member the redirect URIs count, as the first test of this suite shows, and a
    // post-logout URI that no list names stays refused.
    const absent = await call(
      browserGet({ client_id: CLIENT_ID, post_logout_redirect_uri: signedOut }),
      logoutDeps().deps
    );
    expect(absent.status).toBe(400);

    // Explicit `post_logout_redirect_uris` require an exact match, including loopback port.
    const loopbackRegistered = 'http://127.0.0.1:3000/signed-out';
    const loopbackDeps = logoutDeps({ clients: clientsWithPostLogout([loopbackRegistered]) }).deps;
    expect(
      (
        await call(
          browserGet({ client_id: CLIENT_ID, post_logout_redirect_uri: loopbackRegistered }),
          loopbackDeps
        )
      ).status
    ).toBe(200);
    const wrongPort = await call(
      browserGet({
        client_id: CLIENT_ID,
        post_logout_redirect_uri: 'http://127.0.0.1:4000/signed-out',
      }),
      loopbackDeps
    );
    expect(wrongPort.status).toBe(400);
    expect(wrongPort.headers.get('Location')).toBeNull();
  });

  it('dispatches redirect validation by client kind in the shared validator', async () => {
    const web = firstPartyClient(KILO_WEB_CLIENT_ID);
    if (web?.kind !== 'confidential_web') throw new Error('kilo-web is confidential');
    const [webRedirect] = web.redirectUris[config.environment];
    const resolve = (clientId: string, redirectUri: string, endSession = true) =>
      resolveClientRedirect({
        clientId,
        redirectParam: { status: 'present', value: redirectUri },
        config,
        clients: cimdClients,
        address: null,
        endSession,
      });

    // Confidential web: exact per-environment registered URIs only.
    expect(await resolve(KILO_WEB_CLIENT_ID, webRedirect)).toMatchObject({
      status: 'resolved',
      redirectUri: webRedirect,
      client: { kind: 'confidential_web', preregistered: false },
    });
    expect(await resolve(KILO_WEB_CLIENT_ID, EVIL)).toEqual({ status: 'unregistered' });

    // First-party native: its redirect rule is enforced.
    expect(await resolve(KILO_CLI_CLIENT_ID, 'http://127.0.0.1:54321/callback')).toMatchObject({
      status: 'resolved',
      client: { kind: 'first_party', preregistered: false },
    });
    expect(await resolve(KILO_CLI_CLIENT_ID, EVIL)).toEqual({ status: 'unregistered' });

    // Discovered third-party (CIMD): registered redirect_uris are enforced, including at logout.
    expect(await resolve(CLIENT_ID, REDIRECT)).toMatchObject({
      status: 'resolved',
      redirectUri: REDIRECT,
      client: { kind: 'third_party', preregistered: false },
    });
    expect(await resolve(CLIENT_ID, EVIL)).toEqual({ status: 'unregistered' });
    expect(await resolve(CLIENT_ID, EVIL, false)).toEqual({ status: 'unregistered' });

    // Explicit post_logout_redirect_uris require an exact match, including the loopback port.
    const signedOut = 'http://127.0.0.1:3000/signed-out';
    const exactLogout = await resolveClientRedirect({
      clientId: CLIENT_ID,
      redirectParam: { status: 'present', value: 'http://127.0.0.1:4000/signed-out' },
      config,
      clients: clientsWithPostLogout([signedOut]),
      address: null,
      endSession: true,
    });
    expect(exactLogout).toEqual({ status: 'unregistered' });
  });

  it('validates first-party and confidential-web returns through the shared client-kind path', async () => {
    const { deps } = logoutDeps();
    const web = firstPartyClient(KILO_WEB_CLIENT_ID);
    if (web?.kind !== 'confidential_web') throw new Error('kilo-web is confidential');
    const [webRedirect] = web.redirectUris[config.environment];
    const cases = [
      { clientId: KILO_CLI_CLIENT_ID, registered: 'http://127.0.0.1:54321/callback' },
      { clientId: KILO_MOBILE_CLIENT_ID, registered: KILO_MOBILE_REDIRECT_URI },
      { clientId: KILO_WEB_CLIENT_ID, registered: webRedirect },
    ];
    for (const { clientId, registered } of cases) {
      const accepted = await call(
        browserGet({ client_id: clientId, post_logout_redirect_uri: registered, state: 's' }, null),
        deps
      );
      expect(accepted.status, clientId).toBe(303);
      expect(accepted.headers.get('Location')).toBe(`${registered}?state=s`);
      for (const refusedUri of [EVIL, `${registered}/more`]) {
        const refused = await call(
          browserGet({ client_id: clientId, post_logout_redirect_uri: refusedUri }, null),
          deps
        );
        expect(refused.status, `${clientId} ${refusedUri}`).toBe(400);
        expect(refused.headers.get('Location')).toBeNull();
      }
    }
  });

  it('takes an ES384 id_token_hint, and refuses one whose alg, signature or key class is wrong', async () => {
    const hint = await idToken({ alg: 'ES384' });
    const { kid } = decodeProtectedHeader(hint);
    expect(kid).toMatch(/^uts-oidc-/);
    const { deps } = logoutDeps();
    const genuine = await call(
      browserGet({ id_token_hint: hint, post_logout_redirect_uri: REDIRECT }),
      deps
    );
    expect(genuine.status).toBe(200);
    expect(hiddenFields(await genuine.text())).toMatchObject({ client_id: CLIENT_ID });

    const [, payload, signature] = hint.split('.');
    const header = (value: Record<string, unknown>) =>
      Buffer.from(JSON.stringify(value)).toString('base64url');
    const forged = Buffer.from(
      JSON.stringify({ ...decodeJwt(hint), aud: 'https://other.example/client.json' })
    ).toString('base64url');
    for (const value of [
      [hint.split('.')[0], forged, signature].join('.'),
      [header({ alg: 'ML-DSA-87', typ: 'JWT', kid }), payload, signature].join('.'),
      [
        header({ alg: 'ES384', typ: 'JWT', kid: feedKid(0, 'F'.repeat(43)) }),
        payload,
        signature,
      ].join('.'),
    ]) {
      const refused = await call(browserGet({ id_token_hint: value }), deps);
      expect(refused.status).toBe(400);
      expect(await refused.text()).toContain('id_token_hint is not an ID Token from Kilo.');
    }
  });

  it('refuses an id_token_hint UTS did not sign as an ID Token', async () => {
    const hint = await idToken();
    const [header, , signature] = hint.split('.');
    const forged = [
      header,
      Buffer.from(
        JSON.stringify({ ...decodeJwt(hint), aud: 'https://other.example/client.json' })
      ).toString('base64url'),
      signature,
    ].join('.');
    const accessToken = await getSignerStub(env, config, 3).sign(
      claims(),
      fixtureRpcAuth('signer', 'sign', 3)
    );
    if (accessToken.status !== 'signed') throw new Error('access token signing failed');
    const { deps, calls } = logoutDeps();
    // No `client_id` and no `post_logout_redirect_uri`: no client or redirect check runs, so a
    // hint that passed would show the confirmation page, as the genuine ID Token does. The access
    // token is signed by the same signer keys under this issuer; only its `typ` (`at+jwt`) tells
    // it apart. The signer refuses an access token whose `aud` is a client URL, so it carries a
    // service audience here.
    const genuine = await call(browserGet({ id_token_hint: hint }), deps);
    expect(genuine.status).toBe(200);
    expect(await genuine.text()).toContain('id="logout-form"');
    for (const value of [forged, accessToken.token, 'not-a-jwt']) {
      const response = await call(browserGet({ id_token_hint: value }), deps);
      expect(response.status).toBe(400);
      expect(response.headers.get('Location')).toBeNull();
      expect(await response.text()).toContain('id_token_hint is not an ID Token from Kilo.');
    }
    expect(calls).toEqual([]);
  });

  it('treats a hint under a retired signer key as absent, so the user can still sign out', async () => {
    const hint = await idToken();
    const [, payload, signature] = hint.split('.');
    const retiredHeader = Buffer.from(
      JSON.stringify({ alg: 'EdDSA', typ: 'JWT', kid: tokenKid(3, 'R'.repeat(43)) })
    ).toString('base64url');
    const retired = [retiredHeader, payload, signature].join('.');
    const { deps, calls } = logoutDeps();

    // With `client_id`, the registered return is checked against it and the user confirms.
    const confirm = await call(
      browserGet({
        id_token_hint: retired,
        client_id: CLIENT_ID,
        post_logout_redirect_uri: REDIRECT,
        state: 'rp-state',
      }),
      deps
    );
    expect(confirm.status).toBe(200);
    expect(hiddenFields(await confirm.text())).toMatchObject({
      client_id: CLIENT_ID,
      post_logout_redirect_uri: REDIRECT,
      state: 'rp-state',
    });

    // The unverifiable hint names no client, so a return without `client_id` is still refused.
    const noClient = await call(
      browserGet({ id_token_hint: retired, post_logout_redirect_uri: REDIRECT }),
      deps
    );
    expect(noClient.status).toBe(400);
    expect(noClient.headers.get('Location')).toBeNull();

    // Without a return, it is the plain sign-out confirmation.
    const plain = await call(browserGet({ id_token_hint: retired }), deps);
    expect(plain.status).toBe(200);
    expect(await plain.text()).toContain('id="logout-form"');
    expect(calls).toEqual([]);
  });

  it('never ends a session on a cross-site post: it repeats the checked request as a GET', async () => {
    const hint = await idToken();
    const { deps, calls } = logoutDeps();
    const crossSite = await call(
      pageForm(
        UTS_END_SESSION_PATH,
        {
          id_token_hint: hint,
          post_logout_redirect_uri: REDIRECT,
          state: 'rp-state',
          logout_binding: 'guessed',
        },
        { cookie: COOKIE, origin: 'https://client.example.com' }
      ),
      deps
    );
    expect(crossSite.status).toBe(303);
    expect(crossSite.headers.get('Set-Cookie')).toBeNull();
    const location = new URL(crossSite.headers.get('Location') ?? '');
    expect(`${location.origin}${location.pathname}`).toBe(`${ORIGIN}${UTS_END_SESSION_PATH}`);
    expect(Object.fromEntries(location.searchParams)).toEqual({
      client_id: CLIENT_ID,
      post_logout_redirect_uri: REDIRECT,
      state: 'rp-state',
    });
    expect(calls).toEqual([]);
  });

  it('asks again when the confirmation was rendered for another browser session', async () => {
    const { deps, calls } = logoutDeps();
    const stale = hiddenFields(await (await call(browserGet({}, randomCredential()), deps)).text());
    const again = await call(pageForm(UTS_END_SESSION_PATH, stale, { cookie: COOKIE }), deps);
    expect(again.status).toBe(200);
    expect(again.headers.get('Set-Cookie')).toBeNull();
    expect(await again.text()).toContain('id="logout-form"');
    expect(calls).toEqual([]);
  });

  it('without an issuer session, never redirects to a discovered client but returns a pre-registered one', async () => {
    const { deps, calls } = logoutDeps();
    // Anyone can publish a Client ID Metadata Document naming any HTTPS URI: following it without
    // a session to confirm would make the issuer origin an open redirector.
    const discovered = await call(
      browserGet({ client_id: CLIENT_ID, post_logout_redirect_uri: REDIRECT, state: 's' }, null),
      deps
    );
    expect(discovered.status).toBe(200);
    expect(discovered.headers.get('Location')).toBeNull();
    expect(discovered.headers.get('Set-Cookie')).toBeNull();
    const page = await discovered.text();
    expect(page).toContain('You are signed out of Kilo.');
    expect(page).not.toContain(REDIRECT);

    const loopback = 'http://127.0.0.1:43123/callback';
    const preregistered = await call(
      browserGet(
        {
          client_id: 'https://uts.kiloapps.io/oauth/clients/omp',
          post_logout_redirect_uri: loopback,
          state: 's',
        },
        null
      ),
      deps
    );
    expect(preregistered.status).toBe(303);
    expect(preregistered.headers.get('Location')).toBe(`${loopback}?state=s`);
    expect(preregistered.headers.get('Set-Cookie')).toBeNull();

    const plain = await call(browserGet({}, null), deps);
    expect(plain.status).toBe(200);
    expect(await plain.text()).toContain('You are signed out of Kilo.');
    expect(calls).toEqual([]);
  });

  it('keeps the cookie and offers a retry when the revocation is not published', async () => {
    const { deps, calls } = logoutDeps({ outcome: 'unpublished' });
    const fields = hiddenFields(await (await call(browserGet({}), deps)).text());
    const response = await call(pageForm(UTS_END_SESSION_PATH, fields, { cookie: COOKIE }), deps);
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('2');
    expect(response.headers.get('Set-Cookie')).toBeNull();
    expect(response.headers.get('Location')).toBeNull();
    expect(hiddenFields(await response.text())).toEqual(fields);
    expect(calls.map(entry => entry.method)).toEqual(['endSession']);
  });

  it('answers a retryable page while the client document cannot be read', async () => {
    const { deps, calls } = logoutDeps({
      clients: async () => ({ kind: 'unavailable', retryAfterSeconds: 7 }),
    });
    const response = await call(
      browserGet({ client_id: CLIENT_ID, post_logout_redirect_uri: REDIRECT }),
      deps
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('7');
    expect(response.headers.get('Location')).toBeNull();
    expect(calls).toEqual([]);
  });
});

describe('OIDC Back-Channel Logout', () => {
  const nowSeconds = () => Math.floor(Date.now() / 1000);
  const input = {
    clientId: CLIENT_ID,
    subject: ACCOUNT,
    sid: FAMILY,
  };

  it('builds exactly the Logout Token claims, with events and sid and never nonce', () => {
    const iat = 1_800_000_000;
    const built = logoutTokenClaims(config, input, iat);
    expect(Object.keys(built ?? {}).sort()).toEqual(
      ['aud', 'events', 'exp', 'iat', 'iss', 'jti', 'sid', 'sub'].sort()
    );
    expect(built).toMatchObject({
      iss: ISSUER,
      sub: ACCOUNT,
      aud: CLIENT_ID,
      iat,
      exp: iat + 120,
      sid: FAMILY,
      events: { [OIDC_BACKCHANNEL_LOGOUT_EVENT]: {} },
    });
    expect(logoutTokenClaims(config, input, iat)?.jti).not.toBe(built?.jti);
    // A service name is never a relying party's audience.
    expect(logoutTokenClaims(config, { ...input, clientId: 'gateway' }, iat)).toBeNull();
    expect(logoutTokenClaims(config, { ...input, sid: '' }, iat)).toBeNull();
  });

  it('signs a logout+jwt with the Logout Token claims', async () => {
    const logout = logoutTokenClaims(config, input, nowSeconds());
    if (logout === null) throw new Error('no logout claims');
    const signed = await logoutTokenSignerAccess(env, config)(logout);
    if (signed.status !== 'signed') throw new Error(`signing failed: ${signed.status}`);
    const token = signed.token;
    expect(decodeProtectedHeader(token)).toMatchObject({ alg: 'ML-DSA-87', typ: 'logout+jwt' });
    const { payload } = await jwtVerify(token, createLocalJWKSet(await keySet()), {
      issuer: ISSUER,
      audience: CLIENT_ID,
      typ: 'logout+jwt',
      algorithms: ['ML-DSA-87', 'EdDSA'],
    });
    expect(payload).toMatchObject({
      sub: ACCOUNT,
      sid: FAMILY,
      events: { [OIDC_BACKCHANNEL_LOGOUT_EVENT]: {} },
    });
    expect(payload).not.toHaveProperty('nonce');
  });

  it('keeps Logout Token signing disjoint from access tokens and ID tokens', async () => {
    const SIGNER = 6;
    const signer = getSignerStub(env, config, SIGNER);
    const logout = logoutTokenClaims(config, input, nowSeconds());
    if (logout === null) throw new Error('no logout claims');
    const auth = (method: string) => fixtureRpcAuth('signer', method, SIGNER);
    const refused = { status: 'refused', reason: 'invalid_claims' };
    expect(await signer.signLogoutToken(logout, auth('signLogoutToken'))).toMatchObject({
      status: 'signed',
    });
    expect(
      await signer.signLogoutToken({ ...logout, nonce: 'n1' }, auth('signLogoutToken'))
    ).toEqual(refused);
    expect(
      await signer.signLogoutToken({ ...logout, exp: logout.iat + 121 }, auth('signLogoutToken'))
    ).toEqual(refused);
    expect(
      await signer.signLogoutToken(
        { ...logout, events: { [OIDC_BACKCHANNEL_LOGOUT_EVENT]: {}, other: {} } },
        auth('signLogoutToken')
      )
    ).toEqual(refused);
    expect(await signer.signLogoutToken(claims(), auth('signLogoutToken'))).toEqual(refused);
    expect(await signer.signIdToken(logout, auth('signIdToken'))).toEqual(refused);
    expect(await signer.sign(logout, auth('sign'))).toEqual(refused);
    expect(await signer.signLogoutToken(logout, auth('signIdToken'))).toEqual({
      status: 'refused',
      reason: 'unauthorized',
    });
  });
});
