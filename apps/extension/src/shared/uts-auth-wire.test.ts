/* eslint-disable max-lines, max-params, vitest/max-expects -- one wire fixture set covers authorize, mint, profile and revoke */
import {
  KILO_EXTENSION_RELEASE_REDIRECT_URIS,
  UTS_REFRESH_TOKEN_PREFIX,
  decodeBase64Url,
  encodeBase64Url,
} from '@kilocode/uts-contracts';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  authorizationCode,
  authorize,
  generateDeviceKey,
  mintTokens,
  readProfile,
  revokeGrant,
  targetResources,
} from './uts-auth-wire';
import type { ExtensionUtsScope } from './uts-scopes';
import { EXTENSION_ORG_AGENT_SCOPES, EXTENSION_UTS_SCOPE_LIST } from './uts-scopes';
import type { UtsTarget } from './uts-target';
import { UTS_TARGETS } from './uts-target';

const REQUESTED_SCOPES = EXTENSION_UTS_SCOPE_LIST.slice(0, 8);

function firstRequestedScope(): ExtensionUtsScope {
  const [scope] = REQUESTED_SCOPES;
  if (scope === undefined) {
    throw new Error('the extension requests at least one scope');
  }
  return scope;
}

const { dev, production } = UTS_TARGETS;
const state = 'local-state';
const code = 'A'.repeat(43);
const chrome = 'https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/kilo-account';
const firefox =
  'https://0123456789abcdef0123456789abcdef01234567.extensions.allizom.org/kilo-account';
const release = KILO_EXTENSION_RELEASE_REDIRECT_URIS;
const releaseChrome = release[0] ?? '';
const params = new URLSearchParams({ code, iss: dev.issuer, state });
const canonical = `${UTS_REFRESH_TOKEN_PREFIX}${'A'.repeat(65)}`;
const subject = 'synthetic-browser-account';

function callbackFor(target: UtsTarget, redirect: string) {
  return ({ url }: { url: string }): Promise<string> => {
    const authorization = new URL(url);
    const returned = new URL(redirect);
    returned.searchParams.set('state', String(authorization.searchParams.get('state')));
    returned.searchParams.set('iss', target.issuer);
    returned.searchParams.set('code', code);
    return Promise.resolve(returned.href);
  };
}

// eslint-disable-next-line max-params -- mirrors authorize's optional organization and login hint
async function authorizationUrl(
  target: UtsTarget,
  redirect: string,
  organizationId?: string,
  loginHint?: string
) {
  const launch = vi.fn(callbackFor(target, redirect));
  const result = await authorize(
    target,
    { getRedirectURL: () => redirect, launchWebAuthFlow: launch },
    await generateDeviceKey(),
    new AbortController().signal,
    organizationId,
    loginHint
  );
  const sent = new URL(String(launch.mock.calls[0]?.[0].url));
  return { launch, result, sent };
}

const audienceOf = (scope: string): string => scope.slice(0, scope.indexOf(':'));

function accessToken(
  target: UtsTarget,
  environment = target.environment,
  override: {
    aud?: string;
    cnf?: { jkt?: string };
    env?: string;
    iss?: string;
    org?: string;
    scope?: string;
    sso_org?: string;
    future_claim?: string;
  } = {},
  scope = firstRequestedScope()
): string {
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    aud: audienceOf(scope),
    client_id: 'kilo-extension',
    env: environment,
    exp: now + 600,
    iat: now,
    iss: target.issuer,
    jti: crypto.randomUUID(),
    scope,
    sid: crypto.randomUUID(),
    sub: subject,
    ...override,
  };
  const payload = encodeBase64Url(new TextEncoder().encode(JSON.stringify(claims)));
  return `header.${payload}.signature`;
}

function orgTokenBody(target: UtsTarget, organizationId: string) {
  const issued = EXTENSION_ORG_AGENT_SCOPES.map(scope => {
    const token = accessToken(target, target.environment, { org: organizationId }, scope);
    return {
      access_token: token,
      audience: audienceOf(scope),
      expires_in: 600,
      scope,
      token_type: 'Bearer' as const,
    };
  });
  const [first] = issued;
  if (first === undefined) {
    throw new Error('an organization grant names at least one scope');
  }
  return {
    access_token: first.access_token,
    expires_in: 600,
    issued_tokens: issued,
    scope: first.scope,
    token_type: 'Bearer',
  };
}

