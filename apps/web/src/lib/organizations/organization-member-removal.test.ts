import { describe, test, expect, afterEach, beforeEach } from '@jest/globals';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import {
  organizations,
  organization_invitations,
  organization_memberships,
  organization_membership_removals,
  organization_group_policy_settings,
  organization_seats_purchases,
  organization_user_limits,
  cli_sessions_v2,
  external_side_effect_outbox,
  shared_cloud_agent_sessions,
  claude_billing_connections,
  uts_web_authority_intents,
  uts_web_authority_outbox,
  uts_web_authority_versions,
  kilocode_users,
  kiloclaw_instances,
} from '@kilocode/db/schema';
import {
  defineTestUserInsert,
  insertTestUser,
} from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { createOrganizationUsage } from '@kilocode/web-shared/tests/helpers/microdollar-usage.helper';
import {
  getUserOrganizationsWithSeats,
  createOrganization,
  addUserToOrganization,
  addSsoUserToOrganization,
  updateUserRoleInOrganization,
  inviteUserToOrganization,
  getOrganizationMembers,
  acceptOrganizationInvite,
  lockOrganizationMembershipMutations,
} from '@kilocode/web-shared/lib/organizations/organizations';
import {
  getBalanceForOrganizationUser,
  ingestOrganizationTokenUsage,
} from '@kilocode/web-shared/lib/organizations/organization-usage';
import {
  OrganizationMembershipRemovalLimitError,
  removeUserFromOrganization,
} from './organization-member-removal';
import { invalidateOrganizationSessionAccess } from '@/lib/session-ingest-client';
import { closeCloudAgentOrgStreams } from '@/lib/cloud-agent-next/cloud-agent-internal-api';
import { withWebAuthorityWriter } from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import type * as WebAuthorityHoldModule from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';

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

