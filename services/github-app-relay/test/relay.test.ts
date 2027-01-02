import {
  GITHUB_APP_PERMISSION_NAMES,
  GITHUB_APP_TOKEN_MAX_PERMISSIONS,
  GITHUB_APP_TOKEN_MAX_REPOSITORIES,
  GITHUB_APP_TOKEN_MINT_BODY_MAX_BYTES,
  GITHUB_RELAY_ERROR_HEADER,
  GITHUB_RELAY_UPSTREAM_HEADER,
  GITHUB_RELAY_UPSTREAM_VALUE,
  GITHUB_REPOSITORY_NAME_MAX_LENGTH,
  STS_GITHUB_APP_RELAY,
  STS_GITHUB_APP_RELAY_INSTALLATIONS,
  STS_GITHUB_APP_RELAY_STS_MINT,
  STS_INTERNAL_WORKLOAD,
} from '@kilocode/sts-contracts';
import { generateKeyPair, jwtVerify } from 'jose';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { signAppJwt } from '../../sts/src/github/app-jwt';
import { GithubAppTokens } from '../../sts/src/github/app-tokens';
import {
  RELAY_AUTHORIZATION_HEADER,
  createRelay,
  type RelayDeps,
  type RelayLog,
  type RelayRequest,
} from '../src/relay';
import { createRelayServer } from '../src/server';
import {
  BodyTooLargeError,
  MAX_STS_MINT_BODY_BYTES,
  matchStsGithubAppTarget,
  validateStsAppAssertion,
  type RelayRevokeFailureLog,
} from '../src/sts-github-app';
import {
  DEVELOPMENT_ISSUER,
  PRODUCTION_ISSUER,
  createIssuer,
  stsAppAssertion as createStsAppAssertion,
  stsToken,
  verifierOf,
  type Issuer,
} from './sts-fixture';

const INSTALLATION_TOKEN = ['ghs', 'installationtokenvalue'].join('_');

let production: Issuer;
let development: Issuer;
beforeAll(async () => {
  production = await createIssuer(PRODUCTION_ISSUER, 'production');
  development = await createIssuer(DEVELOPMENT_ISSUER, 'development');
});

type Upstream = { url: string; init: RequestInit };