function tokenBody(target: UtsTarget, withRefreshToken = false, jwt?: string) {
  const issued = REQUESTED_SCOPES.map((scope, index) => {
    const token =
      index === 0 && jwt !== undefined ? jwt : accessToken(target, target.environment, {}, scope);
    return {
      access_token: token,
      audience: audienceOf(scope),
      expires_in: 600,
      scope,
      token_type: 'Bearer' as const,
    };
  });
  const [first] = issued;
  if (first === undefined) {
    throw new Error('the extension requests at least one scope');
  }
  return {
    access_token: first.access_token,
    expires_in: 600,
    issued_tokens: issued,
    scope: first.scope,
    token_type: 'Bearer',
    ...(withRefreshToken ? { refresh_token: canonical, refresh_token_expires_in: 3600 } : {}),
  };
}

describe('authorization response', () => {
  it('accepts a correlated Chrome callback', () => {
    expect(authorizationCode(dev, `${chrome}?${params}`, chrome, state)).toBe(code);
  });

  it('accepts a correlated Firefox callback', () => {
    expect(authorizationCode(dev, `${firefox}?${params}`, firefox, state)).toBe(code);
  });

  it('refuses wrong destinations, altered correlation and duplicate or ambiguous fields', () => {
    for (const callback of [
      `${chrome}/?${params}`,
      `${chrome}?${params}#`,
      `${chrome}?${params}&state=${state}`,
      `${chrome}?${params}&iss=${dev.issuer}`,
      `${chrome}?${params}&code=${code}`,
      `${chrome}?${params}&error=access_denied`,
      `${chrome}?${new URLSearchParams({ code, iss: dev.issuer, state: 'other' })}`,
      `${chrome}?${new URLSearchParams({ code, iss: 'https://wrong.example', state })}`,
      `${chrome}?${new URLSearchParams({ code, state })}`,
      `https://foreign.example/kilo-account?${params}`,
    ]) {
      expect(() => authorizationCode(dev, callback, chrome, state)).toThrow('callback');
    }
  });

  it('refuses a response from the other environment', () => {
    const productionRedirect = releaseChrome;
    const devResponseForProduction = new URLSearchParams({
      code,
      iss: production.issuer,
      state,
    });
    expect(() =>
      authorizationCode(dev, `${chrome}?${devResponseForProduction}`, chrome, state)
    ).toThrow('callback');
    const productionResponse = new URLSearchParams({ code, iss: production.issuer, state });
    expect(
      authorizationCode(
        production,
        `${productionRedirect}?${productionResponse}`,
        productionRedirect,
        state
      )
    ).toBe(code);
    expect(() => authorizationCode(production, `${chrome}?${params}`, chrome, state)).toThrow(
      'callback'
    );
  });

  it('acknowledges only a correlated denial', () => {
    const denial = new URLSearchParams({ error: 'access_denied', iss: dev.issuer, state });
    expect(() => authorizationCode(dev, `${chrome}?${denial}`, chrome, state)).toThrow('denied');
    expect(() => authorizationCode(dev, `${chrome}?${denial}`, chrome, 'different')).toThrow(
      'callback'
    );
  });
});

