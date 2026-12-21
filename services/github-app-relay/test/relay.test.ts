import {
  GITHUB_RELAY_ERROR_HEADER,
  GITHUB_RELAY_UPSTREAM_HEADER,
  GITHUB_RELAY_UPSTREAM_VALUE,
  STS_GITHUB_APP_RELAY,
  STS_GITHUB_APP_RELAY_INSTALLATIONS,
  STS_GITHUB_APP_RELAY_STS_MINT,
  STS_INTERNAL_WORKLOAD,
} from '@kilocode/sts-contracts';
import { createVerifier, type JwksSource } from '@kilocode/verify';
import { SignJWT, calculateJwkThumbprint, exportJWK, generateKeyPair, jwtVerify } from 'jose';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { beforeAll, describe, expect, it } from 'vitest';
import { signAppJwt } from '../../sts/src/github/app-jwt';
import { GithubAppTokens } from '../../sts/src/github/app-tokens';
import {
  RELAY_AUTHORIZATION_HEADER,
  createRelay,
  type RelayDeps,
  type RelayLog,
  type RelayRequest,
  type StsVerifier,
} from '../src/relay';
import { createRelayServer } from '../src/server';
import {
  BodyTooLargeError,
  MAX_STS_MINT_BODY_BYTES,
  isStsAppAssertion,
  matchStsGithubAppTarget,
  stsAppAssertionInstallation,
} from '../src/sts-github-app';

const PRODUCTION_ISSUER = 'https://sts.test';
const DEVELOPMENT_ISSUER = 'https://sts-development.test';
const INSTALLATION_TOKEN = ['ghs', 'installationtokenvalue'].join('_');

type Issuer = {
  issuer: string;
  environment: 'development' | 'production';
  kid: string;
  key: CryptoKey;
  jwks: JwksSource;
};

async function issuer(url: string, environment: Issuer['environment']): Promise<Issuer> {
  const { privateKey, publicKey } = await generateKeyPair('EdDSA', { extractable: true });
  const jwk = await exportJWK(publicKey);
  const kid = await calculateJwkThumbprint(jwk);
  const body = { keys: [{ ...jwk, kid, alg: 'EdDSA', use: 'sig' }] };
  return {
    issuer: url,
    environment,
    kid,
    key: privateKey,
    jwks: async () => ({ body, age: 0, oldestAge: 0 }),
  };
}

let production: Issuer;
let development: Issuer;
beforeAll(async () => {
  production = await issuer(PRODUCTION_ISSUER, 'production');
  development = await issuer(DEVELOPMENT_ISSUER, 'development');
});

async function stsToken(from: Issuer, overrides: Record<string, unknown> = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return await new SignJWT({
    iss: from.issuer,
    exp: now + 300,
    aud: STS_GITHUB_APP_RELAY_STS_MINT.audience,
    sub: `service:${STS_INTERNAL_WORKLOAD}`,
    client_id: STS_INTERNAL_WORKLOAD,
    iat: now,
    jti: crypto.randomUUID(),
    scope: STS_GITHUB_APP_RELAY_STS_MINT.scope,
    req: STS_INTERNAL_WORKLOAD,
    env: from.environment,
    ...overrides,
  })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid: from.kid })
    .sign(from.key);
}

function verifierOf(from: Issuer): StsVerifier {
  return {
    issuer: from.issuer,
    environment: from.environment,
    verifier: createVerifier({
      audience: STS_GITHUB_APP_RELAY_STS_MINT.audience,
      environment: from.environment,
      resourceMetadataUrl: 'https://github-app-relay.test/.well-known/oauth-protected-resource',
      sts: { issuer: from.issuer, jwks: from.jwks },
    }),
  };
}

type Upstream = { url: string; init: RequestInit };

function setup(
  answer: (url: string, init: RequestInit) => Promise<Response>,
  extra: Partial<RelayDeps> = {}
) {
  const upstream: Upstream[] = [];
  const logs: RelayLog[] = [];
  const relay = createRelay({
    verifiers: [verifierOf(production), verifierOf(development)],
    fetch: async (url, init) => {
      upstream.push({ url, init });
      return await answer(url, init);
    },
    log: line => logs.push({ ...line }),
    waitUntil: promise => void promise.catch(() => undefined),
    ...extra,
  });
  return { relay, upstream, logs };
}

function request(
  target: string,
  headers: Record<string, string>,
  overrides: Partial<RelayRequest> = {}
): RelayRequest {
  return {
    method: 'GET',
    target,
    headers: new Headers(headers),
    hasBody: false,
    signal: new AbortController().signal,
    ...overrides,
  };
}

async function listenLoopback(server: Server): Promise<string> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('expected TCP address');
  return `http://127.0.0.1:${address.port}`;
}

/** A seeded upstream fault: the response stream is already errored when read or cancelled. */
function erroredBody(error = new Error('upstream stream reset')): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.error(error);
    },
  });
}

/** A truncated upstream body: clean EOF in the middle of JSON. */
function truncatedBody(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

/** Delivers one complete body, then aborts the request exactly as the body reaches done. */
function bodyThatAbortsOnDone(encoded: Uint8Array, abort: () => void): ReadableStream<Uint8Array> {
  let pulls = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1;
      if (pulls === 1) {
        controller.enqueue(encoded);
        return;
      }
      controller.close();
      abort();
    },
  });
}

