import { describe, test, expect } from '@jest/globals';
import { eq, and, isNull } from 'drizzle-orm';
import {
  admin_action_audit_logs,
  internal_read_proxy_revocations,
  kilocode_users,
  support_access_grants,
  passkey_credentials,
  session_step_up_proofs,
  user_admin_notes,
} from '@kilocode/db/schema';
import { hashWebSessionId } from '@kilocode/web-shared/lib/admin/step-up-store';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { createSessionCallerForRouter } from '@/routers/router-test-caller';
import { adminRouter } from '@/routers/admin-router';
import { hosted_domain_specials } from '@kilocode/web-shared/lib/auth/constants';

const testRouter = createTRPCRouter({ admin: adminRouter });

const KILO_DOMAIN = hosted_domain_specials.kilocode_admin;
const ANACONDA_DOMAIN = 'anaconda.com';

async function insertQualifyingAdmin(overrides: Parameters<typeof insertTestUser>[0] = {}) {
  return insertTestUser({
    google_user_email: `qualifying-admin-${crypto.randomUUID()}@kilocode.ai`,
    hosted_domain: KILO_DOMAIN,
    is_admin: true,
    is_super_admin: true,
    ...overrides,
  });
}

async function insertGrandfatheredAdmin(overrides: Parameters<typeof insertTestUser>[0] = {}) {
  return insertTestUser({
    google_user_email: `grandfathered-admin-${crypto.randomUUID()}@example.com`,
    hosted_domain: hosted_domain_specials.non_workspace_google_account,
    is_admin: true,
    is_super_admin: true,
    ...overrides,
  });
}

async function insertEligibleCandidate(overrides: Parameters<typeof insertTestUser>[0] = {}) {
  return insertTestUser({
    google_user_email: `candidate-${crypto.randomUUID()}@kilocode.ai`,
    hosted_domain: KILO_DOMAIN,
    is_admin: false,
    ...overrides,
  });
}

async function insertAnacondaEligibleCandidate(
  overrides: Parameters<typeof insertTestUser>[0] = {}
) {
  return insertTestUser({
    google_user_email: `candidate-${crypto.randomUUID()}@anaconda.com`,
    hosted_domain: ANACONDA_DOMAIN,
    is_admin: false,
    ...overrides,
  });
}

async function getUserAdminNotes(userId: string) {
  return db.query.user_admin_notes.findMany({
    where: eq(user_admin_notes.kilo_user_id, userId),
  });
}

async function getUser(userId: string) {
  const user = await db.query.kilocode_users.findFirst({
    where: eq(kilocode_users.id, userId),
  });
  if (!user) throw new Error(`Expected test user ${userId} to exist`);
  return user;
}

async function insertStepUpProof(userId: string, sessionId: string) {
  const [credential] = await db
    .insert(passkey_credentials)
    .values({
      kilo_user_id: userId,
      credential_id: `admin-role-credential-${crypto.randomUUID()}`,
      public_key: 'unused',
    })
    .returning();
  const [proof] = await db
    .insert(session_step_up_proofs)
    .values({
      kilo_user_id: userId,
      session_id_hash: hashWebSessionId(sessionId),
      method: 'webauthn_uv',
      passkey_credential_id: credential!.id,
      purpose: 'session',
      verified_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
    })
    .returning();
  return proof!;
}

async function proofRevocation(userId: string, proofId: string) {
  const [row] = await db
    .select()
    .from(session_step_up_proofs)
    .where(eq(session_step_up_proofs.id, proofId));
  return row;
}

