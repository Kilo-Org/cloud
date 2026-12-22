jest.mock('@kilocode/app-shared/organizations/sso-policy', () => {
  const actual = jest.requireActual<typeof SsoPolicy>(
    '@kilocode/app-shared/organizations/sso-policy'
  );
  return {
    ...actual,
    interactiveSsoProof: jest.fn(actual.interactiveSsoProof),
    browserSsoProof: jest.fn(actual.browserSsoProof),
  };
});

import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import {
  assertOrganizationSso,
  assertOrganizationsSso,
  assertSignedOrganizationScope,
  ensureMemberOrganizationAccess,
  ensureOrganizationAccess,
  ensureOrganizationAccessAndFetchOrg,
  ensureOrganizationsAccess,
  getOrganizationsAccessRoles,
  organizationAdminMutationProcedure,
  organizationAdminProcedure,
  organizationBillingMutationProcedure,
  organizationBillingProcedure,
  organizationMemberMutationProcedure,
  organizationMemberOnlyMutationProcedure,
  organizationMemberProcedure,
  organizationRestAccessContext,
  requireLiveOrganizationForPlatformAdmin,
  resolveOrganizationAccess,
  StaffRequestRefusal,
  type OrganizationAccessContext,
} from './utils';
import { TRPCError } from '@trpc/server';
import {
  setAdminAccessSinkForTest,
  type AdminAccessEvent,
} from '@kilocode/web-shared/lib/admin/admin-access-log';
import { supportStepUpPort } from '@kilocode/web-shared/lib/admin/support-step-up';
import { setAdminStepUpEnabledForTest } from '@kilocode/web-shared/lib/config.server';

import { evaluateSupportAccess } from '@kilocode/web-shared/lib/admin/support-access-resolver';
import type * as SsoPolicy from '@kilocode/app-shared/organizations/sso-policy';
import type { AdminStepUpDecision } from '@kilocode/web-shared/lib/admin/privileged-access';
import {
  createCallerFactory,
  createTRPCRouter,
  type TRPCContext,
} from '@kilocode/web-shared/lib/trpc/init';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  BITBUCKET_ORGANIZATION_ACCESS_DENIED_MESSAGE,
  BITBUCKET_REQUIRED_ROLE_DENIAL_MESSAGE,
  BITBUCKET_ROLE_REFUSAL_MESSAGES,
} from '@kilocode/app-shared/integrations-errors';

import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import {
  admin_action_audit_logs,
  kilocode_users,
  organization_memberships,
  organization_sso_domains,
  organizations,
  passkey_credentials,
  session_step_up_proofs,
  support_access_grant_events,
  support_access_grants,
  type User,
} from '@kilocode/db/schema';

import { hashStepUpBinding, hashWebSessionId } from '@kilocode/web-shared/lib/admin/step-up-store';
import {
  organizationSsoAdmissionForOrganization,
  resolveEffectiveOrganizationSsoPolicies,
} from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { and, eq, inArray } from 'drizzle-orm';

const mockedSsoPolicy = jest.requireMock<jest.Mocked<typeof SsoPolicy>>(
  '@kilocode/app-shared/organizations/sso-policy'
);

/**
 * `is_admin` on these helpers lets a Kilo employee act on a customer
 * organization from a plain `baseProcedure`. That staff branch passes the one
 * staff admission (browser session, network, primary role row, step-up) before
 * it grants anything, and the audit trail is the `kilo_admin_elevation` emit
 * after it. A qualifying membership never reaches either.
 */
describe('organization access kilo_admin_elevation telemetry', () => {
  let events: AdminAccessEvent[];

  beforeEach(() => {
    events = [];
    setAdminAccessSinkForTest(event => events.push(event));
  });

  afterEach(async () => {
    setAdminAccessSinkForTest(null);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organization_memberships);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organizations);
  });

  /** A staff browser session; the staff admission refuses any other credential. */
  function ctxFor(user: User): TRPCContext {
    return {
      user,
      authViaToken: false,
      credential: 'session',
      webSessionId: 'test-web-session',
      tokenSource: null,
      ip: '203.0.113.7',
      trpcPath: 'organizations.getSettings',
      trpcType: 'query',
      stepUpClaims: new Set<string>(),
    };
  }

  function bearerCtxFor(user: User): TRPCContext {
    return {
      user,
      authViaToken: true,
      credential: 'human_bearer',
      tokenSource: 'cloud-agent',
      ip: '203.0.113.7',
      trpcPath: 'organizations.getSettings',
      trpcType: 'query',
      stepUpClaims: new Set<string>(),
    };
  }

  async function orgOwnedByAnotherUser() {
    const owner = await insertTestUser({ is_admin: false });
    return createTestOrganization(`elevation-test-${crypto.randomUUID()}`, owner.id, 0);
  }

  async function softDeleteOrganization(organizationId: string) {
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, organizationId));
  }

  describe('admin access to organizations marked deleted', () => {
    test('an admin elevation never applies to a deleted organization', async () => {
      const admin = await insertTestUser({ is_admin: true });
      const organization = await orgOwnedByAnotherUser();
      await softDeleteOrganization(organization.id);

      await expect(ensureOrganizationAccess(ctxFor(admin), organization.id)).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
      await expect(
        ensureOrganizationAccessAndFetchOrg(ctxFor(admin), organization.id)
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });

      // Both helpers check liveness before the step-up stage and grant
      // nothing, so neither records an elevation.
      expect(events.filter(event => event.kind === 'kilo_admin_elevation')).toHaveLength(0);
    });

    test('a batched admin resolution records no elevation when every organization is deleted', async () => {
      const admin = await insertTestUser({ is_admin: true });
      const deleted = await orgOwnedByAnotherUser();
      await softDeleteOrganization(deleted.id);

      const roles = await getOrganizationsAccessRoles(ctxFor(admin), [deleted.id]);

      expect(roles.size).toBe(0);
      expect(events).toHaveLength(0);
    });
  });

  test('a refused REST staff admission carries the adapter response', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const organization = await orgOwnedByAnotherUser();
    const restCtx: OrganizationAccessContext = {
      user: admin,
      restAuth: { user: admin, authFailedResponse: null, credential: 'human_bearer' },
      auditSurface: 'rest',
      auditMethod: 'GET',
      headersList: new Headers(),
    };

    const refusal = await ensureOrganizationAccess(restCtx, organization.id).catch(
      (error: unknown) => error
    );

    if (!(refusal instanceof TRPCError) || !(refusal.cause instanceof StaffRequestRefusal)) {
      throw new Error('expected a TRPCError carrying a StaffRequestRefusal');
    }
    expect(refusal.code).toBe('FORBIDDEN');
    expect(refusal.cause.response.status).toBe(403);
    expect(refusal.cause.stepUp).toMatchObject({ code: 'BEARER_NOT_ALLOWED' });
    expect(events.filter(event => event.kind === 'kilo_admin_elevation')).toHaveLength(0);
  });

  test('a bare context without browser-session provenance never gets staff authority', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const organization = await orgOwnedByAnotherUser();

    await expect(ensureOrganizationAccess({ user: admin }, organization.id)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: expect.objectContaining({ code: 'BEARER_NOT_ALLOWED' }),
    });
    expect(events.filter(event => event.kind === 'kilo_admin_elevation')).toHaveLength(0);
  });

  test('a bearer staff credential is refused on every staff branch before any grant', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const organization = await orgOwnedByAnotherUser();
    const bearerRefusal = {
      code: 'FORBIDDEN',
      cause: expect.objectContaining({ code: 'BEARER_NOT_ALLOWED' }),
    };

    await expect(
      ensureOrganizationAccess(bearerCtxFor(admin), organization.id)
    ).rejects.toMatchObject(bearerRefusal);
    await expect(
      ensureOrganizationAccessAndFetchOrg(bearerCtxFor(admin), organization.id)
    ).rejects.toMatchObject(bearerRefusal);
    expect(events.filter(event => event.kind === 'kilo_admin_elevation')).toHaveLength(0);
  });

  test('a staff user with a qualifying membership keeps the real role without admission', async () => {
    // A bearer credential would be refused by the staff admission, so a
    // resolved role proves the membership authorized on its own.
    const admin = await insertTestUser({ is_admin: true });
    const organization = await orgOwnedByAnotherUser();
    await db.insert(organization_memberships).values({
      organization_id: organization.id,
      kilo_user_id: admin.id,
      role: 'member',
    });

    await expect(ensureOrganizationAccess(bearerCtxFor(admin), organization.id)).resolves.toBe(
      'member'
    );
    await expect(
      getOrganizationsAccessRoles(bearerCtxFor(admin), [organization.id])
    ).resolves.toEqual(new Map([[organization.id, 'member']]));
    await expect(
      ensureOrganizationAccessAndFetchOrg(bearerCtxFor(admin), organization.id)
    ).resolves.toMatchObject({ id: organization.id });
    expect(events).toHaveLength(0);
  });

  function failMembershipQueries() {
    const originalSelect = db.select.bind(db);
    return jest.spyOn(db, 'select').mockImplementation((...args) => {
      const builder = originalSelect(...args);
      return new Proxy(builder, {
        get(target, property, receiver) {
          if (property === 'from') {
            return (table: Parameters<typeof target.from>[0]) => {
              if (table === organization_memberships) {
                throw new Error('membership query failed');
              }
              return target.from(table);
            };
          }
          const value = Reflect.get(target, property, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    });
  }

  test('an unreadable membership fails the batch request closed', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const organization = await orgOwnedByAnotherUser();

    const selectSpy = failMembershipQueries();
    try {
      await expect(getOrganizationsAccessRoles(ctxFor(admin), [organization.id])).rejects.toThrow(
        'membership query failed'
      );
    } finally {
      selectSpy.mockRestore();
    }
    expect(events).toHaveLength(0);
  });

  test('ensureOrganizationAccess stays silent for a member resolving their own org', async () => {
    const member = await insertTestUser({ is_admin: false });
    const organization = await createTestOrganization(
      `elevation-test-${crypto.randomUUID()}`,
      member.id,
      0
    );

    await expect(ensureOrganizationAccess(ctxFor(member), organization.id)).resolves.toBe('owner');

    expect(events).toHaveLength(0);
  });

  test('ensureOrganizationAccessAndFetchOrg refuses an admin probing a missing org', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const missingId = crypto.randomUUID();

    await expect(ensureOrganizationAccessAndFetchOrg(ctxFor(admin), missingId)).rejects.toThrow(
      /Organization not found/
    );
    expect(events.filter(event => event.kind === 'kilo_admin_elevation')).toHaveLength(0);
  });

  test('denies direct membership in a soft-deleted organization', async () => {
    const member = await insertTestUser();
    const organization = await createTestOrganization(
      `deleted-direct-${crypto.randomUUID()}`,
      member.id,
      0
    );
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, organization.id));

    await expect(ensureOrganizationAccess(ctxFor(member), organization.id)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    const roles = await getOrganizationsAccessRoles(ctxFor(member), [organization.id]);
    expect(roles.has(organization.id)).toBe(false);
    await expect(
      ensureOrganizationAccessAndFetchOrg(ctxFor(member), organization.id)
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  test('keeps parent-inherited access while the target and parent are live', async () => {
    const parentOwner = await insertTestUser();
    const childOwner = await insertTestUser();
    const parent = await createTestOrganization(
      `live-parent-${crypto.randomUUID()}`,
      parentOwner.id,
      0
    );
    const child = await createTestOrganization(
      `live-child-${crypto.randomUUID()}`,
      childOwner.id,
      0
    );
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, child.id));

    await expect(ensureOrganizationAccess(ctxFor(parentOwner), child.id)).resolves.toBe('owner');
    await expect(getOrganizationsAccessRoles(ctxFor(parentOwner), [child.id])).resolves.toEqual(
      new Map([[child.id, 'owner']])
    );
    const fetched = await ensureOrganizationAccessAndFetchOrg(ctxFor(parentOwner), child.id);
    expect(fetched.id).toBe(child.id);
  });

  test('denies inherited access when the target organization is soft-deleted', async () => {
    const parentOwner = await insertTestUser();
    const childOwner = await insertTestUser();
    const parent = await createTestOrganization(`parent-${crypto.randomUUID()}`, parentOwner.id, 0);
    const child = await createTestOrganization(
      `deleted-child-${crypto.randomUUID()}`,
      childOwner.id,
      0
    );
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id, deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, child.id));

    await expect(ensureOrganizationAccess(ctxFor(parentOwner), child.id)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  test('denies inherited access when the parent organization is soft-deleted', async () => {
    const parentOwner = await insertTestUser();
    const childOwner = await insertTestUser();
    const parent = await createTestOrganization(
      `deleted-parent-${crypto.randomUUID()}`,
      parentOwner.id,
      0
    );
    const child = await createTestOrganization(`child-${crypto.randomUUID()}`, childOwner.id, 0);
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, child.id));
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, parent.id));

    await expect(ensureOrganizationAccess(ctxFor(parentOwner), child.id)).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
  });
});

