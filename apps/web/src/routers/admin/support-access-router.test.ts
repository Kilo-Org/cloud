import { afterAll, beforeEach, describe, expect, test } from '@jest/globals';

import fs from 'node:fs';
import path from 'node:path';
import { and, eq, inArray } from 'drizzle-orm';
import {
  kilocode_users,
  organizations,
  passkey_credentials,
  session_step_up_proofs,
  support_access_grant_events,
  support_access_grants,
} from '@kilocode/db/schema';
import { derivedTargetForAdminProcedure } from '@kilocode/web-shared/lib/admin/privileged-inventory';
import { hashStepUpBinding, hashWebSessionId } from '@kilocode/web-shared/lib/admin/step-up-store';
import { setAdminStepUpEnabledForTest } from '@kilocode/web-shared/lib/config.server';

import {
  supportApprovalTargetId,
  supportEmergencyIssueTargetId,
} from '@kilocode/web-shared/lib/admin/support-step-up';
import {
  SUPPORT_READ_MAX_DURATION_SECONDS,
  SUPPORT_WRITE_MAX_DURATION_SECONDS,
} from '@kilocode/web-shared/lib/admin/support-access';
import { StepUpRequiredError } from '@kilocode/web-shared/lib/admin/privileged-access';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  createBearerCallerForRouter,
  createSessionCallerForRouter,
  type SessionCallerForRouterOptions,
} from '@/routers/router-test-caller';
import { adminSupportAccessRouter } from './admin-support-access-router';

const testRouter = createTRPCRouter({
  admin: createTRPCRouter({ supportAccess: adminSupportAccessRouter }),
});
const createBearerCallerForUser = (userId: string) =>
  createBearerCallerForRouter(testRouter, userId);
const createSessionCallerForUser = (userId: string, opts?: SessionCallerForRouterOptions) =>
  createSessionCallerForRouter(testRouter, userId, opts);

async function insertRequester(overrides: Parameters<typeof insertTestUser>[0] = {}) {
  return insertTestUser({
    is_admin: true,
    is_super_admin: false,
    ...overrides,
  });
}

async function insertSuperadmin(overrides: Parameters<typeof insertTestUser>[0] = {}) {
  return insertTestUser({
    is_admin: true,
    is_super_admin: true,
    ...overrides,
  });
}

async function orgWithOwner() {
  const owner = await insertTestUser({ is_admin: false });
  const organization = await createTestOrganization(
    `support-access-${crypto.randomUUID()}`,
    owner.id,
    0
  );
  return { owner, organization };
}

