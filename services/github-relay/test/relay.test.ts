import {
  GITHUB_RELAY_ERROR_HEADER,
  GITHUB_RELAY_UPSTREAM_HEADER,
  GITHUB_RELAY_UPSTREAM_VALUE,
  MIGRATION_PROXY_GITHUB_MINT_PROOF,
  STS_GITHUB_APP_RELAY,
  STS_GITHUB_RELAY_MIGRATION_PROXY_MINT,
  STS_GITHUB_RELAY_MIGRATION_PROXY_MINT_PROOF,
  STS_GITHUB_RELAY_MIGRATION_PROXY_READ,
  STS_GITHUB_RELAY_STS_GITHUB_APP_MINT,
  STS_INTERNAL_WORKLOAD,
} from '@kilocode/sts-contracts';
import { createVerifier, type JwksSource } from '@kilocode/verify';
import {
  SignJWT,
  calculateJwkThumbprint,
  exportJWK,
  exportPKCS8,
  generateKeyPair,
  jwtVerify,
} from 'jose';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { beforeAll, describe, expect, it } from 'vitest';
import { createGithubClient } from '../../migration-proxy/src/github';
import { signAppJwt } from '../../sts/src/github/app-jwt';
import { GithubAppTokens } from '../../sts/src/github/app-tokens';
import type { MintPost } from '../src/installation-mint';
import {
  RELAY_AUTHORIZATION_HEADER,
  bearerIssuer,
  createRelay,
  type RelayDeps,
  type RelayLog,
  type RelayRequest,
  type StsVerifier,
} from '../src/relay';
import { BodyTooLargeError, MAX_STS_MINT_BODY_BYTES } from '../src/sts-github-app';
import { createRelayServer } from '../src/server';

const PRODUCTION_ISSUER = 'https://sts.test';
const STAGING_ISSUER = 'https://sts-staging.test';
const SHA = 'c'.repeat(40);
const TREE = `/migration-proxy/repos/Kilo-Org/cloud/git/trees/${SHA}`;
const INSTALLATION_TOKEN = 'ghs_installationtokenvalue';