jest.mock('@kilocode/web-shared/lib/organizations/organizations', () => {
  const actual = jest.requireActual<
    typeof import('@kilocode/web-shared/lib/organizations/organizations')
  >('@kilocode/web-shared/lib/organizations/organizations');
  return {
    ...actual,
    lockOrganizationMembershipMutations: jest.fn(actual.lockOrganizationMembershipMutations),
  };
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

const authorityEnv = {
  UTS_BROWSER_SESSIONS: 'on',
  UTS_WEB_AUTHORITY_HOLD: 'on',
};
const authoritySubjects: string[] = [];

async function withAuthority<T>(work: () => Promise<T>) {
  const previous = process.env;
  process.env = { ...previous, ...authorityEnv };
  try {
    return await work();
  } finally {
    process.env = previous;
  }
}

function authorityRows(subject: string) {
  return db
    .select({
      stream: uts_web_authority_outbox.stream,
      kind: uts_web_authority_outbox.kind,
      body: uts_web_authority_outbox.body,
    })
    .from(uts_web_authority_outbox)
    .where(eq(uts_web_authority_outbox.subject, subject))
    .orderBy(asc(uts_web_authority_outbox.source_version));
}

async function enrollHeldSubject(subject: string) {
  await db
    .insert(uts_web_authority_versions)
    .values({ stream: 'user', subject, source_version: 40, hold_required: true });
}

async function membershipOf(organizationId: string, userId: string) {
  return db
    .select({ role: organization_memberships.role })
    .from(organization_memberships)
    .where(
      and(
        eq(organization_memberships.organization_id, organizationId),
        eq(organization_memberships.kilo_user_id, userId)
      )
    );
}

function byId(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

async function createChild(name: string, parentId: string, ownerId: string) {
  const child = await createOrganization(name, ownerId);
  await db
    .update(organizations)
    .set({ parent_organization_id: parentId })
    .where(eq(organizations.id, child.id));
  return child;
}

describe('removeUserFromOrganization', () => {
  beforeEach(() => {
    jest.mocked(lockOrganizationMembershipMutations).mockClear();
    jest.mocked(invalidateOrganizationSessionAccess).mockClear();
    jest.mocked(closeCloudAgentOrgStreams).mockClear();
    mockDestroy.mockReset();
    mockDestroy.mockResolvedValue({ ok: true });
  });

  afterEach(async () => {
    const subjects = authoritySubjects.splice(0);
    if (subjects.length > 0) {
      await db
        .delete(uts_web_authority_outbox)
        .where(inArray(uts_web_authority_outbox.subject, subjects));
      await db
        .delete(uts_web_authority_intents)
        .where(inArray(uts_web_authority_intents.subject, subjects));
      await db
        .delete(uts_web_authority_versions)
        .where(inArray(uts_web_authority_versions.subject, subjects));
    }
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(shared_cloud_agent_sessions);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(cli_sessions_v2);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(external_side_effect_outbox);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organization_user_limits);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organization_invitations);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organization_memberships);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organization_membership_removals);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organization_seats_purchases);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(kiloclaw_instances);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organizations);
  });

  test("keeps the organization's Claude link when the person who linked it leaves", async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    const organization = await createOrganization('Claude organization removal', owner.id);
    await addUserToOrganization(organization.id, member.id, 'member');
    await db.insert(claude_billing_connections).values({
      organization_id: organization.id,
      user_profile_id: `uprof_org_${member.id}`,
      connection_id: 'ocon_org',
      status: 'connected',
      connected_at: new Date().toISOString(),
      created_by: member.id,
    });

    await removeUserFromOrganization(organization.id, member.id, owner.id);

    const rows = await db
      .select()
      .from(claude_billing_connections)
      .where(eq(claude_billing_connections.organization_id, organization.id));
    expect(rows).toEqual([
      expect.objectContaining({
        kilo_user_id: null,
        status: 'connected',
        connection_id: 'ocon_org',
        created_by: member.id,
      }),
    ]);
  });

  test("revokes the removed member's public shares in the organization", async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    const organization = await createOrganization('Share revocation', owner.id);
    await addUserToOrganization(organization.id, member.id, 'member');
    const publicId = crypto.randomUUID();
    await db.insert(shared_cloud_agent_sessions).values({
      public_id: publicId,
      kilo_user_id: member.id,
      organization_id: organization.id,
      session_id: `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`,
      cloud_agent_session_id: `workspace_${crypto.randomUUID()}`,
    });

    await removeUserFromOrganization(organization.id, member.id, owner.id);

    const rows = await db
      .select()
      .from(shared_cloud_agent_sessions)
      .where(eq(shared_cloud_agent_sessions.public_id, publicId));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.revoked_at).not.toBeNull();
  });

  test('invalidates the entire session cache when removing a parent organization member', async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    const parent = await createOrganization('Parent Org', owner.id);
    const child = await createOrganization('Child Org', owner.id);
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, child.id));

    await addUserToOrganization(parent.id, member.id, 'member');

    await expect(removeUserFromOrganization(parent.id, member.id)).resolves.toMatchObject({
      rowCount: 1,
    });

    await expect(getUserOrganizationsWithSeats(member.id)).resolves.toEqual([]);
    expect(invalidateOrganizationSessionAccess).toHaveBeenCalledWith(member.id, parent.id, {
      allSessions: true,
    });
  });

  test("destroys the removed member's active org KiloClaw instances and leaves other instances intact", async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    const other = await insertTestUser();
    const organization = await createOrganization('KiloClaw teardown Org', owner.id);
    const otherOrganization = await createOrganization('Other KiloClaw Org', owner.id);
    await addUserToOrganization(organization.id, member.id, 'member');
    await addUserToOrganization(organization.id, other.id, 'member');

    const [orgInstance, personalInstance, otherMemberInstance, otherOrgInstance] = await db
      .insert(kiloclaw_instances)
      .values([
        {
          user_id: member.id,
          sandbox_id: `org-${crypto.randomUUID()}`,
          organization_id: organization.id,
        },
        { user_id: member.id, sandbox_id: `personal-${crypto.randomUUID()}` },
        {
          user_id: other.id,
          sandbox_id: `other-member-${crypto.randomUUID()}`,
          organization_id: organization.id,
        },
        {
          user_id: member.id,
          sandbox_id: `other-org-${crypto.randomUUID()}`,
          organization_id: otherOrganization.id,
        },
      ])
      .returning({ id: kiloclaw_instances.id });

    await removeUserFromOrganization(organization.id, member.id, owner.id);

    const rows = await db
      .select({ id: kiloclaw_instances.id, destroyedAt: kiloclaw_instances.destroyed_at })
      .from(kiloclaw_instances)
      .where(
        inArray(kiloclaw_instances.id, [
          orgInstance.id,
          personalInstance.id,
          otherMemberInstance.id,
          otherOrgInstance.id,
        ])
      );
    const destroyedAt = new Map(rows.map(row => [row.id, row.destroyedAt]));
    expect(destroyedAt.get(orgInstance.id)).not.toBeNull();
    expect(destroyedAt.get(personalInstance.id)).toBeNull();
    expect(destroyedAt.get(otherMemberInstance.id)).toBeNull();
    expect(destroyedAt.get(otherOrgInstance.id)).toBeNull();

    expect(mockDestroy).toHaveBeenCalledTimes(1);
    expect(mockDestroy).toHaveBeenCalledWith(member.id, orgInstance.id, {
      reason: 'org_member_cleanup',
    });
  });

  test('keeps KiloClaw instances soft-deleted when worker teardown fails', async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    const organization = await createOrganization('KiloClaw failure Org', owner.id);
    await addUserToOrganization(organization.id, member.id, 'member');

    const [instance] = await db
      .insert(kiloclaw_instances)
      .values({
        user_id: member.id,
        sandbox_id: `failing-${crypto.randomUUID()}`,
        organization_id: organization.id,
      })
      .returning({ id: kiloclaw_instances.id });

    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    mockDestroy.mockRejectedValueOnce(new Error('worker unavailable'));
    try {
      await expect(
        removeUserFromOrganization(organization.id, member.id, owner.id)
      ).resolves.toMatchObject({ rowCount: 1 });
    } finally {
      errorSpy.mockRestore();
      logSpy.mockRestore();
    }

    const [row] = await db
      .select({ destroyedAt: kiloclaw_instances.destroyed_at })
      .from(kiloclaw_instances)
      .where(eq(kiloclaw_instances.id, instance.id));
    expect(row?.destroyedAt).not.toBeNull();
  });

  test('keeps KiloClaw instance teardown atomic with a caller transaction and retries after rollback', async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    authoritySubjects.push(member.id);
    const organization = await createOrganization('KiloClaw rollback Org', owner.id);
    await addUserToOrganization(organization.id, member.id, 'member');

    const [instance] = await db
      .insert(kiloclaw_instances)
      .values({
        user_id: member.id,
        sandbox_id: `rollback-${crypto.randomUUID()}`,
        organization_id: organization.id,
      })
      .returning({ id: kiloclaw_instances.id });

    await expect(
      withAuthority(() =>
        withWebAuthorityWriter(async tx => {
          const result = await removeUserFromOrganization(organization.id, member.id, owner.id, tx);
          expect(result.destroyedInstances).toEqual([
            expect.objectContaining({ instanceId: instance.id }),
          ]);
          const [inside] = await tx
            .select({ destroyedAt: kiloclaw_instances.destroyed_at })
            .from(kiloclaw_instances)
            .where(eq(kiloclaw_instances.id, instance.id));
          expect(inside?.destroyedAt).not.toBeNull();
          throw new Error('caller aborted');
        })
      )
    ).rejects.toThrow('caller aborted');

    await expect(membershipOf(organization.id, member.id)).resolves.toEqual([{ role: 'member' }]);
    const [afterRollback] = await db
      .select({ destroyedAt: kiloclaw_instances.destroyed_at })
      .from(kiloclaw_instances)
      .where(eq(kiloclaw_instances.id, instance.id));
    expect(afterRollback?.destroyedAt).toBeNull();
    expect(mockDestroy).not.toHaveBeenCalled();

    await withAuthority(() => removeUserFromOrganization(organization.id, member.id, owner.id));

    await expect(membershipOf(organization.id, member.id)).resolves.toEqual([]);
    const [afterRetry] = await db
      .select({ destroyedAt: kiloclaw_instances.destroyed_at })
      .from(kiloclaw_instances)
      .where(eq(kiloclaw_instances.id, instance.id));
    expect(afterRetry?.destroyedAt).not.toBeNull();
    expect(mockDestroy).toHaveBeenCalledWith(member.id, instance.id, {
      reason: 'org_member_cleanup',
    });
  });

  test('revokes inherited child organization instances, shares, and streams when removing a parent admin', async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    authoritySubjects.push(member.id);
    const parent = await createOrganization('Inherited revoke parent', owner.id);
    const childA = await createChild('Inherited child A', parent.id, owner.id);
    const childB = await createChild('Inherited child B', parent.id, owner.id);
    const deletedChild = await createChild('Deleted inherited child', parent.id, owner.id);
    await db
      .update(organizations)
      .set({ deleted_at: sql`now()` })
      .where(eq(organizations.id, deletedChild.id));
    await addUserToOrganization(parent.id, member.id, 'admin');

    const [parentInstance, childAInstance, childBInstance, deletedInstance, personalInstance] =
      await db
        .insert(kiloclaw_instances)
        .values([
          {
            user_id: member.id,
            sandbox_id: `parent-${crypto.randomUUID()}`,
            organization_id: parent.id,
          },
          {
            user_id: member.id,
            sandbox_id: `child-a-${crypto.randomUUID()}`,
            organization_id: childA.id,
          },
          {
            user_id: member.id,
            sandbox_id: `child-b-${crypto.randomUUID()}`,
            organization_id: childB.id,
          },
          {
            user_id: member.id,
            sandbox_id: `deleted-${crypto.randomUUID()}`,
            organization_id: deletedChild.id,
          },
          { user_id: member.id, sandbox_id: `personal-${crypto.randomUUID()}` },
        ])
        .returning({ id: kiloclaw_instances.id });

    const sessionIds = {
      parent: `ses_${crypto.randomUUID()}`,
      childA: `ses_${crypto.randomUUID()}`,
      childB: `ses_${crypto.randomUUID()}`,
      deleted: `ses_${crypto.randomUUID()}`,
    };
    await db.insert(cli_sessions_v2).values([
      {
        session_id: sessionIds.parent,
        kilo_user_id: member.id,
        organization_id: parent.id,
        public_id: crypto.randomUUID(),
      },
      {
        session_id: sessionIds.childA,
        kilo_user_id: member.id,
        organization_id: childA.id,
        public_id: crypto.randomUUID(),
      },
      {
        session_id: sessionIds.childB,
        kilo_user_id: member.id,
        organization_id: childB.id,
        public_id: crypto.randomUUID(),
      },
      {
        session_id: sessionIds.deleted,
        kilo_user_id: member.id,
        organization_id: deletedChild.id,
        public_id: crypto.randomUUID(),
      },
    ]);
    const shareIds = {
      parent: crypto.randomUUID(),
      childA: crypto.randomUUID(),
      childB: crypto.randomUUID(),
      deleted: crypto.randomUUID(),
    };
    await db.insert(shared_cloud_agent_sessions).values([
      {
        public_id: shareIds.parent,
        kilo_user_id: member.id,
        organization_id: parent.id,
        session_id: sessionIds.parent,
        cloud_agent_session_id: `workspace_${crypto.randomUUID()}`,
      },
      {
        public_id: shareIds.childA,
        kilo_user_id: member.id,
        organization_id: childA.id,
        session_id: sessionIds.childA,
        cloud_agent_session_id: `workspace_${crypto.randomUUID()}`,
      },
      {
        public_id: shareIds.childB,
        kilo_user_id: member.id,
        organization_id: childB.id,
        session_id: sessionIds.childB,
        cloud_agent_session_id: `workspace_${crypto.randomUUID()}`,
      },
      {
        public_id: shareIds.deleted,
        kilo_user_id: member.id,
        organization_id: deletedChild.id,
        session_id: sessionIds.deleted,
        cloud_agent_session_id: `workspace_${crypto.randomUUID()}`,
      },
    ]);

    await withAuthority(() => removeUserFromOrganization(parent.id, member.id, owner.id));

    const instanceRows = await db
      .select({ id: kiloclaw_instances.id, destroyedAt: kiloclaw_instances.destroyed_at })
      .from(kiloclaw_instances)
      .where(
        inArray(kiloclaw_instances.id, [
          parentInstance.id,
          childAInstance.id,
          childBInstance.id,
          deletedInstance.id,
          personalInstance.id,
        ])
      );
    const destroyedAt = new Map(instanceRows.map(row => [row.id, row.destroyedAt]));
    expect(destroyedAt.get(parentInstance.id)).not.toBeNull();
    expect(destroyedAt.get(childAInstance.id)).not.toBeNull();
    expect(destroyedAt.get(childBInstance.id)).not.toBeNull();
    expect(destroyedAt.get(deletedInstance.id)).toBeNull();
    expect(destroyedAt.get(personalInstance.id)).toBeNull();
    expect(mockDestroy).toHaveBeenCalledTimes(3);
    for (const instanceId of [parentInstance.id, childAInstance.id, childBInstance.id]) {
      expect(mockDestroy).toHaveBeenCalledWith(member.id, instanceId, {
        reason: 'org_member_cleanup',
      });
    }

    const sessions = await db
      .select({ sessionId: cli_sessions_v2.session_id, publicId: cli_sessions_v2.public_id })
      .from(cli_sessions_v2)
      .where(eq(cli_sessions_v2.kilo_user_id, member.id));
    const publicIdBySession = new Map(sessions.map(row => [row.sessionId, row.publicId]));
    expect(publicIdBySession.get(sessionIds.parent)).toBeNull();
    expect(publicIdBySession.get(sessionIds.childA)).toBeNull();
    expect(publicIdBySession.get(sessionIds.childB)).toBeNull();
    expect(publicIdBySession.get(sessionIds.deleted)).not.toBeNull();

    const shares = await db
      .select({
        publicId: shared_cloud_agent_sessions.public_id,
        revokedAt: shared_cloud_agent_sessions.revoked_at,
      })
      .from(shared_cloud_agent_sessions)
      .where(eq(shared_cloud_agent_sessions.kilo_user_id, member.id));
    const revokedAtByShare = new Map(shares.map(row => [row.publicId, row.revokedAt]));
    expect(revokedAtByShare.get(shareIds.parent)).not.toBeNull();
    expect(revokedAtByShare.get(shareIds.childA)).not.toBeNull();
    expect(revokedAtByShare.get(shareIds.childB)).not.toBeNull();
    expect(revokedAtByShare.get(shareIds.deleted)).toBeNull();

    const revokedChildIds = [childA.id, childB.id].sort(byId);
    expect(closeCloudAgentOrgStreams).toHaveBeenCalledWith(member.id, parent.id);
    for (const childId of revokedChildIds) {
      expect(closeCloudAgentOrgStreams).toHaveBeenCalledWith(member.id, childId);
    }
    expect(closeCloudAgentOrgStreams).not.toHaveBeenCalledWith(member.id, deletedChild.id);
    expect(invalidateOrganizationSessionAccess).toHaveBeenCalledWith(member.id, parent.id, {
      allSessions: true,
    });

    const affectedIds = [parent.id, childA.id, childB.id].sort(byId);
    await expect(authorityRows(member.id)).resolves.toEqual(
      affectedIds.map(orgId => ({
        stream: 'user',
        kind: 'membership-removed',
        body: {
          actor: `user:${owner.id}`,
          org_id: orgId,
          change: 'removed',
          notify: [owner.id],
        },
      }))
    );
  });

  test('keeps a retained child membership and records a demotion when a managing parent role is removed', async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    authoritySubjects.push(member.id);
    const parent = await createOrganization('Demotion parent', owner.id);
    const retainedChild = await createChild('Retained child', parent.id, owner.id);
    const retainedManagerChild = await createChild('Retained manager child', parent.id, owner.id);
    await addUserToOrganization(parent.id, member.id, 'admin');
    await addUserToOrganization(retainedChild.id, member.id, 'member');
    await addUserToOrganization(retainedManagerChild.id, member.id, 'admin');

    const [childInstance] = await db
      .insert(kiloclaw_instances)
      .values({
        user_id: member.id,
        sandbox_id: `retained-${crypto.randomUUID()}`,
        organization_id: retainedChild.id,
      })
      .returning({ id: kiloclaw_instances.id });
    const sessionId = `ses_${crypto.randomUUID()}`;
    const publicId = crypto.randomUUID();
    await db.insert(cli_sessions_v2).values({
      session_id: sessionId,
      kilo_user_id: member.id,
      organization_id: retainedChild.id,
      public_id: publicId,
    });
    const shareId = crypto.randomUUID();
    await db.insert(shared_cloud_agent_sessions).values({
      public_id: shareId,
      kilo_user_id: member.id,
      organization_id: retainedChild.id,
      session_id: sessionId,
      cloud_agent_session_id: `workspace_${crypto.randomUUID()}`,
    });

    await withAuthority(() =>
      removeUserFromOrganization(parent.id, member.id, owner.id, undefined, false, {
        cascadeDirectChildMemberships: false,
      })
    );

    await expect(membershipOf(retainedChild.id, member.id)).resolves.toEqual([{ role: 'member' }]);
    const [instance] = await db
      .select({ destroyedAt: kiloclaw_instances.destroyed_at })
      .from(kiloclaw_instances)
      .where(eq(kiloclaw_instances.id, childInstance.id));
    expect(instance?.destroyedAt).toBeNull();
    const [session] = await db
      .select({ publicId: cli_sessions_v2.public_id })
      .from(cli_sessions_v2)
      .where(eq(cli_sessions_v2.session_id, sessionId));
    expect(session?.publicId).toBe(publicId);
    const [share] = await db
      .select({ revokedAt: shared_cloud_agent_sessions.revoked_at })
      .from(shared_cloud_agent_sessions)
      .where(eq(shared_cloud_agent_sessions.public_id, shareId));
    expect(share?.revokedAt).toBeNull();
    expect(mockDestroy).not.toHaveBeenCalled();
    expect(closeCloudAgentOrgStreams).not.toHaveBeenCalledWith(member.id, retainedChild.id);
    await expect(authorityRows(member.id)).resolves.toEqual(
      [
        { id: parent.id, change: 'removed' },
        { id: retainedChild.id, change: 'demoted' },
      ]
        .sort((a, b) => byId(a.id, b.id))
        .map(({ id, change }) => ({
          stream: 'user',
          kind: 'membership-removed',
          body: {
            actor: `user:${owner.id}`,
            org_id: id,
            change,
            notify: [owner.id],
          },
        }))
    );
  });

  test('cascades parent membership removal to live direct child memberships, resources, invitations, and authority events', async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    authoritySubjects.push(member.id);
    const parent = await createOrganization('Cascade parent', owner.id);
    const childA = await createChild('Cascade child A', parent.id, owner.id);
    const childB = await createChild('Cascade child B', parent.id, owner.id);
    const deletedChild = await createChild('Cascade deleted child', parent.id, owner.id);
    await addUserToOrganization(parent.id, member.id, 'member');
    const childInvitation = await inviteUserToOrganization(
      childA.id,
      owner.id,
      member.google_user_email,
      'member'
    );
    await db.insert(external_side_effect_outbox).values({
      operation: 'send_org_invite_email',
      invitation_id: childInvitation.id,
      payload: {
        invitationId: childInvitation.id,
        to: member.google_user_email,
        organizationName: childA.name,
        inviterName: 'Test User',
        acceptInviteUrl: `https://app.kilo.ai/invite/${childInvitation.token}`,
      },
    });
    await addUserToOrganization(childA.id, member.id, 'admin');
    await addUserToOrganization(childB.id, member.id, 'member');
    await addUserToOrganization(deletedChild.id, member.id, 'member');
    await db
      .update(organizations)
      .set({ deleted_at: sql`now()` })
      .where(eq(organizations.id, deletedChild.id));

    const [childAInstance, childBInstance, deletedChildInstance] = await db
      .insert(kiloclaw_instances)
      .values([
        {
          user_id: member.id,
          sandbox_id: `cascade-a-${crypto.randomUUID()}`,
          organization_id: childA.id,
        },
        {
          user_id: member.id,
          sandbox_id: `cascade-b-${crypto.randomUUID()}`,
          organization_id: childB.id,
        },
        {
          user_id: member.id,
          sandbox_id: `cascade-deleted-${crypto.randomUUID()}`,
          organization_id: deletedChild.id,
        },
      ])
      .returning({ id: kiloclaw_instances.id });

    const sessionIds = {
      childA: `ses_${crypto.randomUUID()}`,
      deleted: `ses_${crypto.randomUUID()}`,
    };
    await db.insert(cli_sessions_v2).values([
      {
        session_id: sessionIds.childA,
        kilo_user_id: member.id,
        organization_id: childA.id,
        public_id: crypto.randomUUID(),
      },
      {
        session_id: sessionIds.deleted,
        kilo_user_id: member.id,
        organization_id: deletedChild.id,
        public_id: crypto.randomUUID(),
      },
    ]);
    const shareIds = { childA: crypto.randomUUID(), deleted: crypto.randomUUID() };
    await db.insert(shared_cloud_agent_sessions).values([
      {
        public_id: shareIds.childA,
        kilo_user_id: member.id,
        organization_id: childA.id,
        session_id: sessionIds.childA,
        cloud_agent_session_id: `workspace_${crypto.randomUUID()}`,
      },
      {
        public_id: shareIds.deleted,
        kilo_user_id: member.id,
        organization_id: deletedChild.id,
        session_id: sessionIds.deleted,
        cloud_agent_session_id: `workspace_${crypto.randomUUID()}`,
      },
    ]);

    const [policyBefore] = await db
      .select({ revision: organization_group_policy_settings.policy_revision })
      .from(organization_group_policy_settings)
      .where(eq(organization_group_policy_settings.organization_id, childA.id));

    await withAuthority(() => removeUserFromOrganization(parent.id, member.id, owner.id));

    await expect(membershipOf(parent.id, member.id)).resolves.toEqual([]);
    await expect(membershipOf(childA.id, member.id)).resolves.toEqual([]);
    await expect(membershipOf(childB.id, member.id)).resolves.toEqual([]);
    await expect(membershipOf(deletedChild.id, member.id)).resolves.toEqual([{ role: 'member' }]);

    const tombstones = await db
      .select({
        organizationId: organization_membership_removals.organization_id,
        previousRole: organization_membership_removals.previous_role,
      })
      .from(organization_membership_removals)
      .where(
        and(
          eq(organization_membership_removals.kilo_user_id, member.id),
          inArray(organization_membership_removals.organization_id, [
            parent.id,
            childA.id,
            childB.id,
            deletedChild.id,
          ])
        )
      );
    expect(tombstones).toEqual(
      expect.arrayContaining([
        { organizationId: parent.id, previousRole: 'member' },
        { organizationId: childA.id, previousRole: 'admin' },
        { organizationId: childB.id, previousRole: 'member' },
      ])
    );
    expect(tombstones).toHaveLength(3);

    const [policyAfter] = await db
      .select({ revision: organization_group_policy_settings.policy_revision })
      .from(organization_group_policy_settings)
      .where(eq(organization_group_policy_settings.organization_id, childA.id));
    expect(policyAfter?.revision).toBe((policyBefore?.revision ?? 0) + 1);

    const invitations = await db
      .select({ id: organization_invitations.id })
      .from(organization_invitations)
      .where(eq(organization_invitations.id, childInvitation.id));
    expect(invitations).toEqual([]);
    const [outboxRow] = await db
      .select({
        status: external_side_effect_outbox.status,
        lastError: external_side_effect_outbox.last_error,
      })
      .from(external_side_effect_outbox)
      .where(eq(external_side_effect_outbox.invitation_id, childInvitation.id));
    expect(outboxRow).toEqual({ status: 'failed', lastError: 'revoked' });

    const instances = await db
      .select({ id: kiloclaw_instances.id, destroyedAt: kiloclaw_instances.destroyed_at })
      .from(kiloclaw_instances)
      .where(
        inArray(kiloclaw_instances.id, [
          childAInstance.id,
          childBInstance.id,
          deletedChildInstance.id,
        ])
      );
    const destroyedAt = new Map(instances.map(row => [row.id, row.destroyedAt]));
    expect(destroyedAt.get(childAInstance.id)).not.toBeNull();
    expect(destroyedAt.get(childBInstance.id)).not.toBeNull();
    expect(destroyedAt.get(deletedChildInstance.id)).toBeNull();

    const sessions = await db
      .select({ sessionId: cli_sessions_v2.session_id, publicId: cli_sessions_v2.public_id })
      .from(cli_sessions_v2)
      .where(eq(cli_sessions_v2.kilo_user_id, member.id));
    const publicIdBySession = new Map(sessions.map(row => [row.sessionId, row.publicId]));
    expect(publicIdBySession.get(sessionIds.childA)).toBeNull();
    expect(publicIdBySession.get(sessionIds.deleted)).not.toBeNull();

    const shares = await db
      .select({
        publicId: shared_cloud_agent_sessions.public_id,
        revokedAt: shared_cloud_agent_sessions.revoked_at,
      })
      .from(shared_cloud_agent_sessions)
      .where(eq(shared_cloud_agent_sessions.kilo_user_id, member.id));
    const revokedAtByShare = new Map(shares.map(row => [row.publicId, row.revokedAt]));
    expect(revokedAtByShare.get(shareIds.childA)).not.toBeNull();
    expect(revokedAtByShare.get(shareIds.deleted)).toBeNull();

    expect(closeCloudAgentOrgStreams).toHaveBeenCalledWith(member.id, parent.id);
    expect(closeCloudAgentOrgStreams).toHaveBeenCalledWith(member.id, childA.id);
    expect(closeCloudAgentOrgStreams).toHaveBeenCalledWith(member.id, childB.id);
    expect(closeCloudAgentOrgStreams).not.toHaveBeenCalledWith(member.id, deletedChild.id);

    const affectedIds = [parent.id, childA.id, childB.id].sort(byId);
    await expect(authorityRows(member.id)).resolves.toEqual(
      affectedIds.map(orgId => ({
        stream: 'user',
        kind: 'membership-removed',
        body: {
          actor: `user:${owner.id}`,
          org_id: orgId,
          change: 'removed',
          notify: [owner.id],
        },
      }))
    );
  });

  test('locks a lower-id live direct child before its membership appears between planning and writing', async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    authoritySubjects.push(member.id);
    const parent = await createOrganization('Lower-id lock parent', owner.id);
    const lowerChildId = '00000000-0000-4000-8000-000000000001';
    expect(byId(lowerChildId, parent.id)).toBe(-1);
    await db.insert(organizations).values({
      id: lowerChildId,
      name: 'Lower-id lock child',
      parent_organization_id: parent.id,
    });
    await addUserToOrganization(parent.id, member.id, 'member');

    const actualLock = jest.requireActual<
      typeof import('@kilocode/web-shared/lib/organizations/organizations')
    >('@kilocode/web-shared/lib/organizations/organizations').lockOrganizationMembershipMutations;
    const lockedCalls: string[][] = [];
    jest
      .mocked(lockOrganizationMembershipMutations)
      .mockImplementationOnce(async (tx, ids, uid) => {
        lockedCalls.push([...ids]);
        await actualLock(tx, ids, uid);
        await db.insert(organization_memberships).values({
          organization_id: lowerChildId,
          kilo_user_id: member.id,
          role: 'member',
        });
      });

    await withAuthority(() => removeUserFromOrganization(parent.id, member.id, owner.id));

    expect(lockedCalls).toEqual([[lowerChildId, parent.id]]);
    await expect(membershipOf(parent.id, member.id)).resolves.toEqual([]);
    await expect(membershipOf(lowerChildId, member.id)).resolves.toEqual([]);
    const tombstones = await db
      .select({
        organizationId: organization_membership_removals.organization_id,
        previousRole: organization_membership_removals.previous_role,
      })
      .from(organization_membership_removals)
      .where(eq(organization_membership_removals.kilo_user_id, member.id));
    expect(tombstones).toEqual(
      expect.arrayContaining([
        { organizationId: parent.id, previousRole: 'member' },
        { organizationId: lowerChildId, previousRole: 'member' },
      ])
    );
  });

  test('does not revoke inherited child resources when removing a plain parent member', async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    authoritySubjects.push(member.id);
    const parent = await createOrganization('Plain parent member', owner.id);
    const child = await createChild('Plain parent child', parent.id, owner.id);
    await addUserToOrganization(parent.id, member.id, 'member');

    const [childInstance] = await db
      .insert(kiloclaw_instances)
      .values({
        user_id: member.id,
        sandbox_id: `plain-child-${crypto.randomUUID()}`,
        organization_id: child.id,
      })
      .returning({ id: kiloclaw_instances.id });
    const sessionId = `ses_${crypto.randomUUID()}`;
    const publicId = crypto.randomUUID();
    await db.insert(cli_sessions_v2).values({
      session_id: sessionId,
      kilo_user_id: member.id,
      organization_id: child.id,
      public_id: publicId,
    });
    const shareId = crypto.randomUUID();
    await db.insert(shared_cloud_agent_sessions).values({
      public_id: shareId,
      kilo_user_id: member.id,
      organization_id: child.id,
      session_id: sessionId,
      cloud_agent_session_id: `workspace_${crypto.randomUUID()}`,
    });

    await withAuthority(() => removeUserFromOrganization(parent.id, member.id, owner.id));

    const [instance] = await db
      .select({ destroyedAt: kiloclaw_instances.destroyed_at })
      .from(kiloclaw_instances)
      .where(eq(kiloclaw_instances.id, childInstance.id));
    expect(instance?.destroyedAt).toBeNull();
    const [session] = await db
      .select({ publicId: cli_sessions_v2.public_id })
      .from(cli_sessions_v2)
      .where(eq(cli_sessions_v2.session_id, sessionId));
    expect(session?.publicId).toBe(publicId);
    const [share] = await db
      .select({ revokedAt: shared_cloud_agent_sessions.revoked_at })
      .from(shared_cloud_agent_sessions)
      .where(eq(shared_cloud_agent_sessions.public_id, shareId));
    expect(share?.revokedAt).toBeNull();
    expect(closeCloudAgentOrgStreams).not.toHaveBeenCalledWith(member.id, child.id);
    await expect(authorityRows(member.id)).resolves.toEqual([
      {
        stream: 'user',
        kind: 'membership-removed',
        body: {
          actor: `user:${owner.id}`,
          org_id: parent.id,
          change: 'removed',
          notify: [owner.id],
        },
      },
    ]);
  });

  test('closes remaining inherited child streams when one org stream close fails', async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    const parent = await createOrganization('Stream failure parent', owner.id);
    const childA = await createChild('Stream failure child A', parent.id, owner.id);
    const childB = await createChild('Stream failure child B', parent.id, owner.id);
    await addUserToOrganization(parent.id, member.id, 'admin');
    const sortedChildIds = [childA.id, childB.id].sort(byId);
    jest
      .mocked(closeCloudAgentOrgStreams)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('child stream close unavailable'));

    await expect(removeUserFromOrganization(parent.id, member.id, owner.id)).resolves.toMatchObject(
      { rowCount: 1 }
    );

    expect(closeCloudAgentOrgStreams).toHaveBeenCalledWith(member.id, parent.id);
    expect(closeCloudAgentOrgStreams).toHaveBeenCalledWith(member.id, sortedChildIds[0]);
    expect(closeCloudAgentOrgStreams).toHaveBeenCalledWith(member.id, sortedChildIds[1]);
  });

  test('plans and applies inherited child membership events in deterministic order under a hold', async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    authoritySubjects.push(member.id);
    const parent = await createOrganization('Held inherited parent', owner.id);
    const childA = await createChild('Held inherited child A', parent.id, owner.id);
    const childB = await createChild('Held inherited child B', parent.id, owner.id);
    const retainedChild = await createChild('Held retained child', parent.id, owner.id);
    await addUserToOrganization(parent.id, member.id, 'admin');
    await addUserToOrganization(retainedChild.id, member.id, 'member');
    await enrollHeldSubject(member.id);

    const [childInstance] = await db
      .insert(kiloclaw_instances)
      .values({
        user_id: member.id,
        sandbox_id: `held-inherited-${crypto.randomUUID()}`,
        organization_id: childA.id,
      })
      .returning({ id: kiloclaw_instances.id });

    await withAuthority(() =>
      removeUserFromOrganization(parent.id, member.id, owner.id, undefined, false, {
        cascadeDirectChildMemberships: false,
      })
    );

    expect(mockDestroy).toHaveBeenCalledWith(member.id, childInstance.id, {
      reason: 'org_member_cleanup',
    });
    await expect(membershipOf(retainedChild.id, member.id)).resolves.toEqual([{ role: 'member' }]);
    await expect(authorityRows(member.id)).resolves.toEqual([]);
    const [version] = await db
      .select({ source_version: uts_web_authority_versions.source_version })
      .from(uts_web_authority_versions)
      .where(eq(uts_web_authority_versions.subject, member.id));
    expect(version?.source_version).toBe(44);
    const [intent] = await db
      .select({
        phase: uts_web_authority_intents.phase,
        request: uts_web_authority_intents.request,
      })
      .from(uts_web_authority_intents)
      .where(eq(uts_web_authority_intents.subject, member.id));
    expect(intent?.phase).toBe('committed');
    const removals = [
      { id: parent.id, change: 'removed' },
      { id: childA.id, change: 'removed' },
      { id: childB.id, change: 'removed' },
      { id: retainedChild.id, change: 'demoted' },
    ].sort((a, b) => byId(a.id, b.id));
    expect(intent?.request).toMatchObject({
      subject: member.id,
      predecessor_version: 40,
      effects: removals.map((removal, index) => ({
        kind: 'membership-removed',
        body: {
          actor: `user:${owner.id}`,
          org_id: removal.id,
          change: removal.change,
          notify: [owner.id],
          subject: member.id,
          source_version: 41 + index,
        },
      })),
    });
  });

  test('held plan and apply both exclude supplied child organizations', async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    authoritySubjects.push(member.id);
    const parent = await createOrganization('Held exclusion parent', owner.id);
    const excludedChild = await createChild('Held excluded child', parent.id, owner.id);
    const revokedChild = await createChild('Held revoked child', parent.id, owner.id);
    await addUserToOrganization(parent.id, member.id, 'admin');
    await enrollHeldSubject(member.id);

    await expect(
      withAuthority(() =>
        removeUserFromOrganization(parent.id, member.id, owner.id, undefined, false, {
          excludeChildOrganizationIds: [excludedChild.id],
        })
      )
    ).resolves.toMatchObject({ rowCount: 1 });

    await expect(membershipOf(parent.id, member.id)).resolves.toEqual([]);
    const [intent] = await db
      .select({
        phase: uts_web_authority_intents.phase,
        request: uts_web_authority_intents.request,
      })
      .from(uts_web_authority_intents)
      .where(eq(uts_web_authority_intents.subject, member.id));
    expect(intent?.phase).toBe('committed');
    const affectedOrganizationIds = [parent.id, revokedChild.id].sort(byId);
    expect(intent?.request).toMatchObject({
      subject: member.id,
      predecessor_version: 40,
      effects: affectedOrganizationIds.map((organizationId, index) => ({
        kind: 'membership-removed',
        body: {
          actor: `user:${owner.id}`,
          org_id: organizationId,
          change: 'removed',
          notify: [owner.id],
          subject: member.id,
          source_version: 41 + index,
        },
      })),
    });
  });

  test('rejects a held removal when inherited children exceed the effect chunk size', async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    authoritySubjects.push(member.id);
    const parent = await createOrganization('Held limit parent', owner.id);
    const children = await db
      .insert(organizations)
      .values(
        Array.from({ length: 64 }, (_, index) => ({
          name: `Held limit child ${index}`,
          parent_organization_id: parent.id,
        }))
      )
      .returning({ id: organizations.id });
    expect(children).toHaveLength(64);
    await addUserToOrganization(parent.id, member.id, 'admin');
    await enrollHeldSubject(member.id);

    await expect(
      withAuthority(() => removeUserFromOrganization(parent.id, member.id, owner.id))
    ).rejects.toBeInstanceOf(OrganizationMembershipRemovalLimitError);

    await expect(membershipOf(parent.id, member.id)).resolves.toEqual([{ role: 'admin' }]);
    await expect(authorityRows(member.id)).resolves.toEqual([]);
    await expect(
      db
        .select({ id: uts_web_authority_intents.intent_id })
        .from(uts_web_authority_intents)
        .where(eq(uts_web_authority_intents.subject, member.id))
    ).resolves.toEqual([]);
  });

  describe('membership-removed authority event', () => {
    test('membership-removed: enqueues the exact removed event and invalidates session access', async () => {
      const owner = await insertTestUser();
      const member = await insertTestUser();
      authoritySubjects.push(member.id, owner.id);
      const organization = await createOrganization('Removal authority Org', owner.id);
      await addUserToOrganization(organization.id, member.id, 'member');

      await expect(
        withAuthority(() => removeUserFromOrganization(organization.id, member.id, owner.id))
      ).resolves.toEqual({ rowCount: 1, effects: [], destroyedInstances: [] });

      expect(invalidateOrganizationSessionAccess).toHaveBeenCalledWith(member.id, organization.id, {
        allSessions: true,
      });
      await expect(authorityRows(member.id)).resolves.toEqual([
        {
          stream: 'user',
          kind: 'membership-removed',
          body: {
            actor: `user:${owner.id}`,
            org_id: organization.id,
            change: 'removed',
            notify: [owner.id],
          },
        },
      ]);
      await expect(authorityRows(owner.id)).resolves.toEqual([]);
      await expect(
        db
          .select({ role: organization_membership_removals.previous_role })
          .from(organization_membership_removals)
          .where(eq(organization_membership_removals.kilo_user_id, member.id))
      ).resolves.toEqual([{ role: 'member' }]);
    });

    test('membership-removed: notifies only eligible owners and admins, at most 64', async () => {
      const prefix = `notify-${crypto.randomUUID()}`;
      // Excluded accounts sort before every eligible one, so including any would shift the list.
      const excluded = {
        subject: `${prefix}-a-subject`,
        blocked: `${prefix}-a-blocked`,
        bot: `${prefix}-a-bot`,
        member: `${prefix}-a-member`,
        billing: `${prefix}-a-billing`,
        elsewhere: `${prefix}-a-elsewhere`,
      };
      const eligible = Array.from(
        { length: 70 },
        (_, index) => `${prefix}-e-${String(index).padStart(3, '0')}`
      );
      await db.insert(kilocode_users).values([
        ...eligible.map(id => defineTestUserInsert({ id })),
        defineTestUserInsert({ id: excluded.subject }),
        defineTestUserInsert({
          id: excluded.blocked,
          blocked_at: new Date().toISOString(),
          blocked_reason: 'fixture',
        }),
        defineTestUserInsert({ id: excluded.bot, is_bot: true }),
        defineTestUserInsert({ id: excluded.member }),
        defineTestUserInsert({ id: excluded.billing }),
        defineTestUserInsert({ id: excluded.elsewhere }),
      ]);
      authoritySubjects.push(excluded.subject);
      const [creator, ...managers] = eligible;
      const organization = await createOrganization('Notify cap Org', creator);
      await createOrganization('Unrelated Org', excluded.elsewhere);
      await db.insert(organization_memberships).values([
        ...managers.map((id, index) => ({
          organization_id: organization.id,
          kilo_user_id: id,
          role: index % 2 === 0 ? ('admin' as const) : ('owner' as const),
        })),
        { organization_id: organization.id, kilo_user_id: excluded.subject, role: 'admin' },
        { organization_id: organization.id, kilo_user_id: excluded.blocked, role: 'admin' },
        { organization_id: organization.id, kilo_user_id: excluded.bot, role: 'owner' },
        { organization_id: organization.id, kilo_user_id: excluded.member, role: 'member' },
        {
          organization_id: organization.id,
          kilo_user_id: excluded.billing,
          role: 'billing_manager',
        },
      ]);

      await withAuthority(() =>
        removeUserFromOrganization(organization.id, excluded.subject, creator)
      );

      await expect(authorityRows(excluded.subject)).resolves.toEqual([
        {
          stream: 'user',
          kind: 'membership-removed',
          body: {
            actor: `user:${creator}`,
            org_id: organization.id,
            change: 'removed',
            notify: eligible.slice(0, 64),
          },
        },
      ]);
    });

    test('membership-removed: an organization with no eligible manager still records the event', async () => {
      const owner = await insertTestUser();
      authoritySubjects.push(owner.id);
      const organization = await createOrganization('Sole owner Org', owner.id);

      await withAuthority(() => removeUserFromOrganization(organization.id, owner.id));

      await expect(authorityRows(owner.id)).resolves.toEqual([
        {
          stream: 'user',
          kind: 'membership-removed',
          body: {
            actor: 'system:organization-membership',
            org_id: organization.id,
            change: 'removed',
            notify: [],
          },
        },
      ]);
    });

    test('membership-removed: an aborted caller transaction rolls back the removal and the event', async () => {
      const owner = await insertTestUser();
      const member = await insertTestUser();
      authoritySubjects.push(member.id);
      const organization = await createOrganization('Rollback Org', owner.id);
      await addUserToOrganization(organization.id, member.id, 'member');

      await expect(
        withAuthority(() =>
          withWebAuthorityWriter(async tx => {
            await removeUserFromOrganization(organization.id, member.id, owner.id, tx);
            const inside = await tx
              .select({ kind: uts_web_authority_outbox.kind })
              .from(uts_web_authority_outbox)
              .where(eq(uts_web_authority_outbox.subject, member.id));
            expect(inside).toEqual([{ kind: 'membership-removed' }]);
            throw new Error('caller aborted');
          })
        )
      ).rejects.toThrow('caller aborted');

      await expect(membershipOf(organization.id, member.id)).resolves.toEqual([{ role: 'member' }]);
      await expect(authorityRows(member.id)).resolves.toEqual([]);
      expect(invalidateOrganizationSessionAccess).not.toHaveBeenCalled();
    });

    test('membership-removed: a replayed removal records no second event', async () => {
      const owner = await insertTestUser();
      const member = await insertTestUser();
      authoritySubjects.push(member.id);
      const organization = await createOrganization('Replay Org', owner.id);
      await addUserToOrganization(organization.id, member.id, 'member');

      const first = await withAuthority(() =>
        removeUserFromOrganization(organization.id, member.id, owner.id)
      );
      const replay = await withAuthority(() =>
        removeUserFromOrganization(organization.id, member.id, owner.id)
      );

      expect(first.rowCount).toBe(1);
      expect(replay).toEqual({ rowCount: 0, effects: [], destroyedInstances: [] });
      await expect(authorityRows(member.id)).resolves.toEqual([
        expect.objectContaining({ kind: 'membership-removed' }),
      ]);
    });

    test('membership-removed: an enrolled subject commits the removal under a prepared hold', async () => {
      const owner = await insertTestUser();
      const member = await insertTestUser();
      authoritySubjects.push(member.id);
      const organization = await createOrganization('Held removal Org', owner.id);
      await addUserToOrganization(organization.id, member.id, 'admin');
      await enrollHeldSubject(member.id);

      await expect(
        withAuthority(() => removeUserFromOrganization(organization.id, member.id, owner.id))
      ).resolves.toMatchObject({ rowCount: 1 });

      await expect(membershipOf(organization.id, member.id)).resolves.toEqual([]);
      expect(invalidateOrganizationSessionAccess).toHaveBeenCalledWith(member.id, organization.id, {
        allSessions: true,
      });
      // The hold, not the outbox, carries an enrolled subject's effect.
      await expect(authorityRows(member.id)).resolves.toEqual([]);
      const [version] = await db
        .select({ source_version: uts_web_authority_versions.source_version })
        .from(uts_web_authority_versions)
        .where(eq(uts_web_authority_versions.subject, member.id));
      expect(version?.source_version).toBe(41);
      const [intent] = await db
        .select({
          phase: uts_web_authority_intents.phase,
          request: uts_web_authority_intents.request,
        })
        .from(uts_web_authority_intents)
        .where(eq(uts_web_authority_intents.subject, member.id));
      expect(intent?.phase).toBe('committed');
      expect(intent?.request).toMatchObject({
        subject: member.id,
        predecessor_version: 40,
        effects: [
          {
            kind: 'membership-removed',
            body: {
              actor: `user:${owner.id}`,
              org_id: organization.id,
              change: 'removed',
              notify: [owner.id],
              subject: member.id,
              source_version: 41,
            },
          },
        ],
      });
    });

    test('membership-removed: an enrolled subject never loses its membership without a hold', async () => {
      const owner = await insertTestUser();
      const member = await insertTestUser();
      authoritySubjects.push(member.id);
      const organization = await createOrganization('Unheld enrolled Org', owner.id);
      await addUserToOrganization(organization.id, member.id, 'member');
      await enrollHeldSubject(member.id);

      await expect(
        withAuthority(() =>
          withWebAuthorityWriter(tx =>
            removeUserFromOrganization(organization.id, member.id, owner.id, tx)
          )
        )
      ).rejects.toThrow('Enrolled authority mutation has no prepared hold');

      await expect(membershipOf(organization.id, member.id)).resolves.toEqual([{ role: 'member' }]);
      await expect(authorityRows(member.id)).resolves.toEqual([]);
    });
  });

  test('should handle removing non-existent membership gracefully', async () => {
    const owner = await insertTestUser();
    const nonMember = await insertTestUser();
    const organization = await createOrganization('Test Org', owner.id);

    const result = await removeUserFromOrganization(organization.id, nonMember.id);

    expect(result).toBeDefined();
    expect(invalidateOrganizationSessionAccess).not.toHaveBeenCalled();
  });

  test('should complete removal when session access invalidation fails', async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    const organization = await createOrganization('Test Org', owner.id);
    await addUserToOrganization(organization.id, member.id, 'member');
    jest
      .mocked(invalidateOrganizationSessionAccess)
      .mockRejectedValueOnce(new Error('invalidation unavailable'));

    await expect(removeUserFromOrganization(organization.id, member.id)).resolves.toBeDefined();

    const memberOrgs = await getUserOrganizationsWithSeats(member.id);
    expect(memberOrgs).toHaveLength(0);
    expect(invalidateOrganizationSessionAccess).toHaveBeenCalledWith(member.id, organization.id, {
      allSessions: true,
    });
  });

  test('closes Cloud Agent org streams when a member is removed', async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    const organization = await createOrganization('Test Org', owner.id);
    await addUserToOrganization(organization.id, member.id, 'member');

    await removeUserFromOrganization(organization.id, member.id);

    expect(closeCloudAgentOrgStreams).toHaveBeenCalledWith(member.id, organization.id);
  });

  test('does not close Cloud Agent org streams when no membership was removed', async () => {
    const owner = await insertTestUser();
    const nonMember = await insertTestUser();
    const organization = await createOrganization('Test Org', owner.id);

    await removeUserFromOrganization(organization.id, nonMember.id);

    expect(closeCloudAgentOrgStreams).not.toHaveBeenCalled();
  });

  test('completes removal when Cloud Agent stream close fails', async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    const organization = await createOrganization('Test Org', owner.id);
    await addUserToOrganization(organization.id, member.id, 'member');
    jest
      .mocked(closeCloudAgentOrgStreams)
      .mockRejectedValueOnce(new Error('stream close unavailable'));

    await expect(removeUserFromOrganization(organization.id, member.id)).resolves.toBeDefined();

    const memberOrgs = await getUserOrganizationsWithSeats(member.id);
    expect(memberOrgs).toHaveLength(0);
    expect(closeCloudAgentOrgStreams).toHaveBeenCalledWith(member.id, organization.id);
  });

  test('should remove specific user without affecting others', async () => {
    const owner = await insertTestUser();
    const member1 = await insertTestUser();
    const member2 = await insertTestUser();
    const organization = await createOrganization('Test Org', owner.id);

    await addUserToOrganization(organization.id, member1.id, 'member');
    await addUserToOrganization(organization.id, member2.id, 'owner');

    await removeUserFromOrganization(organization.id, member1.id);

    const ownerOrgs = await getUserOrganizationsWithSeats(owner.id);
    const member1Orgs = await getUserOrganizationsWithSeats(member1.id);
    const member2Orgs = await getUserOrganizationsWithSeats(member2.id);

    expect(ownerOrgs).toHaveLength(1);
    expect(member1Orgs).toHaveLength(0); // removed
    expect(member2Orgs).toHaveLength(1);

    expect(ownerOrgs[0].role).toBe('owner');
    expect(member2Orgs[0].role).toBe('owner');
  });

  test('clears v2 public shares for the removed member organization only', async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    const organization = await createOrganization('Removal share Org', owner.id);
    const otherOrganization = await createOrganization('Other share Org', member.id);
    await addUserToOrganization(organization.id, member.id, 'member');

    const orgSessionId = `ses_share_${crypto.randomUUID()}`;
    const personalSessionId = `ses_share_${crypto.randomUUID()}`;
    const otherOrgSessionId = `ses_share_${crypto.randomUUID()}`;
    const orgPublicId = crypto.randomUUID();
    const personalPublicId = crypto.randomUUID();
    const otherOrgPublicId = crypto.randomUUID();

    await db.insert(cli_sessions_v2).values([
      {
        session_id: orgSessionId,
        kilo_user_id: member.id,
        organization_id: organization.id,
        public_id: orgPublicId,
      },
      {
        session_id: personalSessionId,
        kilo_user_id: member.id,
        organization_id: null,
        public_id: personalPublicId,
      },
      {
        session_id: otherOrgSessionId,
        kilo_user_id: member.id,
        organization_id: otherOrganization.id,
        public_id: otherOrgPublicId,
      },
    ]);

    await removeUserFromOrganization(organization.id, member.id);

    const shares = await db
      .select({
        sessionId: cli_sessions_v2.session_id,
        publicId: cli_sessions_v2.public_id,
      })
      .from(cli_sessions_v2)
      .where(eq(cli_sessions_v2.kilo_user_id, member.id));
    const bySession = new Map(shares.map(share => [share.sessionId, share.publicId]));

    expect(bySession.get(orgSessionId)).toBeNull();
    expect(bySession.get(personalSessionId)).toBe(personalPublicId);
    expect(bySession.get(otherOrgSessionId)).toBe(otherOrgPublicId);
  });

  test('should allow removing owner (though this might be restricted in business logic)', async () => {
    const owner = await insertTestUser();
    const organization = await createOrganization('Test Org', owner.id);

    await removeUserFromOrganization(organization.id, owner.id);

    const ownerOrgs = await getUserOrganizationsWithSeats(owner.id);
    expect(ownerOrgs).toHaveLength(0);
  });

  test('does not restore a removed user during SSO JIT provisioning', async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    const organization = await createOrganization('SSO Org', owner.id);
    await addUserToOrganization(organization.id, member.id, 'member');
    await removeUserFromOrganization(organization.id, member.id, owner.id);

    const added = await addSsoUserToOrganization(organization.id, member.id);

    expect(added).toBe(false);
    expect(await getUserOrganizationsWithSeats(member.id)).toHaveLength(0);
  });

  test('deletes pending invitations for the member and marks their outbox rows terminal', async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    const organization = await createOrganization('Removal Org', owner.id);

    const invitation = await inviteUserToOrganization(
      organization.id,
      owner.id,
      member.google_user_email,
      'member'
    );

    await db.insert(external_side_effect_outbox).values({
      operation: 'send_org_invite_email',
      invitation_id: invitation.id,
      payload: {
        invitationId: invitation.id,
        to: member.google_user_email,
        organizationName: 'Removal Org',
        inviterName: 'Test User',
        acceptInviteUrl: `https://app.kilo.ai/invite/${invitation.token}`,
      },
    });

    await addUserToOrganization(organization.id, member.id, 'member');
    await removeUserFromOrganization(organization.id, member.id, owner.id);

    const invitations = await db
      .select()
      .from(organization_invitations)
      .where(
        and(
          eq(organization_invitations.organization_id, organization.id),
          eq(organization_invitations.email, member.google_user_email)
        )
      );
    expect(invitations).toHaveLength(0);

    const [outboxRow] = await db
      .select()
      .from(external_side_effect_outbox)
      .where(eq(external_side_effect_outbox.invitation_id, invitation.id));
    expect(outboxRow.status).toBe('failed');
    expect(outboxRow.last_error).toBe('revoked');
    expect(outboxRow.claimed_at).toBeNull();
    expect(outboxRow.next_attempt_at).toBeNull();
  });

  test('deletes a pending invitation whose stored email only differs in case or aliases from the member address', async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    const organization = await createOrganization('Case Org', owner.id);

    // The invitation is stored with a different case and a plus alias, the
    // form acceptance also matches, so removal must still find it.
    const storedEmail = `${member.google_user_email.split('@')[0]}+team@Example.com`;
    const invitation = await inviteUserToOrganization(
      organization.id,
      owner.id,
      storedEmail,
      'member'
    );

    await db.insert(external_side_effect_outbox).values({
      operation: 'send_org_invite_email',
      invitation_id: invitation.id,
      payload: {
        invitationId: invitation.id,
        to: storedEmail,
        organizationName: 'Case Org',
        inviterName: 'Test User',
        acceptInviteUrl: `https://app.kilo.ai/invite/${invitation.token}`,
      },
    });

    await addUserToOrganization(organization.id, member.id, 'member');
    await removeUserFromOrganization(organization.id, member.id, owner.id);

    const invitations = await db
      .select()
      .from(organization_invitations)
      .where(eq(organization_invitations.id, invitation.id));
    expect(invitations).toHaveLength(0);

    const [outboxRow] = await db
      .select()
      .from(external_side_effect_outbox)
      .where(eq(external_side_effect_outbox.invitation_id, invitation.id));
    expect(outboxRow.status).toBe('failed');
    expect(outboxRow.last_error).toBe('revoked');
  });

  test('keeps accepted, expired, and other-organization invitations during removal', async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    const otherOwner = await insertTestUser();
    const organization = await createOrganization('Keep Invites Org', owner.id);
    const otherOrganization = await createOrganization('Other Org', otherOwner.id);

    const accepted = await inviteUserToOrganization(
      organization.id,
      owner.id,
      member.google_user_email,
      'member'
    );
    await db
      .update(organization_invitations)
      .set({ accepted_at: sql`NOW()` })
      .where(eq(organization_invitations.id, accepted.id));

    // Create the expired invitation first so it can use the member's own
    // address and actually exercise the expiry predicate in the cleanup,
    // then create the live pending invitation for the same address.
    const expired = await inviteUserToOrganization(
      organization.id,
      owner.id,
      member.google_user_email,
      'member'
    );
    await db
      .update(organization_invitations)
      .set({ expires_at: sql`NOW() - INTERVAL '1 hour'` })
      .where(eq(organization_invitations.id, expired.id));

    await inviteUserToOrganization(organization.id, owner.id, member.google_user_email, 'member');

    const otherOrg = await inviteUserToOrganization(
      otherOrganization.id,
      otherOwner.id,
      member.google_user_email,
      'member'
    );

    await addUserToOrganization(organization.id, member.id, 'member');
    await removeUserFromOrganization(organization.id, member.id, owner.id);

    const remaining = await db
      .select({ id: organization_invitations.id })
      .from(organization_invitations)
      .where(eq(organization_invitations.email, member.google_user_email));
    expect(remaining.map(row => row.id).sort()).toEqual(
      [accepted.id, expired.id, otherOrg.id].sort()
    );

    const remainingExpired = await db
      .select({ id: organization_invitations.id })
      .from(organization_invitations)
      .where(eq(organization_invitations.id, expired.id));
    expect(remainingExpired).toHaveLength(1);
  });

  describe('Organizations', () => {
    describe('inviteUserToOrganization', () => {
      test('should allow inviting same email after previous invitation was accepted', async () => {
        const owner = await insertTestUser();
        const invitee = await insertTestUser();
        const organization = await createOrganization('Test Org', owner.id);

        const firstInvitation = await inviteUserToOrganization(
          organization.id,
          owner.id,
          invitee.google_user_email,
          'member'
        );

        await acceptOrganizationInvite(invitee.id, firstInvitation.token);

        await removeUserFromOrganization(organization.id, invitee.id);

        const secondInvitation = await inviteUserToOrganization(
          organization.id,
          owner.id,
          invitee.google_user_email,
          'member'
        );

        expect(secondInvitation.email).toBe(invitee.google_user_email);
        expect(secondInvitation.id).not.toBe(firstInvitation.id);
      });
    });

    describe('Integration tests', () => {
      test('should handle complete organization lifecycle', async () => {
        const owner = await insertTestUser();
        const member1 = await insertTestUser();
        const member2 = await insertTestUser();

        const organization = await createOrganization('Complete Lifecycle Org', owner.id);

        await addUserToOrganization(organization.id, member1.id, 'member');
        await addUserToOrganization(organization.id, member2.id, 'owner');

        const ownerOrgs = await getUserOrganizationsWithSeats(owner.id);
        const member1Orgs = await getUserOrganizationsWithSeats(member1.id);
        const member2Orgs = await getUserOrganizationsWithSeats(member2.id);

        expect(ownerOrgs).toHaveLength(1);
        expect(member1Orgs).toHaveLength(1);
        expect(member2Orgs).toHaveLength(1);

        await updateUserRoleInOrganization(organization.id, member1.id, 'owner');
        await updateUserRoleInOrganization(organization.id, member2.id, 'member');

        const updatedMember1Orgs = await getUserOrganizationsWithSeats(member1.id);
        const updatedMember2Orgs = await getUserOrganizationsWithSeats(member2.id);

        expect(updatedMember1Orgs[0].role).toBe('owner');
        expect(updatedMember2Orgs[0].role).toBe('member');

        await removeUserFromOrganization(organization.id, member2.id);

        const finalMember2Orgs = await getUserOrganizationsWithSeats(member2.id);
        expect(finalMember2Orgs).toHaveLength(0);

        const finalOwnerOrgs = await getUserOrganizationsWithSeats(owner.id);
        const finalMember1Orgs = await getUserOrganizationsWithSeats(member1.id);

        expect(finalOwnerOrgs).toHaveLength(1);
        expect(finalMember1Orgs).toHaveLength(1);
      });

      describe('getOrganizationMembers', () => {
        test('should return empty array when organization has no members or invitations', async () => {
          const owner = await insertTestUser();
          const organization = await createOrganization('Test Org', owner.id);

          await removeUserFromOrganization(organization.id, owner.id);

          const result = await getOrganizationMembers(organization.id);

          expect(result).toEqual([]);
        });

        test('should return only pending invitations when no active members exist', async () => {
          const owner = await insertTestUser();
          const organization = await createOrganization('Test Org', owner.id);

          await removeUserFromOrganization(organization.id, owner.id);

          await inviteUserToOrganization(
            organization.id,
            owner.id,
            'invite1@example.com',
            'member'
          );
          await inviteUserToOrganization(organization.id, owner.id, 'invite2@example.com', 'owner');

          const result = await getOrganizationMembers(organization.id);

          expect(result).toHaveLength(2);

          expect(result.every(member => member.status === 'invited')).toBe(true);

          const roles = result.map(member => member.role).sort();
          expect(roles).toEqual(['member', 'owner']);

          expect(result.every(member => member.status === 'invited')).toBe(true);
          expect(result.every(member => member.email !== '')).toBe(true);
          expect(result.every(member => member.inviteDate !== null)).toBe(true);
          expect(result.every(member => 'inviteToken' in member)).toBe(true);
          expect(result.every(member => 'inviteId' in member)).toBe(true);
          expect(result.every(member => 'inviteUrl' in member)).toBe(true);

          const emails = result.map(member => member.email).sort();
          expect(emails).toEqual(['invite1@example.com', 'invite2@example.com']);
        });
      });
    });
  });

  describe('Organization Usage Functions', () => {
    describe('ensureUserHasAvailableUsage (legacy getUsdBalanceForOrganization behavior)', () => {
      test('should not return balance after user is removed from organization', async () => {
        const owner = await insertTestUser();
        const member = await insertTestUser();
        const organization = await createTestOrganization('Test Org', owner.id, 30000);

        await addUserToOrganization(organization.id, member.id, 'member');

        let result = await getBalanceForOrganizationUser(organization.id, member.id);
        expect(result.balance).toBe(0.03); // 30000 microdollars = 0.03 USD

        await removeUserFromOrganization(organization.id, member.id);

        result = await getBalanceForOrganizationUser(organization.id, member.id);
        expect(result.balance).toBe(0);
      });
    });

    describe('Integration tests', () => {
      test('should handle complete usage workflow', async () => {
        const owner = await insertTestUser();
        const member = await insertTestUser();
        const organization = await createTestOrganization('Integration Test Org', owner.id, 100000);

        await addUserToOrganization(organization.id, member.id, 'member');

        let ownerBalance = await getBalanceForOrganizationUser(organization.id, owner.id);
        let memberBalance = await getBalanceForOrganizationUser(organization.id, member.id);
        expect(ownerBalance.balance).toBe(0.1); // 100000 microdollars = 0.1 USD
        expect(memberBalance.balance).toBe(0.1); // Same organization balance

        const ownerUsageRecord = await createOrganizationUsage(20000, owner.id, organization.id);
        await ingestOrganizationTokenUsage(ownerUsageRecord);

        ownerBalance = await getBalanceForOrganizationUser(organization.id, owner.id);
        memberBalance = await getBalanceForOrganizationUser(organization.id, member.id);
        expect(ownerBalance.balance).toBe(0.08); // 80000 microdollars = 0.08 USD
        expect(memberBalance.balance).toBe(0.08); // Same organization balance

        const memberUsageRecord = await createOrganizationUsage(15000, member.id, organization.id);
        await ingestOrganizationTokenUsage(memberUsageRecord);

        ownerBalance = await getBalanceForOrganizationUser(organization.id, owner.id);
        memberBalance = await getBalanceForOrganizationUser(organization.id, member.id);
        expect(ownerBalance.balance).toBe(0.065); // 65000 microdollars = 0.065 USD (100000 - 20000 - 15000)
        expect(memberBalance.balance).toBe(0.065); // Same organization balance

        await removeUserFromOrganization(organization.id, member.id);
        memberBalance = await getBalanceForOrganizationUser(organization.id, member.id);
        expect(memberBalance.balance).toBe(0); // No longer a member

        ownerBalance = await getBalanceForOrganizationUser(organization.id, owner.id);
        expect(ownerBalance.balance).toBe(0.065); // 65000 microdollars = 0.065 USD (Unchanged)
      });
    });
  });
});