async function parentOrgWithChild() {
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

function constraintName(error: unknown): string | null {
  let current: unknown = error;
  for (let depth = 0; depth < 5; depth++) {
    if (current === null || typeof current !== 'object') return null;
    const candidate = current as { constraint?: unknown; cause?: unknown };
    if (typeof candidate.constraint === 'string') return candidate.constraint;
    current = candidate.cause;
  }
  return null;
}

async function expectConstraint(promise: Promise<unknown>, name: string) {
  try {
    await promise;
    throw new Error('Expected the query to violate a check constraint');
  } catch (error) {
    expect(constraintName(error)).toBe(name);
  }
}

function eventsFor(grantId: string) {
  return db.query.support_access_grant_events.findMany({
    where: eq(support_access_grant_events.grant_id, grantId),
  });
}

describe('admin.supportAccess request', () => {
  test('every platform admin can request without an extra permission', async () => {
    const admin = await insertRequester();
    const { organization } = await orgWithOwner();
    const caller = await stepUpCaller(admin.id);

    const grant = await caller.admin.supportAccess.request({
      organizationId: organization.id,
      actionClass: 'support_read',
      reason: 'investigating a customer report',
    });
    expect(grant.status).toBe('active');
  });

  test('rejects a missing or deleted organization', async () => {
    const requester = await insertRequester();
    const caller = await stepUpCaller(requester.id);

    await expect(
      caller.admin.supportAccess.request({
        organizationId: '00000000-0000-0000-0000-000000000000',
        actionClass: 'support_read',
        reason: 'investigating a customer report',
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  test('a read request is active immediately and records requested and issued events', async () => {
    const requester = await insertRequester();
    const { organization } = await orgWithOwner();
    const caller = await stepUpCaller(requester.id);

    const grant = await caller.admin.supportAccess.request({
      organizationId: organization.id,
      actionClass: 'support_read',
      reason: 'investigating a customer report',
      ticketReference: 'SUP-123',
    });

    expect(grant.status).toBe('active');
    expect(grant.issuedAt).not.toBeNull();
    expect(grant.expiresAt).not.toBeNull();
    const lifetime = new Date(grant.expiresAt!).getTime() - new Date(grant.issuedAt!).getTime();
    expect(lifetime).toBeLessThanOrEqual(60 * 60 * 1000);

    const events = await eventsFor(grant.id);
    expect(events.map(event => event.event_type).sort()).toEqual(['issued', 'requested']);
  });

  test('a write request is pending and needs a second approver', async () => {
    const requester = await insertRequester();
    const approver = await insertRequester();
    const { organization } = await orgWithOwner();
    const caller = await stepUpCaller(requester.id, organization.id);

    const grant = await caller.admin.supportAccess.request({
      organizationId: organization.id,
      actionClass: 'support_write',
      reason: 'fixing a broken organization setting',
    });
    expect(grant.status).toBe('pending');
    expect(grant.issuedAt).toBeNull();
    expect(grant.approvedByKiloUserId).toBeNull();

    await expect(caller.admin.supportAccess.approve({ grantId: grant.id })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });

    const approverCaller = await stepUpCaller(approver.id, organization.id);
    const approved = await approverCaller.admin.supportAccess.approve({ grantId: grant.id });
    expect(approved.status).toBe('active');
    expect(approved.approvedByKiloUserId).toBe(approver.id);
    const lifetime =
      new Date(approved.expiresAt!).getTime() - new Date(approved.issuedAt!).getTime();
    expect(lifetime).toBeLessThanOrEqual(15 * 60 * 1000);

    const events = await eventsFor(grant.id);
    expect(events.map(event => event.event_type).sort()).toEqual([
      'approved',
      'issued',
      'requested',
    ]);
  });

  test('the issued write window is capped at the write maximum', async () => {
    const requester = await insertRequester();
    const approver = await insertRequester();
    const { organization } = await orgWithOwner();
    const caller = await stepUpCaller(requester.id, organization.id);

    const grant = await caller.admin.supportAccess.request({
      organizationId: organization.id,
      actionClass: 'support_write',
      reason: 'fixing a broken organization setting',
      durationSeconds: SUPPORT_READ_MAX_DURATION_SECONDS,
    });
    const stored = await db.query.support_access_grants.findFirst({
      where: eq(support_access_grants.id, grant.id),
    });
    expect(stored?.requested_duration_seconds).toBe(SUPPORT_WRITE_MAX_DURATION_SECONDS);

    const approved = await (
      await stepUpCaller(approver.id, organization.id)
    ).admin.supportAccess.approve({
      grantId: grant.id,
    });
    expect(approved.status).toBe('active');
    const lifetime =
      new Date(approved.expiresAt!).getTime() - new Date(approved.issuedAt!).getTime();
    expect(lifetime).toBe(SUPPORT_WRITE_MAX_DURATION_SECONDS * 1000);

    const requested = (await eventsFor(grant.id)).find(event => event.event_type === 'requested');
    expect(requested?.metadata).toMatchObject({
      durationSeconds: SUPPORT_WRITE_MAX_DURATION_SECONDS,
    });
  });

  test('refuses to approve a grant whose requester has a block timestamp now', async () => {
    const requester = await insertRequester();
    const approver = await insertRequester();
    const { organization } = await orgWithOwner();
    const caller = await stepUpCaller(requester.id, organization.id);

    const grant = await caller.admin.supportAccess.request({
      organizationId: organization.id,
      actionClass: 'support_write',
      reason: 'fixing a broken organization setting',
    });
    await db
      .update(kilocode_users)
      .set({ blocked_at: '2026-01-15T12:00:00.000Z' })
      .where(eq(kilocode_users.id, requester.id));

    await expect(
      (await stepUpCaller(approver.id, organization.id)).admin.supportAccess.approve({
        grantId: grant.id,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const stored = await db.query.support_access_grants.findFirst({
      where: eq(support_access_grants.id, grant.id),
    });
    expect(stored?.status).toBe('pending');
  });

  test('concurrent approvals of one pending grant produce exactly one success', async () => {
    const requester = await insertRequester();
    const first = await insertRequester();
    const second = await insertRequester();
    const { organization } = await orgWithOwner();
    const pending = await (
      await stepUpCaller(requester.id, organization.id)
    ).admin.supportAccess.request({
      organizationId: organization.id,
      actionClass: 'support_write',
      reason: 'fixing a broken organization setting',
    });

    const results = await Promise.allSettled([
      (await stepUpCaller(first.id, organization.id)).admin.supportAccess.approve({
        grantId: pending.id,
      }),
      (await stepUpCaller(second.id, organization.id)).admin.supportAccess.approve({
        grantId: pending.id,
      }),
    ]);

    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected'
    );
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toMatchObject({ code: 'CONFLICT' });
  });

  test('concurrent requests produce exactly one open grant', async () => {
    const requester = await insertRequester();
    const { organization } = await orgWithOwner();
    const caller = await stepUpCaller(requester.id);

    const results = await Promise.allSettled([
      caller.admin.supportAccess.request({
        organizationId: organization.id,
        actionClass: 'support_read',
        reason: 'investigating a customer report',
      }),
      caller.admin.supportAccess.request({
        organizationId: organization.id,
        actionClass: 'support_read',
        reason: 'investigating a second customer report',
      }),
    ]);

    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected'
    );
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toMatchObject({ code: 'CONFLICT' });
    const open = await db.query.support_access_grants.findMany({
      where: and(
        eq(support_access_grants.actor_kilo_user_id, requester.id),
        eq(support_access_grants.organization_id, organization.id)
      ),
    });
    expect(open).toHaveLength(1);
  });

  test('a stale pending request is expired before a new request is created', async () => {
    const requester = await insertRequester();
    const { organization } = await orgWithOwner();
    const past = new Date(Date.now() - 60_000).toISOString();
    const [stale] = await db
      .insert(support_access_grants)
      .values({
        actor_kilo_user_id: requester.id,
        organization_id: organization.id,
        action_class: 'support_read',
        reason: 'investigating a stale customer report',
        requested_duration_seconds: 1800,
        status: 'pending',
        request_expires_at: past,
      })
      .returning();
    const caller = await stepUpCaller(requester.id);

    const grant = await caller.admin.supportAccess.request({
      organizationId: organization.id,
      actionClass: 'support_read',
      reason: 'investigating a customer report',
    });

    const refreshed = await db.query.support_access_grants.findFirst({
      where: eq(support_access_grants.id, stale.id),
    });
    expect(refreshed?.status).toBe('expired');
    expect(grant.status).toBe('active');
  });
});

describe('admin.supportAccess emergency issue and review', () => {
  test('superadmin issues a 15-minute emergency write grant that needs review', async () => {
    const superadmin = await insertSuperadmin();
    const { organization } = await orgWithOwner();
    const caller = await stepUpCaller(superadmin.id, organization.id);

    const grant = await caller.admin.supportAccess.emergencyIssue({
      organizationId: organization.id,
      reason: 'production incident mitigation',
    });

    expect(grant.grantKind).toBe('emergency');
    expect(grant.status).toBe('active');
    expect(grant.reviewRequired).toBe(true);
    const lifetime = new Date(grant.expiresAt!).getTime() - new Date(grant.issuedAt!).getTime();
    expect(lifetime).toBeLessThanOrEqual(15 * 60 * 1000);

    await grantFreshStepUp(superadmin.id, organization.id);
    await expect(caller.admin.supportAccess.review({ grantId: grant.id })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });

    const reviewer = await insertSuperadmin();
    const reviewerCaller = await stepUpCaller(reviewer.id, organization.id);
    const reviewed = await reviewerCaller.admin.supportAccess.review({ grantId: grant.id });
    expect(reviewed.reviewedAt).not.toBeNull();
  });

  test('a non-superadmin cannot issue an emergency grant', async () => {
    const requester = await insertRequester();
    const { organization } = await orgWithOwner();
    const caller = await stepUpCaller(requester.id);

    await expect(
      caller.admin.supportAccess.emergencyIssue({
        organizationId: organization.id,
        reason: 'production incident mitigation',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});

describe('support grant database invariants', () => {
  test('rejects self-approval, self-review, and over-long windows', async () => {
    const requester = await insertRequester();
    const { organization } = await orgWithOwner();
    const now = new Date();
    const base = {
      actor_kilo_user_id: requester.id,
      organization_id: organization.id,
      reason: 'investigating a customer report',
      requested_duration_seconds: 1800,
    };

    await expectConstraint(
      db.insert(support_access_grants).values({
        ...base,
        action_class: 'support_read',
        status: 'active',
        issued_at: now.toISOString(),
        expires_at: new Date(now.getTime() + 61 * 60 * 1000).toISOString(),
      }),
      'support_access_grants_duration_cap_check'
    );

    await expectConstraint(
      db.insert(support_access_grants).values({
        ...base,
        action_class: 'support_write',
        status: 'active',
        approved_by_kilo_user_id: requester.id,
        issued_at: now.toISOString(),
        expires_at: new Date(now.getTime() + 5 * 60 * 1000).toISOString(),
      }),
      'support_access_grants_approver_not_actor_check'
    );

    await expectConstraint(
      db.insert(support_access_grants).values({
        ...base,
        action_class: 'support_read',
        status: 'active',
        issued_at: now.toISOString(),
        expires_at: new Date(now.getTime() + 5 * 60 * 1000).toISOString(),
        reviewed_by_kilo_user_id: requester.id,
        review_required: true,
      }),
      'support_access_grants_reviewer_not_actor_check'
    );
  });

  test('grant events have no update or delete call sites', () => {
    const servicePath = path.join(__dirname, '../../../src/lib/admin/support-access-service.ts');
    const source = fs.readFileSync(servicePath, 'utf8');
    expect(source).not.toMatch(/\.update\(support_access_grant_events\)/);
    expect(source).not.toMatch(/\.delete\(support_access_grant_events\)/);
  });
});

beforeEach(() => {
  setAdminStepUpEnabledForTest(true);
});

afterAll(() => {
  setAdminStepUpEnabledForTest(undefined);
});

const supportStepUpSessionId = 'support-access-step-up-test';

const SUPPORT_WRITE_ROUTES = [
  'admin.supportAccess.request',
  'admin.supportAccess.approve',
  'admin.supportAccess.emergencyIssue',
  // `review` is enforced by the admin middleware, which knows the target kind
  // from the inventory but not the row id.
  'admin.supportAccess.review',
] as const;

async function insertStepUpCredential(userId: string) {
  const [credential] = await db
    .insert(passkey_credentials)
    .values({
      kilo_user_id: userId,
      credential_id: `support-step-up-${crypto.randomUUID()}`,
      public_key: 'unused-public-key',
    })
    .returning();
  return credential!;
}

/**
 * One operation proof for one support write route, hashed exactly as the guard
 * that enforces that route hashes its own request.
 */
async function grantOperationStepUp(
  userId: string,
  credentialId: string,
  route: string,
  targetId: string | null,
  targetKind: 'organization' | 'user' | 'service' | 'none' = 'organization'
) {
  const now = new Date();
  await db.insert(session_step_up_proofs).values({
    kilo_user_id: userId,
    session_id_hash: hashWebSessionId(supportStepUpSessionId),
    method: 'webauthn_uv',
    passkey_credential_id: credentialId,
    purpose: 'operation',
    action_binding_hash: hashStepUpBinding('support_write', {
      surface: 'trpc',
      route,
      method: 'mutation',
      target: { kind: targetKind, id: targetId },
    }),
    verified_at: now.toISOString(),
    expires_at: new Date(now.getTime() + 5 * 60_000).toISOString(),
  });
}

/**
 * A fresh session proof for the read-grade support actions, plus one
 * single-use operation proof for every support write route the caller may take
 * against this organization. An approval proof names one grant and the window
 * it issues, so the caller gets one for each write grant pending there now,
 * for the window the grant requested.
 */
async function grantFreshStepUp(userId: string, organizationId?: string) {
  const credential = await insertStepUpCredential(userId);
  const now = new Date();
  await db.insert(session_step_up_proofs).values({
    kilo_user_id: userId,
    session_id_hash: hashWebSessionId(supportStepUpSessionId),
    method: 'webauthn_uv',
    passkey_credential_id: credential.id,
    purpose: 'session',
    verified_at: now.toISOString(),
    expires_at: new Date(now.getTime() + 30 * 60_000).toISOString(),
  });
  if (!organizationId) return;
  for (const route of SUPPORT_WRITE_ROUTES) {
    if (route === 'admin.supportAccess.approve') {
      const pending = await db
        .select({
          id: support_access_grants.id,
          requested: support_access_grants.requested_duration_seconds,
        })
        .from(support_access_grants)
        .where(
          and(
            eq(support_access_grants.organization_id, organizationId),
            eq(support_access_grants.status, 'pending')
          )
        );
      for (const grant of pending) {
        await grantOperationStepUp(
          userId,
          credential.id,
          route,
          supportApprovalTargetId(organizationId, {
            grantId: grant.id,
            durationSeconds: grant.requested,
          })
        );
      }
      continue;
    }
    if (route === 'admin.supportAccess.review') {
      const reviewable = await db
        .select({ id: support_access_grants.id })
        .from(support_access_grants)
        .where(eq(support_access_grants.organization_id, organizationId));
      for (const grant of reviewable) {
        const target = derivedTargetForAdminProcedure(route);
        await grantOperationStepUp(
          userId,
          credential.id,
          route,
          target?.id({ grantId: grant.id }) ?? null,
          target?.kind ?? 'none'
        );
      }
      continue;
    }
    await grantOperationStepUp(
      userId,
      credential.id,
      route,
      route === 'admin.supportAccess.emergencyIssue'
        ? // The resolver binds the effective (default-maximum) window.
          supportEmergencyIssueTargetId(organizationId, SUPPORT_WRITE_MAX_DURATION_SECONDS)
        : organizationId
    );
  }
}

async function operationProof(
  userId: string,
  route: string,
  targetId: string | null,
  targetKind: 'organization' | 'user' | 'service' | 'none' = 'organization'
) {
  const [proof] = await db
    .select()
    .from(session_step_up_proofs)
    .where(
      and(
        eq(session_step_up_proofs.kilo_user_id, userId),
        eq(session_step_up_proofs.purpose, 'operation'),
        eq(
          session_step_up_proofs.action_binding_hash,
          hashStepUpBinding('support_write', {
            surface: 'trpc',
            route,
            method: 'mutation',
            target: { kind: targetKind, id: targetId },
          })
        )
      )
    );
  return proof;
}

/** The approval proof `grantFreshStepUp` minted for a grant requested with the default window. */
async function approvalProof(userId: string, organizationId: string, grantId: string) {
  const [proof] = await db
    .select()
    .from(session_step_up_proofs)
    .where(
      and(
        eq(session_step_up_proofs.kilo_user_id, userId),
        eq(session_step_up_proofs.purpose, 'operation'),
        eq(
          session_step_up_proofs.action_binding_hash,
          hashStepUpBinding('support_write', {
            surface: 'trpc',
            route: 'admin.supportAccess.approve',
            method: 'mutation',
            target: {
              kind: 'organization',
              id: supportApprovalTargetId(organizationId, {
                grantId,
                durationSeconds: SUPPORT_WRITE_MAX_DURATION_SECONDS,
              }),
            },
          })
        )
      )
    );
  return proof;
}

async function stepUpCaller(userId: string, organizationId?: string) {
  await grantFreshStepUp(userId, organizationId);
  return createSessionCallerForUser(userId, { webSessionId: supportStepUpSessionId });
}

function setAdminStepUp(enabled: boolean) {
  setAdminStepUpEnabledForTest(enabled);
}

describe('support write step-up', () => {
  afterEach(() => {
    setAdminStepUpEnabledForTest(true);
  });

  test('ON with admin step-up off refuses write request, approval, and emergency issue', async () => {
    setAdminStepUp(false);

    const requester = await insertRequester();
    const approver = await insertRequester();
    const superadmin = await insertSuperadmin();
    const { organization } = await orgWithOwner();

    await expect(
      (await stepUpCaller(requester.id)).admin.supportAccess.request({
        organizationId: organization.id,
        actionClass: 'support_write',
        reason: 'fixing a broken organization setting',
      })
    ).rejects.toThrow('Step-up must be enabled');

    // Read grants do not need step-up.
    const read = await (
      await stepUpCaller(requester.id)
    ).admin.supportAccess.request({
      organizationId: organization.id,
      actionClass: 'support_read',
      reason: 'investigating a customer report',
    });
    expect(read.status).toBe('active');

    const [directPending] = await db
      .insert(support_access_grants)
      .values({
        actor_kilo_user_id: requester.id,
        organization_id: organization.id,
        action_class: 'support_write',
        status: 'pending',
        reason: 'direct pending grant for step-up test',
        requested_duration_seconds: 600,
        request_expires_at: new Date(Date.now() + 30 * 60_000).toISOString(),
      })
      .returning();

    await expect(
      (await stepUpCaller(approver.id)).admin.supportAccess.approve({
        grantId: directPending!.id,
      })
    ).rejects.toThrow('Step-up must be enabled');

    await expect(
      (await stepUpCaller(superadmin.id)).admin.supportAccess.emergencyIssue({
        organizationId: organization.id,
        reason: 'production incident mitigation',
      })
    ).rejects.toThrow('Step-up must be enabled');
  });

  test('ON with admin step-up on accepts write request, approval, and emergency issue with fresh proofs', async () => {
    setAdminStepUp(true);
    const requester = await insertRequester();
    const approver = await insertRequester();
    const superadmin = await insertSuperadmin();
    const { organization } = await orgWithOwner();

    const pending = await (
      await stepUpCaller(requester.id, organization.id)
    ).admin.supportAccess.request({
      organizationId: organization.id,
      actionClass: 'support_write',
      reason: 'fixing a broken organization setting',
    });
    expect(pending.status).toBe('pending');

    const approved = await (
      await stepUpCaller(approver.id, organization.id)
    ).admin.supportAccess.approve({
      grantId: pending.id,
    });
    expect(approved.status).toBe('active');

    const emergency = await (
      await stepUpCaller(superadmin.id, organization.id)
    ).admin.supportAccess.emergencyIssue({
      organizationId: organization.id,
      reason: 'production incident mitigation',
    });
    expect(emergency.status).toBe('active');
  });

  test('an email-shaped write request reason leaves its operation proof unspent', async () => {
    setAdminStepUp(true);
    const requester = await insertRequester();
    const { organization } = await orgWithOwner();
    const caller = await stepUpCaller(requester.id, organization.id);

    await expect(
      caller.admin.supportAccess.request({
        organizationId: organization.id,
        actionClass: 'support_write',
        reason: 'Contact user@example.com about billing',
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('Reason must not contain email addresses'),
    });
    const unspentProof = await operationProof(
      requester.id,
      'admin.supportAccess.request',
      organization.id
    );
    expect(unspentProof?.consumed_at).toBeNull();
    const grantsBefore = await db.query.support_access_grants.findMany({
      where: eq(support_access_grants.actor_kilo_user_id, requester.id),
    });
    expect(grantsBefore).toHaveLength(0);

    const pending = await caller.admin.supportAccess.request({
      organizationId: organization.id,
      actionClass: 'support_write',
      reason: 'fixing a broken organization setting',
    });
    expect(pending.status).toBe('pending');
    const spentProof = await operationProof(
      requester.id,
      'admin.supportAccess.request',
      organization.id
    );
    expect(spentProof?.consumed_at).not.toBeNull();
  });

  test('an email-shaped emergency issue reason leaves its operation proof unspent', async () => {
    setAdminStepUp(true);
    const superadmin = await insertSuperadmin();
    const { organization } = await orgWithOwner();
    const caller = await stepUpCaller(superadmin.id, organization.id);

    await expect(
      caller.admin.supportAccess.emergencyIssue({
        organizationId: organization.id,
        reason: 'Contact user@example.com about billing',
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('Reason must not contain email addresses'),
    });
    const unspentProof = await operationProof(
      superadmin.id,
      'admin.supportAccess.emergencyIssue',
      supportEmergencyIssueTargetId(organization.id, SUPPORT_WRITE_MAX_DURATION_SECONDS)
    );
    expect(unspentProof?.consumed_at).toBeNull();
    const grantsBefore = await db.query.support_access_grants.findMany({
      where: eq(support_access_grants.actor_kilo_user_id, superadmin.id),
    });
    expect(grantsBefore).toHaveLength(0);

    const emergency = await caller.admin.supportAccess.emergencyIssue({
      organizationId: organization.id,
      reason: 'production incident mitigation',
    });
    expect(emergency.status).toBe('active');
    const spentProof = await operationProof(
      superadmin.id,
      'admin.supportAccess.emergencyIssue',
      supportEmergencyIssueTargetId(organization.id, SUPPORT_WRITE_MAX_DURATION_SECONDS)
    );
    expect(spentProof?.consumed_at).not.toBeNull();
  });

  test('refuses a proof minted for another support write route', async () => {
    setAdminStepUp(true);
    const requester = await insertRequester();
    const { organization } = await orgWithOwner();
    // A passkey and one proof the admin minted for a different support write action.
    const credential = await insertStepUpCredential(requester.id);
    await grantOperationStepUp(
      requester.id,
      credential.id,
      'admin.supportAccess.emergencyIssue',
      organization.id
    );
    const caller = createSessionCallerForUser(requester.id, {
      webSessionId: supportStepUpSessionId,
    });

    await expect(
      (await caller).admin.supportAccess.request({
        organizationId: organization.id,
        actionClass: 'support_write',
        reason: 'fixing a broken organization setting',
      })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: expect.any(StepUpRequiredError),
    });
  });

  test('refuses a proof minted for another organization', async () => {
    setAdminStepUp(true);
    const requester = await insertRequester();
    const { organization } = await orgWithOwner();
    const { organization: otherOrganization } = await orgWithOwner();
    const caller = await stepUpCaller(requester.id, otherOrganization.id);

    await expect(
      caller.admin.supportAccess.request({
        organizationId: organization.id,
        actionClass: 'support_write',
        reason: 'fixing a broken organization setting',
      })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: expect.any(StepUpRequiredError),
    });
  });

  test('an approval needs its own proof even though the middleware skips the route', async () => {
    setAdminStepUp(true);
    const requester = await insertRequester();
    const approver = await insertRequester();
    const { organization } = await orgWithOwner();
    const pending = await (
      await stepUpCaller(requester.id, organization.id)
    ).admin.supportAccess.request({
      organizationId: organization.id,
      actionClass: 'support_write',
      reason: 'fixing a broken organization setting',
    });

    // The approver holds a session proof only.
    await grantFreshStepUp(approver.id);
    const noOperationProof = await createSessionCallerForUser(approver.id, {
      webSessionId: supportStepUpSessionId,
    });

    await expect(
      noOperationProof.admin.supportAccess.approve({ grantId: pending.id })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: expect.objectContaining({ code: 'MFA_REQUIRED', actionClass: 'support_write' }),
    });

    const stored = await db.query.support_access_grants.findFirst({
      where: eq(support_access_grants.id, pending.id),
    });
    expect(stored?.status).toBe('pending');
  });

  test('an approval proof names one grant and one window, and approves only those', async () => {
    setAdminStepUp(true);
    const approver = await insertRequester();
    const { organization } = await orgWithOwner();
    const requestWrite = async () => {
      const requester = await stepUpCaller((await insertRequester()).id, organization.id);
      return requester.admin.supportAccess.request({
        organizationId: organization.id,
        actionClass: 'support_write',
        reason: 'fixing a broken organization setting',
      });
    };

    // The approver confirms the first grant only; the second is requested afterwards in the
    // same organization.
    const confirmed = await requestWrite();
    const caller = await stepUpCaller(approver.id, organization.id);
    const other = await requestWrite();

    await expect(caller.admin.supportAccess.approve({ grantId: other.id })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: expect.objectContaining({ code: 'MFA_REQUIRED' }),
    });
    // A window other than the confirmed one is a different approval.
    await expect(
      caller.admin.supportAccess.approve({ grantId: confirmed.id, durationSeconds: 60 })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: expect.objectContaining({ code: 'MFA_REQUIRED' }),
    });
    expect(
      (await approvalProof(approver.id, organization.id, confirmed.id))?.consumed_at
    ).toBeNull();

    const approved = await caller.admin.supportAccess.approve({ grantId: confirmed.id });
    expect(approved.status).toBe('active');
    expect(
      (await approvalProof(approver.id, organization.id, confirmed.id))?.consumed_at
    ).not.toBeNull();
    const stored = await db.query.support_access_grants.findFirst({
      where: eq(support_access_grants.id, other.id),
    });
    expect(stored?.status).toBe('pending');
  });

  test('a refused approval keeps its step-up proof unspent', async () => {
    setAdminStepUp(true);

    // A requester cannot approve its own request. The request call claims its
    // own route's proof; the approval proof is a separate row.
    const requester = await insertRequester();
    const { organization } = await orgWithOwner();
    const requesterCaller = await stepUpCaller(requester.id, organization.id);
    const own = await requesterCaller.admin.supportAccess.request({
      organizationId: organization.id,
      actionClass: 'support_write',
      reason: 'fixing a broken organization setting',
    });
    await grantFreshStepUp(requester.id, organization.id);

    await expect(
      requesterCaller.admin.supportAccess.approve({ grantId: own.id })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'A request cannot be approved by its requester',
    });
    expect((await approvalProof(requester.id, organization.id, own.id))?.consumed_at).toBeNull();

    // A blocked requester answers the service's own error before the proof is
    // claimed.
    const blockedRequester = await insertRequester();
    const approver = await insertRequester();
    const pending = await (
      await stepUpCaller(blockedRequester.id, organization.id)
    ).admin.supportAccess.request({
      organizationId: organization.id,
      actionClass: 'support_write',
      reason: 'fixing a broken organization setting',
    });
    await db
      .update(kilocode_users)
      .set({ blocked_at: '2026-01-15T12:00:00.000Z' })
      .where(eq(kilocode_users.id, blockedRequester.id));

    await expect(
      (await stepUpCaller(approver.id, organization.id)).admin.supportAccess.approve({
        grantId: pending.id,
      })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Platform admin access required',
    });
    expect((await approvalProof(approver.id, organization.id, pending.id))?.consumed_at).toBeNull();

    const stored = await db.query.support_access_grants.findFirst({
      where: eq(support_access_grants.id, pending.id),
    });
    expect(stored?.status).toBe('pending');

    // A pending request whose window has passed answers the conflict the
    // transaction produces after its expiry sweep, before the proof is claimed.
    const elapsedRequester = await insertRequester();
    const elapsed = await (
      await stepUpCaller(elapsedRequester.id, organization.id)
    ).admin.supportAccess.request({
      organizationId: organization.id,
      actionClass: 'support_write',
      reason: 'fixing a broken organization setting',
    });
    await db
      .update(support_access_grants)
      .set({ request_expires_at: '2026-01-15T12:00:00.000Z' })
      .where(eq(support_access_grants.id, elapsed.id));
    const elapsedBefore = await db.query.support_access_grants.findFirst({
      where: eq(support_access_grants.id, elapsed.id),
    });

    const elapsedApprover = await insertRequester();
    await expect(
      (await stepUpCaller(elapsedApprover.id, organization.id)).admin.supportAccess.approve({
        grantId: elapsed.id,
      })
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'Grant is not pending',
    });
    expect(
      (await approvalProof(elapsedApprover.id, organization.id, elapsed.id))?.consumed_at
    ).toBeNull();
    expect(
      await db.query.support_access_grants.findFirst({
        where: eq(support_access_grants.id, elapsed.id),
      })
    ).toEqual(elapsedBefore);

    // A grant on a soft-deleted organization answers the transaction's own
    // not-found before the proof is claimed.
    const deletedRequester = await insertRequester();
    const { organization: deletedOrganization } = await orgWithOwner();
    const deletedPending = await (
      await stepUpCaller(deletedRequester.id, deletedOrganization.id)
    ).admin.supportAccess.request({
      organizationId: deletedOrganization.id,
      actionClass: 'support_write',
      reason: 'fixing a broken organization setting',
    });
    await db
      .update(organizations)
      .set({ deleted_at: '2026-01-15T12:00:00.000Z' })
      .where(eq(organizations.id, deletedOrganization.id));
    const deletedBefore = await db.query.support_access_grants.findFirst({
      where: eq(support_access_grants.id, deletedPending.id),
    });

    const deletedApprover = await insertRequester();
    await expect(
      (await stepUpCaller(deletedApprover.id, deletedOrganization.id)).admin.supportAccess.approve({
        grantId: deletedPending.id,
      })
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'Organization not found',
    });
    expect(
      (await approvalProof(deletedApprover.id, deletedOrganization.id, deletedPending.id))
        ?.consumed_at
    ).toBeNull();
    expect(
      await db.query.support_access_grants.findFirst({
        where: eq(support_access_grants.id, deletedPending.id),
      })
    ).toEqual(deletedBefore);
  });

  test('a read grant request needs a live session proof while step-up is on', async () => {
    setAdminStepUp(true);
    const requester = await insertRequester();
    const { organization } = await orgWithOwner();
    // An enrolled admin with no proof at all: a read grant is cross-organization
    // read authority, so it is refused here and accepted after a verification.
    await insertStepUpCredential(requester.id);
    const unverified = await createSessionCallerForUser(requester.id, {
      webSessionId: supportStepUpSessionId,
    });

    await expect(
      unverified.admin.supportAccess.request({
        organizationId: organization.id,
        actionClass: 'support_read',
        reason: 'investigating a customer report',
      })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: expect.objectContaining({ code: 'MFA_REQUIRED', actionClass: 'support_read' }),
    });

    const verified = await stepUpCaller(requester.id, organization.id);
    const grant = await verified.admin.supportAccess.request({
      organizationId: organization.id,
      actionClass: 'support_read',
      reason: 'investigating a customer report',
    });
    expect(grant.status).toBe('active');
  });
});

describe('support access lifecycle switch and step-up failures', () => {
  test('ON refuses a bearer write request even with step-up enabled', async () => {
    const admin = await insertRequester();
    const { organization } = await orgWithOwner();
    const caller = await createBearerCallerForUser(admin.id);

    await expect(
      caller.admin.supportAccess.request({
        organizationId: organization.id,
        actionClass: 'support_write',
        reason: 'fixing a broken organization setting',
      })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: expect.any(StepUpRequiredError),
    });
  });

  test('ON with an enrolled session but no fresh proof returns MFA_REQUIRED', async () => {
    const admin = await insertRequester();
    const { organization } = await orgWithOwner();
    // A passkey exists, but no proof for this session: the guard distinguishes
    // this from "not enrolled".
    await db.insert(passkey_credentials).values({
      kilo_user_id: admin.id,
      credential_id: `support-no-proof-${crypto.randomUUID()}`,
      public_key: 'unused-public-key',
    });
    const caller = await createSessionCallerForUser(admin.id, {
      webSessionId: 'support-access-no-proof',
    });

    await expect(
      caller.admin.supportAccess.request({
        organizationId: organization.id,
        actionClass: 'support_write',
        reason: 'fixing a broken organization setting',
      })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: expect.objectContaining({ code: 'MFA_REQUIRED' }),
    });
  });
});