describe('admin.users.listPlatformAdmins', () => {
  test('non-admin callers cannot list admins', async () => {
    const nonAdmin = await insertTestUser({ is_admin: false });
    const caller = await createSessionCallerForRouter(testRouter, nonAdmin.id);

    await expect(caller.admin.users.listPlatformAdmins()).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  test('includes both qualifying and grandfathered current admins', async () => {
    const qualifying = await insertQualifyingAdmin();
    const grandfathered = await insertGrandfatheredAdmin();
    await insertTestUser({ is_admin: false });

    const caller = await createSessionCallerForRouter(testRouter, qualifying.id);
    const result = await caller.admin.users.listPlatformAdmins();

    const adminIds = result.admins.map(admin => admin.id);
    expect(adminIds).toContain(qualifying.id);
    expect(adminIds).toContain(grandfathered.id);
  });

  test('returns blocked_at alongside blocked_reason for roster rows', async () => {
    const blockedAt = '2026-01-01T00:00:00.000Z';
    const qualifying = await insertQualifyingAdmin({
      blocked_reason: null,
      blocked_at: blockedAt,
    });
    const unblockedAdmin = await insertQualifyingAdmin();
    const caller = await createSessionCallerForRouter(testRouter, unblockedAdmin.id);

    const result = await caller.admin.users.listPlatformAdmins();
    const blockedAdmin = result.admins.find(admin => admin.id === qualifying.id);
    expect(blockedAdmin?.blocked_reason).toBeNull();
    expect(new Date(blockedAdmin?.blocked_at ?? '').toISOString()).toBe(blockedAt);
  });

  test('reports canManageAdmins true for a superadmin', async () => {
    const qualifying = await insertQualifyingAdmin();
    const caller = await createSessionCallerForRouter(testRouter, qualifying.id);

    const result = await caller.admin.users.listPlatformAdmins();
    expect(result.canManageAdmins).toBe(true);
    expect(result.currentUserId).toBe(qualifying.id);
  });

  test('reports canManageAdmins false for an ordinary admin', async () => {
    const ordinaryAdmin = await insertGrandfatheredAdmin({ is_super_admin: false });
    const caller = await createSessionCallerForRouter(testRouter, ordinaryAdmin.id);

    const result = await caller.admin.users.listPlatformAdmins();
    expect(result.canManageAdmins).toBe(false);
  });
});

describe('admin.users.searchPlatformAdminCandidates', () => {
  test('non-admin callers cannot search candidates', async () => {
    const nonAdmin = await insertTestUser({ is_admin: false });
    const caller = await createSessionCallerForRouter(testRouter, nonAdmin.id);

    await expect(
      caller.admin.users.searchPlatformAdminCandidates({ query: 'candidate' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  test('an ordinary admin cannot search candidates', async () => {
    const ordinaryAdmin = await insertGrandfatheredAdmin({ is_super_admin: false });
    const caller = await createSessionCallerForRouter(testRouter, ordinaryAdmin.id);

    await expect(
      caller.admin.users.searchPlatformAdminCandidates({ query: 'candidate' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  test('returns only non-admin users satisfying an exact allowed-domain email and hosted-domain pair', async () => {
    const searchToken = crypto.randomUUID();
    const admin = await insertQualifyingAdmin();

    const eligible = await insertEligibleCandidate({
      google_user_email: `${searchToken}@kilocode.ai`,
      blocked_at: '2026-01-01T00:00:00.000Z',
    });
    const anacondaEligible = await insertAnacondaEligibleCandidate({
      google_user_email: `${searchToken}@anaconda.com`,
    });
    const alreadyAdmin = await insertTestUser({
      google_user_email: `${searchToken}-already-admin@kilocode.ai`,
      hosted_domain: KILO_DOMAIN,
      is_admin: true,
    });
    const fakeLoginUser = await insertTestUser({
      google_user_email: `${searchToken}-fake@kilocode.ai`,
      hosted_domain: hosted_domain_specials.fake_devonly,
      is_admin: false,
    });
    const wrongDomainUser = await insertTestUser({
      google_user_email: `${searchToken}-wrong-domain@kilocode.ai`,
      hosted_domain: hosted_domain_specials.non_workspace_google_account,
      is_admin: false,
    });
    const wrongEmailUser = await insertTestUser({
      google_user_email: `${searchToken}@example.com`,
      hosted_domain: KILO_DOMAIN,
      is_admin: false,
    });
    const mismatchedAllowedDomainUser = await insertTestUser({
      google_user_email: `${searchToken}-mismatch@anaconda.com`,
      hosted_domain: KILO_DOMAIN,
      is_admin: false,
    });
    const uppercaseEmailUser = await insertTestUser({
      google_user_email: `${searchToken.toUpperCase()}@Kilocode.ai`,
      hosted_domain: KILO_DOMAIN,
      is_admin: false,
    });
    const subdomainUser = await insertTestUser({
      google_user_email: `${searchToken}@sub.kilocode.ai`,
      hosted_domain: KILO_DOMAIN,
      is_admin: false,
    });
    const lookalikeDomainUser = await insertTestUser({
      google_user_email: `${searchToken}@notkilocode.ai`,
      hosted_domain: KILO_DOMAIN,
      is_admin: false,
    });

    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const results = await caller.admin.users.searchPlatformAdminCandidates({
      query: searchToken,
    });

    const resultIds = results.map(user => user.id);
    expect(resultIds).toEqual(expect.arrayContaining([eligible.id, anacondaEligible.id]));
    expect(resultIds).toHaveLength(2);
    const eligibleResult = results.find(user => user.id === eligible.id);
    expect(eligibleResult?.blocked_reason).toBeNull();
    expect(new Date(eligibleResult?.blocked_at ?? '').toISOString()).toBe(
      '2026-01-01T00:00:00.000Z'
    );
    expect(resultIds).not.toContain(alreadyAdmin.id);
    expect(resultIds).not.toContain(fakeLoginUser.id);
    expect(resultIds).not.toContain(wrongDomainUser.id);
    expect(resultIds).not.toContain(wrongEmailUser.id);
    expect(resultIds).not.toContain(mismatchedAllowedDomainUser.id);
    expect(resultIds).not.toContain(uppercaseEmailUser.id);
    expect(resultIds).not.toContain(subdomainUser.id);
    expect(resultIds).not.toContain(lookalikeDomainUser.id);
  });

  test('escapes a literal underscore so it cannot act as a single-character SQL wildcard', async () => {
    const admin = await insertQualifyingAdmin();
    const token = crypto.randomUUID().replace(/-/g, '');

    const literalMatch = await insertEligibleCandidate({
      google_user_email: `${token}_probe@kilocode.ai`,
    });
    // If the underscore in the search query were passed to ILIKE unescaped, this
    // decoy (any single character standing in for "_") would incorrectly match too.
    const wildcardDecoy = await insertEligibleCandidate({
      google_user_email: `${token}Xprobe@kilocode.ai`,
    });

    const caller = await createSessionCallerForRouter(testRouter, admin.id);
    const results = await caller.admin.users.searchPlatformAdminCandidates({
      query: `${token}_probe`,
    });

    const resultIds = results.map(user => user.id);
    expect(resultIds).toContain(literalMatch.id);
    expect(resultIds).not.toContain(wildcardDecoy.id);
    expect(results.length).toBeLessThanOrEqual(20);
  });
});

describe('admin.users.setPlatformAdminAccess — grant', () => {
  test('a superadmin can grant an eligible target without subordinate permissions', async () => {
    const admin = await insertQualifyingAdmin();
    const target = await insertEligibleCandidate({
      web_session_pepper: 'before-grant-pepper',
      api_token_pepper: 'before-grant-api-pepper',
    });
    const caller = await createSessionCallerForRouter(testRouter, admin.id);

    const result = await caller.admin.users.setPlatformAdminAccess({
      userId: target.id,
      isAdmin: true,
    });

    expect(result.changed).toBe(true);
    expect(result.user.is_admin).toBe(true);
    expect(result.user).toMatchObject({ blocked_reason: null, blocked_at: null });

    const updated = await getUser(target.id);
    expect(updated.is_admin).toBe(true);
    expect(updated.is_super_admin).toBe(false);
    expect(updated.can_view_sessions).toBe(false);
    expect(updated.can_manage_credits).toBe(false);
    expect(updated.can_export_api_request_logs).toBe(false);
    expect(updated.can_use_internal_read_proxy).toBe(false);
    expect(updated.can_access_factory).toBe(false);
    expect(updated.web_session_pepper).not.toBe('before-grant-pepper');
    // Grant must rotate api_token_pepper so pre-grant bearer tokens can't
    // inherit admin capability.
    expect(updated.api_token_pepper).not.toBe('before-grant-api-pepper');

    const notes = await getUserAdminNotes(target.id);
    expect(notes).toHaveLength(1);
    expect(notes[0]?.note_content).toBe('Granted platform admin access.');
    expect(notes[0]?.admin_kilo_user_id).toBe(admin.id);
  });

  test('a superadmin can grant an eligible anaconda.com target', async () => {
    const admin = await insertQualifyingAdmin();
    const target = await insertAnacondaEligibleCandidate();
    const caller = await createSessionCallerForRouter(testRouter, admin.id);

    const result = await caller.admin.users.setPlatformAdminAccess({
      userId: target.id,
      isAdmin: true,
    });

    expect(result).toMatchObject({ changed: true, user: { id: target.id, is_admin: true } });
    expect((await getUser(target.id)).is_admin).toBe(true);
  });

  test('rejects granting an ineligible target even if submitted directly', async () => {
    const admin = await insertQualifyingAdmin();
    const ineligibleTarget = await insertTestUser({
      google_user_email: 'not-eligible@example.com',
      hosted_domain: hosted_domain_specials.non_workspace_google_account,
      is_admin: false,
    });
    const caller = await createSessionCallerForRouter(testRouter, admin.id);

    await expect(
      caller.admin.users.setPlatformAdminAccess({ userId: ineligibleTarget.id, isAdmin: true })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const unchanged = await getUser(ineligibleTarget.id);
    expect(unchanged.is_admin).toBe(false);
  });

  test('an ordinary admin cannot grant', async () => {
    const grandfathered = await insertGrandfatheredAdmin({ is_super_admin: false });
    const target = await insertEligibleCandidate();
    const caller = await createSessionCallerForRouter(testRouter, grandfathered.id);

    await expect(
      caller.admin.users.setPlatformAdminAccess({ userId: target.id, isAdmin: true })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const unchanged = await getUser(target.id);
    expect(unchanged.is_admin).toBe(false);
  });

  test('repeated grant is an idempotent no-op with no second note or session rotation', async () => {
    const admin = await insertQualifyingAdmin();
    const target = await insertEligibleCandidate();
    const caller = await createSessionCallerForRouter(testRouter, admin.id);

    await caller.admin.users.setPlatformAdminAccess({ userId: target.id, isAdmin: true });
    const afterFirstGrant = await getUser(target.id);

    const secondResult = await caller.admin.users.setPlatformAdminAccess({
      userId: target.id,
      isAdmin: true,
    });

    expect(secondResult.changed).toBe(false);

    const afterSecondGrant = await getUser(target.id);
    expect(afterSecondGrant.web_session_pepper).toBe(afterFirstGrant.web_session_pepper);
    expect(afterSecondGrant.api_token_pepper).toBe(afterFirstGrant.api_token_pepper);

    const notes = await getUserAdminNotes(target.id);
    expect(notes).toHaveLength(1);
  });

  test('a redundant grant against an already-admin, ineligible (grandfathered) target is a no-op, not FORBIDDEN', async () => {
    const admin = await insertQualifyingAdmin();
    const grandfatheredTarget = await insertGrandfatheredAdmin({
      web_session_pepper: 'before-redundant-grant-pepper',
      api_token_pepper: 'before-redundant-grant-api-pepper',
    });
    const caller = await createSessionCallerForRouter(testRouter, admin.id);

    const result = await caller.admin.users.setPlatformAdminAccess({
      userId: grandfatheredTarget.id,
      isAdmin: true,
    });

    expect(result.changed).toBe(false);

    const unchanged = await getUser(grandfatheredTarget.id);
    expect(unchanged.is_admin).toBe(true);
    expect(unchanged.web_session_pepper).toBe('before-redundant-grant-pepper');
    expect(unchanged.api_token_pepper).toBe('before-redundant-grant-api-pepper');

    const notes = await getUserAdminNotes(grandfatheredTarget.id);
    expect(notes).toHaveLength(0);
  });

  test('non-admin callers cannot grant', async () => {
    const nonAdmin = await insertTestUser({ is_admin: false });
    const target = await insertEligibleCandidate();
    const caller = await createSessionCallerForRouter(testRouter, nonAdmin.id);

    await expect(
      caller.admin.users.setPlatformAdminAccess({ userId: target.id, isAdmin: true })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  test('unknown target returns NOT_FOUND', async () => {
    const admin = await insertQualifyingAdmin();
    const caller = await createSessionCallerForRouter(testRouter, admin.id);

    await expect(
      caller.admin.users.setPlatformAdminAccess({
        userId: 'does-not-exist',
        isAdmin: true,
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('admin.users.setPlatformAdminAccess — revoke', () => {
  test('a superadmin can revoke another admin, clearing every subordinate permission', async () => {
    const admin = await insertQualifyingAdmin();
    const target = await insertQualifyingAdmin({
      can_manage_credits: true,
      can_view_sessions: true,
      can_export_api_request_logs: true,
      can_use_internal_read_proxy: true,
      can_access_factory: true,
      web_session_pepper: 'before-revoke-pepper',
      api_token_pepper: 'before-revoke-api-pepper',
    });
    const caller = await createSessionCallerForRouter(testRouter, admin.id);

    const result = await caller.admin.users.setPlatformAdminAccess({
      userId: target.id,
      isAdmin: false,
    });

    expect(result.changed).toBe(true);

    const updated = await getUser(target.id);
    expect(updated.is_admin).toBe(false);
    expect(updated.is_super_admin).toBe(false);
    expect(updated.can_view_sessions).toBe(false);
    expect(updated.can_manage_credits).toBe(false);
    expect(updated.can_export_api_request_logs).toBe(false);
    expect(updated.can_use_internal_read_proxy).toBe(false);
    expect(updated.can_access_factory).toBe(true);
    expect(updated.internal_read_proxy_generation).toBe(2);
    const revocations = await db
      .select()
      .from(internal_read_proxy_revocations)
      .where(eq(internal_read_proxy_revocations.user_id, target.id));
    expect(revocations).toEqual([
      expect.objectContaining({
        target_generation: 2,
        reason: 'admin_demoted',
        delivered_at: null,
      }),
    ]);
    expect(updated.web_session_pepper).not.toBe('before-revoke-pepper');
    // Revoke must rotate api_token_pepper so pre-revoke bearer tokens lose
    // their admin capability immediately.
    expect(updated.api_token_pepper).not.toBe('before-revoke-api-pepper');

    const notes = await getUserAdminNotes(target.id);
    expect(notes).toHaveLength(1);
    expect(notes[0]?.note_content).toBe('Revoked platform admin access.');
    expect(notes[0]?.admin_kilo_user_id).toBe(admin.id);

    const restored = await caller.admin.users.setPlatformAdminAccess({
      userId: target.id,
      isAdmin: true,
    });
    expect(restored.user.can_access_factory).toBe(true);
  });

  test('a grandfathered outside-domain superadmin can revoke another admin', async () => {
    const grandfathered = await insertGrandfatheredAdmin();
    const target = await insertQualifyingAdmin();
    const caller = await createSessionCallerForRouter(testRouter, grandfathered.id);

    const result = await caller.admin.users.setPlatformAdminAccess({
      userId: target.id,
      isAdmin: false,
    });

    expect(result.changed).toBe(true);
    const updated = await getUser(target.id);
    expect(updated.is_admin).toBe(false);
  });

  test('self-revocation is forbidden', async () => {
    const admin = await insertQualifyingAdmin();
    const caller = await createSessionCallerForRouter(testRouter, admin.id);

    await expect(
      caller.admin.users.setPlatformAdminAccess({ userId: admin.id, isAdmin: false })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    const unchanged = await getUser(admin.id);
    expect(unchanged.is_admin).toBe(true);
  });

  test('repeated revoke is an idempotent no-op with no new note or session rotation', async () => {
    const admin = await insertQualifyingAdmin();
    const target = await insertQualifyingAdmin();
    const caller = await createSessionCallerForRouter(testRouter, admin.id);

    await caller.admin.users.setPlatformAdminAccess({ userId: target.id, isAdmin: false });
    const afterFirstRevoke = await getUser(target.id);

    const secondResult = await caller.admin.users.setPlatformAdminAccess({
      userId: target.id,
      isAdmin: false,
    });

    expect(secondResult.changed).toBe(false);

    const afterSecondRevoke = await getUser(target.id);
    expect(afterSecondRevoke.web_session_pepper).toBe(afterFirstRevoke.web_session_pepper);

    const notes = await getUserAdminNotes(target.id);
    expect(notes).toHaveLength(1);
  });

  test('non-admin callers cannot revoke', async () => {
    const nonAdmin = await insertTestUser({ is_admin: false });
    const target = await insertQualifyingAdmin();
    const caller = await createSessionCallerForRouter(testRouter, nonAdmin.id);

    await expect(
      caller.admin.users.setPlatformAdminAccess({ userId: target.id, isAdmin: false })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  test('serializes concurrent platform revocations so one unblocked superadmin remains', async () => {
    await db
      .update(kilocode_users)
      .set({ blocked_reason: 'isolated platform-revoke test' })
      .where(eq(kilocode_users.is_super_admin, true));
    const first = await insertQualifyingAdmin();
    const second = await insertQualifyingAdmin();
    const firstCaller = await createSessionCallerForRouter(testRouter, first.id);
    const secondCaller = await createSessionCallerForRouter(testRouter, second.id);

    const results = await Promise.allSettled([
      firstCaller.admin.users.setPlatformAdminAccess({ userId: second.id, isAdmin: false }),
      secondCaller.admin.users.setPlatformAdminAccess({ userId: first.id, isAdmin: false }),
    ]);

    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
    const remaining = await db
      .select({ id: kilocode_users.id })
      .from(kilocode_users)
      .where(
        and(
          eq(kilocode_users.is_admin, true),
          eq(kilocode_users.is_super_admin, true),
          isNull(kilocode_users.blocked_reason)
        )
      );
    expect(remaining).toHaveLength(1);
  });
});

describe('admin.users.setAdminPermissions', () => {
  test('ordinary admins cannot manage permissions even if they have KFactory access', async () => {
    const ordinaryAdmin = await insertQualifyingAdmin({
      is_super_admin: false,
      can_access_factory: true,
    });
    const target = await insertQualifyingAdmin();
    const caller = await createSessionCallerForRouter(testRouter, ordinaryAdmin.id);

    await expect(
      caller.admin.users.setAdminPermissions({
        userId: target.id,
        permissions: { canViewSessions: true, canAccessFactory: true },
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect((await getUser(target.id)).can_access_factory).toBe(false);
  });

  test('requires at least one permission in the patch', async () => {
    const admin = await insertQualifyingAdmin();
    const target = await insertQualifyingAdmin();
    const caller = await createSessionCallerForRouter(testRouter, admin.id);

    await expect(
      caller.admin.users.setAdminPermissions({ userId: target.id, permissions: {} })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  test('applies only included fields, rotates credentials once, and attributes each note', async () => {
    const admin = await insertQualifyingAdmin();
    const target = await insertQualifyingAdmin({
      is_super_admin: false,
      can_view_sessions: false,
      can_manage_credits: true,
      web_session_pepper: 'before-permissions-web',
      api_token_pepper: 'before-permissions-api',
    });
    const caller = await createSessionCallerForRouter(testRouter, admin.id);

    const result = await caller.admin.users.setAdminPermissions({
      userId: target.id,
      permissions: { isSuperadmin: true, canViewSessions: true },
    });

    expect(result.changed).toBe(true);
    expect(result.user.is_super_admin).toBe(true);
    expect(result.user.can_view_sessions).toBe(true);
    expect(result.user.can_manage_credits).toBe(true);

    const updated = await getUser(target.id);
    expect(updated.web_session_pepper).not.toBe('before-permissions-web');
    expect(updated.api_token_pepper).not.toBe('before-permissions-api');
    expect(updated.can_manage_credits).toBe(true);

    const notes = await getUserAdminNotes(target.id);
    expect(notes.map(note => note.note_content).sort()).toEqual([
      'Granted session viewer access.',
      'Granted superadmin access.',
    ]);
    expect(notes.every(note => note.admin_kilo_user_id === admin.id)).toBe(true);
  });

  test('permits self session-viewer and credit-manager changes but not self-superadmin changes', async () => {
    const admin = await insertQualifyingAdmin();
    const caller = await createSessionCallerForRouter(testRouter, admin.id);

    await expect(
      caller.admin.users.setAdminPermissions({
        userId: admin.id,
        permissions: { canViewSessions: true, canManageCredits: true },
      })
    ).resolves.toMatchObject({ changed: true });

    // The first call rotates the actor's own session credentials, so the next
    // request carries the freshly authenticated session.
    const current = await getUser(admin.id);
    const nextCaller = await createSessionCallerForRouter(testRouter, admin.id, {
      webSessionPepper: current.web_session_pepper,
    });

    await expect(
      nextCaller.admin.users.setAdminPermissions({
        userId: admin.id,
        permissions: { isSuperadmin: false },
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  test('grants and revokes API request log export access independently of session viewing', async () => {
    const admin = await insertQualifyingAdmin();
    const target = await insertQualifyingAdmin({ can_view_sessions: true });
    const caller = await createSessionCallerForRouter(testRouter, admin.id);

    const granted = await caller.admin.users.setAdminPermissions({
      userId: target.id,
      permissions: { canExportApiRequestLogs: true },
    });

    expect(granted).toMatchObject({
      changed: true,
      user: { can_export_api_request_logs: true, can_view_sessions: true },
    });

    await caller.admin.users.setAdminPermissions({
      userId: target.id,
      permissions: { canExportApiRequestLogs: false },
    });

    const updated = await getUser(target.id);
    expect(updated.can_export_api_request_logs).toBe(false);
    expect(updated.can_view_sessions).toBe(true);
    const notes = await getUserAdminNotes(target.id);
    expect(notes.map(note => note.note_content).sort()).toEqual([
      'Granted API request log export access.',
      'Revoked API request log export access.',
    ]);
  });

  test('grants and revokes internal read proxy access, enqueueing a revocation only on revoke', async () => {
    const admin = await insertQualifyingAdmin();
    const target = await insertQualifyingAdmin({ can_export_api_request_logs: true });
    const caller = await createSessionCallerForRouter(testRouter, admin.id);

    const granted = await caller.admin.users.setAdminPermissions({
      userId: target.id,
      permissions: { canUseInternalReadProxy: true },
    });

    expect(granted).toMatchObject({
      changed: true,
      user: { can_use_internal_read_proxy: true, can_export_api_request_logs: true },
    });
    expect((await getUser(target.id)).internal_read_proxy_generation).toBe(1);
    expect(
      await db
        .select()
        .from(internal_read_proxy_revocations)
        .where(eq(internal_read_proxy_revocations.user_id, target.id))
    ).toEqual([]);

    await caller.admin.users.setAdminPermissions({
      userId: target.id,
      permissions: { canUseInternalReadProxy: false },
    });

    const updated = await getUser(target.id);
    expect(updated.can_use_internal_read_proxy).toBe(false);
    expect(updated.can_export_api_request_logs).toBe(true);
    expect(updated.internal_read_proxy_generation).toBe(2);
    expect(
      await db
        .select()
        .from(internal_read_proxy_revocations)
        .where(eq(internal_read_proxy_revocations.user_id, target.id))
    ).toEqual([
      expect.objectContaining({
        target_generation: 2,
        reason: 'permission_revoked',
        delivered_at: null,
      }),
    ]);
    const notes = await getUserAdminNotes(target.id);
    expect(notes.map(note => note.note_content).sort()).toEqual([
      'Granted internal read proxy access.',
      'Revoked internal read proxy access.',
    ]);
  });

  test('revoking platform admin access revokes open support grants', async () => {
    const superadmin = await insertQualifyingAdmin();
    const target = await insertQualifyingAdmin({ is_super_admin: false });
    const owner = await insertTestUser({ is_admin: false });
    const organization = await createTestOrganization(
      `support-admin-revoke-${crypto.randomUUID()}`,
      owner.id,
      0
    );
    const now = new Date();
    const [grant] = await db
      .insert(support_access_grants)
      .values({
        actor_kilo_user_id: target.id,
        organization_id: organization.id,
        action_class: 'support_read',
        reason: 'investigating a customer report',
        requested_duration_seconds: 1800,
        status: 'active',
        issued_at: now.toISOString(),
        expires_at: new Date(now.getTime() + 30 * 60 * 1000).toISOString(),
      })
      .returning();

    const caller = await createSessionCallerForRouter(testRouter, superadmin.id);
    await caller.admin.users.setPlatformAdminAccess({ userId: target.id, isAdmin: false });

    const updated = await getUser(target.id);
    expect(updated.is_admin).toBe(false);
    const revoked = await db.query.support_access_grants.findFirst({
      where: eq(support_access_grants.id, grant.id),
    });
    expect(revoked?.status).toBe('revoked');
  });

  test('revoking superadmin access revokes its emergency grants and keeps standard ones', async () => {
    const superadmin = await insertQualifyingAdmin();
    const target = await insertQualifyingAdmin();
    const owner = await insertTestUser({ is_admin: false });
    const organization = await createTestOrganization(
      `support-superadmin-demotion-${crypto.randomUUID()}`,
      owner.id,
      0
    );
    const now = new Date();
    const live = {
      requested_duration_seconds: 600,
      status: 'active' as const,
      issued_at: now.toISOString(),
      expires_at: new Date(now.getTime() + 10 * 60 * 1000).toISOString(),
    };
    const [emergency] = await db
      .insert(support_access_grants)
      .values({
        ...live,
        actor_kilo_user_id: target.id,
        organization_id: organization.id,
        action_class: 'support_write',
        grant_kind: 'emergency',
        review_required: true,
        reason: 'production incident mitigation',
      })
      .returning();
    const [standard] = await db
      .insert(support_access_grants)
      .values({
        ...live,
        actor_kilo_user_id: target.id,
        organization_id: organization.id,
        action_class: 'support_read',
        reason: 'investigating a customer report',
      })
      .returning();

    const caller = await createSessionCallerForRouter(testRouter, superadmin.id);
    await caller.admin.users.setAdminPermissions({
      userId: target.id,
      permissions: { isSuperadmin: false },
    });

    const statusOf = async (id: string) =>
      (
        await db.query.support_access_grants.findFirst({
          where: eq(support_access_grants.id, id),
        })
      )?.status;
    expect(await statusOf(emergency!.id)).toBe('revoked');
    expect(await statusOf(standard!.id)).toBe('active');
  });

  test('rejects targets that are not platform admins', async () => {
    const admin = await insertQualifyingAdmin();
    const target = await insertEligibleCandidate();
    const caller = await createSessionCallerForRouter(testRouter, admin.id);

    await expect(
      caller.admin.users.setAdminPermissions({
        userId: target.id,
        permissions: { canAccessFactory: true },
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  test('repeated desired state is a no-op without credential rotation or duplicate notes', async () => {
    const admin = await insertQualifyingAdmin();
    const target = await insertQualifyingAdmin({
      can_view_sessions: true,
      web_session_pepper: 'no-op-web',
      api_token_pepper: 'no-op-api',
    });
    const caller = await createSessionCallerForRouter(testRouter, admin.id);

    const result = await caller.admin.users.setAdminPermissions({
      userId: target.id,
      permissions: { canViewSessions: true },
    });

    expect(result.changed).toBe(false);
    const unchanged = await getUser(target.id);
    expect(unchanged.web_session_pepper).toBe('no-op-web');
    expect(unchanged.api_token_pepper).toBe('no-op-api');
    expect(await getUserAdminNotes(target.id)).toHaveLength(0);
  });

  test('revokes session-viewer and credit-manager access with fixed attributed notes', async () => {
    const admin = await insertQualifyingAdmin();
    const target = await insertQualifyingAdmin({
      can_view_sessions: true,
      can_manage_credits: true,
    });
    const caller = await createSessionCallerForRouter(testRouter, admin.id);

    await caller.admin.users.setAdminPermissions({
      userId: target.id,
      permissions: { canViewSessions: false, canManageCredits: false },
    });

    const updated = await getUser(target.id);
    expect(updated.can_view_sessions).toBe(false);
    expect(updated.can_manage_credits).toBe(false);
    const notes = await getUserAdminNotes(target.id);
    expect(notes.map(note => note.note_content).sort()).toEqual([
      'Revoked credit manager access.',
      'Revoked session viewer access.',
    ]);
    expect(notes.every(note => note.admin_kilo_user_id === admin.id)).toBe(true);
  });

  test('records granted credit-manager and revoked superadmin notes', async () => {
    const admin = await insertQualifyingAdmin();
    const target = await insertQualifyingAdmin({ is_super_admin: false });
    const caller = await createSessionCallerForRouter(testRouter, admin.id);

    await caller.admin.users.setAdminPermissions({
      userId: target.id,
      permissions: { canManageCredits: true, isSuperadmin: true },
    });
    await caller.admin.users.setAdminPermissions({
      userId: target.id,
      permissions: { isSuperadmin: false },
    });

    const notes = await getUserAdminNotes(target.id);
    expect(notes.map(note => note.note_content).sort()).toEqual([
      'Granted credit manager access.',
      'Granted superadmin access.',
      'Revoked superadmin access.',
    ]);
    expect(notes.every(note => note.admin_kilo_user_id === admin.id)).toBe(true);
  });

  test('blocked superadmins cannot manage permissions', async () => {
    const blocked = await insertQualifyingAdmin({ blocked_reason: 'security review' });
    const target = await insertQualifyingAdmin();
    const caller = await createSessionCallerForRouter(testRouter, blocked.id);

    await expect(
      caller.admin.users.setAdminPermissions({
        userId: target.id,
        permissions: { canViewSessions: true },
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  test('serializes concurrent revocations so one unblocked superadmin remains', async () => {
    await db
      .update(kilocode_users)
      .set({ blocked_reason: 'isolated concurrent-superadmin test' })
      .where(eq(kilocode_users.is_super_admin, true));
    const first = await insertQualifyingAdmin();
    const second = await insertQualifyingAdmin();
    const firstCaller = await createSessionCallerForRouter(testRouter, first.id);
    const secondCaller = await createSessionCallerForRouter(testRouter, second.id);

    const results = await Promise.allSettled([
      firstCaller.admin.users.setAdminPermissions({
        userId: second.id,
        permissions: { isSuperadmin: false },
      }),
      secondCaller.admin.users.setAdminPermissions({
        userId: first.id,
        permissions: { isSuperadmin: false },
      }),
    ]);

    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
    const remaining = await db
      .select({ id: kilocode_users.id })
      .from(kilocode_users)
      .where(
        and(
          eq(kilocode_users.is_admin, true),
          eq(kilocode_users.is_super_admin, true),
          isNull(kilocode_users.blocked_reason)
        )
      );
    expect(remaining).toHaveLength(1);
  });

  test('serializes mixed platform and permission revocations', async () => {
    await db
      .update(kilocode_users)
      .set({ blocked_reason: 'isolated mixed-superadmin test' })
      .where(eq(kilocode_users.is_super_admin, true));
    const first = await insertQualifyingAdmin();
    const second = await insertQualifyingAdmin();
    const firstCaller = await createSessionCallerForRouter(testRouter, first.id);
    const secondCaller = await createSessionCallerForRouter(testRouter, second.id);

    const results = await Promise.allSettled([
      firstCaller.admin.users.setPlatformAdminAccess({ userId: second.id, isAdmin: false }),
      secondCaller.admin.users.setAdminPermissions({
        userId: first.id,
        permissions: { isSuperadmin: false },
      }),
    ]);

    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
    const remaining = await db
      .select({ id: kilocode_users.id })
      .from(kilocode_users)
      .where(
        and(
          eq(kilocode_users.is_admin, true),
          eq(kilocode_users.is_super_admin, true),
          isNull(kilocode_users.blocked_reason)
        )
      );
    expect(remaining).toHaveLength(1);
  });
});

test('candidate search and grant eligibility never disagree for a hosted-domain-only mismatch', async () => {
  // Regression guard for the case=sensitive suffix check: a user whose email
  // ends with the Kilo suffix but whose hosted domain does not match must be
  // excluded from search AND rejected by the mutation if submitted directly.
  const admin = await insertQualifyingAdmin();
  const target = await insertTestUser({
    google_user_email: `mismatch-${crypto.randomUUID()}@kilocode.ai`,
    hosted_domain: hosted_domain_specials.non_workspace_google_account,
    is_admin: false,
  });
  const caller = await createSessionCallerForRouter(testRouter, admin.id);

  const searchResults = await caller.admin.users.searchPlatformAdminCandidates({
    query: target.google_user_email,
  });
  expect(searchResults.map(u => u.id)).not.toContain(target.id);

  await expect(
    caller.admin.users.setPlatformAdminAccess({ userId: target.id, isAdmin: true })
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
});

// Ensure the note-column assertion helper stays honest about which table it reads.
test('user_admin_notes rows are scoped to the target user, not the actor', async () => {
  const admin = await insertQualifyingAdmin();
  const target = await insertEligibleCandidate();
  const caller = await createSessionCallerForRouter(testRouter, admin.id);

  await caller.admin.users.setPlatformAdminAccess({ userId: target.id, isAdmin: true });

  const actorNotes = await getUserAdminNotes(admin.id);
  expect(actorNotes).toHaveLength(0);

  const targetNotes = await db.query.user_admin_notes.findMany({
    where: and(
      eq(user_admin_notes.kilo_user_id, target.id),
      eq(user_admin_notes.admin_kilo_user_id, admin.id)
    ),
  });
  expect(targetNotes).toHaveLength(1);
});

describe('admin role change audit logging', () => {
  async function getRoleAudits(targetId: string) {
    return db
      .select()
      .from(admin_action_audit_logs)
      .where(
        and(
          eq(admin_action_audit_logs.target_type, 'user'),
          eq(admin_action_audit_logs.target_id, targetId)
        )
      );
  }

  test('grants and revokes KFactory independently with actor, target and previous state', async () => {
    const operator = await insertQualifyingAdmin();
    const target = await insertQualifyingAdmin({ is_super_admin: false, can_view_sessions: true });
    const caller = await createSessionCallerForRouter(testRouter, operator.id);
    expect((await caller.admin.getPermissions()).canAccessFactory).toBe(false);
    expect(target.can_access_factory).toBe(false);

    for (const canAccessFactory of [true, false]) {
      const patch = { userId: target.id, permissions: { canAccessFactory } };
      const before = await getUser(target.id);
      const result = await caller.admin.users.setAdminPermissions(patch);
      expect(result.changed).toBe(true);
      expect(result.user).toMatchObject({
        can_access_factory: canAccessFactory,
        can_view_sessions: true,
        is_super_admin: false,
      });
      const roster = await caller.admin.users.listPlatformAdmins();
      expect(roster.admins.find(user => user.id === target.id)).toMatchObject(result.user);
      const updated = await getUser(target.id);
      expect(updated.web_session_pepper).not.toBe(before.web_session_pepper);
      expect(updated.api_token_pepper).not.toBe(before.api_token_pepper);
      const targetCaller = await createSessionCallerForRouter(testRouter, target.id);
      expect((await targetCaller.admin.getPermissions()).canAccessFactory).toBe(canAccessFactory);

      expect((await caller.admin.users.setAdminPermissions(patch)).changed).toBe(false);
      expect((await getUser(target.id)).web_session_pepper).toBe(updated.web_session_pepper);
    }

    const notes = await getUserAdminNotes(target.id);
    expect(notes.map(note => note.note_content).sort()).toEqual([
      'Granted KFactory access.',
      'Revoked KFactory access.',
    ]);
    expect(notes.every(note => note.admin_kilo_user_id === operator.id)).toBe(true);
    const audits = await getRoleAudits(target.id);
    for (const canAccessFactory of [true, false]) {
      const message = canAccessFactory ? 'Granted KFactory access.' : 'Revoked KFactory access.';
      expect(audits.find(audit => audit.message === message)).toMatchObject({
        action: 'admin.permissions.set',
        actor_id: operator.id,
        target_id: target.id,
        metadata: {
          changes: { can_access_factory: canAccessFactory },
          previous: { canAccessFactory: !canAccessFactory, canViewSessions: true },
        },
      });
    }
  });

  test('granting and revoking platform admin access records the previous roles', async () => {
    const superadmin = await insertQualifyingAdmin();
    const candidate = await insertEligibleCandidate();
    const caller = await createSessionCallerForRouter(testRouter, superadmin.id);

    await caller.admin.users.setPlatformAdminAccess({ userId: candidate.id, isAdmin: true });
    await caller.admin.users.setAdminPermissions({
      userId: candidate.id,
      permissions: { canViewSessions: true },
    });
    await caller.admin.users.setPlatformAdminAccess({ userId: candidate.id, isAdmin: false });

    const audits = await getRoleAudits(candidate.id);
    expect(audits.every(audit => audit.actor_id === superadmin.id)).toBe(true);

    const accessAudits = audits
      .filter(audit => audit.action === 'admin.platform_access.set')
      .map(audit => audit.metadata);
    expect(accessAudits).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          isAdmin: true,
          previous: expect.objectContaining({ isAdmin: false }),
        }),
        expect.objectContaining({
          isAdmin: false,
          previous: expect.objectContaining({ isAdmin: true, canViewSessions: true }),
        }),
      ])
    );

    const permissionAudit = audits.find(audit => audit.action === 'admin.permissions.set');
    expect(permissionAudit?.message).toBe('Granted session viewer access.');
    expect(permissionAudit?.metadata).toMatchObject({
      changes: { can_view_sessions: true },
      previous: { canViewSessions: false },
    });
  });

  test('no-op role changes are recorded as unchanged', async () => {
    const superadmin = await insertQualifyingAdmin();
    const admin = await insertQualifyingAdmin({ is_super_admin: false });
    const caller = await createSessionCallerForRouter(testRouter, superadmin.id);

    await caller.admin.users.setPlatformAdminAccess({ userId: admin.id, isAdmin: true });
    await caller.admin.users.setAdminPermissions({
      userId: admin.id,
      permissions: { isSuperadmin: false },
    });

    const audits = await getRoleAudits(admin.id);
    expect(audits.map(audit => audit.message).sort()).toEqual([
      'Admin permissions unchanged',
      'Platform admin access already as requested',
    ]);
  });

  test('role and permission changes revoke step-up proofs', async () => {
    const superadmin = await insertQualifyingAdmin();
    const candidate = await insertEligibleCandidate();
    const caller = await createSessionCallerForRouter(testRouter, superadmin.id);
    const roleProof = await insertStepUpProof(candidate.id, 'role-change-session');

    await caller.admin.users.setPlatformAdminAccess({ userId: candidate.id, isAdmin: true });

    expect((await proofRevocation(candidate.id, roleProof.id))?.revoked_reason).toBe('role_change');

    const permissionProof = await insertStepUpProof(candidate.id, 'permission-change-session');
    await caller.admin.users.setAdminPermissions({
      userId: candidate.id,
      permissions: { canViewSessions: true },
    });

    expect((await proofRevocation(candidate.id, permissionProof.id))?.revoked_reason).toBe(
      'permission_change'
    );
  });
});

describe('admin.users.searchKFactoryCandidates', () => {
  test('non-superadmin callers cannot search users for KFactory access', async () => {
    const ordinaryAdmin = await insertQualifyingAdmin({ is_super_admin: false });
    const caller = await createSessionCallerForRouter(testRouter, ordinaryAdmin.id);
    await expect(
      caller.admin.users.searchKFactoryCandidates({ query: 'candidate' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  test('finds non-admin users by email, name, or id and includes their KFactory state', async () => {
    const operator = await insertQualifyingAdmin();
    const unique = crypto.randomUUID();
    const target = await insertEligibleCandidate({
      google_user_email: `kfactory-${unique}@example.com`,
      google_user_name: `KFactory Person ${unique}`,
      can_access_factory: true,
      blocked_at: '2026-01-01T00:00:00.000Z',
    });
    const caller = await createSessionCallerForRouter(testRouter, operator.id);

    for (const query of [target.google_user_email, `Person ${unique}`, target.id]) {
      const results = await caller.admin.users.searchKFactoryCandidates({ query });
      expect(results).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: target.id,
            can_access_factory: true,
            is_admin: false,
            blocked_reason: null,
          }),
        ])
      );
      const targetResult = results.find(user => user.id === target.id);
      expect(new Date(targetResult?.blocked_at ?? '').toISOString()).toBe(
        '2026-01-01T00:00:00.000Z'
      );
    }
  });
});

describe('admin.users.setKFactoryAccess', () => {
  test('requires superadmin and leaves the target unchanged for ordinary admins', async () => {
    const ordinaryAdmin = await insertQualifyingAdmin({ is_super_admin: false });
    const target = await insertEligibleCandidate({ can_access_factory: false });
    const caller = await createSessionCallerForRouter(testRouter, ordinaryAdmin.id);

    await expect(
      caller.admin.users.setKFactoryAccess({ userId: target.id, canAccessFactory: true })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect((await getUser(target.id)).can_access_factory).toBe(false);
  });

  test('rejects an unknown target', async () => {
    const operator = await insertQualifyingAdmin();
    const caller = await createSessionCallerForRouter(testRouter, operator.id);
    await expect(
      caller.admin.users.setKFactoryAccess({
        userId: 'missing-kfactory-target',
        canAccessFactory: true,
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  test('grants and revokes a non-admin without promoting them, rotating credentials and recording notes and audit', async () => {
    const operator = await insertQualifyingAdmin();
    const target = await insertEligibleCandidate({
      is_admin: false,
      can_access_factory: false,
      web_session_pepper: 'before-kfactory-web',
      api_token_pepper: 'before-kfactory-api',
    });
    const caller = await createSessionCallerForRouter(testRouter, operator.id);

    const granted = await caller.admin.users.setKFactoryAccess({
      userId: target.id,
      canAccessFactory: true,
    });
    expect(granted).toMatchObject({
      changed: true,
      user: { id: target.id, is_admin: false, can_access_factory: true },
    });

    const afterGrant = await getUser(target.id);
    expect(afterGrant.is_admin).toBe(false);
    expect(afterGrant.is_super_admin).toBe(false);
    expect(afterGrant.can_access_factory).toBe(true);
    expect(afterGrant.web_session_pepper).not.toBe('before-kfactory-web');
    expect(afterGrant.api_token_pepper).not.toBe('before-kfactory-api');

    const noop = await caller.admin.users.setKFactoryAccess({
      userId: target.id,
      canAccessFactory: true,
    });
    expect(noop.changed).toBe(false);
    expect((await getUser(target.id)).web_session_pepper).toBe(afterGrant.web_session_pepper);

    const revoked = await caller.admin.users.setKFactoryAccess({
      userId: target.id,
      canAccessFactory: false,
    });
    expect(revoked).toMatchObject({
      changed: true,
      user: { id: target.id, is_admin: false, can_access_factory: false },
    });
    const afterRevoke = await getUser(target.id);
    expect(afterRevoke.is_admin).toBe(false);
    expect(afterRevoke.web_session_pepper).not.toBe(afterGrant.web_session_pepper);

    const notes = await getUserAdminNotes(target.id);
    expect(notes.map(note => note.note_content).sort()).toEqual([
      'Granted KFactory access.',
      'Revoked KFactory access.',
    ]);
    expect(notes.every(note => note.admin_kilo_user_id === operator.id)).toBe(true);

    const audits = await db
      .select()
      .from(admin_action_audit_logs)
      .where(
        and(
          eq(admin_action_audit_logs.target_type, 'user'),
          eq(admin_action_audit_logs.target_id, target.id),
          eq(admin_action_audit_logs.action, 'admin.kfactory_access.set')
        )
      );
    expect(audits.find(audit => audit.message === 'Granted KFactory access')).toMatchObject({
      actor_id: operator.id,
      target_id: target.id,
      metadata: {
        canAccessFactory: true,
        previous: { canAccessFactory: false },
      },
    });
    expect(audits.find(audit => audit.message === 'Revoked KFactory access')).toMatchObject({
      actor_id: operator.id,
      metadata: {
        canAccessFactory: false,
        previous: { canAccessFactory: true },
      },
    });
    expect(
      audits.find(audit => audit.message === 'KFactory access already as requested')
    ).toMatchObject({
      metadata: { canAccessFactory: true, changed: false },
    });
  });

  test('revokes step-up proofs when KFactory access changes', async () => {
    const operator = await insertQualifyingAdmin();
    const target = await insertEligibleCandidate();
    const caller = await createSessionCallerForRouter(testRouter, operator.id);
    const proof = await insertStepUpProof(target.id, 'kfactory-change-session');

    await caller.admin.users.setKFactoryAccess({ userId: target.id, canAccessFactory: true });

    expect((await proofRevocation(target.id, proof.id))?.revoked_reason).toBe('permission_change');
  });
});
