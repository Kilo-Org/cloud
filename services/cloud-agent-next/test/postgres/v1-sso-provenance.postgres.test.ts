/**
 * The organization SSO policy is a live decision: a credential proves an organization only when
 * the WorkOS organization it signed through matches the policy's current authority. These tests
 * run the real shared policy against a real database, not a mock, at admission and at preview
 * redemption.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import { eq } from 'drizzle-orm';
import { decodeProtectedHeader } from 'jose';
import { createDrizzleClient } from '@kilocode/db/client';
import {
  kilocode_users,
  organization_memberships,
  organization_sso_domains,
  organizations,
} from '@kilocode/db/schema';
import { createUtsFixture } from '@kilocode/worker-uts-auth/testing';
import { SANDBOX_V1_SCOPES } from '@kilocode/uts-contracts';
import type { PreviewCredential } from '../../src/auth.js';
import type { Env } from '../../src/types.js';
import { authenticateV1, revalidatePreviewCredential } from '../../src/v1/auth.js';

vi.mock('../../src/secrets.js', async importOriginal => ({
  ...(await importOriginal<object>()),
  readCloudAgentNextSecret: async () => 'fixture-signing-value',
}));

const connectionString = process.env.POSTGRES_URL;
if (
  !connectionString ||
  !['localhost', '127.0.0.1', '[::1]'].includes(new URL(connectionString).hostname)
) {
  throw new Error('SSO provenance tests require a migrated local test database');
}
const client = createDrizzleClient({ connectionString, ssl: false });
const userId = `oauth/sso-provenance-${randomUUID()}`;
const orgId = randomUUID();
const ownWorkosOrganization = `workos-${randomUUID()}`;
const fixture = await createUtsFixture('development');
const env = {
  ENVIRONMENT: 'development',
  HYPERDRIVE: { connectionString },
  UTS_FEED: fixture.feed,
  STS: {},
} as unknown as Env;
const ctx = { waitUntil() {}, passThroughOnException() {}, props: {} };

function request(token: string) {
  return new Request('https://example.test/v1/me', {
    headers: {
      authorization: `Bearer ${token}`,
      'x-kilocode-organizationid': orgId,
      'cf-connecting-ip': '192.0.2.1',
    },
  });
}

const mint = (ssoOrg: string) =>
  fixture.mint({
    sub: userId,
    aud: 'cloud-agent-next',
    scope: SANDBOX_V1_SCOPES.config,
    org: orgId,
    amr: ['sso'],
    sso_org: ssoOrg,
  });

async function credential(ssoOrg: string): Promise<PreviewCredential> {
  const token = await mint(ssoOrg);
  const claims = jwt.decode(token) as { sid: string; iat: number; exp: number; org: string };
  const { kid } = decodeProtectedHeader(token);
  return {
    kind: 'access_token',
    sid: claims.sid,
    issuedAt: claims.iat,
    exp: claims.exp,
    amr: ['sso'],
    org: claims.org,
    sso_org: ssoOrg,
    kid: kid as string,
  };
}

beforeAll(async () => {
  await client.db.insert(kilocode_users).values({
    id: userId,
    google_user_email: `${randomUUID()}@example.test`,
    google_user_name: 'SSO provenance fixture',
    google_user_image_url: '',
    stripe_customer_id: '',
    api_token_pepper: 'fixture-pepper',
  });
  await client.db.insert(organizations).values({
    id: orgId,
    name: 'SSO provenance fixture organization',
    created_by_kilo_user_id: userId,
    external_org_id: ownWorkosOrganization,
  });
  await client.db.insert(organization_sso_domains).values({
    organization_id: orgId,
    domain: `sso-${randomUUID()}.example.test`,
  });
  await client.db.insert(organization_memberships).values({
    organization_id: orgId,
    kilo_user_id: userId,
    role: 'owner',
  });
});

afterAll(async () => {
  await client.db
    .delete(organization_sso_domains)
    .where(eq(organization_sso_domains.organization_id, orgId));
  await client.db
    .delete(organization_memberships)
    .where(eq(organization_memberships.organization_id, orgId));
  await client.db.delete(organizations).where(eq(organizations.id, orgId));
  await client.db.delete(kilocode_users).where(eq(kilocode_users.id, userId));
  await client.pool.end();
});

it('refuses a credential signed through another organization at admission', async () => {
  await expect(
    authenticateV1(env, request(await mint('workos-foreign')), 'GET /v1/me', ctx)
  ).rejects.toMatchObject({ status: 403, code: 'sso_required' });

  const admitted = await authenticateV1(
    env,
    request(await mint(ownWorkosOrganization)),
    'GET /v1/me',
    ctx
  );
  expect(admitted).toMatchObject({ principal: { userId, orgId } });
});

it('refuses a foreign SSO authority at preview redemption', async () => {
  const principal = { userId, orgId };
  await expect(
    revalidatePreviewCredential(env, principal, await credential('workos-foreign'), ctx)
  ).rejects.toMatchObject({ status: 403, code: 'sso_required' });

  await expect(
    revalidatePreviewCredential(env, principal, await credential(ownWorkosOrganization), ctx)
  ).resolves.toBe(true);
});