describe('binary support organization access', () => {
  let events: AdminAccessEvent[];

  beforeEach(() => {
    events = [];
    setAdminAccessSinkForTest(event => events.push(event));
    setAdminStepUpEnabledForTest(true);
  });

  afterEach(async () => {
    setAdminStepUpEnabledForTest(undefined);
    setAdminAccessSinkForTest(null);

    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(support_access_grant_events);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(support_access_grants);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organization_memberships);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organizations);
  });

  /**
   * A staff actor with a live session proof for `writeSessionId`, which the
   * staff admission needs for any read while step-up is on. Writes add an
   * operation proof through {@link writeCtxWithStepUp}.
   */
  async function staffAdmin(overrides: Partial<User> = {}) {
    const admin = await insertTestUser({ is_admin: true, ...overrides });
    await insertStepUpProof(admin.id, await enroll(admin.id));
    return admin;
  }

  async function orgAndAdmin() {
    const owner = await insertTestUser({ is_admin: false });
    const organization = await createTestOrganization(
      `support-binary-${crypto.randomUUID()}`,
      owner.id,
      0
    );
    const admin = await staffAdmin();
    return { organization, admin };
  }

  async function parentAndChild() {
    const parentOwner = await insertTestUser({ is_admin: false });
    const childOwner = await insertTestUser({ is_admin: false });
    const parent = await createTestOrganization(
      `support-parent-${crypto.randomUUID()}`,
      parentOwner.id,
      0
    );
    const child = await createTestOrganization(
      `support-child-${crypto.randomUUID()}`,
      childOwner.id,
      0
    );
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, child.id));
    return { parent, child };
  }

  async function attachToParent(childId: string, parentId: string | null) {
    await db
      .update(organizations)
      .set({ parent_organization_id: parentId })
      .where(eq(organizations.id, childId));
  }

  async function insertGrant(params: {
    actorKiloUserId: string;
    organizationId: string;
    actionClass: 'support_read' | 'support_write';
    approverKiloUserId?: string;
    status?: 'active' | 'expired' | 'revoked';
    expiresAtPassed?: boolean;
  }) {
    const now = new Date();
    const past = params.status === 'expired' || params.expiresAtPassed === true;
    const [grant] = await db
      .insert(support_access_grants)
      .values({
        actor_kilo_user_id: params.actorKiloUserId,
        organization_id: params.organizationId,
        action_class: params.actionClass,
        status: params.status ?? 'active',
        reason: 'investigating a customer report',
        requested_duration_seconds: 1800,
        issued_at: new Date(now.getTime() - (past ? 60 * 60 * 1000 : 0)).toISOString(),
        expires_at: new Date(
          now.getTime() + (past ? -30 * 60 * 1000 : 10 * 60 * 1000)
        ).toISOString(),
        approved_by_kilo_user_id: params.approverKiloUserId ?? null,
      })
      .returning();
    return grant;
  }

  /**
   * A staff browser session for an allowlisted read. The staff admission needs
   * a live session proof while step-up is on; {@link staffAdmin} mints one.
   */
  function readCtx(user: User): TRPCContext {
    return {
      user,
      credential: 'session',
      webSessionId: writeSessionId,
      trpcPath: 'organizations.usageStats',
      trpcType: 'query',
      stepUpClaims: new Set<string>(),
    };
  }

  const writeSessionId = 'support-write-use-session';

  async function enroll(userId: string) {
    const [credential] = await db
      .insert(passkey_credentials)
      .values({
        kilo_user_id: userId,
        credential_id: `support-write-${crypto.randomUUID()}`,
        public_key: 'unused-public-key',
      })
      .returning();
    return credential!.id;
  }

  async function insertStepUpProof(
    userId: string,
    credentialId: string,
    verifiedAt = new Date(),
    expiresAt = new Date(Date.now() + 15 * 60_000),
    binding?: { route: string; organizationId: string }
  ) {
    const purpose = binding ? 'operation' : 'session';
    await db.insert(session_step_up_proofs).values({
      kilo_user_id: userId,
      session_id_hash: hashWebSessionId(writeSessionId),
      method: 'webauthn_uv',
      passkey_credential_id: credentialId,
      purpose,
      action_binding_hash: binding
        ? hashStepUpBinding('support_write', {
            surface: 'trpc',
            route: binding.route,
            method: 'mutation',
            target: { kind: 'organization', id: binding.organizationId },
          })
        : null,
      verified_at: verifiedAt.toISOString(),
      expires_at: expiresAt.toISOString(),
    });
  }

  async function writeCtxWithStepUpForPath(
    user: User,
    trpcPath: string,
    organizationId?: string
  ): Promise<TRPCContext> {
    const credentialId = await enroll(user.id);
    if (organizationId) {
      await insertStepUpProof(user.id, credentialId, undefined, undefined, {
        route: trpcPath,
        organizationId,
      });
    }
    return {
      user,
      credential: 'session',
      webSessionId: writeSessionId,
      trpcPath,
      trpcType: 'mutation',
      stepUpClaims: new Set<string>(),
    };
  }

  async function writeCtxWithStepUp(user: User, organizationId?: string): Promise<TRPCContext> {
    return writeCtxWithStepUpForPath(
      user,
      'organizations.settings.updateDefaultModel',
      organizationId
    );
  }

  function failGrantLookupQueries() {
    const originalSelect = db.select.bind(db);
    return jest.spyOn(db, 'select').mockImplementation((...args) => {
      const builder = originalSelect(...args);
      return new Proxy(builder, {
        get(target, property, receiver) {
          if (property === 'from') {
            return (table: Parameters<typeof target.from>[0]) => {
              if (table === support_access_grants) {
                throw new Error('grant lookup failed');
              }
              return target.from(table);
            };
          }
          const value = Reflect.get(target, property, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    });
  }

  test('ON denies an admin without a grant with a specific code', async () => {
    const { organization, admin } = await orgAndAdmin();

    await expect(ensureOrganizationAccess(readCtx(admin), organization.id)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: expect.objectContaining({ supportAccessReason: 'support_grant_required' }),
    });
  });

  test('ON admits an allowlisted read with a read grant', async () => {
    const { organization, admin } = await orgAndAdmin();
    await insertGrant({
      actorKiloUserId: admin.id,
      organizationId: organization.id,
      actionClass: 'support_read',
    });

    await expect(ensureOrganizationAccess(readCtx(admin), organization.id)).resolves.toBe('member');
    const event = events.find(event => event.kind === 'kilo_admin_elevation');
    expect(event).toMatchObject({ supportDecision: 'support_grant' });
  });

  test('ON admits an allowlisted write only with an approved write grant', async () => {
    const { organization, admin } = await orgAndAdmin();
    const approver = await insertTestUser({ is_admin: true });
    await insertGrant({
      actorKiloUserId: admin.id,
      organizationId: organization.id,
      actionClass: 'support_write',
      approverKiloUserId: approver.id,
    });
    const writeCtx = await writeCtxWithStepUp(admin, organization.id);

    await expect(ensureOrganizationAccess(writeCtx, organization.id)).resolves.toBe('admin');
  });

  test('ON write use rejects a bearer credential', async () => {
    const { organization, admin } = await orgAndAdmin();
    const approver = await insertTestUser({ is_admin: true });
    await insertGrant({
      actorKiloUserId: admin.id,
      organizationId: organization.id,
      actionClass: 'support_write',
      approverKiloUserId: approver.id,
    });

    await expect(
      ensureOrganizationAccess(
        {
          user: admin,
          credential: 'human_bearer',
          trpcPath: 'organizations.settings.updateDefaultModel',
          trpcType: 'mutation',
        },
        organization.id
      )
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: expect.objectContaining({ code: 'BEARER_NOT_ALLOWED' }),
    });
  });

  test('ON write use requires a fresh proof', async () => {
    const { organization, admin } = await orgAndAdmin();
    const approver = await insertTestUser({ is_admin: true });
    await insertGrant({
      actorKiloUserId: admin.id,
      organizationId: organization.id,
      actionClass: 'support_write',
      approverKiloUserId: approver.id,
    });
    await enroll(admin.id);

    await expect(
      ensureOrganizationAccess(
        {
          user: admin,
          credential: 'session',
          webSessionId: writeSessionId,
          trpcPath: 'organizations.settings.updateDefaultModel',
          trpcType: 'mutation',
        },
        organization.id
      )
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: expect.objectContaining({ code: 'MFA_REQUIRED' }),
    });
  });

  async function approveWriteGrant(actorKiloUserId: string, organizationId: string) {
    const approver = await insertTestUser({ is_admin: true });
    return insertGrant({
      actorKiloUserId,
      organizationId,
      actionClass: 'support_write',
      approverKiloUserId: approver.id,
    });
  }

  /**
   * What the `adminProcedure` middleware leaves on the context once it has
   * admitted the request and spent one operation proof for the exact tRPC
   * route.
   */
  function upstreamAdmission(
    user: User,
    decision: AdminStepUpDecision
  ): NonNullable<TRPCContext['adminAdmission']> {
    return {
      user,
      stepUp: {
        status: 'fresh',
        method: 'webauthn_uv',
        verifiedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
      },
      decision,
    };
  }

  function writeCtxFor(
    user: User,
    adminAdmission?: TRPCContext['adminAdmission'],
    trpcPath = 'organizations.settings.updateDefaultModel'
  ): TRPCContext {
    return {
      user,
      credential: 'session',
      webSessionId: writeSessionId,
      trpcPath,
      trpcType: 'mutation',
      stepUpClaims: new Set<string>(),
      ...(adminAdmission ? { adminAdmission } : {}),
    };
  }

  async function unconsumedProofCount(userId: string) {
    const proofs = await db
      .select({ consumedAt: session_step_up_proofs.consumed_at })
      .from(session_step_up_proofs)
      .where(
        and(
          eq(session_step_up_proofs.kilo_user_id, userId),
          eq(session_step_up_proofs.purpose, 'operation')
        )
      );
    return proofs.filter(proof => proof.consumedAt === null).length;
  }

  test('a fresh upstream step-up is reused instead of claiming a second proof', async () => {
    const { organization, admin } = await orgAndAdmin();
    const grant = await approveWriteGrant(admin.id, organization.id);

    // No operation proof is minted here: the upstream middleware already spent
    // one, so a second claim would demand a prompt the caller cannot answer.
    const requireFreshSpy = jest.spyOn(supportStepUpPort, 'requireFresh');
    try {
      await expect(
        ensureOrganizationAccess(
          writeCtxFor(
            admin,
            upstreamAdmission(admin, {
              actionClass: 'support_write',
              target: { kind: 'organization', id: organization.id },
            })
          ),
          organization.id
        )
      ).resolves.toBe('admin');
      expect(requireFreshSpy).not.toHaveBeenCalled();
    } finally {
      requireFreshSpy.mockRestore();
    }

    const [use] = await db
      .select()
      .from(support_access_grant_events)
      .where(
        and(
          eq(support_access_grant_events.grant_id, grant.id),
          eq(support_access_grant_events.event_type, 'used_write')
        )
      );
    expect(use).toMatchObject({
      organization_id: organization.id,
      action_class: 'support_write',
      performed_by_kilo_user_id: admin.id,
    });
  });

  test('the staff admission spends the one proof bound to the organization', async () => {
    const { organization, admin } = await orgAndAdmin();
    await approveWriteGrant(admin.id, organization.id);
    const writeCtx = await writeCtxWithStepUp(admin, organization.id);

    // The admission claims the proof; the support write use then reuses the
    // admission's decision instead of asking for a second proof.
    const requireFreshSpy = jest.spyOn(supportStepUpPort, 'requireFresh');
    try {
      await expect(ensureOrganizationAccess(writeCtx, organization.id)).resolves.toBe('admin');
      expect(requireFreshSpy).not.toHaveBeenCalled();
    } finally {
      requireFreshSpy.mockRestore();
    }
    expect(await unconsumedProofCount(admin.id)).toBe(0);

    // Another procedure call (a second tRPC batch element has its own claim
    // set) cannot reuse that admission or the spent proof.
    await expect(
      ensureOrganizationAccess({ ...writeCtx, stepUpClaims: new Set<string>() }, organization.id)
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: expect.objectContaining({ code: 'MFA_REQUIRED' }),
    });
  });

  test('an upstream admission for another organization is not reused', async () => {
    const { organization, admin } = await orgAndAdmin();
    const grant = await approveWriteGrant(admin.id, organization.id);

    // The request was already verified once, for another target; it is
    // refused instead of being asked for a second proof.
    for (const id of [null, crypto.randomUUID()]) {
      await expect(
        ensureOrganizationAccess(
          writeCtxFor(
            admin,
            upstreamAdmission(admin, {
              actionClass: 'support_write',
              target: { kind: 'organization', id },
            })
          ),
          organization.id
        )
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        cause: expect.objectContaining({ kind: 'different_operation' }),
      });
    }
    const uses = await db
      .select()
      .from(support_access_grant_events)
      .where(
        and(
          eq(support_access_grant_events.grant_id, grant.id),
          eq(support_access_grant_events.event_type, 'used_write')
        )
      );
    expect(uses).toEqual([]);
  });

  test('resolving organization access twice in one request', async () => {
    const { organization, admin } = await orgAndAdmin();
    const grant = await approveWriteGrant(admin.id, organization.id);
    const middlewareCtx = await writeCtxWithStepUp(admin, organization.id);
    const handlerCtx: TRPCContext = { ...middlewareCtx, organizationAccess: undefined };

    const requireFreshSpy = jest.spyOn(supportStepUpPort, 'requireFresh');
    try {
      await expect(ensureOrganizationAccess(middlewareCtx, organization.id)).resolves.toBe('admin');
      await expect(ensureOrganizationAccess(handlerCtx, organization.id)).resolves.toBe('admin');
      expect(requireFreshSpy).not.toHaveBeenCalled();
    } finally {
      requireFreshSpy.mockRestore();
    }
    expect(await unconsumedProofCount(admin.id)).toBe(0);

    const uses = await db
      .select()
      .from(support_access_grant_events)
      .where(
        and(
          eq(support_access_grant_events.grant_id, grant.id),
          eq(support_access_grant_events.event_type, 'used_write')
        )
      );
    expect(uses).toHaveLength(1);
  });

  test('resolving organization access in two requests', async () => {
    const { organization, admin } = await orgAndAdmin();
    const grant = await approveWriteGrant(admin.id, organization.id);
    const firstCtx = await writeCtxWithStepUp(admin, organization.id);
    const secondCtx = await writeCtxWithStepUp(admin, organization.id);

    await expect(ensureOrganizationAccess(firstCtx, organization.id)).resolves.toBe('admin');
    await expect(ensureOrganizationAccess(secondCtx, organization.id)).resolves.toBe('admin');
    expect(await unconsumedProofCount(admin.id)).toBe(0);

    const uses = await db
      .select()
      .from(support_access_grant_events)
      .where(
        and(
          eq(support_access_grant_events.grant_id, grant.id),
          eq(support_access_grant_events.event_type, 'used_write')
        )
      );
    expect(uses).toHaveLength(2);
  });

  test('a support write use is still refused while step-up is switched off', async () => {
    setAdminStepUpEnabledForTest(false);

    const { organization, admin } = await orgAndAdmin();
    await approveWriteGrant(admin.id, organization.id);
    const writeCtx = await writeCtxWithStepUp(admin, organization.id);

    await expect(ensureOrganizationAccess(writeCtx, organization.id)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Step-up must be enabled for this support access change',
      cause: expect.objectContaining({
        code: 'MFA_REQUIRED',
        actionClass: 'support_write',
        purpose: 'operation',
        maxAgeSeconds: 300,
      }),
    });
  });

  test('a read grant request never claims a write proof', async () => {
    const { organization, admin } = await orgAndAdmin();
    await insertGrant({
      actorKiloUserId: admin.id,
      organizationId: organization.id,
      actionClass: 'support_read',
    });

    const requireFreshSpy = jest.spyOn(supportStepUpPort, 'requireFresh');
    try {
      await expect(ensureOrganizationAccess(readCtx(admin), organization.id)).resolves.toBe(
        'member'
      );
      expect(requireFreshSpy).not.toHaveBeenCalled();
    } finally {
      requireFreshSpy.mockRestore();
    }
  });

  test('ON write use rejects an expired proof as MFA_EXPIRED', async () => {
    const { organization, admin } = await orgAndAdmin();
    const approver = await insertTestUser({ is_admin: true });
    await insertGrant({
      actorKiloUserId: admin.id,
      organizationId: organization.id,
      actionClass: 'support_write',
      approverKiloUserId: approver.id,
    });
    const credentialId = await enroll(admin.id);
    await insertStepUpProof(
      admin.id,
      credentialId,
      new Date(Date.now() - 2 * 60 * 60_000),
      new Date(Date.now() - 60_000),
      { route: 'organizations.settings.updateDefaultModel', organizationId: organization.id }
    );

    await expect(
      ensureOrganizationAccess(
        {
          user: admin,
          credential: 'session',
          webSessionId: writeSessionId,
          trpcPath: 'organizations.settings.updateDefaultModel',
          trpcType: 'mutation',
        },
        organization.id
      )
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: expect.objectContaining({ code: 'MFA_EXPIRED' }),
    });
  });

  test('ON write use fails closed when step-up evaluation throws', async () => {
    const { organization, admin } = await orgAndAdmin();
    const approver = await insertTestUser({ is_admin: true });
    await insertGrant({
      actorKiloUserId: admin.id,
      organizationId: organization.id,
      actionClass: 'support_write',
      approverKiloUserId: approver.id,
    });
    const originalSelect = db.select.bind(db);
    const selectSpy = jest.spyOn(db, 'select').mockImplementation((...args) => {
      const builder = originalSelect(...args);
      return new Proxy(builder, {
        get(target, property, receiver) {
          if (property === 'from') {
            return (table: Parameters<typeof target.from>[0]) => {
              if (table === passkey_credentials) {
                throw new Error('step-up store unavailable');
              }
              return target.from(table);
            };
          }
          const value = Reflect.get(target, property, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    });
    try {
      await expect(
        ensureOrganizationAccess(
          {
            user: admin,
            credential: 'session',
            webSessionId: writeSessionId,
            trpcPath: 'organizations.settings.updateDefaultModel',
            trpcType: 'mutation',
          },
          organization.id
        )
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        cause: expect.objectContaining({ code: 'STEP_UP_UNAVAILABLE' }),
      });
    } finally {
      selectSpy.mockRestore();
    }
  });

  test('ON read grants refuse a bearer credential before the grant lookup', async () => {
    const { organization, admin } = await orgAndAdmin();
    await insertGrant({
      actorKiloUserId: admin.id,
      organizationId: organization.id,
      actionClass: 'support_read',
    });
    const selectSpy = failGrantLookupQueries();
    try {
      await expect(
        ensureOrganizationAccess(
          {
            user: admin,
            credential: 'human_bearer',
            trpcPath: 'organizations.usageStats',
            trpcType: 'query',
          },
          organization.id
        )
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        cause: expect.objectContaining({ code: 'BEARER_NOT_ALLOWED' }),
      });
    } finally {
      selectSpy.mockRestore();
    }
  });

  test('ON denies GitHub install cancellation through support', async () => {
    const { organization, admin } = await orgAndAdmin();
    const approver = await insertTestUser({ is_admin: true });
    await insertGrant({
      actorKiloUserId: admin.id,
      organizationId: organization.id,
      actionClass: 'support_write',
      approverKiloUserId: approver.id,
    });

    await expect(
      ensureOrganizationAccess(
        await writeCtxWithStepUpForPath(admin, 'githubApps.cancelPendingInstallation'),
        organization.id
      )
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: expect.objectContaining({ supportAccessReason: 'support_access_not_allowlisted' }),
    });
  });

  test('ON denies a read grant on a write procedure without spending a proof', async () => {
    const { organization, admin } = await orgAndAdmin();
    await insertGrant({
      actorKiloUserId: admin.id,
      organizationId: organization.id,
      actionClass: 'support_read',
    });

    await expect(
      ensureOrganizationAccess(await writeCtxWithStepUp(admin, organization.id), organization.id)
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: expect.objectContaining({ supportAccessReason: 'support_access_action_class' }),
    });
    expect(await unconsumedProofCount(admin.id)).toBe(1);
  });

  test('ON a write without any grant neither prompts for nor spends a proof', async () => {
    const { organization, admin } = await orgAndAdmin();

    await expect(
      ensureOrganizationAccess(writeCtxFor(admin), organization.id)
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: expect.objectContaining({ supportAccessReason: 'support_grant_required' }),
    });

    await expect(
      ensureOrganizationAccess(await writeCtxWithStepUp(admin, organization.id), organization.id)
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: expect.objectContaining({ supportAccessReason: 'support_grant_required' }),
    });
    expect(await unconsumedProofCount(admin.id)).toBe(1);
  });

  test('ON picks the write grant even when a longer read grant exists', async () => {
    const { organization, admin } = await orgAndAdmin();
    const approver = await insertTestUser({ is_admin: true });
    await insertGrant({
      actorKiloUserId: admin.id,
      organizationId: organization.id,
      actionClass: 'support_read',
    });
    await insertGrant({
      actorKiloUserId: admin.id,
      organizationId: organization.id,
      actionClass: 'support_write',
      approverKiloUserId: approver.id,
    });

    await expect(
      ensureOrganizationAccess(await writeCtxWithStepUp(admin, organization.id), organization.id)
    ).resolves.toBe('admin');
  });

  test('ON denies a never-list surface with any grant', async () => {
    const { organization, admin } = await orgAndAdmin();
    await insertGrant({
      actorKiloUserId: admin.id,
      organizationId: organization.id,
      actionClass: 'support_write',
      approverKiloUserId: (await insertTestUser({ is_admin: true })).id,
    });

    await expect(
      resolveOrganizationAccess(await writeCtxWithStepUp(admin, organization.id), organization.id, {
        surface: 'rest',
        supportKey: '/api/organizations/[id]/user-tokens',
        requiredActionClass: 'support_write',
      })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: expect.objectContaining({ supportAccessReason: 'support_access_not_allowlisted' }),
    });
    expect(await unconsumedProofCount(admin.id)).toBe(1);
  });

  test('ON denies expired and revoked grants with specific codes', async () => {
    const expired = await orgAndAdmin();
    await insertGrant({
      actorKiloUserId: expired.admin.id,
      organizationId: expired.organization.id,
      actionClass: 'support_read',
      status: 'expired',
    });
    await expect(
      ensureOrganizationAccess(readCtx(expired.admin), expired.organization.id)
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: expect.objectContaining({ supportAccessReason: 'support_grant_expired' }),
    });

    const revoked = await orgAndAdmin();
    await insertGrant({
      actorKiloUserId: revoked.admin.id,
      organizationId: revoked.organization.id,
      actionClass: 'support_read',
      status: 'revoked',
    });
    await expect(
      ensureOrganizationAccess(readCtx(revoked.admin), revoked.organization.id)
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: expect.objectContaining({ supportAccessReason: 'support_grant_revoked' }),
    });
  });

  test('ON fails closed when the grant lookup fails', async () => {
    const { organization, admin } = await orgAndAdmin();
    const selectSpy = failGrantLookupQueries();
    try {
      await expect(ensureOrganizationAccess(readCtx(admin), organization.id)).rejects.toMatchObject(
        {
          code: 'FORBIDDEN',
          cause: expect.objectContaining({
            supportAccessReason: 'support_grant_lookup_failed',
          }),
        }
      );
    } finally {
      selectSpy.mockRestore();
    }
  });

  test('a real member keeps access', async () => {
    const owner = await insertTestUser({ is_admin: false });
    const organization = await createTestOrganization(
      `support-member-${crypto.randomUUID()}`,
      owner.id,
      0
    );
    await expect(ensureOrganizationAccess({ user: owner }, organization.id)).resolves.toBe('owner');
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organization_memberships);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organizations);
  });

  test('an admin with a real membership uses the real role when ON', async () => {
    const { organization, admin } = await orgAndAdmin();
    await db.insert(organization_memberships).values({
      organization_id: organization.id,
      kilo_user_id: admin.id,
      role: 'billing_manager',
      invited_by: 'test',
    });

    await expect(
      ensureOrganizationAccess(readCtx(admin), organization.id, ['owner'])
    ).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      message: BITBUCKET_REQUIRED_ROLE_DENIAL_MESSAGE,
    });
    await expect(
      ensureOrganizationAccess(readCtx(admin), organization.id, ['billing_manager'])
    ).resolves.toBe('billing_manager');
  });

  test('a superadmin can use an emergency write grant', async () => {
    const { organization } = await orgAndAdmin();
    const superadmin = await staffAdmin({ is_super_admin: true });
    const now = new Date();
    await db.insert(support_access_grants).values({
      actor_kilo_user_id: superadmin.id,
      organization_id: organization.id,
      action_class: 'support_write',
      grant_kind: 'emergency',
      status: 'active',
      reason: 'production incident mitigation',
      requested_duration_seconds: 600,
      issued_at: now.toISOString(),
      expires_at: new Date(now.getTime() + 10 * 60 * 1000).toISOString(),
      review_required: true,
    });

    await expect(
      ensureOrganizationAccess(
        await writeCtxWithStepUp(superadmin, organization.id),
        organization.id
      )
    ).resolves.toBe('admin');
  });

  test('an emergency grant stops admitting once its actor is no longer a superadmin', async () => {
    const { organization } = await orgAndAdmin();
    const superadmin = await staffAdmin({ is_super_admin: true });
    const now = new Date();
    const [grant] = await db
      .insert(support_access_grants)
      .values({
        actor_kilo_user_id: superadmin.id,
        organization_id: organization.id,
        action_class: 'support_write',
        grant_kind: 'emergency',
        status: 'active',
        reason: 'production incident mitigation',
        requested_duration_seconds: 600,
        issued_at: now.toISOString(),
        expires_at: new Date(now.getTime() + 10 * 60 * 1000).toISOString(),
        review_required: true,
      })
      .returning();
    const evaluate = () =>
      evaluateSupportAccess({
        actorKiloUserId: superadmin.id,
        organizationId: organization.id,
        requiredActionClass: 'support_write',
        roles: undefined,
        surface: 'trpc',
        key: 'organizations.withMembers',
        supportActionId: null,
      });
    expect((await evaluate()).grantId).toBe(grant!.id);

    // Still a platform admin, no longer a superadmin, and the grant row is still active.
    await db
      .update(kilocode_users)
      .set({ is_super_admin: false })
      .where(eq(kilocode_users.id, superadmin.id));

    await expect(evaluate()).resolves.toMatchObject({ decision: 'deny_no_grant', grantId: null });
  });

  test('the fetch helper admits an allowlisted read when ON', async () => {
    const { organization, admin } = await orgAndAdmin();
    await insertGrant({
      actorKiloUserId: admin.id,
      organizationId: organization.id,
      actionClass: 'support_read',
    });

    await expect(
      ensureOrganizationAccessAndFetchOrg(
        { ...readCtx(admin), trpcPath: 'codeIndexing.search' },
        organization.id
      )
    ).resolves.toMatchObject({ id: organization.id });
  });

  test('ON reports not-allowlisted, not expired, when an old grant is expired', async () => {
    const { organization, admin } = await orgAndAdmin();
    await insertGrant({
      actorKiloUserId: admin.id,
      organizationId: organization.id,
      actionClass: 'support_read',
      status: 'expired',
    });

    await expect(
      resolveOrganizationAccess(writeCtxFor(admin), organization.id, {
        surface: 'rest',
        supportKey: '/api/organizations/[id]/user-tokens',
        requiredActionClass: 'support_write',
      })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: expect.objectContaining({ supportAccessReason: 'support_access_not_allowlisted' }),
    });
  });

  test('ON reports action-class when a write is requested with only an active read grant', async () => {
    const { organization, admin } = await orgAndAdmin();
    await insertGrant({
      actorKiloUserId: admin.id,
      organizationId: organization.id,
      actionClass: 'support_read',
    });
    const past = new Date(Date.now() - 60 * 60 * 1000);
    const approver = await insertTestUser({ is_admin: true });
    await db.insert(support_access_grants).values({
      actor_kilo_user_id: admin.id,
      organization_id: organization.id,
      action_class: 'support_write',
      status: 'revoked',
      approved_by_kilo_user_id: approver.id,
      reason: 'older revoked write grant',
      requested_duration_seconds: 600,
      requested_at: past.toISOString(),
      issued_at: past.toISOString(),
      expires_at: new Date(past.getTime() + 10 * 60 * 1000).toISOString(),
      revoked_at: past.toISOString(),
      revoke_reason: 'older revoked write grant',
    });

    await expect(
      ensureOrganizationAccess(writeCtxFor(admin), organization.id)
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: expect.objectContaining({ supportAccessReason: 'support_access_action_class' }),
    });
  });

  test('ON denies an owner-only read when the grant cannot stand in for the role', async () => {
    const { organization, admin } = await orgAndAdmin();
    const grant = await insertGrant({
      actorKiloUserId: admin.id,
      organizationId: organization.id,
      actionClass: 'support_read',
    });

    // The `organizations.usageStats` allow-list entry stands in for `member`,
    // which cannot satisfy an owner-only role set.
    await expect(
      ensureOrganizationAccess(readCtx(admin), organization.id, ['owner'])
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: expect.objectContaining({ supportAccessReason: 'support_access_action_class' }),
    });

    expect(events.find(event => event.kind === 'kilo_admin_elevation')).toMatchObject({
      supportDecision: 'deny_actor_permission',
      supportGrantId: grant.id,
      supportInheritedFromOrganizationId: null,
    });
  });

  test('ON admits an allowlisted read on a child through a grant on its parent', async () => {
    const admin = await staffAdmin();
    const { parent, child } = await parentAndChild();
    const grant = await insertGrant({
      actorKiloUserId: admin.id,
      organizationId: parent.id,
      actionClass: 'support_read',
    });

    const access = await resolveOrganizationAccess(readCtx(admin), child.id);

    expect(access).toMatchObject({
      kind: 'support',
      organizationId: child.id,
      grantId: grant.id,
      inheritedFromOrganizationId: parent.id,
      inheritedFromOrganizationName: parent.name,
    });
    const event = events.find(event => event.kind === 'kilo_admin_elevation');
    expect(event).toMatchObject({
      reason: 'organization_access',
      target: `organization:${child.id}`,
      supportDecision: 'support_grant',
      supportGrantId: grant.id,
      supportInheritedFromOrganizationId: parent.id,
    });
  });

  test('ON denies a write on a child with only a read grant on its parent', async () => {
    const admin = await staffAdmin();
    const { parent, child } = await parentAndChild();
    await insertGrant({
      actorKiloUserId: admin.id,
      organizationId: parent.id,
      actionClass: 'support_read',
    });

    await expect(ensureOrganizationAccess(writeCtxFor(admin), child.id)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: expect.objectContaining({ supportAccessReason: 'support_access_action_class' }),
    });
  });

  test('ON admits a write on a child through a fresh step-up and a write grant on its parent', async () => {
    const admin = await staffAdmin();
    const approver = await insertTestUser({ is_admin: true });
    const { parent, child } = await parentAndChild();
    const grant = await insertGrant({
      actorKiloUserId: admin.id,
      organizationId: parent.id,
      actionClass: 'support_write',
      approverKiloUserId: approver.id,
    });

    await expect(
      ensureOrganizationAccess(await writeCtxWithStepUp(admin, child.id), child.id)
    ).resolves.toBe('admin');

    const evidence = await db
      .select()
      .from(support_access_grant_events)
      .where(
        and(
          eq(support_access_grant_events.grant_id, grant.id),
          eq(support_access_grant_events.event_type, 'used_write')
        )
      );
    expect(evidence).toHaveLength(1);
    expect(evidence[0]).toMatchObject({
      organization_id: parent.id,
      metadata: { targetOrganizationId: child.id },
    });
  });

  test('ON inherited write on a child still rejects a bearer credential', async () => {
    const admin = await staffAdmin();
    const approver = await insertTestUser({ is_admin: true });
    const { parent, child } = await parentAndChild();
    await insertGrant({
      actorKiloUserId: admin.id,
      organizationId: parent.id,
      actionClass: 'support_write',
      approverKiloUserId: approver.id,
    });

    await expect(
      ensureOrganizationAccess(
        {
          user: admin,
          credential: 'human_bearer',
          trpcPath: 'organizations.settings.updateDefaultModel',
          trpcType: 'mutation',
        },
        child.id
      )
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: expect.objectContaining({ code: 'BEARER_NOT_ALLOWED' }),
    });
  });

  test('ON inherited write on a child still requires a fresh proof', async () => {
    const admin = await staffAdmin();
    const approver = await insertTestUser({ is_admin: true });
    const { parent, child } = await parentAndChild();
    await insertGrant({
      actorKiloUserId: admin.id,
      organizationId: parent.id,
      actionClass: 'support_write',
      approverKiloUserId: approver.id,
    });
    await enroll(admin.id);

    await expect(
      ensureOrganizationAccess(
        {
          user: admin,
          credential: 'session',
          webSessionId: writeSessionId,
          trpcPath: 'organizations.settings.updateDefaultModel',
          trpcType: 'mutation',
        },
        child.id
      )
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: expect.objectContaining({ code: 'MFA_REQUIRED' }),
    });
  });

  test('a grant on a child does not cover its parent or sibling', async () => {
    const admin = await staffAdmin();
    const { parent, child } = await parentAndChild();
    const sibling = await createTestOrganization(
      `support-sibling-${crypto.randomUUID()}`,
      (await insertTestUser({ is_admin: false })).id,
      0
    );
    await attachToParent(sibling.id, parent.id);
    await insertGrant({
      actorKiloUserId: admin.id,
      organizationId: child.id,
      actionClass: 'support_read',
    });

    for (const organizationId of [parent.id, sibling.id]) {
      await expect(ensureOrganizationAccess(readCtx(admin), organizationId)).rejects.toMatchObject({
        code: 'FORBIDDEN',
        cause: expect.objectContaining({ supportAccessReason: 'support_grant_required' }),
      });
    }
  });

  test('a parent grant does not cover a detached or deleted child', async () => {
    const admin = await staffAdmin();
    const { parent, child } = await parentAndChild();
    await insertGrant({
      actorKiloUserId: admin.id,
      organizationId: parent.id,
      actionClass: 'support_read',
    });

    await attachToParent(child.id, null);
    await expect(ensureOrganizationAccess(readCtx(admin), child.id)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: expect.objectContaining({ supportAccessReason: 'support_grant_required' }),
    });

    await attachToParent(child.id, parent.id);
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, child.id));
    await expect(ensureOrganizationAccess(readCtx(admin), child.id)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  test('a parent grant does not cover a child once the parent is deleted', async () => {
    const admin = await staffAdmin();
    const { parent, child } = await parentAndChild();
    await insertGrant({
      actorKiloUserId: admin.id,
      organizationId: parent.id,
      actionClass: 'support_read',
    });
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, parent.id));

    await expect(ensureOrganizationAccess(readCtx(admin), child.id)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: expect.objectContaining({ supportAccessReason: 'support_grant_required' }),
    });
  });

  test('ON reports expired and revoked parent grants for a child', async () => {
    const expiredAdmin = await staffAdmin();
    const expiredOrgs = await parentAndChild();
    await insertGrant({
      actorKiloUserId: expiredAdmin.id,
      organizationId: expiredOrgs.parent.id,
      actionClass: 'support_read',
      status: 'expired',
    });
    await expect(
      ensureOrganizationAccess(readCtx(expiredAdmin), expiredOrgs.child.id)
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: expect.objectContaining({ supportAccessReason: 'support_grant_expired' }),
    });

    const revokedAdmin = await staffAdmin();
    const revokedOrgs = await parentAndChild();
    await insertGrant({
      actorKiloUserId: revokedAdmin.id,
      organizationId: revokedOrgs.parent.id,
      actionClass: 'support_read',
      status: 'revoked',
    });
    await expect(
      ensureOrganizationAccess(readCtx(revokedAdmin), revokedOrgs.child.id)
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: expect.objectContaining({ supportAccessReason: 'support_grant_revoked' }),
    });
  });

  test('ON reports denied action-class telemetry with the inherited parent', async () => {
    const admin = await staffAdmin();
    const { parent, child } = await parentAndChild();
    const grant = await insertGrant({
      actorKiloUserId: admin.id,
      organizationId: parent.id,
      actionClass: 'support_read',
    });

    await expect(ensureOrganizationAccess(writeCtxFor(admin), child.id)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: expect.objectContaining({ supportAccessReason: 'support_access_action_class' }),
    });

    expect(events.find(event => event.kind === 'kilo_admin_elevation')).toMatchObject({
      target: `organization:${child.id}`,
      supportDecision: 'deny_action_class',
      supportGrantId: grant.id,
      supportInheritedFromOrganizationId: parent.id,
    });
  });

  test('ON reports not-allowlisted denial telemetry with the inherited parent', async () => {
    const admin = await staffAdmin();
    const { parent, child } = await parentAndChild();
    const grant = await insertGrant({
      actorKiloUserId: admin.id,
      organizationId: parent.id,
      actionClass: 'support_read',
    });

    await expect(
      ensureOrganizationAccess(
        { ...readCtx(admin), trpcPath: 'organizations.notAllowlisted' },
        child.id
      )
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: expect.objectContaining({ supportAccessReason: 'support_access_not_allowlisted' }),
    });

    expect(events.find(event => event.kind === 'kilo_admin_elevation')).toMatchObject({
      target: `organization:${child.id}`,
      supportDecision: 'deny_not_allowlisted',
      supportGrantId: grant.id,
      supportInheritedFromOrganizationId: parent.id,
    });
  });

  test("a deleted parent's expired grant does not report expired for the child", async () => {
    const admin = await staffAdmin();
    const { parent, child } = await parentAndChild();
    await insertGrant({
      actorKiloUserId: admin.id,
      organizationId: parent.id,
      actionClass: 'support_read',
      status: 'expired',
    });
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, parent.id));

    await expect(ensureOrganizationAccess(readCtx(admin), child.id)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: expect.objectContaining({ supportAccessReason: 'support_grant_required' }),
    });
  });

  test('an active but time-expired parent grant does not admit the child', async () => {
    const admin = await staffAdmin();
    const { parent, child } = await parentAndChild();
    await insertGrant({
      actorKiloUserId: admin.id,
      organizationId: parent.id,
      actionClass: 'support_read',
      expiresAtPassed: true,
    });

    await expect(ensureOrganizationAccess(readCtx(admin), child.id)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: expect.objectContaining({ supportAccessReason: 'support_grant_required' }),
    });
  });

  test('a child grant is preferred over a parent grant', async () => {
    const admin = await staffAdmin();
    const { parent, child } = await parentAndChild();
    await insertGrant({
      actorKiloUserId: admin.id,
      organizationId: parent.id,
      actionClass: 'support_read',
    });
    const childGrant = await insertGrant({
      actorKiloUserId: admin.id,
      organizationId: child.id,
      actionClass: 'support_read',
    });

    const access = await resolveOrganizationAccess(readCtx(admin), child.id);
    expect(access).toMatchObject({
      kind: 'support',
      grantId: childGrant.id,
      organizationId: child.id,
      inheritedFromOrganizationId: null,
    });
  });

  test('a blocked or non-admin actor with a parent grant is denied on the child', async () => {
    const blocked = await staffAdmin();
    const blockedOrgs = await parentAndChild();
    await insertGrant({
      actorKiloUserId: blocked.id,
      organizationId: blockedOrgs.parent.id,
      actionClass: 'support_read',
    });
    await db
      .update(kilocode_users)
      .set({ blocked_reason: 'test block' })
      .where(eq(kilocode_users.id, blocked.id));
    const blockedUser = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, blocked.id),
    });
    await expect(
      ensureOrganizationAccess(readCtx(blockedUser!), blockedOrgs.child.id)
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Admin access required',
    });

    const demoted = await staffAdmin();
    const demotedOrgs = await parentAndChild();
    await insertGrant({
      actorKiloUserId: demoted.id,
      organizationId: demotedOrgs.parent.id,
      actionClass: 'support_read',
    });
    await db
      .update(kilocode_users)
      .set({ is_admin: false })
      .where(eq(kilocode_users.id, demoted.id));
    const demotedUser = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, demoted.id),
    });
    await expect(
      ensureOrganizationAccess(readCtx(demotedUser!), demotedOrgs.child.id)
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  test('ON denies a never-list surface on a child even with a parent write grant', async () => {
    const admin = await staffAdmin();
    const approver = await insertTestUser({ is_admin: true });
    const { parent, child } = await parentAndChild();
    await insertGrant({
      actorKiloUserId: admin.id,
      organizationId: parent.id,
      actionClass: 'support_write',
      approverKiloUserId: approver.id,
    });

    await expect(
      resolveOrganizationAccess(writeCtxFor(admin), child.id, {
        surface: 'rest',
        supportKey: '/api/organizations/[id]/user-tokens',
        requiredActionClass: 'support_write',
      })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: expect.objectContaining({ supportAccessReason: 'support_access_not_allowlisted' }),
    });
  });

  test('ON fails closed when the membership read fails for an admin', async () => {
    const { organization, admin } = await orgAndAdmin();
    const originalSelect = db.select.bind(db);
    const selectSpy = jest.spyOn(db, 'select').mockImplementation((...args) => {
      const builder = originalSelect(...args);
      return new Proxy(builder, {
        get(target, property, receiver) {
          if (property === 'from') {
            return (table: Parameters<typeof target.from>[0]) => {
              if (table === organization_memberships) {
                throw new Error('membership lookup failed');
              }
              return target.from(table);
            };
          }
          const value = Reflect.get(target, property, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    });
    try {
      await expect(ensureOrganizationAccess(readCtx(admin), organization.id)).rejects.toMatchObject(
        {
          code: 'FORBIDDEN',
          cause: expect.objectContaining({
            supportAccessReason: 'support_grant_lookup_failed',
          }),
        }
      );
    } finally {
      selectSpy.mockRestore();
    }
  });

  test('member-only never admits a grant but admits a real admin member', async () => {
    const { organization, admin } = await orgAndAdmin();
    await insertGrant({
      actorKiloUserId: admin.id,
      organizationId: organization.id,
      actionClass: 'support_read',
    });
    await expect(
      ensureMemberOrganizationAccess({ id: admin.id }, organization.id)
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

    await db.insert(organization_memberships).values({
      organization_id: organization.id,
      kilo_user_id: admin.id,
      role: 'admin',
      invited_by: 'test',
    });
    await expect(ensureMemberOrganizationAccess({ id: admin.id }, organization.id)).resolves.toBe(
      'admin'
    );
  });

  test('ON batch roles contain only real memberships', async () => {
    const { organization, admin } = await orgAndAdmin();
    const other = await orgAndAdmin();
    await db.insert(organization_memberships).values({
      organization_id: organization.id,
      kilo_user_id: admin.id,
      role: 'owner',
      invited_by: 'test',
    });

    const roles = await getOrganizationsAccessRoles({ user: admin } as TRPCContext, [
      organization.id,
      other.organization.id,
    ]);

    expect(roles.get(organization.id)).toBe('owner');
    expect(roles.has(other.organization.id)).toBe(false);
  });

  test('ON denies an active grant after the admin is demoted or blocked', async () => {
    const demoted = await orgAndAdmin();
    await insertGrant({
      actorKiloUserId: demoted.admin.id,
      organizationId: demoted.organization.id,
      actionClass: 'support_read',
    });
    await db
      .update(kilocode_users)
      .set({ is_admin: false })
      .where(eq(kilocode_users.id, demoted.admin.id));
    const demotedUser = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, demoted.admin.id),
    });
    await expect(
      ensureOrganizationAccess(readCtx(demotedUser!), demoted.organization.id)
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

    const blocked = await orgAndAdmin();
    await insertGrant({
      actorKiloUserId: blocked.admin.id,
      organizationId: blocked.organization.id,
      actionClass: 'support_read',
    });
    await db
      .update(kilocode_users)
      .set({ blocked_reason: 'test block' })
      .where(eq(kilocode_users.id, blocked.admin.id));
    const blockedUser = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, blocked.admin.id),
    });
    await expect(
      ensureOrganizationAccess(readCtx(blockedUser!), blocked.organization.id)
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Admin access required',
    });
  });

  test('platform operations record no support decision', async () => {
    const { organization, admin } = await orgAndAdmin();
    await requireLiveOrganizationForPlatformAdmin(readCtx(admin), organization.id, ['owner']);
    const event = events.find(event => event.kind === 'kilo_admin_elevation');
    expect(event).toMatchObject({ reason: 'organization_access' });
    expect(event).toMatchObject({ supportDecision: null });
  });
});

