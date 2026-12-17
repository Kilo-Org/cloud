import { testSts } from './sts-test-fixture';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDrizzleClient } from '@kilocode/db/client';
import {
  agent_configs,
  bitbucket_code_review_grants,
  kilocode_users,
  organization_memberships,
  organizations,
  platform_access_token_credentials,
  platform_integrations,
} from '@kilocode/db/schema';
import { eq, inArray, sql } from 'drizzle-orm';
import { encryptKeyedEnvelope } from '@kilocode/encryption';
import { STS_GIT_TOKEN_SERVICE_ROUTES, STS_ISSUERS } from '@kilocode/sts-contracts';
import { bitbucketCodeReviewerSubject } from '@kilocode/uts-contracts';
import {
  createUtsFixture,
  FIXTURE_REVOKED_SESSION,
  type UtsFixture,
} from '@kilocode/worker-uts-auth/testing';
import {
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_ENVELOPE_SCHEME,
  buildBitbucketWorkspaceAccessTokenAad,
} from '@kilocode/worker-utils/bitbucket-workspace-access-token';
import {
  readGitAssertionSigningKey,
  signGitUserAssertion,
  type GitTokenRoute,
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
  // Only the JOSE members: Node also exports `alg: 'Ed25519'`, `key_ops` and `ext`.
  const exported = await crypto.subtle.exportKey('jwk', pair.privateKey);
  if (exported instanceof ArrayBuffer) throw new Error('Expected a JWK');
  const { kty, crv, x, d } = exported;
  return { pair, publicJwk: { kty, crv, x }, privateJwk: { kty, crv, x, d } };
}

const ORIGIN = 'http://127.0.0.1:8802';
const PULL_REQUEST = '/internal/bitbucket/code-review/pull-request';
const PULL_REQUEST_SUMMARY = '/internal/bitbucket/code-review/pull-request-summary';
const ENSURE = '/internal/bitbucket/code-review/webhooks/ensure';
const DELETE = '/internal/bitbucket/code-review/webhooks/delete';
const SCOPE = {
  [PULL_REQUEST]: 'git-token-service:bitbucket.code-review.pull-request',
  // The summary read is the same purpose-bound pull-request read, so it mints
  // the existing scope and no new consent is needed.
  [PULL_REQUEST_SUMMARY]: 'git-token-service:bitbucket.code-review.pull-request',
  [ENSURE]: 'git-token-service:bitbucket.code-review.webhooks.ensure',
  [DELETE]: 'git-token-service:bitbucket.code-review.webhooks.delete',
} as const;
type CodeReviewPath = keyof typeof SCOPE;

const WORKSPACE_UUID = 'a07d5c40-2d2d-4e79-a812-6a47824a77d6';
const WORKSPACE_SLUG = 'acme';
const REPOSITORY_UUID = 'c3f4c0f2-8c0b-4f7e-9d8f-2a6e1e0b5d11';
const REPOSITORY = `${WORKSPACE_SLUG}/widgets`;
const SHA = 'a'.repeat(40);
const HOOK_UUID = '6f9c2a10-3b1e-4c8d-9e7f-5a4b3c2d1e0f';
const PROVIDER_TOKEN = 'ATCTsynthetic-workspace-token-for-local-tests';
const HOOK_EVENTS = [
  'pullrequest:created',
  'pullrequest:updated',
  'pullrequest:fulfilled',
  'pullrequest:rejected',
];

/*
 * The Bitbucket Code Reviewer operations through the deployed request path: the web app's STS
 * workload token and a UTS `git-forge` workflow token (both really signed and verified, the UTS
 * feed from the fixture), the real handler and the real database, where the token must be the live
 * Code Reviewer grant stored for the request's integration and workspace. The Bitbucket API is a
 * loopback stand-in inside this process; every other destination but the STS key set is refused.
 */
