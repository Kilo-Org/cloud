import { testSts } from './sts-test-fixture';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDrizzleClient } from '@kilocode/db/client';
import {
  kilocode_users,
  organization_memberships,
  organizations,
  platform_access_token_credentials,
  platform_integrations,
} from '@kilocode/db/schema';
import { and, eq, inArray } from 'drizzle-orm';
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
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_ENVELOPE_SCHEME,
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE,
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM,
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_PROVIDER_CREDENTIAL_TYPE,
  buildBitbucketWorkspaceAccessTokenAad,
} from '@kilocode/worker-utils/bitbucket-workspace-access-token';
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

const RELEASE_PATH = '/internal/bitbucket/workspace-access-token';
const ORIGIN = 'http://127.0.0.1:8802';
const SCOPE = 'git-token-service:bitbucket.workspace-access-token';

/*
 * The UTS release of an organization's Bitbucket workspace access token through the deployed
 * request path: the web app's STS workload token and a UTS `git-forge` workflow token (both really
 * signed and verified, the UTS feed from the fixture), the real handler and the real database,
 * where the grant must be the one stored on the live integration row and its subject the member
 * who connected it. Network is fenced: the only answer is the STS key set.
 */
const databaseUrl = process.env.GITHUB_IDENTITY_TEST_POSTGRES_URL;
describe.skipIf(!databaseUrl)(
  'Bitbucket workspace token release to a git-forge workflow token',
  () => {
    const connector = `bb-forge-connector-${randomUUID()}`;
    const member = `bb-forge-member-${randomUUID()}`;
    const outsider = `bb-forge-outsider-${randomUUID()}`;
    const organizationId = randomUUID();
    const otherOrganizationId = randomUUID();
    const workspace = { uuid: randomUUID(), slug: 'acme-forge' };
    const credential = 'ATCT-synthetic-workspace-credential-for-local-tests';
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
    let integrationId: string;
    let grantId: string;

    async function stsToken() {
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
          scope: STS_GIT_TOKEN_SERVICE_ROUTES[RELEASE_PATH].scope,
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

    /** A token as UTS mints it from the web app's `git-forge` grant `grant` of `sub`. */
    function workflowToken(sub: string, grant: string, overrides: object = {}) {
      return uts.mint({
        aud: 'git-token-service',
        scope: SCOPE,
        sub,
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

    async function release(
      assertion: string,
      body: object = {
        integrationId,
        workspaceUuid: workspace.uuid,
        workspaceSlug: workspace.slug,
      }
    ) {
      const response = await worker.fetch(
        new Request(`${ORIGIN}${RELEASE_PATH}`, {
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
      return {
        status: response.status,
        cache: response.headers.get('Cache-Control'),
        body: await response.json(),
      };
    }

    /** Connects the organization's workspace as the web app does, with `grant` in the metadata. */
    async function connect(grant: string | undefined) {
      await database.db
        .delete(platform_integrations)
        .where(eq(platform_integrations.owned_by_organization_id, organizationId));
      integrationId = randomUUID();
      const credentialId = randomUUID();
      const at = new Date().toISOString();
      await database.db.insert(platform_integrations).values({
        id: integrationId,
        owned_by_organization_id: organizationId,
        owned_by_user_id: null,
        created_by_user_id: connector,
        platform: BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM,
        integration_type: BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE,
        platform_installation_id: null,
        platform_account_id: workspace.uuid,
        platform_account_login: workspace.slug,
        repository_access: 'all',
        integration_status: 'active',
        metadata: {
          displayName: 'Acme',
          ...(grant === undefined ? {} : { workflowGrantId: grant }),
        },
        updated_at: at,
      });
      await database.db.insert(platform_access_token_credentials).values({
        id: credentialId,
        platform_integration_id: integrationId,
        token_encrypted: encryptKeyedEnvelope(
          credential,
          BITBUCKET_WORKSPACE_ACCESS_TOKEN_ENVELOPE_SCHEME,
          { keyId: 'active', publicKeyPem: rsa.publicKey },
          buildBitbucketWorkspaceAccessTokenAad({
            organizationId,
            integrationId,
            credentialId,
            credentialVersion: 1,
          })
        ),
        expires_at: null,
        provider_credential_type: BITBUCKET_WORKSPACE_ACCESS_TOKEN_PROVIDER_CREDENTIAL_TYPE,
        provider_scopes: ['account', 'pullrequest', 'repository', 'repository:write', 'webhook'],
        provider_verified_at: at,
        credential_version: 1,
        last_validated_at: at,
        updated_at: at,
      });
    }

    beforeAll(async () => {
      if (
        !databaseUrl ||
        !['localhost', '127.0.0.1', '::1'].includes(new URL(databaseUrl).hostname)
      )
        throw new Error('A local test database is required');
      database = createDrizzleClient({ connectionString: databaseUrl });
      for (const id of [connector, member, outsider]) {
        await database.db.insert(kilocode_users).values({
          id,
          google_user_email: `${id}@example.com`,
          google_user_name: 'Synthetic identity',
          google_user_image_url: '',
          stripe_customer_id: 'synthetic',
        });
      }
      await database.db.insert(organizations).values([
        { id: organizationId, name: 'Forge grant fixture', created_by_kilo_user_id: connector },
        { id: otherOrganizationId, name: 'Other fixture', created_by_kilo_user_id: outsider },
      ]);
      await database.db.insert(organization_memberships).values([
        { organization_id: organizationId, kilo_user_id: connector, role: 'owner' },
        { organization_id: organizationId, kilo_user_id: member, role: 'member' },
        { organization_id: otherOrganizationId, kilo_user_id: outsider, role: 'owner' },
      ]);
      uts = await createUtsFixture();
      stsKey = await ed25519();
      webKey = await ed25519();
    });

    beforeEach(async () => {
      grantId = randomUUID();
      await connect(grantId);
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
        STS: testSts({}),
        BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PRIVATE_KEY: Buffer.from(rsa.privateKey).toString(
          'base64'
        ),
        BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_KEY_ID: 'active',
        BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PUBLIC_KEY: Buffer.from(rsa.publicKey).toString('base64'),
      };
      const jwks = { keys: [{ ...stsKey.publicJwk, kid: 'fixture-sts-key' }] };
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input instanceof Request ? input.url : input);
          if (url === `${STS_ISSUERS.development}/.well-known/jwks.json`)
            return Response.json(jwks);
          throw new Error('Unexpected network destination');
        })
      );
    });

    afterAll(async () => {
      vi.unstubAllGlobals();
      if (!database) return;
      await database.db
        .delete(platform_integrations)
        .where(inArray(platform_integrations.owned_by_organization_id, [organizationId]));
      await database.db
        .delete(organizations)
        .where(inArray(organizations.id, [organizationId, otherOrganizationId]));
      await database.db
        .delete(kilocode_users)
        .where(inArray(kilocode_users.id, [connector, member, outsider]));
      await database.pool.end();
    });

    it('releases the workspace token only to the grant stored on the row and its connector', async () => {
      const released = await release(await workflowToken(connector, grantId));
      expect(released).toEqual({
        status: 200,
        cache: 'no-store',
        body: { status: 'available', token: credential, workspace },
      });

      // Another grant, and the connector's grant presented for another member of the organization.
      expect((await release(await workflowToken(connector, randomUUID()))).body).toEqual({
        status: 'reconnect_required',
      });
      expect((await release(await workflowToken(member, grantId))).body).toEqual({
        status: 'reconnect_required',
      });
    });

    it('keeps the workspace recheck: a wrong slug, uuid or stale integration is refused', async () => {
      const token = await workflowToken(connector, grantId);
      for (const body of [
        { integrationId, workspaceUuid: workspace.uuid, workspaceSlug: 'other-slug' },
        { integrationId, workspaceUuid: randomUUID(), workspaceSlug: workspace.slug },
        {
          integrationId: randomUUID(),
          workspaceUuid: workspace.uuid,
          workspaceSlug: workspace.slug,
        },
      ]) {
        expect((await release(token, body)).body).toEqual({ status: 'reconnect_required' });
      }
    });

    it('ends the grant authority on disconnect and on a replacement connection', async () => {
      const token = await workflowToken(connector, grantId);
      expect((await release(token)).status).toBe(200);

      // Replacement: a new integration row with a new grant; the old grant no longer releases.
      const first = grantId;
      const second = randomUUID();
      await connect(second);
      expect((await release(await workflowToken(connector, first))).body).toEqual({
        status: 'reconnect_required',
      });
      expect((await release(await workflowToken(connector, second))).body).toMatchObject({
        status: 'available',
      });

      // A row connected without consent never releases to a UTS token.
      await connect(undefined);
      expect((await release(await workflowToken(connector, second))).body).toEqual({
        status: 'reconnect_required',
      });

      // Disconnect deletes the row.
      await database.db
        .delete(platform_integrations)
        .where(eq(platform_integrations.owned_by_organization_id, organizationId));
      expect((await release(await workflowToken(connector, second))).body).toEqual({
        status: 'not_connected',
      });
    });

    it('refuses a soft-deleted organization without recording last use', async () => {
      const token = await workflowToken(connector, grantId);
      await database.db
        .update(organizations)
        .set({ deleted_at: new Date().toISOString() })
        .where(eq(organizations.id, organizationId));
      try {
        expect((await release(token)).body).toEqual({ status: 'not_connected' });
        const [cred] = await database.db
          .select({ lastUsedAt: platform_access_token_credentials.last_used_at })
          .from(platform_access_token_credentials)
          .where(eq(platform_access_token_credentials.platform_integration_id, integrationId))
          .limit(1);
        expect(cred?.lastUsedAt).toBeNull();
      } finally {
        await database.db
          .update(organizations)
          .set({ deleted_at: null })
          .where(eq(organizations.id, organizationId));
      }
    });

    it('refuses a revoked grant, a wrong org, actor or scope before any release', async () => {
      await connect(FIXTURE_REVOKED_SESSION);
      const revoked = await release(await workflowToken(connector, FIXTURE_REVOKED_SESSION));
      expect(revoked).toMatchObject({ status: 401, cache: 'no-store' });
      await connect(grantId);
      expect(
        (
          await release(
            await workflowToken(connector, grantId, {
              act: { sub: 'security-auto-analysis' },
              req: 'security-auto-analysis',
            })
          )
        ).status
      ).toBe(403);
      // A token for the connector in another organization reads that organization's (absent) row.
      expect(
        (await release(await workflowToken(connector, grantId, { org: otherOrganizationId }))).body
      ).toEqual({ status: 'not_connected' });
      expect(
        (await release(await workflowToken(connector, grantId, { org: undefined }))).status
      ).toBe(403);
      expect(
        (
          await release(
            await workflowToken(connector, grantId, {
              scope: 'git-token-service:github-user-authorizations.read',
            })
          )
        ).status
      ).toBe(403);
    });

    it('keeps the web assertion release only for a never-enrolled connection', async () => {
      expect((await release(await workflowToken(connector, grantId))).status).toBe(200);

      const key = await readGitAssertionSigningKey(
        JSON.stringify({ ...webKey.privateJwk, kid: 'fixture-web-key' })
      );
      const signFor = (body: object) =>
        signGitUserAssertion(
          key,
          { kiloUserId: member, organizationId },
          { route: RELEASE_PATH, environment: 'development' },
          Uint8Array.from(encoder.encode(JSON.stringify(body)))
        );
      const enrolledBody = {
        integrationId,
        workspaceUuid: workspace.uuid,
        workspaceSlug: workspace.slug,
      };
      // The enrolled row no longer admits the legacy assertion.
      expect((await release(await signFor(enrolledBody), enrolledBody)).body).toEqual({
        status: 'reconnect_required',
      });

      await connect(undefined);
      const body = { integrationId, workspaceUuid: workspace.uuid, workspaceSlug: workspace.slug };
      expect((await release(await signFor(body), body)).body).toMatchObject({
        status: 'available',
      });
    });

    it('runs the whole release lifecycle on one stack: drift, replacement, revocation', async () => {
      const body = { integrationId, workspaceUuid: workspace.uuid, workspaceSlug: workspace.slug };
      const key = await readGitAssertionSigningKey(
        JSON.stringify({ ...webKey.privateJwk, kid: 'fixture-web-key' })
      );
      const legacyAssertion = await signGitUserAssertion(
        key,
        { kiloUserId: member, organizationId },
        { route: RELEASE_PATH, environment: 'development' },
        Uint8Array.from(encoder.encode(JSON.stringify(body)))
      );

      // The enrolled row refuses the legacy assertion; the workflow token releases the fixture.
      expect((await release(legacyAssertion, body)).body).toEqual({
        status: 'reconnect_required',
      });
      expect((await release(await workflowToken(connector, grantId), body)).body).toEqual({
        status: 'available',
        token: credential,
        workspace,
      });
      expect(
        (
          await release(await workflowToken(connector, grantId), {
            ...body,
            workspaceSlug: 'other-workspace',
          })
        ).body
      ).toEqual({ status: 'reconnect_required' });
      expect(
        (
          await release(await workflowToken(connector, grantId), {
            ...body,
            workspaceUuid: randomUUID(),
          })
        ).body
      ).toEqual({ status: 'reconnect_required' });
      expect((await release(await workflowToken(member, grantId), body)).body).toEqual({
        status: 'reconnect_required',
      });

      // Org drift: losing the membership ends the release; restoring it restores the same grant.
      await database.db
        .delete(organization_memberships)
        .where(
          and(
            eq(organization_memberships.organization_id, organizationId),
            eq(organization_memberships.kilo_user_id, connector)
          )
        );
      expect((await release(await workflowToken(connector, grantId), body)).body).toEqual({
        status: 'not_connected',
      });
      await database.db.insert(organization_memberships).values({
        organization_id: organizationId,
        kilo_user_id: connector,
        role: 'owner',
      });
      expect((await release(await workflowToken(connector, grantId), body)).status).toBe(200);

      // Replacement: the stale grant cannot release the new connection; the new grant can.
      const stale = grantId;
      grantId = randomUUID();
      await connect(grantId);
      const replacedBody = {
        integrationId,
        workspaceUuid: workspace.uuid,
        workspaceSlug: workspace.slug,
      };
      expect((await release(await workflowToken(connector, stale), replacedBody)).body).toEqual({
        status: 'reconnect_required',
      });
      expect((await release(await workflowToken(connector, grantId), replacedBody)).body).toEqual({
        status: 'available',
        token: credential,
        workspace,
      });

      // A grant the feed lists as revoked is refused at the gate, before any token leaves.
      await connect(FIXTURE_REVOKED_SESSION);
      const revoked = await release(await workflowToken(connector, FIXTURE_REVOKED_SESSION), {
        integrationId,
        workspaceUuid: workspace.uuid,
        workspaceSlug: workspace.slug,
      });
      expect(revoked).toMatchObject({ status: 401, cache: 'no-store' });
      expect(JSON.stringify(revoked.body)).not.toContain(credential);
    });

    it('refuses an already-issued bearer once a refreshed head lists its grant', async () => {
      const token = await workflowToken(connector, grantId);
      expect((await release(token)).status).toBe(200);

      // A feed head carries whole seconds and the verifier adopts only a strictly newer head, so
      // wait out the fetch's second before the revocation can appear in a head that counts.
      await new Promise(resolve => setTimeout(resolve, 1_100));
      await uts.setRevokedSessions([grantId]);
      expect(await release(token)).toEqual({
        status: 401,
        cache: 'no-store',
        body: { error: 'invalid_token' },
      });
    });

    it('keeps releasing while the refreshed head lists no revocation', async () => {
      const token = await workflowToken(connector, grantId);
      expect((await release(token)).status).toBe(200);
      const heads = uts.calls.head;
      expect((await release(token)).status).toBe(200);
      expect(uts.calls.head).toBeGreaterThan(heads);
    });

    it('fails closed when the feed offers no fresh head', async () => {
      const token = await workflowToken(connector, grantId);
      expect((await release(token)).status).toBe(200);
      uts.setAvailable(false);
      try {
        expect(await release(token)).toEqual({
          status: 503,
          cache: 'no-store',
          body: { error: 'temporarily_unavailable' },
        });
      } finally {
        uts.setAvailable(true);
      }
    });
  }
);