describe('organizationMemberProcedure replica membership read', () => {
  const router = createTRPCRouter({
    ping: organizationMemberProcedure.query(({ ctx }) => ctx.user.id),
  });
  const createCaller = createCallerFactory(router);

  afterEach(async () => {
    jest.restoreAllMocks();
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organization_memberships);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organizations);
  });

  function ctxFor(user: User, fromDb?: TRPCContext['fromDb']): TRPCContext {
    return { user, authViaToken: false, tokenSource: null, ip: null, fromDb };
  }

  /** Wraps every query builder so each execution is delayed and overlapping reads are counted. */
  function trackingSelect() {
    let active = 0;
    let maxActive = 0;
    const wrap = <T extends object>(builder: T): T =>
      new Proxy(builder, {
        get(target, property) {
          if (property === 'then') {
            return (
              onFulfilled?: (value: unknown) => unknown,
              onRejected?: (reason: unknown) => unknown
            ) => {
              active += 1;
              maxActive = Math.max(maxActive, active);
              return new Promise<void>(resolve => setImmediate(resolve))
                .then(() => Promise.resolve(target as Promise<unknown>))
                .then(
                  value => {
                    active -= 1;
                    return onFulfilled ? onFulfilled(value) : value;
                  },
                  reason => {
                    active -= 1;
                    return onRejected ? onRejected(reason) : Promise.reject(reason);
                  }
                );
            };
          }
          const value: unknown = Reflect.get(target, property);
          if (typeof value !== 'function') return value;
          return (...args: unknown[]) => {
            const result: unknown = value.apply(target, args);
            return result !== null && typeof result === 'object' ? wrap(result as object) : result;
          };
        },
      }) as T;
    return { wrap, maxActive: () => maxActive };
  }

  /** A read client whose every query chain resolves to the given rows, or throws on `select`. */
  function fakeReplica(outcome: 'empty' | 'throws') {
    const select = jest.fn(() => {
      if (outcome === 'throws') throw new Error('replica unavailable');
      const chain: unknown = new Proxy(() => chain, {
        get: (_target, property) =>
          property === 'then' ? (resolve: (rows: unknown[]) => void) => resolve([]) : () => chain,
      });
      return chain;
    });
    return { select, client: { select } as unknown as TRPCContext['fromDb'] };
  }

  /** A read client whose every query chain resolves to the given rows. */
  function fakeReplicaWithRows(rows: unknown[]) {
    const select = jest.fn(() => {
      const chain: unknown = new Proxy(() => chain, {
        get: (_target, property) =>
          property === 'then'
            ? (resolve: (value: unknown[]) => void) => resolve(rows)
            : () => chain,
      });
      return chain;
    });
    return { select, client: { select } as unknown as TRPCContext['fromDb'] };
  }

  async function member() {
    const user = await insertTestUser({ is_admin: false });
    const organization = await createTestOrganization(
      `replica-member-${crypto.randomUUID()}`,
      user.id,
      0
    );
    return { user, organization };
  }

  test('a granting replica read admits the member without reading the primary', async () => {
    const { user, organization } = await member();
    const select = db.select.bind(db);
    const replicaSelect = jest.fn(select);
    const primarySelect = jest.spyOn(db, 'select');
    const fromDb = { select: replicaSelect } as unknown as TRPCContext['fromDb'];

    await expect(
      createCaller(ctxFor(user, fromDb)).ping({ organizationId: organization.id })
    ).resolves.toBe(user.id);

    expect(replicaSelect).toHaveBeenCalled();
    expect(primarySelect).not.toHaveBeenCalled();
  });

  test('a replica read that grants no role falls back to the primary', async () => {
    const { user, organization } = await member();
    const replica = fakeReplica('empty');
    const primarySelect = jest.spyOn(db, 'select');

    await expect(
      createCaller(ctxFor(user, replica.client)).ping({ organizationId: organization.id })
    ).resolves.toBe(user.id);

    expect(replica.select).toHaveBeenCalled();
    expect(primarySelect).toHaveBeenCalled();
  });

  test('a replica role excluded by the requested roles falls back to the primary', async () => {
    const user = await insertTestUser({ is_admin: false });
    const organization = await createTestOrganization(
      `replica-role-${crypto.randomUUID()}`,
      user.id,
      0
    );
    const replica = fakeReplicaWithRows([{ role: 'member', organizationId: organization.id }]);
    const primarySelect = jest.spyOn(db, 'select');

    const access = await resolveOrganizationAccess(ctxFor(user, replica.client), organization.id, {
      roles: ['owner'],
    });

    expect(access).toEqual({ kind: 'member', role: 'owner' });
    expect(replica.select).toHaveBeenCalled();
    expect(primarySelect).toHaveBeenCalled();
  });

  test('a failed replica read falls back to the primary', async () => {
    const { user, organization } = await member();
    const replica = fakeReplica('throws');

    await expect(
      createCaller(ctxFor(user, replica.client)).ping({ organizationId: organization.id })
    ).resolves.toBe(user.id);

    expect(replica.select).toHaveBeenCalled();
  });

  test('a non-member is still rejected when the replica returns no rows', async () => {
    const { organization } = await member();
    const outsider = await insertTestUser({ is_admin: false });
    const replica = fakeReplica('empty');

    await expect(
      createCaller(ctxFor(outsider, replica.client)).ping({ organizationId: organization.id })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(replica.select).toHaveBeenCalled();
  });

  test('without a replica client the primary is read', async () => {
    const { user, organization } = await member();
    const primarySelect = jest.spyOn(db, 'select');

    await expect(
      createCaller(ctxFor(user)).ping({ organizationId: organization.id })
    ).resolves.toBe(user.id);
    expect(primarySelect).toHaveBeenCalled();
  });

  async function requireSso(organizationId: string) {
    await db.insert(organization_sso_domains).values({
      organization_id: organizationId,
      domain: `sso-${crypto.randomUUID()}.example.test`,
    });
  }

  test('runs replica membership and SSO checks concurrently without primary reads', async () => {
    const { user, organization } = await member();
    await requireSso(organization.id);
    const boundSelect = db.select.bind(db);
    const tracker = trackingSelect();
    const replicaSelect = jest.fn((...args: Parameters<typeof boundSelect>) =>
      tracker.wrap(boundSelect(...args))
    );
    const primarySelect = jest.spyOn(db, 'select');
    const fromDb = { select: replicaSelect } as unknown as TRPCContext['fromDb'];

    await expect(
      createCaller({
        ...ctxFor(user, fromDb),
        userBearerFamily: 'uts',
        utsInteractiveSso: { amr: ['sso'] },
      }).ping({ organizationId: organization.id })
    ).resolves.toBe(user.id);

    expect(replicaSelect).toHaveBeenCalled();
    expect(tracker.maxActive()).toBeGreaterThanOrEqual(2);
    expect(primarySelect).not.toHaveBeenCalled();
  });

  test('enforces an SSO refusal from the replica client without primary reads', async () => {
    const { user, organization } = await member();
    await requireSso(organization.id);
    const boundSelect = db.select.bind(db);
    const replicaSelect = jest.fn((...args: Parameters<typeof boundSelect>) =>
      boundSelect(...args)
    );
    const primarySelect = jest.spyOn(db, 'select');
    const fromDb = { select: replicaSelect } as unknown as TRPCContext['fromDb'];

    await expect(
      createCaller({
        ...ctxFor(user, fromDb),
        userBearerFamily: 'uts',
        utsInteractiveSso: { amr: undefined },
      }).ping({ organizationId: organization.id })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(primarySelect).not.toHaveBeenCalled();
  });

  test('a non-granting replica read falls back to parallel primary membership and SSO reads', async () => {
    const { user, organization } = await member();
    await requireSso(organization.id);
    const replica = fakeReplica('empty');
    const originalSelect = db.select.bind(db);
    const tracker = trackingSelect();
    const primarySelect = jest
      .spyOn(db, 'select')
      .mockImplementation((...args) => tracker.wrap(originalSelect(...args)));

    await expect(
      createCaller({
        ...ctxFor(user, replica.client),
        userBearerFamily: 'uts',
        utsInteractiveSso: { amr: ['sso'] },
      }).ping({ organizationId: organization.id })
    ).resolves.toBe(user.id);

    expect(replica.select).toHaveBeenCalled();
    expect(primarySelect).toHaveBeenCalled();
    expect(tracker.maxActive()).toBeGreaterThanOrEqual(2);
  });

  test('a non-member on an SSO-required organization gets the membership refusal', async () => {
    const { organization } = await member();
    const outsider = await insertTestUser({ is_admin: false });
    await requireSso(organization.id);

    await expect(
      createCaller({
        ...ctxFor(outsider),
        userBearerFamily: 'uts',
        utsInteractiveSso: { amr: undefined },
      }).ping({ organizationId: organization.id })
    ).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      message: BITBUCKET_ORGANIZATION_ACCESS_DENIED_MESSAGE,
    });
  });

  test('caller-supplied membership rows use the primary SSO policy, not the replica', async () => {
    const { user, organization } = await member();
    await requireSso(organization.id);
    const replica = fakeReplica('empty');
    const primarySelect = jest.spyOn(db, 'select');

    await expect(
      resolveOrganizationAccess(
        {
          ...ctxFor(user, replica.client),
          userBearerFamily: 'uts',
          utsInteractiveSso: { amr: undefined },
        },
        organization.id,
        { membershipRows: [{ role: 'owner' }] }
      )
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    expect(replica.select).not.toHaveBeenCalled();
    expect(primarySelect).toHaveBeenCalled();
  });
});

