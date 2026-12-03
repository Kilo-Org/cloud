import { testSts } from './sts-test-fixture';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDrizzleClient } from '@kilocode/db/client';
import {
  kilocode_users,
  user_github_app_tokens,
  user_github_forge_grants,
} from '@kilocode/db/schema';
import { eq, inArray, sql } from 'drizzle-orm';
import { encryptKeyedEnvelope } from '@kilocode/encryption';
import { STS_GIT_TOKEN_SERVICE_ROUTES, STS_ISSUERS } from '@kilocode/sts-contracts';
import {
  createUtsFixture,
  FIXTURE_REVOKED_SESSION,
  type UtsFixture,
} from '@kilocode/worker-uts-auth/testing';
import {
  readGitAssertionSigningKey,
  signGitUserAssertion,
} from '@kilocode/worker-utils/git-token-assertion';
import {
  GIT_TOKEN_USER_ASSERTION_HEADER,
  INTERNAL_SERVICE_AUTHORIZATION_HEADER,
} from '@kilocode/worker-utils/internal-auth-observation';

vi.mock('cloudflare:workers', () => ({ WorkerEntrypoint: class {} }));
vi.mock('@cloudflare/sandbox', () => ({ Sandbox: class {}, ContainerProxy: class {} }));
vi.mock('../../cloud-agent-next/node_modules/@cloudflare/sandbox/dist/index.js', () => ({
  Sandbox: class {},
  ContainerProxy: class {},
}));
vi.mock('../../cloud-agent-next/src/container-usage.js', () => ({ MeteredSandbox: class {} }));

import worker from './index.js';

const encoder = new TextEncoder();
const base64Url = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');

async function ed25519() {
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  if (!('privateKey' in pair)) throw new Error('no key pair');
  const exported = await crypto.subtle.exportKey('jwk', pair.privateKey);
  if (!('x' in exported) || !('d' in exported)) throw new Error('no JWK');
  const { x, d } = exported;
  return {
    pair,
    publicJwk: { kty: 'OKP', crv: 'Ed25519', x },
    privateJwk: { kty: 'OKP', crv: 'Ed25519', x, d },
  };
}

const TOKEN_PATH = '/internal/github-user-authorizations/token';
const ORIGIN = 'http://127.0.0.1:8802';
const READ_SCOPE = 'git-token-service:github-user-authorizations.read';

/*
 * The UTS release of a user's GitHub credential through the deployed request path: the web app's
 * STS workload token and a UTS `git-forge` workflow token (both really signed and verified, the
 * UTS feed from the fixture), the real handler and the real database, where the grant must be the
 * one bound to the user's live connection. Network is fenced: the only answer is the STS key set.
 */