describe('admin.supportAccess viewAccess', () => {
  test('a non-member admin without a grant must request access', async () => {
    const admin = await insertRequester();
    const { organization } = await orgWithOwner();
    const caller = await stepUpCaller(admin.id);

    await expect(
      caller.admin.supportAccess.viewAccess({ organizationId: organization.id })
    ).resolves.toEqual({ grantRequired: true, expiresAt: null });
  });

  test('an active own read grant lets the admin open the organization', async () => {
    const admin = await insertRequester();
    const { organization } = await orgWithOwner();
    const caller = await stepUpCaller(admin.id);
    const grant = await caller.admin.supportAccess.request({
      organizationId: organization.id,
      actionClass: 'support_read',
      reason: 'investigating a customer report',
    });

    await expect(
      caller.admin.supportAccess.viewAccess({ organizationId: organization.id })
    ).resolves.toEqual({ grantRequired: false, expiresAt: grant.expiresAt });
  });

  test("another admin's grant does not count", async () => {
    const holder = await insertRequester();
    const other = await insertRequester();
    const { organization } = await orgWithOwner();
    await (
      await stepUpCaller(holder.id)
    ).admin.supportAccess.request({
      organizationId: organization.id,
      actionClass: 'support_read',
      reason: 'investigating a customer report',
    });

    await expect(
      (await stepUpCaller(other.id)).admin.supportAccess.viewAccess({
        organizationId: organization.id,
      })
    ).resolves.toEqual({ grantRequired: true, expiresAt: null });
  });

  test('an own active grant on the parent lets the admin open the child', async () => {
    const admin = await insertRequester();
    const { parent, child } = await parentOrgWithChild();
    const caller = await stepUpCaller(admin.id);
    const grant = await caller.admin.supportAccess.request({
      organizationId: parent.id,
      actionClass: 'support_read',
      reason: 'investigating a customer report',
    });

    await expect(
      caller.admin.supportAccess.viewAccess({ organizationId: child.id })
    ).resolves.toEqual({ grantRequired: false, expiresAt: grant.expiresAt });
  });

  test("another admin's active parent grant does not count for the child", async () => {
    const holder = await insertRequester();
    const other = await insertRequester();
    const { parent, child } = await parentOrgWithChild();
    await (
      await stepUpCaller(holder.id)
    ).admin.supportAccess.request({
      organizationId: parent.id,
      actionClass: 'support_read',
      reason: 'investigating a customer report',
    });

    await expect(
      (await stepUpCaller(other.id)).admin.supportAccess.viewAccess({
        organizationId: child.id,
      })
    ).resolves.toEqual({ grantRequired: true, expiresAt: null });
  });

  test('getActiveForOrganization excludes a soft-deleted parent grant for the child', async () => {
    const admin = await insertRequester();
    const { parent, child } = await parentOrgWithChild();
    const caller = await stepUpCaller(admin.id);
    const grant = await caller.admin.supportAccess.request({
      organizationId: parent.id,
      actionClass: 'support_read',
      reason: 'investigating a customer report',
    });
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, parent.id));

    const active = await caller.admin.supportAccess.getActiveForOrganization({
      organizationId: child.id,
    });
    expect(active.map(item => item.id)).not.toContain(grant.id);
  });

  test('getActiveForOrganization includes a live parent grant for the child', async () => {
    const admin = await insertRequester();
    const { parent, child } = await parentOrgWithChild();
    const caller = await stepUpCaller(admin.id);
    const grant = await caller.admin.supportAccess.request({
      organizationId: parent.id,
      actionClass: 'support_read',
      reason: 'investigating a customer report',
    });

    const active = await caller.admin.supportAccess.getActiveForOrganization({
      organizationId: child.id,
    });
    expect(active.map(item => item.id)).toContain(grant.id);
  });

  test('getActiveForOrganization and viewAccess exclude a parent write grant for the child', async () => {
    const admin = await insertRequester();
    const other = await insertRequester();
    const { parent, child } = await parentOrgWithChild();
    const caller = await stepUpCaller(admin.id);
    const now = Date.now();
    const at = (offsetSeconds: number) => new Date(now + offsetSeconds * 1000).toISOString();

    const [writeGrant, readGrant] = await db
      .insert(support_access_grants)
      .values([
        {
          actor_kilo_user_id: admin.id,
          organization_id: parent.id,
          action_class: 'support_write',
          reason: 'investigating a customer report',
          requested_duration_seconds: 1800,
          status: 'active',
          issued_at: at(-60),
          expires_at: at(540),
          approved_by_kilo_user_id: other.id,
        },
        {
          actor_kilo_user_id: other.id,
          organization_id: parent.id,
          action_class: 'support_read',
          reason: 'investigating a second customer report',
          requested_duration_seconds: 1800,
          status: 'active',
          issued_at: at(-60),
          expires_at: at(1800),
        },
      ])
      .returning();

    const active = await caller.admin.supportAccess.getActiveForOrganization({
      organizationId: child.id,
    });
    const listedIds = active.map(item => item.id);
    expect(listedIds).not.toContain(writeGrant.id);
    expect(listedIds).toContain(readGrant.id);

    await expect(
      caller.admin.supportAccess.viewAccess({ organizationId: child.id })
    ).resolves.toEqual({ grantRequired: true, expiresAt: null });
    await expect(
      (await stepUpCaller(other.id)).admin.supportAccess.viewAccess({ organizationId: child.id })
    ).resolves.toEqual({ grantRequired: false, expiresAt: readGrant.expires_at });
  });

  test('getActiveForOrganization returns only grants that are live at the organization and its parent', async () => {
    const viewer = await insertRequester();
    const liveHolder = await insertRequester();
    const orgHolder = await insertRequester();
    const parentHolder = await insertRequester();
    const { parent, child } = await parentOrgWithChild();
    const now = Date.now();
    const at = (offsetSeconds: number) => new Date(now + offsetSeconds * 1000).toISOString();

    const [live, endedOnOrg, endedOnParent] = await db
      .insert(support_access_grants)
      .values([
        {
          actor_kilo_user_id: liveHolder.id,
          organization_id: child.id,
          action_class: 'support_read',
          reason: 'investigating a customer report',
          requested_duration_seconds: 1800,
          status: 'active',
          issued_at: at(-60),
          expires_at: at(1800),
        },
        {
          actor_kilo_user_id: orgHolder.id,
          organization_id: child.id,
          action_class: 'support_read',
          reason: 'investigating a second customer report',
          requested_duration_seconds: 1800,
          status: 'active',
          issued_at: at(-3600),
          expires_at: at(-60),
        },
        {
          actor_kilo_user_id: parentHolder.id,
          organization_id: parent.id,
          action_class: 'support_read',
          reason: 'investigating a third customer report',
          requested_duration_seconds: 1800,
          status: 'active',
          issued_at: at(-3600),
          expires_at: at(-60),
        },
      ])
      .returning();

    const caller = await stepUpCaller(viewer.id);
    const active = await caller.admin.supportAccess.getActiveForOrganization({
      organizationId: child.id,
    });
    const listedIds = active.map(item => item.id);
    expect(listedIds).toContain(live.id);
    expect(listedIds).not.toContain(endedOnOrg.id);
    expect(listedIds).not.toContain(endedOnParent.id);

    const stored = await db.query.support_access_grants.findMany({
      where: inArray(support_access_grants.id, [endedOnOrg.id, endedOnParent.id]),
    });
    expect(stored.map(row => row.status)).toEqual(['active', 'active']);
  });

  test('an admin who is a member needs no grant', async () => {
    const admin = await insertRequester();
    const organization = await createTestOrganization(
      `support-access-${crypto.randomUUID()}`,
      admin.id,
      0
    );
    const caller = await stepUpCaller(admin.id);

    await expect(
      caller.admin.supportAccess.viewAccess({ organizationId: organization.id })
    ).resolves.toEqual({ grantRequired: false, expiresAt: null });
  });

  test('a non-member admin without a grant is required to request one', async () => {
    const admin = await insertRequester();
    const { organization } = await orgWithOwner();
    const caller = await stepUpCaller(admin.id);

    await expect(
      caller.admin.supportAccess.viewAccess({ organizationId: organization.id })
    ).resolves.toEqual({ grantRequired: true, expiresAt: null });
  });
});