const databaseUrl = process.env.GITHUB_IDENTITY_TEST_POSTGRES_URL;
describe.skipIf(!databaseUrl)('Bitbucket Code Reviewer operations under a git-forge grant', () => {
  const manager = `code-review-manager-${randomUUID()}`;
  const member = `code-review-member-${randomUUID()}`;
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
  let organizationId: string;
  let bot: string;
  let otherOrganizationId: string;
  let integrationId: string;
  let provider: { method: string; path: string; authorization: string | null }[];
  let hooks: Map<string, object>;

  const workspace = () => ({
    integrationId,
    workspaceUuid: WORKSPACE_UUID,
    workspaceSlug: WORKSPACE_SLUG,
  });
  const callbackUrl = () => `https://app.example.test/api/webhooks/bitbucket/${integrationId}`;
  const bodies = (): Record<CodeReviewPath, object> => ({
    [PULL_REQUEST]: {
      ...workspace(),
      repositoryUuid: REPOSITORY_UUID,
      repositoryFullName: REPOSITORY,
      pullRequestId: 7,
    },
    [PULL_REQUEST_SUMMARY]: {
      ...workspace(),
      repositoryUuid: REPOSITORY_UUID,
      repositoryFullName: REPOSITORY,
      pullRequestId: 7,
    },
    [ENSURE]: {
      ...workspace(),
      callbackUrl: callbackUrl(),
      secret: 'fixture-webhook-value-for-local-tests-only',
    },
    [DELETE]: { ...workspace(), callbackUrl: callbackUrl() },
  });

  async function stsToken(path: GitTokenRoute) {
    const now = Math.floor(Date.now() / 1000);
    const input = [
      { alg: 'EdDSA', typ: 'at+jwt', kid: 'fixture-sts-key' },
      {
        iss: STS_ISSUERS.development,
        aud: 'git-token-service',
        sub: 'service:web',
        client_id: 'web',
        iat: now,
        exp: now + 300,
        jti: randomUUID(),
        scope: STS_GIT_TOKEN_SERVICE_ROUTES[path].scope,
        req: 'web',
        env: 'development',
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

  function workflowToken(path: CodeReviewPath, grant: string, overrides: object = {}) {
    return uts.mint({
      aud: 'git-token-service',
      scope: SCOPE[path],
      sub: bot,
      sid: grant,
      org: organizationId,
      client_id: 'kilo-web',
      act: { sub: 'web' },
      req: 'web',
      workflow_grant: true,
      exp: Math.floor(Date.now() / 1000) + 300,
      ...overrides,
    });
  }

  async function send(path: CodeReviewPath, assertion: string, body: object = bodies()[path]) {
    const response = await worker.fetch(
      new Request(`${ORIGIN}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: `Bearer ${await stsToken(path)}`,
          [GIT_TOKEN_USER_ASSERTION_HEADER]: assertion,
        },
        body: JSON.stringify(body),
      }),
      env as never
    );
    return { status: response.status, body: await response.json() };
  }

  async function bind(grantId: string, kiloUserId = manager, overrides: object = {}) {
    await database.db
      .update(bitbucket_code_review_grants)
      .set({ revoked_at: sql`now()` })
      .where(eq(bitbucket_code_review_grants.platform_integration_id, integrationId));
    await database.db.insert(bitbucket_code_review_grants).values({
      grant_id: grantId,
      organization_id: organizationId,
      platform_integration_id: integrationId,
      workspace_uuid: WORKSPACE_UUID,
      kilo_user_id: kiloUserId,
      ...overrides,
    });
  }

  function bitbucketStandIn(url: URL, init: RequestInit | undefined): Response {
    const method = init?.method ?? 'GET';
    provider.push({
      method,
      path: url.pathname,
      authorization: new Headers(init?.headers).get('authorization'),
    });
    const hooksPath = `/2.0/workspaces/${WORKSPACE_SLUG}/hooks`;
    if (url.pathname === `/2.0/repositories/${REPOSITORY}/pullrequests/7` && method === 'GET') {
      const side = {
        repository: { uuid: `{${REPOSITORY_UUID}}`, full_name: REPOSITORY },
        branch: { name: 'main' },
        commit: { hash: SHA },
      };
      return Response.json({
        id: 7,
        title: 'Synthetic pull request',
        state: 'OPEN',
        draft: false,
        updated_on: '2026-12-01T00:00:00.000000+00:00',
        author: { uuid: '{5d2b1c3e-0f4a-4b6c-8d7e-9f0a1b2c3d4e}', display_name: 'Synthetic' },
        source: side,
        destination: side,
        links: { html: { href: `https://bitbucket.org/${REPOSITORY}/pull-requests/7` } },
      });
    }
    if (
      url.pathname === `/2.0/repositories/${REPOSITORY}/pullrequests/7/comments` &&
      method === 'GET'
    ) {
      return Response.json({
        pagelen: 50,
        values: [
          {
            id: 501,
            created_on: '2026-11-30T00:00:00.000000+00:00',
            updated_on: '2026-12-01T00:00:00.000000+00:00',
            content: { raw: '## Code Review Summary\n\nSynthetic review.' },
            user: { kind: 'workspace_access_token', display_name: 'Synthetic bot' },
          },
        ],
      });
    }
    if (url.pathname === hooksPath && method === 'GET') {
      return Response.json({ pagelen: 50, values: [...hooks.values()] });
    }
    const hook = {
      uuid: HOOK_UUID,
      url: callbackUrl(),
      active: true,
      events: HOOK_EVENTS,
      secret_set: true,
    };
    if (url.pathname === hooksPath && method === 'POST') {
      hooks.set(HOOK_UUID, hook);
      return Response.json(hook, { status: 201 });
    }
    if (url.pathname === `${hooksPath}/${HOOK_UUID}` && method === 'PUT') {
      hooks.set(HOOK_UUID, hook);
      return Response.json(hook);
    }
    if (url.pathname === `${hooksPath}/${HOOK_UUID}` && method === 'DELETE') {
      hooks.delete(HOOK_UUID);
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected provider request ${method} ${url.pathname}`);
  }

  beforeAll(async () => {
    if (!databaseUrl || !['localhost', '127.0.0.1', '::1'].includes(new URL(databaseUrl).hostname))
      throw new Error('A local test database is required');
    database = createDrizzleClient({ connectionString: databaseUrl });
    for (const id of [manager, member]) {
      await database.db.insert(kilocode_users).values({
        id,
        google_user_email: `${id}@example.com`,
        google_user_name: 'Synthetic identity',
        google_user_image_url: '',
        stripe_customer_id: 'synthetic',
      });
    }
    [{ id: organizationId }, { id: otherOrganizationId }] = await database.db
      .insert(organizations)
      .values([{ name: 'Synthetic Code Reviewer org' }, { name: 'Synthetic other org' }])
      .returning({ id: organizations.id });
    bot = bitbucketCodeReviewerSubject(organizationId);
    await database.db.insert(kilocode_users).values({
      id: bot,
      is_bot: true,
      google_user_email: `${bot}@example.com`,
      google_user_name: 'Synthetic Code Reviewer Bot',
      google_user_image_url: '',
      stripe_customer_id: 'synthetic',
    });
    await database.db.insert(agent_configs).values({
      agent_type: 'code_review',
      platform: 'bitbucket',
      owned_by_organization_id: organizationId,
      config: { selected_repository_ids: [REPOSITORY_UUID] },
      created_by: manager,
      is_enabled: true,
    });
    await database.db.insert(organization_memberships).values([
      { organization_id: organizationId, kilo_user_id: manager, role: 'owner' },
      { organization_id: organizationId, kilo_user_id: member, role: 'member' },
      { organization_id: organizationId, kilo_user_id: bot, role: 'member' },
      { organization_id: otherOrganizationId, kilo_user_id: manager, role: 'owner' },
    ]);
    uts = await createUtsFixture();
    stsKey = await ed25519();
    webKey = await ed25519();
  });

  beforeEach(async () => {
    await database.db
      .delete(platform_integrations)
      .where(inArray(platform_integrations.owned_by_organization_id, [organizationId]));
    [{ id: integrationId }] = await database.db
      .insert(platform_integrations)
      .values({
        owned_by_organization_id: organizationId,
        owned_by_user_id: null,
        created_by_user_id: manager,
        platform: 'bitbucket',
        integration_type: 'workspace_access_token',
        platform_account_id: WORKSPACE_UUID,
        platform_account_login: WORKSPACE_SLUG,
        repositories: [
          { id: REPOSITORY_UUID, name: 'Repository', full_name: REPOSITORY, private: true },
          {
            id: '70ea1711-a6a7-4111-883e-17b320d80750',
            name: 'Other',
            full_name: `${WORKSPACE_SLUG}/other`,
            private: true,
          },
        ],
        integration_status: 'active',
      })
      .returning({ id: platform_integrations.id });
    const credentialId = randomUUID();
    const now = new Date().toISOString();
    await database.db.insert(platform_access_token_credentials).values({
      id: credentialId,
      platform_integration_id: integrationId,
      owned_by_organization_id: organizationId,
      platform: 'bitbucket',
      integration_type: 'workspace_access_token',
      token_encrypted: encryptKeyedEnvelope(
        PROVIDER_TOKEN,
        BITBUCKET_WORKSPACE_ACCESS_TOKEN_ENVELOPE_SCHEME,
        { keyId: 'test', publicKeyPem: rsa.publicKey },
        buildBitbucketWorkspaceAccessTokenAad({
          organizationId,
          integrationId,
          credentialId,
          credentialVersion: 1,
        })
      ),
      provider_credential_type: 'workspace_access_token',
      provider_scopes: ['account', 'pullrequest', 'repository', 'repository:write', 'webhook'],
      provider_verified_at: now,
      last_validated_at: now,
    });
    provider = [];
    hooks = new Map();
    env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      HYPERDRIVE: { connectionString: databaseUrl },
      WORKER_ENV: uts.environment,
      UTS_FEED: uts.feed,
      STS_ENVIRONMENT: 'development',
      STS_RESOURCE_ORIGIN: `https://${randomUUID()}.git-token-verifier.test`,
      GIT_TOKEN_SERVICE_WEB_ASSERTION_JWKS: JSON.stringify({
        keys: [{ ...webKey.publicJwk, kid: 'fixture-web-key' }],
      }),
      STS: testSts({
        BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PRIVATE_KEY: Buffer.from(rsa.privateKey).toString(
          'base64'
        ),
      }),
      BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_KEY_ID: 'test',
      BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PUBLIC_KEY: Buffer.from(rsa.publicKey).toString('base64'),
    };
    const jwks = { keys: [{ ...stsKey.publicJwk, kid: 'fixture-sts-key' }] };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input instanceof Request ? input.url : input));
        if (url.href === `${STS_ISSUERS.development}/.well-known/jwks.json`)
          return Response.json(jwks);
        if (url.origin === 'https://api.bitbucket.org') return bitbucketStandIn(url, init);
        throw new Error('Unexpected network destination');
      })
    );
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    if (!database) return;
    await database.db
      .delete(organizations)
      .where(inArray(organizations.id, [organizationId, otherOrganizationId]));
    await database.db
      .delete(kilocode_users)
      .where(inArray(kilocode_users.id, [manager, member, bot]));
    await database.pool.end();
  });

  it('runs each operation with its own scope through the manager’s grant, as the Code Reviewer bot', async () => {
    const grant = randomUUID();
    await bind(grant);

    const read = await send(PULL_REQUEST, await workflowToken(PULL_REQUEST, grant));
    expect(read).toMatchObject({
      status: 200,
      body: { success: true, pullRequest: { id: 7, state: 'OPEN' } },
    });
    expect(await send(ENSURE, await workflowToken(ENSURE, grant))).toMatchObject({
      status: 200,
      body: { success: true, webhook: { uuid: HOOK_UUID } },
    });
    expect(await send(DELETE, await workflowToken(DELETE, grant))).toEqual({
      status: 200,
      body: { success: true },
    });
    expect(hooks.size).toBe(0);
    expect(provider.map(call => `${call.method} ${call.path}`)).toEqual([
      `GET /2.0/repositories/${REPOSITORY}/pullrequests/7`,
      `GET /2.0/workspaces/${WORKSPACE_SLUG}/hooks`,
      `POST /2.0/workspaces/${WORKSPACE_SLUG}/hooks`,
      `GET /2.0/workspaces/${WORKSPACE_SLUG}/hooks`,
      `PUT /2.0/workspaces/${WORKSPACE_SLUG}/hooks/${HOOK_UUID}`,
      `GET /2.0/workspaces/${WORKSPACE_SLUG}/hooks`,
      `GET /2.0/workspaces/${WORKSPACE_SLUG}/hooks`,
      `DELETE /2.0/workspaces/${WORKSPACE_SLUG}/hooks/${HOOK_UUID}`,
    ]);
    expect(new Set(provider.map(call => call.authorization))).toEqual(
      new Set([`Bearer ${PROVIDER_TOKEN}`])
    );
  });

  it('reads the summary through the grant and refuses an unselected repository before provider I/O', async () => {
    const grant = randomUUID();
    await bind(grant);

    expect(
      await send(PULL_REQUEST_SUMMARY, await workflowToken(PULL_REQUEST_SUMMARY, grant))
    ).toEqual({
      status: 200,
      body: {
        success: true,
        summary: { commentId: 501, updatedAt: '2026-12-01T00:00:00.000Z' },
      },
    });
    expect(provider.map(call => `${call.method} ${call.path}`)).toEqual([
      `GET /2.0/repositories/${REPOSITORY}/pullrequests/7`,
      `GET /2.0/repositories/${REPOSITORY}/pullrequests/7/comments`,
    ]);

    // An unselected repository is refused by the grant gate before the handler,
    // so the provider stand-in never sees a request.
    provider = [];
    expect(
      await send(PULL_REQUEST_SUMMARY, await workflowToken(PULL_REQUEST_SUMMARY, grant), {
        ...bodies()[PULL_REQUEST_SUMMARY],
        repositoryUuid: '70ea1711-a6a7-4111-883e-17b320d80750',
        repositoryFullName: `${WORKSPACE_SLUG}/other`,
      })
    ).toEqual({ status: 403, body: { error: 'grant_inactive' } });
    expect(provider).toEqual([]);
  });

  it('refuses another operation, organization, subject, integration, workspace or grant before any provider request', async () => {
    const grant = randomUUID();
    await bind(grant);
    const refusals = [
      // An ensure token cannot delete, and a pull request token cannot touch webhooks.
      send(DELETE, await workflowToken(ENSURE, grant)),
      send(ENSURE, await workflowToken(PULL_REQUEST, grant)),
      send(PULL_REQUEST, await workflowToken(DELETE, grant)),
      send(
        DELETE,
        await workflowToken(DELETE, grant, {
          org: otherOrganizationId,
          sub: bitbucketCodeReviewerSubject(otherOrganizationId),
        })
      ),
      send(DELETE, await workflowToken(DELETE, grant, { sub: manager })),
      send(DELETE, await workflowToken(DELETE, grant, { sub: member })),
      send(DELETE, await workflowToken(DELETE, randomUUID())),
      // The right grant for another integration or workspace in the body.
      send(DELETE, await workflowToken(DELETE, grant), {
        ...bodies()[DELETE],
        integrationId: randomUUID(),
      }),
      send(DELETE, await workflowToken(DELETE, grant), {
        ...bodies()[DELETE],
        workspaceUuid: randomUUID(),
      }),
      // Another workload's delegation, a browser-session token and a token with no organization.
      send(
        DELETE,
        await workflowToken(DELETE, grant, {
          act: { sub: 'security-auto-analysis' },
          req: 'security-auto-analysis',
        })
      ),
      send(
        DELETE,
        await workflowToken(DELETE, grant, {
          act: undefined,
          req: undefined,
          workflow_grant: undefined,
        })
      ),
      send(DELETE, await workflowToken(DELETE, grant, { org: undefined })),
    ];
    for (const refusal of await Promise.all(refusals)) {
      expect([401, 403]).toContain(refusal.status);
    }
    expect(provider).toEqual([]);
  });

  it('refuses an unselected repository, a mismatched name, or a different installation before provider I/O', async () => {
    const grant = randomUUID();
    await bind(grant);
    const token = await workflowToken(PULL_REQUEST, grant);
    for (const change of [
      {
        repositoryUuid: '70ea1711-a6a7-4111-883e-17b320d80750',
        repositoryFullName: `${WORKSPACE_SLUG}/other`,
      },
      { repositoryFullName: `${WORKSPACE_SLUG}/other` },
      { integrationId: randomUUID() },
    ]) {
      expect(await send(PULL_REQUEST, token, { ...bodies()[PULL_REQUEST], ...change })).toEqual({
        status: 403,
        body: { error: 'grant_inactive' },
      });
    }
    expect(provider).toEqual([]);
  });

  it('ends the authority on disable, replacement, revocation and integration removal', async () => {
    const first = randomUUID();
    await bind(first);
    const firstToken = await workflowToken(DELETE, first);
    expect((await send(DELETE, firstToken)).status).toBe(200);

    // Re-enabling by another manager replaces the grant.
    const second = randomUUID();
    await bind(second, member);
    expect(await send(DELETE, firstToken)).toEqual({
      status: 403,
      body: { error: 'grant_inactive' },
    });

    // Disabling Code Reviewer sets revoked_at.
    await database.db
      .update(bitbucket_code_review_grants)
      .set({ revoked_at: sql`now()` })
      .where(eq(bitbucket_code_review_grants.grant_id, second));
    expect((await send(DELETE, await workflowToken(DELETE, second))).status).toBe(403);

    // A grant UTS revoked is refused by the gate itself.
    await bind(FIXTURE_REVOKED_SESSION);
    expect((await send(DELETE, await workflowToken(DELETE, FIXTURE_REVOKED_SESSION))).status).toBe(
      401
    );

    // Deleting the integration deletes its grants.
    const third = randomUUID();
    await bind(third);
    await database.db
      .delete(platform_integrations)
      .where(eq(platform_integrations.id, integrationId));
    expect(
      await database.db
        .select()
        .from(bitbucket_code_review_grants)
        .where(eq(bitbucket_code_review_grants.grant_id, third))
    ).toEqual([]);
    expect((await send(DELETE, await workflowToken(DELETE, third))).status).toBe(403);
    expect(provider.filter(call => call.method === 'DELETE')).toEqual([]);
  });

  it('keeps the web assertion path only for a never-enrolled integration', async () => {
    const key = await readGitAssertionSigningKey(
      JSON.stringify({ ...webKey.privateJwk, kid: 'fixture-web-key' })
    );
    const assertion = async () => {
      const body = JSON.stringify(bodies()[DELETE]);
      return signGitUserAssertion(
        key,
        { kiloUserId: manager, organizationId },
        { route: DELETE, environment: 'development' },
        Uint8Array.from(encoder.encode(body))
      );
    };

    // Never enrolled: the legacy assertion still deletes the webhook.
    expect(await send(DELETE, await assertion())).toEqual({
      status: 200,
      body: { success: true },
    });

    // A concurrent enrollment closes the receiver's fallback before Web can learn of it.
    const grant = randomUUID();
    await bind(grant);
    expect(await send(DELETE, await assertion())).toEqual({
      status: 403,
      body: { error: 'grant_inactive' },
    });
    expect((await send(DELETE, await workflowToken(DELETE, grant))).status).toBe(200);
  });

  it('releases provider tokens for a grant-bearing workspace through internal callers', async () => {
    await database.db
      .update(platform_integrations)
      .set({ metadata: { displayName: 'Acme', workflowGrantId: randomUUID() } })
      .where(eq(platform_integrations.id, integrationId));
    const grant = randomUUID();
    await bind(grant);

    // Code Reviewer calls the workspace authorization without a workspace workflow; the HTTP
    // release fence must not reach that internal caller.
    expect((await send(PULL_REQUEST, await workflowToken(PULL_REQUEST, grant))).status).toBe(200);
  });

  it.each([PULL_REQUEST, PULL_REQUEST_SUMMARY, ENSURE, DELETE] as const)(
    'refuses an already-issued %s bearer once a refreshed head lists its grant',
    async path => {
      const grant = randomUUID();
      await bind(grant);
      const token = await workflowToken(path, grant);
      expect((await send(path, token)).status).toBe(200);

      // A feed head carries whole seconds and the verifier adopts only a strictly newer head, so
      // this must cross a real second against the signer's clock; fake timers would not move the
      // `iat` the Ed25519 head is signed with.
      const { promise: tick, resolve: resolveTick } = Promise.withResolvers<void>();
      setTimeout(resolveTick, 1_100);
      await tick;
      await uts.setRevokedSessions([grant]);
      expect(await send(path, token)).toEqual({ status: 401, body: { error: 'invalid_token' } });
    }
  );

  it.each([PULL_REQUEST, PULL_REQUEST_SUMMARY, ENSURE, DELETE] as const)(
    'keeps releasing across a refreshed %s head that lists no revocation',
    async path => {
      const grant = randomUUID();
      await bind(grant);
      const token = await workflowToken(path, grant);
      expect((await send(path, token)).status).toBe(200);
      const heads = uts.calls.head;
      expect((await send(path, token)).status).toBe(200);
      expect(uts.calls.head).toBeGreaterThan(heads);
    }
  );

  it('fails closed on DELETE when the feed offers no fresh head', async () => {
    const grant = randomUUID();
    await bind(grant);
    const token = await workflowToken(DELETE, grant);
    expect((await send(DELETE, token)).status).toBe(200);
    uts.setAvailable(false);
    try {
      expect(await send(DELETE, token)).toEqual({
        status: 503,
        body: { error: 'temporarily_unavailable' },
      });
    } finally {
      uts.setAvailable(true);
    }
  });
});