describe('browser authorization', () => {
  it('holds a nonextractable private key', async () => {
    const keys = await generateDeviceKey();
    expect(keys.privateKey.extractable).toBe(false);
    await expect(crypto.subtle.exportKey('jwk', keys.privateKey)).rejects.toThrow(/extractable/u);
  });

  it('launches S256 authorization bound to the development issuer and resource', async () => {
    const { launch, result, sent } = await authorizationUrl(dev, chrome);
    const challenge = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(result.code_verifier)
    );
    const nonceMatcher: unknown = expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u);
    expect(launch).toHaveBeenCalledWith({ interactive: true, url: sent.href });
    expect(`${sent.origin}${sent.pathname}`).toBe(`${dev.issuer}/authorize`);
    expect(
      Object.fromEntries([...sent.searchParams].filter(([name]) => name !== 'resource'))
    ).toStrictEqual({
      client_id: 'kilo-extension',
      code_challenge: encodeBase64Url(new Uint8Array(challenge)),
      code_challenge_method: 'S256',
      dpop_jkt: nonceMatcher,
      redirect_uri: chrome,
      response_type: 'code',
      scope: EXTENSION_UTS_SCOPE_LIST.join(' '),
      state: nonceMatcher,
    });
    expect(sent.searchParams.getAll('resource')).toStrictEqual([
      ...targetResources(dev, EXTENSION_UTS_SCOPE_LIST),
    ]);
    expect(sent.searchParams.get('state')).not.toBe(result.code_verifier);
    expect(result).toMatchObject({ code, redirect_uri: chrome });
  });

  it('launches production authorization with the pinned issuer and resource', async () => {
    const redirect = releaseChrome;
    const { sent } = await authorizationUrl(production, redirect);
    expect(`${sent.origin}${sent.pathname}`).toBe(`${production.issuer}/authorize`);
    expect(sent.searchParams.get('redirect_uri')).toBe(redirect);
    expect(sent.searchParams.getAll('resource')).toStrictEqual([
      ...targetResources(production, EXTENSION_UTS_SCOPE_LIST),
    ]);
  });

  it('asks for one organization and only its Cloud Agent scopes', async () => {
    const organizationId = crypto.randomUUID();
    const { sent } = await authorizationUrl(production, releaseChrome, organizationId);

    expect(sent.searchParams.get('org')).toBe(organizationId);
    expect(sent.searchParams.get('scope')).toBe(EXTENSION_ORG_AGENT_SCOPES.join(' '));
    expect(sent.searchParams.getAll('resource')).toStrictEqual([
      ...targetResources(production, EXTENSION_ORG_AGENT_SCOPES),
    ]);
  });

  it('names the signed-in address as the login hint, trimmed', async () => {
    const { sent } = await authorizationUrl(
      production,
      releaseChrome,
      crypto.randomUUID(),
      '  user@example.com '
    );

    expect(sent.searchParams.get('login_hint')).toBe('user@example.com');
  });

  it.each([undefined, '', '   '])('omits the login hint for %j', async loginHint => {
    const { sent } = await authorizationUrl(production, releaseChrome, undefined, loginHint);

    expect(sent.searchParams.has('login_hint')).toBe(false);
  });

  it('refuses the other environment’s callback identity before launching a browser', async () => {
    const launches = await Promise.all(
      (
        [
          [dev, release[0]],
          [dev, release[1]],
          [production, chrome],
          [production, firefox],
          [production, 'https://evil.example/kilo-account'],
        ] as const
      ).map(async ([target, redirect]) => {
        const launch = vi.fn<() => Promise<string>>();
        await expect(
          authorize(
            target,
            { getRedirectURL: () => String(redirect), launchWebAuthFlow: launch },
            await generateDeviceKey(),
            new AbortController().signal
          )
        ).rejects.toMatchObject({ reason: 'callback' });
        return launch.mock.calls.length;
      })
    );
    expect(launches).toStrictEqual([0, 0, 0, 0, 0]);
  });

  it('reports browser cancellation', async () => {
    const launch = vi.fn<() => Promise<string>>().mockRejectedValue(new Error('cancelled'));
    await expect(
      authorize(
        dev,
        { getRedirectURL: () => chrome, launchWebAuthFlow: launch },
        await generateDeviceKey(),
        new AbortController().signal
      )
    ).rejects.toMatchObject({ reason: 'browser' });
  });

  it('does not launch a browser window for an abandoned sign-in', async () => {
    const launch = vi.fn<() => Promise<string>>();
    const flow = authorize(
      dev,
      { getRedirectURL: () => chrome, launchWebAuthFlow: launch },
      await generateDeviceKey(),
      AbortSignal.abort()
    );
    await expect(flow).rejects.toMatchObject({ name: 'AbortError' });
    expect(launch).not.toHaveBeenCalled();
  });
});

