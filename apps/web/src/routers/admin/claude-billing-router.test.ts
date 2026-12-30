jest.mock('@kilocode/web-shared/lib/ai-gateway/claude-billing/operator', () => ({
  isClaudeOperatorConfigured: jest.fn(() => true),
  unlinkClaudeUserProfile: jest.fn(),
}));

jest.mock('@/lib/claude-billing/delete', () => ({
  retireUnreferencedClaudeBillingPayer: jest.fn(),
}));

import { and, eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from '@jest/globals';
import {
  admin_action_audit_logs,
  claude_billing_connection_grants,
  claude_billing_connections,
  organizations,
  passkey_credentials,
  session_step_up_proofs,
} from '@kilocode/db/schema';
import { ClaudeBillingConnectionStatus } from '@kilocode/db/schema-types';
import { hashStepUpBinding, hashWebSessionId } from '@kilocode/web-shared/lib/admin/step-up-store';
import {
  isClaudeOperatorConfigured,
  unlinkClaudeUserProfile,
} from '@kilocode/web-shared/lib/ai-gateway/claude-billing/operator';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { retireUnreferencedClaudeBillingPayer } from '@/lib/claude-billing/delete';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  createSessionCallerForRouter,
  type SessionCallerForRouterOptions,
} from '@/routers/router-test-caller';
import { adminClaudeBillingRouter } from './claude-billing-router';
import { withAdminStepUpEnabled } from '@/tests/helpers/admin-network.helper';

const testRouter = createTRPCRouter({
  admin: createTRPCRouter({ claudeBilling: adminClaudeBillingRouter }),
});
const createSessionCallerForUser = (userId: string, opts?: SessionCallerForRouterOptions) =>
  createSessionCallerForRouter(testRouter, userId, opts);

const mockIsOperatorConfigured = jest.mocked(isClaudeOperatorConfigured);
const mockUnlink = jest.mocked(unlinkClaudeUserProfile);
const mockRetireRemote = jest.mocked(retireUnreferencedClaudeBillingPayer);

async function seedSharedPayer(params: {
  userProfileId: string;
  connectionId: string;
  status?: ClaudeBillingConnectionStatus;
}) {
  const user = await insertTestUser({
    is_admin: false,
    google_user_email: `owner-${params.userProfileId}@example.com`,
  });
  const [org] = await db
    .insert(organizations)
    .values({ name: `Org ${params.userProfileId}` })
    .returning();
  const [payer] = await db
    .insert(claude_billing_connections)
    .values({
      kilo_user_id: user.id,
      user_profile_id: params.userProfileId,
      connection_id: params.connectionId,
      status: params.status ?? ClaudeBillingConnectionStatus.Connected,
      connected_at: '2026-12-01T10:00:00.000Z',
      created_by: user.id,
    })
    .returning();
  await db.insert(claude_billing_connection_grants).values([
    {
      payer_connection_id: payer.id,
      kilo_user_id: user.id,
      created_by: user.id,
      created_at: '2026-12-01T10:00:00.000Z',
    },
    {
      payer_connection_id: payer.id,
      organization_id: org.id,
      created_by: user.id,
      created_at: '2026-12-01T10:05:00.000Z',
    },
  ]);
  return { user, org, payer };
}

beforeEach(async () => {
  await cleanupDbForTest();
  mockIsOperatorConfigured.mockReset().mockReturnValue(true);
  mockUnlink
    .mockReset()
    .mockResolvedValue({ kind: 'unlinked', revokedConnectionIds: ['ocon_default'] });
  mockRetireRemote.mockReset().mockImplementation(async payer => {
    await db
      .delete(claude_billing_connections)
      .where(
        and(
          eq(claude_billing_connections.id, payer.id),
          eq(claude_billing_connections.status, ClaudeBillingConnectionStatus.Removed)
        )
      );
  });
});