function setup(
  answer: (url: string, init: RequestInit) => Promise<Response>,
  extra: Partial<RelayDeps> = {}
) {
  const upstream: Upstream[] = [];
  const logs: RelayLog[] = [];
  const background: Promise<unknown>[] = [];
  const relay = createRelay({
    verifiers: [verifierOf(production), verifierOf(development)],
    fetch: async (url, init) => {
      upstream.push({ url, init });
      return await answer(url, init);
    },
    log: line => logs.push({ ...line }),
    waitUntil: promise => {
      background.push(promise.catch(() => undefined));
    },
    ...extra,
  });
  return { relay, upstream, logs, background };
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

describe('the STS Kilo Maintainer GitHub App routes', () => {
  const STS_SCOPE = STS_GITHUB_APP_RELAY_STS_MINT.scope;
  const STS_INSTALL_PATH = `${STS_GITHUB_APP_RELAY.prefix}/orgs/${STS_GITHUB_APP_RELAY.owner}/installation`;
  const STS_MINT_PATH = `${STS_GITHUB_APP_RELAY.prefix}/app/installations/${STS_GITHUB_APP_RELAY.installationId}/access_tokens`;
  const STS_REVOKE_PATH = `${STS_GITHUB_APP_RELAY.prefix}/installation/token`;
  const STS_NOW = Date.now();
  const STS_EXPIRY = new Date(STS_NOW + 3_600_000).toISOString().replace(/\.\d{3}Z$/, 'Z');

  function stsAppAssertion(claims: Record<string, unknown> = {}, alg = 'RS256'): string {
    return createStsAppAssertion(STS_NOW, claims, alg);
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

  async function stsAuthorization(from: Issuer = production): Promise<string> {
    const token = await stsMintToken(from);
    return ['Bearer', token].join(' ');
  }

  function overScopedReply(token: string): Record<string, unknown> {
    return {
      token,
      expires_at: STS_EXPIRY,
      repository_selection: 'selected',
      repositories: [{ full_name: 'Kilo-Org/kilocode' }],
      permissions: { contents: 'read', actions: 'write', metadata: 'read' },
    };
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
    expect(validateStsAppAssertion(stsAppAssertion({ iat, exp }), STS_NOW)).toBe('kilo-maintainer');
    expect(validateStsAppAssertion(stsAppAssertion({ iat, exp: exp + 1 }), STS_NOW)).toBeNull();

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
    expect(rejected.headers.get('cache-control')).toBe('no-store');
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
                  app_id: STS_GITHUB_APP_RELAY.appId,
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
      appId: 6204657,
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
    expect(validateStsAppAssertion(stsAppAssertion({ iss: kwf.clientId }), STS_NOW)).toBe(
      'kwf-readonly'
    );
    expect(validateStsAppAssertion(stsAppAssertion(), STS_NOW)).toBe('kilo-maintainer');
    expect(validateStsAppAssertion(stsAppAssertion({ iss: 'other-client' }), STS_NOW)).toBeNull();
  });

  it('resolves kilo-release-committer to its own client id, installation, owner and slug', () => {
    const rel = STS_GITHUB_APP_RELAY_INSTALLATIONS['kilo-release-committer'];
    expect(rel).toEqual({
      owner: 'Kilo-Org',
      appSlug: 'kilo-release-committer',
      appId: 6233487,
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
    expect(validateStsAppAssertion(stsAppAssertion({ iss: rel.clientId }), STS_NOW)).toBe(
      'kilo-release-committer'
    );
  });

  it('resolves kilo-env-sync to its own client id, installation, owner and slug', () => {
    const envSync = STS_GITHUB_APP_RELAY_INSTALLATIONS['kilo-env-sync'];
    expect(envSync).toEqual({
      owner: 'Kilo-Org',
      appSlug: 'kilo-env-sync',
      appId: 6248997,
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
    expect(validateStsAppAssertion(stsAppAssertion({ iss: envSync.clientId }), STS_NOW)).toBe(
      'kilo-env-sync'
    );
  });

  it.each(Object.values(STS_GITHUB_APP_RELAY_INSTALLATIONS))(
    'checks the numeric App ID on every $appSlug lookup',
    async app => {
      const installation = {
        id: app.installationId,
        app_slug: app.appSlug,
        account: { login: app.owner },
      };
      const headers = {
        [RELAY_AUTHORIZATION_HEADER]: `Bearer ${await stsMintToken(production)}`,
        authorization: stsAppAssertion({ iss: app.clientId }),
      };
      for (const [appId, status] of [
        [app.appId, 200],
        [1, 502],
        [undefined, 502],
      ] as const) {
        const { relay } = setup(async () => Response.json({ ...installation, app_id: appId }), {
          now: () => STS_NOW,
        });
        const response = await relay(request(STS_INSTALL_PATH, headers));
        expect(response.status, `app_id: ${appId}`).toBe(status);
        if (status === 200) expect(await response.json()).toEqual(installation);
      }
    }
  );

  it('pins inventory minting to the inventory issuer', async () => {
    const app = STS_GITHUB_APP_RELAY_INSTALLATIONS['kilo-infra-github'];
    const path = `${STS_GITHUB_APP_RELAY.prefix}/app/installations/${app.installationId}/access_tokens`;
    const permissions = { administration: 'read', actions: 'read', members: 'read' };
    const { relay, upstream } = setup(
      async () => {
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
    const headers = {
      [RELAY_AUTHORIZATION_HEADER]: `Bearer ${await stsMintToken(production)}`,
      authorization: stsAppAssertion({ iss: app.clientId }),
    };
    const mint = (authorization: string) =>
      relay(
        request(
          path,
          { ...headers, authorization },
          {
            method: 'POST',
            ...jsonBody({ repositories: ['cloud'], permissions }),
          }
        )
      );
    expect((await mint(headers.authorization)).status).toBe(201);
    expect((await mint(stsAppAssertion())).status).toBe(400);
    expect(upstream.map(call => call.url)).toEqual([
      'https://api.github.com/app/installations/197822711/access_tokens',
    ]);
  });

  it('resolves kilo-kwf-gh-runner to its own client id, installation, owner and slug', () => {
    const ghRunner = STS_GITHUB_APP_RELAY_INSTALLATIONS['kilo-kwf-gh-runner'];
    expect(ghRunner).toEqual({
      owner: 'Kilo-Org',
      appSlug: 'kilo-kwf-gh-runner',
      appId: 6361091,
      clientId: 'Iv23li0082Ov52Kq90Dt',
      installationId: 196514838,
    });
    const ghRunnerPath = `${STS_GITHUB_APP_RELAY.prefix}/app/installations/${ghRunner.installationId}/access_tokens`;
    expect(matchStsGithubAppTarget(ghRunnerPath)).toEqual({
      matched: true,
      allowed: true,
      route: {
        name: 'sts-access-tokens',
        method: 'POST',
        upstreamPath: `/app/installations/${ghRunner.installationId}/access_tokens`,
        installationName: 'kilo-kwf-gh-runner',
      },
    });
    expect(validateStsAppAssertion(stsAppAssertion({ iss: ghRunner.clientId }), STS_NOW)).toBe(
      'kilo-kwf-gh-runner'
    );
  });

  it('resolves kwf-publisher to its own client id, installation, owner and slug, and refuses cross-App assertions on its mint path', async () => {
    const pub = STS_GITHUB_APP_RELAY_INSTALLATIONS['kwf-publisher'];
    expect(pub).toEqual({
      owner: 'Kilo-Org',
      appSlug: 'kilo-kwf-publisher',
      appId: 6230287,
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
    expect(validateStsAppAssertion(stsAppAssertion({ iss: pub.clientId }), STS_NOW)).toBe(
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
            app_id: pub.appId,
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
            app_id: kwf.appId,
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

  it('refuses an assertion for another App on a pinned mint path before contacting GitHub', async () => {
    const envSync = STS_GITHUB_APP_RELAY_INSTALLATIONS['kilo-env-sync'];
    const { relay, upstream } = setup(async () => {
      throw new Error('upstream must not be called');
    });
    const refused = await relay(
      request(
        STS_MINT_PATH,
        {
          [RELAY_AUTHORIZATION_HEADER]: `Bearer ${await stsMintToken(production)}`,
          authorization: stsAppAssertion({ iss: envSync.clientId }),
        },
        {
          method: 'POST',
          ...jsonBody({
            repositories: ['cloud'],
            permissions: { contents: 'read', metadata: 'read' },
          }),
        }
      )
    );
    expect(refused.status).toBe(400);
    expect(refused.headers.get(GITHUB_RELAY_ERROR_HEADER)).toBe('github_authorization_invalid');
    expect(upstream).toHaveLength(0);
  });

  it('refuses a kwf-readonly lookup answered for another App', async () => {
    const kwf = STS_GITHUB_APP_RELAY_INSTALLATIONS['kwf-readonly'];
    const { relay } = setup(
      async () =>
        Response.json({
          id: STS_GITHUB_APP_RELAY.installationId,
          app_id: STS_GITHUB_APP_RELAY.appId,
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
      expect(response.headers.get('cache-control')).toBe('no-store');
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
    expect(response.headers.get(GITHUB_RELAY_ERROR_HEADER)).toBe('method_not_allowed');
    expect(response.headers.get('cache-control')).toBe('no-store');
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
    const { relay, upstream, logs, background } = setup(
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
    await Promise.all(background);
    expect(response.headers.get(GITHUB_RELAY_ERROR_HEADER)).toBe('upstream_invalid_response');
    expect(response.headers.get(GITHUB_RELAY_UPSTREAM_HEADER)).toBeNull();
    expect(upstream.map(call => `${call.init.method} ${call.url}`)).toEqual([
      `POST https://api.github.com/app/installations/${STS_GITHUB_APP_RELAY.installationId}/access_tokens`,
      'DELETE https://api.github.com/installation/token',
    ]);
    expect(new Headers(upstream[1].init.headers).get('authorization')).toBe(`token ${leakedToken}`);
    expect(JSON.stringify(logs)).not.toContain(leakedToken);
    expect(logs).toHaveLength(1);
    expect(logs[0]?.reason).toBe('sts_upstream_invalid_response');
    expect(logs[0]?.detail).toEqual({
      check: 'extra_permission',
      selection: 'selected',
      reposCount: 1,
      hasMetadataRead: true,
      permissionCount: 3,
    });
  });

  it('accepts org-only 201 replies without repositories when zero repository permissions are granted, and refuses metadata:read without repositories', async () => {
    const orgToken = ['ghs', 'org_only_synthetic_01'].join('_');
    const { relay, upstream, logs } = setup(
      async () =>
        Response.json(
          {
            token: orgToken,
            expires_at: STS_EXPIRY,
            repository_selection: 'selected',
            permissions: { members: 'read' },
          },
          { status: 201 }
        ),
      { now: () => STS_NOW }
    );
    const ok = await relay(
      request(
        STS_MINT_PATH,
        {
          [RELAY_AUTHORIZATION_HEADER]: `Bearer ${await stsMintToken(production)}`,
          authorization: stsAppAssertion(),
        },
        {
          method: 'POST',
          ...jsonBody({ repositories: ['kilocode'], permissions: { members: 'read' } }),
        }
      )
    );
    expect(ok.status).toBe(201);
    expect(ok.headers.get(GITHUB_RELAY_UPSTREAM_HEADER)).toBe(GITHUB_RELAY_UPSTREAM_VALUE);
    expect(await ok.json()).toEqual({
      token: orgToken,
      expires_at: STS_EXPIRY,
      repository_selection: 'selected',
      permissions: { members: 'read' },
    });
    expect(upstream).toHaveLength(1);
    expect(logs[0]?.status).toBe(201);
    expect(logs[0]?.detail).toBeUndefined();

    // If GitHub attaches implicit metadata:read without repositories, fail closed and revoke.
    const widenedToken = ['ghs', 'org_only_widened_02'].join('_');
    const widened = setup(
      async (_url, init) => {
        if (init.method === 'DELETE') return new Response(null, { status: 204 });
        return Response.json(
          {
            token: widenedToken,
            expires_at: STS_EXPIRY,
            repository_selection: 'selected',
            permissions: { members: 'read', metadata: 'read' },
          },
          { status: 201 }
        );
      },
      { now: () => STS_NOW }
    );
    const refused = await widened.relay(
      request(
        STS_MINT_PATH,
        {
          [RELAY_AUTHORIZATION_HEADER]: `Bearer ${await stsMintToken(production)}`,
          authorization: stsAppAssertion(),
        },
        {
          method: 'POST',
          ...jsonBody({ repositories: ['kilocode'], permissions: { members: 'read' } }),
        }
      )
    );
    await Promise.all(widened.background);
    expect(refused.status).toBe(502);
    expect(widened.upstream.map(call => call.init.method)).toEqual(['POST', 'DELETE']);
    expect(widened.logs[0]?.detail).toEqual({
      check: 'extra_permission',
      selection: 'selected',
      reposCount: null,
      hasMetadataRead: true,
      permissionCount: 2,
    });
  });

  it('logs sanitized validation detail independently of early returns for unverified access-token replies', async () => {
    const cases = [
      {
        label: 'repo-scoped selection all without repositories',
        requestedPermissions: { contents: 'read' } as const,
        upstreamBody: JSON.stringify({
          token: ['ghs', 'unverified_repo_01'].join('_'),
          expires_at: STS_EXPIRY,
          repository_selection: 'all',
          permissions: { contents: 'read', metadata: 'read' },
        }),
        expectedDetail: {
          check: 'selection_not_selected',
          selection: 'all',
          reposCount: null,
          hasMetadataRead: true,
          permissionCount: 2,
        },
      },
      {
        label: 'repo-scoped selected with omitted repositories still reports hasMetadataRead',
        requestedPermissions: { contents: 'read' } as const,
        upstreamBody: JSON.stringify({
          token: ['ghs', 'unverified_repo_02'].join('_'),
          expires_at: STS_EXPIRY,
          repository_selection: 'selected',
          permissions: { contents: 'read', metadata: 'read' },
        }),
        expectedDetail: {
          check: 'repositories_missing',
          selection: 'selected',
          reposCount: null,
          hasMetadataRead: true,
          permissionCount: 2,
        },
      },
      {
        label: 'requested permission returned at different level reports permission_level_mismatch',
        requestedPermissions: { contents: 'write' } as const,
        upstreamBody: JSON.stringify({
          token: ['ghs', 'unverified_repo_03'].join('_'),
          expires_at: STS_EXPIRY,
          repository_selection: 'selected',
          repositories: [{ full_name: 'Kilo-Org/kilocode' }],
          permissions: { contents: 'read', metadata: 'read' },
        }),
        expectedDetail: {
          check: 'permission_level_mismatch',
          selection: 'selected',
          reposCount: 1,
          hasMetadataRead: true,
          permissionCount: 2,
        },
      },
      {
        label: 'non-JSON upstream 201 body',
        requestedPermissions: { members: 'read' } as const,
        upstreamBody: '<html>bad gateway</html>',
        expectedDetail: {
          check: 'invalid_json',
          selection: 'absent',
          reposCount: null,
          hasMetadataRead: false,
          permissionCount: null,
        },
      },
    ] as const;

    for (const testCase of cases) {
      const { relay, logs, background } = setup(
        async (_url, init) => {
          if (init.method === 'DELETE') return new Response(null, { status: 204 });
          return new Response(testCase.upstreamBody, {
            status: 201,
            headers: { 'content-type': 'application/json' },
          });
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
            ...jsonBody({
              repositories: ['kilocode'],
              permissions: testCase.requestedPermissions,
            }),
          }
        )
      );
      expect(response.status, testCase.label).toBe(502);
      await Promise.all(background);
      expect(logs, testCase.label).toHaveLength(1);
      expect(logs[0]?.reason, testCase.label).toBe('sts_upstream_invalid_response');
      expect(logs[0]?.detail, testCase.label).toEqual(testCase.expectedDetail);
      expect(JSON.stringify(logs)).not.toContain('unverified_repo');
      expect(JSON.stringify(logs)).not.toContain('kilocode');
      expect(JSON.stringify(logs)).not.toContain('contents');
      expect(JSON.stringify(logs)).not.toContain('members');
    }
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

  it('forwards the largest valid contract mint payload instead of refusing it as too large', async () => {
    const repositories = Array.from({ length: GITHUB_APP_TOKEN_MAX_REPOSITORIES }, (_, index) =>
      `${index}`.padStart(GITHUB_REPOSITORY_NAME_MAX_LENGTH, 'a')
    );
    const permissions = Object.fromEntries(
      [...GITHUB_APP_PERMISSION_NAMES]
        .sort((left, right) => right.length - left.length)
        .slice(0, GITHUB_APP_TOKEN_MAX_PERMISSIONS)
        .map(name => [name, 'write'])
    );
    const body = { repositories, permissions };
    expect(new TextEncoder().encode(JSON.stringify(body)).byteLength).toBe(
      GITHUB_APP_TOKEN_MINT_BODY_MAX_BYTES
    );
    expect(MAX_STS_MINT_BODY_BYTES).toBe(GITHUB_APP_TOKEN_MINT_BODY_MAX_BYTES);
    const { relay, upstream } = setup(
      async () =>
        Response.json(
          {
            token: INSTALLATION_TOKEN,
            expires_at: STS_EXPIRY,
            permissions,
            repositories: repositories.map(name => ({ full_name: `Kilo-Org/${name}` })),
            repository_selection: 'selected',
          },
          { status: 201 }
        ),
      { now: () => STS_NOW }
    );
    const response = await relay(
      request(
        STS_MINT_PATH,
        {
          [RELAY_AUTHORIZATION_HEADER]: `Bearer ${await stsMintToken(production)}`,
          authorization: stsAppAssertion(),
        },
        { method: 'POST', ...jsonBody(body) }
      )
    );
    expect(response.status).toBe(201);
    expect(upstream.length).toBe(1);
  });

  it.each([
    [
      'too many repositories',
      Array.from({ length: GITHUB_APP_TOKEN_MAX_REPOSITORIES + 1 }, (_, index) => `repo-${index}`),
    ],
    ['repository name too long', ['a'.repeat(GITHUB_REPOSITORY_NAME_MAX_LENGTH + 1)]],
  ])('refuses a mint request with %s', async (_label, repositories) => {
    const { relay, upstream } = setup(async () => new Response('unexpected', { status: 500 }), {
      now: () => STS_NOW,
    });
    const response = await relay(
      request(
        STS_MINT_PATH,
        {
          [RELAY_AUTHORIZATION_HEADER]: `Bearer ${await stsMintToken(production)}`,
          authorization: stsAppAssertion(),
        },
        {
          method: 'POST',
          ...jsonBody({ repositories, permissions: { contents: 'read' } }),
        }
      )
    );
    expect(response.status).toBe(400);
    expect(upstream).toEqual([]);
  });

  it('refuses a mint body one byte over the derived limit with 413', async () => {
    const { relay, upstream } = setup(async () => new Response('unexpected', { status: 500 }), {
      now: () => STS_NOW,
    });
    const body = new TextEncoder().encode(
      JSON.stringify({
        repositories: ['kilocode'],
        permissions: { contents: 'read' },
        padding: 'x'.repeat(MAX_STS_MINT_BODY_BYTES),
      })
    );
    expect(body.byteLength).toBeGreaterThan(MAX_STS_MINT_BODY_BYTES);
    const response = await relay(
      request(
        STS_MINT_PATH,
        {
          [RELAY_AUTHORIZATION_HEADER]: `Bearer ${await stsMintToken(production)}`,
          authorization: stsAppAssertion(),
        },
        {
          method: 'POST',
          hasBody: true,
          readBody: async maxBytes => {
            if (body.byteLength > maxBytes) throw new BodyTooLargeError();
            return body;
          },
        }
      )
    );
    expect(response.status).toBe(413);
    expect(upstream).toEqual([]);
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
          app_id: STS_GITHUB_APP_RELAY.appId,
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
    expect(second.headers.get('cache-control')).toBe('no-store');
    gate.resolve();
    expect((await first).status).toBe(200);
  });

  it.each(['caller disconnect', 'POST deadline expiry'] as const)(
    'revokes an unverified token from a completed 201 body despite %s',
    async trigger => {
      const leakedToken = ['ghs', 'late_abort_synthetic_04'].join('_');
      const caller = new AbortController();
      let fireDeadline: (() => void) | undefined;
      const encoded = new TextEncoder().encode(
        JSON.stringify({
          token: leakedToken,
          expires_at: STS_EXPIRY,
          repository_selection: 'selected',
          repositories: [{ full_name: 'Kilo-Org/kilocode' }],
          permissions: { contents: 'read', actions: 'write', metadata: 'read' },
        })
      );
      const revocationSignals: (AbortSignal | null | undefined)[] = [];
      const { relay, upstream, logs, background } = setup(
        async (_url, init) => {
          if (init.method === 'DELETE') {
            if (init.signal?.aborted) throw new Error('compensating revocation was aborted');
            revocationSignals.push(init.signal);
            return new Response(null, { status: 204 });
          }
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(encoded);
              },
              pull(controller) {
                controller.close();
                if (trigger === 'caller disconnect') {
                  caller.abort(new Error('caller_disconnect'));
                } else {
                  fireDeadline?.();
                }
              },
            }),
            { status: 201, headers: { 'content-type': 'application/json' } }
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
        request(
          STS_MINT_PATH,
          {
            [RELAY_AUTHORIZATION_HEADER]: await stsAuthorization(),
            authorization: stsAppAssertion(),
          },
          {
            method: 'POST',
            signal: caller.signal,
            ...jsonBody({ repositories: ['kilocode'], permissions: { contents: 'read' } }),
          }
        )
      );
      expect(response.status).toBe(502);
      await Promise.all(background);
      expect(response.headers.get(GITHUB_RELAY_ERROR_HEADER)).toBe('upstream_invalid_response');
      expect(response.headers.get(GITHUB_RELAY_UPSTREAM_HEADER)).toBeNull();
      expect(upstream.map(call => call.init.method)).toEqual(['POST', 'DELETE']);
      expect(new Headers(upstream[1]?.init.headers).get('authorization')).toBe(
        `token ${leakedToken}`
      );
      expect(revocationSignals).toHaveLength(1);
      expect(revocationSignals[0]?.aborted).toBe(false);
      expect(logs).toHaveLength(1);
      expect(logs[0]?.reason).toBe('sts_upstream_invalid_response');
      expect(logs[0]?.detail?.check).toBe('extra_permission');
    }
  );

  it.each([
    ['mid-stream error', 'mid_stream'],
    ['truncated JSON', 'truncated_json'],
    ['invalid UTF-8', 'invalid_utf8'],
    ['oversized body', 'too_large'],
  ] as const)(
    'revokes a token extracted before a %s failed mint read without leaking it',
    async (_label, failure) => {
      const token = ['ghs', `failed_read_${failure}_synthetic_06`].join('_');
      const prefix = `{"token":"${token}","expires_at":"${STS_EXPIRY}"`;
      const encoder = new TextEncoder();
      const revocationSignals: (AbortSignal | null | undefined)[] = [];
      const { relay, upstream, logs, background } = setup(
        async (_url, init) => {
          if (init.method === 'DELETE') {
            if (init.signal?.aborted) throw new Error('compensating revocation was aborted');
            revocationSignals.push(init.signal);
            return new Response(null, { status: 204 });
          }
          if (failure === 'mid_stream') {
            let pulls = 0;
            const stream = new ReadableStream<Uint8Array>({
              pull(controller) {
                pulls += 1;
                if (pulls === 1) {
                  controller.enqueue(encoder.encode(prefix));
                } else {
                  controller.error(new Error('mid_stream_failure'));
                }
              },
            });
            return new Response(stream, { status: 201 });
          }
          if (failure === 'truncated_json') {
            return new Response(prefix, { status: 201 });
          }
          if (failure === 'invalid_utf8') {
            const bytes = new Uint8Array([...encoder.encode(prefix), 0xff]);
            return new Response(bytes, { status: 201 });
          }
          const oversized = new Uint8Array(512 * 1024 + 1).fill(0x20);
          oversized.set(encoder.encode(prefix), 0);
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(oversized);
            },
          });
          return new Response(stream, { status: 201 });
        },
        { now: () => STS_NOW }
      );
      const response = await relay(
        request(
          STS_MINT_PATH,
          {
            [RELAY_AUTHORIZATION_HEADER]: await stsAuthorization(),
            authorization: stsAppAssertion(),
          },
          {
            method: 'POST',
            ...jsonBody({ repositories: ['kilocode'], permissions: { contents: 'read' } }),
          }
        )
      );
      const responseText = await response.text();
      await Promise.all(background);
      expect(response.status).toBe(502);
      expect(response.headers.get(GITHUB_RELAY_ERROR_HEADER)).toBe('upstream_invalid_response');
      expect(response.headers.get(GITHUB_RELAY_UPSTREAM_HEADER)).toBeNull();
      expect(upstream.map(call => call.init.method)).toEqual(['POST', 'DELETE']);
      expect(new Headers(upstream[1]?.init.headers).get('authorization')).toBe(`token ${token}`);
      expect(revocationSignals).toHaveLength(1);
      expect(revocationSignals[0]?.aborted).toBe(false);
      expect(logs).toHaveLength(1);
      expect(logs[0]?.reason).toBe('sts_upstream_invalid_response');
      expect(responseText).not.toContain(token);
      expect(JSON.stringify(logs)).not.toContain(token);
    }
  );

  it.each(['caller disconnect', 'POST deadline expiry'] as const)(
    'revokes a partial token when %s aborts a failed mint read between chunks',
    async trigger => {
      const triggerName = trigger === 'caller disconnect' ? 'caller' : 'deadline';
      const token = ['ghs', `aborted_read_${triggerName}_synthetic_07`].join('_');
      const caller = new AbortController();
      let fireDeadline: (() => void) | undefined;
      const prefix = `{"token":"${token}","expires_at":"${STS_EXPIRY}"`;
      const encoder = new TextEncoder();
      const { relay, upstream, logs, background } = setup(
        async (_url, init) => {
          if (init.method === 'DELETE') {
            if (init.signal?.aborted) throw new Error('compensating revocation was aborted');
            return new Response(null, { status: 204 });
          }
          let pulls = 0;
          const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
              pulls += 1;
              if (pulls === 1) {
                controller.enqueue(encoder.encode(prefix));
                return;
              }
              if (trigger === 'caller disconnect') {
                caller.abort(new Error('caller_disconnect'));
              } else {
                fireDeadline?.();
              }
              controller.error(new Error('upstream_stream_aborted'));
            },
          });
          return new Response(stream, { status: 201 });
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
            [RELAY_AUTHORIZATION_HEADER]: await stsAuthorization(),
            authorization: stsAppAssertion(),
          },
          {
            method: 'POST',
            signal: caller.signal,
            ...jsonBody({ repositories: ['kilocode'], permissions: { contents: 'read' } }),
          }
        )
      );
      const responseText = await response.text();
      await Promise.all(background);
      expect(response.status).toBe(502);
      expect(response.headers.get(GITHUB_RELAY_ERROR_HEADER)).toBe('upstream_invalid_response');
      expect(response.headers.get(GITHUB_RELAY_UPSTREAM_HEADER)).toBeNull();
      expect(upstream.map(call => call.init.method)).toEqual(['POST', 'DELETE']);
      expect(new Headers(upstream[1]?.init.headers).get('authorization')).toBe(`token ${token}`);
      expect(logs).toHaveLength(1);
      expect(logs[0]?.reason).toBe('sts_upstream_invalid_response');
      expect(responseText).not.toContain(token);
      expect(JSON.stringify(logs)).not.toContain(token);
    }
  );

  it.each([
    ['truncated token literal', 'truncated_literal'],
    ['nested token field', 'nested_token'],
  ] as const)(
    'does not schedule revocation for a %s in a failed mint read',
    async (_label, shape) => {
      const token = ['ghs', `not_extractable_${shape}_synthetic_08`].join('_');
      const body =
        shape === 'truncated_literal'
          ? `{"token":"${token.slice(0, -3)}`
          : `{"nested":{"token":"${token}"},"expires_at":`;
      const { relay, upstream, logs, background } = setup(
        async (_url, init) => {
          if (init.method === 'DELETE') return new Response(null, { status: 204 });
          return new Response(body, { status: 201 });
        },
        { now: () => STS_NOW }
      );
      const response = await relay(
        request(
          STS_MINT_PATH,
          {
            [RELAY_AUTHORIZATION_HEADER]: await stsAuthorization(),
            authorization: stsAppAssertion(),
          },
          {
            method: 'POST',
            ...jsonBody({ repositories: ['kilocode'], permissions: { contents: 'read' } }),
          }
        )
      );
      await Promise.all(background);
      expect(response.status).toBe(502);
      expect(response.headers.get(GITHUB_RELAY_ERROR_HEADER)).toBe('upstream_invalid_response');
      expect(upstream.map(call => call.init.method)).toEqual(['POST']);
      expect(background).toEqual([]);
      expect(logs).toHaveLength(1);
      expect(logs[0]?.reason).toBe('sts_upstream_invalid_response');
      expect(JSON.stringify(logs)).not.toContain(token);
    }
  );

  it.each(['caller disconnect', 'POST deadline expiry'] as const)(
    'revokes a validated token and returns 502 upstream_unavailable when %s fires before the 201',
    async trigger => {
      const triggerName = trigger === 'caller disconnect' ? 'caller' : 'deadline';
      const token = ['ghs', `aborted_valid_${triggerName}_synthetic_09`].join('_');
      const caller = new AbortController();
      let fireDeadline: (() => void) | undefined;
      const encoded = new TextEncoder().encode(
        JSON.stringify({
          token,
          expires_at: STS_EXPIRY,
          repository_selection: 'selected',
          repositories: [{ full_name: 'Kilo-Org/kilocode' }],
          permissions: { contents: 'read', metadata: 'read' },
        })
      );
      const revocationSignals: (AbortSignal | null | undefined)[] = [];
      const { relay, upstream, logs, background } = setup(
        async (_url, init) => {
          if (init.method === 'DELETE') {
            if (init.signal?.aborted) throw new Error('compensating revocation was aborted');
            revocationSignals.push(init.signal);
            return new Response(null, { status: 204 });
          }
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(encoded);
              },
              pull(controller) {
                controller.close();
                if (trigger === 'caller disconnect') {
                  caller.abort(new Error('caller_disconnect'));
                } else {
                  fireDeadline?.();
                }
              },
            }),
            { status: 201, headers: { 'content-type': 'application/json' } }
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
        request(
          STS_MINT_PATH,
          {
            [RELAY_AUTHORIZATION_HEADER]: await stsAuthorization(),
            authorization: stsAppAssertion(),
          },
          {
            method: 'POST',
            signal: caller.signal,
            ...jsonBody({ repositories: ['kilocode'], permissions: { contents: 'read' } }),
          }
        )
      );
      const responseText = await response.text();
      await Promise.all(background);
      expect(response.status).toBe(502);
      expect(response.headers.get(GITHUB_RELAY_ERROR_HEADER)).toBe('upstream_unavailable');
      expect(response.headers.get(GITHUB_RELAY_UPSTREAM_HEADER)).toBeNull();
      expect(upstream.map(call => call.init.method)).toEqual(['POST', 'DELETE']);
      expect(new Headers(upstream[1]?.init.headers).get('authorization')).toBe(`token ${token}`);
      expect(revocationSignals).toHaveLength(1);
      expect(revocationSignals[0]?.aborted).toBe(false);
      expect(logs).toHaveLength(1);
      expect(logs[0]?.reason).toBe('upstream_unavailable');
      expect(responseText).not.toContain(token);
      expect(JSON.stringify(logs)).not.toContain(token);
    }
  );

  it('returns 502 without waiting for a stalled compensating revocation and contains its failure', async () => {
    const leakedToken = ['ghs', 'stalled_revoke_synthetic_05'].join('_');
    const revocationStarted = Promise.withResolvers<void>();
    const releaseRevocation = Promise.withResolvers<void>();
    const { relay, upstream, logs, background } = setup(
      async (url, init) => {
        if (init.method === 'DELETE') {
          revocationStarted.resolve();
          await releaseRevocation.promise;
          throw new Error('simulated revocation transport failure');
        }
        if (url.endsWith('/orgs/Kilo-Org/installation')) {
          return Response.json({
            id: STS_GITHUB_APP_RELAY.installationId,
            app_id: STS_GITHUB_APP_RELAY.appId,
            app_slug: STS_GITHUB_APP_RELAY.appSlug,
            account: { login: STS_GITHUB_APP_RELAY.owner },
          });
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
      { now: () => STS_NOW, maxInFlight: 1 }
    );
    const stsAuth = await stsAuthorization();
    const response = await relay(
      request(
        STS_MINT_PATH,
        {
          [RELAY_AUTHORIZATION_HEADER]: stsAuth,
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
    await revocationStarted.promise;
    expect(background).toHaveLength(1);
    // The stalled background revocation no longer occupies the only in-flight slot.
    const lookup = await relay(
      request(STS_INSTALL_PATH, {
        [RELAY_AUTHORIZATION_HEADER]: stsAuth,
        authorization: stsAppAssertion(),
      })
    );
    expect(lookup.status).toBe(200);
    expect(upstream.map(call => call.init.method)).toEqual(['POST', 'DELETE', 'GET']);
    expect(new Headers(upstream[1]?.init.headers).get('authorization')).toBe(
      `token ${leakedToken}`
    );
    expect(logs).toHaveLength(2);
    expect(logs[0]?.reason).toBe('sts_upstream_invalid_response');
    expect(logs[1]?.status).toBe(200);
    releaseRevocation.resolve();
    await expect(Promise.all(background)).resolves.toEqual([undefined]);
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
  ] as const)(
    'contains rejecting upstream body cancellation on %s and preserves relay framing and logs',
    async (routeName, method, target, extraHeaders, bodyOverrides) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('partial'));
        },
        cancel() {
          throw new Error('simulated upstream stream reset');
        },
      });
      const { relay, logs } = setup(async () => new Response(stream, { status: 500 }), {
        now: () => STS_NOW,
      });
      const response = await relay(
        request(
          target,
          {
            [RELAY_AUTHORIZATION_HEADER]: await stsAuthorization(),
            ...extraHeaders,
          },
          { method, ...bodyOverrides }
        )
      );
      expect(response.status).toBe(502);
      expect(response.headers.get(GITHUB_RELAY_ERROR_HEADER)).toBe('upstream_unavailable');
      expect(response.headers.get(GITHUB_RELAY_UPSTREAM_HEADER)).toBeNull();
      expect(logs).toHaveLength(1);
      expect(logs[0]?.route).toBe(routeName);
      expect(logs[0]?.reason).toBe('upstream_unavailable');
    }
  );

  it.each([
    ['malformed JSON', '{"message":"truncated'],
    ['invalid UTF-8', new Uint8Array([0x7b, 0xff, 0x7d])],
  ] as const)(
    'returns 502 upstream_unavailable without upstream provenance for a passthrough 403 with %s',
    async (_label, body) => {
      const { relay, logs } = setup(
        async () =>
          new Response(body, {
            status: 403,
            headers: { 'content-type': 'application/json' },
          }),
        { now: () => STS_NOW }
      );
      const response = await relay(
        request(STS_INSTALL_PATH, {
          [RELAY_AUTHORIZATION_HEADER]: await stsAuthorization(),
          authorization: stsAppAssertion(),
        })
      );
      expect(response.status).toBe(502);
      expect(response.headers.get(GITHUB_RELAY_ERROR_HEADER)).toBe('upstream_unavailable');
      expect(response.headers.get(GITHUB_RELAY_UPSTREAM_HEADER)).toBeNull();
      expect(await response.json()).toEqual({ error: 'upstream_unavailable' });
      expect(logs).toHaveLength(1);
      expect(logs[0]?.reason).toBe('upstream_unavailable');
    }
  );

  it.each([
    [403, 'malformed JSON', '{"message":"truncated'],
    [403, 'invalid UTF-8', new Uint8Array([0x7b, 0xff, 0x7d])],
    [429, 'malformed JSON', '{"message":"truncated'],
    [429, 'invalid UTF-8', new Uint8Array([0x7b, 0xff, 0x7d])],
  ] as const)(
    'returns 502 upstream_unavailable without upstream provenance for a revoke %s with %s',
    async (status, _label, body) => {
      const { relay, logs } = setup(
        async () =>
          new Response(body, {
            status,
            headers: {
              'content-type': 'application/json',
              'retry-after': '45',
            },
          }),
        { now: () => STS_NOW }
      );
      const response = await relay(
        request(
          STS_REVOKE_PATH,
          {
            [RELAY_AUTHORIZATION_HEADER]: await stsAuthorization(),
            authorization: `token ${INSTALLATION_TOKEN}`,
          },
          { method: 'DELETE' }
        )
      );
      expect(response.status).toBe(502);
      expect(response.headers.get(GITHUB_RELAY_ERROR_HEADER)).toBe('upstream_unavailable');
      expect(response.headers.get(GITHUB_RELAY_UPSTREAM_HEADER)).toBeNull();
      expect(response.headers.get('retry-after')).toBeNull();
      expect(await response.json()).toEqual({ error: 'upstream_unavailable' });
      expect(logs).toHaveLength(1);
      expect(logs[0]?.route).toBe('sts-revoke');
      expect(logs[0]?.reason).toBe('upstream_unavailable');
    }
  );

  it('returns 502 upstream_unavailable when a passthrough 403 body stream errors', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"message":"partial'));
        controller.error(new Error('simulated upstream reset'));
      },
      cancel() {
        throw new Error('simulated stream cancel reset');
      },
    });
    const { relay, logs } = setup(async () => new Response(stream, { status: 403 }), {
      now: () => STS_NOW,
    });
    const response = await relay(
      request(STS_INSTALL_PATH, {
        [RELAY_AUTHORIZATION_HEADER]: await stsAuthorization(),
        authorization: stsAppAssertion(),
      })
    );
    expect(response.status).toBe(502);
    expect(response.headers.get(GITHUB_RELAY_ERROR_HEADER)).toBe('upstream_unavailable');
    expect(response.headers.get(GITHUB_RELAY_UPSTREAM_HEADER)).toBeNull();
    expect(logs).toHaveLength(1);
    expect(logs[0]?.reason).toBe('upstream_unavailable');
  });

  it('returns 502 upstream_unavailable when a passthrough 403 body times out', async () => {
    let fireDeadline: (() => void) | undefined;
    const bodyReadPending = Promise.withResolvers<void>();
    const { relay, logs } = setup(
      async (_url, init) =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"message":"slow'));
            },
            pull() {
              bodyReadPending.resolve();
              return new Promise<never>((_resolve, reject) => {
                init.signal?.addEventListener(
                  'abort',
                  () => reject(init.signal?.reason ?? new Error('aborted')),
                  { once: true }
                );
              });
            },
            cancel() {},
          }),
          { status: 403, headers: { 'content-type': 'application/json' } }
        ),
      {
        now: () => STS_NOW,
        armDeadline: (_ms, fire) => {
          fireDeadline = fire;
          return () => undefined;
        },
      }
    );
    const pending = relay(
      request(STS_INSTALL_PATH, {
        [RELAY_AUTHORIZATION_HEADER]: await stsAuthorization(),
        authorization: stsAppAssertion(),
      })
    );
    await bodyReadPending.promise;
    fireDeadline?.();
    const response = await pending;
    expect(response.status).toBe(502);
    expect(response.headers.get(GITHUB_RELAY_ERROR_HEADER)).toBe('upstream_unavailable');
    expect(response.headers.get(GITHUB_RELAY_UPSTREAM_HEADER)).toBeNull();
    expect(logs).toHaveLength(1);
    expect(logs[0]?.reason).toBe('upstream_unavailable');
  });

  it.each([
    [401, null],
    [403, ''],
  ] as const)(
    'passes through a cleanly completed empty %s response with upstream provenance',
    async (status, body) => {
      const { relay, logs } = setup(async () => new Response(body, { status }), {
        now: () => STS_NOW,
      });
      const response = await relay(
        request(STS_INSTALL_PATH, {
          [RELAY_AUTHORIZATION_HEADER]: await stsAuthorization(),
          authorization: stsAppAssertion(),
        })
      );
      expect(response.status).toBe(status);
      expect(response.headers.get(GITHUB_RELAY_ERROR_HEADER)).toBeNull();
      expect(response.headers.get(GITHUB_RELAY_UPSTREAM_HEADER)).toBe(GITHUB_RELAY_UPSTREAM_VALUE);
      expect(await response.json()).toEqual({});
      expect(logs).toHaveLength(1);
      expect(logs[0]?.reason).toBeNull();
    }
  );

  it.each([
    [
      403,
      { message: 'You have exceeded a secondary rate limit.' },
      undefined,
      60_000,
      'secondary_rate_limit',
    ],
    [429, {}, '45', 45_000, 'rate_limit'],
  ] as const)(
    'forwards GitHub revoke %s error details so STS classifies rate limits and backoff',
    async (status, body, retryAfter, expectedWait, expectedCause) => {
      const { relay, logs } = setup(
        async () =>
          new Response(JSON.stringify(body), {
            status,
            headers: {
              'content-type': 'application/json',
              ...(retryAfter === undefined ? {} : { 'retry-after': retryAfter }),
            },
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
      expect(await tokens.revokeInstallationTokenWithOutcome(INSTALLATION_TOKEN)).toEqual({
        status: 'unavailable',
        retryAfterMs: expectedWait,
        httpStatus: status,
        cause: expectedCause,
      });
      expect(logs).toHaveLength(1);
      expect(logs[0]?.reason).toBeNull();
    }
  );

  it.each([302, 403, 429, 500] as const)(
    'logs one bounded revocation failure for HTTP %s without leaking the token or body',
    async status => {
      const leakedToken = ['ghs', `revoke_http_${status}_synthetic_10`].join('_');
      const revokeFailures: RelayRevokeFailureLog[] = [];
      const { relay, logs, background } = setup(
        async (_url, init) => {
          if (init.method === 'DELETE') {
            return new Response(JSON.stringify({ message: `private body ${leakedToken}` }), {
              status,
              headers: { 'content-type': 'application/json' },
            });
          }
          return Response.json(overScopedReply(leakedToken), { status: 201 });
        },
        {
          now: () => STS_NOW,
          onRevokeFailure: line => revokeFailures.push({ ...line }),
        }
      );
      const response = await relay(
        request(
          STS_MINT_PATH,
          {
            [RELAY_AUTHORIZATION_HEADER]: await stsAuthorization(),
            authorization: stsAppAssertion(),
          },
          {
            method: 'POST',
            ...jsonBody({ repositories: ['kilocode'], permissions: { contents: 'read' } }),
          }
        )
      );
      const responseText = await response.text();
      await Promise.all(background);
      expect(response.status).toBe(502);
      expect(revokeFailures).toEqual([
        {
          event: 'github_app_relay_revoke_failed',
          route: 'sts-access-tokens',
          reason: 'http_status',
          status,
          errorName: null,
          ms: 0,
        },
      ]);
      const serialized = JSON.stringify({ logs, revokeFailures, responseText });
      expect(serialized).not.toContain(leakedToken);
      expect(serialized).not.toContain('private body');
      expect(serialized).not.toContain('authorization');
      expect(serialized).not.toContain('stack');
    }
  );

  it('does not log a failure for a 2xx revocation even when body cancellation rejects', async () => {
    const leakedToken = ['ghs', 'revoke_ok_cancel_synthetic_11'].join('_');
    const revokeFailures: RelayRevokeFailureLog[] = [];
    let cancelCalled = false;
    const { relay, upstream, background } = setup(
      async (_url, init) => {
        if (init.method === 'DELETE') {
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('partial'));
              },
              cancel() {
                cancelCalled = true;
                throw new Error('simulated revoke stream reset');
              },
            }),
            { status: 200 }
          );
        }
        return Response.json(overScopedReply(leakedToken), { status: 201 });
      },
      {
        now: () => STS_NOW,
        onRevokeFailure: line => revokeFailures.push({ ...line }),
      }
    );
    const response = await relay(
      request(
        STS_MINT_PATH,
        {
          [RELAY_AUTHORIZATION_HEADER]: await stsAuthorization(),
          authorization: stsAppAssertion(),
        },
        {
          method: 'POST',
          ...jsonBody({ repositories: ['kilocode'], permissions: { contents: 'read' } }),
        }
      )
    );
    await Promise.all(background);
    expect(response.status).toBe(502);
    expect(upstream.filter(call => call.init.method === 'DELETE')).toHaveLength(1);
    expect(cancelCalled).toBe(true);
    expect(revokeFailures).toEqual([]);
  });

  it('logs a bounded transport_error when compensating revocation fetch rejects', async () => {
    const leakedToken = ['ghs', 'revoke_transport_synthetic_12'].join('_');
    const revokeFailures: RelayRevokeFailureLog[] = [];
    const { relay, background } = setup(
      async (_url, init) => {
        if (init.method === 'DELETE') {
          throw new TypeError(`network failed for ${leakedToken}`);
        }
        return Response.json(overScopedReply(leakedToken), { status: 201 });
      },
      {
        now: () => STS_NOW,
        onRevokeFailure: line => revokeFailures.push({ ...line }),
      }
    );
    const response = await relay(
      request(
        STS_MINT_PATH,
        {
          [RELAY_AUTHORIZATION_HEADER]: await stsAuthorization(),
          authorization: stsAppAssertion(),
        },
        {
          method: 'POST',
          ...jsonBody({ repositories: ['kilocode'], permissions: { contents: 'read' } }),
        }
      )
    );
    await Promise.all(background);
    expect(response.status).toBe(502);
    expect(revokeFailures).toEqual([
      {
        event: 'github_app_relay_revoke_failed',
        route: 'sts-access-tokens',
        reason: 'transport_error',
        status: null,
        errorName: 'TypeError',
        ms: 0,
      },
    ]);
    expect(JSON.stringify(revokeFailures)).not.toContain(leakedToken);
    expect(JSON.stringify(revokeFailures)).not.toContain('network failed');
  });

  it('logs timeout when the revocation deadline aborts the compensating request', async () => {
    const leakedToken = ['ghs', 'revoke_timeout_synthetic_13'].join('_');
    const revokeFailures: RelayRevokeFailureLog[] = [];
    const revokeStarted = Promise.withResolvers<void>();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { relay, background } = setup(
        async (_url, init) => {
          if (init.method === 'DELETE') {
            revokeStarted.resolve();
            return await new Promise<Response>((_resolve, reject) => {
              init.signal?.addEventListener(
                'abort',
                () => reject(init.signal?.reason ?? new Error('aborted')),
                { once: true }
              );
            });
          }
          return Response.json(overScopedReply(leakedToken), { status: 201 });
        },
        {
          now: () => STS_NOW,
          onRevokeFailure: line => revokeFailures.push({ ...line }),
        }
      );
      const response = await relay(
        request(
          STS_MINT_PATH,
          {
            [RELAY_AUTHORIZATION_HEADER]: await stsAuthorization(),
            authorization: stsAppAssertion(),
          },
          {
            method: 'POST',
            ...jsonBody({ repositories: ['kilocode'], permissions: { contents: 'read' } }),
          }
        )
      );
      expect(response.status).toBe(502);
      await revokeStarted.promise;
      await vi.advanceTimersByTimeAsync(10_000);
      await Promise.all(background);
      expect(revokeFailures).toEqual([
        {
          event: 'github_app_relay_revoke_failed',
          route: 'sts-access-tokens',
          reason: 'timeout',
          status: null,
          errorName: 'Error',
          ms: 0,
        },
      ]);
      expect(JSON.stringify(revokeFailures)).not.toContain(leakedToken);
    } finally {
      vi.useRealTimers();
    }
  });

  it('logs UnknownError when the revocation error constructor getter throws', async () => {
    const leakedToken = ['ghs', 'revoke_constructor_synthetic_14'].join('_');
    const revokeFailures: RelayRevokeFailureLog[] = [];
    const unexpected = new TypeError(`unexpected ${leakedToken}`);
    Object.defineProperty(unexpected, 'constructor', {
      get() {
        throw new Error('unexpected constructor access');
      },
    });
    const { relay, background } = setup(
      async (_url, init) => {
        if (init.method === 'DELETE') throw unexpected;
        return Response.json(overScopedReply(leakedToken), { status: 201 });
      },
      {
        now: () => STS_NOW,
        onRevokeFailure: line => revokeFailures.push({ ...line }),
      }
    );
    const response = await relay(
      request(
        STS_MINT_PATH,
        {
          [RELAY_AUTHORIZATION_HEADER]: await stsAuthorization(),
          authorization: stsAppAssertion(),
        },
        {
          method: 'POST',
          ...jsonBody({ repositories: ['kilocode'], permissions: { contents: 'read' } }),
        }
      )
    );
    await Promise.all(background);
    expect(response.status).toBe(502);
    expect(revokeFailures).toEqual([
      {
        event: 'github_app_relay_revoke_failed',
        route: 'sts-access-tokens',
        reason: 'transport_error',
        status: null,
        errorName: 'UnknownError',
        ms: 0,
      },
    ]);
    expect(JSON.stringify(revokeFailures)).not.toContain(leakedToken);
  });

  it('logs background_error when the revocation promise rejects unexpectedly', async () => {
    const leakedToken = ['ghs', 'revoke_background_synthetic_14'].join('_');
    const revokeFailures: RelayRevokeFailureLog[] = [];
    let nowCalls = 0;
    const { relay, background } = setup(
      async (_url, init) => {
        if (init.method === 'DELETE') return new Response(null, { status: 500 });
        return Response.json(overScopedReply(leakedToken), { status: 201 });
      },
      {
        now: () => {
          nowCalls += 1;
          // Relay start, assertion validation, reply validation, then revocation's start:
          // throwing there rejects the compensation promise before its internal try block.
          if (nowCalls === 4) throw new Error('unexpected revocation clock failure');
          return STS_NOW;
        },
        onRevokeFailure: line => revokeFailures.push({ ...line }),
      }
    );
    const response = await relay(
      request(
        STS_MINT_PATH,
        {
          [RELAY_AUTHORIZATION_HEADER]: await stsAuthorization(),
          authorization: stsAppAssertion(),
        },
        {
          method: 'POST',
          ...jsonBody({ repositories: ['kilocode'], permissions: { contents: 'read' } }),
        }
      )
    );
    await Promise.all(background);
    expect(response.status).toBe(502);
    expect(revokeFailures).toEqual([
      {
        event: 'github_app_relay_revoke_failed',
        route: 'sts-access-tokens',
        reason: 'background_error',
        status: null,
        errorName: 'Error',
        ms: 0,
      },
    ]);
    expect(revokeFailures).toHaveLength(1);
    expect(JSON.stringify(revokeFailures)).not.toContain(leakedToken);
  });

  it('contains a throwing onRevokeFailure sink without duplicate events or unhandled rejections', async () => {
    const leakedToken = ['ghs', 'revoke_sink_synthetic_15'].join('_');
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    let calls = 0;
    const rawBackground: Promise<unknown>[] = [];
    try {
      const { relay } = setup(
        async (_url, init) => {
          if (init.method === 'DELETE') return new Response(null, { status: 500 });
          return Response.json(overScopedReply(leakedToken), { status: 201 });
        },
        {
          now: () => STS_NOW,
          waitUntil: promise => {
            rawBackground.push(promise);
          },
          onRevokeFailure: () => {
            calls += 1;
            throw new Error('sink failure');
          },
        }
      );
      const response = await relay(
        request(
          STS_MINT_PATH,
          {
            [RELAY_AUTHORIZATION_HEADER]: await stsAuthorization(),
            authorization: stsAppAssertion(),
          },
          {
            method: 'POST',
            ...jsonBody({ repositories: ['kilocode'], permissions: { contents: 'read' } }),
          }
        )
      );
      await new Promise(resolve => setImmediate(resolve));
      expect(response.status).toBe(502);
      expect(calls).toBe(1);
      expect(rawBackground).toHaveLength(1);
      await expect(Promise.allSettled(rawBackground)).resolves.toEqual([
        { status: 'fulfilled', value: undefined },
      ]);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