function installIssuer() {
  const requests: { body: URLSearchParams; url: string }[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const body = new URLSearchParams(await request.text());
    requests.push({ body, url: request.url });
    if (new URL(request.url).pathname !== '/token') {
      return new Response(null, { status: 200 });
    }
    const target = request.url === `${production.issuer}/token` ? production : dev;
    return Response.json(tokenBody(target, body.get('grant_type') === 'authorization_code'));
  };
  vi.stubGlobal('fetch', fetcher);
  return { requests };
}

describe('token exchange per environment', () => {
  it('mints a development grant only at the development issuer', async () => {
    const issuer = installIssuer();
    const minted = await mintTokens(dev, await generateDeviceKey(), {
      fields: {
        code,
        code_verifier: 'v'.repeat(43),
        grant_type: 'authorization_code',
        redirect_uri: chrome,
      },
      scopes: REQUESTED_SCOPES,
    });
    expect(minted.account.subject).toBe(subject);
    expect([...minted.tokens.keys()]).toStrictEqual([...REQUESTED_SCOPES]);
    expect(issuer.requests.map(request => request.url)).toStrictEqual([`${dev.issuer}/token`]);
    expect(issuer.requests[0]?.body.getAll('resource')).toStrictEqual([
      ...targetResources(dev, REQUESTED_SCOPES),
    ]);
    expect(issuer.requests[0]?.body.get('scope')).toBe(REQUESTED_SCOPES.join(' '));
  });

  it.each([
    ['issuer', { iss: dev.issuer }],
    ['environment', { env: dev.environment }],
    ['audience', { aud: 'gateway' }],
  ])('refuses a production grant whose %s claim names another target', async (_claim, override) => {
    const jwt = accessToken(production, production.environment, override);
    vi.stubGlobal('fetch', () => Promise.resolve(Response.json(tokenBody(production, false, jwt))));
    await expect(
      mintTokens(production, await generateDeviceKey(), {
        fields: { grant_type: 'refresh_token', refresh_token: canonical },
        scopes: REQUESTED_SCOPES,
      })
    ).rejects.toMatchObject({ reason: 'issuer' });
  });

  it('refuses a grant whose access token payload is not JSON', async () => {
    const malformed = `header.${encodeBase64Url(new TextEncoder().encode('{'))}.signature`;
    vi.stubGlobal('fetch', () =>
      Promise.resolve(Response.json(tokenBody(production, false, malformed)))
    );
    await expect(
      mintTokens(production, await generateDeviceKey(), {
        fields: { grant_type: 'refresh_token', refresh_token: canonical },
        scopes: REQUESTED_SCOPES,
      })
    ).rejects.toMatchObject({ reason: 'issuer' });
  });

  it('refuses a response that omits a requested scope', async () => {
    const body = tokenBody(production);
    vi.stubGlobal('fetch', () =>
      Promise.resolve(Response.json({ ...body, issued_tokens: body.issued_tokens.slice(0, -1) }))
    );
    await expect(
      mintTokens(production, await generateDeviceKey(), {
        fields: { grant_type: 'refresh_token', refresh_token: canonical },
        scopes: REQUESTED_SCOPES,
      })
    ).rejects.toMatchObject({ reason: 'issuer' });
  });

  it('treats a stored grant that cannot reach the requested scopes as expired', async () => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve(
        Response.json(
          { error: 'invalid_scope', error_description: 'a requested scope is not granted' },
          { status: 400 }
        )
      )
    );

    await expect(
      mintTokens(production, await generateDeviceKey(), {
        fields: { grant_type: 'refresh_token', refresh_token: canonical },
        scopes: REQUESTED_SCOPES,
      })
    ).rejects.toMatchObject({ reason: 'expired' });
  });

  it('mints an organization-bound token only for its own organization', async () => {
    const organizationId = crypto.randomUUID();
    const keys = await generateDeviceKey();
    vi.stubGlobal('fetch', () =>
      Promise.resolve(Response.json(orgTokenBody(production, organizationId)))
    );
    const minted = await mintTokens(production, keys, {
      fields: { grant_type: 'refresh_token', refresh_token: canonical },
      organizationId,
      scopes: EXTENSION_ORG_AGENT_SCOPES,
    });
    expect([...minted.tokens.keys()]).toStrictEqual([...EXTENSION_ORG_AGENT_SCOPES]);
    expect(minted.account.grantId).toBeDefined();

    vi.stubGlobal('fetch', () =>
      Promise.resolve(Response.json(orgTokenBody(production, crypto.randomUUID())))
    );
    await expect(
      mintTokens(production, keys, {
        fields: { grant_type: 'refresh_token', refresh_token: canonical },
        organizationId,
        scopes: EXTENSION_ORG_AGENT_SCOPES,
      })
    ).rejects.toMatchObject({ reason: 'issuer' });
  });

  it('refreshes and revokes against the target environment only', async () => {
    const issuer = installIssuer();
    await mintTokens(production, await generateDeviceKey(), {
      fields: { grant_type: 'refresh_token', refresh_token: canonical },
      scopes: REQUESTED_SCOPES,
    });
    await revokeGrant(production, canonical);
    await revokeGrant(dev, canonical);
    expect(issuer.requests.map(request => request.url)).toStrictEqual([
      `${production.issuer}/token`,
      `${production.issuer}/revoke`,
      `${dev.issuer}/revoke`,
    ]);
    expect(issuer.requests[0]?.body.getAll('resource')).toStrictEqual([
      ...targetResources(production, REQUESTED_SCOPES),
    ]);
  });

  it('accepts sso_org and unknown future claims on issued UTS access tokens', async () => {
    const organizationId = crypto.randomUUID();
    const issued = REQUESTED_SCOPES.map(scope => ({
      access_token: accessToken(
        production,
        production.environment,
        { future_claim: 'v2', sso_org: organizationId },
        scope
      ),
      audience: audienceOf(scope),
      expires_in: 600,
      scope,
      token_type: 'Bearer' as const,
    }));
    const first = issued.at(0);
    const body = {
      access_token: first?.access_token,
      expires_in: 600,
      issued_tokens: issued,
      scope: first?.scope,
      token_type: 'Bearer',
    };
    vi.stubGlobal('fetch', () => Promise.resolve(Response.json(body)));
    const minted = await mintTokens(production, await generateDeviceKey(), {
      fields: { grant_type: 'refresh_token', refresh_token: canonical },
      scopes: REQUESTED_SCOPES,
    });
    expect([...minted.tokens.keys()]).toStrictEqual([...REQUESTED_SCOPES]);
  });
});