describe('admin.supportAccess list display names', () => {
  test('active grants include the organization name and holder details', async () => {
    const admin = await insertRequester();
    const { organization } = await orgWithOwner();
    const caller = await stepUpCaller(admin.id);
    const grant = await caller.admin.supportAccess.request({
      organizationId: organization.id,
      actionClass: 'support_read',
      reason: 'investigating a customer report',
    });

    const active = await caller.admin.supportAccess.listActive();
    const listed = active.find(item => item.id === grant.id);

    expect(listed).toMatchObject({
      organizationId: organization.id,
      organizationName: organization.name,
      actor: { id: admin.id, name: admin.google_user_name, email: admin.google_user_email },
      approvedBy: null,
    });
  });
});

describe('admin.supportAccess listings answer with the grant window still ahead', () => {
  function secondsFromNow(seconds: number): string {
    return new Date(Date.now() + seconds * 1000).toISOString();
  }

  test('the pending queue answers with requests whose window is still ahead', async () => {
    const viewer = await insertRequester();
    const currentRequester = await insertRequester();
    const elapsedRequester = await insertRequester();
    const { organization } = await orgWithOwner();

    const [current, elapsed] = await db
      .insert(support_access_grants)
      .values([
        {
          actor_kilo_user_id: currentRequester.id,
          organization_id: organization.id,
          action_class: 'support_write',
          reason: 'fixing a broken organization setting',
          requested_duration_seconds: 900,
          status: 'pending',
          request_expires_at: secondsFromNow(600),
        },
        {
          actor_kilo_user_id: elapsedRequester.id,
          organization_id: organization.id,
          action_class: 'support_write',
          reason: 'fixing a second organization setting',
          requested_duration_seconds: 900,
          status: 'pending',
          request_expires_at: secondsFromNow(-60),
        },
      ])
      .returning();

    const caller = await stepUpCaller(viewer.id);
    const pending = await caller.admin.supportAccess.listPending();
    const pendingIds = pending.map(item => item.id);

    expect(pendingIds).toContain(current.id);
    expect(pendingIds).not.toContain(elapsed.id);
  });

  test('the active queue answers with grants whose window is still ahead', async () => {
    const viewer = await insertRequester();
    const currentHolder = await insertRequester();
    const elapsedHolder = await insertRequester();
    const { organization } = await orgWithOwner();

    const [current, elapsed] = await db
      .insert(support_access_grants)
      .values([
        {
          actor_kilo_user_id: currentHolder.id,
          organization_id: organization.id,
          action_class: 'support_read',
          reason: 'investigating a customer report',
          requested_duration_seconds: 1800,
          status: 'active',
          issued_at: secondsFromNow(-60),
          expires_at: secondsFromNow(1800),
        },
        {
          actor_kilo_user_id: elapsedHolder.id,
          organization_id: organization.id,
          action_class: 'support_read',
          reason: 'investigating a second customer report',
          requested_duration_seconds: 1800,
          status: 'active',
          issued_at: secondsFromNow(-600),
          expires_at: secondsFromNow(-60),
        },
      ])
      .returning();

    const caller = await stepUpCaller(viewer.id);
    const active = await caller.admin.supportAccess.listActive();
    const activeIds = active.map(item => item.id);

    expect(activeIds).toContain(current.id);
    expect(activeIds).not.toContain(elapsed.id);
  });

  test('the active queue keeps ascending expiry order', async () => {
    const viewer = await insertRequester();
    const nearHolder = await insertRequester();
    const farHolder = await insertRequester();
    const { organization } = await orgWithOwner();

    const [far, near] = await db
      .insert(support_access_grants)
      .values([
        {
          actor_kilo_user_id: farHolder.id,
          organization_id: organization.id,
          action_class: 'support_read',
          reason: 'investigating a customer report',
          requested_duration_seconds: 1800,
          status: 'active',
          issued_at: secondsFromNow(-60),
          expires_at: secondsFromNow(1800),
        },
        {
          actor_kilo_user_id: nearHolder.id,
          organization_id: organization.id,
          action_class: 'support_read',
          reason: 'investigating a second customer report',
          requested_duration_seconds: 1800,
          status: 'active',
          issued_at: secondsFromNow(-60),
          expires_at: secondsFromNow(600),
        },
      ])
      .returning();

    const caller = await stepUpCaller(viewer.id);
    const seeded = (await caller.admin.supportAccess.listActive()).filter(item =>
      [far.id, near.id].includes(item.id)
    );

    expect(seeded.map(item => item.id)).toEqual([near.id, far.id]);
    const expiries = seeded.map(item => Date.parse(item.expiresAt!));
    expect(expiries).toEqual([...expiries].sort((left, right) => left - right));
  });

  test('the pending queue keeps ascending request order', async () => {
    const viewer = await insertRequester();
    const earlierRequester = await insertRequester();
    const laterRequester = await insertRequester();
    const { organization } = await orgWithOwner();

    const [later, earlier] = await db
      .insert(support_access_grants)
      .values([
        {
          actor_kilo_user_id: laterRequester.id,
          organization_id: organization.id,
          action_class: 'support_write',
          reason: 'fixing a broken organization setting',
          requested_duration_seconds: 900,
          status: 'pending',
          requested_at: secondsFromNow(-60),
          request_expires_at: secondsFromNow(900),
        },
        {
          actor_kilo_user_id: earlierRequester.id,
          organization_id: organization.id,
          action_class: 'support_write',
          reason: 'fixing a second organization setting',
          requested_duration_seconds: 900,
          status: 'pending',
          requested_at: secondsFromNow(-120),
          request_expires_at: secondsFromNow(600),
        },
      ])
      .returning();

    const caller = await stepUpCaller(viewer.id);
    const seeded = (await caller.admin.supportAccess.listPending()).filter(item =>
      [later.id, earlier.id].includes(item.id)
    );

    expect(seeded.map(item => item.id)).toEqual([earlier.id, later.id]);
    const requestedTimes = seeded.map(item => Date.parse(item.requestedAt));
    expect(requestedTimes).toEqual([...requestedTimes].sort((left, right) => left - right));
  });

  test('the listings apply the window at read time and leave the stored rows as written', async () => {
    const viewer = await insertRequester();
    const currentRequester = await insertRequester();
    const elapsedRequester = await insertRequester();
    const currentHolder = await insertRequester();
    const elapsedHolder = await insertRequester();
    const { organization } = await orgWithOwner();

    const rows = await db
      .insert(support_access_grants)
      .values([
        {
          actor_kilo_user_id: currentRequester.id,
          organization_id: organization.id,
          action_class: 'support_write',
          reason: 'fixing a broken organization setting',
          requested_duration_seconds: 900,
          status: 'pending',
          request_expires_at: secondsFromNow(600),
        },
        {
          actor_kilo_user_id: elapsedRequester.id,
          organization_id: organization.id,
          action_class: 'support_write',
          reason: 'fixing a second organization setting',
          requested_duration_seconds: 900,
          status: 'pending',
          request_expires_at: secondsFromNow(-60),
        },
        {
          actor_kilo_user_id: currentHolder.id,
          organization_id: organization.id,
          action_class: 'support_read',
          reason: 'investigating a customer report',
          requested_duration_seconds: 1800,
          status: 'active',
          issued_at: secondsFromNow(-60),
          expires_at: secondsFromNow(1800),
        },
        {
          actor_kilo_user_id: elapsedHolder.id,
          organization_id: organization.id,
          action_class: 'support_read',
          reason: 'investigating a second customer report',
          requested_duration_seconds: 1800,
          status: 'active',
          issued_at: secondsFromNow(-600),
          expires_at: secondsFromNow(-60),
        },
      ])
      .returning();

    const caller = await stepUpCaller(viewer.id);
    await caller.admin.supportAccess.listPending();
    await caller.admin.supportAccess.listActive();

    const stored = await db.query.support_access_grants.findMany({
      where: inArray(
        support_access_grants.id,
        rows.map(row => row.id)
      ),
    });
    const storedStatuses = new Map(stored.map(row => [row.id, row.status]));
    expect(rows.map(row => row.id).map(id => storedStatuses.get(id))).toEqual([
      'pending',
      'pending',
      'active',
      'active',
    ]);
  });
});