const databaseUrl = process.env.GITHUB_IDENTITY_TEST_POSTGRES_URL;
describe.skipIf(!databaseUrl)('GitHub credential release to a git-forge workflow token', () => {
  const owner = `forge-grant-owner-${randomUUID()}`;
  const other = `forge-grant-other-${randomUUID()}`;
  const credential = 'synthetic-provided-credential-for-local-tests';
  const rsa = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  let database: ReturnType<typeof createDrizzleClient>;
  let uts: UtsFixture;
  let stsKey: Awaited<ReturnType<typeof ed25519>>;
  let webKey: Awaited<ReturnType<typeof ed25519>>;
  let env: Record<string, unknown>;
  const authorizations = new Map<string, string>();
  let oauthResponse: (() => Promise<Response>) | undefined;

  async function stsToken() {
    const now = Math.floor(Date.now() / 1000);
    const input = [
      { alg: 'EdDSA', typ: 'at+jwt', kid: 'fixture-sts-key' },
      {
        iss: STS_ISSUERS.staging,
        aud: 'git-token-service',
        sub: 'service:web',
        client_id: 'web',
        iat: now,
        exp: now + 300,
        jti: randomUUID(),
        scope: STS_GIT_TOKEN_SERVICE_ROUTES[TOKEN_PATH].scope,
        req: 'web',
        env: 'staging',
      },
    ]
      .map(part => base64Url(encoder.encode(JSON.stringify(part))))
      .join('.');
    const signature = await crypto.subtle.sign(
      'Ed25519',
      stsKey.pair.privateKey,
      encoder.encode(input)
    );
    return `${input}.${base64Url(new Uint8Array(signature))}`;
  }

  /** A token as UTS mints it from the web app's `git-forge` grant `grant` of `sub`. */
  function workflowToken(sub: string, grant: string, overrides: object = {}) {
    return uts.mint({
      aud: 'git-token-service',
      scope: READ_SCOPE,
      sub,
      sid: grant,
      client_id: 'kilo-web',
      act: { sub: 'web' },
      req: 'web',
      workflow_grant: true,
      exp: Math.floor(Date.now() / 1000) + 300,
      ...overrides,
    });
  }

  async function release(assertion: string, body: object = { op: 'fetch' }) {
    const response = await worker.fetch(
      new Request(`${ORIGIN}${TOKEN_PATH}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: `Bearer ${await stsToken()}`,
          [GIT_TOKEN_USER_ASSERTION_HEADER]: assertion,
        },
        body: JSON.stringify(body),
      }),
      env as never
    );
    return { status: response.status, body: await response.json() };
  }

  async function connect(userId: string, githubUserId: string) {
    const [row] = await database.db
      .insert(user_github_app_tokens)
      .values({
        kilo_user_id: userId,
        github_app_type: 'standard',
        credential_source: 'provided_token',
        connection_generation: randomUUID(),
        github_user_id: githubUserId,
        github_login: `login-${githubUserId}`,
        access_token_encrypted: encryptKeyedEnvelope(
          credential,
          'github-user-token-rsa-aes-256-gcm',
          { keyId: 'test', publicKeyPem: rsa.publicKey },
          `github-user-authorization:v1:${userId}:standard:${githubUserId}:access`
        ),
        access_token_expires_at: null,
      })
      .returning({ id: user_github_app_tokens.id });
    authorizations.set(userId, row.id);
    return row.id;
  }

  async function bind(userId: string, grantId: string) {
    const authorizationId = authorizations.get(userId);
    if (!authorizationId) throw new Error('not connected');
    const generation = randomUUID();
    await database.db
      .update(user_github_app_tokens)
      .set({ connection_generation: generation })
      .where(eq(user_github_app_tokens.id, authorizationId));
    await database.db.insert(user_github_forge_grants).values({
      authorization_id: authorizationId,
      grant_id: grantId,
      connection_generation: generation,
      environment: 'development',
    });
  }

  beforeAll(async () => {
    if (!databaseUrl || !['localhost', '127.0.0.1', '::1'].includes(new URL(databaseUrl).hostname))
      throw new Error('A local test database is required');
    database = createDrizzleClient({ connectionString: databaseUrl });
    for (const id of [owner, other]) {
      await database.db.insert(kilocode_users).values({
        id,
        google_user_email: `${id}@example.com`,
        google_user_name: 'Synthetic identity',
        google_user_image_url: '',
        stripe_customer_id: 'synthetic',
      });
    }
    uts = await createUtsFixture();
    stsKey = await ed25519();
    webKey = await ed25519();
  });

  beforeEach(async () => {
    oauthResponse = undefined;
    if (authorizations.size > 0) {
      await database.db
        .delete(user_github_forge_grants)
        .where(inArray(user_github_forge_grants.authorization_id, [...authorizations.values()]));
    }
    await database.db
      .delete(user_github_app_tokens)
      .where(inArray(user_github_app_tokens.kilo_user_id, [owner, other]));
    authorizations.clear();
    await connect(owner, '7001');
    await connect(other, '7002');
    env = {
      HYPERDRIVE: { connectionString: databaseUrl },
      WORKER_ENV: uts.environment,
      UTS_FEED: uts.feed,
      INTERNAL_CREDENTIAL_ACCEPT: 'legacy-and-sts',
      STS_ENVIRONMENT: 'staging',
      STS_RESOURCE_ORIGIN: `https://${randomUUID()}.git-token-verifier.test`,
      GIT_TOKEN_SERVICE_WEB_ASSERTION_JWKS: JSON.stringify({
        keys: [{ ...webKey.publicJwk, kid: 'fixture-web-key' }],
      }),
      GITHUB_USER_TOKEN_BEARER_ACCEPT: 'legacy-and-uts',
      GITHUB_APP_CLIENT_ID: 'fixture-client',
      GITHUB_OAUTH_BASE_URL: 'http://127.0.0.1:8890',
      STS: testSts({
        GITHUB_APP_CLIENT_SECRET: 'fixture-app-client-secret',
        USER_GITHUB_APP_TOKEN_ACTIVE_PRIVATE_KEY: Buffer.from(rsa.privateKey).toString('base64'),
      }),
      USER_GITHUB_APP_TOKEN_ACTIVE_KEY_ID: 'test',
      USER_GITHUB_APP_TOKEN_ACTIVE_PUBLIC_KEY: Buffer.from(rsa.publicKey).toString('base64'),
    };
    const jwks = { keys: [{ ...stsKey.publicJwk, kid: 'fixture-sts-key' }] };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url === `${STS_ISSUERS.staging}/.well-known/jwks.json`) return Response.json(jwks);
        if (url === 'http://127.0.0.1:8890/login/oauth/access_token' && oauthResponse)
          return oauthResponse();
        throw new Error('Unexpected network destination');
      })
    );
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    if (!database) return;
    if (authorizations.size > 0)
      await database.db
        .delete(user_github_forge_grants)
        .where(inArray(user_github_forge_grants.authorization_id, [...authorizations.values()]));
    await database.db.delete(kilocode_users).where(inArray(kilocode_users.id, [owner, other]));
    await database.pool.end();
  });

  it('releases the credential only to the grant bound to the live connection', async () => {
    const grant = randomUUID();
    await bind(owner, grant);
    const released = await release(await workflowToken(owner, grant));
    expect(released.status).toBe(200);
    expect(released.body).toMatchObject({
      connected: true,
      token: credential,
      authorizationId: authorizations.get(owner),
    });

    // A grant the connection does not hold, and the owner's grant presented for another user.
    expect((await release(await workflowToken(owner, randomUUID()))).status).toBe(403);
    expect((await release(await workflowToken(other, grant))).status).toBe(403);
  });

  it('ends the grant authority when the connection is replaced or disconnected', async () => {
    const first = randomUUID();
    await bind(owner, first);
    const firstToken = await workflowToken(owner, first);
    expect((await release(firstToken)).status).toBe(200);

    const second = randomUUID();
    await bind(owner, second);
    expect(await release(firstToken)).toEqual({
      status: 403,
      body: { error: 'grant_not_bound' },
    });
    expect((await release(await workflowToken(owner, second))).status).toBe(200);

    await database.db
      .delete(user_github_app_tokens)
      .where(eq(user_github_app_tokens.kilo_user_id, owner));
    const bindings = await database.db
      .select()
      .from(user_github_forge_grants)
      .where(eq(user_github_forge_grants.grant_id, second));
    expect(bindings).toHaveLength(1);
    expect((await release(await workflowToken(owner, second))).status).toBe(403);
  });

  it.each(['refresh', 'concurrent reconnect'] as const)(
    'keeps the original connection fence after %s',
    async scenario => {
      const grant = randomUUID();
      await bind(owner, grant);
      const authorizationId = authorizations.get(owner);
      if (!authorizationId) throw new Error('test connection absent');
      const encrypted = encryptKeyedEnvelope(
        'synthetic-refresh-material',
        'github-user-token-rsa-aes-256-gcm',
        { keyId: 'test', publicKeyPem: rsa.publicKey },
        `github-user-authorization:v1:${owner}:standard:7001:refresh`
      );
      await database.db
        .update(user_github_app_tokens)
        .set({
          credential_source: 'github_app',
          refresh_token_encrypted: encrypted,
          refresh_token_expires_at: new Date(Date.now() + 86_400_000).toISOString(),
          access_token_expires_at: new Date(Date.now() - 60_000).toISOString(),
        })
        .where(eq(user_github_app_tokens.id, authorizationId));
      const refreshed = {
        access_token: 'synthetic-fresh-access-material',
        refresh_token: 'synthetic-fresh-refresh-material',
        expires_in: 3600,
        refresh_token_expires_in: 86400,
      };
      oauthResponse = async () => {
        if (scenario === 'concurrent reconnect') {
          // A replacement commits while the first operation waits on the upstream response.
          // No binding writes: this is a reconnect with enrollment off.
          await database.db
            .update(user_github_app_tokens)
            .set({
              connection_generation: randomUUID(),
              credential_version: 2,
              credential_source: 'provided_token',
              access_token_expires_at: null,
              refresh_token_expires_at: null,
              refresh_token_encrypted: null,
            })
            .where(eq(user_github_app_tokens.id, authorizationId));
        }
        return Response.json(refreshed);
      };
      const token = await workflowToken(owner, grant);
      const result = await release(token);
      if (scenario === 'refresh') {
        expect(result).toMatchObject({
          status: 200,
          body: { connected: true, credentialVersion: 2, token: refreshed.access_token },
        });
      } else {
        expect(result).toEqual({ status: 403, body: { error: 'grant_not_bound' } });
        expect((await release(token)).status).toBe(403);
      }
    }
  );

  it('refuses a revoked grant, a wrong token shape and a disabled row before any release', async () => {
    await bind(owner, FIXTURE_REVOKED_SESSION);
    expect((await release(await workflowToken(owner, FIXTURE_REVOKED_SESSION))).status).toBe(401);

    const grant = randomUUID();
    await bind(owner, grant);
    // Another workload's delegation, a browser-session token, an organization and another scope.
    expect(
      (
        await release(
          await workflowToken(owner, grant, {
            act: { sub: 'security-auto-analysis' },
            req: 'security-auto-analysis',
          })
        )
      ).status
    ).toBe(403);
    expect(
      (
        await release(
          await workflowToken(owner, grant, {
            act: undefined,
            req: undefined,
            workflow_grant: undefined,
          })
        )
      ).status
    ).toBe(401);
    expect((await release(await workflowToken(owner, grant, { org: randomUUID() }))).status).toBe(
      403
    );
    expect(
      (
        await release(
          await workflowToken(owner, grant, {
            scope: 'git-token-service:github-user-authorizations.disconnect',
          })
        )
      ).status
    ).toBe(403);

    env.GITHUB_USER_TOKEN_BEARER_ACCEPT = undefined;
    expect((await release(await workflowToken(owner, grant))).status).toBe(401);
    env.USER_BEARER_ACCEPT = 'legacy-and-uts';
    expect((await release(await workflowToken(owner, grant))).status).toBe(401);
  });

  it('keeps the existing rotate and rejected-version checks under the UTS arm', async () => {
    const grant = randomUUID();
    await bind(owner, grant);
    const token = await workflowToken(owner, grant);
    const authorizationId = authorizations.get(owner);
    // A stale version answers the current credential and revokes nothing.
    const stale = await release(token, {
      op: 'reportRejected',
      authorizationId,
      credentialVersion: 0,
    });
    expect(stale).toMatchObject({ status: 200, body: { connected: true } });
    expect((await release(token, { op: 'unknown' })).status).toBe(400);
    // The current version of a provided credential is revoked by a rotate.
    const rotated = await release(token, {
      op: 'rotate',
      staleAuthorizationId: authorizationId,
      staleCredentialVersion: 1,
    });
    expect(rotated).toEqual({ status: 200, body: { connected: false, reason: 'revoked' } });
    expect((await release(token)).body).toEqual({ connected: false, reason: 'revoked' });
  });

  it('runs no binding SQL off the UTS arm and keeps the web assertion release', async () => {
    env.GITHUB_USER_TOKEN_BEARER_ACCEPT = undefined;
    const key = await readGitAssertionSigningKey(
      JSON.stringify({ ...webKey.privateJwk, kid: 'fixture-web-key' })
    );
    const bytes = new Uint8Array(encoder.encode(JSON.stringify({ op: 'fetch' })));
    const assertion = await signGitUserAssertion(
      key,
      { kiloUserId: owner },
      { route: TOKEN_PATH, environment: 'staging' },
      bytes
    );
    // With the binding table gone, only a path that never reads it can still answer.
    await database.db.execute(
      sql`ALTER TABLE user_github_forge_grants RENAME TO user_github_forge_grants_hidden`
    );
    try {
      expect(await release(assertion)).toMatchObject({
        status: 200,
        body: { connected: true, token: credential },
      });
      env.GITHUB_USER_TOKEN_BEARER_ACCEPT = 'legacy-and-uts';
      expect((await release(await workflowToken(owner, randomUUID()))).status).toBe(503);
    } finally {
      await database.db.execute(
        sql`ALTER TABLE user_github_forge_grants_hidden RENAME TO user_github_forge_grants`
      );
    }

    // `uts-only` refuses the web assertion.
    env.GITHUB_USER_TOKEN_BEARER_ACCEPT = 'uts-only';
    const again = await signGitUserAssertion(
      key,
      { kiloUserId: owner },
      { route: TOKEN_PATH, environment: 'staging' },
      bytes
    );
    expect((await release(again)).status).toBe(401);
  });

  it('refuses an already-issued bearer once a refreshed head lists its grant', async () => {
    const grant = randomUUID();
    await bind(owner, grant);
    const token = await workflowToken(owner, grant);
    expect((await release(token)).status).toBe(200);

    // A feed head carries whole seconds and the verifier adopts only a strictly newer head, so
    // wait out the fetch's second before the revocation can appear in a head that counts.
    await new Promise(resolve => setTimeout(resolve, 1_100));
    await uts.setRevokedSessions([grant]);
    expect(await release(token)).toEqual({ status: 401, body: { error: 'invalid_token' } });
  });

  it('keeps releasing while the refreshed head lists no revocation', async () => {
    const grant = randomUUID();
    await bind(owner, grant);
    const token = await workflowToken(owner, grant);
    expect((await release(token)).status).toBe(200);
    const heads = uts.calls.head;
    expect((await release(token)).status).toBe(200);
    expect(uts.calls.head).toBeGreaterThan(heads);
  });

  it('fails closed when the feed offers no fresh head', async () => {
    const grant = randomUUID();
    await bind(owner, grant);
    const token = await workflowToken(owner, grant);
    expect((await release(token)).status).toBe(200);
    uts.setAvailable(false);
    try {
      expect(await release(token)).toEqual({
        status: 503,
        body: { error: 'temporarily_unavailable' },
      });
    } finally {
      uts.setAvailable(true);
    }
  });
});