const proofClaimsSchema = z.object({ nonce: z.string().optional() });

/** An issuer of its own, so the nonce one test leaves behind never reaches another. */
const nonceTarget = (): UtsTarget => ({
  ...production,
  issuer: `https://${crypto.randomUUID()}.uts.example.test`,
});

const nonceChallenge = (fresh?: string) =>
  Response.json(
    { error: 'use_dpop_nonce' },
    { headers: fresh === undefined ? {} : { 'DPoP-Nonce': fresh }, status: 400 }
  );

/**
 * Answers the first `/token` calls with `firstAnswers` in order and every later call by its
 * 1-based number; returns the nonce each proof carried.
 */
function nonceIssuer(
  answer: (call: number) => Response,
  ...firstAnswers: Response[]
): (string | undefined)[] {
  const nonces: (string | undefined)[] = [];
  const fetcher: typeof fetch = (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const [, claims = ''] = (request.headers.get('DPoP') ?? '').split('.');
    const proof: unknown = JSON.parse(new TextDecoder().decode(decodeBase64Url(claims)));
    nonces.push(proofClaimsSchema.parse(proof).nonce);
    return Promise.resolve(firstAnswers[nonces.length - 1] ?? answer(nonces.length));
  };
  vi.stubGlobal('fetch', fetcher);
  return nonces;
}

