import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import {
  github_app_installations,
  github_review_repository_assignments,
  kilocode_users,
  kiloclaw_instances,
  organization_audit_logs,
  organization_sso_domains,
  organization_membership_removals,
  organization_memberships,
  organizations,
  transactional_email_log,
  user_auth_provider,
  uts_web_authority_intents,
  uts_web_authority_outbox,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import type { DirectorySyncDeleteResult } from '@kilocode/scim-contracts';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { createHash, randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { createAnthropicUserProfile } from '@kilocode/web-shared/lib/ai-gateway/anthropic-user-profiles/api';
import { ensureAnthropicUserProfile } from '@kilocode/web-shared/lib/ai-gateway/anthropic-user-profiles/ensure';
import { readCachedOrganizationEntitlement } from '@kilocode/web-shared/lib/organizations/organization-entitlement-cache';
import {
  clearProfileRedirectPathCache,
  readCachedProfileRedirectPath,
} from '@kilocode/web-shared/lib/organizations/profile-redirect-path-cache';
import type * as WebAuthorityHoldModule from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';

import {
  addUserToOrganization,
  createOrganization,
  markOrganizationAsDeleted,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { lockSsoDomainAuthorities } from '@kilocode/web-shared/lib/organizations/sso-domain-authority-lock';
import { advanceOrganizationAuthorityVersion } from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import { WORKOS_PROOF_ISSUER } from '@kilocode/web-shared/lib/uts-bff/auth-method-proof';
import { normalizeSsoDomain } from '@kilocode/app-shared/organizations/sso-domain';
import {
  deleteTransactionalEmailLogForUsers,
  insertTestUser,
} from '@kilocode/web-shared/tests/helpers/user.helper';

import { createChildOrganization } from '@/lib/organizations/organization-hierarchy';
import { createOrUpdateUser } from '@/lib/user';
import { invalidateOrganizationSessionAccess } from '@/lib/session-ingest-client';
import { closeCloudAgentOrgStreams } from '@/lib/cloud-agent-next/cloud-agent-internal-api';
import { disconnectLeavingFamilyReviewLinks } from '@/lib/integrations/github/review-family-cleanup';
import { PUT as putOrganization } from '@/app/api/internal/scim/organizations/[directoryId]/route';
import { PUT as putSubOrganization } from '@/app/api/internal/scim/sub-organizations/[directoryGroupId]/route';

const mockDestroy = jest.fn().mockResolvedValue({ ok: true });
jest.mock('@/lib/kiloclaw/kiloclaw-internal-client', () => ({
  KiloClawInternalClient: jest.fn().mockImplementation(() => ({ destroy: mockDestroy })),
}));

jest.mock('@/lib/session-ingest-client', () => ({
  invalidateOrganizationSessionAccess: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('@/lib/cloud-agent-next/cloud-agent-internal-api', () => ({
  closeCloudAgentOrgStreams: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('@/lib/integrations/github/review-family-cleanup', () => ({
  disconnectLeavingFamilyReviewLinks: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/anthropic-user-profiles/api', () => ({
  createAnthropicUserProfile: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/claude-billing/operator', () => ({
  isClaudeOperatorConfigured: jest.fn(() => true),
}));

// Stripe is not reachable in tests (`.env.test` sets a deliberately invalid
// key), so the two entry points that provision a customer are stubbed. Both are
// exercised for real in production; what matters here is the directory-sync
// logic around them. `jest.mock('@/lib/organizations/organization-billing')`
// mirrors `src/routers/organizations/organization-creation.test.ts:19`.
jest.mock('@/lib/organizations/organization-billing', () => ({
  getOrCreateStripeCustomerIdForOrganization: jest.fn().mockResolvedValue('cus_test_scim_org'),
  syncOrganizationStripeRootMetadata: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('@kilocode/web-shared/lib/stripe-client', () => ({
  createStripeCustomer: jest.fn().mockResolvedValue({ id: 'cus_test_scim_user' }),
  deleteStripeCustomer: jest.fn().mockResolvedValue(undefined),
}));

// Most cases provision through the real settlement. Replacing the export with a
// wrapper keeps every other export real while letting a case force a specific
// settlement result, which is otherwise reached only by a concurrent write or a
// lagging account copy.
jest.mock('@/lib/user', () => {
  // eslint-disable-next-line @typescript-eslint/consistent-type-imports
  const actual = jest.requireActual<typeof import('@/lib/user')>('@/lib/user');
  return { ...actual, createOrUpdateUser: jest.fn() };
});

// The real hold reserves, re-plans and commits against the database; only the UTS round trip is a
// stand-in that prepares every request.
jest.mock('@kilocode/web-shared/lib/uts-bff/web-authority-hold', () => {
  const actual = jest.requireActual<typeof WebAuthorityHoldModule>(
    '@kilocode/web-shared/lib/uts-bff/web-authority-hold'
  );
  return {
    ...actual,
    runHeldWebAuthorityMutation: jest.fn(
      (mutation: Parameters<typeof actual.runHeldWebAuthorityMutation>[0]) =>
        actual.runHeldWebAuthorityMutation(mutation, {
          ready: async () => true,
          command: async (action, request) => ({
            outcome: action === 'prepare' ? 'prepared' : 'committed',
            intent_id: request.intent_id,
            batch_digest: 'b'.repeat(64),
            applied_count: 0,
          }),
          cancel: async () => null,
          effect: async () => true,
        })
    ),
  };
});

// WorkOS is not reachable in tests either (`.env.test` carries an invalid key),
// and the domain gate now asks it which domains the organization verified.
// Default to none, so the existing cases still exercise the refusal path, and
// let a case opt into a verified set. The pure filters stay real: adoption
// uses them on the WorkOS organization it already fetched, and a fake filter
// would stop testing the DNS-only rule.
jest.mock('@/lib/scim/directory-verified-domains', () => {
  const actual = jest.requireActual<Record<string, unknown>>(
    '@/lib/scim/directory-verified-domains'
  );
  return {
    ...actual,
    listVerifiedDomains: jest.fn().mockResolvedValue([]),
  };
});

const verifiedDomains = jest.requireMock<{
  listVerifiedDomains: jest.Mock;
  VerifiedDomainLookupError: new (message: string) => Error;
  VerifiedDomainOwnerMissingError: new (message: string) => Error;
}>('@/lib/scim/directory-verified-domains');

const organizationBilling = jest.requireMock<{
  getOrCreateStripeCustomerIdForOrganization: jest.Mock;
  syncOrganizationStripeRootMetadata: jest.Mock;
}>('@/lib/organizations/organization-billing');

jest.mock('@/lib/workos', () => ({
  getWorkOsClient: jest.fn(),
}));

const getWorkOsClient = jest.requireMock<{ getWorkOsClient: jest.Mock }>(
  '@/lib/workos'
).getWorkOsClient;
let getWorkOsOrganization: jest.Mock;
let getWorkOsOrganizationByExternalId: jest.Mock;
let listWorkOsConnections: jest.Mock;

import {
  addDirectoryMembership,
  assertDirectoryMailboxProof,
  bindDirectorySubOrganization,
  deleteDirectoryOrganization,
  deleteDirectorySubOrganization,
  DirectorySyncConflictError,
  DirectoryUserProvisioningUnavailableError,
  removeDirectoryMembership,
  revokeAllDirectoryMemberships,
  unbindDirectorySubOrganization,
  upsertDirectoryOrganization,
  upsertDirectorySubOrganization,
  upsertDirectoryUser,
} from './directory-sync';

// WorkOS identifiers, shaped like the real ones from a directory-sync payload.
let suffix: string;
let directoryId: string;
let directoryGroupId: string;
let directoryIdpId: string;
let workOSOrganizationId: string;
let externalId: string;
let email: string;

const createdOrganizationIds: string[] = [];
const createdUserIds: string[] = [];

function trackOrganization(id: string): string {
  createdOrganizationIds.push(id);
  return id;
}

function enableBrowserSessions() {
  delete process.env.VERCEL;
  process.env.VERCEL_ENV = 'development';
  process.env.VERCEL_TARGET_ENV = 'development';
}

beforeEach(() => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    VERCEL: '1',
    VERCEL_ENV: 'preview',
    VERCEL_TARGET_ENV: 'preview',
  });
  suffix = randomUUID();
  directoryId = `directory_${suffix}`;
  directoryGroupId = `directory_group_${suffix}`;
  directoryIdpId = `idp_group_${suffix}`;
  workOSOrganizationId = `org_${suffix}`;
  externalId = `directory_user_${suffix}`;
  email = `scim-${suffix}@example.test`;
  // Default to no verified domains, so a `mockResolvedValueOnce` in one test
  // cannot leak into the next and silently admit a bind it asserts is refused.
  verifiedDomains.listVerifiedDomains.mockReset();
  verifiedDomains.listVerifiedDomains.mockResolvedValue([]);
  organizationBilling.getOrCreateStripeCustomerIdForOrganization.mockClear();
  organizationBilling.syncOrganizationStripeRootMetadata.mockClear();
  jest.mocked(createAnthropicUserProfile).mockReset();
  mockDestroy.mockReset();
  mockDestroy.mockResolvedValue({ ok: true });
  jest.mocked(invalidateOrganizationSessionAccess).mockClear();
  clearProfileRedirectPathCache();
  jest.mocked(closeCloudAgentOrgStreams).mockClear();
  jest.mocked(disconnectLeavingFamilyReviewLinks).mockReset();
  jest.mocked(disconnectLeavingFamilyReviewLinks).mockResolvedValue(undefined);
  getWorkOsOrganization = jest
    .fn()
    .mockRejectedValue(Object.assign(new Error('WorkOS organization not found'), { status: 404 }));
  getWorkOsOrganizationByExternalId = jest
    .fn()
    .mockRejectedValue(Object.assign(new Error('WorkOS organization not found'), { status: 404 }));
  listWorkOsConnections = jest.fn().mockResolvedValue({ data: [], listMetadata: { after: null } });
  getWorkOsClient.mockResolvedValue({
    organizations: {
      getOrganization: getWorkOsOrganization,
      getOrganizationByExternalId: getWorkOsOrganizationByExternalId,
    },
    sso: {
      listConnections: listWorkOsConnections,
    },
  });
  // eslint-disable-next-line @typescript-eslint/consistent-type-imports
  const actualUserModule = jest.requireActual<typeof import('@/lib/user')>('@/lib/user');
  jest.mocked(createOrUpdateUser).mockReset();
  jest.mocked(createOrUpdateUser).mockImplementation(actualUserModule.createOrUpdateUser);
});

afterEach(async () => {
  jest.restoreAllMocks();
  if (createdOrganizationIds.length > 0) {
    await db
      .delete(kiloclaw_instances)
      .where(inArray(kiloclaw_instances.organization_id, createdOrganizationIds));
    await db
      .delete(organization_audit_logs)
      .where(inArray(organization_audit_logs.organization_id, createdOrganizationIds));
    await db
      .delete(organization_membership_removals)
      .where(inArray(organization_membership_removals.organization_id, createdOrganizationIds));
    await db
      .delete(organization_memberships)
      .where(inArray(organization_memberships.organization_id, createdOrganizationIds));
    // Children first: the self-referential foreign key is ON DELETE RESTRICT.
    await db
      .delete(organizations)
      .where(inArray(organizations.parent_organization_id, createdOrganizationIds));
    await db.delete(organizations).where(inArray(organizations.id, createdOrganizationIds));
    createdOrganizationIds.length = 0;
  }
  if (createdUserIds.length > 0) {
    await db.delete(kiloclaw_instances).where(inArray(kiloclaw_instances.user_id, createdUserIds));
    // A takeover links WorkOS over the account's other sign-in methods, which
    // sends the owner a security notice whose outbox row references the user.
    await deleteTransactionalEmailLogForUsers(createdUserIds);
    await db.delete(kilocode_users).where(inArray(kilocode_users.id, createdUserIds));
    createdUserIds.length = 0;
  }
});

/** The security notices claimed for a user, by their outbox keys. */
async function securityNoticeKeys(userId: string): Promise<(string | null)[]> {
  const rows = await db
    .select({ key: transactional_email_log.idempotency_key })
    .from(transactional_email_log)
    .where(
      and(
        eq(transactional_email_log.user_id, userId),
        eq(transactional_email_log.email_type, 'security_notice')
      )
    );
  return rows.map(row => row.key);
}

async function seedOrganization(): Promise<string> {
  const result = await upsertDirectoryOrganization(directoryId, {
    workOSOrganizationId,
    name: `SCIM Org ${suffix}`,
  });
  return trackOrganization(result.id);
}

async function seedSubOrganization(): Promise<string> {
  const result = await upsertDirectorySubOrganization(directoryGroupId, {
    directoryId,
    directoryIdpId,
    name: `kilo-users-${suffix}`,
  });
  return trackOrganization(result.id);
}

async function seedUser(): Promise<string> {
  // The fixture domain is captured, so the address binds: a directory may bind
  // only an address at its organization's captured domain (rule 13), and the
  // gate runs before both takeover and first-bind provisioning.
  await seedOrganizationWithDomain('example.test');
  const result = await upsertDirectoryUser(externalId, {
    directoryId,
    email,
    firstName: 'Bob',
    lastName: 'Bobert',
  });
  createdUserIds.push(result.id);
  return result.id;
}

async function seedOrganizationWithDomain(domain: string): Promise<string> {
  const organizationId = await seedOrganization();
  // Fills only an absent domain, the same rule the capture path applies
  // (`.specs/organization-sso.md`, rule 14). A suite that captured a domain
  // before seeding a user keeps it, so a later helper cannot silently move the
  // authority its assertions were written against.
  const existing = await db
    .select({ id: organization_sso_domains.id })
    .from(organization_sso_domains)
    .where(eq(organization_sso_domains.organization_id, organizationId))
    .limit(1);
  if (existing.length === 0) {
    await db.insert(organization_sso_domains).values({ organization_id: organizationId, domain });
  }
  return organizationId;
}

async function seedManualChildren(
  parentId: string,
  count: number,
  label: string
): Promise<string[]> {
  if (count === 0) return [];
  const rows = await db
    .insert(organizations)
    .values(
      Array.from({ length: count }, (_, index) => ({
        name: `${label} ${index} ${suffix}`,
        parent_organization_id: parentId,
      }))
    )
    .returning({ id: organizations.id });
  return rows.map(row => trackOrganization(row.id));
}

async function readSsoDomains(organizationId: string): Promise<string[]> {
  const rows = await db
    .select({ domain: organization_sso_domains.domain })
    .from(organization_sso_domains)
    .where(eq(organization_sso_domains.organization_id, organizationId))
    .orderBy(organization_sso_domains.domain);
  return rows.map(row => row.domain);
}

async function backendPid(tx: DrizzleTransaction): Promise<number> {
  const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
  return rows[0].pid;
}

async function blockedBackend(blocker: number): Promise<number> {
  for (let attempt = 0; attempt < 2000; attempt++) {
    const { rows } = await db.execute<{ pid: number }>(sql`
      SELECT pid FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'
        AND ${blocker} = ANY(pg_blocking_pids(pid))
    `);
    if (rows[0]) return rows[0].pid;
  }
  throw new Error(`No PostgreSQL backend queued behind ${blocker}`);
}

function directoryRequest(body: unknown) {
  return new NextRequest('http://localhost/api/internal/scim/test', {
    method: 'PUT',
    headers: {
      'content-type': 'application/json',
      'x-internal-api-key': getEnvVariable('INTERNAL_API_SECRET'),
    },
    body: JSON.stringify(body),
  });
}

async function expectMissingDirectory(response: Response | undefined) {
  expect(response?.status).toBe(409);
  expect(await response?.json()).toEqual({
    code: 'directory_not_found',
    error: `No live organization is bound to directory ${directoryId}`,
  });
}

async function seedDirectoryProfileHierarchy(profileId: string | null) {
  const [groupId, rootId] = [randomUUID(), randomUUID()].sort();
  await db.insert(organizations).values({
    id: trackOrganization(rootId),
    name: `Profile root ${suffix}`,
    directory_id: directoryId,
    anthropic_user_profile_id: profileId,
  });
  await db.insert(organizations).values({
    id: trackOrganization(groupId),
    name: `Profile group ${suffix}`,
    parent_organization_id: rootId,
    directory_id: directoryId,
    directory_group_id: directoryGroupId,
  });
  return { rootId, groupId };
}

describe('upsertDirectoryOrganization', () => {
  test('creates an organization bound to the directory and the WorkOS organization', async () => {
    const organizationId = await seedOrganization();

    const [row] = await db.select().from(organizations).where(eq(organizations.id, organizationId));

    expect(row.directory_id).toBe(directoryId);
    expect(row.external_org_id).toBe(workOSOrganizationId);
    expect(row.parent_organization_id).toBeNull();
  });

  test('adopts the organization the WorkOS organization already names', async () => {
    const existing = await createOrganization(`SSO Adopted ${suffix}`, null);
    trackOrganization(existing.id);
    getWorkOsOrganization.mockResolvedValue({
      id: workOSOrganizationId,
      externalId: existing.id,
    });

    const adopted = await upsertDirectoryOrganization(directoryId, {
      workOSOrganizationId,
      name: `Ignored ${suffix}`,
    });

    expect(adopted).toEqual({ id: existing.id, created: false });
    expect(getWorkOsOrganization).toHaveBeenCalledWith(workOSOrganizationId);

    const [row] = await db
      .select({
        external_org_id: organizations.external_org_id,
        directory_id: organizations.directory_id,
      })
      .from(organizations)
      .where(eq(organizations.id, existing.id));
    expect(row).toEqual({ external_org_id: workOSOrganizationId, directory_id: directoryId });
  });

  test('does not adopt a parented organization the WorkOS organization names', async () => {
    const parentId = await seedOrganization();
    const child = await createChildOrganization(`Parented ${suffix}`, parentId);
    trackOrganization(child.id);
    const otherWorkOsOrganizationId = `org_parented_${suffix}`;
    getWorkOsOrganization.mockResolvedValue({
      id: otherWorkOsOrganizationId,
      externalId: child.id,
    });

    const created = await upsertDirectoryOrganization(`directory_parented_${suffix}`, {
      workOSOrganizationId: otherWorkOsOrganizationId,
      name: `Directory Root ${suffix}`,
    });

    expect(created.created).toBe(true);
    expect(created.id).not.toBe(child.id);
  });

  test('adopts an unbound root whose SSO domain the WorkOS organization verified through DNS', async () => {
    const verifiedDomain = `adopt-dns-${suffix}.test`;
    const existing = await createOrganization(`DNS Adopted ${suffix}`, null);
    trackOrganization(existing.id);
    await db
      .insert(organization_sso_domains)
      .values({ organization_id: existing.id, domain: verifiedDomain });
    getWorkOsOrganization.mockResolvedValue({
      id: workOSOrganizationId,
      externalId: null,
      domains: [
        {
          domain: verifiedDomain.toUpperCase(),
          state: 'verified',
          verificationStrategy: 'dns',
        },
      ],
    });

    const adopted = await upsertDirectoryOrganization(directoryId, {
      workOSOrganizationId,
      name: `Ignored ${suffix}`,
    });

    expect(adopted).toEqual({ id: existing.id, created: false });
    const [row] = await db
      .select({
        external_org_id: organizations.external_org_id,
        directory_id: organizations.directory_id,
      })
      .from(organizations)
      .where(eq(organizations.id, existing.id));
    expect(row).toEqual({ external_org_id: workOSOrganizationId, directory_id: directoryId });
  });

  test('adopts an unbound root whose compatibility-spelled claim matches a verified ASCII domain', async () => {
    const claimDomain = `adopt-compat-${suffix}-ｅｘａｍｐｌｅ.com`;
    const verifiedDomain = `adopt-compat-${suffix}-example.com`;
    const existing = await createOrganization(`Compatibility Adopted ${suffix}`, null);
    trackOrganization(existing.id);
    await db
      .insert(organization_sso_domains)
      .values({ organization_id: existing.id, domain: claimDomain });
    getWorkOsOrganization.mockResolvedValue({
      id: workOSOrganizationId,
      externalId: null,
      domains: [
        {
          domain: verifiedDomain,
          state: 'verified',
          verificationStrategy: 'dns',
        },
      ],
    });

    const adopted = await upsertDirectoryOrganization(directoryId, {
      workOSOrganizationId,
      name: `Ignored ${suffix}`,
    });

    expect(adopted).toEqual({ id: existing.id, created: false });
  });

  test('refuses adoption when a compatibility spelling and another root claim the verified domain', async () => {
    const claimDomain = `adopt-both-${suffix}-ｅｘａｍｐｌｅ.com`;
    const verifiedDomain = `adopt-both-${suffix}-example.com`;
    const compatibilityRoot = await createOrganization(`Compatibility Root ${suffix}`, null);
    const canonicalRoot = await createOrganization(`Canonical Root ${suffix}`, null);
    trackOrganization(compatibilityRoot.id);
    trackOrganization(canonicalRoot.id);
    await db.insert(organization_sso_domains).values([
      { organization_id: compatibilityRoot.id, domain: claimDomain },
      { organization_id: canonicalRoot.id, domain: verifiedDomain },
    ]);
    getWorkOsOrganization.mockResolvedValue({
      id: workOSOrganizationId,
      externalId: null,
      domains: [
        {
          domain: verifiedDomain,
          state: 'verified',
          verificationStrategy: 'dns',
        },
      ],
    });

    await expect(
      upsertDirectoryOrganization(directoryId, {
        workOSOrganizationId,
        name: `Ignored ${suffix}`,
      })
    ).rejects.toMatchObject({ code: 'directory_organization_ambiguous' });
  });

  test('adopts an unbound root whose legacy IDN claim matches a verified canonical domain', async () => {
    const rawDomain = `adopt-idn-${suffix}-münchen.example`;
    const canonicalDomain = normalizeSsoDomain(rawDomain);
    if (canonicalDomain === null) throw new Error('expected canonical IDN domain');
    const existing = await createOrganization(`IDN Adopted ${suffix}`, null);
    trackOrganization(existing.id);
    await db
      .insert(organization_sso_domains)
      .values({ organization_id: existing.id, domain: rawDomain });
    getWorkOsOrganization.mockResolvedValue({
      id: workOSOrganizationId,
      externalId: null,
      domains: [
        {
          domain: canonicalDomain,
          state: 'verified',
          verificationStrategy: 'dns',
        },
      ],
    });

    const adopted = await upsertDirectoryOrganization(directoryId, {
      workOSOrganizationId,
      name: `Ignored ${suffix}`,
    });

    expect(adopted).toEqual({ id: existing.id, created: false });
  });

  test('does not adopt a root whose matching domain was verified manually', async () => {
    const manuallyVerifiedDomain = `adopt-manual-${suffix}.test`;
    const existing = await createOrganization(`Manual Domain ${suffix}`, null);
    trackOrganization(existing.id);
    await db
      .update(organizations)
      .set({ sso_domain: manuallyVerifiedDomain })
      .where(eq(organizations.id, existing.id));
    getWorkOsOrganization.mockResolvedValue({
      id: workOSOrganizationId,
      externalId: null,
      domains: [
        {
          domain: manuallyVerifiedDomain,
          state: 'verified',
          verificationStrategy: 'manual',
        },
      ],
    });

    const created = await upsertDirectoryOrganization(directoryId, {
      workOSOrganizationId,
      name: `Directory Root ${suffix}`,
    });

    expect(created.created).toBe(true);
    expect(created.id).not.toBe(existing.id);
    const [row] = await db
      .select({
        external_org_id: organizations.external_org_id,
        directory_id: organizations.directory_id,
      })
      .from(organizations)
      .where(eq(organizations.id, existing.id));
    expect(row).toEqual({ external_org_id: null, directory_id: null });
  });

  test('does not adopt a bound or parented root matching a verified domain', async () => {
    const boundDomain = `adopt-bound-${suffix}.test`;
    const bound = await createOrganization(`Bound Root ${suffix}`, null);
    trackOrganization(bound.id);
    await db
      .update(organizations)
      .set({ sso_domain: boundDomain, directory_id: `directory_other_${suffix}` })
      .where(eq(organizations.id, bound.id));
    const boundWorkOsOrganizationId = `org_bound_${suffix}`;
    getWorkOsOrganization.mockResolvedValueOnce({
      id: boundWorkOsOrganizationId,
      externalId: null,
      domains: [{ domain: boundDomain, state: 'verified', verificationStrategy: 'dns' }],
    });

    const createdFromBound = await upsertDirectoryOrganization(`directory_bound_${suffix}`, {
      workOSOrganizationId: boundWorkOsOrganizationId,
      name: `Bound Directory Root ${suffix}`,
    });
    expect(createdFromBound.created).toBe(true);
    expect(createdFromBound.id).not.toBe(bound.id);
    trackOrganization(createdFromBound.id);

    const parentedDomain = `adopt-parented-domain-${suffix}.test`;
    const parent = await createOrganization(`Parent Root ${suffix}`, null);
    trackOrganization(parent.id);
    const parented = await createOrganization(`Parented Root ${suffix}`, null);
    trackOrganization(parented.id);
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, parented.id));
    await db
      .insert(organization_sso_domains)
      .values({ organization_id: parented.id, domain: parentedDomain });
    const parentedWorkOsOrganizationId = `org_parented_domain_${suffix}`;
    getWorkOsOrganization.mockResolvedValueOnce({
      id: parentedWorkOsOrganizationId,
      externalId: null,
      domains: [{ domain: parentedDomain, state: 'verified', verificationStrategy: 'dns' }],
    });

    const createdFromParented = await upsertDirectoryOrganization(
      `directory_parented_domain_${suffix}`,
      {
        workOSOrganizationId: parentedWorkOsOrganizationId,
        name: `Parented Directory Root ${suffix}`,
      }
    );
    expect(createdFromParented.created).toBe(true);
    expect(createdFromParented.id).not.toBe(parented.id);
    trackOrganization(createdFromParented.id);
  });

  test('adopts the only root claiming a verified domain after the unique key refuses a second', async () => {
    const ambiguousDomain = `adopt-ambiguous-${suffix}.test`;
    const first = await createOrganization(`Ambiguous First ${suffix}`, null);
    const second = await createOrganization(`Ambiguous Second ${suffix}`, null);
    trackOrganization(first.id);
    trackOrganization(second.id);
    await db
      .insert(organization_sso_domains)
      .values({ organization_id: first.id, domain: ambiguousDomain });
    await expect(
      db
        .insert(organization_sso_domains)
        .values({ organization_id: second.id, domain: ambiguousDomain })
    ).rejects.toMatchObject({ cause: { code: '23505' } });

    const ambiguousDirectoryId = `directory_ambiguous_${suffix}`;
    getWorkOsOrganization.mockResolvedValue({
      id: workOSOrganizationId,
      externalId: null,
      domains: [{ domain: ambiguousDomain, state: 'verified', verificationStrategy: 'dns' }],
    });

    await expect(
      upsertDirectoryOrganization(ambiguousDirectoryId, {
        workOSOrganizationId,
        name: `Ambiguous Directory Root ${suffix}`,
      })
    ).resolves.toEqual({ id: first.id, created: false });
  });

  test('is idempotent: a replayed event returns the same organization', async () => {
    const first = await seedOrganization();
    const second = await upsertDirectoryOrganization(directoryId, {
      workOSOrganizationId,
      name: `SCIM Org ${suffix}`,
    });

    expect(second.id).toBe(first);
    expect(second.created).toBe(false);
  });

  test('adopts an existing organization that already carries the WorkOS id', async () => {
    // A customer-created organization is adopted rather than duplicated.
    const adopted = await upsertDirectoryOrganization(`directory_other_${suffix}`, {
      workOSOrganizationId,
      name: `Pre-existing ${suffix}`,
    });
    trackOrganization(adopted.id);

    const bound = await upsertDirectoryOrganization(directoryId, {
      workOSOrganizationId,
      name: `Ignored ${suffix}`,
    });

    expect(bound.id).toBe(adopted.id);
    expect(bound.created).toBe(false);
  });

  test.each(['tombstoned', 'parented during adoption', 'rebound'] as const)(
    'refuses activation selected before its organization was %s',
    async state => {
      const adoption = state === 'parented during adoption';
      const originalDirectoryId = adoption ? `directory_original_${suffix}` : directoryId;
      const organizationId = trackOrganization(
        (
          await upsertDirectoryOrganization(originalDirectoryId, {
            workOSOrganizationId,
            name: `Activation root ${suffix}`,
          })
        ).id
      );
      const newParentId = adoption ? trackOrganization(randomUUID()) : null;
      if (newParentId) {
        await db.insert(organizations).values({ id: newParentId, name: `Parent ${suffix}` });
      }
      const reboundDirectoryId = `directory_rebound_${suffix}`;
      const domain = `stale-activation-${suffix}.test`;

      let pending: Promise<Response> | undefined;
      try {
        await db.transaction(async tx => {
          await tx
            .select()
            .from(organizations)
            .where(eq(organizations.id, organizationId))
            .for('update');
          pending = putOrganization(
            directoryRequest({
              workOSOrganizationId,
              name: 'Activation',
              capturedDomains: [domain],
            }),
            { params: Promise.resolve({ directoryId }) }
          );
          void pending.catch(() => undefined);
          await blockedBackend(await backendPid(tx));

          if (state === 'tombstoned') {
            await markOrganizationAsDeleted(organizationId, tx);
          } else {
            await tx
              .update(organizations)
              .set(
                newParentId
                  ? { parent_organization_id: newParentId }
                  : { directory_id: reboundDirectoryId }
              )
              .where(eq(organizations.id, organizationId));
          }
        });
        await expectMissingDirectory(await pending);
      } finally {
        await pending?.catch(() => undefined);
      }

      const [row] = await db
        .select()
        .from(organizations)
        .where(eq(organizations.id, organizationId));
      expect(row.directory_id).toBe(state === 'rebound' ? reboundDirectoryId : originalDirectoryId);
      expect(row.parent_organization_id).toBe(newParentId);
      expect(row.deleted_at !== null).toBe(state === 'tombstoned');
      await expect(readSsoDomains(organizationId)).resolves.toEqual([]);
      await expect(
        db
          .select({ id: organization_audit_logs.id })
          .from(organization_audit_logs)
          .where(eq(organization_audit_logs.organization_id, organizationId))
      ).resolves.toEqual([]);
    }
  );

  test('does not adopt an organization whose binding WorkOS maps to another one', async () => {
    const stale = await createOrganization(`Stale binding ${suffix}`, null);
    trackOrganization(stale.id);
    await db
      .update(organizations)
      .set({ external_org_id: workOSOrganizationId })
      .where(eq(organizations.id, stale.id));
    const named = await createOrganization(`WorkOS named ${suffix}`, null);
    trackOrganization(named.id);
    getWorkOsOrganization.mockResolvedValue({ id: workOSOrganizationId, externalId: named.id });

    const failure = await upsertDirectoryOrganization(directoryId, {
      workOSOrganizationId,
      name: `Directory ${suffix}`,
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(DirectorySyncConflictError);
    expect((failure as DirectorySyncConflictError).code).toBe(
      'directory_organization_binding_conflict'
    );
    const [row] = await db
      .select({ directory_id: organizations.directory_id })
      .from(organizations)
      .where(eq(organizations.id, stale.id));
    expect(row.directory_id).toBeNull();
    await expect(
      db
        .select({ id: organizations.id })
        .from(organizations)
        .where(eq(organizations.directory_id, directoryId))
    ).resolves.toEqual([]);
  });

  test('does not adopt an organization whose binding WorkOS does not have', async () => {
    const stale = await createOrganization(`Missing binding ${suffix}`, null);
    trackOrganization(stale.id);
    await db
      .update(organizations)
      .set({ external_org_id: workOSOrganizationId })
      .where(eq(organizations.id, stale.id));

    const failure = await upsertDirectoryOrganization(directoryId, {
      workOSOrganizationId,
      name: `Directory ${suffix}`,
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(DirectorySyncConflictError);
    expect((failure as DirectorySyncConflictError).code).toBe(
      'directory_organization_binding_conflict'
    );
    const [row] = await db
      .select({ directory_id: organizations.directory_id })
      .from(organizations)
      .where(eq(organizations.id, stale.id));
    expect(row.directory_id).toBeNull();
  });

  test('captures the verified event domain as the SSO domain, and re-audits nothing on replay', async () => {
    const domain = `integrator-${suffix}.okta.com`;
    getWorkOsOrganization.mockResolvedValue({
      id: workOSOrganizationId,
      externalId: null,
      domains: [{ domain, state: 'verified', verificationStrategy: 'dns' }],
    });
    const upsert = async () =>
      upsertDirectoryOrganization(directoryId, {
        workOSOrganizationId,
        name: `SCIM Org ${suffix}`,
        capturedDomains: [domain],
      });

    const organizationId = trackOrganization((await upsert()).id);

    await expect(readSsoDomains(organizationId)).resolves.toEqual([domain]);

    // A human capture writes this action; directory sync writes it with a null
    // actor, which is how a system-initiated organization change is recorded.
    const audits = await db
      .select({ action: organization_audit_logs.action, actorId: organization_audit_logs.actor_id })
      .from(organization_audit_logs)
      .where(eq(organization_audit_logs.organization_id, organizationId));
    expect(audits).toEqual([{ action: 'organization.sso.set_domain', actorId: null }]);

    // The set is skipped when it would not change the row, so replaying the
    // event does not append a second audit row.
    await upsert();
    const auditsAfterReplay = await db
      .select({ id: organization_audit_logs.id })
      .from(organization_audit_logs)
      .where(eq(organization_audit_logs.organization_id, organizationId));
    expect(auditsAfterReplay).toHaveLength(1);
  });

  test('canonicalizes an IDN verified domain when capturing SSO authority', async () => {
    const rawDomain = `idn-${suffix}-münchen.example`;
    const canonicalDomain = normalizeSsoDomain(rawDomain);
    if (canonicalDomain === null) throw new Error('expected canonical IDN domain');
    getWorkOsOrganization.mockResolvedValue({
      id: workOSOrganizationId,
      externalId: null,
      domains: [{ domain: rawDomain, state: 'verified', verificationStrategy: 'dns' }],
    });

    const organizationId = trackOrganization(
      (
        await upsertDirectoryOrganization(directoryId, {
          workOSOrganizationId,
          name: `IDN Capture Org ${suffix}`,
          capturedDomains: [rawDomain],
        })
      ).id
    );

    await expect(readSsoDomains(organizationId)).resolves.toEqual([canonicalDomain]);
  });

  test('does not capture unverified domains from dsync.activated as SSO authority', async () => {
    const pendingDomain = `pending-${suffix}.test`;
    const failedDomain = `failed-${suffix}.test`;
    const unlistedDomain = `unlisted-${suffix}.test`;
    getWorkOsOrganization.mockResolvedValue({
      id: workOSOrganizationId,
      externalId: null,
      domains: [
        { domain: pendingDomain, state: 'pending', verificationStrategy: 'dns' },
        { domain: failedDomain, state: 'failed', verificationStrategy: 'dns' },
      ],
    });

    const organizationId = trackOrganization(
      (
        await upsertDirectoryOrganization(directoryId, {
          workOSOrganizationId,
          name: `Unverified Org ${suffix}`,
          capturedDomains: [pendingDomain, failedDomain, unlistedDomain],
        })
      ).id
    );

    await expect(readSsoDomains(organizationId)).resolves.toEqual([]);
    await expect(
      db
        .select({ id: organization_audit_logs.id })
        .from(organization_audit_logs)
        .where(eq(organization_audit_logs.organization_id, organizationId))
    ).resolves.toEqual([]);

    // Because none of the unverified domains became SSO authority, a user bind
    // on those domains cannot bypass `assertDirectoryOwnsEmailDomain`.
    await expect(
      upsertDirectoryUser(externalId, {
        directoryId,
        email: `victim@${pendingDomain}`,
        firstName: 'Unverified',
        lastName: 'User',
      })
    ).rejects.toMatchObject({ code: 'domain_not_captured' });
  });

  test('skips unverified candidates and captures the first verified unclaimed domain', async () => {
    const pendingDomain = `pending-${suffix}.test`;
    const failedDomain = `failed-${suffix}.test`;
    const verifiedDomain = `verified-${suffix}.test`;
    getWorkOsOrganization.mockResolvedValue({
      id: workOSOrganizationId,
      externalId: null,
      domains: [
        { domain: pendingDomain, state: 'pending', verificationStrategy: 'dns' },
        { domain: failedDomain, state: 'failed', verificationStrategy: 'dns' },
        { domain: verifiedDomain.toUpperCase(), state: 'verified', verificationStrategy: 'manual' },
      ],
    });

    const organizationId = trackOrganization(
      (
        await upsertDirectoryOrganization(directoryId, {
          workOSOrganizationId,
          name: `Mixed Domains Org ${suffix}`,
          capturedDomains: [pendingDomain, failedDomain, verifiedDomain],
        })
      ).id
    );

    await expect(readSsoDomains(organizationId)).resolves.toEqual([verifiedDomain]);
  });

  test('verifies domains through WorkOS before capturing on a re-activation of a bound organization', async () => {
    const domain = `late-verified-${suffix}.test`;
    const organizationId = await seedOrganization();

    // First re-activation: WorkOS reports no verified domains -> nothing captured.
    verifiedDomains.listVerifiedDomains.mockResolvedValueOnce([]);
    await upsertDirectoryOrganization(directoryId, {
      workOSOrganizationId,
      name: `SCIM Org ${suffix}`,
      capturedDomains: [domain],
    });
    await expect(readSsoDomains(organizationId)).resolves.toEqual([]);

    // Second re-activation after WorkOS verifies the domain -> captured.
    verifiedDomains.listVerifiedDomains.mockResolvedValueOnce([domain]);
    await upsertDirectoryOrganization(directoryId, {
      workOSOrganizationId,
      name: `SCIM Org ${suffix}`,
      capturedDomains: [domain],
    });
    await expect(readSsoDomains(organizationId)).resolves.toEqual([domain]);
  });

  test('preserves already-stored organization_sso_domains rows on replay without consulting WorkOS', async () => {
    const existingDomain = `stored-${suffix}.test`;
    const organizationId = await seedOrganizationWithDomain(existingDomain);
    verifiedDomains.listVerifiedDomains.mockClear();

    await upsertDirectoryOrganization(directoryId, {
      workOSOrganizationId,
      name: `SCIM Org ${suffix}`,
      capturedDomains: [`new-${suffix}.test`],
    });

    await expect(readSsoDomains(organizationId)).resolves.toEqual([existingDomain]);
    expect(verifiedDomains.listVerifiedDomains).not.toHaveBeenCalled();
  });

  test('leaves the SSO domain alone when another organization already holds it', async () => {
    const domain = `contested-${suffix}.test`;
    getWorkOsOrganization.mockImplementation(async (id: string) => ({
      id,
      externalId: null,
      domains: [{ domain, state: 'verified', verificationStrategy: 'dns' }],
    }));
    const incumbent = trackOrganization(
      (
        await upsertDirectoryOrganization(`directory_incumbent_${suffix}`, {
          workOSOrganizationId: `org_incumbent_${suffix}`,
          name: `Incumbent ${suffix}`,
          capturedDomains: [domain],
        })
      ).id
    );

    // Two authorities claiming one domain fails closed for both
    // (Policy Resolution rule 6), so the second claim must not land.
    const challenger = trackOrganization(
      (
        await upsertDirectoryOrganization(directoryId, {
          workOSOrganizationId,
          name: `Challenger ${suffix}`,
          capturedDomains: [domain],
        })
      ).id
    );

    await expect(readSsoDomains(incumbent)).resolves.toEqual([domain]);
    await expect(readSsoDomains(challenger)).resolves.toEqual([]);
  });

  test('an event without domains does not clear a captured domain', async () => {
    const domain = `kept-${suffix}.test`;
    getWorkOsOrganization.mockResolvedValue({
      id: workOSOrganizationId,
      externalId: null,
      domains: [{ domain, state: 'verified', verificationStrategy: 'dns' }],
    });
    const organizationId = trackOrganization(
      (
        await upsertDirectoryOrganization(directoryId, {
          workOSOrganizationId,
          name: `SCIM Org ${suffix}`,
          capturedDomains: [domain],
        })
      ).id
    );

    // `dsync.deleted` omits `domains`, and releasing an SSO domain is a
    // deliberate administrative action rather than a sync side effect.
    await upsertDirectoryOrganization(directoryId, {
      workOSOrganizationId,
      name: `SCIM Org ${suffix}`,
    });

    await expect(readSsoDomains(organizationId)).resolves.toEqual([domain]);
  });

  test('replays an unchanged binding while its domain key is locked', async () => {
    const domain = `unchanged-${suffix}.test`;
    const id = await seedOrganizationWithDomain(domain);
    let replay: Promise<unknown> | undefined;
    try {
      await db.transaction(async tx => {
        await lockSsoDomainAuthorities(tx, [domain]);
        replay = upsertDirectoryOrganization(directoryId, {
          workOSOrganizationId,
          name: `SCIM Org ${suffix}`,
          capturedDomains: [domain],
        });
        const blocker = await backendPid(tx);
        const result = await Promise.race([
          replay,
          blockedBackend(blocker).then(
            () => 'blocked',
            () => 'not observed'
          ),
        ]);
        expect(result).toEqual({ id, created: false });
      });
    } finally {
      await replay;
    }
  });

  test('a reordered or extended domain list does not move a captured domain', async () => {
    const primary = `acme-${suffix}.test`;
    const secondary = `subsidiary-${suffix}.test`;
    getWorkOsOrganization.mockResolvedValue({
      id: workOSOrganizationId,
      externalId: null,
      domains: [
        { domain: primary, state: 'verified', verificationStrategy: 'dns' },
        { domain: secondary, state: 'verified', verificationStrategy: 'dns' },
      ],
    });

    const organizationId = trackOrganization(
      (
        await upsertDirectoryOrganization(directoryId, {
          workOSOrganizationId,
          name: `SCIM Org ${suffix}`,
          capturedDomains: [primary],
        })
      ).id
    );

    // `data.domains[]` promises no order, and the SSO domains decide who must
    // authenticate through SSO and which addresses a takeover may claim, so a
    // later activation listing the domains differently must not shift it.
    await upsertDirectoryOrganization(directoryId, {
      workOSOrganizationId,
      name: `SCIM Org ${suffix}`,
      capturedDomains: [secondary, primary],
    });

    await expect(readSsoDomains(organizationId)).resolves.toEqual([primary]);

    // And a domain the administrator set is never replaced either.
    await db
      .delete(organization_sso_domains)
      .where(eq(organization_sso_domains.organization_id, organizationId));
    await db.insert(organization_sso_domains).values({
      organization_id: organizationId,
      domain: `admin-${suffix}.test`,
    });
    await upsertDirectoryOrganization(directoryId, {
      workOSOrganizationId,
      name: `SCIM Org ${suffix}`,
      capturedDomains: [secondary],
    });

    await expect(readSsoDomains(organizationId)).resolves.toEqual([`admin-${suffix}.test`]);
  });
});

describe('upsertDirectorySubOrganization', () => {
  test('creates a sub-organization under the directory owner', async () => {
    const parentId = await seedOrganization();
    const childId = await seedSubOrganization();

    const [child] = await db.select().from(organizations).where(eq(organizations.id, childId));

    expect(child.parent_organization_id).toBe(parentId);
    expect(child.directory_group_id).toBe(directoryGroupId);
    expect(child.directory_idp_id).toBe(directoryIdpId);
  });

  test('is idempotent and applies a rename on repeat', async () => {
    await seedOrganization();
    const first = await seedSubOrganization();

    const renamed = await upsertDirectorySubOrganization(directoryGroupId, {
      directoryId,
      directoryIdpId,
      name: `kilo-admins-${suffix}`,
    });

    expect(renamed.id).toBe(first);
    expect(renamed.created).toBe(false);
    expect(organizationBilling.syncOrganizationStripeRootMetadata).toHaveBeenCalledWith(first);

    const [child] = await db.select().from(organizations).where(eq(organizations.id, first));
    expect(child.name).toBe(`kilo-admins-${suffix}`);
  });

  test('binds an unbound same-named child instead of creating a duplicate', async () => {
    const parentId = await seedOrganization();
    const name = `kilo-users-${suffix}`;
    const child = await createChildOrganization(name, parentId);
    trackOrganization(child.id);
    organizationBilling.getOrCreateStripeCustomerIdForOrganization.mockClear();

    const bound = await upsertDirectorySubOrganization(directoryGroupId, {
      directoryId,
      directoryIdpId,
      name,
    });

    expect(bound).toEqual({ id: child.id, created: false });
    expect(organizationBilling.getOrCreateStripeCustomerIdForOrganization).not.toHaveBeenCalled();

    const children = await db
      .select()
      .from(organizations)
      .where(eq(organizations.parent_organization_id, parentId));
    expect(children).toHaveLength(1);
    expect(children[0]).toMatchObject({
      id: child.id,
      name,
      parent_organization_id: parentId,
      directory_id: directoryId,
      directory_group_id: directoryGroupId,
      directory_idp_id: directoryIdpId,
    });
    expect(children[0]?.directory_adopted_at).not.toBeNull();
  });

  test('matches a name regardless of case and surrounding whitespace', async () => {
    const parentId = await seedOrganization();
    const child = await createChildOrganization(`  KILO-Users-${suffix}  `, parentId);
    trackOrganization(child.id);

    const bound = await upsertDirectorySubOrganization(directoryGroupId, {
      directoryId,
      directoryIdpId,
      name: `kilo-users-${suffix}`,
    });

    expect(bound).toEqual({ id: child.id, created: false });
  });

  test('refuses two unbound children sharing the group name', async () => {
    const parentId = await seedOrganization();
    const name = `kilo-users-${suffix}`;
    const first = await createChildOrganization(name, parentId);
    const second = await createChildOrganization(` ${name.toUpperCase()} `, parentId);
    trackOrganization(first.id);
    trackOrganization(second.id);

    await expect(
      upsertDirectorySubOrganization(directoryGroupId, {
        directoryId,
        directoryIdpId,
        name,
      })
    ).rejects.toMatchObject({ code: 'sub_organization_name_ambiguous' });

    const children = await db
      .select({
        id: organizations.id,
        groupId: organizations.directory_group_id,
        directoryId: organizations.directory_id,
      })
      .from(organizations)
      .where(eq(organizations.parent_organization_id, parentId));
    expect(children).toHaveLength(2);
    expect(children.every(childRow => childRow.groupId === null)).toBe(true);
    expect(children.every(childRow => childRow.directoryId === null)).toBe(true);
  });

  test('does not adopt a same-named child another group already bound', async () => {
    const parentId = await seedOrganization();
    const name = `kilo-users-${suffix}`;
    const boundChild = await createChildOrganization(name, parentId);
    trackOrganization(boundChild.id);
    await bindDirectorySubOrganization({
      organizationId: boundChild.id,
      directoryId,
      directoryGroupId: `directory_group_other_${suffix}`,
      directoryIdpId: `idp_group_other_${suffix}`,
      expectedParentOrganizationId: parentId,
    });

    const created = await upsertDirectorySubOrganization(directoryGroupId, {
      directoryId,
      directoryIdpId,
      name,
    });
    trackOrganization(created.id);

    expect(created.created).toBe(true);
    expect(created.id).not.toBe(boundChild.id);

    const children = await db
      .select({ id: organizations.id, groupId: organizations.directory_group_id })
      .from(organizations)
      .where(eq(organizations.parent_organization_id, parentId));
    expect(children).toHaveLength(2);
    expect(children.find(child => child.id === boundChild.id)?.groupId).toBe(
      `directory_group_other_${suffix}`
    );
    expect(children.find(child => child.id === created.id)?.groupId).toBe(directoryGroupId);
  });

  test('a group-id match wins over a same-named unbound sibling', async () => {
    const parentId = await seedOrganization();
    const name = `kilo-users-${suffix}`;
    const bound = await seedSubOrganization();
    const sibling = await createChildOrganization(name, parentId);
    trackOrganization(sibling.id);

    const result = await upsertDirectorySubOrganization(directoryGroupId, {
      directoryId,
      directoryIdpId,
      name,
    });

    expect(result).toEqual({ id: bound, created: false });
    const [siblingRow] = await db
      .select()
      .from(organizations)
      .where(eq(organizations.id, sibling.id));
    expect(siblingRow?.directory_group_id).toBeNull();
    expect(siblingRow?.directory_adopted_at).toBeNull();
  });

  test('a group deletion after a name adoption releases the binding and keeps the child', async () => {
    const parentId = await seedOrganization();
    const name = `kilo-users-${suffix}`;
    const child = await createChildOrganization(name, parentId);
    trackOrganization(child.id);
    await upsertDirectorySubOrganization(directoryGroupId, {
      directoryId,
      directoryIdpId,
      name,
    });

    await expect(deleteDirectorySubOrganization(directoryGroupId)).resolves.toEqual({
      id: child.id,
      deleted: true,
    });

    const [row] = await db.select().from(organizations).where(eq(organizations.id, child.id));
    expect(row?.deleted_at).toBeNull();
    expect(row?.directory_id).toBeNull();
    expect(row?.directory_group_id).toBeNull();
    expect(row?.directory_idp_id).toBeNull();
    expect(row?.directory_adopted_at).toBeNull();
    expect(row?.parent_organization_id).toBe(parentId);
  });

  test('rebinds a group under an enrolled directory root', async () => {
    const rootId = await seedOrganizationWithDomain(`enrolled-${suffix}.test`);
    const childId = await seedSubOrganization();
    const previous = process.env;
    process.env = { ...previous };
    enableBrowserSessions();
    try {
      // A version row a previous release wrote for the retired organization stream. Nothing
      // reads it now, so it must not refuse the rebind. Seeding the root above already
      // advanced this row (the directory upsert bumps the organization stream), so the
      // fixture upserts on the `(stream, subject)` key instead of a bare insert.
      await db
        .insert(uts_web_authority_versions)
        .values({
          stream: 'organization',
          subject: rootId,
          source_version: 1,
          hold_required: true,
        })
        .onConflictDoUpdate({
          target: [uts_web_authority_versions.stream, uts_web_authority_versions.subject],
          set: { source_version: 1, hold_required: true },
        });
      const response = await putSubOrganization(
        directoryRequest({
          directoryId,
          directoryIdpId: `idp_rebind_${suffix}`,
          name: 'Moved group',
        }),
        { params: Promise.resolve({ directoryGroupId }) }
      );
      expect(response.status).toBe(200);
      const [child] = await db.select().from(organizations).where(eq(organizations.id, childId));
      expect(child.parent_organization_id).toBe(rootId);
      expect(child.directory_idp_id).toBe(`idp_rebind_${suffix}`);
    } finally {
      process.env = previous;
      await db
        .delete(uts_web_authority_versions)
        .where(eq(uts_web_authority_versions.subject, rootId));
    }
  });

  test('advanceOrganizationAuthorityVersion canonicalizes onto one lowercase row', async () => {
    const canonical = 'abcdef01-2345-4678-9abc-def012345678';
    try {
      const first = await db.transaction(tx =>
        advanceOrganizationAuthorityVersion(tx, `  ${canonical.toUpperCase()}  `)
      );
      const second = await db.transaction(tx => advanceOrganizationAuthorityVersion(tx, canonical));
      // One row: the second advance bumps the row the padded uppercase advance created.
      expect(second).toBeGreaterThan(first);
      const rows = await db
        .select({ subject: uts_web_authority_versions.subject })
        .from(uts_web_authority_versions)
        .where(
          and(
            eq(uts_web_authority_versions.stream, 'organization'),
            eq(uts_web_authority_versions.subject, canonical)
          )
        );
      expect(rows).toEqual([{ subject: canonical }]);
      const upperRows = await db
        .select({ subject: uts_web_authority_versions.subject })
        .from(uts_web_authority_versions)
        .where(eq(uts_web_authority_versions.subject, canonical.toUpperCase()));
      expect(upperRows).toEqual([]);
      await expect(
        db.transaction(tx => advanceOrganizationAuthorityVersion(tx, '   '))
      ).rejects.toThrow();
      await expect(
        db.transaction(tx => advanceOrganizationAuthorityVersion(tx, 'not-a-uuid'))
      ).rejects.toThrow();
    } finally {
      await db
        .delete(uts_web_authority_versions)
        .where(eq(uts_web_authority_versions.subject, canonical));
    }
  });

  test('rebinding to a new directory root copies its profile and repairs a stale child copy', async () => {
    const parentId = await seedOrganization();
    const child = await createChildOrganization(`Rebound Child ${suffix}`, parentId);
    trackOrganization(child.id);
    const newRootId = trackOrganization(randomUUID());
    const newDirectoryId = `directory_root_${suffix}`;
    await db.insert(organizations).values({
      id: newRootId,
      name: `New Root ${suffix}`,
      require_seats: false,
      directory_id: newDirectoryId,
      anthropic_user_profile_id: 'uprof_new_root',
    });
    await db
      .update(organizations)
      .set({ anthropic_user_profile_id: 'uprof_old_root' })
      .where(eq(organizations.id, parentId));
    await db
      .update(organizations)
      .set({ anthropic_user_profile_id: 'uprof_old_root' })
      .where(eq(organizations.id, child.id));

    await expect(
      bindDirectorySubOrganization({
        organizationId: child.id,
        directoryId: newDirectoryId,
        directoryGroupId,
        directoryIdpId,
        expectedParentOrganizationId: parentId,
      })
    ).resolves.toEqual({
      updated: true,
      leftFamily: { organizationId: child.id, previousRootOrganizationId: parentId },
    });
    const [moved] = await db
      .select({
        parent_organization_id: organizations.parent_organization_id,
        anthropic_user_profile_id: organizations.anthropic_user_profile_id,
      })
      .from(organizations)
      .where(eq(organizations.id, child.id));
    expect(moved).toEqual({
      parent_organization_id: newRootId,
      anthropic_user_profile_id: 'uprof_new_root',
    });

    await db
      .update(organizations)
      .set({ anthropic_user_profile_id: 'uprof_stale' })
      .where(eq(organizations.id, child.id));
    await expect(
      bindDirectorySubOrganization({
        organizationId: child.id,
        directoryId: newDirectoryId,
        directoryGroupId,
        directoryIdpId,
        expectedParentOrganizationId: newRootId,
      })
    ).resolves.toEqual({ updated: true, leftFamily: null });
    const [repaired] = await db
      .select({ anthropic_user_profile_id: organizations.anthropic_user_profile_id })
      .from(organizations)
      .where(eq(organizations.id, child.id));
    expect(repaired?.anthropic_user_profile_id).toBe('uprof_new_root');
  });

  test('rebinding to a new directory root advances the locked hierarchy versions', async () => {
    const parentId = await seedOrganization();
    const child = await createChildOrganization(`Rebound Child ${suffix}`, parentId);
    trackOrganization(child.id);
    const newRootId = trackOrganization(randomUUID());
    const newDirectoryId = `directory_root_${suffix}`;
    await db.insert(organizations).values({
      id: newRootId,
      name: `New Root ${suffix}`,
      require_seats: false,
      directory_id: newDirectoryId,
    });
    const seededVersions = [
      [parentId, 111_000],
      [child.id, 222_000],
      [newRootId, 333_000],
    ] as const;
    try {
      for (const [subject, source_version] of seededVersions) {
        await db
          .insert(uts_web_authority_versions)
          .values({ stream: 'organization', subject, source_version })
          .onConflictDoUpdate({
            target: [uts_web_authority_versions.stream, uts_web_authority_versions.subject],
            set: { source_version },
          });
      }

      await expect(
        bindDirectorySubOrganization({
          organizationId: child.id,
          directoryId: newDirectoryId,
          directoryGroupId,
          directoryIdpId,
          expectedParentOrganizationId: parentId,
        })
      ).resolves.toEqual({
        updated: true,
        leftFamily: { organizationId: child.id, previousRootOrganizationId: parentId },
      });

      const [moved] = await db
        .select({ parent_organization_id: organizations.parent_organization_id })
        .from(organizations)
        .where(eq(organizations.id, child.id));
      expect(moved.parent_organization_id).toBe(newRootId);

      const rows = await db
        .select({
          subject: uts_web_authority_versions.subject,
          source_version: uts_web_authority_versions.source_version,
        })
        .from(uts_web_authority_versions)
        .where(
          and(
            eq(uts_web_authority_versions.stream, 'organization'),
            inArray(
              uts_web_authority_versions.subject,
              seededVersions.map(([subject]) => subject)
            )
          )
        );
      const bySubject = new Map(rows.map(row => [row.subject, row.source_version]));
      for (const [subject, source_version] of seededVersions) {
        expect(bySubject.get(subject)).toBeGreaterThan(source_version);
      }
    } finally {
      await db.delete(uts_web_authority_versions).where(
        inArray(
          uts_web_authority_versions.subject,
          seededVersions.map(([subject]) => subject)
        )
      );
    }
  });

  test('keeps assignments when a group update leaves the parent unchanged', async () => {
    await seedOrganization();
    const childId = await seedSubOrganization();
    const [installation] = await db
      .insert(github_app_installations)
      .values({
        github_app_type: 'standard',
        installation_id: `9${Date.now()}`,
        lifecycle_state: 'active',
      })
      .returning({ id: github_app_installations.id });
    if (!installation) throw new Error('Expected an installation');
    await db.insert(github_review_repository_assignments).values({
      github_installation_id: installation.id,
      repository_id: 501,
      organization_id: childId,
      created_by: 'test-user',
    });

    await upsertDirectorySubOrganization(directoryGroupId, {
      directoryId,
      directoryIdpId,
      name: `renamed-${suffix}`,
    });

    await expect(
      db
        .select({ id: github_review_repository_assignments.id })
        .from(github_review_repository_assignments)
        .where(eq(github_review_repository_assignments.organization_id, childId))
    ).resolves.toHaveLength(1);
  });

  test('rejects a group whose directory has no organization', async () => {
    await expect(
      upsertDirectorySubOrganization(directoryGroupId, {
        directoryId: `directory_absent_${suffix}`,
        directoryIdpId,
        name: `orphan-${suffix}`,
      })
    ).rejects.toThrow(DirectorySyncConflictError);
  });

  test('a first group queued behind disconnect returns a retryable conflict without billing', async () => {
    const domain = `disconnect-before-group-${suffix}.test`;
    const rootId = await seedOrganizationWithDomain(domain);
    const name = `Group not created ${suffix}`;
    let disconnect: Promise<DirectorySyncDeleteResult> | undefined;
    let pending: Promise<Response> | undefined;
    try {
      await db.transaction(async tx => {
        await lockSsoDomainAuthorities(tx, [domain]);
        disconnect = deleteDirectoryOrganization(directoryId);
        void disconnect.catch(() => undefined);
        const disconnectPid = await blockedBackend(await backendPid(tx));

        pending = putSubOrganization(directoryRequest({ directoryId, directoryIdpId, name }), {
          params: Promise.resolve({ directoryGroupId }),
        });
        void pending.catch(() => undefined);
        await blockedBackend(disconnectPid);
      });

      await expect(disconnect).resolves.toEqual({ id: rootId, deleted: true });
      await expectMissingDirectory(await pending);
    } finally {
      await Promise.allSettled([disconnect, pending]);
    }

    await expect(
      db
        .select({ id: organizations.id })
        .from(organizations)
        .where(eq(organizations.parent_organization_id, rootId))
    ).resolves.toEqual([]);
    expect(organizationBilling.getOrCreateStripeCustomerIdForOrganization).not.toHaveBeenCalled();
  });

  test('refuses to nest a group under a sub-organization', async () => {
    // The hierarchy is one level deep.
    await seedOrganization();
    const childId = await seedSubOrganization();
    await db
      .update(organizations)
      .set({ directory_id: `directory_nested_${suffix}` })
      .where(eq(organizations.id, childId));

    await expect(
      upsertDirectorySubOrganization(`directory_group_nested_${suffix}`, {
        directoryId: `directory_nested_${suffix}`,
        directoryIdpId: `idp_nested_${suffix}`,
        name: `too-deep-${suffix}`,
      })
    ).rejects.toThrow(DirectorySyncConflictError);
  });

  test('resolves the directory owner even when a group row sorts ahead of it', async () => {
    const parentId = await seedOrganization();
    await seedSubOrganization();

    // A sub-organization inherits its parent's `directory_id`, so the directory
    // matches two live rows. Rewriting the parent's tuple moves it behind the
    // child in a sequential scan, which is enough to resolve the wrong row when
    // the lookup does not require an unparented one.
    await db
      .update(organizations)
      .set({ company_domain: `example-${suffix}.test` })
      .where(eq(organizations.id, parentId));

    const sibling = await upsertDirectorySubOrganization(`directory_group_b_${suffix}`, {
      directoryId,
      directoryIdpId: `idp_group_b_${suffix}`,
      name: `kilo-admins-${suffix}`,
    });
    trackOrganization(sibling.id);

    const [row] = await db.select().from(organizations).where(eq(organizations.id, sibling.id));
    expect(row.parent_organization_id).toBe(parentId);

    // The same ambiguity would make a replayed `dsync.activated` adopt a group.
    const replay = await upsertDirectoryOrganization(directoryId, {
      workOSOrganizationId,
      name: `SCIM Org ${suffix}`,
    });
    expect(replay).toEqual({ id: parentId, created: false });
  });

  test('a Stripe failure leaves no unbound child for a retry to duplicate', async () => {
    const parentId = await seedOrganization();

    // The real failure: `createChildOrganization` commits the row in its own
    // transaction and provisions the Stripe customer after it. Binding the
    // group in a later statement left a live child carrying no
    // `directory_group_id` whenever that provisioning failed — invisible to the
    // group lookup, so every retry added another.
    organizationBilling.getOrCreateStripeCustomerIdForOrganization.mockRejectedValueOnce(
      new Error('stripe is down')
    );

    await expect(
      upsertDirectorySubOrganization(directoryGroupId, {
        directoryId,
        directoryIdpId,
        name: `kilo-users-${suffix}`,
      })
    ).rejects.toThrow('stripe is down');

    const retried = await upsertDirectorySubOrganization(directoryGroupId, {
      directoryId,
      directoryIdpId,
      name: `kilo-users-${suffix}`,
    });
    trackOrganization(retried.id);

    // The row is either absent or fully bound, so the retry resolves exactly
    // one group under the parent.
    const children = await db
      .select({ id: organizations.id, groupId: organizations.directory_group_id })
      .from(organizations)
      .where(
        and(eq(organizations.parent_organization_id, parentId), isNull(organizations.deleted_at))
      );
    expect(children).toHaveLength(1);
    expect(children[0].groupId).toBe(directoryGroupId);
  });
});

describe('upsertDirectoryUser', () => {
  test('creates a user bound to the directory user', async () => {
    // A first bind is subject to the same captured-domain gate as a takeover
    // (rule 13), so the organization seeds with the fixture address's domain.
    await seedOrganizationWithDomain('example.test');

    const userId = await seedUser();

    const [row] = await db.select().from(kilocode_users).where(eq(kilocode_users.id, userId));

    expect(row.external_id).toBe(externalId);
    expect(row.google_user_email).toBe(email);
    expect(row.google_user_name).toBe('Bob Bobert');
    // `createOrUpdateUser` owns this, so a directory user is billable like any
    // other account rather than carrying a placeholder.
    expect(row.stripe_customer_id).toBeTruthy();
    // A brand-new account has no other sign-in method for the link to replace,
    // and no owner yet to warn, so provisioning sends no security notice.
    expect(await securityNoticeKeys(userId)).toEqual([]);
  });

  test('creates a user at a second domain the organization verified', async () => {
    // The enterprise runs several mail domains through one directory. An
    // organization may claim several of them as SSO domains, and a verified
    // domain is the organization proving it owns the others.
    //
    // `upsertDirectoryUser` is called directly rather than through
    // `seedUser()`: that helper captures the fixture address's own domain as
    // an SSO domain, which satisfies the gate on its no-network fast path and
    // leaves the verified-domain lookup unreached.
    await seedOrganizationWithDomain(`primary-${suffix}.test`);
    verifiedDomains.listVerifiedDomains.mockResolvedValueOnce(['example.test']);

    const created = await upsertDirectoryUser(externalId, {
      directoryId,
      email,
      firstName: 'Bob',
      lastName: 'Bobert',
    });
    createdUserIds.push(created.id);

    const [row] = await db.select().from(kilocode_users).where(eq(kilocode_users.id, created.id));
    expect(row.external_id).toBe(externalId);
    expect(row.google_user_email).toBe(email);
    // The lookup is what authorized this bind, so it must have happened.
    expect(verifiedDomains.listVerifiedDomains).toHaveBeenCalledWith(workOSOrganizationId);
  });

  test('creates a user when the organization records a legacy IDN SSO domain', async () => {
    const rawDomain = `idn-bind-${suffix}-münchen.example`;
    await seedOrganizationWithDomain(rawDomain);
    const idnEmail = `idn-user-${suffix}@${rawDomain}`;

    const created = await upsertDirectoryUser(externalId, {
      directoryId,
      email: idnEmail,
      firstName: 'Ida',
      lastName: 'Nster',
    });
    createdUserIds.push(created.id);

    const [row] = await db.select().from(kilocode_users).where(eq(kilocode_users.id, created.id));
    expect(row.external_id).toBe(externalId);
    expect(row.google_user_email).toBe(idnEmail);
  });

  test('creates a user at a verified domain when the organization has no SSO domain', async () => {
    // No SSO domains, so the Effective SSO policy is `not_required`.
    // Verification is itself the proof of ownership and does not depend on
    // which domain is the SSO authority, so the bind is allowed — rule 13.
    await seedOrganization();
    verifiedDomains.listVerifiedDomains.mockResolvedValueOnce(['example.test']);

    const created = await upsertDirectoryUser(externalId, {
      directoryId,
      email,
      firstName: 'Bob',
      lastName: 'Bobert',
    });
    createdUserIds.push(created.id);

    const [row] = await db.select().from(kilocode_users).where(eq(kilocode_users.id, created.id));
    expect(row.external_id).toBe(externalId);
    expect(verifiedDomains.listVerifiedDomains).toHaveBeenCalledWith(workOSOrganizationId);
  });

  test('parks rather than retries when the organization carries no WorkOS id', async () => {
    // The organization is already bound to the directory, and the activation
    // upsert returns an already-bound owner without repairing a missing
    // `external_org_id`, so no later event supplies one. Reporting this as
    // `directory_not_found` would make the Worker hold the one shared cursor
    // for its full conflict budget before parking.
    const organizationId = await seedOrganization();
    await db
      .update(organizations)
      .set({ external_org_id: null })
      .where(eq(organizations.id, organizationId));

    const failure = await upsertDirectoryUser(externalId, {
      directoryId,
      email,
      firstName: 'Bob',
      lastName: 'Bobert',
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(DirectorySyncConflictError);
    // Terminal, so the event parks at once and an operator sees the reason.
    expect((failure as DirectorySyncConflictError).code).toBe('domain_not_captured');
    expect(failure instanceof Error ? failure.message : '').toContain('no WorkOS organization id');
    // And WorkOS was never asked, since there is nothing to ask about.
    expect(verifiedDomains.listVerifiedDomains).not.toHaveBeenCalled();
  });

  test('holds rather than refuses when WorkOS cannot be reached', async () => {
    await seedOrganizationWithDomain(`primary-${suffix}.test`);
    verifiedDomains.listVerifiedDomains.mockRejectedValueOnce(
      new verifiedDomains.VerifiedDomainLookupError('WorkOS unavailable')
    );

    const failure = await upsertDirectoryUser(externalId, {
      directoryId,
      email,
      firstName: 'Bob',
      lastName: 'Bobert',
    }).catch((error: unknown) => error);

    // Deliberately *not* a conflict: a conflict is terminal for this code and
    // would park the event, discarding a bind that may well be valid. An
    // unreachable WorkOS has to answer 500 so the Worker holds its cursor.
    expect(failure).not.toBeInstanceOf(DirectorySyncConflictError);
    // The exact class, not merely `Error`: a bare `instanceof Error` also
    // accepts the TypeError thrown when the module mock omits an error class
    // the gate branches on, which would leave this assertion green while
    // exercising none of the classification it describes.
    expect(failure).toBeInstanceOf(verifiedDomains.VerifiedDomainLookupError);
    expect(failure instanceof Error ? failure.message : '').toContain('WorkOS unavailable');
  });

  test('parks when the WorkOS organization no longer exists', async () => {
    await seedOrganizationWithDomain(`primary-${suffix}.test`);
    verifiedDomains.listVerifiedDomains.mockRejectedValueOnce(
      new verifiedDomains.VerifiedDomainOwnerMissingError('org gone')
    );

    const failure = await upsertDirectoryUser(externalId, {
      directoryId,
      email,
      firstName: 'Bob',
      lastName: 'Bobert',
    }).catch((error: unknown) => error);

    // The other half of hold-versus-park: a 404 is a completed answer, so it
    // refuses terminally and the event parks rather than holding the one
    // shared cursor for every other directory.
    expect(failure).toBeInstanceOf(DirectorySyncConflictError);
    expect((failure as DirectorySyncConflictError).code).toBe('domain_not_captured');
    expect(failure instanceof Error ? failure.message : '').toContain('no longer exists');

    const rows = await db
      .select({ id: kilocode_users.id })
      .from(kilocode_users)
      .where(eq(kilocode_users.external_id, externalId));
    expect(rows).toEqual([]);
  });

  test('refuses to create a user at a domain the organization never captured', async () => {
    await seedOrganizationWithDomain(`captured-${suffix}.test`);

    // The account's own customer is minted by `createStripeCustomer` inside
    // `createOrUpdateUser`. Cleared here, after seeding, so the assertions below
    // see exactly the calls this refused upsert made — none.
    const stripeClient = jest.requireMock<{
      createStripeCustomer: jest.Mock;
      deleteStripeCustomer: jest.Mock;
    }>('@kilocode/web-shared/lib/stripe-client');
    stripeClient.createStripeCustomer.mockClear();
    stripeClient.deleteStripeCustomer.mockClear();

    const foreignEmail = `newcomer-${suffix}@unrelated-${suffix}.test`;

    await expect(
      upsertDirectoryUser(externalId, {
        directoryId,
        email: foreignEmail,
        firstName: 'New',
        lastName: 'Comer',
      })
    ).rejects.toThrow(DirectorySyncConflictError);

    // The refusal precedes provisioning, so no account was minted for the
    // address — and none carries the directory binding.
    const users = await db
      .select({ id: kilocode_users.id })
      .from(kilocode_users)
      .where(eq(kilocode_users.external_id, externalId));
    expect(users).toEqual([]);

    const byAddress = await db
      .select({ id: kilocode_users.id })
      .from(kilocode_users)
      .where(eq(kilocode_users.normalized_email, foreignEmail));
    expect(byAddress).toEqual([]);

    // No Stripe customer was settled for a user who was never created.
    expect(stripeClient.createStripeCustomer).not.toHaveBeenCalled();
    expect(stripeClient.deleteStripeCustomer).not.toHaveBeenCalled();

    // A retry of this same event fails identically: the directory is bound and
    // its captured domain is resolved, so the refusal is a policy answer rather
    // than the missing dependency a later event would satisfy. The reason names
    // the domain mismatch, not an absent organization.
    const retryError = await upsertDirectoryUser(externalId, {
      directoryId,
      email: foreignEmail,
      firstName: 'New',
      lastName: 'Comer',
    }).catch((error: unknown) => error);
    expect(retryError).toBeInstanceOf(DirectorySyncConflictError);
    // Names why it was refused, never the address.
    expect(retryError instanceof Error ? retryError.message : '').toContain('no verified domain');
  });

  test('is idempotent: a replayed event returns the same user', async () => {
    const first = await seedUser();
    const second = await upsertDirectoryUser(externalId, {
      directoryId,
      email,
      firstName: 'Bob',
      lastName: 'Bobert',
    });

    expect(second.id).toBe(first);
    expect(second.created).toBe(false);
  });

  test('keeps an address collision reported by provisioning retryable', async () => {
    await seedOrganizationWithDomain('example.test');
    const createOrUpdateUserMock = jest.mocked(createOrUpdateUser);
    createOrUpdateUserMock.mockResolvedValueOnce({
      success: false,
      error: 'EMAIL-ALREADY-USED',
    });

    const failure = await upsertDirectoryUser(externalId, {
      directoryId,
      email: `race-${suffix}@example.test`,
      firstName: 'Race',
      lastName: 'Person',
    }).catch((error: unknown) => error);

    expect(createOrUpdateUserMock).toHaveBeenCalledTimes(1);
    expect(failure).toBeInstanceOf(DirectorySyncConflictError);
    expect((failure as DirectorySyncConflictError).code).toBe('user_provisioning_failed');
  });

  test('reports a permanent provisioning refusal with its terminal code', async () => {
    await seedOrganizationWithDomain('example.test');
    const createOrUpdateUserMock = jest.mocked(createOrUpdateUser);
    createOrUpdateUserMock.mockResolvedValueOnce({ success: false, error: 'BLOCKED' });

    const failure = await upsertDirectoryUser(externalId, {
      directoryId,
      email: `refused-${suffix}@example.test`,
      firstName: 'Refused',
      lastName: 'Person',
    }).catch((error: unknown) => error);

    expect(createOrUpdateUserMock).toHaveBeenCalledTimes(1);
    expect(failure).toBeInstanceOf(DirectorySyncConflictError);
    expect((failure as DirectorySyncConflictError).code).toBe('user_provisioning_refused');
  });

  test.each(['SIGNUP-UNAVAILABLE', 'SIGNUP-RATE-LIMITED'] as const)(
    'holds provisioning when the provider answers %s',
    async code => {
      await seedOrganizationWithDomain('example.test');
      const createOrUpdateUserMock = jest.mocked(createOrUpdateUser);
      createOrUpdateUserMock.mockResolvedValueOnce({ success: false, error: code });

      const failure = await upsertDirectoryUser(externalId, {
        directoryId,
        email: `unavailable-${suffix}@example.test`,
        firstName: 'Unavailable',
        lastName: 'Person',
      }).catch((error: unknown) => error);

      expect(createOrUpdateUserMock).toHaveBeenCalledTimes(1);
      expect(failure).not.toBeInstanceOf(DirectorySyncConflictError);
      expect(failure).toBeInstanceOf(DirectoryUserProvisioningUnavailableError);
    }
  );

  test('takes over an existing account when the organization captured its domain', async () => {
    const organizationId = await seedOrganization();
    const domain = `captured-${suffix}.test`;
    await db.insert(organization_sso_domains).values({
      organization_id: organizationId,
      domain,
    });

    // A personal account on the captured domain, holding a non-SSO login and a
    // live browser session.
    const capturedEmail = `holder-${suffix}@${domain}`;
    const priorHolder = await createOrUpdateUser(
      {
        google_user_email: capturedEmail,
        google_user_name: 'Prior Holder',
        google_user_image_url: '',
        hosted_domain: null,
        provider: 'google',
        provider_account_id: `google_${suffix}`,
      },
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { skipSignupAdmission: true }
    );
    if (!priorHolder.success) throw new Error(`setup failed: ${priorHolder.error}`);
    createdUserIds.push(priorHolder.user.id);

    const taken = await upsertDirectoryUser(externalId, {
      directoryId,
      email: capturedEmail,
      firstName: 'Prior',
      lastName: 'Holder',
    });

    // The same account, not a second one: the address is unique per account.
    expect(taken.id).toBe(priorHolder.user.id);

    const [row] = await db.select().from(kilocode_users).where(eq(kilocode_users.id, taken.id));
    expect(row.external_id).toBe(externalId);
    // The prior holder keeps no live browser session (Authentication rule 7).
    expect(row.web_session_pepper).not.toBe(priorHolder.user.web_session_pepper);

    // ...and no non-SSO login survives, so they cannot sign back in past SSO.
    const providers = await db
      .select({ provider: user_auth_provider.provider })
      .from(user_auth_provider)
      .where(eq(user_auth_provider.kilo_user_id, taken.id));
    expect(providers.map(provider => provider.provider)).toEqual(['workos']);

    // The owner is told that the SSO link replaced their other sign-in methods.
    const noticeKeys = await securityNoticeKeys(taken.id);
    expect(noticeKeys).toHaveLength(1);
    expect(noticeKeys[0]).toMatch(/^sign_in_method_linked:/);
  });

  test('preserves an existing WorkOS SSO method and session when binding external_id', async () => {
    const organizationId = await seedOrganization();
    const domain = `sso-only-${suffix}.test`;
    await db.insert(organization_sso_domains).values({
      organization_id: organizationId,
      domain,
    });

    const ssoEmail = `member-${suffix}@${domain}`;
    const ssoProfileId = `prof_${suffix}`;
    const liveConnectionId = `conn_${suffix}`;
    const priorSso = await createOrUpdateUser(
      {
        google_user_email: ssoEmail,
        google_user_name: 'SSO Member',
        google_user_image_url: '',
        hosted_domain: domain,
        provider: 'workos',
        provider_account_id: ssoProfileId,
      },
      undefined,
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { skipSignupAdmission: true }
    );
    if (!priorSso.success) throw new Error(`setup failed: ${priorSso.error}`);
    createdUserIds.push(priorSso.user.id);
    await db
      .update(user_auth_provider)
      .set({
        uts_import_proof: {
          provider: 'workos',
          providerAccountId: ssoProfileId,
          subject: ssoProfileId,
          issuer: WORKOS_PROOF_ISSUER,
          clientId: 'client_test',
          verifiedEmail: null,
          observedAt: new Date().toISOString(),
          sourceEnvironment: 'development',
          workosConnectionId: liveConnectionId,
          workosOrganizationId: workOSOrganizationId,
        },
      })
      .where(eq(user_auth_provider.kilo_user_id, priorSso.user.id));

    getWorkOsOrganizationByExternalId.mockResolvedValue({
      id: workOSOrganizationId,
      externalId: organizationId,
      domains: [{ domain, state: 'verified' }],
    });
    listWorkOsConnections.mockResolvedValue({
      data: [{ id: liveConnectionId, state: 'active', organizationId: workOSOrganizationId }],
      listMetadata: { after: null },
    });
    jest.replaceProperty(process, 'env', {
      ...process.env,
      UTS_WEB_AUTHORITY: 'on',
      UTS_ACCOUNT_IMPORT: 'on',
    });
    enableBrowserSessions();

    const bound = await upsertDirectoryUser(externalId, {
      directoryId,
      email: ssoEmail,
      firstName: 'SSO',
      lastName: 'Member',
    });

    expect(bound.id).toBe(priorSso.user.id);
    expect(bound.created).toBe(false);

    const [row] = await db.select().from(kilocode_users).where(eq(kilocode_users.id, bound.id));
    expect(row.external_id).toBe(externalId);
    // Active SSO session must survive directory binding.
    expect(row.web_session_pepper).toBe(priorSso.user.web_session_pepper);

    // Live interactive WorkOS profile id must not be overwritten with `directory_user_…`.
    const providers = await db
      .select({
        provider: user_auth_provider.provider,
        providerAccountId: user_auth_provider.provider_account_id,
      })
      .from(user_auth_provider)
      .where(eq(user_auth_provider.kilo_user_id, bound.id));
    expect(providers).toEqual([{ provider: 'workos', providerAccountId: ssoProfileId }]);

    // No `workos-relink` outbox event emitted for an already WorkOS-only account.
    const outbox = await db
      .select({ kind: uts_web_authority_outbox.kind })
      .from(uts_web_authority_outbox)
      .where(eq(uts_web_authority_outbox.subject, bound.id));
    expect(outbox).toEqual([]);
  });

  test('fails closed on WorkOS-only bind when UTS account copy is active and no single WorkOS connection verifies the domain', async () => {
    const organizationId = await seedOrganization();
    const domain = `sso-no-conn-${suffix}.test`;
    await db.insert(organization_sso_domains).values({
      organization_id: organizationId,
      domain,
    });

    const ssoEmail = `member-${suffix}@${domain}`;
    const ssoProfileId = `prof_${suffix}`;
    const priorSso = await createOrUpdateUser(
      {
        google_user_email: ssoEmail,
        google_user_name: 'SSO Member',
        google_user_image_url: '',
        hosted_domain: domain,
        provider: 'workos',
        provider_account_id: ssoProfileId,
      },
      undefined,
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { skipSignupAdmission: true }
    );
    if (!priorSso.success) throw new Error(`setup failed: ${priorSso.error}`);
    createdUserIds.push(priorSso.user.id);
    await db
      .update(user_auth_provider)
      .set({
        uts_import_proof: {
          provider: 'workos',
          providerAccountId: ssoProfileId,
          subject: ssoProfileId,
          issuer: WORKOS_PROOF_ISSUER,
          clientId: 'client_test',
          verifiedEmail: null,
          observedAt: new Date().toISOString(),
          sourceEnvironment: 'development',
          workosConnectionId: `conn_old_${suffix}`,
          workosOrganizationId: workOSOrganizationId,
        },
      })
      .where(eq(user_auth_provider.kilo_user_id, priorSso.user.id));

    jest.replaceProperty(process, 'env', {
      ...process.env,
      UTS_WEB_AUTHORITY: 'on',
      UTS_ACCOUNT_IMPORT: 'on',
    });
    enableBrowserSessions();

    await expect(
      upsertDirectoryUser(externalId, {
        directoryId,
        email: ssoEmail,
        firstName: 'SSO',
        lastName: 'Member',
      })
    ).rejects.toThrow(DirectorySyncConflictError);

    const [row] = await db
      .select({ external_id: kilocode_users.external_id })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, priorSso.user.id));
    expect(row.external_id).toBeNull();
  });

  test('passes the live WorkOS connection id on workos-relink during non-SSO takeover', async () => {
    const organizationId = await seedOrganization();
    const domain = `takeover-${suffix}.test`;
    await db.insert(organization_sso_domains).values({
      organization_id: organizationId,
      domain,
    });

    const capturedEmail = `google-holder-${suffix}@${domain}`;
    const priorHolder = await createOrUpdateUser(
      {
        google_user_email: capturedEmail,
        google_user_name: 'Google Holder',
        google_user_image_url: '',
        hosted_domain: domain,
        provider: 'google',
        provider_account_id: `google_${suffix}`,
      },
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { skipSignupAdmission: true }
    );
    if (!priorHolder.success) throw new Error(`setup failed: ${priorHolder.error}`);
    createdUserIds.push(priorHolder.user.id);

    const liveConnectionId = `conn_${suffix}`;
    getWorkOsOrganizationByExternalId.mockResolvedValue({
      id: workOSOrganizationId,
      externalId: organizationId,
      domains: [{ domain, state: 'verified' }],
    });
    listWorkOsConnections.mockResolvedValue({
      data: [{ id: liveConnectionId, state: 'active', organizationId: workOSOrganizationId }],
      listMetadata: { after: null },
    });
    jest.replaceProperty(process, 'env', {
      ...process.env,
      UTS_WEB_AUTHORITY: 'on',
      UTS_ACCOUNT_IMPORT: 'on',
    });
    enableBrowserSessions();

    const taken = await upsertDirectoryUser(externalId, {
      directoryId,
      email: capturedEmail,
      firstName: 'Google',
      lastName: 'Holder',
    });
    expect(taken.id).toBe(priorHolder.user.id);

    const relinkRows = await db
      .select({ kind: uts_web_authority_outbox.kind, body: uts_web_authority_outbox.body })
      .from(uts_web_authority_outbox)
      .where(
        and(
          eq(uts_web_authority_outbox.subject, taken.id),
          eq(uts_web_authority_outbox.kind, 'workos-relink')
        )
      );
    expect(relinkRows).toHaveLength(1);
    expect(relinkRows[0].body).toMatchObject({
      workos_connection_id: liveConnectionId,
      provider_subject: externalId,
    });
  });

  test('fails closed on non-SSO takeover when UTS account copy is active and no single WorkOS connection verifies the domain', async () => {
    const organizationId = await seedOrganization();
    const domain = `no-conn-${suffix}.test`;
    await db.insert(organization_sso_domains).values({
      organization_id: organizationId,
      domain,
    });

    const capturedEmail = `google-holder-${suffix}@${domain}`;
    const priorHolder = await createOrUpdateUser(
      {
        google_user_email: capturedEmail,
        google_user_name: 'Google Holder',
        google_user_image_url: '',
        hosted_domain: domain,
        provider: 'google',
        provider_account_id: `google_${suffix}`,
      },
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { skipSignupAdmission: true }
    );
    if (!priorHolder.success) throw new Error(`setup failed: ${priorHolder.error}`);
    createdUserIds.push(priorHolder.user.id);

    jest.replaceProperty(process, 'env', {
      ...process.env,
      UTS_WEB_AUTHORITY: 'on',
      UTS_ACCOUNT_IMPORT: 'on',
    });
    enableBrowserSessions();

    await expect(
      upsertDirectoryUser(externalId, {
        directoryId,
        email: capturedEmail,
        firstName: 'Google',
        lastName: 'Holder',
      })
    ).rejects.toThrow(DirectorySyncConflictError);

    const outbox = await db
      .select({ kind: uts_web_authority_outbox.kind })
      .from(uts_web_authority_outbox)
      .where(eq(uts_web_authority_outbox.subject, priorHolder.user.id));
    expect(outbox).toEqual([]);
  });

  test('refuses to take over an account whose domain the organization never captured', async () => {
    const organizationId = await seedOrganization();
    await db.insert(organization_sso_domains).values({
      organization_id: organizationId,
      domain: `captured-${suffix}.test`,
    });

    const foreignEmail = `holder-${suffix}@unrelated-${suffix}.test`;
    const priorHolder = await createOrUpdateUser(
      {
        google_user_email: foreignEmail,
        google_user_name: 'Unrelated Person',
        google_user_image_url: '',
        hosted_domain: null,
        provider: 'google',
        provider_account_id: `google_${suffix}`,
      },
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { skipSignupAdmission: true }
    );
    if (!priorHolder.success) throw new Error(`setup failed: ${priorHolder.error}`);
    createdUserIds.push(priorHolder.user.id);

    await expect(
      upsertDirectoryUser(externalId, {
        directoryId,
        email: foreignEmail,
        firstName: 'Unrelated',
        lastName: 'Person',
      })
    ).rejects.toThrow(DirectorySyncConflictError);

    // The account is untouched: still its own login, still bound to nobody.
    const [row] = await db
      .select()
      .from(kilocode_users)
      .where(eq(kilocode_users.id, priorHolder.user.id));
    expect(row.external_id).toBeNull();
    expect(row.web_session_pepper).toBe(priorHolder.user.web_session_pepper);

    const providers = await db
      .select({ provider: user_auth_provider.provider })
      .from(user_auth_provider)
      .where(eq(user_auth_provider.kilo_user_id, priorHolder.user.id));
    expect(providers.map(provider => provider.provider)).toEqual(['google']);
  });

  test('refuses a takeover when the organization has captured no domain at all', async () => {
    await seedOrganization();

    const unclaimedEmail = `holder-${suffix}@nopolicy-${suffix}.test`;
    const priorHolder = await createOrUpdateUser(
      {
        google_user_email: unclaimedEmail,
        google_user_name: 'No Policy',
        google_user_image_url: '',
        hosted_domain: null,
        provider: 'google',
        provider_account_id: `google_${suffix}`,
      },
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { skipSignupAdmission: true }
    );
    if (!priorHolder.success) throw new Error(`setup failed: ${priorHolder.error}`);
    createdUserIds.push(priorHolder.user.id);

    await expect(
      upsertDirectoryUser(externalId, {
        directoryId,
        email: unclaimedEmail,
        firstName: 'No',
        lastName: 'Policy',
      })
    ).rejects.toThrow(DirectorySyncConflictError);
  });

  test('takes over a case-variant address without creating a second account', async () => {
    const organizationId = await seedOrganization();
    const domain = `captured-${suffix}.test`;
    await db.insert(organization_sso_domains).values({
      organization_id: organizationId,
      domain,
    });

    // Stored with capitals; the directory delivers the same mailbox lowercased.
    const storedEmail = `Holder.${suffix}@${domain}`;
    const priorHolder = await createOrUpdateUser(
      {
        google_user_email: storedEmail,
        google_user_name: 'Prior Holder',
        google_user_image_url: '',
        hosted_domain: null,
        provider: 'google',
        provider_account_id: `google_${suffix}`,
      },
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { skipSignupAdmission: true }
    );
    if (!priorHolder.success) throw new Error(`setup failed: ${priorHolder.error}`);
    createdUserIds.push(priorHolder.user.id);

    const taken = await upsertDirectoryUser(externalId, {
      directoryId,
      email: storedEmail.toLowerCase(),
      firstName: 'Prior',
      lastName: 'Holder',
    });

    // The gate resolves the mailbox case-insensitively, so the conversion must
    // settle that same row rather than miss it on an exact-address match and
    // fall through to an insert.
    expect(taken.id).toBe(priorHolder.user.id);

    const forMailbox = await db
      .select({ id: kilocode_users.id })
      .from(kilocode_users)
      .where(eq(kilocode_users.normalized_email, storedEmail.toLowerCase()));
    expect(forMailbox).toHaveLength(1);

    const providers = await db
      .select({ provider: user_auth_provider.provider })
      .from(user_auth_provider)
      .where(eq(user_auth_provider.kilo_user_id, taken.id));
    expect(providers.map(provider => provider.provider)).toEqual(['workos']);
  });

  test('refuses to rebind an account that already belongs to another directory user', async () => {
    const organizationId = await seedOrganization();
    const domain = `captured-${suffix}.test`;
    await db.insert(organization_sso_domains).values({
      organization_id: organizationId,
      domain,
    });

    const sharedEmail = `shared-${suffix}@${domain}`;
    const first = await upsertDirectoryUser(`directory_user_A_${suffix}`, {
      directoryId,
      email: sharedEmail,
      firstName: 'Shared',
      lastName: 'Person',
    });
    createdUserIds.push(first.id);

    // A second directory user claiming the same mailbox must not silently take
    // the binding: events for the first identifier would then resolve to no
    // user, which the removal routes report as converged rather than failing.
    await expect(
      upsertDirectoryUser(`directory_user_B_${suffix}`, {
        directoryId,
        email: sharedEmail,
        firstName: 'Shared',
        lastName: 'Person',
      })
    ).rejects.toThrow(DirectorySyncConflictError);

    const [row] = await db.select().from(kilocode_users).where(eq(kilocode_users.id, first.id));
    expect(row.external_id).toBe(`directory_user_A_${suffix}`);
  });

  test('binds an unbound legacy account whose null normalized email is an alias', async () => {
    await seedOrganizationWithDomain('example.test');
    const directoryEmail = `legacy-alias-${suffix}@example.test`;
    const legacy = await insertTestUser({
      google_user_email: `legacy-alias-${suffix}+old@example.test`,
      google_user_name: 'Legacy Aliased',
      normalized_email: null,
    });
    createdUserIds.push(legacy.id);

    const result = await upsertDirectoryUser(externalId, {
      directoryId,
      email: directoryEmail,
      firstName: 'Legacy',
      lastName: 'Aliased',
    });

    expect(result).toEqual({ id: legacy.id, created: false });
    const shadow = await db
      .select({ id: kilocode_users.id })
      .from(kilocode_users)
      .where(eq(kilocode_users.google_user_email, directoryEmail));
    expect(shadow).toHaveLength(0);
    const [row] = await db.select().from(kilocode_users).where(eq(kilocode_users.id, legacy.id));
    expect(row.external_id).toBe(externalId);
    expect(row.google_user_email).toBe(`legacy-alias-${suffix}+old@example.test`);
  });

  test('keeps the refused address out of the error it returns', async () => {
    const organizationId = await seedOrganization();
    await db.insert(organization_sso_domains).values({
      organization_id: organizationId,
      domain: `captured-${suffix}.test`,
    });

    const foreignEmail = `holder-${suffix}@unrelated-${suffix}.test`;
    const priorHolder = await createOrUpdateUser(
      {
        google_user_email: foreignEmail,
        google_user_name: 'Unrelated Person',
        google_user_image_url: '',
        hosted_domain: null,
        provider: 'google',
        provider_account_id: `google_${suffix}`,
      },
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { skipSignupAdmission: true }
    );
    if (!priorHolder.success) throw new Error(`setup failed: ${priorHolder.error}`);
    createdUserIds.push(priorHolder.user.id);

    // The message is returned in the 409 body and logged again by
    // `directorySyncErrorResponse`, so it carries the domain, never the address.
    const refusal = await upsertDirectoryUser(externalId, {
      directoryId,
      email: foreignEmail,
      firstName: 'Unrelated',
      lastName: 'Person',
    }).catch((error: unknown) => (error instanceof Error ? error.message : String(error)));

    expect(refusal).not.toContain(foreignEmail);
    expect(refusal).toContain(`unrelated-${suffix}.test`);
  });

  test('two directory users are never collapsed onto one account', async () => {
    const domainA = `a-${suffix}.test`;
    const domainB = `b-${suffix}.test`;
    const directoryB = `directory_other_${suffix}`;

    const organizationA = await seedOrganization();
    await db.insert(organization_sso_domains).values({
      organization_id: organizationA,
      domain: domainA,
    });

    getWorkOsOrganization.mockResolvedValueOnce({
      id: `org_other_${suffix}`,
      externalId: null,
      domains: [{ domain: domainB, state: 'verified', verificationStrategy: 'dns' }],
    });
    const organizationB = trackOrganization(
      (
        await upsertDirectoryOrganization(directoryB, {
          workOSOrganizationId: `org_other_${suffix}`,
          name: `Other ${suffix}`,
          capturedDomains: [domainB],
        })
      ).id
    );
    expect(organizationB).not.toBe(organizationA);

    const alice = await upsertDirectoryUser(`directory_user_A_${suffix}`, {
      directoryId,
      email: `alice-${suffix}@${domainA}`,
      firstName: 'Alice',
      lastName: 'A',
    });
    createdUserIds.push(alice.id);

    // A different person in a different directory. Keying the `workos` auth
    // provider row on the identity provider's own group-scoped id let a shared
    // value resolve this upsert to Alice's account — `createOrUpdateUser`
    // matches `(provider, provider_account_id)` before it looks at the address,
    // so neither the domain gate nor the rebind refusal ran.
    const bob = await upsertDirectoryUser(`directory_user_B_${suffix}`, {
      directoryId: directoryB,
      email: `bob-${suffix}@${domainB}`,
      firstName: 'Bob',
      lastName: 'B',
    });
    createdUserIds.push(bob.id);

    expect(bob.id).not.toBe(alice.id);

    const [aliceRow] = await db
      .select()
      .from(kilocode_users)
      .where(eq(kilocode_users.id, alice.id));
    expect(aliceRow.external_id).toBe(`directory_user_A_${suffix}`);
    expect(aliceRow.google_user_email).toBe(`alice-${suffix}@${domainA}`);
  });

  test('applies a changed name and address to a bound directory user', async () => {
    const organizationId = await seedOrganization();
    // A subdomain, so the registrable-domain write is distinguishable from the
    // full host: `email_domain` holds eTLD+1 on the insert path.
    const domain = `mail.captured-${suffix}.test`;
    await db.insert(organization_sso_domains).values({
      organization_id: organizationId,
      domain,
    });

    const created = await upsertDirectoryUser(externalId, {
      directoryId,
      email: `old-${suffix}@${domain}`,
      firstName: 'Old',
      lastName: 'Name',
    });
    createdUserIds.push(created.id);
    const [before] = await db
      .select()
      .from(kilocode_users)
      .where(eq(kilocode_users.id, created.id));

    // `dsync.user.updated` maps to this route. Ignoring the payload would leave
    // a stale address, which desynchronizes the address matching that SSO
    // sign-in and the takeover gate both rely on.
    const updated = await upsertDirectoryUser(externalId, {
      directoryId,
      email: `new-${suffix}@${domain}`,
      firstName: 'New',
      lastName: 'Name',
    });
    expect(updated.id).toBe(created.id);

    const [row] = await db.select().from(kilocode_users).where(eq(kilocode_users.id, created.id));
    expect(row.google_user_email).toBe(`new-${suffix}@${domain}`);
    expect(row.google_user_name).toBe('New Name');
    // `findUserByNormalizedEmail` and the signup dedup read this rather than
    // `google_user_email`.
    expect(row.normalized_email).toBe(`new-${suffix}@${domain}`);
    // The registrable domain, matching what the insert path stores — the full
    // host would skew the abuse grouping that reads this column.
    expect(row.email_domain).toBe(`captured-${suffix}.test`);
    // Sessions issued before the move belonged to the previous holder of that
    // mailbox, so they must not survive it.
    expect(row.web_session_pepper).not.toBe(before.web_session_pepper);

    // The provider row is a separate source for address lookups, so the old
    // address must not keep resolving to this account.
    const providers = await db
      .select({ email: user_auth_provider.email })
      .from(user_auth_provider)
      .where(eq(user_auth_provider.kilo_user_id, created.id));
    expect(providers.map(provider => provider.email)).toEqual([`new-${suffix}@${domain}`]);
  });

  test('a name-only change leaves sessions and the address alone', async () => {
    const organizationId = await seedOrganization();
    const domain = `captured-${suffix}.test`;
    await db.insert(organization_sso_domains).values({
      organization_id: organizationId,
      domain,
    });

    const created = await upsertDirectoryUser(externalId, {
      directoryId,
      email: `holder-${suffix}@${domain}`,
      firstName: 'Old',
      lastName: 'Name',
    });
    createdUserIds.push(created.id);
    const [before] = await db
      .select()
      .from(kilocode_users)
      .where(eq(kilocode_users.id, created.id));

    await upsertDirectoryUser(externalId, {
      directoryId,
      email: `holder-${suffix}@${domain}`,
      firstName: 'New',
      lastName: 'Name',
    });

    const [row] = await db.select().from(kilocode_users).where(eq(kilocode_users.id, created.id));
    expect(row.google_user_name).toBe('New Name');
    // No mailbox move, so no reason to sign anyone out.
    expect(row.web_session_pepper).toBe(before.web_session_pepper);
  });

  test('refuses to move a bound user onto a domain the organization never captured', async () => {
    const organizationId = await seedOrganization();
    const domain = `captured-${suffix}.test`;
    await db.insert(organization_sso_domains).values({
      organization_id: organizationId,
      domain,
    });

    const created = await upsertDirectoryUser(externalId, {
      directoryId,
      email: `holder-${suffix}@${domain}`,
      firstName: 'Holder',
      lastName: 'Person',
    });
    createdUserIds.push(created.id);

    // An address change is a takeover of a new mailbox, so it runs the same gate
    // as a first bind.
    await expect(
      upsertDirectoryUser(externalId, {
        directoryId,
        email: `holder-${suffix}@elsewhere-${suffix}.test`,
        firstName: 'Holder',
        lastName: 'Person',
      })
    ).rejects.toThrow(DirectorySyncConflictError);

    const [row] = await db.select().from(kilocode_users).where(eq(kilocode_users.id, created.id));
    expect(row.google_user_email).toBe(`holder-${suffix}@${domain}`);
  });
});

describe('directory membership', () => {
  test('adds the member to a manually bound child without creating another', async () => {
    const parentId = await seedOrganization();
    const child = await createChildOrganization(`Manually Bound ${suffix}`, parentId);
    trackOrganization(child.id);

    await expect(
      bindDirectorySubOrganization({
        organizationId: child.id,
        directoryId,
        directoryGroupId,
        directoryIdpId,
        expectedParentOrganizationId: parentId,
        requiredParentOrganizationId: parentId,
      })
    ).resolves.toMatchObject({ updated: true });

    // A group event finds the binding and refreshes the child rather than
    // auto-creating a second sub-organization for the same group.
    await expect(
      upsertDirectorySubOrganization(directoryGroupId, {
        directoryId,
        directoryIdpId,
        name: `Renamed ${suffix}`,
      })
    ).resolves.toEqual({ id: child.id, created: false });

    const userId = await seedUser();
    const result = await addDirectoryMembership({ directoryGroupId, externalId });
    expect(result.organizationId).toBe(child.id);
    expect(result.parentOrganizationId).toBe(parentId);

    const children = await db
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.parent_organization_id, parentId));
    expect(children).toEqual([{ id: child.id }]);

    const memberships = await db
      .select({ organizationId: organization_memberships.organization_id })
      .from(organization_memberships)
      .where(eq(organization_memberships.kilo_user_id, userId));
    expect(memberships.map(row => row.organizationId).toSorted()).toEqual(
      [parentId, child.id].toSorted()
    );
  });

  test('unbinding clears the child so the group resolves elsewhere', async () => {
    const parentId = await seedOrganization();
    const child = await createChildOrganization(`Unbound ${suffix}`, parentId);
    trackOrganization(child.id);
    await bindDirectorySubOrganization({
      organizationId: child.id,
      directoryId,
      directoryGroupId,
      directoryIdpId,
      expectedParentOrganizationId: parentId,
      requiredParentOrganizationId: parentId,
    });

    await expect(unbindDirectorySubOrganization(child.id)).resolves.toEqual({
      directoryGroupId,
      directoryIdpId,
    });

    const [row] = await db
      .select({
        directory_id: organizations.directory_id,
        directory_group_id: organizations.directory_group_id,
        directory_idp_id: organizations.directory_idp_id,
      })
      .from(organizations)
      .where(eq(organizations.id, child.id));
    expect(row).toEqual({
      directory_id: null,
      directory_group_id: null,
      directory_idp_id: null,
    });

    const recreated = await upsertDirectorySubOrganization(directoryGroupId, {
      directoryId,
      directoryIdpId,
      name: `Recreated ${suffix}`,
    });
    trackOrganization(recreated.id);
    expect(recreated.created).toBe(true);
    expect(recreated.id).not.toBe(child.id);
  });

  test('adds the member to the sub-organization and its parent', async () => {
    const parentId = await seedOrganization();
    const childId = await seedSubOrganization();
    const userId = await seedUser();

    const result = await addDirectoryMembership({ directoryGroupId, externalId });

    expect(result.organizationId).toBe(childId);
    expect(result.parentOrganizationId).toBe(parentId);
    expect(result.created).toBe(true);

    const rows = await db
      .select({ organizationId: organization_memberships.organization_id })
      .from(organization_memberships)
      .where(eq(organization_memberships.kilo_user_id, userId));

    expect(rows.map(row => row.organizationId).toSorted()).toEqual([parentId, childId].toSorted());
  });

  test('is idempotent: a replayed add reports no change', async () => {
    await seedOrganization();
    await seedSubOrganization();
    await seedUser();

    await addDirectoryMembership({ directoryGroupId, externalId });
    const replay = await addDirectoryMembership({ directoryGroupId, externalId });

    expect(replay.created).toBe(false);
  });

  test('leaving one of several groups keeps the parent membership', async () => {
    const parentId = await seedOrganization();
    const childId = await seedSubOrganization();
    const userId = await seedUser();

    // A sibling group under the same parent, which the user stays in.
    const siblingGroupId = `directory_group_sibling_${suffix}`;
    const sibling = await upsertDirectorySubOrganization(siblingGroupId, {
      directoryId,
      directoryIdpId: `idp_group_sibling_${suffix}`,
      name: `on-call-${suffix}`,
    });
    trackOrganization(sibling.id);

    await addDirectoryMembership({ directoryGroupId, externalId });
    await addDirectoryMembership({ directoryGroupId: siblingGroupId, externalId });

    const result = await removeDirectoryMembership({ directoryGroupId, externalId });

    const remaining = await db
      .select({ organizationId: organization_memberships.organization_id })
      .from(organization_memberships)
      .where(eq(organization_memberships.kilo_user_id, userId));

    // The identity provider still places this person in the enterprise through
    // the sibling group, so the parent membership stays.
    expect(remaining.map(row => row.organizationId).toSorted()).toEqual(
      [parentId, sibling.id].toSorted()
    );
    expect(result.revokedParentMembership).toBe(false);

    const [tombstone] = await db
      .select()
      .from(organization_membership_removals)
      .where(
        and(
          eq(organization_membership_removals.organization_id, childId),
          eq(organization_membership_removals.kilo_user_id, userId)
        )
      );

    expect(tombstone.previous_role).toBe('member');
    // The actor is the identity provider, which has no Kilo user id.
    expect(tombstone.removed_by).toBeNull();
  });

  test('leaving the last group revokes the parent membership too', async () => {
    const parentId = await seedOrganization();
    await seedSubOrganization();
    const userId = await seedUser();
    await addDirectoryMembership({ directoryGroupId, externalId });

    const result = await removeDirectoryMembership({ directoryGroupId, externalId });

    // No group remains, so the identity provider no longer asserts that this
    // person belongs to the enterprise. Keeping the parent membership would let
    // a user deleted from the directory retain its seats and data.
    const remaining = await db
      .select({ organizationId: organization_memberships.organization_id })
      .from(organization_memberships)
      .where(eq(organization_memberships.kilo_user_id, userId));
    expect(remaining).toEqual([]);
    expect(result.revokedParentMembership).toBe(true);

    // Both removals leave a tombstone, so an ordinary SSO sign-in cannot
    // silently restore either membership.
    const tombstones = await db
      .select({ organizationId: organization_membership_removals.organization_id })
      .from(organization_membership_removals)
      .where(eq(organization_membership_removals.kilo_user_id, userId));
    expect(tombstones.map(row => row.organizationId)).toContain(parentId);

    // Idempotent: a replay finds nothing left to revoke.
    const replay = await removeDirectoryMembership({ directoryGroupId, externalId });
    expect(replay.revokedParentMembership).toBe(false);
  });

  test('leaving the last group tears down the group and parent KiloClaw instances', async () => {
    const parentId = await seedOrganization();
    const childId = await seedSubOrganization();
    const userId = await seedUser();
    await addDirectoryMembership({ directoryGroupId, externalId });

    const [childInstance, parentInstance, personalInstance] = await db
      .insert(kiloclaw_instances)
      .values([
        { user_id: userId, sandbox_id: `child-${crypto.randomUUID()}`, organization_id: childId },
        { user_id: userId, sandbox_id: `parent-${crypto.randomUUID()}`, organization_id: parentId },
        { user_id: userId, sandbox_id: `personal-${crypto.randomUUID()}` },
      ])
      .returning({ id: kiloclaw_instances.id });

    const result = await removeDirectoryMembership({ directoryGroupId, externalId });

    expect(result.revokedParentMembership).toBe(true);
    const rows = await db
      .select({ id: kiloclaw_instances.id, destroyedAt: kiloclaw_instances.destroyed_at })
      .from(kiloclaw_instances)
      .where(
        inArray(kiloclaw_instances.id, [childInstance.id, parentInstance.id, personalInstance.id])
      );
    const destroyedAt = new Map(rows.map(row => [row.id, row.destroyedAt]));
    expect(destroyedAt.get(childInstance.id)).not.toBeNull();
    expect(destroyedAt.get(parentInstance.id)).not.toBeNull();
    expect(destroyedAt.get(personalInstance.id)).toBeNull();

    expect(mockDestroy).toHaveBeenCalledTimes(2);
    expect(mockDestroy).toHaveBeenCalledWith(
      userId,
      childInstance.id,
      expect.objectContaining({
        reason: 'org_member_cleanup',
        signal: expect.any(AbortSignal),
      })
    );
    expect(mockDestroy).toHaveBeenCalledWith(
      userId,
      parentInstance.id,
      expect.objectContaining({
        reason: 'org_member_cleanup',
        signal: expect.any(AbortSignal),
      })
    );
  });

  test('leaving one of several groups tears down only that group KiloClaw instances', async () => {
    const parentId = await seedOrganization();
    const childId = await seedSubOrganization();
    const userId = await seedUser();
    const siblingGroupId = `directory_group_sibling_${suffix}`;
    const sibling = await upsertDirectorySubOrganization(siblingGroupId, {
      directoryId,
      directoryIdpId: `idp_group_sibling_${suffix}`,
      name: `on-call-${suffix}`,
    });
    trackOrganization(sibling.id);

    await addDirectoryMembership({ directoryGroupId, externalId });
    await addDirectoryMembership({ directoryGroupId: siblingGroupId, externalId });

    const [childInstance, parentInstance, siblingInstance] = await db
      .insert(kiloclaw_instances)
      .values([
        { user_id: userId, sandbox_id: `child-${crypto.randomUUID()}`, organization_id: childId },
        { user_id: userId, sandbox_id: `parent-${crypto.randomUUID()}`, organization_id: parentId },
        {
          user_id: userId,
          sandbox_id: `sibling-${crypto.randomUUID()}`,
          organization_id: sibling.id,
        },
      ])
      .returning({ id: kiloclaw_instances.id });

    const result = await removeDirectoryMembership({ directoryGroupId, externalId });

    expect(result.revokedParentMembership).toBe(false);
    const rows = await db
      .select({ id: kiloclaw_instances.id, destroyedAt: kiloclaw_instances.destroyed_at })
      .from(kiloclaw_instances)
      .where(
        inArray(kiloclaw_instances.id, [childInstance.id, parentInstance.id, siblingInstance.id])
      );
    const destroyedAt = new Map(rows.map(row => [row.id, row.destroyedAt]));
    expect(destroyedAt.get(childInstance.id)).not.toBeNull();
    expect(destroyedAt.get(parentInstance.id)).toBeNull();
    expect(destroyedAt.get(siblingInstance.id)).toBeNull();

    expect(mockDestroy).toHaveBeenCalledTimes(1);
    expect(mockDestroy).toHaveBeenCalledWith(
      userId,
      childInstance.id,
      expect.objectContaining({
        reason: 'org_member_cleanup',
        signal: expect.any(AbortSignal),
      })
    );
  });

  test('a customer-created sibling does not keep the parent membership alive', async () => {
    const parentId = await seedOrganization();
    await seedSubOrganization();
    const userId = await seedUser();
    await addDirectoryMembership({ directoryGroupId, externalId });

    // A membership in a sub-organization with no directory binding is not the
    // identity provider's statement about enterprise membership.
    const manual = await createChildOrganization(`manual-${suffix}`, parentId);
    trackOrganization(manual.id);
    await addUserToOrganization(manual.id, userId, 'member');

    const result = await removeDirectoryMembership({ directoryGroupId, externalId });

    expect(result.revokedParentMembership).toBe(true);

    const remaining = await db
      .select({ organizationId: organization_memberships.organization_id })
      .from(organization_memberships)
      .where(eq(organization_memberships.kilo_user_id, userId));
    expect(remaining.map(row => row.organizationId)).toEqual([manual.id]);
  });

  test('a re-add clears the removal tombstone, because the directory is authoritative', async () => {
    const childId = await seedOrganization().then(async () => seedSubOrganization());
    const userId = await seedUser();
    await addDirectoryMembership({ directoryGroupId, externalId });
    await removeDirectoryMembership({ directoryGroupId, externalId });

    const readded = await addDirectoryMembership({ directoryGroupId, externalId });

    expect(readded.created).toBe(true);
    expect(readded.clearedRemovalTombstone).toBe(true);

    const tombstones = await db
      .select()
      .from(organization_membership_removals)
      .where(
        and(
          eq(organization_membership_removals.organization_id, childId),
          eq(organization_membership_removals.kilo_user_id, userId)
        )
      );

    expect(tombstones).toEqual([]);
  });

  test('rejects a membership for an unbound directory group', async () => {
    await seedUser();

    await expect(
      addDirectoryMembership({ directoryGroupId: `directory_group_absent_${suffix}`, externalId })
    ).rejects.toThrow(DirectorySyncConflictError);
  });

  test('rejects a membership for an unknown directory user', async () => {
    await seedOrganization();
    await seedSubOrganization();

    await expect(
      addDirectoryMembership({ directoryGroupId, externalId: `directory_user_absent_${suffix}` })
    ).rejects.toThrow(DirectorySyncConflictError);
  });

  test('a replayed removal reports no change', async () => {
    await seedOrganization();
    await seedSubOrganization();
    await seedUser();
    await addDirectoryMembership({ directoryGroupId, externalId });

    const first = await removeDirectoryMembership({ directoryGroupId, externalId });
    const replay = await removeDirectoryMembership({ directoryGroupId, externalId });

    expect(first.removed).toBe(true);
    expect(replay.removed).toBe(false);
  });

  test('removal converges for an unbound directory group', async () => {
    await seedUser();

    // Nothing to revoke is the state the event asks for, so this must not
    // conflict: provisioning the group would be creating rows for a departing
    // user, and a 409 would hold the Worker's cursor for an add that may never
    // arrive.
    const result = await removeDirectoryMembership({
      directoryGroupId: `directory_group_absent_${suffix}`,
      externalId,
    });

    expect(result).toEqual({
      organizationId: null,
      parentOrganizationId: null,
      kiloUserId: null,
      removed: false,
      revokedParentMembership: false,
    });
  });

  test('removal converges for an unknown directory user, and provisions nobody', async () => {
    const parentId = await seedOrganization();
    const childId = await seedSubOrganization();
    const absentExternalId = `directory_user_absent_${suffix}`;

    const result = await removeDirectoryMembership({
      directoryGroupId,
      externalId: absentExternalId,
    });

    expect(result).toEqual({
      organizationId: childId,
      parentOrganizationId: parentId,
      kiloUserId: null,
      removed: false,
      revokedParentMembership: false,
    });

    // A user leaving the directory must never be created by their own removal.
    const users = await db
      .select({ id: kilocode_users.id })
      .from(kilocode_users)
      .where(eq(kilocode_users.external_id, absentExternalId));
    expect(users).toEqual([]);
  });

  describe('membership-removed events', () => {
    const authorityEnv = {};

    async function clearAuthority(subject: string) {
      await db
        .delete(uts_web_authority_outbox)
        .where(eq(uts_web_authority_outbox.subject, subject));
      await db
        .delete(uts_web_authority_intents)
        .where(eq(uts_web_authority_intents.subject, subject));
      await db
        .delete(uts_web_authority_versions)
        .where(eq(uts_web_authority_versions.subject, subject));
    }

    test('leaving the last group records the group, parent, and inherited child once', async () => {
      const parentId = await seedOrganization();
      const childId = await seedSubOrganization();
      const userId = await seedUser();
      await addDirectoryMembership({ directoryGroupId, externalId });
      await db
        .update(organization_memberships)
        .set({ role: 'admin' })
        .where(
          and(
            eq(organization_memberships.organization_id, parentId),
            eq(organization_memberships.kilo_user_id, userId)
          )
        );
      const [manualChildId] = await seedManualChildren(parentId, 1, 'manual-event');
      const previous = process.env;
      process.env = { ...previous, ...authorityEnv };
      enableBrowserSessions();
      try {
        const result = await removeDirectoryMembership({ directoryGroupId, externalId });

        expect(result.removed).toBe(true);
        expect(result.revokedParentMembership).toBe(true);
        const rows = await db
          .select({
            kind: uts_web_authority_outbox.kind,
            body: uts_web_authority_outbox.body,
            version: uts_web_authority_outbox.source_version,
          })
          .from(uts_web_authority_outbox)
          .where(eq(uts_web_authority_outbox.subject, userId))
          .orderBy(asc(uts_web_authority_outbox.source_version));
        expect(rows.map(({ kind, body }) => ({ kind, body }))).toEqual(
          [childId, parentId, manualChildId].map(orgId => ({
            kind: 'membership-removed',
            body: {
              actor: 'system:organization-membership',
              org_id: orgId,
              change: 'removed',
              notify: [],
            },
          }))
        );
      } finally {
        process.env = previous;
        await clearAuthority(userId);
      }
    });

    test('an oversized single removal reports a terminal conflict and keeps the parent membership', async () => {
      const parentId = await seedOrganization();
      await seedSubOrganization();
      const userId = await seedUser();
      await addDirectoryMembership({ directoryGroupId, externalId });
      await db
        .update(organization_memberships)
        .set({ role: 'admin' })
        .where(
          and(
            eq(organization_memberships.organization_id, parentId),
            eq(organization_memberships.kilo_user_id, userId)
          )
        );
      await seedManualChildren(parentId, 64, 'single-limit');
      await db
        .insert(uts_web_authority_versions)
        .values({ stream: 'user', subject: userId, source_version: 40, hold_required: true });
      const previous = process.env;
      process.env = { ...previous, ...authorityEnv };
      enableBrowserSessions();
      try {
        const failure = await removeDirectoryMembership({ directoryGroupId, externalId }).catch(
          (error: unknown) => error
        );
        expect(failure).toBeInstanceOf(DirectorySyncConflictError);
        expect((failure as DirectorySyncConflictError).code).toBe(
          'held_membership_removal_limit_exceeded'
        );
        await expect(
          db
            .select({ organizationId: organization_memberships.organization_id })
            .from(organization_memberships)
            .where(eq(organization_memberships.kilo_user_id, userId))
        ).resolves.toEqual([{ organizationId: parentId }]);
      } finally {
        process.env = previous;
        await clearAuthority(userId);
      }
    });
  });

  test('refuses to add a member to a reparented directory group', async () => {
    await seedOrganization();
    const childId = await seedSubOrganization();
    const userId = await seedUser();
    const unrelatedParent = await createOrganization(`Unrelated parent ${suffix}`, null);
    trackOrganization(unrelatedParent.id);
    await db
      .update(organizations)
      .set({ parent_organization_id: unrelatedParent.id })
      .where(eq(organizations.id, childId));
    await db.insert(organization_membership_removals).values([
      {
        organization_id: unrelatedParent.id,
        kilo_user_id: userId,
        previous_role: 'member',
      },
      { organization_id: childId, kilo_user_id: userId, previous_role: 'member' },
    ]);

    await expect(addDirectoryMembership({ directoryGroupId, externalId })).rejects.toMatchObject({
      code: 'sub_organization_bound_to_other_directory',
    });

    const memberships = await db
      .select({ organizationId: organization_memberships.organization_id })
      .from(organization_memberships)
      .where(eq(organization_memberships.kilo_user_id, userId));
    expect(memberships).toEqual([]);
    const tombstones = await db
      .select({ organizationId: organization_membership_removals.organization_id })
      .from(organization_membership_removals)
      .where(eq(organization_membership_removals.kilo_user_id, userId));
    expect(tombstones.map(row => row.organizationId).toSorted()).toEqual(
      [childId, unrelatedParent.id].toSorted()
    );
  });

  test('refuses to remove a member from a reparented directory group', async () => {
    const ownerParentId = await seedOrganization();
    const childId = await seedSubOrganization();
    const userId = await seedUser();
    const unrelatedParent = await createOrganization(`Unrelated parent ${suffix}`, null);
    trackOrganization(unrelatedParent.id);
    await addDirectoryMembership({ directoryGroupId, externalId });
    await db
      .update(organizations)
      .set({ parent_organization_id: unrelatedParent.id })
      .where(eq(organizations.id, childId));

    await expect(removeDirectoryMembership({ directoryGroupId, externalId })).rejects.toMatchObject(
      { code: 'sub_organization_bound_to_other_directory' }
    );

    const memberships = await db
      .select({ organizationId: organization_memberships.organization_id })
      .from(organization_memberships)
      .where(eq(organization_memberships.kilo_user_id, userId));
    expect(memberships.map(row => row.organizationId).toSorted()).toEqual(
      [ownerParentId, childId].toSorted()
    );
    const tombstones = await db
      .select({ organizationId: organization_membership_removals.organization_id })
      .from(organization_membership_removals)
      .where(eq(organization_membership_removals.kilo_user_id, userId));
    expect(tombstones).toEqual([]);
  });
});

describe('revokeAllDirectoryMemberships', () => {
  function landingPathLoader() {
    let loads = 0;
    return {
      load: async () => {
        loads += 1;
        return { path: `/profile?load=${loads}`, relatedOrganizationIds: [] };
      },
      get loads() {
        return loads;
      },
    };
  }

  async function seedMemberOfManyGroups() {
    const parentId = await seedOrganization();
    const userId = await seedUser();
    await seedSubOrganization();
    await addDirectoryMembership({ directoryGroupId, externalId });
    const groups = await db
      .insert(organizations)
      .values(
        Array.from({ length: 70 }, (_, index) => ({
          name: `bulk ${index} ${suffix}`,
          parent_organization_id: parentId,
          directory_id: directoryId,
          directory_group_id: `bulk_group_${index}_${suffix}`,
        }))
      )
      .returning({ id: organizations.id });
    for (const { id } of groups) trackOrganization(id);
    await db.insert(organization_memberships).values(
      groups.map(({ id }) => ({
        organization_id: id,
        kilo_user_id: userId,
        role: 'member' as const,
      }))
    );
    return { parentId, userId };
  }

  test('cleans up after the committed chunks when a later chunk fails', async () => {
    const { userId } = await seedMemberOfManyGroups();
    const loader = landingPathLoader();
    await readCachedProfileRedirectPath(userId, false, loader.load);
    await readCachedProfileRedirectPath(userId, false, loader.load);
    expect(loader.loads).toBe(1);
    const invalidate = jest.mocked(invalidateOrganizationSessionAccess);
    invalidate.mockClear();
    const transaction = db.transaction.bind(db);
    const intercept = jest
      .spyOn(db, 'transaction')
      .mockImplementationOnce(transaction)
      .mockRejectedValueOnce(new Error('second chunk failed'));

    try {
      await expect(revokeAllDirectoryMemberships(externalId, { directoryId })).rejects.toThrow(
        'second chunk failed'
      );
    } finally {
      intercept.mockRestore();
    }

    await readCachedProfileRedirectPath(userId, false, loader.load);
    expect(loader.loads).toBe(2);

    const remaining = await db
      .select({ id: organization_memberships.organization_id })
      .from(organization_memberships)
      .where(eq(organization_memberships.kilo_user_id, userId));
    const cleaned = new Set(invalidate.mock.calls.map(([, organizationId]) => organizationId));
    expect(remaining.length).toBeGreaterThan(0);
    expect(cleaned.size).toBe(72 - remaining.length);
    expect(remaining.filter(({ id }) => cleaned.has(id))).toEqual([]);
  });

  test('invalidates the user profile redirect path cache after revoking memberships', async () => {
    await seedOrganization();
    await seedSubOrganization();
    const userId = await seedUser();
    await addDirectoryMembership({ directoryGroupId, externalId });
    const loader = landingPathLoader();
    await readCachedProfileRedirectPath(userId, false, loader.load);
    await readCachedProfileRedirectPath(userId, false, loader.load);
    expect(loader.loads).toBe(1);

    const result = await revokeAllDirectoryMemberships(externalId, { directoryId });
    expect(result.kiloUserId).toBe(userId);
    expect(result.revokedOrganizationIds.length).toBeGreaterThan(0);

    await readCachedProfileRedirectPath(userId, false, loader.load);
    expect(loader.loads).toBe(2);
  });

  test('revokes more groups than one chunk holds, and the parent last', async () => {
    const { parentId, userId } = await seedMemberOfManyGroups();
    // An administrator of the parent also inherits access to every group.
    await db
      .update(organization_memberships)
      .set({ role: 'admin' })
      .where(
        and(
          eq(organization_memberships.organization_id, parentId),
          eq(organization_memberships.kilo_user_id, userId)
        )
      );
    const closeStreams = jest.mocked(closeCloudAgentOrgStreams);
    closeStreams.mockClear();

    const result = await revokeAllDirectoryMemberships(externalId, { directoryId });

    expect(result.revokedOrganizationIds).toHaveLength(72);
    expect(result.revokedOrganizationIds.at(-1)).toBe(parentId);
    expect(closeStreams.mock.calls.map(([, organizationId]) => organizationId).sort()).toEqual(
      [...result.revokedOrganizationIds].sort()
    );
    await expect(
      db
        .select({ id: organization_memberships.organization_id })
        .from(organization_memberships)
        .where(eq(organization_memberships.kilo_user_id, userId))
    ).resolves.toEqual([]);
  });

  test('a user in two sibling groups loses both and the parent', async () => {
    const parentId = await seedOrganization();
    const childId = await seedSubOrganization();
    const userId = await seedUser();

    const siblingGroupId = `directory_group_sibling_${suffix}`;
    const sibling = await upsertDirectorySubOrganization(siblingGroupId, {
      directoryId,
      directoryIdpId: `idp_group_sibling_${suffix}`,
      name: `on-call-${suffix}`,
    });
    trackOrganization(sibling.id);

    await addDirectoryMembership({ directoryGroupId, externalId });
    await addDirectoryMembership({ directoryGroupId: siblingGroupId, externalId });

    const result = await revokeAllDirectoryMemberships(externalId, { directoryId });

    expect(result.kiloUserId).toBe(userId);
    expect(result.revokedOrganizationIds.toSorted()).toEqual(
      [parentId, childId, sibling.id].toSorted()
    );

    const remaining = await db
      .select({ organizationId: organization_memberships.organization_id })
      .from(organization_memberships)
      .where(eq(organization_memberships.kilo_user_id, userId));
    expect(remaining).toEqual([]);

    // Every removal goes through the ordinary removal primitive, so each one
    // leaves the tombstone that stops an SSO sign-in restoring it.
    const tombstones = await db
      .select({ organizationId: organization_membership_removals.organization_id })
      .from(organization_membership_removals)
      .where(eq(organization_membership_removals.kilo_user_id, userId));
    expect(tombstones.map(row => row.organizationId).toSorted()).toEqual(
      [parentId, childId, sibling.id].toSorted()
    );

    // Memberships only: the account is never deleted or anonymized.
    const [user] = await db.select().from(kilocode_users).where(eq(kilocode_users.id, userId));
    expect(user.external_id).toBe(externalId);
    expect(user.google_user_email).toBe(email);
  });

  describe('membership-removed authority events', () => {
    const authorityEnv = {};

    async function offboardTwoSiblings() {
      const parentId = await seedOrganization();
      const childId = await seedSubOrganization();
      const userId = await seedUser();
      const siblingGroupId = `directory_group_sibling_${suffix}`;
      const sibling = await upsertDirectorySubOrganization(siblingGroupId, {
        directoryId,
        directoryIdpId: `idp_group_sibling_${suffix}`,
        name: `on-call-${suffix}`,
      });
      trackOrganization(sibling.id);
      await addDirectoryMembership({ directoryGroupId, externalId });
      await addDirectoryMembership({ directoryGroupId: siblingGroupId, externalId });
      return { userId, organizationIds: [parentId, childId, sibling.id].toSorted() };
    }

    async function clearAuthority(subject: string) {
      await db
        .delete(uts_web_authority_outbox)
        .where(eq(uts_web_authority_outbox.subject, subject));
      await db
        .delete(uts_web_authority_intents)
        .where(eq(uts_web_authority_intents.subject, subject));
      await db
        .delete(uts_web_authority_versions)
        .where(eq(uts_web_authority_versions.subject, subject));
    }

    test('membership-removed: two sibling groups and the parent each record one removed event', async () => {
      const { userId, organizationIds } = await offboardTwoSiblings();
      const previous = process.env;
      process.env = { ...previous, ...authorityEnv };
      enableBrowserSessions();
      try {
        const first = await revokeAllDirectoryMemberships(externalId, { directoryId });
        const replay = await revokeAllDirectoryMemberships(externalId, { directoryId });

        expect(first.revokedOrganizationIds.toSorted()).toEqual(organizationIds);
        expect(replay.revokedOrganizationIds).toEqual([]);
        const rows = await db
          .select({
            kind: uts_web_authority_outbox.kind,
            body: uts_web_authority_outbox.body,
            version: uts_web_authority_outbox.source_version,
          })
          .from(uts_web_authority_outbox)
          .where(eq(uts_web_authority_outbox.subject, userId))
          .orderBy(asc(uts_web_authority_outbox.source_version));
        // One event per deleted membership, in deletion order, from the identity provider.
        expect(rows.map(({ kind, body }) => ({ kind, body }))).toEqual(
          first.revokedOrganizationIds.map(organizationId => ({
            kind: 'membership-removed',
            body: {
              actor: 'system:organization-membership',
              org_id: organizationId,
              change: 'removed',
              notify: [],
            },
          }))
        );
        const versions = rows.map(row => row.version);
        expect(new Set(versions).size).toBe(3);
        expect(versions).toEqual(versions.toSorted((a, b) => a - b));
      } finally {
        process.env = previous;
        await clearAuthority(userId);
      }
    });

    test('membership-removed: inherited non-directory children are revoked without duplicating batch group events', async () => {
      const parentId = await seedOrganization();
      const childId = await seedSubOrganization();
      const userId = await seedUser();
      await addDirectoryMembership({ directoryGroupId, externalId });
      await db
        .update(organization_memberships)
        .set({ role: 'admin' })
        .where(
          and(
            eq(organization_memberships.organization_id, parentId),
            eq(organization_memberships.kilo_user_id, userId)
          )
        );
      const manualChild = await createChildOrganization(`manual-${suffix}`, parentId);
      trackOrganization(manualChild.id);
      const [instance] = await db
        .insert(kiloclaw_instances)
        .values({
          user_id: userId,
          sandbox_id: `inherited-${crypto.randomUUID()}`,
          organization_id: manualChild.id,
        })
        .returning({ id: kiloclaw_instances.id });
      const previous = process.env;
      process.env = { ...previous, ...authorityEnv };
      enableBrowserSessions();
      try {
        const result = await revokeAllDirectoryMemberships(externalId, { directoryId });

        expect(result.revokedOrganizationIds.toSorted()).toEqual([parentId, childId].toSorted());
        const [instanceRow] = await db
          .select({ destroyedAt: kiloclaw_instances.destroyed_at })
          .from(kiloclaw_instances)
          .where(eq(kiloclaw_instances.id, instance.id));
        expect(instanceRow?.destroyedAt).not.toBeNull();

        const rows = await db
          .select({
            kind: uts_web_authority_outbox.kind,
            body: uts_web_authority_outbox.body,
            version: uts_web_authority_outbox.source_version,
          })
          .from(uts_web_authority_outbox)
          .where(eq(uts_web_authority_outbox.subject, userId))
          .orderBy(asc(uts_web_authority_outbox.source_version));
        expect(rows.map(({ kind, body }) => ({ kind, body }))).toEqual(
          [childId, parentId, manualChild.id].map(orgId => ({
            kind: 'membership-removed',
            body: {
              actor: 'system:organization-membership',
              org_id: orgId,
              change: 'removed',
              notify: [],
            },
          }))
        );
        const versions = rows.map(row => row.version);
        expect(new Set(versions).size).toBe(3);
      } finally {
        process.env = previous;
        await clearAuthority(userId);
      }
    });

    test('membership-removed: expanded inherited effects over the chunk size are refused before preparing', async () => {
      const parentId = await seedOrganization();
      const childId = await seedSubOrganization();
      const userId = await seedUser();
      await addDirectoryMembership({ directoryGroupId, externalId });
      await db
        .update(organization_memberships)
        .set({ role: 'admin' })
        .where(
          and(
            eq(organization_memberships.organization_id, parentId),
            eq(organization_memberships.kilo_user_id, userId)
          )
        );
      await seedManualChildren(parentId, 63, 'revoke-all-limit');
      await db
        .insert(uts_web_authority_versions)
        .values({ stream: 'user', subject: userId, source_version: 40, hold_required: true });
      const previous = process.env;
      process.env = { ...previous, ...authorityEnv };
      enableBrowserSessions();
      try {
        const failure = await revokeAllDirectoryMemberships(externalId, { directoryId }).catch(
          (error: unknown) => error
        );
        expect(failure).toBeInstanceOf(DirectorySyncConflictError);
        expect((failure as DirectorySyncConflictError).code).toBe(
          'held_membership_removal_limit_exceeded'
        );
        const remaining = await db
          .select({ organizationId: organization_memberships.organization_id })
          .from(organization_memberships)
          .where(eq(organization_memberships.kilo_user_id, userId));
        expect(remaining.map(row => row.organizationId).toSorted()).toEqual(
          [childId, parentId].toSorted()
        );
        await expect(
          db
            .select({ id: uts_web_authority_intents.intent_id })
            .from(uts_web_authority_intents)
            .where(eq(uts_web_authority_intents.subject, userId))
        ).resolves.toEqual([]);
      } finally {
        process.env = previous;
        await clearAuthority(userId);
      }
    });

    test('membership-removed: an enrolled user commits inherited non-directory child revocation under one hold', async () => {
      const parentId = await seedOrganization();
      const childId = await seedSubOrganization();
      const userId = await seedUser();
      await addDirectoryMembership({ directoryGroupId, externalId });
      await db
        .update(organization_memberships)
        .set({ role: 'admin' })
        .where(
          and(
            eq(organization_memberships.organization_id, parentId),
            eq(organization_memberships.kilo_user_id, userId)
          )
        );
      const manualChild = await createChildOrganization(`manual-held-${suffix}`, parentId);
      trackOrganization(manualChild.id);
      await db
        .insert(uts_web_authority_versions)
        .values({ stream: 'user', subject: userId, source_version: 40, hold_required: true });
      const previous = process.env;
      process.env = { ...previous, ...authorityEnv };
      enableBrowserSessions();
      try {
        const result = await revokeAllDirectoryMemberships(externalId, { directoryId });

        expect(result.revokedOrganizationIds.toSorted()).toEqual([parentId, childId].toSorted());
        await expect(
          db
            .select({ id: uts_web_authority_outbox.operation_id })
            .from(uts_web_authority_outbox)
            .where(eq(uts_web_authority_outbox.subject, userId))
        ).resolves.toEqual([]);
        const [version] = await db
          .select({ source_version: uts_web_authority_versions.source_version })
          .from(uts_web_authority_versions)
          .where(eq(uts_web_authority_versions.subject, userId));
        expect(version?.source_version).toBe(43);
        const [intent] = await db
          .select({
            phase: uts_web_authority_intents.phase,
            request: uts_web_authority_intents.request,
          })
          .from(uts_web_authority_intents)
          .where(eq(uts_web_authority_intents.subject, userId));
        expect(intent?.phase).toBe('committed');
        expect(intent?.request).toMatchObject({
          subject: userId,
          predecessor_version: 40,
          effects: [childId, parentId, manualChild.id].map((orgId, index) => ({
            kind: 'membership-removed',
            body: {
              actor: 'system:organization-membership',
              org_id: orgId,
              change: 'removed',
              notify: [],
              subject: userId,
              source_version: 41 + index,
            },
          })),
        });
      } finally {
        process.env = previous;
        await clearAuthority(userId);
      }
    });

    test('membership-removed: an enrolled user loses every membership under one prepared hold', async () => {
      const { userId, organizationIds } = await offboardTwoSiblings();
      await db
        .insert(uts_web_authority_versions)
        .values({ stream: 'user', subject: userId, source_version: 40, hold_required: true });
      const previous = process.env;
      process.env = { ...previous, ...authorityEnv };
      enableBrowserSessions();
      try {
        const first = await revokeAllDirectoryMemberships(externalId, { directoryId });
        const replay = await revokeAllDirectoryMemberships(externalId, { directoryId });

        expect(first.revokedOrganizationIds.toSorted()).toEqual(organizationIds);
        expect(replay.revokedOrganizationIds).toEqual([]);
        await expect(
          db
            .select({ id: organization_memberships.organization_id })
            .from(organization_memberships)
            .where(eq(organization_memberships.kilo_user_id, userId))
        ).resolves.toEqual([]);
        // The hold, not the outbox, carries an enrolled subject's effects.
        await expect(
          db
            .select({ id: uts_web_authority_outbox.operation_id })
            .from(uts_web_authority_outbox)
            .where(eq(uts_web_authority_outbox.subject, userId))
        ).resolves.toEqual([]);
        const [version] = await db
          .select({ source_version: uts_web_authority_versions.source_version })
          .from(uts_web_authority_versions)
          .where(eq(uts_web_authority_versions.subject, userId));
        expect(version?.source_version).toBe(43);
        const [intent] = await db
          .select({
            phase: uts_web_authority_intents.phase,
            request: uts_web_authority_intents.request,
          })
          .from(uts_web_authority_intents)
          .where(eq(uts_web_authority_intents.subject, userId));
        expect(intent?.phase).toBe('committed');
        expect(intent?.request).toMatchObject({
          subject: userId,
          predecessor_version: 40,
          effects: first.revokedOrganizationIds.map((organizationId, index) => ({
            kind: 'membership-removed',
            body: {
              actor: 'system:organization-membership',
              org_id: organizationId,
              change: 'removed',
              notify: [],
              subject: userId,
              source_version: 41 + index,
            },
          })),
        });
      } finally {
        process.env = previous;
        await clearAuthority(userId);
      }
    });
  });

  test.each([true, false])(
    'revokes a group whose parent directory is unbound (parent member: %s)',
    async parentMember => {
      const parentId = await seedOrganization();
      const childId = await seedSubOrganization();
      const userId = await seedUser();
      await addDirectoryMembership({ directoryGroupId, externalId });
      await db
        .update(organizations)
        .set({ directory_id: null })
        .where(eq(organizations.id, parentId));
      if (!parentMember) {
        await db
          .delete(organization_memberships)
          .where(
            and(
              eq(organization_memberships.organization_id, parentId),
              eq(organization_memberships.kilo_user_id, userId)
            )
          );
      }

      // The unbound row no longer owns the directory, so the group is revoked
      // but the parent membership is not a directory membership to revoke.
      await expect(revokeAllDirectoryMemberships(externalId, { directoryId })).resolves.toEqual({
        kiloUserId: userId,
        revokedOrganizationIds: [childId],
      });
      const remaining = await db
        .select({ id: organization_memberships.organization_id })
        .from(organization_memberships)
        .where(eq(organization_memberships.kilo_user_id, userId));
      expect(remaining).toEqual(parentMember ? [{ id: parentId }] : []);
    }
  );

  test('does not revoke a reparented group parent that does not own the directory', async () => {
    const ownerParentId = await seedOrganization();
    const childId = await seedSubOrganization();
    const userId = await seedUser();
    const unrelatedParent = await createOrganization(`Unrelated parent ${suffix}`, null);
    trackOrganization(unrelatedParent.id);
    await addDirectoryMembership({ directoryGroupId, externalId });
    await addUserToOrganization(unrelatedParent.id, userId, 'member');
    await db
      .update(organizations)
      .set({ parent_organization_id: unrelatedParent.id })
      .where(eq(organizations.id, childId));

    const result = await revokeAllDirectoryMemberships(externalId, { directoryId });

    expect(result.revokedOrganizationIds.toSorted()).toEqual([ownerParentId, childId].toSorted());
    const remaining = await db
      .select({ organizationId: organization_memberships.organization_id })
      .from(organization_memberships)
      .where(eq(organization_memberships.kilo_user_id, userId));
    expect(remaining).toEqual([{ organizationId: unrelatedParent.id }]);
  });

  test('a user holding only the parent membership of a directory organization loses it', async () => {
    const parentId = await seedOrganization();
    await seedSubOrganization();
    const userId = await seedUser();
    await addDirectoryMembership({ directoryGroupId, externalId });

    // The group went first — a disbanded group, or a `dsync.group.deleted` that
    // arrived before the user's deletion. The user now holds no live group
    // membership at all, only the enterprise one, so the parents of the groups
    // being left are an empty set and the directory organization itself is the
    // only candidate. Missing it would leave a deleted directory user inside
    // the enterprise organization.
    await deleteDirectorySubOrganization(directoryGroupId);

    const result = await revokeAllDirectoryMemberships(externalId, { directoryId });

    expect(result).toEqual({ kiloUserId: userId, revokedOrganizationIds: [parentId] });

    // The soft-deleted group keeps its membership row, which is not this
    // function's to clean up; what matters is that no live organization does.
    const remaining = await db
      .select({ organizationId: organization_memberships.organization_id })
      .from(organization_memberships)
      .innerJoin(organizations, eq(organizations.id, organization_memberships.organization_id))
      .where(
        and(eq(organization_memberships.kilo_user_id, userId), isNull(organizations.deleted_at))
      );
    expect(remaining).toEqual([]);
  });

  test('revokes KiloClaw instances for every revoked organization', async () => {
    const parentId = await seedOrganization();
    const childId = await seedSubOrganization();
    const userId = await seedUser();
    await addDirectoryMembership({ directoryGroupId, externalId });

    const [childInstance, parentInstance, personalInstance] = await db
      .insert(kiloclaw_instances)
      .values([
        { user_id: userId, sandbox_id: `child-${crypto.randomUUID()}`, organization_id: childId },
        { user_id: userId, sandbox_id: `parent-${crypto.randomUUID()}`, organization_id: parentId },
        { user_id: userId, sandbox_id: `personal-${crypto.randomUUID()}` },
      ])
      .returning({ id: kiloclaw_instances.id });

    const result = await revokeAllDirectoryMemberships(externalId, { directoryId });

    expect(result.revokedOrganizationIds.toSorted()).toEqual([parentId, childId].toSorted());
    const rows = await db
      .select({ id: kiloclaw_instances.id, destroyedAt: kiloclaw_instances.destroyed_at })
      .from(kiloclaw_instances)
      .where(
        inArray(kiloclaw_instances.id, [childInstance.id, parentInstance.id, personalInstance.id])
      );
    const destroyedAt = new Map(rows.map(row => [row.id, row.destroyedAt]));
    expect(destroyedAt.get(childInstance.id)).not.toBeNull();
    expect(destroyedAt.get(parentInstance.id)).not.toBeNull();
    expect(destroyedAt.get(personalInstance.id)).toBeNull();

    expect(mockDestroy).toHaveBeenCalledTimes(2);
  });

  test('an unknown directory user converges with an empty list', async () => {
    await seedOrganization();
    await seedSubOrganization();
    const absentExternalId = `directory_user_absent_${suffix}`;

    // Nothing to revoke is the state the event asserts, so this must not
    // conflict and must not provision the departing user.
    const result = await revokeAllDirectoryMemberships(absentExternalId, { directoryId });

    expect(result).toEqual({ kiloUserId: null, revokedOrganizationIds: [] });

    const users = await db
      .select({ id: kilocode_users.id })
      .from(kilocode_users)
      .where(eq(kilocode_users.external_id, absentExternalId));
    expect(users).toEqual([]);
  });

  test('a replay reports an empty list', async () => {
    await seedOrganization();
    await seedSubOrganization();
    const userId = await seedUser();
    await addDirectoryMembership({ directoryGroupId, externalId });

    const first = await revokeAllDirectoryMemberships(externalId, { directoryId });
    const replay = await revokeAllDirectoryMemberships(externalId, { directoryId });

    expect(first.revokedOrganizationIds.length).toBe(2);
    expect(replay).toEqual({ kiloUserId: userId, revokedOrganizationIds: [] });
  });

  test('a membership in a sub-organization with no directory group binding is left alone', async () => {
    const parentId = await seedOrganization();
    const childId = await seedSubOrganization();
    const userId = await seedUser();
    await addDirectoryMembership({ directoryGroupId, externalId });

    // The customer created this one, so it is not the directory's to revoke.
    const manual = await createChildOrganization(`manual-${suffix}`, parentId);
    trackOrganization(manual.id);
    await addUserToOrganization(manual.id, userId, 'member');

    const result = await revokeAllDirectoryMemberships(externalId, { directoryId });

    expect(result.revokedOrganizationIds.toSorted()).toEqual([parentId, childId].toSorted());

    const remaining = await db
      .select({ organizationId: organization_memberships.organization_id })
      .from(organization_memberships)
      .where(eq(organization_memberships.kilo_user_id, userId));
    expect(remaining.map(row => row.organizationId)).toEqual([manual.id]);
  });

  test('a membership under another directory survives, tombstone-free', async () => {
    const parentId = await seedOrganization();
    const childId = await seedSubOrganization();
    const userId = await seedUser();
    await addDirectoryMembership({ directoryGroupId, externalId });

    // A second enterprise, with its own directory and its own group. Nothing
    // stops the account from holding a membership here: the administrator-add,
    // seat-assignment, and invitation-acceptance paths all write a membership
    // without consulting `directory_id`, so `addUserToOrganization` is how such
    // a row really appears.
    const otherDirectoryId = `directory_other_${suffix}`;
    const otherParent = await upsertDirectoryOrganization(otherDirectoryId, {
      workOSOrganizationId: `org_other_${suffix}`,
      name: `Other Org ${suffix}`,
    });
    trackOrganization(otherParent.id);
    const otherGroup = await upsertDirectorySubOrganization(`directory_group_other_${suffix}`, {
      directoryId: otherDirectoryId,
      directoryIdpId: `idp_group_other_${suffix}`,
      name: `other-users-${suffix}`,
    });
    trackOrganization(otherGroup.id);
    await addUserToOrganization(otherParent.id, userId, 'member');
    await addUserToOrganization(otherGroup.id, userId, 'member');

    const result = await revokeAllDirectoryMemberships(externalId, { directoryId });

    // Only the emitting directory's organizations.
    expect(result.revokedOrganizationIds.toSorted()).toEqual([parentId, childId].toSorted());

    const remaining = await db
      .select({ organizationId: organization_memberships.organization_id })
      .from(organization_memberships)
      .where(eq(organization_memberships.kilo_user_id, userId));
    expect(remaining.map(row => row.organizationId).toSorted()).toEqual(
      [otherParent.id, otherGroup.id].toSorted()
    );

    // The irrecoverable half: `removeUserFromOrganization` writes a removal
    // tombstone, and under Membership Admission rule 4 a tombstone blocks
    // ordinary SSO JIT provisioning from restoring the membership. A stray
    // tombstone here would fence the user out of the other tenant, not merely
    // delete a row an administrator could re-add.
    const tombstones = await db
      .select({ organizationId: organization_membership_removals.organization_id })
      .from(organization_membership_removals)
      .where(
        and(
          eq(organization_membership_removals.kilo_user_id, userId),
          inArray(organization_membership_removals.organization_id, [otherParent.id, otherGroup.id])
        )
      );
    expect(tombstones).toEqual([]);
  });

  test('a user in many groups is revoked in one transaction', async () => {
    const parentId = await seedOrganization();
    const firstChildId = await seedSubOrganization();
    const userId = await seedUser();
    await addDirectoryMembership({ directoryGroupId, externalId });

    // Enough groups that a transaction and a session-invalidation round trip
    // apiece would not fit the Worker's 15s request budget. One call must
    // finish the revocation: a partial one that reported success would leave
    // the departed user holding seats the next event never revisits.
    const groupIds = [firstChildId];
    for (let index = 0; index < 11; index += 1) {
      const groupKey = `directory_group_${index}_${suffix}`;
      const group = await upsertDirectorySubOrganization(groupKey, {
        directoryId,
        directoryIdpId: `idp_group_${index}_${suffix}`,
        name: `team-${index}-${suffix}`,
      });
      trackOrganization(group.id);
      groupIds.push(group.id);
      await addDirectoryMembership({ directoryGroupId: groupKey, externalId });
    }

    // The row counts alone do not distinguish this from the per-group
    // implementation that preceded it — the same memberships end up deleted
    // either way. What changed is *how*: one transaction for every deletion,
    // with the outbound session-invalidation calls outside it. That is what
    // keeps a user in many groups inside the Worker's 15s budget, so it is
    // what this asserts.
    //
    // `invalidateMemberSessionAccess` is not spied on: it is an ES module
    // export, so `jest.spyOn` cannot redefine it. The transaction count is
    // the observable that separates the two implementations — the previous
    // one opened one per group, and each of those also awaited its own
    // invalidation inside `removeUserFromOrganization`.
    const transactionSpy = jest.spyOn(db, 'transaction');

    const result = await revokeAllDirectoryMemberships(externalId, { directoryId });

    expect(result.revokedOrganizationIds.toSorted()).toEqual([parentId, ...groupIds].toSorted());

    const remaining = await db
      .select({ organizationId: organization_memberships.organization_id })
      .from(organization_memberships)
      .where(eq(organization_memberships.kilo_user_id, userId));
    expect(remaining).toEqual([]);

    // One transaction for all 13 revocations, not one apiece. The per-group
    // implementation opened 13, each awaiting its own session-invalidation
    // round trip inside `removeUserFromOrganization`, which is what could
    // exceed the Worker's request budget.
    expect(transactionSpy).toHaveBeenCalledTimes(1);

    transactionSpy.mockRestore();
  });
});

describe('deleteDirectorySubOrganization', () => {
  test('soft-deletes the sub-organization and is idempotent', async () => {
    await seedOrganization();
    const childId = await seedSubOrganization();

    const first = await deleteDirectorySubOrganization(directoryGroupId);
    expect(first).toEqual({ id: childId, deleted: true });

    const [row] = await db.select().from(organizations).where(eq(organizations.id, childId));
    expect(row.deleted_at).not.toBeNull();

    // A replayed deletion finds no live row, which is the idempotent repeat.
    const replay = await deleteDirectorySubOrganization(directoryGroupId);
    expect(replay.deleted).toBe(false);
  });

  test('revokes sessions and tears down KiloClaw instances for the deleted group only', async () => {
    const parentId = await seedOrganization();
    const childId = await seedSubOrganization();
    const [manualChildId] = await seedManualChildren(parentId, 1, 'manual-sibling');
    const { id: userId } = await insertTestUser({
      google_user_email: `delete-sub-${suffix}@example.test`,
    });
    createdUserIds.push(userId);
    await addUserToOrganization(parentId, userId, 'member');
    await addUserToOrganization(childId, userId, 'member');
    await addUserToOrganization(manualChildId, userId, 'member');

    const [childInstance, parentInstance, manualInstance, personalInstance] = await db
      .insert(kiloclaw_instances)
      .values([
        { user_id: userId, sandbox_id: `child-${randomUUID()}`, organization_id: childId },
        { user_id: userId, sandbox_id: `parent-${randomUUID()}`, organization_id: parentId },
        {
          user_id: userId,
          sandbox_id: `manual-${randomUUID()}`,
          organization_id: manualChildId,
        },
        { user_id: userId, sandbox_id: `personal-${randomUUID()}` },
      ])
      .returning({ id: kiloclaw_instances.id });

    await expect(deleteDirectorySubOrganization(directoryGroupId)).resolves.toEqual({
      id: childId,
      deleted: true,
    });

    const rows = await db
      .select({ id: kiloclaw_instances.id, destroyedAt: kiloclaw_instances.destroyed_at })
      .from(kiloclaw_instances)
      .where(
        inArray(kiloclaw_instances.id, [
          childInstance.id,
          parentInstance.id,
          manualInstance.id,
          personalInstance.id,
        ])
      );
    const destroyedAt = new Map(rows.map(row => [row.id, row.destroyedAt]));
    expect(destroyedAt.get(childInstance.id)).not.toBeNull();
    expect(destroyedAt.get(parentInstance.id)).toBeNull();
    expect(destroyedAt.get(manualInstance.id)).toBeNull();
    expect(destroyedAt.get(personalInstance.id)).toBeNull();

    expect(mockDestroy).toHaveBeenCalledTimes(1);
    expect(mockDestroy).toHaveBeenCalledWith(
      userId,
      childInstance.id,
      expect.objectContaining({
        reason: 'org_member_cleanup',
        signal: expect.any(AbortSignal),
      })
    );
    expect(invalidateOrganizationSessionAccess).toHaveBeenCalledTimes(1);
    expect(invalidateOrganizationSessionAccess).toHaveBeenCalledWith(userId, childId, {
      allSessions: true,
    });
    expect(closeCloudAgentOrgStreams).toHaveBeenCalledTimes(1);
    expect(closeCloudAgentOrgStreams).toHaveBeenCalledWith(userId, childId);

    jest.mocked(invalidateOrganizationSessionAccess).mockClear();
    jest.mocked(closeCloudAgentOrgStreams).mockClear();
    mockDestroy.mockClear();

    const replay = await deleteDirectorySubOrganization(directoryGroupId);
    expect(replay.deleted).toBe(false);
    expect(mockDestroy).not.toHaveBeenCalled();
    expect(invalidateOrganizationSessionAccess).not.toHaveBeenCalled();
    expect(closeCloudAgentOrgStreams).not.toHaveBeenCalled();
  });

  test('revokes sessions and closes streams for parent-role members inheriting the deleted group', async () => {
    const parentId = await seedOrganization();
    const childId = await seedSubOrganization();
    const parentAdmin = await insertTestUser({
      google_user_email: `sub-inherited-admin-${suffix}@example.test`,
    });
    const plainParentMember = await insertTestUser({
      google_user_email: `sub-inherited-member-${suffix}@example.test`,
    });
    createdUserIds.push(parentAdmin.id, plainParentMember.id);
    await addUserToOrganization(parentId, parentAdmin.id, 'admin');
    await addUserToOrganization(parentId, plainParentMember.id, 'member');

    await expect(deleteDirectorySubOrganization(directoryGroupId)).resolves.toEqual({
      id: childId,
      deleted: true,
    });

    expect(invalidateOrganizationSessionAccess).toHaveBeenCalledTimes(1);
    expect(invalidateOrganizationSessionAccess).toHaveBeenCalledWith(parentAdmin.id, childId, {
      allSessions: true,
    });
    expect(closeCloudAgentOrgStreams).toHaveBeenCalledTimes(1);
    expect(closeCloudAgentOrgStreams).toHaveBeenCalledWith(parentAdmin.id, childId);
  });

  test('evicts the organization entitlement cache entry after soft-deleting the group', async () => {
    await seedOrganization();
    const childId = await seedSubOrganization();
    await expect(readCachedOrganizationEntitlement(childId)).resolves.not.toBeNull();

    await deleteDirectorySubOrganization(directoryGroupId);

    await expect(readCachedOrganizationEntitlement(childId)).resolves.toBeNull();
  });

  test('still revokes sessions and tears down instances when family unlink fails', async () => {
    await seedOrganization();
    const childId = await seedSubOrganization();
    const { id: userId } = await insertTestUser({
      google_user_email: `sub-unlink-fail-${suffix}@example.test`,
    });
    createdUserIds.push(userId);
    await addUserToOrganization(childId, userId, 'member');
    const [childInstance] = await db
      .insert(kiloclaw_instances)
      .values({
        user_id: userId,
        sandbox_id: `sub-unlink-${randomUUID()}`,
        organization_id: childId,
      })
      .returning({ id: kiloclaw_instances.id });
    jest
      .mocked(disconnectLeavingFamilyReviewLinks)
      .mockRejectedValueOnce(new Error('unlink failed'));
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await expect(deleteDirectorySubOrganization(directoryGroupId)).resolves.toEqual({
        id: childId,
        deleted: true,
      });
    } finally {
      errorSpy.mockRestore();
    }

    expect(invalidateOrganizationSessionAccess).toHaveBeenCalledWith(userId, childId, {
      allSessions: true,
    });
    expect(closeCloudAgentOrgStreams).toHaveBeenCalledWith(userId, childId);
    expect(mockDestroy).toHaveBeenCalledWith(
      userId,
      childInstance.id,
      expect.objectContaining({
        reason: 'org_member_cleanup',
        signal: expect.any(AbortSignal),
      })
    );
  });

  test('releases a manually bound child instead of deleting it', async () => {
    const parentId = await seedOrganization();
    const child = await createChildOrganization(`Bound Child ${suffix}`, parentId);
    trackOrganization(child.id);
    await bindDirectorySubOrganization({
      organizationId: child.id,
      directoryId,
      directoryGroupId,
      directoryIdpId,
      expectedParentOrganizationId: parentId,
      requiredParentOrganizationId: parentId,
      markAdopted: true,
    });

    await expect(deleteDirectorySubOrganization(directoryGroupId)).resolves.toEqual({
      id: child.id,
      deleted: true,
    });

    const [row] = await db.select().from(organizations).where(eq(organizations.id, child.id));
    expect(row.deleted_at).toBeNull();
    expect(row.directory_id).toBeNull();
    expect(row.directory_group_id).toBeNull();
    expect(row.directory_idp_id).toBeNull();
    expect(row.directory_adopted_at).toBeNull();
  });

  test('a soft-deleted group releases its binding for a new sub-organization', async () => {
    const parentId = await seedOrganization();
    const firstChildId = await seedSubOrganization();
    await deleteDirectorySubOrganization(directoryGroupId);

    // The unique index is partial on `deleted_at IS NULL`, so the same group id
    // can bind again after a disconnect and reconnect.
    const rebound = await upsertDirectorySubOrganization(directoryGroupId, {
      directoryId,
      directoryIdpId,
      name: `kilo-users-${suffix}`,
    });
    trackOrganization(rebound.id);

    expect(rebound.created).toBe(true);
    expect(rebound.id).not.toBe(firstChildId);

    const [row] = await db.select().from(organizations).where(eq(organizations.id, rebound.id));
    expect(row.parent_organization_id).toBe(parentId);
  });
});

describe('directory disconnect and gateway organization profiles', () => {
  test('profile publication and disconnect follow UUID order with a lower-id group', async () => {
    const { rootId, groupId } = await seedDirectoryProfileHierarchy(null);
    jest.mocked(createAnthropicUserProfile).mockResolvedValueOnce('uprof_published');
    let publication: Promise<string | null> | undefined;
    let disconnect: Promise<DirectorySyncDeleteResult> | undefined;
    try {
      await db.transaction(async tx => {
        await tx.select().from(organizations).where(eq(organizations.id, groupId)).for('update');
        publication = ensureAnthropicUserProfile({
          kind: 'organization',
          organizationId: rootId,
          rootOrganizationId: rootId,
        });
        void publication.catch(() => undefined);
        const publisherPid = await blockedBackend(await backendPid(tx));

        // The old publisher holds the root while it waits on the lower UUID.
        // The disconnect writer uses the opposite order. NOWAIT exposes that
        // inversion without letting the test itself force a deadlock victim.
        await tx
          .select()
          .from(organizations)
          .where(eq(organizations.id, rootId))
          .for('update', { noWait: true });

        disconnect = deleteDirectoryOrganization(directoryId);
        void disconnect.catch(() => undefined);
        await blockedBackend(publisherPid);
      });
      await expect(publication).resolves.toBe('uprof_published');
      await expect(disconnect).resolves.toEqual({ id: rootId, deleted: true });
    } finally {
      await Promise.allSettled([publication, disconnect]);
    }

    const rows = await db
      .select()
      .from(organizations)
      .where(inArray(organizations.id, [rootId, groupId]));
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.deleted_at).not.toBeNull();
      expect(row.anthropic_user_profile_id).toBeNull();
    }
  });

  test('profile sharing re-reads the root after waiting on a lower-id group', async () => {
    const { rootId, groupId } = await seedDirectoryProfileHierarchy('uprof_old');
    let pending: Promise<string | null> | undefined;
    try {
      await db.transaction(async tx => {
        await tx.select().from(organizations).where(eq(organizations.id, groupId)).for('update');
        pending = ensureAnthropicUserProfile({
          kind: 'organization',
          organizationId: groupId,
          rootOrganizationId: rootId,
        });
        void pending.catch(() => undefined);
        await blockedBackend(await backendPid(tx));
        await tx
          .update(organizations)
          .set({ anthropic_user_profile_id: 'uprof_current' })
          .where(eq(organizations.id, rootId));
      });
      await expect(pending).resolves.toBe('uprof_current');
    } finally {
      await pending?.catch(() => undefined);
    }
    expect(createAnthropicUserProfile).not.toHaveBeenCalled();
    const [group] = await db.select().from(organizations).where(eq(organizations.id, groupId));
    expect(group.anthropic_user_profile_id).toBe('uprof_current');
  });

  test('a waiting profile publication does not block another directory create or disconnect', async () => {
    const { rootId } = await seedDirectoryProfileHierarchy(null);
    // A second, unrelated tenant with its own directory.
    const otherDirectoryId = `directory_other_${suffix}`;
    const otherRootId = trackOrganization(randomUUID());
    await db.insert(organizations).values({
      id: otherRootId,
      name: `Other root ${suffix}`,
      directory_id: otherDirectoryId,
    });
    jest.mocked(createAnthropicUserProfile).mockResolvedValueOnce('uprof_waiting');

    const { promise: locked, resolve: signalLocked } = Promise.withResolvers<void>();
    const { promise: release, resolve: allowRelease } = Promise.withResolvers<void>();
    let holderPid = 0;
    const holder = db.transaction(async tx => {
      await tx.select().from(organizations).where(eq(organizations.id, rootId)).for('update');
      holderPid = await backendPid(tx);
      signalLocked();
      await release;
    });
    await locked;

    const publishing = ensureAnthropicUserProfile({
      kind: 'organization',
      organizationId: rootId,
      rootOrganizationId: rootId,
    });
    try {
      await blockedBackend(holderPid);
      // Neither the SCIM group create nor the disconnect needs the waiting
      // tenant's root; only the publisher's own rows are held.
      const child = await createChildOrganization(`other group ${suffix}`, otherRootId);
      trackOrganization(child.id);
      await expect(deleteDirectoryOrganization(otherDirectoryId)).resolves.toEqual({
        id: otherRootId,
        deleted: true,
      });
    } finally {
      allowRelease();
      await holder;
    }
    await expect(publishing).resolves.toBe('uprof_waiting');
  }, 15_000);
});

describe('deleteDirectoryOrganization', () => {
  test('a directory disconnect soft-deletes the organization and its groups', async () => {
    const parentId = await seedOrganization();
    const childId = await seedSubOrganization();

    const result = await deleteDirectoryOrganization(directoryId);

    // A sub-organization carries its parent's `directory_id`, so the match must
    // resolve the unparented row rather than whichever row the index returns.
    expect(result).toEqual({ id: parentId, deleted: true });

    // Children go with the parent: a live group under a deleted organization
    // would keep matching group events for a directory that no longer exists.
    const live = await db
      .select({ id: organizations.id })
      .from(organizations)
      .where(and(eq(organizations.directory_id, directoryId), isNull(organizations.deleted_at)));
    expect(live).toEqual([]);

    const [child] = await db.select().from(organizations).where(eq(organizations.id, childId));
    expect(child.deleted_at).not.toBeNull();

    const replay = await deleteDirectoryOrganization(directoryId);
    expect(replay.deleted).toBe(false);
  });

  test('leaves a customer-created sub-organization intact', async () => {
    const parentId = await seedOrganization();
    const groupId = await seedSubOrganization();
    const manual = await createChildOrganization(`manual-${suffix}`, parentId);
    trackOrganization(manual.id);

    await deleteDirectoryOrganization(directoryId);

    // `markOrganizationAsDeleted` hard-deletes an organization's
    // `cloud_agent_environments` and `provider_oauth_attempts`, so sweeping a
    // customer's own sub-organization into a directory disconnect would destroy
    // rows no reconnect could restore.
    const [manualRow] = await db
      .select({ deletedAt: organizations.deleted_at })
      .from(organizations)
      .where(eq(organizations.id, manual.id));
    expect(manualRow.deletedAt).toBeNull();

    const [groupRow] = await db
      .select({ deletedAt: organizations.deleted_at })
      .from(organizations)
      .where(eq(organizations.id, groupId));
    expect(groupRow.deletedAt).not.toBeNull();
  });

  test('disconnects review links for stranded customer-created sub-organizations on root deletion', async () => {
    const parentId = await seedOrganization();
    const groupId = await seedSubOrganization();
    const [firstStrandedId, secondStrandedId] = await seedManualChildren(parentId, 2, 'stranded');
    jest
      .mocked(disconnectLeavingFamilyReviewLinks)
      .mockRejectedValueOnce(new Error('unlink failed'));
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await expect(deleteDirectoryOrganization(directoryId)).resolves.toEqual({
        id: parentId,
        deleted: true,
      });
    } finally {
      errorSpy.mockRestore();
    }

    const calls = jest.mocked(disconnectLeavingFamilyReviewLinks).mock.calls.map(([arg]) => arg);
    expect(calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ organizationId: parentId, previousRootOrganizationId: parentId }),
        expect.objectContaining({ organizationId: groupId, previousRootOrganizationId: parentId }),
        expect.objectContaining({
          organizationId: firstStrandedId,
          previousRootOrganizationId: parentId,
        }),
        expect.objectContaining({
          organizationId: secondStrandedId,
          previousRootOrganizationId: parentId,
        }),
      ])
    );
  });

  test('does not disconnect review links for unbound children when releasing an adopted root', async () => {
    const adoptedDomain = `disconnect-adopted-stranded-${suffix}.test`;
    const adoptedRoot = await createOrganization(`Adopted Root ${suffix}`, null);
    trackOrganization(adoptedRoot.id);
    await db
      .insert(organization_sso_domains)
      .values({ organization_id: adoptedRoot.id, domain: adoptedDomain });
    getWorkOsOrganization.mockResolvedValue({
      id: workOSOrganizationId,
      externalId: null,
      domains: [{ domain: adoptedDomain, state: 'verified', verificationStrategy: 'dns' }],
    });
    await expect(
      upsertDirectoryOrganization(directoryId, {
        workOSOrganizationId,
        name: `Ignored ${suffix}`,
      })
    ).resolves.toEqual({ id: adoptedRoot.id, created: false });
    const [unboundChildId] = await seedManualChildren(adoptedRoot.id, 1, 'adopted-stranded');

    await expect(deleteDirectoryOrganization(directoryId)).resolves.toEqual({
      id: adoptedRoot.id,
      deleted: true,
    });

    const calls = jest.mocked(disconnectLeavingFamilyReviewLinks).mock.calls.map(([arg]) => arg);
    expect(calls).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ organizationId: unboundChildId })])
    );
  });

  test('releases an adopted root and a manually bound child without deleting them', async () => {
    const adoptedDomain = `disconnect-adopted-${suffix}.test`;
    const adoptedRoot = await createOrganization(`Adopted Root ${suffix}`, null);
    trackOrganization(adoptedRoot.id);
    await db
      .insert(organization_sso_domains)
      .values({ organization_id: adoptedRoot.id, domain: adoptedDomain });
    getWorkOsOrganization.mockResolvedValue({
      id: workOSOrganizationId,
      externalId: null,
      domains: [{ domain: adoptedDomain, state: 'verified', verificationStrategy: 'dns' }],
    });
    await expect(
      upsertDirectoryOrganization(directoryId, {
        workOSOrganizationId,
        name: `Ignored ${suffix}`,
      })
    ).resolves.toEqual({ id: adoptedRoot.id, created: false });

    const manualGroupId = `directory_group_manual_${suffix}`;
    const manualChild = await createChildOrganization(`Manual Child ${suffix}`, adoptedRoot.id);
    trackOrganization(manualChild.id);
    await bindDirectorySubOrganization({
      organizationId: manualChild.id,
      directoryId,
      directoryGroupId: manualGroupId,
      directoryIdpId: `idp_manual_${suffix}`,
      expectedParentOrganizationId: adoptedRoot.id,
      requiredParentOrganizationId: adoptedRoot.id,
      markAdopted: true,
    });

    const directoryChild = await upsertDirectorySubOrganization(directoryGroupId, {
      directoryId,
      directoryIdpId,
      name: `Directory Child ${suffix}`,
    });
    trackOrganization(directoryChild.id);

    const member = await insertTestUser({
      google_user_email: `disconnect-member-${suffix}@${adoptedDomain}`,
    });
    createdUserIds.push(member.id);
    await addUserToOrganization(adoptedRoot.id, member.id, 'member');
    await addUserToOrganization(manualChild.id, member.id, 'member');

    const [adoptedInstance, manualInstance, directoryInstance] = await db
      .insert(kiloclaw_instances)
      .values([
        {
          user_id: member.id,
          sandbox_id: `adopted-${randomUUID()}`,
          organization_id: adoptedRoot.id,
        },
        {
          user_id: member.id,
          sandbox_id: `manual-${randomUUID()}`,
          organization_id: manualChild.id,
        },
        {
          user_id: member.id,
          sandbox_id: `directory-${randomUUID()}`,
          organization_id: directoryChild.id,
        },
      ])
      .returning({ id: kiloclaw_instances.id });

    await expect(deleteDirectoryOrganization(directoryId)).resolves.toEqual({
      id: adoptedRoot.id,
      deleted: true,
    });

    const instanceRows = await db
      .select({ id: kiloclaw_instances.id, destroyedAt: kiloclaw_instances.destroyed_at })
      .from(kiloclaw_instances)
      .where(
        inArray(kiloclaw_instances.id, [
          adoptedInstance.id,
          manualInstance.id,
          directoryInstance.id,
        ])
      );
    const instanceDestroyedAt = new Map(instanceRows.map(row => [row.id, row.destroyedAt]));
    expect(instanceDestroyedAt.get(adoptedInstance.id)).toBeNull();
    expect(instanceDestroyedAt.get(manualInstance.id)).toBeNull();
    expect(instanceDestroyedAt.get(directoryInstance.id)).not.toBeNull();
    expect(mockDestroy).toHaveBeenCalledTimes(1);
    expect(mockDestroy).toHaveBeenCalledWith(
      member.id,
      directoryInstance.id,
      expect.objectContaining({
        reason: 'org_member_cleanup',
        signal: expect.any(AbortSignal),
      })
    );
    expect(invalidateOrganizationSessionAccess).not.toHaveBeenCalled();
    expect(closeCloudAgentOrgStreams).not.toHaveBeenCalled();

    const rows = await db
      .select({
        id: organizations.id,
        deletedAt: organizations.deleted_at,
        directoryId: organizations.directory_id,
        directoryGroupId: organizations.directory_group_id,
        directoryIdpId: organizations.directory_idp_id,
        externalOrgId: organizations.external_org_id,
        adoptedAt: organizations.directory_adopted_at,
      })
      .from(organizations)
      .where(inArray(organizations.id, [adoptedRoot.id, manualChild.id, directoryChild.id]));
    const byId = new Map(rows.map(row => [row.id, row]));

    expect(byId.get(adoptedRoot.id)).toEqual({
      id: adoptedRoot.id,
      deletedAt: null,
      directoryId: null,
      directoryGroupId: null,
      directoryIdpId: null,
      externalOrgId: null,
      adoptedAt: null,
    });
    expect(byId.get(manualChild.id)).toEqual({
      id: manualChild.id,
      deletedAt: null,
      directoryId: null,
      directoryGroupId: null,
      directoryIdpId: null,
      externalOrgId: null,
      adoptedAt: null,
    });
    expect(byId.get(directoryChild.id)?.deletedAt).not.toBeNull();

    const memberships = await db
      .select({ organizationId: organization_memberships.organization_id })
      .from(organization_memberships)
      .where(eq(organization_memberships.kilo_user_id, member.id));
    expect(memberships.map(row => row.organizationId).toSorted()).toEqual(
      [adoptedRoot.id, manualChild.id].toSorted()
    );

    await expect(deleteDirectoryOrganization(directoryId)).resolves.toEqual({
      id: '',
      deleted: false,
    });
  });

  test('soft-deletes the organization and its groups together', async () => {
    const parentId = await seedOrganization();
    const groupId = await seedSubOrganization();

    await deleteDirectoryOrganization(directoryId);

    // One transaction: committing the parent first would make a retry find no
    // live unparented row, report nothing deleted, and never reach the groups —
    // whose `directory_id` keeps matching group events.
    const rows = await db
      .select({ id: organizations.id, deletedAt: organizations.deleted_at })
      .from(organizations)
      .where(inArray(organizations.id, [parentId, groupId]));
    expect(rows).toHaveLength(2);
    expect(rows.every(row => row.deletedAt !== null)).toBe(true);
  });

  test('revokes sessions and tears down KiloClaw instances for the deleted hierarchy only', async () => {
    const parentId = await seedOrganization();
    const groupId = await seedSubOrganization();
    const [manualChildId] = await seedManualChildren(parentId, 1, 'manual');
    const { id: userId } = await insertTestUser({
      google_user_email: `delete-org-${suffix}@example.test`,
    });
    createdUserIds.push(userId);
    await addUserToOrganization(parentId, userId, 'member');
    await addUserToOrganization(groupId, userId, 'member');
    await addUserToOrganization(manualChildId, userId, 'member');

    const [parentInstance, groupInstance, manualInstance, personalInstance] = await db
      .insert(kiloclaw_instances)
      .values([
        { user_id: userId, sandbox_id: `parent-${randomUUID()}`, organization_id: parentId },
        { user_id: userId, sandbox_id: `group-${randomUUID()}`, organization_id: groupId },
        {
          user_id: userId,
          sandbox_id: `manual-${randomUUID()}`,
          organization_id: manualChildId,
        },
        { user_id: userId, sandbox_id: `personal-${randomUUID()}` },
      ])
      .returning({ id: kiloclaw_instances.id });

    await expect(deleteDirectoryOrganization(directoryId)).resolves.toEqual({
      id: parentId,
      deleted: true,
    });

    const rows = await db
      .select({ id: kiloclaw_instances.id, destroyedAt: kiloclaw_instances.destroyed_at })
      .from(kiloclaw_instances)
      .where(
        inArray(kiloclaw_instances.id, [
          parentInstance.id,
          groupInstance.id,
          manualInstance.id,
          personalInstance.id,
        ])
      );
    const destroyedAt = new Map(rows.map(row => [row.id, row.destroyedAt]));
    expect(destroyedAt.get(parentInstance.id)).not.toBeNull();
    expect(destroyedAt.get(groupInstance.id)).not.toBeNull();
    expect(destroyedAt.get(manualInstance.id)).toBeNull();
    expect(destroyedAt.get(personalInstance.id)).toBeNull();

    expect(mockDestroy).toHaveBeenCalledTimes(2);
    expect(mockDestroy).toHaveBeenCalledWith(
      userId,
      parentInstance.id,
      expect.objectContaining({
        reason: 'org_member_cleanup',
        signal: expect.any(AbortSignal),
      })
    );
    expect(mockDestroy).toHaveBeenCalledWith(
      userId,
      groupInstance.id,
      expect.objectContaining({
        reason: 'org_member_cleanup',
        signal: expect.any(AbortSignal),
      })
    );
    expect(invalidateOrganizationSessionAccess).toHaveBeenCalledTimes(2);
    expect(invalidateOrganizationSessionAccess).toHaveBeenCalledWith(userId, parentId, {
      allSessions: true,
    });
    expect(invalidateOrganizationSessionAccess).toHaveBeenCalledWith(userId, groupId, {
      allSessions: true,
    });
    expect(closeCloudAgentOrgStreams).toHaveBeenCalledTimes(2);
    expect(closeCloudAgentOrgStreams).toHaveBeenCalledWith(userId, parentId);
    expect(closeCloudAgentOrgStreams).toHaveBeenCalledWith(userId, groupId);

    jest.mocked(invalidateOrganizationSessionAccess).mockClear();
    jest.mocked(closeCloudAgentOrgStreams).mockClear();
    mockDestroy.mockClear();

    const replay = await deleteDirectoryOrganization(directoryId);
    expect(replay.deleted).toBe(false);
    expect(mockDestroy).not.toHaveBeenCalled();
    expect(invalidateOrganizationSessionAccess).not.toHaveBeenCalled();
    expect(closeCloudAgentOrgStreams).not.toHaveBeenCalled();
  });

  test('revokes inherited parent-role members for every deleted child group', async () => {
    const parentId = await seedOrganization();
    const childId = await seedSubOrganization();
    const parentAdmin = await insertTestUser({
      google_user_email: `hierarchy-inherited-admin-${suffix}@example.test`,
    });
    const plainParentMember = await insertTestUser({
      google_user_email: `hierarchy-inherited-member-${suffix}@example.test`,
    });
    const childMember = await insertTestUser({
      google_user_email: `hierarchy-child-member-${suffix}@example.test`,
    });
    createdUserIds.push(parentAdmin.id, plainParentMember.id, childMember.id);
    await addUserToOrganization(parentId, parentAdmin.id, 'admin');
    await addUserToOrganization(parentId, plainParentMember.id, 'member');
    await addUserToOrganization(childId, childMember.id, 'member');

    await expect(deleteDirectoryOrganization(directoryId)).resolves.toEqual({
      id: parentId,
      deleted: true,
    });

    expect(invalidateOrganizationSessionAccess).toHaveBeenCalledTimes(4);
    expect(invalidateOrganizationSessionAccess).toHaveBeenCalledWith(parentAdmin.id, parentId, {
      allSessions: true,
    });
    expect(invalidateOrganizationSessionAccess).toHaveBeenCalledWith(
      plainParentMember.id,
      parentId,
      { allSessions: true }
    );
    expect(invalidateOrganizationSessionAccess).toHaveBeenCalledWith(childMember.id, childId, {
      allSessions: true,
    });
    expect(invalidateOrganizationSessionAccess).toHaveBeenCalledWith(parentAdmin.id, childId, {
      allSessions: true,
    });
    expect(invalidateOrganizationSessionAccess).not.toHaveBeenCalledWith(
      plainParentMember.id,
      childId,
      expect.anything()
    );
    expect(closeCloudAgentOrgStreams).toHaveBeenCalledTimes(4);
    expect(closeCloudAgentOrgStreams).toHaveBeenCalledWith(parentAdmin.id, childId);
  });

  test('still revokes sessions and tears down instances when family unlink fails', async () => {
    const parentId = await seedOrganization();
    const childId = await seedSubOrganization();
    const { id: userId } = await insertTestUser({
      google_user_email: `hierarchy-unlink-fail-${suffix}@example.test`,
    });
    createdUserIds.push(userId);
    await addUserToOrganization(childId, userId, 'member');
    const [childInstance] = await db
      .insert(kiloclaw_instances)
      .values({
        user_id: userId,
        sandbox_id: `hierarchy-unlink-${randomUUID()}`,
        organization_id: childId,
      })
      .returning({ id: kiloclaw_instances.id });
    jest
      .mocked(disconnectLeavingFamilyReviewLinks)
      .mockRejectedValueOnce(new Error('unlink failed'));
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await expect(deleteDirectoryOrganization(directoryId)).resolves.toEqual({
        id: parentId,
        deleted: true,
      });
    } finally {
      errorSpy.mockRestore();
    }

    expect(invalidateOrganizationSessionAccess).toHaveBeenCalledWith(userId, childId, {
      allSessions: true,
    });
    expect(mockDestroy).toHaveBeenCalledWith(
      userId,
      childInstance.id,
      expect.objectContaining({
        reason: 'org_member_cleanup',
        signal: expect.any(AbortSignal),
      })
    );
  });
});