/**
 * The credential's own tenant constraints decide before membership: a signed organization must
 * equal the one the procedure names, and an interactive UTS bearer answers to that organization's
 * live SSO policy once the procedure resolves it.
 */
describe('organization credential binding', () => {
  const router = createTRPCRouter({
    memberPing: organizationMemberProcedure.query(({ ctx }) => ctx.user.id),
    memberMutation: organizationMemberMutationProcedure.mutation(({ ctx }) => ctx.user.id),
    memberOnlyMutation: organizationMemberOnlyMutationProcedure.mutation(({ ctx }) => ctx.user.id),
  });
  const createCaller = createCallerFactory(router);

  afterEach(async () => {
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organization_memberships);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organizations);
  });

  function utsCtx(user: User, extra: Partial<TRPCContext> = {}): TRPCContext {
    return {
      user,
      authViaToken: true,
      tokenSource: null,
      ip: null,
      userBearerFamily: 'uts',
      ...extra,
    };
  }

  async function ownedOrganization(userId: string) {
    return createTestOrganization(`binding-${crypto.randomUUID()}`, userId, 0);
  }

  async function requireSso(organizationId: string) {
    await db.insert(organization_sso_domains).values({
      organization_id: organizationId,
      domain: `sso-${crypto.randomUUID()}.example.test`,
    });
  }

  test('assertOrganizationsSso evaluates every organization in a batch for an interactive sign-in', async () => {
    const user = await insertTestUser({ is_admin: false });
    const required = await ownedOrganization(user.id);
    await requireSso(required.id);
    const open = await ownedOrganization(user.id);

    for (const organizationIds of [
      [open.id, required.id],
      [required.id, open.id],
      [open.id.toUpperCase(), required.id.toUpperCase()],
    ]) {
      await expect(assertOrganizationsSso({ user }, organizationIds)).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
    }
    await expect(assertOrganizationSso({}, required.id.toUpperCase())).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(assertOrganizationSso({}, open.id.toUpperCase())).resolves.toBeUndefined();

    await expect(
      assertOrganizationsSso({ user, browserSso: { ssoOrganizationId: required.id } }, [
        open.id,
        required.id,
      ])
    ).resolves.toBeUndefined();
    await expect(
      assertOrganizationsSso({ user, browserSso: { ssoOrganizationId: open.id } }, [
        open.id,
        required.id,
      ])
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      assertOrganizationsSso({ user, browserSso: { ssoOrganizationId: required.id } }, [
        required.id.toUpperCase(),
      ])
    ).resolves.toBeUndefined();

    for (const extra of [
      { user: { is_bot: true } },
      { botId: 'bot-1' },
      { cloudAgentAuthority: { kind: 'agent' } },
      { delegatedWorkload: true },
      { internalApiUse: true },
      { credential: 'delegated_workload' },
      { credential: 'service_assertion' },
    ]) {
      await expect(
        assertOrganizationsSso({ user, ...extra }, [open.id, required.id])
      ).resolves.toBeUndefined();
    }

    for (const extra of [
      { user: { is_bot: false } },
      { delegatedWorkload: false },
      { internalApiUse: false },
      { credential: 'human_bearer' },
    ]) {
      await expect(assertOrganizationsSso({ user, ...extra }, [required.id])).rejects.toMatchObject(
        {
          code: 'FORBIDDEN',
        }
      );
    }
  });

  test('assertOrganizationsSso keeps a signed or interactive UTS credential scoped to its organization', async () => {
    const user = await insertTestUser({ is_admin: false });
    const required = await ownedOrganization(user.id);
    await requireSso(required.id);
    const open = await ownedOrganization(user.id);

    for (const organizationIds of [
      [open.id, required.id],
      [required.id, open.id],
    ]) {
      await expect(
        assertOrganizationsSso(
          { userBearerFamily: 'uts', signedOrganizationId: open.id.toUpperCase() },
          organizationIds
        )
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    await expect(
      assertOrganizationsSso(
        { userBearerFamily: 'uts', signedOrganizationId: required.id.toUpperCase() },
        [required.id]
      )
    ).resolves.toBeUndefined();
    await expect(
      assertOrganizationsSso({ userBearerFamily: 'uts', signedOrganizationId: required.id }, [
        required.id.toUpperCase(),
      ])
    ).resolves.toBeUndefined();
    await expect(
      assertOrganizationSso(
        { userBearerFamily: 'uts', signedOrganizationId: required.id },
        required.id.toUpperCase()
      )
    ).resolves.toBeUndefined();
    expect(
      organizationSsoAdmissionForOrganization(
        { userBearerFamily: 'uts', signedOrganizationId: required.id },
        required.id.toUpperCase()
      )
    ).toEqual({ kind: 'grant' });
    await expect(
      assertOrganizationsSso({ userBearerFamily: 'uts', utsInteractiveSso: { amr: ['sso'] } }, [
        open.id,
        required.id,
      ])
    ).resolves.toBeUndefined();
    await expect(
      assertOrganizationSso(
        {
          userBearerFamily: 'uts',
          signedOrganizationId: open.id,
          utsInteractiveSso: { amr: ['sso'] },
        },
        required.id
      )
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      assertOrganizationsSso(
        {
          userBearerFamily: 'uts',
          signedOrganizationId: open.id,
          utsInteractiveSso: { amr: ['sso'] },
        },
        [open.id, required.id]
      )
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      assertOrganizationsSso(
        {
          userBearerFamily: 'uts',
          browserSso: { ssoOrganizationId: required.id },
        },
        [required.id]
      )
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  test('assertOrganizationsSso refuses with SERVICE_UNAVAILABLE when a batch policy read fails', async () => {
    const user = await insertTestUser({ is_admin: false });
    const required = await ownedOrganization(user.id);
    await requireSso(required.id);
    const failingClient = {
      select: () => {
        throw new Error('policy read failed');
      },
    } as unknown as typeof db;

    await expect(
      assertOrganizationsSso({ user }, [required.id], failingClient)
    ).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
  });

  test('resolveEffectiveOrganizationSsoPolicies answers every requested spelling of a batch id', async () => {
    const user = await insertTestUser({ is_admin: false });
    const required = await ownedOrganization(user.id);
    await requireSso(required.id);
    const open = await ownedOrganization(user.id);

    const policies = await resolveEffectiveOrganizationSsoPolicies([
      open.id.toUpperCase(),
      required.id,
      open.id,
      required.id.toUpperCase(),
    ]);
    expect(policies.get(open.id.toUpperCase())).toEqual({
      status: 'not_required',
      organizationId: open.id,
    });
    expect(policies.get(required.id)).toMatchObject({
      status: 'required',
      organizationId: required.id,
    });
    expect(policies.get(open.id)).toMatchObject({ status: 'not_required' });
    expect(policies.get(required.id.toUpperCase())).toMatchObject({ status: 'required' });
  });

  test('assertOrganizationSso admits browser provenance bound through the WorkOS organization', async () => {
    const user = await insertTestUser({ is_admin: false });
    const organization = await ownedOrganization(user.id);
    await requireSso(organization.id);
    await db
      .update(organizations)
      .set({ external_org_id: 'org_browser_binding' })
      .where(eq(organizations.id, organization.id));

    await expect(
      assertOrganizationSso(
        { user, browserSso: { workosOrganizationId: 'org_browser_binding' } },
        organization.id
      )
    ).resolves.toBeUndefined();
    await expect(
      assertOrganizationSso(
        { user, browserSso: { workosOrganizationId: 'org_other_binding' } },
        organization.id
      )
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      assertOrganizationsSso(
        { user, browserSso: { workosOrganizationId: 'org_browser_binding' } },
        [organization.id.toUpperCase()]
      )
    ).resolves.toBeUndefined();
  });

  test('organizationRestAccessContext carries browser provenance without a web session id', async () => {
    const user = await insertTestUser({ is_admin: false });
    const organization = await ownedOrganization(user.id);
    await requireSso(organization.id);
    const request = { headers: new Headers() };

    const matching = organizationRestAccessContext(
      {
        user,
        credential: 'session',
        ssoSourceOrganizationId: organization.id,
      } as unknown as Parameters<typeof organizationRestAccessContext>[0],
      request
    );
    await expect(assertOrganizationSso(matching, organization.id)).resolves.toBeUndefined();

    const provenanceOnly = organizationRestAccessContext(
      {
        user,
        ssoSourceOrganizationId: organization.id,
      } as unknown as Parameters<typeof organizationRestAccessContext>[0],
      request
    );
    await expect(assertOrganizationSso(provenanceOnly, organization.id)).resolves.toBeUndefined();

    const refused = organizationRestAccessContext(
      {
        user,
        credential: 'session',
        ssoSourceOrganizationId: crypto.randomUUID(),
      } as unknown as Parameters<typeof organizationRestAccessContext>[0],
      request
    );
    await expect(assertOrganizationSso(refused, organization.id)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  test('organizationRestAccessContext derives browser provenance from each session marker without a web session id', async () => {
    const user = await insertTestUser({ is_admin: false });
    const organization = await ownedOrganization(user.id);
    await requireSso(organization.id);
    const request = { headers: new Headers() };
    const restAuth = (extra: Record<string, unknown>) =>
      extra as unknown as Parameters<typeof organizationRestAccessContext>[0];
    const browserSsoFor = (extra: Record<string, unknown>) =>
      organizationRestAccessContext(restAuth({ user, ...extra }), request).browserSso;

    expect(browserSsoFor({ credential: 'session' })).toEqual({});
    expect(browserSsoFor({ credential: 'uts_session' })).toEqual({});
    expect(browserSsoFor({ webSessionId: 'web-session-1' })).toEqual({});
    expect(browserSsoFor({ browserSessionFamily: 'uts' })).toEqual({});
    expect(browserSsoFor({ browserSessionSsoOrganization: organization.id })).toEqual({
      workosOrganizationId: organization.id,
    });

    const sourceOrganizationContext = organizationRestAccessContext(
      restAuth({ user, ssoSourceOrganizationId: organization.id }),
      request
    );
    expect(sourceOrganizationContext.browserSso).toEqual({
      ssoOrganizationId: organization.id,
    });
    await expect(
      assertOrganizationSso(sourceOrganizationContext, organization.id)
    ).resolves.toBeUndefined();

    const otherOrganizationId = crypto.randomUUID();
    const otherOrganizationContext = organizationRestAccessContext(
      restAuth({ user, credential: 'session', ssoSourceOrganizationId: otherOrganizationId }),
      request
    );
    expect(otherOrganizationContext.browserSso).toEqual({
      ssoOrganizationId: otherOrganizationId,
    });
    await expect(
      assertOrganizationSso(otherOrganizationContext, organization.id)
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  test('organizationRestAccessContext keeps non-browser credentials out of browser provenance', async () => {
    const user = await insertTestUser({ is_admin: false });
    const organization = await ownedOrganization(user.id);
    const request = { headers: new Headers() };
    const restAuth = (extra: Record<string, unknown>) =>
      extra as unknown as Parameters<typeof organizationRestAccessContext>[0];
    const browserSsoFor = (extra: Record<string, unknown>) =>
      organizationRestAccessContext(restAuth({ user, ...extra }), request).browserSso;

    expect(
      browserSsoFor({
        credential: 'human_bearer',
        ssoSourceOrganizationId: organization.id,
      })
    ).toBeUndefined();
    expect(
      browserSsoFor({
        userBearerFamily: 'uts',
        credential: 'uts_session',
        ssoSourceOrganizationId: organization.id,
      })
    ).toBeUndefined();
    expect(
      browserSsoFor({
        userBearerFamily: 'uts',
        browserSessionFamily: 'uts',
        browserSessionSsoOrganization: organization.id,
      })
    ).toBeUndefined();
  });

  test('organizationRestAccessContext keeps bot and workload markers for grant admission', async () => {
    const user = await insertTestUser({ is_admin: false });
    const organization = await ownedOrganization(user.id);
    await requireSso(organization.id);
    const request = { headers: new Headers() };
    const restAuth = (extra: Record<string, unknown>) =>
      extra as unknown as Parameters<typeof organizationRestAccessContext>[0];

    const botContext = organizationRestAccessContext(
      restAuth({ user, botId: 'bot-1', credential: 'human_bearer' }),
      request
    );
    expect(botContext.botId).toBe('bot-1');
    expect(botContext.browserSso).toBeUndefined();
    await expect(assertOrganizationSso(botContext, organization.id)).resolves.toBeUndefined();

    const workloadContext = organizationRestAccessContext(
      restAuth({
        user,
        cloudAgentAuthority: { kind: 'agent' },
        credential: 'human_bearer',
      }),
      request
    );
    expect(workloadContext.cloudAgentAuthority).toEqual({ kind: 'agent' });
    expect(workloadContext.browserSso).toBeUndefined();
    await expect(assertOrganizationSso(workloadContext, organization.id)).resolves.toBeUndefined();
  });

  test('assertOrganizationSso does not reuse browser provenance for a UTS context without interactive SSO', async () => {
    const user = await insertTestUser({ is_admin: false });
    const organization = await ownedOrganization(user.id);
    await requireSso(organization.id);

    await expect(
      assertOrganizationSso(
        {
          user,
          userBearerFamily: 'uts',
          browserSso: { ssoOrganizationId: organization.id },
        },
        organization.id
      )
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  test('refuses a personal bearer without SSO on an SSO-required organization', async () => {
    const user = await insertTestUser({ is_admin: false });
    const organization = await ownedOrganization(user.id);
    await requireSso(organization.id);

    await expect(
      createCaller(utsCtx(user, { utsInteractiveSso: { amr: ['google'] } })).memberPing({
        organizationId: organization.id,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  test('denies the SSO refusal before a mutation runs', async () => {
    const user = await insertTestUser({ is_admin: false });
    const organization = await ownedOrganization(user.id);
    await requireSso(organization.id);

    await expect(
      createCaller(utsCtx(user, { utsInteractiveSso: { amr: undefined } })).memberMutation({
        organizationId: organization.id,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  test('reaches the membership-only surfaces only after the SSO policy admits', async () => {
    const user = await insertTestUser({ is_admin: false });
    const organization = await ownedOrganization(user.id);
    await requireSso(organization.id);

    await expect(
      createCaller(utsCtx(user, { utsInteractiveSso: { amr: ['google'] } })).memberOnlyMutation({
        organizationId: organization.id,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  test('admits a personal bearer whose SSO session covers the organization', async () => {
    const user = await insertTestUser({ is_admin: false });
    const organization = await ownedOrganization(user.id);
    await requireSso(organization.id);

    await expect(
      createCaller(utsCtx(user, { utsInteractiveSso: { amr: ['sso'] } })).memberPing({
        organizationId: organization.id,
      })
    ).resolves.toBe(user.id);
  });

  test('refuses a personal bearer whose SSO session signed through another organization', async () => {
    const user = await insertTestUser({ is_admin: false });
    const organization = await ownedOrganization(user.id);
    await requireSso(organization.id);
    await db
      .update(organizations)
      .set({ external_org_id: 'org_target' })
      .where(eq(organizations.id, organization.id));

    await expect(
      createCaller(
        utsCtx(user, {
          utsInteractiveSso: { amr: ['sso'], ssoOrganizationId: 'org_other' },
        })
      ).memberPing({ organizationId: organization.id })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  test('admits a personal bearer whose SSO session signed through this organization', async () => {
    const user = await insertTestUser({ is_admin: false });
    const organization = await ownedOrganization(user.id);
    await requireSso(organization.id);
    await db
      .update(organizations)
      .set({ external_org_id: 'org_target' })
      .where(eq(organizations.id, organization.id));

    await expect(
      createCaller(
        utsCtx(user, {
          utsInteractiveSso: { amr: ['sso'], ssoOrganizationId: 'org_target' },
        })
      ).memberPing({ organizationId: organization.id })
    ).resolves.toBe(user.id);
  });

  test('admits a personal bearer minted before provenance was recorded', async () => {
    const user = await insertTestUser({ is_admin: false });
    const organization = await ownedOrganization(user.id);
    await requireSso(organization.id);
    await db
      .update(organizations)
      .set({ external_org_id: 'org_target' })
      .where(eq(organizations.id, organization.id));

    await expect(
      createCaller(utsCtx(user, { utsInteractiveSso: { amr: ['sso'] } })).memberPing({
        organizationId: organization.id,
      })
    ).resolves.toBe(user.id);
  });

  test('admits a personal bearer to an organization without an SSO policy', async () => {
    const user = await insertTestUser({ is_admin: false });
    const organization = await ownedOrganization(user.id);

    await expect(
      createCaller(utsCtx(user, { utsInteractiveSso: { amr: undefined } })).memberPing({
        organizationId: organization.id,
      })
    ).resolves.toBe(user.id);
  });

  test('refuses a signed organization when the procedure names another', async () => {
    const user = await insertTestUser({ is_admin: false });
    const signed = await ownedOrganization(user.id);
    const other = await ownedOrganization(user.id);

    await expect(
      createCaller(utsCtx(user, { signedOrganizationId: signed.id })).memberPing({
        organizationId: other.id,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  test('admits a signed organization the procedure names', async () => {
    const user = await insertTestUser({ is_admin: false });
    const organization = await ownedOrganization(user.id);

    await expect(
      createCaller(utsCtx(user, { signedOrganizationId: organization.id })).memberPing({
        organizationId: organization.id,
      })
    ).resolves.toBe(user.id);
  });

  test('keeps an unbound personal bearer on the membership check', async () => {
    const user = await insertTestUser({ is_admin: false });
    const organization = await ownedOrganization(user.id);

    await expect(
      createCaller(utsCtx(user)).memberPing({ organizationId: organization.id })
    ).resolves.toBe(user.id);
  });

  test('refuses a legacy Kilo API bearer on an SSO-required organization', async () => {
    const user = await insertTestUser({ is_admin: false });
    const organization = await ownedOrganization(user.id);
    await requireSso(organization.id);
    const legacyCtx = { ...utsCtx(user), userBearerFamily: undefined };

    await expect(
      createCaller(legacyCtx).memberPing({ organizationId: organization.id })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(ensureOrganizationsAccess(legacyCtx, [organization.id])).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  test('refuses an unwrapped personal non-interactive UTS bearer on an SSO-required organization', async () => {
    const user = await insertTestUser({ is_admin: false });
    const organization = await ownedOrganization(user.id);
    await requireSso(organization.id);

    await expect(
      createCaller(utsCtx(user)).memberPing({ organizationId: organization.id })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(ensureOrganizationsAccess(utsCtx(user), [organization.id])).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  test('keeps grant-based admission for an organization-bound non-interactive UTS bearer', async () => {
    const user = await insertTestUser({ is_admin: false });
    const organization = await ownedOrganization(user.id);
    await requireSso(organization.id);

    await expect(
      createCaller(utsCtx(user, { signedOrganizationId: organization.id })).memberPing({
        organizationId: organization.id,
      })
    ).resolves.toBe(user.id);
    await expect(
      ensureOrganizationsAccess(utsCtx(user, { signedOrganizationId: organization.id }), [
        organization.id,
      ])
    ).resolves.toBeUndefined();
  });

  test('keeps grant-based admission for non-UTS internal service credentials', async () => {
    const user = await insertTestUser({ is_admin: false });
    const organization = await ownedOrganization(user.id);
    await requireSso(organization.id);
    const serviceCtx = {
      ...utsCtx(user),
      userBearerFamily: undefined,
      internalApiUse: true,
    };

    await expect(
      createCaller(serviceCtx).memberPing({ organizationId: organization.id })
    ).resolves.toBe(user.id);
    await expect(ensureOrganizationsAccess(serviceCtx, [organization.id])).resolves.toBeUndefined();
  });

  test('refuses a signed organization in a batch that names another', async () => {
    const user = await insertTestUser({ is_admin: false });
    const signed = await ownedOrganization(user.id);
    const other = await ownedOrganization(user.id);

    await expect(
      ensureOrganizationsAccess(utsCtx(user, { signedOrganizationId: signed.id }), [other.id])
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      ensureOrganizationsAccess(utsCtx(user, { signedOrganizationId: signed.id }), [signed.id])
    ).resolves.toBeUndefined();
  });

  test('the batched role resolver refuses a batch that names another signed organization', async () => {
    const user = await insertTestUser({ is_admin: false });
    const signed = await ownedOrganization(user.id);
    const other = await ownedOrganization(user.id);

    await expect(
      getOrganizationsAccessRoles(utsCtx(user, { signedOrganizationId: signed.id }), [
        signed.id,
        other.id,
      ])
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    });
    await expect(
      getOrganizationsAccessRoles(utsCtx(user, { signedOrganizationId: signed.id }), [signed.id])
    ).resolves.toEqual(new Map([[signed.id, 'owner']]));
    // An unbound caller keeps its multi-organization lookup.
    await expect(getOrganizationsAccessRoles(utsCtx(user), [signed.id, other.id])).resolves.toEqual(
      new Map([
        [signed.id, 'owner'],
        [other.id, 'owner'],
      ])
    );
  });

  test('the batched access check accepts either UUID case for the organization it signs', async () => {
    const user = await insertTestUser({ is_admin: false });
    const signed = await ownedOrganization(user.id);

    // Owning the organization would admit it on membership alone; the casing must not decide.
    await expect(
      ensureOrganizationsAccess(utsCtx(user, { signedOrganizationId: signed.id }), [
        signed.id.toUpperCase(),
      ])
    ).resolves.toBeUndefined();
  });

  test('a tenant-bound credential names its target on a procedure whose target is optional', () => {
    const signed = crypto.randomUUID();
    const refusal = 'Organization does not match the credential';

    for (const ctx of [{ signedOrganizationId: signed }, { utsSignedOrganizationId: signed }]) {
      expect(() => assertSignedOrganizationScope(ctx, undefined)).toThrow(refusal);
      expect(() => assertSignedOrganizationScope(ctx, null)).toThrow(refusal);
      expect(() => assertSignedOrganizationScope(ctx, signed.toUpperCase())).not.toThrow();
      expect(() => assertSignedOrganizationScope(ctx, crypto.randomUUID())).toThrow(refusal);
    }
    // A personal credential signs no organization and keeps its personal namespace.
    expect(() => assertSignedOrganizationScope({}, undefined)).not.toThrow();
    expect(() => assertSignedOrganizationScope({}, null)).not.toThrow();
  });

  test('a personal MCP grant fails closed on every organization target', () => {
    const refusal = 'Organization does not match the credential';
    const ctx = { utsPersonalScopeOnly: true as const };
    expect(() => assertSignedOrganizationScope(ctx, crypto.randomUUID())).toThrow(refusal);
    expect(() => assertSignedOrganizationScope(ctx, undefined)).not.toThrow();
    expect(() => assertSignedOrganizationScope(ctx, null)).not.toThrow();
  });

  test('a personal MCP grant is refused organization access even as a member', async () => {
    const user = await insertTestUser({ is_admin: false });
    const organization = await ownedOrganization(user.id);
    await expect(
      ensureOrganizationAccess(utsCtx(user, { utsPersonalScopeOnly: true }), organization.id)
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  test('builds the interactive SSO proof once for a batch of organizations', async () => {
    const user = await insertTestUser({ is_admin: false });
    const first = await ownedOrganization(user.id);
    const second = await ownedOrganization(user.id);
    const proofSpy = mockedSsoPolicy.interactiveSsoProof;
    proofSpy.mockClear();

    await expect(
      ensureOrganizationsAccess(utsCtx(user, { utsInteractiveSso: { amr: ['sso'] } }), [
        first.id,
        second.id,
      ])
    ).resolves.toBeUndefined();
    expect(proofSpy).toHaveBeenCalledTimes(1);
    proofSpy.mockClear();
  });

  test('builds the browser SSO proof once for a batch of organizations', async () => {
    const user = await insertTestUser({ is_admin: false });
    const first = await ownedOrganization(user.id);
    const second = await ownedOrganization(user.id);
    const proofSpy = mockedSsoPolicy.browserSsoProof;
    proofSpy.mockClear();

    await expect(
      ensureOrganizationsAccess({ ...utsCtx(user), userBearerFamily: undefined, browserSso: {} }, [
        first.id,
        second.id,
      ])
    ).resolves.toBeUndefined();
    expect(proofSpy).toHaveBeenCalledTimes(1);
    proofSpy.mockClear();
  });

  test('refuses a personal bearer on an SSO-required organization in a batch', async () => {
    const user = await insertTestUser({ is_admin: false });
    const organization = await ownedOrganization(user.id);
    await requireSso(organization.id);

    await expect(
      ensureOrganizationsAccess(utsCtx(user, { utsInteractiveSso: { amr: undefined } }), [
        organization.id,
      ])
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      ensureOrganizationsAccess(utsCtx(user, { utsInteractiveSso: { amr: ['sso'] } }), [
        organization.id,
      ])
    ).resolves.toBeUndefined();
  });

  test('the support-aware resolver binds the signed organization before the staff branch', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const signed = await ownedOrganization(admin.id);
    const other = await ownedOrganization(admin.id);

    await expect(
      ensureOrganizationAccess(utsCtx(admin, { signedOrganizationId: signed.id }), other.id)
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    });
    await expect(
      ensureOrganizationAccess(utsCtx(admin, { signedOrganizationId: signed.id }), signed.id)
    ).resolves.toBe('owner');
  });

  test('the support-aware resolver binds the signed organization for a plain member', async () => {
    const user = await insertTestUser({ is_admin: false });
    const signed = await ownedOrganization(user.id);
    const other = await ownedOrganization(user.id);

    // Owning both organizations would admit either one on membership alone; the credential decides.
    await expect(
      ensureOrganizationAccess(utsCtx(user, { signedOrganizationId: signed.id }), other.id)
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      ensureOrganizationAccess(utsCtx(user, { signedOrganizationId: signed.id }), signed.id)
    ).resolves.toBe('owner');
  });

  test('the support-aware resolver enforces the organization SSO policy', async () => {
    const user = await insertTestUser({ is_admin: false });
    const organization = await ownedOrganization(user.id);
    await requireSso(organization.id);

    await expect(
      ensureOrganizationAccess(
        utsCtx(user, { utsInteractiveSso: { amr: undefined } }),
        organization.id
      )
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      ensureOrganizationAccess(
        utsCtx(user, { utsInteractiveSso: { amr: ['sso'] } }),
        organization.id
      )
    ).resolves.toBe('owner');
  });
});

/**
 * The three access helpers share one refusal (`organizationRoleDeniedError`):
 * a soft-deleted organization reads as missing, and a caller that is a member
 * of a live organization gets the role-specific sentence. Every case here goes
 * through a public helper, so the shared error stays the only implementation.
 */
describe('organization no-role refusal', () => {
  afterEach(async () => {
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organization_memberships);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organizations);
  });

  function ctxFor(user: User): TRPCContext {
    return {
      user,
      authViaToken: true,
      tokenSource: 'cloud-agent',
      ip: '203.0.113.7',
      trpcPath: 'organizations.getSettings',
      trpcType: 'query',
    };
  }

  async function orgOwnedByAnotherUser() {
    const owner = await insertTestUser({ is_admin: false });
    return createTestOrganization(`no-role-${crypto.randomUUID()}`, owner.id, 0);
  }

  async function softDeleteOrganization(organizationId: string) {
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, organizationId));
  }

  test('a non-member of a live organization gets the access denial', async () => {
    const organization = await orgOwnedByAnotherUser();
    const stranger = await insertTestUser({ is_admin: false });

    await expect(
      ensureMemberOrganizationAccess({ id: stranger.id }, organization.id)
    ).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      message: BITBUCKET_ORGANIZATION_ACCESS_DENIED_MESSAGE,
    });
    expect(BITBUCKET_ROLE_REFUSAL_MESSAGES).toEqual(
      expect.arrayContaining([
        BITBUCKET_REQUIRED_ROLE_DENIAL_MESSAGE,
        BITBUCKET_ORGANIZATION_ACCESS_DENIED_MESSAGE,
      ])
    );
  });

  test('a non-member of a soft-deleted organization reads as missing', async () => {
    const organization = await orgOwnedByAnotherUser();
    await softDeleteOrganization(organization.id);
    const stranger = await insertTestUser({ is_admin: false });

    await expect(
      ensureMemberOrganizationAccess({ id: stranger.id }, organization.id)
    ).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Organization not found' });
  });

  test('a member without the required role gets the role-specific denial', async () => {
    const organization = await orgOwnedByAnotherUser();
    const member = await insertTestUser({ is_admin: false });
    await db.insert(organization_memberships).values({
      organization_id: organization.id,
      kilo_user_id: member.id,
      role: 'member',
    });

    await expect(
      ensureMemberOrganizationAccess({ id: member.id }, organization.id, ['owner'])
    ).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      message: BITBUCKET_REQUIRED_ROLE_DENIAL_MESSAGE,
    });
    await expect(
      ensureMemberOrganizationAccess({ id: member.id }, organization.id, ['member'])
    ).resolves.toBe('member');
  });

  test('the support-aware resolver denies a live non-member with the access denial', async () => {
    const organization = await orgOwnedByAnotherUser();
    const stranger = await insertTestUser({ is_admin: false });

    await expect(ensureOrganizationAccess(ctxFor(stranger), organization.id)).rejects.toMatchObject(
      {
        code: 'UNAUTHORIZED',
        message: BITBUCKET_ORGANIZATION_ACCESS_DENIED_MESSAGE,
      }
    );
  });

  test('the fetch helper denies a live non-member with the access denial', async () => {
    const organization = await orgOwnedByAnotherUser();
    const stranger = await insertTestUser({ is_admin: false });

    await expect(
      ensureOrganizationAccessAndFetchOrg(ctxFor(stranger), organization.id)
    ).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      message: BITBUCKET_ORGANIZATION_ACCESS_DENIED_MESSAGE,
    });
  });

  test('the fetch helper reads a soft-deleted organization as missing', async () => {
    const organization = await orgOwnedByAnotherUser();
    await softDeleteOrganization(organization.id);
    const stranger = await insertTestUser({ is_admin: false });

    await expect(
      ensureOrganizationAccessAndFetchOrg(ctxFor(stranger), organization.id)
    ).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Organization not found' });
  });
});

/**
 * All six organization builders record one `organization.elevated_write` row
 * when a Kilo admin writes without a role, and nothing for a real member. A
 * handler's own `runElevatedOrganizationWrite` is the one row, never
 * duplicated.
 */
describe('organization builders staff elevation audit', () => {
  const actorIds: string[] = [];
  const router = createTRPCRouter({
    memberPing: organizationMemberProcedure.mutation(({ ctx }) => ctx.user.id),
    adminPing: organizationAdminProcedure.mutation(({ ctx }) => ctx.user.id),
    billingPing: organizationBillingProcedure.mutation(({ ctx }) => ctx.user.id),
    memberMutationPing: organizationMemberMutationProcedure.mutation(({ ctx }) => ctx.user.id),
    adminMutationPing: organizationAdminMutationProcedure.mutation(({ ctx }) => ctx.user.id),
    billingMutationPing: organizationBillingMutationProcedure.mutation(({ ctx }) => ctx.user.id),
  });
  const createCaller = createCallerFactory(router);
  const procedures = [
    {
      name: 'memberPing',
      run: (caller: ReturnType<typeof createCaller>, organizationId: string) =>
        caller.memberPing({ organizationId }),
    },
    {
      name: 'adminPing',
      run: (caller: ReturnType<typeof createCaller>, organizationId: string) =>
        caller.adminPing({ organizationId }),
    },
    {
      name: 'billingPing',
      run: (caller: ReturnType<typeof createCaller>, organizationId: string) =>
        caller.billingPing({ organizationId }),
    },
    {
      name: 'memberMutationPing',
      run: (caller: ReturnType<typeof createCaller>, organizationId: string) =>
        caller.memberMutationPing({ organizationId }),
    },
    {
      name: 'adminMutationPing',
      run: (caller: ReturnType<typeof createCaller>, organizationId: string) =>
        caller.adminMutationPing({ organizationId }),
    },
    {
      name: 'billingMutationPing',
      run: (caller: ReturnType<typeof createCaller>, organizationId: string) =>
        caller.billingMutationPing({ organizationId }),
    },
  ];

  afterEach(async () => {
    if (actorIds.length > 0) {
      await db
        .delete(admin_action_audit_logs)
        .where(inArray(admin_action_audit_logs.actor_id, actorIds));
      actorIds.length = 0;
    }
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organization_memberships);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organizations);
  });

  function ctxFor(user: User): TRPCContext {
    return {
      user,
      authViaToken: false,
      credential: 'session',
      webSessionId: 'test-web-session',
      tokenSource: null,
      ip: '203.0.113.7',
      trpcPath: 'organizations.ping',
      trpcType: 'mutation',
      stepUpClaims: new Set<string>(),
    };
  }

  async function newUser(isAdmin: boolean) {
    const user = await insertTestUser({ is_admin: isAdmin });
    actorIds.push(user.id);
    return user;
  }

  function auditRowsFor(actorId: string, organizationId: string) {
    return db
      .select()
      .from(admin_action_audit_logs)
      .where(
        and(
          eq(admin_action_audit_logs.actor_id, actorId),
          eq(admin_action_audit_logs.target_id, organizationId)
        )
      );
  }

  test.each(procedures)('a member $name records no row', async ({ run }) => {
    const member = await newUser(false);
    const organization = await createTestOrganization(
      `audit-member-${crypto.randomUUID()}`,
      member.id,
      0
    );

    await expect(run(createCaller(ctxFor(member)), organization.id)).resolves.toBe(member.id);
    expect(await auditRowsFor(member.id, organization.id)).toHaveLength(0);
  });
});