type Issuer = {
  issuer: string;
  environment: 'staging' | 'production';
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
let staging: Issuer;
beforeAll(async () => {
  production = await issuer(PRODUCTION_ISSUER, 'production');
  staging = await issuer(STAGING_ISSUER, 'staging');
});

async function stsToken(from: Issuer, overrides: Record<string, unknown> = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return await new SignJWT({
    iss: from.issuer,
    exp: now + 300,
    aud: 'github-relay',
    sub: 'service:migration-proxy',
    client_id: 'migration-proxy',
    iat: now,
    jti: crypto.randomUUID(),
    scope: 'github-relay:migration-proxy.read',
    req: 'migration-proxy',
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
      audience: 'github-relay',
      environment: from.environment,
      resourceMetadataUrl: 'https://github-relay.test/.well-known/oauth-protected-resource',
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
    verifiers: [verifierOf(production), verifierOf(staging)],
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

const githubTree = () =>
  Response.json(
    { sha: SHA, truncated: false, tree: [] },
    {
      headers: {
        'x-ratelimit-remaining': '4999',
        'set-cookie': 'session=abc',
        'x-github-request-id': 'ABCD',
      },
    }
  );

const PROOF_PATH = '/migration-proxy/mint-proof';
const PROOF_SCOPE = 'github-relay:migration-proxy.mint-proof';
const PROOF_NOW = 1_800_000_000_000;
const PROOF_SECONDS = PROOF_NOW / 1000;
const PROOF_EXPIRY = new Date(PROOF_NOW + 3_600_000).toISOString();
const PROOF_TOKEN = 'synthetic-installation-token';
const PROOF_REPOSITORY = { id: 1145038391, full_name: 'Kilo-Org/cloud' };
const PROOF_REPLY = {
  token: PROOF_TOKEN,
  expires_at: PROOF_EXPIRY,
  repository_selection: 'selected',
  repositories: [PROOF_REPOSITORY],
  permissions: { contents: 'read' },
};

function appAssertion(claims: Record<string, unknown> = {}, alg = 'RS256'): string {
  const header = Buffer.from(JSON.stringify({ alg, typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({ iat: PROOF_SECONDS - 60, exp: PROOF_SECONDS + 60, iss: '5952011', ...claims })
  ).toString('base64url');
  return `Bearer ${header}.${payload}.synthetic-signature`;
}

async function proofHeaders(
  from = staging,
  claims: Record<string, unknown> = {},
  authorization = appAssertion()
): Promise<Record<string, string>> {
  return {
    [RELAY_AUTHORIZATION_HEADER]: `Bearer ${await stsToken(from, { scope: PROOF_SCOPE, ...claims })}`,
    authorization,
  };
}

function setupProof(answer: MintPost, extra: Partial<RelayDeps> = {}) {
  const posts: Parameters<MintPost>[] = [];
  return {
    ...setup(async () => githubTree(), {
      now: () => PROOF_NOW,
      migrationProxyMintProofPost: async (...args) => {
        posts.push(args);
        return await answer(...args);
      },
      ...extra,
    }),
    posts,
  };
}

describe('the migration proxy mint proof control', () => {
  it('uses exactly the shared route, App, installation, repository and scope pins', () => {
    expect(MIGRATION_PROXY_GITHUB_MINT_PROOF).toEqual({
      path: PROOF_PATH,
      appId: '5952011',
      installationId: '186479258',
      repositoryId: 1145038391,
      assertionLifetimeSeconds: 60,
    });
    expect(STS_GITHUB_RELAY_MIGRATION_PROXY_MINT_PROOF).toEqual({
      audience: 'github-relay',
      scope: PROOF_SCOPE,
    });
  });

  it('is an ordinary path refusal without explicit enablement', async () => {
    const { relay, upstream, logs } = setup(async () => githubTree(), { now: () => PROOF_NOW });
    const response = await relay(request(PROOF_PATH, await proofHeaders(), { method: 'POST' }));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'not_allowed' });
    expect(upstream).toEqual([]);
    expect(logs[0]).toMatchObject({ route: null, reason: 'path_not_allowed' });
  });

  it('does not enable proof without a staging verifier', async () => {
    const { relay, posts, upstream } = setupProof(async () => Response.json(PROOF_REPLY), {
      verifiers: [verifierOf(production)],
    });
    const response = await relay(
      request(PROOF_PATH, await proofHeaders(production), { method: 'POST' })
    );
    expect(response.status).toBe(403);
    expect(posts).toEqual([]);
    expect(upstream).toEqual([]);
  });

  it('sends one fixed contents-only POST and returns only the validated token and expiry', async () => {
    const { relay, posts, upstream, logs } = setupProof(async () =>
      Response.json(
        {
          ...PROOF_REPLY,
          permissions: { contents: 'read', metadata: 'read' },
          provider: 'private',
        },
        { status: 201, headers: { 'x-github-request-id': 'do-not-return' } }
      )
    );
    const headers = await proofHeaders();
    const response = await relay(
      request(
        PROOF_PATH,
        { ...headers, accept: 'text/html', cookie: 'do-not-send', 'x-github-api-version': 'bad' },
        { method: 'POST' }
      )
    );
    expect(response.status).toBe(201);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-github-request-id')).toBeNull();
    expect(await response.json()).toEqual({ token: PROOF_TOKEN, expires_at: PROOF_EXPIRY });
    expect(posts).toEqual([
      [
        'https://api.github.com/app/installations/186479258/access_tokens',
        {
          method: 'POST',
          headers: {
            authorization: headers.authorization,
            accept: 'application/vnd.github+json',
            'content-type': 'application/json',
            'user-agent': 'kilo-github-relay (migration-proxy-mint-proof)',
            'x-github-api-version': '2022-11-28',
          },
          body: '{"repository_ids":[1145038391],"permissions":{"contents":"read"}}',
          signal: expect.any(AbortSignal),
        },
      ],
    ]);
    expect(upstream).toEqual([]);
    expect(logs).toEqual([
      {
        method: 'POST',
        route: 'mint-proof',
        caller: 'migration-proxy',
        environment: 'staging',
        status: 201,
        reason: null,
        ms: 0,
      },
    ]);
  });

  it('keeps the read and mint grants separate even when proof is enabled', async () => {
    const { relay, posts, upstream } = setupProof(async () => Response.json(PROOF_REPLY));
    const read = await proofHeaders(staging, { scope: 'github-relay:migration-proxy.read' });
    const refusedMint = await relay(request(PROOF_PATH, read, { method: 'POST' }));
    expect(refusedMint.status).toBe(403);
    const refusedRead = await relay(request(TREE, await proofHeaders()));
    expect(refusedRead.status).toBe(403);
    const response = await relay(request(TREE, { ...read, authorization: `token ${PROOF_TOKEN}` }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ sha: SHA, truncated: false, tree: [] });
    expect(posts).toEqual([]);
    expect(upstream).toHaveLength(1);
    expect(upstream[0].init.method).toBe('GET');
  });

  it.each([
    [
      'unknown workload',
      () => proofHeaders(staging, { sub: 'service:web', client_id: 'web', req: 'web' }),
      403,
    ],
    ['production', () => proofHeaders(production), 401],
    ['wrong environment claim', () => proofHeaders(staging, { env: 'production' }), 401],
    ['wrong audience', () => proofHeaders(staging, { aud: 'session-ingest' }), 403],
    ['no service token', async () => ({ authorization: appAssertion() }), 401],
    [
      'oversized service token',
      async () => ({ ...(await proofHeaders()), [RELAY_AUTHORIZATION_HEADER]: 'a'.repeat(4097) }),
      401,
    ],
  ])('refuses %s before a GitHub request', async (_label, headers, status) => {
    const { relay, posts, upstream } = setupProof(async () => Response.json(PROOF_REPLY));
    const response = await relay(request(PROOF_PATH, await headers(), { method: 'POST' }));
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error: 'not_allowed' });
    expect(posts).toEqual([]);
    expect(upstream).toEqual([]);
  });

  it.each([
    { target: PROOF_PATH, method: 'GET', hasBody: false, status: 405 },
    { target: PROOF_PATH, method: 'PUT', hasBody: false, status: 405 },
    { target: PROOF_PATH, method: 'POST', hasBody: true, status: 400 },
    { target: `${PROOF_PATH}?`, method: 'POST', hasBody: false, status: 403 },
    { target: `${PROOF_PATH}?installation_id=2`, method: 'POST', hasBody: false, status: 403 },
    { target: `${PROOF_PATH}/2`, method: 'POST', hasBody: false, status: 403 },
    { target: `/other-caller${PROOF_PATH}`, method: 'POST', hasBody: false, status: 403 },
    { target: '/migration-proxy/%6dint-proof', method: 'POST', hasBody: false, status: 403 },
    { target: `https://relay.test${PROOF_PATH}`, method: 'POST', hasBody: false, status: 400 },
  ])(
    'only accepts an exact bodyless POST, not $method $target (body=$hasBody)',
    async ({ target, method, hasBody, status }) => {
      const { relay, posts, upstream } = setupProof(async () => Response.json(PROOF_REPLY));
      const response = await relay(request(target, await proofHeaders(), { method, hasBody }));
      expect(response.status).toBe(status);
      expect(posts).toEqual([]);
      expect(upstream).toEqual([]);
    }
  );

  it.each([
    ['an installation token', `token ${PROOF_TOKEN}`],
    ['an invalid JWT', 'Bearer a.b.c'],
    ['another App', appAssertion({ iss: '5952012' })],
    ['another signature algorithm', appAssertion({}, 'HS256')],
    ['a caller-provided installation', appAssertion({ installation_id: '186479259' })],
    ['an expired assertion', appAssertion({ exp: PROOF_SECONDS })],
    ['a future issuance', appAssertion({ iat: PROOF_SECONDS + 1 })],
    ['too much remaining validity', appAssertion({ iat: PROOF_SECONDS, exp: PROOF_SECONDS + 66 })],
    ['too long a signed lifetime', appAssertion({ iat: PROOF_SECONDS - 61 })],
    ['an oversized assertion', `Bearer ${'a'.repeat(4096)}`],
  ])('rejects %s without sending the GitHub authorization', async (_label, authorization) => {
    const { relay, posts } = setupProof(async () => Response.json(PROOF_REPLY));
    const response = await relay(
      request(PROOF_PATH, await proofHeaders(staging, {}, authorization), { method: 'POST' })
    );
    expect(response.status).toBe(400);
    expect(posts).toEqual([]);
  });

  it.each([
    ['missing selection mode', { repository_selection: undefined }],
    ['all-repository selection', { repository_selection: 'all' }],
    ['missing repository list', { repositories: undefined }],
    ['another repository ID', { repositories: [{ ...PROOF_REPOSITORY, id: 1145038392 }] }],
    [
      'another repository name',
      { repositories: [{ ...PROOF_REPOSITORY, full_name: 'Kilo-Org/another' }] },
    ],
    [
      'additional repository',
      { repositories: [PROOF_REPOSITORY, { id: 2, full_name: 'Kilo-Org/another' }] },
    ],
    ['no permissions', { permissions: undefined }],
    ['missing contents permission', { permissions: { metadata: 'read' } }],
    ['contents write', { permissions: { contents: 'write' } }],
    ['metadata write', { permissions: { contents: 'read', metadata: 'write' } }],
    ['additional read scope', { permissions: { contents: 'read', pull_requests: 'read' } }],
    ['unsafe token syntax', { token: 'not a bearer token' }],
    ['missing token', { token: undefined }],
    ['bad expiry', { expires_at: 'tomorrow' }],
    ['expired result', { expires_at: new Date(PROOF_NOW).toISOString() }],
    ['too long an expiry', { expires_at: new Date(PROOF_NOW + 3_606_000).toISOString() }],
  ])('does not return the credential for %s', async (_label, override) => {
    const { relay, posts, logs } = setupProof(async () =>
      Response.json({ ...PROOF_REPLY, ...override }, { status: 201 })
    );
    const response = await relay(request(PROOF_PATH, await proofHeaders(), { method: 'POST' }));
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: 'upstream_unavailable' });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(logs[0]).toMatchObject({ reason: 'proof_upstream_refused' });
    expect(JSON.stringify(logs)).not.toContain(PROOF_TOKEN);
    expect(posts).toHaveLength(1);
  });

  it.each([
    { expiresAt: '2027-02-29T00:30:00Z', status: 502 },
    { expiresAt: '2027-03-01T00:30:00Z', status: 201 },
  ])(
    'answers $status for expiry $expiresAt without normalizing the calendar',
    async ({ expiresAt, status }) => {
      const now = Date.parse('2027-03-01T00:00:00Z');
      const authorization = appAssertion({ iat: now / 1000 - 60, exp: now / 1000 + 60 });
      const { relay } = setupProof(
        async () => Response.json({ ...PROOF_REPLY, expires_at: expiresAt }, { status: 201 }),
        { now: () => now }
      );
      const response = await relay(
        request(PROOF_PATH, await proofHeaders(staging, {}, authorization), { method: 'POST' })
      );
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual(
        status === 201
          ? { token: PROOF_TOKEN, expires_at: expiresAt }
          : { error: 'upstream_unavailable' }
      );
    }
  );

  it.each([
    ['a redirect', () => Response.redirect('https://other.test/mint', 307)],
    ['a GitHub failure', () => new Response(PROOF_TOKEN, { status: 403 })],
    ['invalid JSON', () => new Response(`bad-json:${PROOF_TOKEN}`, { status: 201 })],
    [
      'oversized JSON',
      () => new Response(' '.repeat(32 * 1024) + JSON.stringify(PROOF_REPLY), { status: 201 }),
    ],
  ])('refuses %s with no retry or provider detail', async (_label, answer) => {
    const { relay, posts } = setupProof(async () => answer());
    const response = await relay(request(PROOF_PATH, await proofHeaders(), { method: 'POST' }));
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: 'upstream_unavailable' });
    expect(response.headers.get('location')).toBeNull();
    expect(posts).toHaveLength(1);
  });

  it.each(['deadline', 'disconnect'] as const)(
    'never mints for a verification interrupted by %s',
    async interruption => {
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const deadline = Promise.withResolvers<() => void>();
      const connection = new AbortController();
      const sts = verifierOf(staging);
      const verify = sts.verifier.verify;
      let verifications = 0;
      const { relay, posts } = setupProof(async () => Response.json(PROOF_REPLY, { status: 201 }), {
        verifiers: [
          {
            ...sts,
            verifier: {
              ...sts.verifier,
              async verify(...args) {
                verifications += 1;
                if (verifications === 1) {
                  entered.resolve();
                  await release.promise;
                }
                return await verify(...args);
              },
            },
          },
        ],
        armDeadline: (ms, fire) => {
          expect(ms).toBe(10_000);
          deadline.resolve(fire);
          return () => undefined;
        },
      });
      const headers = await proofHeaders();
      const first = relay(
        request(PROOF_PATH, headers, { method: 'POST', signal: connection.signal })
      );
      try {
        await entered.promise;
        if (interruption === 'deadline') (await deadline.promise)();
        else connection.abort();
        expect(posts).toEqual([]);
      } finally {
        release.resolve();
      }
      expect((await first).status).toBe(502);
      expect(posts).toEqual([]);
      expect((await relay(request(PROOF_PATH, headers, { method: 'POST' }))).status).toBe(201);
      expect(verifications).toBe(2);
      expect(posts).toHaveLength(1);
    }
  );

  it('aborts a stalled upstream body at the deadline and frees the proof slot', async () => {
    const deadline = Promise.withResolvers<() => void>();
    const reading = Promise.withResolvers<AbortSignal>();
    let stalled = true;
    const { relay, posts } = setupProof(
      async (_url, { signal }) => {
        if (!stalled) return Response.json(PROOF_REPLY, { status: 201 });
        return {
          status: 201,
          body: new ReadableStream<Uint8Array>({
            pull(controller) {
              signal.addEventListener('abort', () => controller.error(new Error('abort')), {
                once: true,
              });
              reading.resolve(signal);
            },
          }),
        };
      },
      {
        armDeadline: (ms, fire) => {
          expect(ms).toBe(10_000);
          deadline.resolve(fire);
          return () => undefined;
        },
      }
    );
    const headers = await proofHeaders();
    const proof = relay(request(PROOF_PATH, headers, { method: 'POST' }));
    const signal = await reading.promise;
    const busy = await relay(request(PROOF_PATH, headers, { method: 'POST' }));
    expect(busy.status).toBe(503);
    (await deadline.promise)();
    expect((await proof).status).toBe(502);
    expect(signal.aborted).toBe(true);
    expect(posts).toHaveLength(1);
    const alreadyAborted = await relay(
      request(PROOF_PATH, headers, { method: 'POST', signal: AbortSignal.abort() })
    );
    expect(alreadyAborted.status).toBe(502);
    expect(posts).toHaveLength(1);
    stalled = false;
    const next = await relay(request(PROOF_PATH, headers, { method: 'POST' }));
    expect(next.status).toBe(201);
  });
});