describe('live-row scoping', () => {
  test('a soft-deleted organization does not satisfy a directory lookup', async () => {
    const organizationId = await seedOrganization();
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, organizationId));

    // With the only bound row soft-deleted, a group event has no parent.
    await expect(
      upsertDirectorySubOrganization(directoryGroupId, {
        directoryId,
        directoryIdpId,
        name: `orphan-${suffix}`,
      })
    ).rejects.toThrow(DirectorySyncConflictError);

    const live = await db
      .select({ id: organizations.id })
      .from(organizations)
      .where(and(eq(organizations.directory_id, directoryId), isNull(organizations.deleted_at)));

    expect(live).toEqual([]);
  });
});

describe('SCIM mailbox authority proof', () => {
  test('binds a move to the locked owner, provider mapping and destination', async () => {
    const ownerId = await seedOrganization();
    const domain = `mail-${suffix}.test`;
    await db.update(organizations).set({ sso_domain: domain }).where(eq(organizations.id, ownerId));
    const [owner] = await db
      .select({ externalOrgId: organizations.external_org_id })
      .from(organizations)
      .where(eq(organizations.id, ownerId));
    if (!owner?.externalOrgId) throw new Error('missing directory provider mapping');
    const subject = await insertTestUser();
    createdUserIds.push(subject.id);
    const destination = `moved-${suffix}@${domain}`;
    const proof = {
      ownerId,
      ownerDomain: domain,
      externalOrgId: owner.externalOrgId,
      verifiedDomains: [],
      emailDomain: domain,
    };
    const lockedOwner = { id: ownerId, domain, externalOrgId: owner.externalOrgId };

    await expect(
      db.transaction(tx =>
        assertDirectoryMailboxProof(tx, proof, lockedOwner, subject.id, destination)
      )
    ).resolves.toBeUndefined();

    // The domain was cleared after the proof was accepted.
    await expect(
      db.transaction(tx =>
        assertDirectoryMailboxProof(
          tx,
          proof,
          { ...lockedOwner, domain: null },
          subject.id,
          destination
        )
      )
    ).rejects.toThrow();

    // The provider mapping was replaced after the proof was accepted.
    await expect(
      db.transaction(tx =>
        assertDirectoryMailboxProof(
          tx,
          proof,
          { ...lockedOwner, externalOrgId: 'org_replacement' },
          subject.id,
          destination
        )
      )
    ).rejects.toThrow();

    // Another account took the destination address after the pre-check.
    const holder = await insertTestUser({ google_user_email: destination });
    createdUserIds.push(holder.id);
    await expect(
      db.transaction(tx =>
        assertDirectoryMailboxProof(tx, proof, lockedOwner, subject.id, destination)
      )
    ).rejects.toMatchObject({ code: 'address_held_by_another_account' });
  });

  test('rejects a proof whose SSO domain facts changed under the lock', async () => {
    const domain = `digest-${suffix}.test`;
    const ownerId = await seedOrganizationWithDomain(domain);
    const [owner] = await db
      .select({ externalOrgId: organizations.external_org_id })
      .from(organizations)
      .where(eq(organizations.id, ownerId));
    if (!owner?.externalOrgId) throw new Error('missing directory provider mapping');
    const subject = await insertTestUser();
    createdUserIds.push(subject.id);
    const destination = `digest-${suffix}@${domain}`;
    const digestOf = (domains: string[], externalOrgId: string) =>
      createHash('sha256')
        .update(`${[...domains].sort().join(',')}|${externalOrgId}`)
        .digest('hex');
    const proof = {
      ownerId,
      ownerDomain: domain,
      externalOrgId: owner.externalOrgId,
      verifiedDomains: [],
      emailDomain: domain,
      authorityDigest: digestOf([domain], owner.externalOrgId),
    };
    const lockedOwner = { id: ownerId, domain, externalOrgId: owner.externalOrgId };
    const assert = () =>
      db.transaction(tx =>
        assertDirectoryMailboxProof(tx, proof, lockedOwner, subject.id, destination)
      );

    await expect(assert()).resolves.toBeUndefined();

    // A domain captured between the proof and the apply changes the authority the held
    // authorization was bound to, even though the owner row itself did not move.
    await db
      .insert(organization_sso_domains)
      .values({ organization_id: ownerId, domain: `late-${suffix}.test` });
    await expect(assert()).rejects.toThrow();
  });
});