describe('the STS Kilo Maintainer GitHub App routes', () => {
  const STS_SCOPE = STS_GITHUB_APP_RELAY_STS_MINT.scope;
  const STS_INSTALL_PATH = `${STS_GITHUB_APP_RELAY.prefix}/orgs/${STS_GITHUB_APP_RELAY.owner}/installation`;
  const STS_MINT_PATH = `${STS_GITHUB_APP_RELAY.prefix}/app/installations/${STS_GITHUB_APP_RELAY.installationId}/access_tokens`;
  const STS_REVOKE_PATH = `${STS_GITHUB_APP_RELAY.prefix}/installation/token`;
  const STS_NOW = Date.now();
  const STS_EXPIRY = new Date(STS_NOW + 3_600_000).toISOString().replace(/\.\d{3}Z$/, 'Z');

  function stsAppAssertion(claims: Record<string, unknown> = {}, alg = 'RS256'): string {
    const nowSeconds = Math.floor(STS_NOW / 1000);
    const header = Buffer.from(JSON.stringify({ alg, typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({
        iss: STS_GITHUB_APP_RELAY.clientId,
        iat: nowSeconds - 60,
        exp: nowSeconds + 540,
        ...claims,
      })
    ).toString('base64url');
    return `Bearer ${header}.${payload}.signature`;
  }

  async function stsMintToken(
    from: Issuer,
    overrides: Record<string, unknown> = {}
  ): Promise<string> {
    return await stsToken(from, {
      sub: `service:${STS_INTERNAL_WORKLOAD}`,
      client_id: STS_INTERNAL_WORKLOAD,
      req: STS_INTERNAL_WORKLOAD,
      scope: STS_SCOPE,
      ...overrides,
    });
  }

  function jsonBody(value: unknown): {
    hasBody: boolean;
    readBody: (maxBytes: number) => Promise<Uint8Array>;
  } {
    const encoded = new TextEncoder().encode(JSON.stringify(value));
    return {
      hasBody: true,
      readBody: async maxBytes => {
        if (encoded.byteLength > maxBytes) throw new BodyTooLargeError();
        return encoded;
      },
    };
  }

  it('accepts only the App JWT assertion and token expiry within the shared bounds', async () => {
    const nowSeconds = Math.floor(STS_NOW / 1000);
    const iat = nowSeconds - 60;
    const exp = nowSeconds + 600;
    expect(isStsAppAssertion(stsAppAssertion({ iat, exp }), STS_NOW)).toBe(true);
    expect(isStsAppAssertion(stsAppAssertion({ iat, exp: exp + 1 }), STS_NOW)).toBe(false);

    const mint = async (expiresAtMs: number) => {
      const { relay } = setup(
        () =>
          Promise.resolve(
            Response.json(
              {
                token: INSTALLATION_TOKEN,
                expires_at: new Date(expiresAtMs).toISOString(),
                permissions: { contents: 'read', metadata: 'read' },
                repositories: [{ full_name: 'Kilo-Org/kilocode' }],
                repository_selection: 'selected',
              },
              { status: 201 }
            )
          ),
        { now: () => STS_NOW }
      );
      return await relay(
        request(
          STS_MINT_PATH,
          {
            [RELAY_AUTHORIZATION_HEADER]: `Bearer ${await stsMintToken(production)}`,
            authorization: stsAppAssertion(),
          },
          {
            method: 'POST',
            ...jsonBody({ repositories: ['kilocode'], permissions: { contents: 'read' } }),
          }
        )
      );
    };

    expect((await mint(STS_NOW + 3_720_000)).status).toBe(201);
    const rejected = await mint(STS_NOW + 3_720_001);
    expect(rejected.status).toBe(502);
    expect(rejected.headers.get(GITHUB_RELAY_ERROR_HEADER)).toBe('upstream_invalid_response');
  });

  it('relays production STS installation lookup, mint and revoke end to end over HTTP without logging secrets', async () => {
    const { privateKey, publicKey } = await generateKeyPair('RS256', { extractable: true });
    const appJwt = await signAppJwt(privateKey, STS_GITHUB_APP_RELAY.clientId, STS_NOW);
    const prodStsJwt = await stsMintToken(production);
    const issuedToken = ['ghs', 'relayed_synthetic_installation_token_01'].join('_');
    const githubCalls: { method: string; url: string; body: string }[] = [];

    await using github = createServer((req, res) => {
      const { method = 'GET', url = '/', headers } = req;
      if (headers[RELAY_AUTHORIZATION_HEADER] !== undefined) {
        res.writeHead(400).end('relay auth must never reach github');
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        githubCalls.push({ method, url, body });
        if (method === 'GET' && url === '/orgs/Kilo-Org/installation') {
          const auth = headers.authorization ?? '';
          void jwtVerify(auth.slice(7), publicKey, {
            issuer: STS_GITHUB_APP_RELAY.clientId,
            currentDate: new Date(STS_NOW),
          }).then(
            () =>
              res.writeHead(200, { 'content-type': 'application/json' }).end(
                JSON.stringify({
                  id: STS_GITHUB_APP_RELAY.installationId,
                  app_slug: STS_GITHUB_APP_RELAY.appSlug,
                  account: { login: STS_GITHUB_APP_RELAY.owner },
                  extra_secret_field: 'must-be-stripped',
                })
              ),
            () => res.writeHead(401).end()
          );
          return;
        }
        if (
          method === 'POST' &&
          url === `/app/installations/${STS_GITHUB_APP_RELAY.installationId}/access_tokens`
        ) {
          const auth = headers.authorization ?? '';
          void jwtVerify(auth.slice(7), publicKey, {
            issuer: STS_GITHUB_APP_RELAY.clientId,
            currentDate: new Date(STS_NOW),
          }).then(
            () =>
              res.writeHead(201, { 'content-type': 'application/json' }).end(
                JSON.stringify({
                  token: issuedToken,
                  expires_at: STS_EXPIRY,
                  repository_selection: 'selected',
                  repositories: [{ id: 1, full_name: 'Kilo-Org/kilocode', private: false }],
                  permissions: { contents: 'write', metadata: 'read' },
                })
              ),
            () => res.writeHead(401).end()
          );
          return;
        }
        if (
          method === 'DELETE' &&
          url === '/installation/token' &&
          headers.authorization === `token ${issuedToken}`
        ) {
          res.writeHead(204).end();
          return;
        }
        res.writeHead(404).end();
      });
    });
    const githubUrl = await listenLoopback(github);
    const { relay, logs } = setup(
      (url, init) => {
        const parsed = new URL(url);
        return fetch(`${githubUrl}${parsed.pathname}${parsed.search}`, {
          ...init,
          redirect: 'manual',
        });
      },
      { now: () => STS_NOW }
    );
    await using server = createRelayServer(relay);
    const relayUrl = await listenLoopback(server);

    const tokens = new GithubAppTokens(
      `${relayUrl}${STS_GITHUB_APP_RELAY.prefix}`,
      (input, init) => fetch(input, init),
      { token: async () => prodStsJwt, invalidate: () => undefined }
    );
    const lookup = await tokens.installation(
      appJwt,
      STS_GITHUB_APP_RELAY.owner,
      STS_GITHUB_APP_RELAY.appSlug
    );
    expect(lookup).toEqual({
      status: 'ok',
      installation: { installationId: STS_GITHUB_APP_RELAY.installationId },
    });
    const created = await tokens.createInstallationToken(
      appJwt,
      STS_GITHUB_APP_RELAY.installationId,
      ['Kilo-Org/kilocode'],
      { contents: 'write' },
      STS_NOW
    );
    expect(created).toEqual({
      status: 'created',
      token: {
        token: issuedToken,
        expiresAt: Date.parse(STS_EXPIRY),
        repositories: ['Kilo-Org/kilocode'],
        permissions: { contents: 'write', metadata: 'read' },
      },
    });
    expect(await tokens.revokeInstallationToken(issuedToken)).toBe(true);

    expect(githubCalls).toEqual([
      { method: 'GET', url: '/orgs/Kilo-Org/installation', body: '' },
      {
        method: 'POST',
        url: `/app/installations/${STS_GITHUB_APP_RELAY.installationId}/access_tokens`,
        body: JSON.stringify({ repositories: ['kilocode'], permissions: { contents: 'write' } }),
      },
      { method: 'DELETE', url: '/installation/token', body: '' },
    ]);
    expect(
      logs.map(({ method, route, caller, environment, status, reason }) => [
        method,
        route,
        caller,
        environment,
        status,
        reason,
      ])
    ).toEqual([
      ['GET', 'sts-installation', 'sts', 'production', 200, null],
      ['POST', 'sts-access-tokens', 'sts', 'production', 201, null],
      ['DELETE', 'sts-revoke', 'sts', 'production', 204, null],
    ]);
    const logged = JSON.stringify(logs);
    for (const secret of [prodStsJwt, appJwt, issuedToken, 'kilocode', 'must-be-stripped']) {
      expect(logged).not.toContain(secret);
    }
  });

  it('resolves kwf-readonly to its own client id, installation, owner and slug', () => {
    const kwf = STS_GITHUB_APP_RELAY_INSTALLATIONS['kwf-readonly'];
    expect(kwf).toEqual({
      owner: 'Kilo-Org',
      appSlug: 'kilo-kwf-readonly',
      clientId: 'Iv23liMlEYSrUC604QEa',
      installationId: 192631215,
    });
    const kwfPath = `${STS_GITHUB_APP_RELAY.prefix}/app/installations/${kwf.installationId}/access_tokens`;
    expect(matchStsGithubAppTarget(kwfPath)).toEqual({
      matched: true,
      allowed: true,
      route: {
        name: 'sts-access-tokens',
        method: 'POST',
        upstreamPath: `/app/installations/${kwf.installationId}/access_tokens`,
        installationName: 'kwf-readonly',
      },
    });
    expect(stsAppAssertionInstallation(stsAppAssertion({ iss: kwf.clientId }))).toBe(
      'kwf-readonly'
    );
    expect(stsAppAssertionInstallation(stsAppAssertion())).toBe('kilo-maintainer');
    expect(stsAppAssertionInstallation(stsAppAssertion({ iss: 'other-client' }))).toBeNull();
  });

  it('resolves kilo-release-committer to its own client id, installation, owner and slug', () => {
    const rel = STS_GITHUB_APP_RELAY_INSTALLATIONS['kilo-release-committer'];
    expect(rel).toEqual({
      owner: 'Kilo-Org',
      appSlug: 'kilo-release-committer',
      clientId: 'Iv23liEsn5Oiy5Tcg4uJ',
      installationId: 193273155,
    });
    const relPath = `${STS_GITHUB_APP_RELAY.prefix}/app/installations/${rel.installationId}/access_tokens`;
    expect(matchStsGithubAppTarget(relPath)).toEqual({
      matched: true,
      allowed: true,
      route: {
        name: 'sts-access-tokens',
        method: 'POST',
        upstreamPath: `/app/installations/${rel.installationId}/access_tokens`,
        installationName: 'kilo-release-committer',
      },
    });
    expect(stsAppAssertionInstallation(stsAppAssertion({ iss: rel.clientId }))).toBe(
      'kilo-release-committer'
    );
  });

  it('resolves kilo-env-sync to its own client id, installation, owner and slug', () => {
    const envSync = STS_GITHUB_APP_RELAY_INSTALLATIONS['kilo-env-sync'];
    expect(envSync).toEqual({
      owner: 'Kilo-Org',
      appSlug: 'kilo-env-sync',
      clientId: 'Iv23liK0dGlXXpZVIpAB',
      installationId: 193648583,
    });
    const envSyncPath = `${STS_GITHUB_APP_RELAY.prefix}/app/installations/${envSync.installationId}/access_tokens`;
    expect(matchStsGithubAppTarget(envSyncPath)).toEqual({
      matched: true,
      allowed: true,
      route: {
        name: 'sts-access-tokens',
        method: 'POST',
        upstreamPath: `/app/installations/${envSync.installationId}/access_tokens`,
        installationName: 'kilo-env-sync',
      },
    });
    expect(stsAppAssertionInstallation(stsAppAssertion({ iss: envSync.clientId }))).toBe(
      'kilo-env-sync'
    );
  });

  it('resolves kwf-publisher to its own client id, installation, owner and slug, and refuses cross-App assertions on its mint path', async () => {
    const pub = STS_GITHUB_APP_RELAY_INSTALLATIONS['kwf-publisher'];
    expect(pub).toEqual({
      owner: 'Kilo-Org',
      appSlug: 'kilo-kwf-publisher',
      clientId: 'Iv23lijtA0k2aHGkvemj',
      installationId: 193195957,
    });
    const pubPath = `${STS_GITHUB_APP_RELAY.prefix}/app/installations/${pub.installationId}/access_tokens`;
    expect(matchStsGithubAppTarget(pubPath)).toEqual({
      matched: true,
      allowed: true,
      route: {
        name: 'sts-access-tokens',
        method: 'POST',
        upstreamPath: `/app/installations/${pub.installationId}/access_tokens`,
        installationName: 'kwf-publisher',
      },
    });
    expect(stsAppAssertionInstallation(stsAppAssertion({ iss: pub.clientId }))).toBe(
      'kwf-publisher'
    );

    const permissions = {
      contents: 'write',
      pull_requests: 'write',
      issues: 'write',
      checks: 'read',
      statuses: 'read',
    } as const;
    const { relay, upstream } = setup(
      async url => {
        if (url.endsWith('/orgs/Kilo-Org/installation')) {
          return Response.json({
            id: pub.installationId,
            app_slug: pub.appSlug,
            account: { login: pub.owner },
          });
        }
        return Response.json(
          {
            token: INSTALLATION_TOKEN,
            expires_at: STS_EXPIRY,
            permissions: { ...permissions, metadata: 'read' },
            repositories: [{ full_name: 'Kilo-Org/cloud' }],
            repository_selection: 'selected',
          },
          { status: 201 }
        );
      },
      { now: () => STS_NOW }
    );
    const stsAuth = `Bearer ${await stsMintToken(production)}`;
    const pubAssertion = stsAppAssertion({ iss: pub.clientId });

    const lookup = await relay(
      request(STS_INSTALL_PATH, {
        [RELAY_AUTHORIZATION_HEADER]: stsAuth,
        authorization: pubAssertion,
      })
    );
    expect(lookup.status).toBe(200);
    expect(await lookup.json()).toEqual({
      id: pub.installationId,
      app_slug: pub.appSlug,
      account: { login: pub.owner },
    });

    const mint = await relay(
      request(
        pubPath,
        { [RELAY_AUTHORIZATION_HEADER]: stsAuth, authorization: pubAssertion },
        {
          method: 'POST',
          ...jsonBody({ repositories: ['cloud'], permissions }),
        }
      )
    );
    expect(mint.status).toBe(201);
    expect(upstream.map(call => call.url)).toEqual([
      'https://api.github.com/orgs/Kilo-Org/installation',
      `https://api.github.com/app/installations/${pub.installationId}/access_tokens`,
    ]);

    // A maintainer assertion on the publisher mint path never reaches GitHub.
    const refused = await relay(
      request(
        pubPath,
        { [RELAY_AUTHORIZATION_HEADER]: stsAuth, authorization: stsAppAssertion() },
        {
          method: 'POST',
          ...jsonBody({ repositories: ['cloud'], permissions }),
        }
      )
    );
    expect(refused.status).toBe(400);
    expect(refused.headers.get(GITHUB_RELAY_ERROR_HEADER)).toBe('github_authorization_invalid');
    expect(upstream).toHaveLength(2);
  });

  it('relays kwf-readonly installation lookup and mint, and refuses cross-App assertions', async () => {
    const kwf = STS_GITHUB_APP_RELAY_INSTALLATIONS['kwf-readonly'];
    const kwfMintPath = `${STS_GITHUB_APP_RELAY.prefix}/app/installations/${kwf.installationId}/access_tokens`;
    const kwfAssertion = stsAppAssertion({ iss: kwf.clientId });
    const permissions = {
      contents: 'read',
      pull_requests: 'read',
      checks: 'read',
      statuses: 'read',
    } as const;
    const { relay, upstream } = setup(
      async url => {
        if (url.endsWith('/orgs/Kilo-Org/installation')) {
          return Response.json({
            id: kwf.installationId,
            app_slug: kwf.appSlug,
            account: { login: kwf.owner },
          });
        }
        return Response.json(
          {
            token: INSTALLATION_TOKEN,
            expires_at: STS_EXPIRY,
            permissions: { ...permissions, metadata: 'read' },
            repositories: [{ full_name: 'Kilo-Org/cloud' }],
            repository_selection: 'selected',
          },
          { status: 201 }
        );
      },
      { now: () => STS_NOW }
    );
    const stsAuth = `Bearer ${await stsMintToken(production)}`;

    const lookup = await relay(
      request(STS_INSTALL_PATH, {
        [RELAY_AUTHORIZATION_HEADER]: stsAuth,
        authorization: kwfAssertion,
      })
    );
    expect(lookup.status).toBe(200);
    expect(await lookup.json()).toEqual({
      id: kwf.installationId,
      app_slug: kwf.appSlug,
      account: { login: kwf.owner },
    });

    const mint = await relay(
      request(
        kwfMintPath,
        { [RELAY_AUTHORIZATION_HEADER]: stsAuth, authorization: kwfAssertion },
        {
          method: 'POST',
          ...jsonBody({ repositories: ['cloud'], permissions }),
        }
      )
    );
    expect(mint.status).toBe(201);
    expect(upstream.map(call => call.url)).toEqual([
      'https://api.github.com/orgs/Kilo-Org/installation',
      `https://api.github.com/app/installations/${kwf.installationId}/access_tokens`,
    ]);

    // A KWF assertion on the maintainer mint path, and the reverse, never reach GitHub.
    for (const [target, authorization] of [
      [STS_MINT_PATH, kwfAssertion],
      [kwfMintPath, stsAppAssertion()],
    ] as const) {
      const refused = await relay(
        request(
          target,
          { [RELAY_AUTHORIZATION_HEADER]: stsAuth, authorization },
          {
            method: 'POST',
            ...jsonBody({ repositories: ['cloud'], permissions }),
          }
        )
      );
      expect(refused.status).toBe(400);
      expect(refused.headers.get(GITHUB_RELAY_ERROR_HEADER)).toBe('github_authorization_invalid');
    }
    expect(upstream).toHaveLength(2);
  });

  it('refuses a kwf-readonly lookup answered for another App', async () => {
    const kwf = STS_GITHUB_APP_RELAY_INSTALLATIONS['kwf-readonly'];
    const { relay } = setup(
      async () =>
        Response.json({
          id: STS_GITHUB_APP_RELAY.installationId,
          app_slug: STS_GITHUB_APP_RELAY.appSlug,
          account: { login: STS_GITHUB_APP_RELAY.owner },
        }),
      { now: () => STS_NOW }
    );
    const response = await relay(
      request(STS_INSTALL_PATH, {
        [RELAY_AUTHORIZATION_HEADER]: `Bearer ${await stsMintToken(production)}`,
        authorization: stsAppAssertion({ iss: kwf.clientId }),
      })
    );
    expect(response.status).toBe(502);
  });

  it.each([
    ['GET installation', 'GET', STS_INSTALL_PATH, { authorization: stsAppAssertion() }, {}],
    [
      'POST access_tokens',
      'POST',
      STS_MINT_PATH,
      { authorization: stsAppAssertion() },
      jsonBody({ repositories: ['kilocode'], permissions: { contents: 'read' } }),
    ],
    [
      'DELETE revoke',
      'DELETE',
      STS_REVOKE_PATH,
      { authorization: `token ${INSTALLATION_TOKEN}` },
      {},
    ],
  ])(
    'refuses a development-signed STS token on %s even when a development verifier is configured',
    async (_label, method, target, extraHeaders, overrides) => {
      const { relay, upstream } = setup(async () => new Response('unexpected', { status: 500 }), {
        now: () => STS_NOW,
        verifiers: [verifierOf(development), verifierOf(production)],
      });
      const response = await relay(
        request(
          target,
          {
            [RELAY_AUTHORIZATION_HEADER]: `Bearer ${await stsMintToken(development)}`,
            ...extraHeaders,
          },
          { method, ...overrides }
        )
      );
      expect(response.status).toBe(401);
      expect(response.headers.get(GITHUB_RELAY_ERROR_HEADER)).not.toBeNull();
      expect(response.headers.get(GITHUB_RELAY_UPSTREAM_HEADER)).toBeNull();
      expect(upstream).toEqual([]);
    }
  );

  it.each([
    ['GET installation', 'GET', STS_INSTALL_PATH, { authorization: stsAppAssertion() }, {}],
    [
      'POST access_tokens',
      'POST',
      STS_MINT_PATH,
      { authorization: stsAppAssertion() },
      jsonBody({ repositories: ['kilocode'], permissions: { contents: 'read' } }),
    ],
    [
      'DELETE revoke',
      'DELETE',
      STS_REVOKE_PATH,
      { authorization: `token ${INSTALLATION_TOKEN}` },
      {},
    ],
  ])(
    'fails closed with 403 path_not_allowed on %s when no production verifier is configured',
    async (_label, method, target, extraHeaders, overrides) => {
      const { relay, upstream } = setup(async () => new Response('unexpected', { status: 500 }), {
        now: () => STS_NOW,
        verifiers: [verifierOf(development)],
      });
      const response = await relay(
        request(
          target,
          {
            [RELAY_AUTHORIZATION_HEADER]: `Bearer ${await stsMintToken(production)}`,
            ...extraHeaders,
          },
          { method, ...overrides }
        )
      );
      expect(response.status).toBe(403);
      expect(response.headers.get(GITHUB_RELAY_ERROR_HEADER)).toBe('path_not_allowed');
      expect(response.headers.get(GITHUB_RELAY_UPSTREAM_HEADER)).toBeNull();
      expect(upstream).toEqual([]);
    }
  );

  it.each([
    ['missing STS token', async () => null, 401],
    ['wrong audience', async () => await stsMintToken(production, { aud: 'web' }), 403],
    [
      'unrelated scope',
      async () => await stsMintToken(production, { scope: 'github-app-relay:other.read' }),
      403,
    ],
    [
      'wrong workload other-worker',
      async () =>
        await stsMintToken(production, {
          sub: 'service:other-worker',
          client_id: 'other-worker',
          req: 'other-worker',
        }),
      403,
    ],
    [
      'wrong workload web',
      async () =>
        await stsMintToken(production, { sub: 'service:web', client_id: 'web', req: 'web' }),
      403,
    ],
  ])('refuses %s without contacting GitHub', async (_label, makeToken, expectedStatus) => {
    const { relay, upstream } = setup(async () => new Response('unexpected', { status: 500 }), {
      now: () => STS_NOW,
      verifiers: [verifierOf(production), verifierOf(development)],
    });
    const token = await makeToken();
    const headers: Record<string, string> = { authorization: stsAppAssertion() };
    if (token !== null) headers[RELAY_AUTHORIZATION_HEADER] = `Bearer ${token}`;
    const response = await relay(request(STS_INSTALL_PATH, headers));
    expect(response.status).toBe(expectedStatus);
    expect(response.headers.get(GITHUB_RELAY_ERROR_HEADER)).not.toBeNull();
    expect(response.headers.get(GITHUB_RELAY_UPSTREAM_HEADER)).toBeNull();
    expect(upstream).toEqual([]);
  });

  it.each([
    ['another org installation', '/sts-github-app/orgs/Other-Org/installation'],
    ['another installation id', '/sts-github-app/app/installations/999/access_tokens'],
    ['arbitrary repo path', '/sts-github-app/repos/Kilo-Org/cloud'],
    ['query string on installation', `${STS_INSTALL_PATH}?foo=bar`],
    ['query string on access_tokens', `${STS_MINT_PATH}?installation_id=1`],
    ['query string on revoke', `${STS_REVOKE_PATH}?all=1`],
    ['dot segment', '/sts-github-app/orgs/Kilo-Org/../Other-Org/installation'],
    ['encoded slash', '/sts-github-app/orgs/Kilo-Org%2Finstallation'],
    ['trailing slash', `${STS_REVOKE_PATH}/`],
    [
      'retired migration-proxy read',
      `/migration-proxy/repos/Kilo-Org/cloud/git/trees/${'c'.repeat(40)}`,
    ],
    ['retired migration-proxy mint', '/migration-proxy/mint'],
    ['retired migration-proxy mint-proof', '/migration-proxy/mint-proof'],
    ['unlisted root repo path', '/repos/Kilo-Org/cloud'],
  ])('refuses unlisted path %s with 403 without contacting GitHub', async (_label, target) => {
    const { relay, upstream } = setup(async () => new Response('unexpected', { status: 500 }), {
      now: () => STS_NOW,
    });
    const response = await relay(
      request(target, {
        [RELAY_AUTHORIZATION_HEADER]: `Bearer ${await stsMintToken(production)}`,
        authorization: stsAppAssertion(),
      })
    );
    expect(response.status).toBe(403);
    expect(response.headers.get(GITHUB_RELAY_ERROR_HEADER)).toBe('path_not_allowed');
    expect(response.headers.get(GITHUB_RELAY_UPSTREAM_HEADER)).toBeNull();
    expect(upstream).toEqual([]);
  });

  it.each([
    ['POST on installation', 'POST', STS_INSTALL_PATH, 'GET'],
    ['GET on access_tokens', 'GET', STS_MINT_PATH, 'POST'],
    ['DELETE on access_tokens', 'DELETE', STS_MINT_PATH, 'POST'],
    ['POST on revoke', 'POST', STS_REVOKE_PATH, 'DELETE'],
  ] as const)('refuses %s with 405 and Allow %s', async (_label, method, target, allow) => {
    const { relay, upstream } = setup(async () => new Response('unexpected', { status: 500 }), {
      now: () => STS_NOW,
    });
    const response = await relay(
      request(
        target,
        {
          [RELAY_AUTHORIZATION_HEADER]: `Bearer ${await stsMintToken(production)}`,
          authorization: stsAppAssertion(),
        },
        { method }
      )
    );
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe(allow);
    expect(upstream).toEqual([]);
  });

  it.each([
    [
      'wrong GitHub App issuer',
      { authorization: stsAppAssertion({ iss: 'other-client' }) },
      {},
      400,
    ],
    ['missing GitHub Authorization', {}, {}, 400],
    [
      'extra body key',
      { authorization: stsAppAssertion() },
      jsonBody({
        repositories: ['kilocode'],
        permissions: { contents: 'read' },
        repository_ids: [1],
      }),
      400,
    ],
    [
      'owner-prefixed repository',
      { authorization: stsAppAssertion() },
      jsonBody({ repositories: ['Kilo-Org/kilocode'], permissions: { contents: 'read' } }),
      400,
    ],
    [
      'empty repositories',
      { authorization: stsAppAssertion() },
      jsonBody({ repositories: [], permissions: { contents: 'read' } }),
      400,
    ],
    [
      'unknown permission',
      { authorization: stsAppAssertion() },
      jsonBody({ repositories: ['kilocode'], permissions: { everything: 'write' } }),
      400,
    ],
    [
      'metadata write permission',
      { authorization: stsAppAssertion() },
      jsonBody({ repositories: ['kilocode'], permissions: { metadata: 'write' } }),
      400,
    ],
    [
      'oversized body',
      { authorization: stsAppAssertion() },
      {
        hasBody: true,
        readBody: async () => {
          throw new BodyTooLargeError();
        },
      },
      413,
    ],
  ])(
    'validates access_tokens request shape: refuses %s with %s',
    async (_label, extraHeaders, overrides, expectedStatus) => {
      const { relay, upstream } = setup(async () => new Response('unexpected', { status: 500 }), {
        now: () => STS_NOW,
      });
      const response = await relay(
        request(
          STS_MINT_PATH,
          {
            [RELAY_AUTHORIZATION_HEADER]: `Bearer ${await stsMintToken(production)}`,
            ...extraHeaders,
          },
          { method: 'POST', ...overrides }
        )
      );
      expect(response.status).toBe(expectedStatus);
      expect(upstream).toEqual([]);
    }
  );

  it('refuses an upstream 201 access token with unexpected scope, revokes it, and never logs the token', async () => {
    const leakedToken = ['ghs', 'unverified_synthetic_token_02'].join('_');
    const { relay, upstream, logs } = setup(
      async (url, init) => {
        if (init.method === 'DELETE' && url === 'https://api.github.com/installation/token') {
          return new Response(null, { status: 204 });
        }
        return Response.json(
          {
            token: leakedToken,
            expires_at: STS_EXPIRY,
            repository_selection: 'selected',
            repositories: [{ full_name: 'Kilo-Org/kilocode' }],
            permissions: { contents: 'read', actions: 'write', metadata: 'read' },
          },
          { status: 201 }
        );
      },
      { now: () => STS_NOW }
    );
    const response = await relay(
      request(
        STS_MINT_PATH,
        {
          [RELAY_AUTHORIZATION_HEADER]: `Bearer ${await stsMintToken(production)}`,
          authorization: stsAppAssertion(),
        },
        {
          method: 'POST',
          ...jsonBody({ repositories: ['kilocode'], permissions: { contents: 'read' } }),
        }
      )
    );
    expect(response.status).toBe(502);
    expect(response.headers.get(GITHUB_RELAY_ERROR_HEADER)).toBe('upstream_invalid_response');
    expect(response.headers.get(GITHUB_RELAY_UPSTREAM_HEADER)).toBeNull();
    expect(upstream.map(call => `${call.init.method} ${call.url}`)).toEqual([
      `POST https://api.github.com/app/installations/${STS_GITHUB_APP_RELAY.installationId}/access_tokens`,
      'DELETE https://api.github.com/installation/token',
    ]);
    expect(new Headers(upstream[1].init.headers).get('authorization')).toBe(`token ${leakedToken}`);
    expect(JSON.stringify(logs)).not.toContain(leakedToken);
  });

  it.each([
    ['caller disconnect', 'caller'],
    ['POST deadline expiry', 'deadline'],
  ])(
    'revokes an over-scoped 201 token when the request aborts as its body completes (%s)',
    async (_label, kind) => {
      const leakedToken = ['ghs', 'late_aborted_synthetic_token_03'].join('_');
      const encoded = new TextEncoder().encode(
        JSON.stringify({
          token: leakedToken,
          expires_at: STS_EXPIRY,
          repository_selection: 'selected',
          repositories: [{ full_name: 'Kilo-Org/kilocode' }],
          permissions: { contents: 'read', actions: 'write', metadata: 'read' },
        })
      );
      const controller = new AbortController();
      let fireDeadline: (() => void) | null = null;
      let postSignal: AbortSignal | null = null;
      let deleteSignal: AbortSignal | null = null;
      let deleteAuth: string | null = null;
      const triggerAbort = () => {
        if (kind === 'deadline') {
          if (fireDeadline === null) throw new Error('deadline was not armed');
          fireDeadline();
        } else {
          controller.abort(new Error('caller disconnected'));
        }
      };
      const { relay, logs } = setup(
        async (url, init) => {
          if (init.method === 'DELETE' && url === 'https://api.github.com/installation/token') {
            deleteSignal = init.signal as AbortSignal;
            deleteAuth = new Headers(init.headers).get('authorization');
            return new Response(null, { status: 204 });
          }
          postSignal = init.signal as AbortSignal;
          return new Response(bodyThatAbortsOnDone(encoded, triggerAbort), {
            status: 201,
            headers: { 'content-type': 'application/json' },
          });
        },
        {
          now: () => STS_NOW,
          armDeadline: (_ms, fire) => {
            fireDeadline = fire;
            return () => undefined;
          },
        }
      );

      const response = await relay(
        request(
          STS_MINT_PATH,
          {
            [RELAY_AUTHORIZATION_HEADER]: `Bearer ${await stsMintToken(production)}`,
            authorization: stsAppAssertion(),
          },
          {
            method: 'POST',
            ...jsonBody({ repositories: ['kilocode'], permissions: { contents: 'read' } }),
            signal: controller.signal,
          }
        )
      );

      expect(response.status).toBe(502);
      expect(response.headers.get(GITHUB_RELAY_ERROR_HEADER)).toBe('upstream_invalid_response');
      expect(response.headers.get(GITHUB_RELAY_UPSTREAM_HEADER)).toBeNull();
      expect(postSignal).not.toBeNull();
      expect(postSignal!.aborted).toBe(true);
      expect(deleteSignal).toBeInstanceOf(AbortSignal);
      expect(deleteSignal).not.toBe(postSignal);
      expect(deleteSignal!.aborted).toBe(false);
      expect(deleteAuth).toBe(`token ${leakedToken}`);
      expect(JSON.stringify(logs)).not.toContain(leakedToken);
      expect(logs).toMatchObject([
        { route: 'sts-access-tokens', status: 502, reason: 'sts_upstream_invalid_response' },
      ]);
    }
  );

  it('revokes a valid but undelivered 201 token when the caller disconnects at body completion', async () => {
    const leakedToken = ['ghs', 'late_aborted_valid_token_04'].join('_');
    const encoded = new TextEncoder().encode(
      JSON.stringify({
        token: leakedToken,
        expires_at: STS_EXPIRY,
        repository_selection: 'selected',
        repositories: [{ full_name: 'Kilo-Org/kilocode' }],
        permissions: { contents: 'read', metadata: 'read' },
      })
    );
    const controller = new AbortController();
    let deleteSignal: AbortSignal | null = null;
    const { relay, logs } = setup(
      async (url, init) => {
        if (init.method === 'DELETE' && url === 'https://api.github.com/installation/token') {
          deleteSignal = init.signal as AbortSignal;
          return new Response(null, { status: 204 });
        }
        return new Response(
          bodyThatAbortsOnDone(encoded, () => controller.abort(new Error('caller disconnected'))),
          { status: 201, headers: { 'content-type': 'application/json' } }
        );
      },
      { now: () => STS_NOW }
    );

    const response = await relay(
      request(
        STS_MINT_PATH,
        {
          [RELAY_AUTHORIZATION_HEADER]: `Bearer ${await stsMintToken(production)}`,
          authorization: stsAppAssertion(),
        },
        {
          method: 'POST',
          ...jsonBody({ repositories: ['kilocode'], permissions: { contents: 'read' } }),
          signal: controller.signal,
        }
      )
    );

    expect(response.status).toBe(502);
    expect(deleteSignal).toBeInstanceOf(AbortSignal);
    expect(deleteSignal!.aborted).toBe(false);
    expect(JSON.stringify(logs)).not.toContain(leakedToken);
  });

  it.each([
    ['sts-revoke', 'DELETE', STS_REVOKE_PATH, { authorization: `token ${INSTALLATION_TOKEN}` }, {}],
    ['sts-installation', 'GET', STS_INSTALL_PATH, { authorization: stsAppAssertion() }, {}],
    [
      'sts-access-tokens',
      'POST',
      STS_MINT_PATH,
      { authorization: stsAppAssertion() },
      jsonBody({ repositories: ['kilocode'], permissions: { contents: 'read' } }),
    ],
  ])(
    'guards upstream body cancellation errors on %s and keeps relay framing',
    async (_label, method, target, extraHeaders, overrides) => {
      const { relay, logs } = setup(async () => new Response(erroredBody(), { status: 502 }), {
        now: () => STS_NOW,
      });
      const response = await relay(
        request(
          target,
          {
            [RELAY_AUTHORIZATION_HEADER]: `Bearer ${await stsMintToken(production)}`,
            ...extraHeaders,
          },
          { method, ...overrides }
        )
      );
      expect(response.status).toBe(502);
      expect(response.headers.get(GITHUB_RELAY_ERROR_HEADER)).toBe('upstream_unavailable');
      expect(response.headers.get(GITHUB_RELAY_UPSTREAM_HEADER)).toBeNull();
      expect(logs).toMatchObject([{ status: 502, reason: 'upstream_unavailable' }]);
    }
  );

  const upstream403Faults: [string, () => Response][] = [
    ['errored stream', () => new Response(erroredBody(), { status: 403 })],
    [
      'truncated JSON',
      () =>
        new Response(truncatedBody('{"message":"You have exceeded a secondary rate li'), {
          status: 403,
        }),
    ],
  ];
  it.each(upstream403Faults)(
    'turns a 403 upstream %s into retryable relay 502 upstream_unavailable',
    async (_label, makeUpstream) => {
      const { relay, logs } = setup(async () => makeUpstream(), { now: () => STS_NOW });
      const response = await relay(
        request(STS_INSTALL_PATH, {
          [RELAY_AUTHORIZATION_HEADER]: `Bearer ${await stsMintToken(production)}`,
          authorization: stsAppAssertion(),
        })
      );
      expect(response.status).toBe(502);
      expect(response.headers.get(GITHUB_RELAY_ERROR_HEADER)).toBe('upstream_unavailable');
      expect(response.headers.get(GITHUB_RELAY_UPSTREAM_HEADER)).toBeNull();
      expect(logs).toMatchObject([{ status: 502, reason: 'upstream_unavailable' }]);
    }
  );

  it('turns a timed-out 403 upstream error stream into retryable relay 502 upstream_unavailable', async () => {
    let fireDeadline: (() => void) | null = null;
    let postSignal: AbortSignal | null = null;
    const { relay, logs } = setup(
      async (_url, init) => {
        const upstreamSignal = init.signal as AbortSignal;
        postSignal = upstreamSignal;
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              const fail = () => controller.error(new Error('upstream aborted'));
              if (upstreamSignal.aborted) fail();
              else upstreamSignal.addEventListener('abort', fail, { once: true });
            },
            pull() {
              if (fireDeadline !== null) fireDeadline();
              return new Promise<void>(() => undefined);
            },
          }),
          { status: 403 }
        );
      },
      {
        now: () => STS_NOW,
        armDeadline: (_ms, fire) => {
          fireDeadline = fire;
          return () => undefined;
        },
      }
    );
    const response = await relay(
      request(STS_INSTALL_PATH, {
        [RELAY_AUTHORIZATION_HEADER]: `Bearer ${await stsMintToken(production)}`,
        authorization: stsAppAssertion(),
      })
    );
    expect(postSignal).not.toBeNull();
    expect(postSignal!.aborted).toBe(true);
    expect(response.status).toBe(502);
    expect(response.headers.get(GITHUB_RELAY_ERROR_HEADER)).toBe('upstream_unavailable');
    expect(response.headers.get(GITHUB_RELAY_UPSTREAM_HEADER)).toBeNull();
    expect(logs).toMatchObject([{ status: 502, reason: 'upstream_unavailable' }]);
  });

  it('classifies a truncated 403 upstream error as retryable unavailable in STS', async () => {
    const { relay } = setup(
      async () =>
        new Response(truncatedBody('{"message":"You have exceeded a secondary rate li'), {
          status: 403,
        }),
      { now: () => STS_NOW }
    );
    await using server = createRelayServer(relay);
    const relayUrl = await listenLoopback(server);
    const tokens = new GithubAppTokens(
      `${relayUrl}${STS_GITHUB_APP_RELAY.prefix}`,
      (input, init) => fetch(input, init),
      { token: async () => await stsMintToken(production), invalidate: () => undefined }
    );
    const result = await tokens.installation(
      stsAppAssertion().replace('Bearer ', ''),
      STS_GITHUB_APP_RELAY.owner,
      STS_GITHUB_APP_RELAY.appSlug
    );
    expect(result.status).toBe('unavailable');
    if (result.status === 'unavailable') {
      expect(result.httpStatus).toBe(502);
      expect(result.cause).toBe('relay_refused');
    }
  });

  it('passes through an empty 401 and a valid 429 error response with upstream provenance', async () => {
    const empty = setup(async () => new Response(null, { status: 401 }), { now: () => STS_NOW });
    const emptyResponse = await empty.relay(
      request(STS_INSTALL_PATH, {
        [RELAY_AUTHORIZATION_HEADER]: `Bearer ${await stsMintToken(production)}`,
        authorization: stsAppAssertion(),
      })
    );
    expect(emptyResponse.status).toBe(401);
    expect(emptyResponse.headers.get(GITHUB_RELAY_UPSTREAM_HEADER)).toBe(
      GITHUB_RELAY_UPSTREAM_VALUE
    );
    expect(emptyResponse.headers.get(GITHUB_RELAY_ERROR_HEADER)).toBeNull();

    const limited = setup(
      async () =>
        Response.json(
          { message: 'You have exceeded a secondary rate limit' },
          { status: 429, headers: { 'retry-after': '60' } }
        ),
      { now: () => STS_NOW }
    );
    const limitedResponse = await limited.relay(
      request(STS_INSTALL_PATH, {
        [RELAY_AUTHORIZATION_HEADER]: `Bearer ${await stsMintToken(production)}`,
        authorization: stsAppAssertion(),
      })
    );
    expect(limitedResponse.status).toBe(429);
    expect(limitedResponse.headers.get('retry-after')).toBe('60');
    expect(limitedResponse.headers.get(GITHUB_RELAY_UPSTREAM_HEADER)).toBe(
      GITHUB_RELAY_UPSTREAM_VALUE
    );
    expect(limitedResponse.headers.get(GITHUB_RELAY_ERROR_HEADER)).toBeNull();
    expect(await limitedResponse.json()).toEqual({
      message: 'You have exceeded a secondary rate limit',
    });
  });

  it('passes through GitHub 403 IP allow list with only message and no relay-error header', async () => {
    const { relay } = setup(
      async () =>
        Response.json(
          {
            message: 'The Kilo-Org organization has an IP allow list enabled.',
            documentation_url: 'https://docs.github.com/rest',
          },
          { status: 403 }
        ),
      { now: () => STS_NOW }
    );
    const response = await relay(
      request(STS_INSTALL_PATH, {
        [RELAY_AUTHORIZATION_HEADER]: `Bearer ${await stsMintToken(production)}`,
        authorization: stsAppAssertion(),
      })
    );
    expect(response.status).toBe(403);
    expect(response.headers.get(GITHUB_RELAY_ERROR_HEADER)).toBeNull();
    expect(response.headers.get(GITHUB_RELAY_UPSTREAM_HEADER)).toBe(GITHUB_RELAY_UPSTREAM_VALUE);
    expect(await response.json()).toEqual({
      message: 'The Kilo-Org organization has an IP allow list enabled.',
    });
  });

  it('refuses oversized Content-Length before reading the body', async () => {
    let readCalled = false;
    const { relay, upstream } = setup(async () => new Response('unexpected', { status: 500 }), {
      now: () => STS_NOW,
    });
    const response = await relay(
      request(
        STS_MINT_PATH,
        {
          [RELAY_AUTHORIZATION_HEADER]: `Bearer ${await stsMintToken(production)}`,
          authorization: stsAppAssertion(),
          'content-length': String(MAX_STS_MINT_BODY_BYTES + 1),
        },
        {
          method: 'POST',
          hasBody: true,
          readBody: async () => {
            readCalled = true;
            return new Uint8Array();
          },
        }
      )
    );
    expect(response.status).toBe(413);
    expect(readCalled).toBe(false);
    expect(upstream).toEqual([]);
  });

  it('answers GET /healthz with ok without logging or credentials', async () => {
    const { relay, upstream, logs } = setup(
      async () => new Response('unexpected', { status: 500 })
    );
    const response = await relay(request('/healthz', {}));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('ok\n');
    expect(upstream).toEqual([]);
    expect(logs).toEqual([]);
  });

  it('returns 503 busy with Retry-After when maxInFlight is reached', async () => {
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const { relay } = setup(
      async () => {
        entered.resolve();
        await gate.promise;
        return Response.json({
          id: STS_GITHUB_APP_RELAY.installationId,
          app_slug: STS_GITHUB_APP_RELAY.appSlug,
          account: { login: STS_GITHUB_APP_RELAY.owner },
        });
      },
      { now: () => STS_NOW, maxInFlight: 1 }
    );
    const headers = {
      [RELAY_AUTHORIZATION_HEADER]: `Bearer ${await stsMintToken(production)}`,
      authorization: stsAppAssertion(),
    };
    const first = relay(request(STS_INSTALL_PATH, headers));
    await entered.promise;
    const second = await relay(request(STS_INSTALL_PATH, headers));
    expect(second.status).toBe(503);
    expect(second.headers.get('retry-after')).toBe('1');
    expect(second.headers.get(GITHUB_RELAY_ERROR_HEADER)).toBe('busy');
    gate.resolve();
    expect((await first).status).toBe(200);
  });
});