const MINT_PATH = '/migration-proxy/mint';
const MINT_SCOPE = STS_GITHUB_RELAY_MIGRATION_PROXY_MINT.scope;
const MINT_PERMISSIONS = { contents: 'read', pull_requests: 'read' };
const MINT_REPLY = { ...PROOF_REPLY, permissions: MINT_PERMISSIONS };

async function listenLoopback(server: Server): Promise<string> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('expected TCP address');
  return `http://127.0.0.1:${address.port}`;
}

describe('the staging migration installation mint', () => {
  it('mints through the real relay HTTP server and reads reviews from loopback GitHub', async () => {
    const { privateKey, publicKey } = await generateKeyPair('RS256', { extractable: true });
    const appPem = await exportPKCS8(privateKey);
    const mintToken = await stsToken(staging, { scope: MINT_SCOPE });
    const readToken = await stsToken(staging);
    const paths: string[] = [];
    const expectedBody = JSON.stringify({
      repository_ids: [1145038391],
      permissions: MINT_PERMISSIONS,
    });
    const fixtureReply = {
      ...MINT_REPLY,
      permissions: { ...MINT_PERMISSIONS, metadata: 'read' },
    };
    let assertion = '';
    await using github = createServer((req, res) => {
      const { method, url, headers } = req;
      paths.push(`${method} ${url}`);
      if (headers[RELAY_AUTHORIZATION_HEADER] !== undefined) {
        res.writeHead(400).end();
      } else if (method === 'POST' && url === '/app/installations/186479258/access_tokens') {
        let raw = '';
        req.setEncoding('utf8').on('data', (part: string) => {
          raw += part;
        });
        req.on('end', () => {
          assertion = headers.authorization ?? '';
          if (raw !== expectedBody || !assertion.startsWith('Bearer ')) {
            res.writeHead(400).end();
            return;
          }
          void jwtVerify(assertion.slice(7), publicKey, {
            issuer: '5952011',
            currentDate: new Date(PROOF_NOW),
            maxTokenAge: '120s',
          }).then(
            () => res.writeHead(201).end(JSON.stringify(fixtureReply)),
            () => res.writeHead(401).end()
          );
        });
      } else if (
        method === 'GET' &&
        url === '/repos/Kilo-Org/cloud/pulls/1/reviews?per_page=100&page=1' &&
        headers.authorization === `token ${PROOF_TOKEN}`
      ) {
        res
          .writeHead(200)
          .end(JSON.stringify([{ user: { id: 2 }, state: 'APPROVED', commit_id: SHA }]));
      } else {
        res.writeHead(403).end();
      }
    });
    const githubUrl = await listenLoopback(github);
    const upstream = (url: string, init: RequestInit) => {
      const { pathname, search } = new URL(url);
      return fetch(`${githubUrl}${pathname}${search}`, { ...init, redirect: 'manual' });
    };
    const { relay, logs } = setup(upstream, {
      migrationProxyMintPost: upstream,
      now: () => PROOF_NOW,
    });
    await using server = createRelayServer(relay);
    const relayUrl = await listenLoopback(server);
    const client = createGithubClient(
      {
        appId: '5952011',
        installationId: '186479258',
        apiUrl: 'http://127.0.0.1:1',
        privateKey: async () => appPem,
        relay: {
          url: `${relayUrl}/migration-proxy`,
          token: async () => readToken,
          invalidate: () => undefined,
          mint: { token: async () => mintToken, invalidate: () => undefined },
        },
      },
      (url, init) => {
        if (new URL(url).origin !== relayUrl) throw new Error('proxy must use the relay');
        return fetch(url, init);
      },
      () => PROOF_NOW
    );
    const approved = [{ userId: 2, state: 'APPROVED', commitId: SHA }];
    expect(await Promise.all([client.reviews(1), client.reviews(1)])).toEqual([approved, approved]);
    expect(paths).toEqual([
      'POST /app/installations/186479258/access_tokens',
      'GET /repos/Kilo-Org/cloud/pulls/1/reviews?per_page=100&page=1',
      'GET /repos/Kilo-Org/cloud/pulls/1/reviews?per_page=100&page=1',
    ]);
    expect(
      logs.map(({ route, caller, environment, status }) => [route, caller, environment, status])
    ).toEqual([
      ['mint', 'migration-proxy', 'staging', 201],
      ['reviews', 'migration-proxy', 'staging', 200],
      ['reviews', 'migration-proxy', 'staging', 200],
    ]);
    const emitted = JSON.stringify(logs);
    expect(
      [PROOF_TOKEN, mintToken, readToken, assertion].some(value => emitted.includes(value))
    ).toBe(false);
  });

  it('does not let a pending unauthorized verification block an authenticated mint', async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const unauthorized = await proofHeaders(staging, { scope: PROOF_SCOPE });
    const authorized = await proofHeaders(staging, { scope: MINT_SCOPE });
    const sts = verifierOf(staging);
    const { relay } = setup(async () => githubTree(), {
      now: () => PROOF_NOW,
      migrationProxyMintPost: async () => Response.json(MINT_REPLY, { status: 201 }),
      verifiers: [
        {
          ...sts,
          verifier: {
            ...sts.verifier,
            async verify(...args) {
              if (args[0] === unauthorized[RELAY_AUTHORIZATION_HEADER]) {
                entered.resolve();
                await release.promise;
              }
              return await sts.verifier.verify(...args);
            },
          },
        },
      ],
    });
    const refused = relay(request(MINT_PATH, unauthorized, { method: 'POST' }));
    try {
      await entered.promise;
      const response = await relay(request(MINT_PATH, authorized, { method: 'POST' }));
      expect(response.status).toBe(201);
      await response.body?.cancel();
    } finally {
      release.resolve();
    }
    expect((await refused).status).toBe(403);
  });

  it.each([
    ['disabled route', MINT_PATH, {}, {}, false, 403],
    [
      'different workload',
      MINT_PATH,
      { sub: 'service:web', client_id: 'web', req: 'web' },
      {},
      true,
      403,
    ],
    [
      'read scope',
      MINT_PATH,
      { scope: STS_GITHUB_RELAY_MIGRATION_PROXY_READ.scope },
      {},
      true,
      403,
    ],
    ['proof scope', MINT_PATH, { scope: PROOF_SCOPE }, {}, true, 403],
    ['mint scope on proof route', PROOF_PATH, {}, {}, true, 403],
    ['another installation', `${MINT_PATH}?installation_id=2`, {}, {}, true, 403],
    ['permission override', MINT_PATH, {}, { hasBody: true }, true, 400],
  ])(
    'refuses %s without contacting GitHub',
    async (_name, path, claims, overrides, enabled, status) => {
      const posts: string[] = [];
      const post: MintPost = async url => {
        posts.push(url);
        return Response.json(MINT_REPLY, { status: 201 });
      };
      const { relay, upstream } = setup(async () => githubTree(), {
        now: () => PROOF_NOW,
        migrationProxyMintPost: enabled ? post : undefined,
        migrationProxyMintProofPost: post,
      });
      const headers = await proofHeaders(staging, { scope: MINT_SCOPE, ...claims });
      const response = await relay(request(path, headers, { method: 'POST', ...overrides }));
      expect(response.status).toBe(status);
      expect([...posts, ...upstream]).toEqual([]);
    }
  );

  it.each([
    ['production issuer', () => proofHeaders(production, { scope: MINT_SCOPE }), 401],
    [
      'different GitHub App',
      () => proofHeaders(staging, { scope: MINT_SCOPE }, appAssertion({ iss: '2' })),
      400,
    ],
    ['wrong audience', () => proofHeaders(staging, { scope: MINT_SCOPE, aud: 'web' }), 403],
  ])('refuses %s before the mint', async (_name, headers, status) => {
    const posts: string[] = [];
    const { relay } = setup(async () => githubTree(), {
      now: () => PROOF_NOW,
      migrationProxyMintPost: async url => {
        posts.push(url);
        return Response.json(MINT_REPLY, { status: 201 });
      },
    });
    const response = await relay(request(MINT_PATH, await headers(), { method: 'POST' }));
    expect(response.status).toBe(status);
    expect(posts).toEqual([]);
  });

  it.each([
    ['missing review permission', { contents: 'read' }],
    ['write access', { ...MINT_PERMISSIONS, pull_requests: 'write' }],
    ['workflow scope', { ...MINT_PERMISSIONS, workflows: 'write' }],
    ['admin scope', { ...MINT_PERMISSIONS, administration: 'read' }],
  ])('does not return a token with %s', async (_name, permissions) => {
    const { relay, logs } = setup(async () => githubTree(), {
      now: () => PROOF_NOW,
      migrationProxyMintPost: async () =>
        Response.json({ ...MINT_REPLY, permissions }, { status: 201 }),
    });
    const headers = await proofHeaders(staging, { scope: MINT_SCOPE });
    const response = await relay(request(MINT_PATH, headers, { method: 'POST' }));
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: 'upstream_unavailable' });
    expect(logs[0]).toMatchObject({ route: 'mint', reason: 'mint_upstream_refused' });
    expect(JSON.stringify(logs).includes(PROOF_TOKEN)).toBe(false);
  });
});