describe('rfc 9449 dpop server nonce', () => {
  const refresh: Parameters<typeof mintTokens>[2] = {
    fields: { grant_type: 'refresh_token', refresh_token: canonical },
    scopes: REQUESTED_SCOPES,
  };

  it('answers a use_dpop_nonce refusal once with its nonce and proves the next mint with the latest one', async () => {
    const target = nonceTarget();
    const keys = await generateDeviceKey();
    const nonces = nonceIssuer(
      call => Response.json(tokenBody(target), { headers: { 'DPoP-Nonce': `nonce-${call}` } }),
      nonceChallenge('nonce-1')
    );

    const minted = await mintTokens(target, keys, refresh);
    expect([...minted.tokens.keys()]).toStrictEqual([...REQUESTED_SCOPES]);
    await mintTokens(target, keys, refresh);

    expect(nonces).toStrictEqual([undefined, 'nonce-1', 'nonce-2']);
  });

  it('stops after one retry when the issuer refuses the fresh nonce too', async () => {
    const target = nonceTarget();
    const keys = await generateDeviceKey();
    const nonces = nonceIssuer(call => nonceChallenge(`nonce-${call}`));

    await expect(mintTokens(target, keys, refresh)).rejects.toMatchObject({ reason: 'issuer' });

    expect(nonces).toStrictEqual([undefined, 'nonce-1']);
  });

  it('does not retry a use_dpop_nonce refusal that names no nonce', async () => {
    const target = nonceTarget();
    const keys = await generateDeviceKey();
    const nonces = nonceIssuer(() => nonceChallenge());

    await expect(mintTokens(target, keys, refresh)).rejects.toMatchObject({ reason: 'issuer' });

    expect(nonces).toStrictEqual([undefined]);
  });
});

const dpopHeaderSchema = z.object({
  alg: z.string(),
  jwk: z.object({
    crv: z.string(),
    kty: z.string(),
    // eslint-disable-next-line id-length -- RFC 7518 JWK member.
    x: z.string(),
    // eslint-disable-next-line id-length -- RFC 7518 JWK member.
    y: z.string(),
  }),
  typ: z.string(),
});

describe('dpop p-384 upgrade with legacy p-256 compatibility', () => {
  const refresh: Parameters<typeof mintTokens>[2] = {
    fields: { grant_type: 'refresh_token', refresh_token: canonical },
    scopes: REQUESTED_SCOPES,
  };

  async function captureAndVerifyProof(keys: CryptoKeyPair) {
    let capturedProof = '';
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      capturedProof = request.headers.get('DPoP') ?? '';
      return Promise.resolve(Response.json(tokenBody(dev)));
    });
    await mintTokens(dev, keys, refresh);
    const [encodedHeader = '', encodedClaims = '', encodedSig = ''] = capturedProof.split('.');
    const header = dpopHeaderSchema.parse(
      JSON.parse(new TextDecoder().decode(decodeBase64Url(encodedHeader)))
    );
    const hash = header.jwk.crv === 'P-384' ? 'SHA-384' : 'SHA-256';
    const verified = await crypto.subtle.verify(
      { hash, name: 'ECDSA' },
      keys.publicKey,
      decodeBase64Url(encodedSig),
      new TextEncoder().encode(`${encodedHeader}.${encodedClaims}`)
    );
    return { header, verified };
  }

  it('generates p-384 keys by default and signs verifiable es384 dpop proofs', async () => {
    const keys = await generateDeviceKey();
    const { header, verified } = await captureAndVerifyProof(keys);
    expect(header.alg).toBe('ES384');
    expect(header.typ).toBe('dpop+jwt');
    expect(header.jwk.crv).toBe('P-384');
    expect(header.jwk.x).toHaveLength(64);
    expect(header.jwk.y).toHaveLength(64);
    expect(verified).toBe(true);
  });

  it('continues signing verifiable es256 dpop proofs for already-enrolled p-256 device keys', async () => {
    const legacyKeys = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['sign', 'verify']
    );
    const { header, verified } = await captureAndVerifyProof(legacyKeys);
    expect(header.alg).toBe('ES256');
    expect(header.typ).toBe('dpop+jwt');
    expect(header.jwk.crv).toBe('P-256');
    expect(header.jwk.x).toHaveLength(43);
    expect(header.jwk.y).toHaveLength(43);
    expect(verified).toBe(true);
  });
});

const ecJwkSchema = z.object({
  crv: z.string(),
  kty: z.string(),
  // eslint-disable-next-line id-length -- RFC 7518 JWK member.
  x: z.string(),
  // eslint-disable-next-line id-length -- RFC 7518 JWK member.
  y: z.string(),
});

const profileProofClaimsSchema = z.object({
  ath: z.string(),
  htm: z.string(),
  htu: z.string(),
  iat: z.number().int(),
  jti: z.string(),
});