describe('admin.claudeBilling', () => {
  it('refuses non-admin lookup and unlink', async () => {
    const user = await insertTestUser({ is_admin: false });
    const caller = await createSessionCallerForUser(user.id);
    await expect(
      caller.admin.claudeBilling.lookup({ identifier: 'uprof_nonadmin' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      caller.admin.claudeBilling.unlink({ userProfileId: 'uprof_nonadmin' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('rejects malformed identifiers and reports missing connections accurately', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const caller = await createSessionCallerForUser(admin.id);

    await expect(
      caller.admin.claudeBilling.lookup({ identifier: 'Metadata Inc.' })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      caller.admin.claudeBilling.unlink({ userProfileId: 'ocon_not_a_profile' })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    await expect(
      caller.admin.claudeBilling.lookup({ identifier: 'ocon_unknown_1' })
    ).resolves.toEqual({ kind: 'not_found', connectionId: 'ocon_unknown_1' });

    await expect(
      caller.admin.claudeBilling.lookup({ identifier: 'uprof_unknown_1' })
    ).resolves.toEqual({ kind: 'not_in_db', userProfileId: 'uprof_unknown_1' });
  });

  it('looks up a shared connection by uprof_ and ocon_ with resolved owners and grants', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const caller = await createSessionCallerForUser(admin.id);
    const { user, org, payer } = await seedSharedPayer({
      userProfileId: 'uprof_lookup_1',
      connectionId: 'ocon_lookup_1',
    });

    const byProfile = await caller.admin.claudeBilling.lookup({ identifier: 'uprof_lookup_1' });
    const byConn = await caller.admin.claudeBilling.lookup({ identifier: 'ocon_lookup_1' });

    expect(byConn).toEqual(byProfile);
    expect(byProfile).toMatchObject({
      kind: 'found',
      connection: {
        id: payer.id,
        userProfileId: 'uprof_lookup_1',
        connectionId: 'ocon_lookup_1',
        status: 'connected',
        connectedAt: '2026-12-01T10:00:00.000Z',
        createdByUserId: user.id,
        createdByEmail: user.google_user_email,
        owner: {
          kind: 'personal',
          kiloUserId: user.id,
          email: user.google_user_email,
        },
      },
    });
    if (byProfile.kind !== 'found') throw new Error('expected found');
    expect(byProfile.connection.activeGrants.map(g => g.scope)).toEqual([
      { kind: 'personal', kiloUserId: user.id, email: user.google_user_email },
      { kind: 'organization', organizationId: org.id, organizationName: org.name },
    ]);
  });

  it('unlinks a shared payer at Anthropic, retires all grants, deletes the local row, and audits', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const caller = await createSessionCallerForUser(admin.id);
    const { user, org, payer } = await seedSharedPayer({
      userProfileId: 'uprof_unlink_1',
      connectionId: 'ocon_unlink_1',
    });
    mockUnlink.mockResolvedValue({ kind: 'unlinked', revokedConnectionIds: ['ocon_unlink_1'] });

    const res = await caller.admin.claudeBilling.unlink({ userProfileId: 'uprof_unlink_1' });
    expect(res).toEqual({
      userProfileId: 'uprof_unlink_1',
      unlinkResult: 'unlinked',
      revokedConnectionIds: ['ocon_unlink_1'],
      localConnectionRemoved: true,
      retiredGrantCount: 2,
      remoteProfileDeleted: true,
    });

    expect(mockUnlink).toHaveBeenCalledWith('uprof_unlink_1', 15_000);
    expect(mockRetireRemote).toHaveBeenCalledWith(
      { id: payer.id, userProfileId: 'uprof_unlink_1' },
      { unlink: false, timeoutMs: 15_000 }
    );
    await expect(
      caller.admin.claudeBilling.lookup({ identifier: 'uprof_unlink_1' })
    ).resolves.toEqual({ kind: 'not_in_db', userProfileId: 'uprof_unlink_1' });

    const audit = await db
      .select({
        target: admin_action_audit_logs.target_id,
        outcome: admin_action_audit_logs.outcome,
        metadata: admin_action_audit_logs.metadata,
      })
      .from(admin_action_audit_logs)
      .where(
        and(
          eq(admin_action_audit_logs.actor_id, admin.id),
          eq(admin_action_audit_logs.action, 'claude_billing.connection.unlink')
        )
      );
    expect(audit).toEqual([
      {
        target: 'uprof_unlink_1',
        outcome: 'success',
        metadata: expect.objectContaining({
          unlinkResult: 'unlinked',
          revokedConnectionIds: ['ocon_unlink_1'],
          localConnectionRemoved: true,
          retiredGrantCount: 2,
          affectedUserIds: [user.id],
          affectedOrganizationIds: [org.id],
          remoteProfileDeleted: true,
        }),
      },
    ]);
    expect(JSON.stringify(audit[0]?.metadata)).not.toContain(user.google_user_email);
    expect(JSON.stringify(audit[0]?.metadata)).not.toContain(org.name);
  });

  it('unlinks an orphaned uprof_ at Anthropic without deleting the remote profile', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const caller = await createSessionCallerForUser(admin.id);
    mockUnlink.mockResolvedValue({ kind: 'unlinked', revokedConnectionIds: ['ocon_orphan_1'] });

    const res = await caller.admin.claudeBilling.unlink({ userProfileId: 'uprof_orphan_1' });
    expect(res).toEqual({
      userProfileId: 'uprof_orphan_1',
      unlinkResult: 'unlinked',
      revokedConnectionIds: ['ocon_orphan_1'],
      localConnectionRemoved: false,
      retiredGrantCount: 0,
      remoteProfileDeleted: null,
    });
    expect(mockUnlink).toHaveBeenCalledWith('uprof_orphan_1', 15_000);
    expect(mockRetireRemote).not.toHaveBeenCalled();
  });

  it('keeps local rows and grants untouched when Anthropic returns retry or needs_console', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const caller = await createSessionCallerForUser(admin.id);
    const { payer } = await seedSharedPayer({
      userProfileId: 'uprof_fail_1',
      connectionId: 'ocon_fail_1',
    });

    mockUnlink.mockResolvedValueOnce({ kind: 'retry' });
    await expect(
      caller.admin.claudeBilling.unlink({ userProfileId: 'uprof_fail_1' })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });

    mockUnlink.mockResolvedValueOnce({ kind: 'needs_console' });
    await expect(
      caller.admin.claudeBilling.unlink({ userProfileId: 'uprof_fail_1' })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

    const [row] = await db
      .select()
      .from(claude_billing_connections)
      .where(eq(claude_billing_connections.id, payer.id));
    expect(row?.status).toBe(ClaudeBillingConnectionStatus.Connected);
    expect(row?.connection_id).toBe('ocon_fail_1');

    const grants = await db
      .select()
      .from(claude_billing_connection_grants)
      .where(eq(claude_billing_connection_grants.payer_connection_id, payer.id));
    expect(grants).toHaveLength(2);
    expect(grants.every(g => g.removed_at === null)).toBe(true);
    expect(mockRetireRemote).not.toHaveBeenCalled();
  });

  it('refuses unlink when Claude operator credentials are not configured', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const caller = await createSessionCallerForUser(admin.id);
    mockIsOperatorConfigured.mockReturnValue(false);

    await expect(
      caller.admin.claudeBilling.unlink({ userProfileId: 'uprof_no_op' })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(mockUnlink).not.toHaveBeenCalled();
  });

  it('reports deferred remote profile deletion and completes cleanup on retry', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const caller = await createSessionCallerForUser(admin.id);
    const { payer } = await seedSharedPayer({
      userProfileId: 'uprof_defer_1',
      connectionId: 'ocon_defer_1',
    });
    mockUnlink.mockResolvedValueOnce({ kind: 'unlinked', revokedConnectionIds: ['ocon_defer_1'] });
    mockRetireRemote.mockRejectedValueOnce(new Error('temporary_delete_error'));

    const first = await caller.admin.claudeBilling.unlink({ userProfileId: 'uprof_defer_1' });
    expect(first).toEqual({
      userProfileId: 'uprof_defer_1',
      unlinkResult: 'unlinked',
      revokedConnectionIds: ['ocon_defer_1'],
      localConnectionRemoved: true,
      retiredGrantCount: 2,
      remoteProfileDeleted: false,
    });

    const [afterFirst] = await db
      .select()
      .from(claude_billing_connections)
      .where(eq(claude_billing_connections.id, payer.id));
    expect(afterFirst?.status).toBe(ClaudeBillingConnectionStatus.Removed);
    expect(afterFirst?.connection_id).toBeNull();

    mockUnlink.mockResolvedValueOnce({ kind: 'unlinked', revokedConnectionIds: [] });
    const second = await caller.admin.claudeBilling.unlink({ userProfileId: 'uprof_defer_1' });
    expect(second).toEqual({
      userProfileId: 'uprof_defer_1',
      unlinkResult: 'unlinked',
      revokedConnectionIds: [],
      localConnectionRemoved: true,
      retiredGrantCount: 0,
      remoteProfileDeleted: true,
    });

    const remaining = await db
      .select()
      .from(claude_billing_connections)
      .where(eq(claude_billing_connections.id, payer.id));
    expect(remaining).toHaveLength(0);
  });

  it('re-unlinks before deleting when a reconnect lands during the remote unlink', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const caller = await createSessionCallerForUser(admin.id);
    const { payer } = await seedSharedPayer({
      userProfileId: 'uprof_race_1',
      connectionId: 'ocon_race_old',
    });

    mockUnlink
      .mockImplementationOnce(async () => {
        // Simulate an in-flight OAuth callback completing a reconnect while /unlink ran.
        await db
          .update(claude_billing_connections)
          .set({
            connection_id: 'ocon_race_new',
            updated_at: '2026-12-22T12:00:00.000Z',
          })
          .where(eq(claude_billing_connections.id, payer.id));
        return { kind: 'unlinked', revokedConnectionIds: ['ocon_race_old'] };
      })
      .mockResolvedValueOnce({ kind: 'unlinked', revokedConnectionIds: ['ocon_race_new'] });

    const res = await caller.admin.claudeBilling.unlink({ userProfileId: 'uprof_race_1' });
    expect(res).toEqual({
      userProfileId: 'uprof_race_1',
      unlinkResult: 'unlinked',
      revokedConnectionIds: ['ocon_race_old', 'ocon_race_new'],
      localConnectionRemoved: true,
      retiredGrantCount: 2,
      remoteProfileDeleted: true,
    });
    expect(mockUnlink).toHaveBeenCalledTimes(2);
    expect(mockRetireRemote).toHaveBeenCalledTimes(1);
  });

  it('requires a single-use step-up proof bound to the userProfileId being unlinked', async () => {
    await withAdminStepUpEnabled(async () => {
      const admin = await insertTestUser({ is_admin: true });
      const webSessionId = crypto.randomUUID();
      const caller = await createSessionCallerForUser(admin.id, { webSessionId });
      await seedSharedPayer({
        userProfileId: 'uprof_stepup_1',
        connectionId: 'ocon_stepup_1',
      });
      await seedSharedPayer({
        userProfileId: 'uprof_stepup_2',
        connectionId: 'ocon_stepup_2',
      });

      const [credential] = await db
        .insert(passkey_credentials)
        .values({
          kilo_user_id: admin.id,
          credential_id: crypto.randomUUID(),
          public_key: 'unused',
        })
        .returning({ id: passkey_credentials.id });

      await db.insert(session_step_up_proofs).values({
        kilo_user_id: admin.id,
        session_id_hash: hashWebSessionId(webSessionId),
        method: 'webauthn_uv',
        passkey_credential_id: credential.id,
        purpose: 'operation',
        action_binding_hash: hashStepUpBinding('sensitive_write', {
          surface: 'trpc',
          route: 'admin.claudeBilling.unlink',
          method: 'mutation',
          target: { kind: 'none', id: 'uprof_stepup_1' },
        }),
        verified_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 300_000).toISOString(),
      });

      await expect(
        caller.admin.claudeBilling.unlink({ userProfileId: 'uprof_stepup_2' })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });

      await expect(
        caller.admin.claudeBilling.unlink({ userProfileId: 'uprof_stepup_1' })
      ).resolves.toMatchObject({ userProfileId: 'uprof_stepup_1', localConnectionRemoved: true });

      await expect(
        caller.admin.claudeBilling.unlink({ userProfileId: 'uprof_stepup_1' })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });
  });
});