describe('the STS Kilo Maintainer GitHub App routes', () => {
  const STS_SCOPE = STS_GITHUB_RELAY_STS_GITHUB_APP_MINT.scope;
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

  it('relays production STS installation lookup, mint and revoke end to end over HTTP without logging secrets', async () => {
    const { privateKey, publicKey } = await generateKeyPair('RS256', { extractable: true });
    const appJwt = await signAppJwt(privateKey, STS_GITHUB_APP_RELAY.clientId, STS_NOW);
    const prodStsJwt = await stsMintToken(production);
    const issuedToken = 'ghs_syntheticStsMaintainerToken123';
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
    'refuses a staging-signed STS token on %s even when staging verifier is configured',
    async (_label, method, target, extraHeaders, overrides) => {
      const { relay, upstream } = setup(async () => new Response('unexpected', { status: 500 }), {
        now: () => STS_NOW,
        verifiers: [verifierOf(staging), verifierOf(production)],
      });
      const response = await relay(
        request(
          target,
          {
            [RELAY_AUTHORIZATION_HEADER]: `Bearer ${await stsMintToken(staging)}`,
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
        verifiers: [verifierOf(staging)],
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
      'migration-proxy read scope',
      async () =>
        await stsMintToken(production, { scope: STS_GITHUB_RELAY_MIGRATION_PROXY_READ.scope }),
      403,
    ],
    [
      'migration-proxy mint scope',
      async () =>
        await stsMintToken(production, { scope: STS_GITHUB_RELAY_MIGRATION_PROXY_MINT.scope }),
      403,
    ],
    [
      'wrong workload migration-proxy',
      async () =>
        await stsMintToken(production, {
          sub: 'service:migration-proxy',
          client_id: 'migration-proxy',
          req: 'migration-proxy',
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
      verifiers: [verifierOf(production), verifierOf(staging)],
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
    const leakedToken = 'ghs_unexpectedScopeToken999';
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
});

describe('the relay', () => {
  it('forwards an allowed read with the caller GitHub token, never its STS token, and passes the answer back', async () => {
    const { relay, upstream, logs } = setup(async () => githubTree());
    const token = await stsToken(production);
    const response = await relay(
      request(`${TREE}`, {
        [RELAY_AUTHORIZATION_HEADER]: `Bearer ${token}`,
        authorization: `token ${INSTALLATION_TOKEN}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        cookie: 'x=1',
      })
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ sha: SHA, truncated: false, tree: [] });
    expect(response.headers.get('x-ratelimit-remaining')).toBe('4999');
    expect(response.headers.get('x-github-request-id')).toBe('ABCD');
    expect(response.headers.get('set-cookie')).toBeNull();

    expect(upstream).toHaveLength(1);
    expect(upstream[0].url).toBe(`https://api.github.com/repos/Kilo-Org/cloud/git/trees/${SHA}`);
    expect(upstream[0].init).toMatchObject({ method: 'GET', redirect: 'manual' });
    const sent = new Headers(upstream[0].init.headers);
    expect([...sent.keys()].sort()).toEqual([
      'accept',
      'authorization',
      'user-agent',
      'x-github-api-version',
    ]);
    expect(sent.get('authorization')).toBe(`token ${INSTALLATION_TOKEN}`);
    expect(sent.get('user-agent')).toBe('kilo-github-relay (migration-proxy)');

    expect(logs).toEqual([
      expect.objectContaining({
        method: 'GET',
        route: 'tree',
        caller: 'migration-proxy',
        environment: 'production',
        status: 200,
        reason: null,
      }),
    ]);
    const logged = JSON.stringify(logs);
    expect(logged).not.toContain(SHA);
    expect(logged).not.toContain(INSTALLATION_TOKEN);
    expect(logged).not.toContain(token);
  });

  it('accepts a staging STS token through the staging verifier', async () => {
    const { relay, logs } = setup(async () => githubTree());
    const response = await relay(
      request(TREE, {
        [RELAY_AUTHORIZATION_HEADER]: `Bearer ${await stsToken(staging)}`,
        authorization: `token ${INSTALLATION_TOKEN}`,
      })
    );
    expect(response.status).toBe(200);
    expect(logs[0]).toMatchObject({ environment: 'staging', caller: 'migration-proxy' });
  });

  it('refuses a request without an STS token with 401 and the challenge, before calling GitHub', async () => {
    const { relay, upstream, logs } = setup(async () => githubTree());
    const response = await relay(request(TREE, { authorization: `token ${INSTALLATION_TOKEN}` }));
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain('resource_metadata=');
    expect(upstream).toEqual([]);
    expect(logs[0]).toMatchObject({ route: 'tree', caller: null, status: 401 });
  });

  it('does not take a GitHub token in Authorization as the STS token', async () => {
    const { relay, upstream } = setup(async () => githubTree());
    const token = await stsToken(production);
    const response = await relay(request(TREE, { authorization: `Bearer ${token}` }));
    expect(response.status).toBe(401);
    expect(upstream).toEqual([]);
  });

  it.each([
    ['another workload', { sub: 'service:web', client_id: 'web', req: 'web' }, 403],
    ['another audience', { aud: 'session-ingest' }, 403],
    [
      'an expired token',
      { exp: Math.floor(Date.now() / 1000) - 600, iat: Math.floor(Date.now() / 1000) - 900 },
      401,
    ],
    ['the wrong environment claim', { env: 'staging' }, 401],
  ])('refuses %s', async (_label, overrides, status) => {
    const { relay, upstream } = setup(async () => githubTree());
    const response = await relay(
      request(TREE, {
        [RELAY_AUTHORIZATION_HEADER]: `Bearer ${await stsToken(production, overrides)}`,
        authorization: `token ${INSTALLATION_TOKEN}`,
      })
    );
    expect(response.status).toBe(status);
    expect(upstream).toEqual([]);
  });

  it('refuses a token signed by an issuer it does not serve', async () => {
    const stranger = await issuer('https://sts.example', 'production');
    const { relay, upstream } = setup(async () => githubTree());
    const response = await relay(
      request(TREE, {
        [RELAY_AUTHORIZATION_HEADER]: `Bearer ${await stsToken(stranger)}`,
        authorization: `token ${INSTALLATION_TOKEN}`,
      })
    );
    expect(response.status).toBe(401);
    expect(upstream).toEqual([]);
  });

  it.each([
    ['POST', { method: 'POST' }, 405],
    ['HEAD', { method: 'HEAD' }, 405],
    ['a body', { hasBody: true }, 400],
  ])(
    'refuses %s from an authenticated caller without calling GitHub',
    async (_label, overrides, status) => {
      const { relay, upstream } = setup(async () => githubTree());
      const response = await relay(
        request(
          TREE,
          {
            [RELAY_AUTHORIZATION_HEADER]: `Bearer ${await stsToken(production)}`,
            authorization: `token ${INSTALLATION_TOKEN}`,
          },
          overrides
        )
      );
      expect(response.status).toBe(status);
      expect(upstream).toEqual([]);
    }
  );

  it.each([undefined, '', '   ', 'Basic ZmFrZQ==', 'Bearer', 'token a, token b'])(
    'refuses missing or malformed GitHub authorization (%s) without calling GitHub',
    async authorization => {
      const { relay, upstream } = setup(async () => githubTree());
      const headers: Record<string, string> = {
        [RELAY_AUTHORIZATION_HEADER]: `Bearer ${await stsToken(production)}`,
      };
      if (authorization !== undefined) headers.authorization = authorization;
      expect((await relay(request(TREE, headers))).status).toBe(400);
      expect(upstream).toEqual([]);
    }
  );

  it('forwards a supported GitHub bearer credential without rewriting its value', async () => {
    const { relay, upstream } = setup(async () => githubTree());
    const authorization = `bEaReR  ${INSTALLATION_TOKEN}`;
    const response = await relay(
      request(TREE, {
        [RELAY_AUTHORIZATION_HEADER]: `Bearer ${await stsToken(production)}`,
        authorization,
      })
    );
    expect(response.status).toBe(200);
    expect(new Headers(upstream[0].init.headers).get('authorization')).toBe(authorization);
    await response.text();
  });

  it.each([
    `/migration-proxy/repos/Kilo-Org/cloud/commits?sha=${SHA}`,
    '/migration-proxy/repos/Kilo-Org/cloud/commits?path=packages/db/src/migrations/x.sql',
    '/migration-proxy/repos/Kilo-Org/cloud/contents/packages/db/src/migrations/x.sql',
    `/migration-proxy/./repos/Kilo-Org/cloud/git/trees/${SHA}`,
    `/migration-proxy/%2E/repos/Kilo-Org/cloud/git/trees/${SHA}`,
    `/migration-proxy/extra/.%2e/repos/Kilo-Org/cloud/git/trees/${SHA}`,
  ])('returns 403 without forwarding an out-of-contract target (%s)', async target => {
    const { relay, upstream } = setup(async () => githubTree());
    const response = await relay(request(target, {}));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'not_allowed' });
    expect(upstream).toEqual([]);
  });

  it('refuses a path off the allow-list with 403, never 404, before verifying anything', async () => {
    const { relay, upstream, logs } = setup(async () => githubTree());
    const response = await relay(
      request('/migration-proxy/app/installations/186479258/access_tokens', {}, { method: 'POST' })
    );
    expect(response.status).toBe(403);
    expect(upstream).toEqual([]);
    expect(logs[0]).toMatchObject({ route: null, status: 403, reason: 'path_not_allowed' });
  });

  it('answers 502 when GitHub cannot be reached, and when GitHub does not answer in time', async () => {
    const headers = async () => ({
      [RELAY_AUTHORIZATION_HEADER]: `Bearer ${await stsToken(production)}`,
      authorization: `token ${INSTALLATION_TOKEN}`,
    });
    const refused = setup(async () => {
      throw new TypeError('fetch failed');
    });
    expect((await refused.relay(request(TREE, await headers()))).status).toBe(502);

    const hanging = setup(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
      { timeoutMs: 20 }
    );
    expect((await hanging.relay(request(TREE, await headers()))).status).toBe(502);
  });

  it('passes a GitHub redirect and a 304 through without a body', async () => {
    const auth = {
      [RELAY_AUTHORIZATION_HEADER]: `Bearer ${await stsToken(production)}`,
      authorization: `token ${INSTALLATION_TOKEN}`,
    };
    const moved = setup(
      async () => new Response('', { status: 301, headers: { location: 'https://evil.example/' } })
    );
    const redirect = await moved.relay(request(TREE, auth));
    expect(redirect.status).toBe(301);
    expect(redirect.headers.get('location')).toBeNull();
    const cached = setup(async () => new Response(null, { status: 304, headers: { etag: '"x"' } }));
    const notModified = await cached.relay(request(TREE, auth));
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get('etag')).toBe('"x"');
    expect(notModified.body).toBeNull();
  });

  it('answers 503 with Retry-After past its in-flight limit, and frees the slot when a body is read', async () => {
    const auth = {
      [RELAY_AUTHORIZATION_HEADER]: `Bearer ${await stsToken(production)}`,
      authorization: `token ${INSTALLATION_TOKEN}`,
    };
    const { relay, upstream } = setup(async () => githubTree(), { maxInFlight: 1 });
    const first = await relay(request(TREE, auth));
    expect(first.status).toBe(200);
    const busy = await relay(request(TREE, auth));
    expect(busy.status).toBe(503);
    expect(busy.headers.get('retry-after')).toBe('1');
    expect(upstream).toHaveLength(1);
    await first.text();
    expect((await relay(request(TREE, auth))).status).toBe(200);
  });

  it('frees the slot on the deadline with the body unread, and a late terminal action frees nothing more', async () => {
    const auth = {
      [RELAY_AUTHORIZATION_HEADER]: `Bearer ${await stsToken(production)}`,
      authorization: `token ${INSTALLATION_TOKEN}`,
    };
    const deadlines: Array<{ ms: number; fire: () => void }> = [];
    const { relay } = setup(async () => githubTree(), {
      maxInFlight: 1,
      timeoutMs: 20,
      armDeadline: (ms, fire) => {
        deadlines.push({ ms, fire });
        return () => undefined;
      },
    });
    const abort = new AbortController();
    const first = await relay(request(TREE, auth, { signal: abort.signal }));
    expect(first.status).toBe(200);
    expect(deadlines).toEqual([{ ms: 20, fire: expect.any(Function) }]);
    // The unread body holds the one slot until the deadline passes.
    expect((await relay(request(TREE, auth))).status).toBe(503);

    deadlines[0].fire();

    // No further pull of the first body is needed to free the slot.
    const second = await relay(request(TREE, auth));
    expect(second.status).toBe(200);
    expect(deadlines).toHaveLength(2);

    // Late terminal actions on the expired response must not release the second request's slot.
    abort.abort();
    await expect(first.text()).rejects.toThrow('upstream_deadline');
    await first.body?.cancel().catch(() => undefined);
    expect((await relay(request(TREE, auth))).status).toBe(503);
  });

  it('ends a pending body read and frees the slot when the deadline passes', async () => {
    const auth = {
      [RELAY_AUTHORIZATION_HEADER]: `Bearer ${await stsToken(production)}`,
      authorization: `token ${INSTALLATION_TOKEN}`,
    };
    const deadlines: Array<() => void> = [];
    const pulled = Promise.withResolvers<void>();
    const { relay } = setup(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull() {
              pulled.resolve();
              // GitHub sent no chunk yet: this read stays pending until the deadline cancels it.
              return new Promise<void>(() => undefined);
            },
          }),
          { status: 200 }
        ),
      {
        maxInFlight: 1,
        armDeadline: (_ms, fire) => {
          deadlines.push(fire);
          return () => undefined;
        },
      }
    );
    const first = await relay(request(TREE, auth));
    const read = first.body!.getReader().read();
    await pulled.promise;
    deadlines[0]();
    await expect(read).rejects.toThrow('upstream_deadline');
    expect((await relay(request(TREE, auth))).status).toBe(200);
  });

  it('frees the slot when the caller goes away with the body unread', async () => {
    const auth = {
      [RELAY_AUTHORIZATION_HEADER]: `Bearer ${await stsToken(production)}`,
      authorization: `token ${INSTALLATION_TOKEN}`,
    };
    const { relay } = setup(async () => githubTree(), {
      maxInFlight: 1,
      armDeadline: () => () => undefined,
    });
    const abort = new AbortController();
    const first = await relay(request(TREE, auth, { signal: abort.signal }));
    expect(first.status).toBe(200);
    expect((await relay(request(TREE, auth))).status).toBe(503);

    abort.abort();

    const second = await relay(request(TREE, auth));
    expect(second.status).toBe(200);
    await first.body?.cancel().catch(() => undefined);
    expect((await relay(request(TREE, auth))).status).toBe(503);
  });

  it('streams every chunk through unchanged and frees the slot at the end', async () => {
    const auth = {
      [RELAY_AUTHORIZATION_HEADER]: `Bearer ${await stsToken(production)}`,
      authorization: `token ${INSTALLATION_TOKEN}`,
    };
    const chunks = [new TextEncoder().encode('{"a":'), new TextEncoder().encode('1}')];
    const { relay } = setup(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              for (const chunk of chunks) controller.enqueue(chunk);
              controller.close();
            },
          }),
          { status: 200 }
        ),
      { maxInFlight: 1, armDeadline: () => () => undefined }
    );
    const first = await relay(request(TREE, auth));
    const reader = first.body!.getReader();
    const seen: Uint8Array[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      seen.push(value);
    }
    expect(seen).toEqual(chunks);
    expect((await relay(request(TREE, auth))).status).toBe(200);
  });

  it('answers /healthz without credentials or a log line', async () => {
    const { relay, logs } = setup(async () => githubTree());
    const response = await relay(request('/healthz', {}));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('ok\n');
    expect(logs).toEqual([]);
  });

  it('logs no token, path parameter or query on any refusal either', async () => {
    const { relay, logs } = setup(async () => githubTree());
    const token = await stsToken(production);
    const other = await stsToken(production, { sub: 'service:web', client_id: 'web', req: 'web' });
    const target = `/migration-proxy/repos/Kilo-Org/cloud/compare/${SHA}...main?per_page=7`;
    const cases: RelayRequest[] = [
      request(`/migration-proxy/repos/Kilo-Org/cloud/git/trees/${SHA}?recursive=1`, {
        [RELAY_AUTHORIZATION_HEADER]: `Bearer ${token}`,
        authorization: `token ${INSTALLATION_TOKEN}`,
      }),
      request(TREE, {
        [RELAY_AUTHORIZATION_HEADER]: `Bearer ${token}x`,
        authorization: `token ${INSTALLATION_TOKEN}`,
      }),
      request(TREE, {
        [RELAY_AUTHORIZATION_HEADER]: `Bearer ${other}`,
        authorization: `token ${INSTALLATION_TOKEN}`,
      }),
      request(TREE, { authorization: `Bearer ${token}` }),
      request(target, { [RELAY_AUTHORIZATION_HEADER]: `Bearer ${token}` }),
      request(
        target,
        {
          [RELAY_AUTHORIZATION_HEADER]: `Bearer ${token}`,
          authorization: `token ${INSTALLATION_TOKEN}`,
        },
        { method: 'POST' }
      ),
    ];
    for (const entry of cases) await relay(entry);
    expect(logs.map(line => [line.status, line.reason])).toEqual([
      [403, 'query_not_allowed'],
      [401, expect.any(String)],
      [403, 'caller_not_allowed'],
      [401, expect.any(String)],
      [400, 'github_authorization_invalid'],
      [405, 'method_not_allowed'],
    ]);
    const logged = JSON.stringify(logs);
    for (const secret of [token, other, INSTALLATION_TOKEN, SHA, 'per_page', 'recursive']) {
      expect(logged).not.toContain(secret);
    }
  });
});

describe('bearerIssuer', () => {
  it('reads the unverified iss of a bearer JWT, and nothing else', async () => {
    expect(bearerIssuer(`Bearer ${await stsToken(staging)}`)).toBe(STAGING_ISSUER);
    expect(bearerIssuer(null)).toBeNull();
    expect(bearerIssuer('Bearer not-a-jwt')).toBeNull();
    expect(bearerIssuer(`token ${INSTALLATION_TOKEN}`)).toBeNull();
    expect(bearerIssuer('Bearer a.b')).toBeNull();
  });
});