async function sha256Base64Url(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return encodeBase64Url(new Uint8Array(digest));
}

async function jktOfJwk(jwk: z.infer<typeof ecJwkSchema>): Promise<string> {
  return sha256Base64Url(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y }));
}

async function jktOf(keys: CryptoKeyPair): Promise<string> {
  return jktOfJwk(ecJwkSchema.parse(await crypto.subtle.exportKey('jwk', keys.publicKey)));
}

async function curveKeys(crv: 'P-384' | 'P-256'): Promise<CryptoKeyPair> {
  return crv === 'P-384'
    ? generateDeviceKey()
    : crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
}

function tokenBodyWithConfirmation(
  target: UtsTarget,
  tokenType: 'Bearer' | 'DPoP',
  cnf?: { readonly jkt: string }
) {
  const issued = REQUESTED_SCOPES.map(scope => ({
    access_token: accessToken(
      target,
      target.environment,
      cnf === undefined ? {} : { cnf: { jkt: cnf.jkt } },
      scope
    ),
    audience: audienceOf(scope),
    expires_in: 600,
    scope,
    token_type: tokenType,
  }));
  const [first] = issued;
  if (first === undefined) {
    throw new Error('the extension requests at least one scope');
  }
  return {
    access_token: first.access_token,
    expires_in: 600,
    issued_tokens: issued,
    scope: first.scope,
    token_type: tokenType,
  };
}

describe('rfc 9449 token type and confirmation', () => {
  const refresh: Parameters<typeof mintTokens>[2] = {
    fields: { grant_type: 'refresh_token', refresh_token: canonical },
    scopes: REQUESTED_SCOPES,
  };

  it('preserves DPoP and Bearer token types from the token response', async () => {
    const keys = await generateDeviceKey();
    const jkt = await jktOf(keys);
    vi.stubGlobal('fetch', () =>
      Promise.resolve(Response.json(tokenBodyWithConfirmation(dev, 'DPoP', { jkt })))
    );
    const dpopMinted = await mintTokens(dev, keys, refresh);
    expect([...dpopMinted.tokens.values()].map(token => token.tokenType)).toStrictEqual(
      REQUESTED_SCOPES.map(() => 'DPoP')
    );
    expect(dpopMinted.account).not.toHaveProperty('confirmation');

    vi.stubGlobal('fetch', () =>
      Promise.resolve(Response.json(tokenBodyWithConfirmation(dev, 'Bearer')))
    );
    const bearerMinted = await mintTokens(dev, keys, refresh);
    expect([...bearerMinted.tokens.values()].map(token => token.tokenType)).toStrictEqual(
      REQUESTED_SCOPES.map(() => 'Bearer')
    );
  });

  it('accepts a DPoP token without a confirmation for compatibility', async () => {
    const keys = await generateDeviceKey();
    vi.stubGlobal('fetch', () =>
      Promise.resolve(Response.json(tokenBodyWithConfirmation(dev, 'DPoP')))
    );
    const minted = await mintTokens(dev, keys, refresh);
    expect([...minted.tokens.values()].map(token => token.tokenType)).toStrictEqual(
      REQUESTED_SCOPES.map(() => 'DPoP')
    );
  });

  it('rejects a DPoP token whose confirmation names another key', async () => {
    const keys = await generateDeviceKey();
    const otherJkt = await jktOf(await generateDeviceKey());
    vi.stubGlobal('fetch', () =>
      Promise.resolve(Response.json(tokenBodyWithConfirmation(dev, 'DPoP', { jkt: otherJkt })))
    );
    await expect(mintTokens(dev, keys, refresh)).rejects.toMatchObject({ reason: 'issuer' });
  });

  it('rejects a Bearer token that carries a confirmation claim', async () => {
    const keys = await generateDeviceKey();
    const jkt = await jktOf(keys);
    vi.stubGlobal('fetch', () =>
      Promise.resolve(Response.json(tokenBodyWithConfirmation(dev, 'Bearer', { jkt })))
    );
    await expect(mintTokens(dev, keys, refresh)).rejects.toMatchObject({ reason: 'issuer' });
  });
});

describe('dpop profile requests', () => {
  const account = { grantId: crypto.randomUUID(), subject };
  const profileToken = 'synthetic-profile-access-token';

  function captureProfileRequests() {
    const requests: { authorization: string | null; dpop: string | null; url: string }[] = [];
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      requests.push({
        authorization: request.headers.get('Authorization'),
        dpop: request.headers.get('DPoP'),
        url: request.url,
      });
      return Promise.resolve(
        Response.json({ user: { email: 'synthetic@example.test', id: subject } })
      );
    });
    return requests;
  }

  async function verifyProof(keys: CryptoKeyPair, proof: string) {
    const [encodedHeader = '', encodedClaims = '', encodedSig = ''] = proof.split('.');
    const header = dpopHeaderSchema.parse(
      JSON.parse(new TextDecoder().decode(decodeBase64Url(encodedHeader)))
    );
    const claims = profileProofClaimsSchema.parse(
      JSON.parse(new TextDecoder().decode(decodeBase64Url(encodedClaims)))
    );
    const hash = header.alg === 'ES384' ? 'SHA-384' : 'SHA-256';
    const verified = await crypto.subtle.verify(
      { hash, name: 'ECDSA' },
      keys.publicKey,
      decodeBase64Url(encodedSig),
      new TextEncoder().encode(`${encodedHeader}.${encodedClaims}`)
    );
    return { claims, header, verified };
  }

  it.each([
    ['P-384', 'ES384'],
    ['P-256', 'ES256'],
  ] as const)(
    'sends Authorization: DPoP and a verifiable %s proof for the profile request',
    async (crv, alg) => {
      const keys = await curveKeys(crv);
      const requests = captureProfileRequests();
      await expect(
        readProfile(dev, profileToken, account, { keys, tokenType: 'DPoP' })
      ).resolves.toBe('synthetic@example.test');

      expect(requests).toHaveLength(1);
      const request = requests[0];
      expect(request?.url).toBe(`${dev.apiBaseUrl}/api/profile`);
      expect(request?.authorization).toBe(`DPoP ${profileToken}`);
      expect(request?.dpop).not.toBeNull();

      const { claims, header, verified } = await verifyProof(keys, request?.dpop ?? '');
      expect(header.typ).toBe('dpop+jwt');
      expect(header.alg).toBe(alg);
      expect(header.jwk.crv).toBe(crv);
      expect(await jktOfJwk(header.jwk)).toBe(await jktOf(keys));
      expect(verified).toBe(true);
      expect(claims.htm).toBe('GET');
      expect(claims.htu).toBe(`${dev.apiBaseUrl}/api/profile`);
      expect(claims.htu).not.toContain('?');
      expect(claims.htu).not.toContain('#');
      expect(claims.iat).toBeGreaterThan(0);
      expect(claims.jti).toMatch(/^[A-Za-z0-9_-]{43}$/u);
      expect(claims.ath).toBe(await sha256Base64Url(profileToken));
    }
  );

  it('fails closed when a DPoP profile request has no device keys', async () => {
    const requests = captureProfileRequests();
    await expect(
      readProfile(dev, profileToken, account, { tokenType: 'DPoP' })
    ).rejects.toMatchObject({ reason: 'profile' });
    expect(requests).toStrictEqual([]);
  });

  it('keeps three-argument callers on Authorization: Bearer without a DPoP header', async () => {
    const requests = captureProfileRequests();
    await expect(readProfile(dev, profileToken, account)).resolves.toBe('synthetic@example.test');
    expect(requests).toStrictEqual([
      {
        authorization: `Bearer ${profileToken}`,
        dpop: null,
        url: `${dev.apiBaseUrl}/api/profile`,
      },
    ]);
  });

  it('keeps explicit Bearer auth on Authorization: Bearer without a DPoP header', async () => {
    const requests = captureProfileRequests();
    await expect(readProfile(dev, profileToken, account, { tokenType: 'Bearer' })).resolves.toBe(
      'synthetic@example.test'
    );
    expect(requests).toStrictEqual([
      {
        authorization: `Bearer ${profileToken}`,
        dpop: null,
        url: `${dev.apiBaseUrl}/api/profile`,
      },
    ]);
  });
});
