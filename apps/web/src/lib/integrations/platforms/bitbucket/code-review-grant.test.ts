import { computeDatabaseUrl } from '@kilocode/db';
import {
  agent_configs,
  bitbucket_code_review_grants,
  kilocode_users,
  organization_memberships,
  organizations,
  platform_integrations,
} from '@kilocode/db/schema';
import { bitbucketCodeReviewerSubject } from '@kilocode/uts-contracts';
import type * as ServerConfig from '@kilocode/web-shared/lib/config.server';
import { createCallerForUser } from '@/routers/test-utils';
import { db, pool } from '@kilocode/web-shared/lib/drizzle';
import {
  addUserToOrganization,
  lockOrganizationMembershipMutation,
  updateUserRoleInOrganization,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { and, eq, inArray, sql } from 'drizzle-orm';
import {
  isLiveBitbucketCodeReviewGrant,
  type BitbucketCodeReviewGrantBinding,
} from '../../../../../../../services/git-token-service/src/bitbucket-code-review-grant';
import {
  enrollBitbucketCodeReviewGrant,
  enrollUnenrolledBitbucketCodeReviewGrant,
  liveBitbucketCodeReviewGrant,
  resolveBitbucketCodeReviewGrant,
  revokeBitbucketCodeReviewGrants,
} from './code-review-grant';
import { deleteBitbucketWorkspaceWebhooksFromTokenService } from './token-service-client';
import {
  disconnectBitbucketWorkspaceAccessToken,
  enrollUnenrolledBitbucketWorkspaceAccessTokenGrant,
} from './workspace-access-token-credentials';

const mockCreateGrant = jest.fn();
const mockEndGrant = jest.fn();
const mockMint = jest.fn();
const mockRetireWorkspaceGrant = jest.fn().mockResolvedValue(undefined);
jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  ...jest.requireActual<typeof ServerConfig>('@kilocode/web-shared/lib/config.server'),
  GIT_TOKEN_SERVICE_API_URL: 'http://127.0.0.1:19999',
  BITBUCKET_CODE_REVIEW_WEBHOOK_BASE_URL: 'http://127.0.0.1:19999',
}));
jest.mock('../git-forge-grants', () => ({
  ...jest.requireActual('../git-forge-grants'),
  createGitForgeGrant: (...args: unknown[]) => mockCreateGrant(...args),
  endBitbucketCodeReviewWorkflowGrant: (...args: unknown[]) => mockEndGrant(...args),
  retireBitbucketWorkspaceAccessTokenGrant: (...args: unknown[]) =>
    mockRetireWorkspaceGrant(...args),
  mintGitForgeToken: (...args: unknown[]) => mockMint(...args),
  isUnenrolledGitForgeFallbackEnabled: () =>
    process.env.UTS_FORGE_GRANT_UNENROLLED_FALLBACK !== 'off',
  logUnenrolledGitForgeFallback: () => {},
}));
jest.mock('../git-token-service-auth', () => ({
  gitTokenServiceAuth: async () => ({ headers: {} }),
}));

const SCOPES = [
  'git-token-service:bitbucket.code-review.pull-request',
  'git-token-service:bitbucket.code-review.webhooks.ensure',
  'git-token-service:bitbucket.code-review.webhooks.delete',
];
const headers = new Headers({ cookie: 'fixture-session' });
const workspaceUuid = 'a07d5c40-2d2d-4e79-a812-6a47824a77d6';

async function setup() {
  const manager = await insertTestUser();
  const other = await insertTestUser();
  const organization = await createTestOrganization('Code Reviewer grants', manager.id, 0);
  const bot = await insertTestUser({
    id: bitbucketCodeReviewerSubject(organization.id),
    is_bot: true,
  });
  await db.insert(organization_memberships).values({
    organization_id: organization.id,
    kilo_user_id: bot.id,
    role: 'member',
  });
  const [integration] = await db
    .insert(platform_integrations)
    .values({
      owned_by_organization_id: organization.id,
      owned_by_user_id: null,
      created_by_user_id: manager.id,
      platform: 'bitbucket',
      integration_type: 'workspace_access_token',
      platform_account_id: workspaceUuid,
      platform_account_login: 'acme',
      integration_status: 'active',
    })
    .returning({ id: platform_integrations.id });
  const workspace = { integrationId: integration.id, workspaceUuid, workspaceSlug: 'acme' };
  return { bot, manager, other, organization, workspace };
}

function live(binding: BitbucketCodeReviewGrantBinding) {
  return isLiveBitbucketCodeReviewGrant(
    { HYPERDRIVE: { connectionString: computeDatabaseUrl() } },
    binding
  );
}

afterEach(() => jest.clearAllMocks());

it('enrolls the manager from their own browser session and binds the receiver to the org bot', async () => {
  const { bot, manager, other, organization, workspace } = await setup();
  const grantId = crypto.randomUUID();
  mockCreateGrant.mockResolvedValueOnce({ kind: 'created', grantId });

  await expect(
    enrollBitbucketCodeReviewGrant({
      headers,
      userId: manager.id,
      organizationId: organization.id,
      workspace,
      keepLive: false,
    })
  ).resolves.toEqual({ kind: 'enrolled' });
  expect(mockCreateGrant).toHaveBeenCalledWith(headers, manager.id, {
    scopes: SCOPES,
    org: organization.id,
  });
  await expect(
    liveBitbucketCodeReviewGrant({ organizationId: organization.id, workspace })
  ).resolves.toEqual({ grantId });

  const binding = {
    grantId,
    organizationId: organization.id,
    kiloUserId: bot.id,
    integrationId: workspace.integrationId,
    workspaceUuid,
    workspaceSlug: workspace.workspaceSlug,
  };
  await expect(live(binding)).resolves.toBe(true);
  for (const wrong of [
    { grantId: crypto.randomUUID() },
    { organizationId: crypto.randomUUID() },
    { kiloUserId: manager.id },
    { kiloUserId: other.id },
    { integrationId: crypto.randomUUID() },
    { workspaceUuid: crypto.randomUUID() },
  ]) {
    await expect(live({ ...binding, ...wrong })).resolves.toBe(false);
  }
});

it.each(['denied', 'unavailable'] as const)(
  'stores nothing when the browser-session grant is %s',
  async kind => {
    const { manager, organization, workspace } = await setup();
    mockCreateGrant.mockResolvedValueOnce({ kind });
    await expect(
      enrollBitbucketCodeReviewGrant({
        headers,
        userId: manager.id,
        organizationId: organization.id,
        workspace,
        keepLive: false,
      })
    ).resolves.toEqual({ kind });
    await expect(
      liveBitbucketCodeReviewGrant({ organizationId: organization.id, workspace })
    ).resolves.toBeNull();
  }
);

it('replaces the grant on enable, keeps it on a settings save, and ends it on disable', async () => {
  const { bot, manager, other, organization, workspace } = await setup();
  await addUserToOrganization(organization.id, other.id, 'admin');
  const first = crypto.randomUUID();
  const second = crypto.randomUUID();
  mockCreateGrant
    .mockResolvedValueOnce({ kind: 'created', grantId: first })
    .mockResolvedValueOnce({ kind: 'created', grantId: second });
  const enroll = (userId: string, keepLive: boolean) =>
    enrollBitbucketCodeReviewGrant({
      headers,
      userId,
      organizationId: organization.id,
      workspace,
      keepLive,
    });
  const binding = (grantId: string) => ({
    grantId,
    organizationId: organization.id,
    kiloUserId: bot.id,
    integrationId: workspace.integrationId,
    workspaceUuid,
    workspaceSlug: workspace.workspaceSlug,
  });

  await enroll(manager.id, false);
  await enroll(other.id, true);
  expect(mockCreateGrant).toHaveBeenCalledTimes(1);
  expect(mockEndGrant).not.toHaveBeenCalled();
  await expect(live(binding(first))).resolves.toBe(true);

  await enroll(other.id, false);
  expect(mockEndGrant).toHaveBeenCalledWith(first, organization.id);
  await expect(live(binding(first))).resolves.toBe(false);
  await expect(live(binding(second))).resolves.toBe(true);

  await revokeBitbucketCodeReviewGrants(organization.id);
  expect(mockEndGrant).toHaveBeenCalledWith(second, organization.id);
  await expect(live(binding(second))).resolves.toBe(false);
  await expect(
    liveBitbucketCodeReviewGrant({ organizationId: organization.id, workspace })
  ).resolves.toBeNull();
});

it('keeps and replaces child reviewer grants for an inherited manager, but not after demotion', async () => {
  const { manager, other, organization, workspace } = await setup();
  const parent = await createTestOrganization('Parent of Code Reviewer workspace', manager.id, 0);
  await addUserToOrganization(parent.id, other.id, 'owner');
  await db
    .update(organizations)
    .set({ parent_organization_id: parent.id })
    .where(eq(organizations.id, organization.id));
  await expect(
    db.query.organization_memberships.findFirst({
      where: and(
        eq(organization_memberships.organization_id, organization.id),
        eq(organization_memberships.kilo_user_id, other.id)
      ),
    })
  ).resolves.toBeUndefined();

  const grantId = crypto.randomUUID();
  mockCreateGrant.mockResolvedValueOnce({ kind: 'created', grantId });
  const enroll = (keepLive: boolean) =>
    enrollBitbucketCodeReviewGrant({
      headers,
      userId: other.id,
      organizationId: organization.id,
      workspace,
      keepLive,
    });
  await expect(enroll(false)).resolves.toEqual({ kind: 'enrolled' });
  await expect(enroll(true)).resolves.toEqual({ kind: 'enrolled' });
  expect(mockCreateGrant).toHaveBeenCalledTimes(1);
  expect(mockEndGrant).not.toHaveBeenCalled();

  await expect(updateUserRoleInOrganization(parent.id, other.id, 'member')).resolves.toMatchObject({
    success: true,
  });
  await expect(enroll(true)).resolves.toEqual({ kind: 'denied' });
  expect(mockCreateGrant).toHaveBeenCalledTimes(1);
  const unused = crypto.randomUUID();
  mockCreateGrant.mockResolvedValueOnce({ kind: 'created', grantId: unused });
  await expect(enroll(false)).resolves.toEqual({ kind: 'denied' });
  expect(mockEndGrant).toHaveBeenCalledWith(unused, organization.id);
  await expect(
    liveBitbucketCodeReviewGrant({ organizationId: organization.id, workspace })
  ).resolves.toEqual({ grantId });
});

it('waits on the user before organization locks in both binds during SCIM-style demotion', async () => {
  const { manager, other, organization, workspace } = await setup();
  await addUserToOrganization(organization.id, other.id, 'admin');
  const parent = await createTestOrganization('SCIM parent', manager.id, 0);
  await db
    .update(organizations)
    .set({ parent_organization_id: parent.id })
    .where(eq(organizations.id, organization.id));
  const [config] = await db
    .insert(agent_configs)
    .values({
      owned_by_organization_id: organization.id,
      agent_type: 'code_review',
      platform: 'bitbucket',
      created_by: manager.id,
      is_enabled: true,
    })
    .returning({ id: agent_configs.id });
  mockCreateGrant.mockResolvedValueOnce({ kind: 'created', grantId: crypto.randomUUID() });
  const userLocked = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  const scim = db.transaction(async tx => {
    await tx
      .select({ id: kilocode_users.id })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, other.id))
      .for('update');
    userLocked.resolve();
    await proceed.promise;
    const ids = [organization.id, parent.id].sort();
    await tx
      .select({ id: organizations.id })
      .from(organizations)
      .where(inArray(organizations.id, ids))
      .orderBy(organizations.id)
      .for('update');
    for (const id of ids) await lockOrganizationMembershipMutation(tx, id, other.id);
    await tx
      .update(organization_memberships)
      .set({ role: 'member' })
      .where(
        and(
          eq(organization_memberships.organization_id, organization.id),
          eq(organization_memberships.kilo_user_id, other.id)
        )
      );
  });
  await Promise.race([
    userLocked.promise,
    scim.then(() => {
      throw new Error('SCIM fixture released before locking the user');
    }),
  ]);
  const interactive = enrollBitbucketCodeReviewGrant({
    headers,
    userId: other.id,
    organizationId: organization.id,
    workspace,
    keepLive: false,
  });
  const background = enrollUnenrolledBitbucketCodeReviewGrant({
    organizationId: organization.id,
    configId: config.id,
    integrationId: workspace.integrationId,
    workspaceUuid,
    userId: other.id,
    grantId: crypto.randomUUID(),
  });
  const settled = Promise.allSettled([interactive, background]);
  try {
    let waiting = 0;
    for (let attempt = 0; attempt < 100 && waiting !== 2; attempt += 1) {
      const result = await db.execute<{ waiting: number }>(sql`
        SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'
          AND query LIKE '%from "kilocode_users"%for key share%'`);
      waiting = result.rows[0]?.waiting ?? 0;
    }
    expect(waiting).toBe(2);
    proceed.resolve();
    await scim;
    await expect(interactive).resolves.toEqual({ kind: 'denied' });
    await expect(background).resolves.toBe('skipped');
  } finally {
    proceed.resolve();
    await settled;
    await scim;
  }
});

it('releases the user row instead of waiting behind WorkOS membership contention', async () => {
  const { manager, organization, workspace } = await setup();
  const [config] = await db
    .insert(agent_configs)
    .values({
      owned_by_organization_id: organization.id,
      agent_type: 'code_review',
      platform: 'bitbucket',
      created_by: manager.id,
      is_enabled: true,
    })
    .returning({ id: agent_configs.id });
  const minted = crypto.randomUUID();
  mockCreateGrant.mockResolvedValueOnce({ kind: 'created', grantId: minted });
  const membershipLocked = Promise.withResolvers<void>();
  const proceedToUser = Promise.withResolvers<void>();
  const signIn = db.transaction(async tx => {
    await lockOrganizationMembershipMutation(tx, organization.id, manager.id);
    membershipLocked.resolve();
    await proceedToUser.promise;
    const [user] = await tx
      .select({ id: kilocode_users.id })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, manager.id))
      .for('update');
    return user?.id;
  });
  await Promise.race([
    membershipLocked.promise,
    signIn.then(() => {
      throw new Error('Membership lock not held');
    }),
  ]);
  const operations = Promise.allSettled([
    enrollBitbucketCodeReviewGrant({
      headers,
      userId: manager.id,
      organizationId: organization.id,
      workspace,
      keepLive: false,
    }),
    enrollUnenrolledBitbucketCodeReviewGrant({
      organizationId: organization.id,
      configId: config.id,
      integrationId: workspace.integrationId,
      workspaceUuid,
      userId: manager.id,
      grantId: crypto.randomUUID(),
    }),
    enrollUnenrolledBitbucketWorkspaceAccessTokenGrant({
      organizationId: organization.id,
      integrationId: workspace.integrationId,
      userId: manager.id,
      grantId: crypto.randomUUID(),
    }),
    disconnectBitbucketWorkspaceAccessToken({
      organizationId: organization.id,
      integrationId: workspace.integrationId,
      actorUserId: manager.id,
      authority: 'member',
    }),
  ]);
  let complete = false;
  void operations.then(() => {
    complete = true;
  });
  try {
    // A waiter would still hold the user row sign-in needs. Observe Postgres' lock state
    // before giving the sign-in its next step.
    for (let probe = 0; probe < 200 && !complete; probe += 1) {
      const waiting = await db.execute<{ waiting: boolean }>(sql`
        WITH key AS (SELECT hashtextextended(${organization.id} || ':' || ${manager.id}, 0) AS value)
        SELECT EXISTS(SELECT 1 FROM pg_locks, key WHERE locktype = 'advisory' AND NOT granted
          AND classid::bigint = ((key.value >> 32) & 4294967295)
          AND objid::bigint = (key.value & 4294967295)) AS waiting`);
      expect(waiting.rows[0]?.waiting).toBe(false);
    }
    expect(complete).toBe(true);
    proceedToUser.resolve();
    await expect(signIn).resolves.toBe(manager.id);
    await expect(operations).resolves.toEqual([
      { status: 'fulfilled', value: { kind: 'unavailable' } },
      { status: 'fulfilled', value: 'skipped' },
      { status: 'fulfilled', value: 'skipped' },
      { status: 'rejected', reason: expect.objectContaining({ code: 'credential_conflict' }) },
    ]);
    expect(mockEndGrant).toHaveBeenCalledWith(minted, organization.id);
    await expect(
      liveBitbucketCodeReviewGrant({ organizationId: organization.id, workspace })
    ).resolves.toBeNull();
  } finally {
    proceedToUser.resolve();
    await Promise.allSettled([operations, signIn]);
  }
});

it.each([
  { actor: { is_admin: true }, keepLive: true, live: true, expected: 'enrolled' },
  { actor: { is_admin: false }, keepLive: true, live: true, expected: 'denied' },
  {
    actor: { is_admin: true, blocked_at: new Date().toISOString() },
    keepLive: true,
    live: true,
    expected: 'denied',
  },
  {
    actor: { is_admin: true, blocked_reason: 'blocked' },
    keepLive: true,
    live: true,
    expected: 'denied',
  },
  { actor: { is_admin: true }, keepLive: false, live: true, expected: 'denied' },
  { actor: { is_admin: true }, keepLive: true, live: false, expected: 'denied' },
] as const)(
  'staff reuse returns $expected for actor=$actor, keepLive=$keepLive, live=$live',
  async ({ actor, keepLive, live: bound, expected }) => {
    const { manager, organization, workspace } = await setup();
    const staff = await insertTestUser(actor);
    const grantId = crypto.randomUUID();
    if (bound) {
      await db.insert(bitbucket_code_review_grants).values({
        grant_id: grantId,
        organization_id: organization.id,
        platform_integration_id: workspace.integrationId,
        workspace_uuid: workspaceUuid,
        kilo_user_id: manager.id,
      });
    }
    await expect(
      enrollBitbucketCodeReviewGrant({
        headers,
        userId: staff.id,
        organizationId: organization.id,
        workspace,
        keepLive,
        authority: 'staff',
      })
    ).resolves.toEqual({ kind: expected });
    expect(mockCreateGrant).not.toHaveBeenCalled();
    expect(mockEndGrant).not.toHaveBeenCalled();
    await expect(
      liveBitbucketCodeReviewGrant({ organizationId: organization.id, workspace })
    ).resolves.toEqual(bound ? { grantId } : null);
  }
);

it('refuses both bind paths after a concurrent role demotion commits', async () => {
  const { manager, other, organization, workspace } = await setup();
  await addUserToOrganization(organization.id, other.id, 'admin');
  const [config] = await db
    .insert(agent_configs)
    .values({
      owned_by_organization_id: organization.id,
      agent_type: 'code_review',
      platform: 'bitbucket',
      created_by: manager.id,
      is_enabled: true,
    })
    .returning({ id: agent_configs.id });
  const interactiveGrantId = crypto.randomUUID();
  mockCreateGrant.mockResolvedValueOnce({ kind: 'created', grantId: interactiveGrantId });
  const changed = Promise.withResolvers<void>();
  const commit = Promise.withResolvers<void>();
  const demotion = updateUserRoleInOrganization(organization.id, other.id, 'member', {
    authorization: { actorId: manager.id, check: async () => {} },
    afterUpdate: async () => {
      changed.resolve();
      await commit.promise;
    },
  });
  await Promise.race([
    changed.promise,
    demotion.then(() => {
      throw new Error('Demotion did not reach its locked update');
    }),
  ]);
  const interactive = enrollBitbucketCodeReviewGrant({
    headers,
    userId: other.id,
    organizationId: organization.id,
    workspace,
    keepLive: false,
  });
  const background = enrollUnenrolledBitbucketCodeReviewGrant({
    organizationId: organization.id,
    configId: config.id,
    integrationId: workspace.integrationId,
    workspaceUuid,
    userId: other.id,
    grantId: crypto.randomUUID(),
  });
  const settled = Promise.allSettled([interactive, background]);
  try {
    let waiting = 0;
    for (let attempt = 0; attempt < 100 && waiting !== 2; attempt += 1) {
      const result = await db.execute<{ waiting: number }>(sql`
        SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'
          AND query LIKE '%from "organizations"%for update%'`);
      waiting = result.rows[0]?.waiting ?? 0;
    }
    expect(waiting).toBe(2);
    commit.resolve();
    await expect(demotion).resolves.toMatchObject({ success: true, updated: 'membership' });
    await expect(interactive).resolves.toEqual({ kind: 'denied' });
    await expect(background).resolves.toBe('skipped');
    await expect(
      liveBitbucketCodeReviewGrant({ organizationId: organization.id, workspace })
    ).resolves.toBeNull();
    expect(mockEndGrant).toHaveBeenCalledWith(interactiveGrantId, organization.id);
    await db.insert(bitbucket_code_review_grants).values({
      grant_id: crypto.randomUUID(),
      organization_id: organization.id,
      platform_integration_id: workspace.integrationId,
      workspace_uuid: workspaceUuid,
      kilo_user_id: manager.id,
    });
    await expect(
      enrollBitbucketCodeReviewGrant({
        headers,
        userId: other.id,
        organizationId: organization.id,
        workspace,
        keepLive: true,
      })
    ).resolves.toEqual({ kind: 'denied' });
    expect(mockCreateGrant).toHaveBeenCalledTimes(1);
  } finally {
    commit.resolve();
    await settled;
    await demotion;
  }
});

it.each(['disable', 'disconnect'] as const)(
  'retires UTS authority through the %s mutation',
  async action => {
    const { bot, manager, organization, workspace } = await setup();
    const grantId = crypto.randomUUID();
    mockCreateGrant.mockResolvedValueOnce({ kind: 'created', grantId });
    await enrollBitbucketCodeReviewGrant({
      headers,
      userId: manager.id,
      organizationId: organization.id,
      workspace,
      keepLive: false,
    });
    await db.insert(agent_configs).values({
      owned_by_organization_id: organization.id,
      agent_type: 'code_review',
      platform: 'bitbucket',
      created_by: manager.id,
      is_enabled: true,
    });
    const caller = await createCallerForUser(manager.id);
    mockMint.mockResolvedValue({ kind: 'issued', token: 'fixture-workflow-token' });
    const workspaceGrantId = crypto.randomUUID();
    if (action === 'disconnect') {
      await db
        .update(platform_integrations)
        .set({
          metadata: {
            displayName: 'Acme',
            workflowGrantId: workspaceGrantId,
            workflowGrantSubjectId: manager.id,
          },
        })
        .where(eq(platform_integrations.id, workspace.integrationId));
    }
    const observed: unknown[] = [];
    let webhookOrder: number | undefined;
    const fetchDelete = jest.spyOn(globalThis, 'fetch').mockImplementation(async resource => {
      const url = new URL(String(resource));
      if (
        url.origin !== 'http://127.0.0.1:19999' ||
        url.pathname !== '/internal/bitbucket/code-review/webhooks/delete'
      ) {
        throw new Error('Unexpected fetch');
      }
      webhookOrder = fetchDelete.mock.invocationCallOrder[0];
      const [row] = await db
        .select({
          authInvalidAt: platform_integrations.auth_invalid_at,
          metadata: platform_integrations.metadata,
        })
        .from(platform_integrations)
        .where(eq(platform_integrations.id, workspace.integrationId));
      observed.push(row);
      return Response.json({ success: true });
    });
    try {
      if (action === 'disable') {
        await caller.organizations.reviewAgent.toggleReviewAgent({
          organizationId: organization.id,
          platform: 'bitbucket',
          isEnabled: false,
        });
      } else {
        await caller.organizations.bitbucket.disconnect({
          organizationId: organization.id,
          integrationId: workspace.integrationId,
        });
      }
    } finally {
      fetchDelete.mockRestore();
    }
    if (action === 'disconnect') {
      expect(observed).toEqual([
        expect.objectContaining({
          authInvalidAt: null,
          metadata: expect.objectContaining({
            disconnecting: true,
            workflowGrantSubjectId: null,
          }),
        }),
      ]);
      expect(observed[0]).not.toHaveProperty('metadata.workflowGrantId');
      expect(mockRetireWorkspaceGrant).toHaveBeenCalledTimes(1);
      expect(mockRetireWorkspaceGrant).toHaveBeenCalledWith(workspaceGrantId, organization.id);
      expect(mockRetireWorkspaceGrant.mock.invocationCallOrder[0]).toBeLessThan(webhookOrder ?? 0);
    }
    expect(mockEndGrant).toHaveBeenCalledWith(grantId, organization.id);
    const [stored] = await db
      .select()
      .from(bitbucket_code_review_grants)
      .where(eq(bitbucket_code_review_grants.grant_id, grantId));
    if (action === 'disable') expect(stored?.revoked_at).toEqual(expect.any(String));
    else expect(stored).toBeUndefined();

    mockMint.mockClear();
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    try {
      await expect(
        deleteBitbucketWorkspaceWebhooksFromTokenService({
          managerUserId: bot.id,
          organizationId: organization.id,
          workspace,
          callbackUrl: `http://127.0.0.1:19999/api/webhooks/bitbucket/${workspace.integrationId}`,
        })
      ).resolves.toEqual({ success: false, reason: 'authorization_required' });
      expect(mockMint).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  }
);

it('revokes a Code Reviewer grant bound during a retirement whose re-verification fails', async () => {
  const { manager, organization, workspace } = await setup();
  const workspaceGrantId = crypto.randomUUID();
  await db
    .update(platform_integrations)
    .set({
      metadata: {
        displayName: 'Acme',
        workflowGrantId: workspaceGrantId,
        workflowGrantSubjectId: manager.id,
      },
    })
    .where(eq(platform_integrations.id, workspace.integrationId));

  const holder = await db.$client.connect();
  const codeReviewGrantId = crypto.randomUUID();
  const retireWorkflowGrant = jest.fn(async () => {
    await holder.query(
      `SELECT pg_advisory_xact_lock(hashtextextended($1::text || ':' || $2::text, 0))`,
      [organization.id, manager.id]
    );
    await db.insert(bitbucket_code_review_grants).values({
      grant_id: codeReviewGrantId,
      organization_id: organization.id,
      platform_integration_id: workspace.integrationId,
      workspace_uuid: workspace.workspaceUuid,
      kilo_user_id: manager.id,
    });
    await db.insert(agent_configs).values({
      owned_by_organization_id: organization.id,
      agent_type: 'code_review',
      platform: 'bitbucket',
      created_by: manager.id,
      is_enabled: true,
    });
  });
  try {
    await holder.query('BEGIN');
    await expect(
      disconnectBitbucketWorkspaceAccessToken({
        organizationId: organization.id,
        actorUserId: manager.id,
        integrationId: workspace.integrationId,
        authority: 'member',
        retireWorkflowGrant,
      })
    ).rejects.toMatchObject({ code: 'credential_conflict' });
    expect(retireWorkflowGrant).toHaveBeenCalledTimes(1);
    expect(mockEndGrant).toHaveBeenCalledTimes(1);
    expect(mockEndGrant).toHaveBeenCalledWith(codeReviewGrantId, organization.id);

    const [grant] = await db
      .select({ revokedAt: bitbucket_code_review_grants.revoked_at })
      .from(bitbucket_code_review_grants)
      .where(eq(bitbucket_code_review_grants.grant_id, codeReviewGrantId));
    expect(grant?.revokedAt).toEqual(expect.any(String));
    await expect(
      resolveBitbucketCodeReviewGrant({ organizationId: organization.id, workspace })
    ).resolves.toEqual({ kind: 'revoked' });

    const [row] = await db
      .select({ metadata: platform_integrations.metadata })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, workspace.integrationId));
    expect(row?.metadata).toMatchObject({
      disconnecting: true,
      workflowGrantSubjectId: null,
    });
    expect(row?.metadata).not.toHaveProperty('workflowGrantId');
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    holder.release();
  }
});

describe('resolveBitbucketCodeReviewGrant', () => {
  const repositoryUuid = 'c3f4c0f2-8c0b-4f7e-9d8f-2a6e1e0b5d11';
  const repository = { repositoryUuid, repositoryFullName: 'acme/widgets' };

  type CapturedQuery = { text: string; params: unknown[] };
  type PlanNode = {
    'Node Type'?: string;
    'Relation Name'?: string;
    'Index Name'?: string;
    'Actual Rows'?: number;
    'Actual Loops'?: number;
    'Rows Removed by Filter'?: number;
    'Rows Removed by Index Recheck'?: number;
    Plans?: PlanNode[];
  };

  function capturePoolQueries() {
    const queries: CapturedQuery[] = [];
    const original = pool.query.bind(pool);
    const spy = jest.spyOn(pool, 'query').mockImplementation(((...args: unknown[]) => {
      const [config, values] = args;
      let text = '';
      let params: unknown[] = [];
      if (typeof config === 'string') {
        text = config;
        if (Array.isArray(values)) params = values;
      } else {
        const queryConfig = config as { text?: string; values?: unknown[] } | undefined;
        text = queryConfig?.text ?? '';
        params = Array.isArray(values) ? values : (queryConfig?.values ?? []);
      }
      queries.push({ text, params });
      return (original as unknown as (...a: unknown[]) => unknown)(...args);
    }) as unknown as typeof pool.query);
    return { queries, restore: () => spy.mockRestore() };
  }

  function collectPlanNodes(node: PlanNode): PlanNode[] {
    return [node, ...(node.Plans ?? []).flatMap(collectPlanNodes)];
  }

  async function explainWithDisabledSeqScan(query: CapturedQuery): Promise<PlanNode> {
    const holder = await db.$client.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SET LOCAL enable_seqscan = off');
      const result = await holder.query({
        text: `EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ${query.text}`,
        values: query.params,
      });
      await holder.query('ROLLBACK');
      const raw = (result.rows[0] as Record<string, unknown> | undefined)?.['QUERY PLAN'];
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      const plan = (parsed as [{ Plan: PlanNode }] | undefined)?.[0]?.Plan;
      if (!plan) throw new Error('Missing EXPLAIN plan');
      return plan;
    } catch (error) {
      await holder.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      holder.release();
    }
  }

  function grantScanRows(nodes: PlanNode[]): number {
    return nodes
      .filter(node => node['Relation Name'] === 'bitbucket_code_review_grants')
      .reduce(
        (total, node) =>
          total +
          ((node['Actual Rows'] ?? 0) +
            (node['Rows Removed by Filter'] ?? 0) +
            (node['Rows Removed by Index Recheck'] ?? 0)) *
            (node['Actual Loops'] ?? 1),
        0
      );
  }

  function grantQueries(queries: CapturedQuery[]): CapturedQuery[] {
    return queries.filter(query => /from\s+"?bitbucket_code_review_grants"?/i.test(query.text));
  }

  it('binds the live matching grant with revoked history and treats its later revocation as revoked', async () => {
    const { manager, organization, workspace } = await setup();
    const revokedAt = new Date().toISOString();
    await db.insert(bitbucket_code_review_grants).values(
      Array.from({ length: 3 }, () => ({
        grant_id: crypto.randomUUID(),
        organization_id: organization.id,
        platform_integration_id: workspace.integrationId,
        workspace_uuid: workspaceUuid,
        kilo_user_id: manager.id,
        revoked_at: revokedAt,
      }))
    );
    const liveGrantId = crypto.randomUUID();
    await db.insert(bitbucket_code_review_grants).values({
      grant_id: liveGrantId,
      organization_id: organization.id,
      platform_integration_id: workspace.integrationId,
      workspace_uuid: workspaceUuid,
      kilo_user_id: manager.id,
    });

    await expect(
      resolveBitbucketCodeReviewGrant({ organizationId: organization.id, workspace })
    ).resolves.toEqual({ kind: 'bound', grantId: liveGrantId });

    await db
      .update(bitbucket_code_review_grants)
      .set({ revoked_at: revokedAt })
      .where(eq(bitbucket_code_review_grants.grant_id, liveGrantId));
    await expect(
      resolveBitbucketCodeReviewGrant({ organizationId: organization.id, workspace })
    ).resolves.toEqual({ kind: 'revoked' });
  });

  it('keeps live and revoked lookups bounded by their indexes with long revoked history', async () => {
    const { manager, organization, workspace } = await setup();
    const revokedAt = new Date().toISOString();
    await db.insert(bitbucket_code_review_grants).values(
      Array.from({ length: 1000 }, () => ({
        grant_id: crypto.randomUUID(),
        organization_id: organization.id,
        platform_integration_id: workspace.integrationId,
        workspace_uuid: workspaceUuid,
        kilo_user_id: manager.id,
        revoked_at: revokedAt,
      }))
    );
    const liveGrantId = crypto.randomUUID();
    await db.insert(bitbucket_code_review_grants).values({
      grant_id: liveGrantId,
      organization_id: organization.id,
      platform_integration_id: workspace.integrationId,
      workspace_uuid: workspaceUuid,
      kilo_user_id: manager.id,
    });
    await db.execute(sql`ANALYZE bitbucket_code_review_grants`);

    const liveCapture = capturePoolQueries();
    let liveResolution: Awaited<ReturnType<typeof resolveBitbucketCodeReviewGrant>>;
    try {
      liveResolution = await resolveBitbucketCodeReviewGrant({
        organizationId: organization.id,
        workspace,
      });
    } finally {
      liveCapture.restore();
    }
    expect(liveResolution).toEqual({ kind: 'bound', grantId: liveGrantId });
    const liveQueries = grantQueries(liveCapture.queries);
    expect(liveQueries).toHaveLength(1);
    const liveQuery = liveQueries[0];
    if (!liveQuery) throw new Error('Missing live grant query');
    expect(liveQuery.text).toMatch(/revoked_at.*is null/i);
    expect(liveQuery.text).toMatch(/limit/i);

    const liveNodes = collectPlanNodes(await explainWithDisabledSeqScan(liveQuery));
    expect(liveNodes.some(node => node['Node Type'] === 'Seq Scan')).toBe(false);
    expect(
      liveNodes.some(
        node =>
          node['Relation Name'] === 'bitbucket_code_review_grants' &&
          node['Index Name'] === 'UQ_bitbucket_code_review_grants_live_integration'
      )
    ).toBe(true);
    expect(grantScanRows(liveNodes)).toBeLessThanOrEqual(1);

    await db
      .update(bitbucket_code_review_grants)
      .set({ revoked_at: revokedAt })
      .where(eq(bitbucket_code_review_grants.grant_id, liveGrantId));

    const revokedCapture = capturePoolQueries();
    let revokedResolution: Awaited<ReturnType<typeof resolveBitbucketCodeReviewGrant>>;
    try {
      revokedResolution = await resolveBitbucketCodeReviewGrant({
        organizationId: organization.id,
        workspace,
      });
    } finally {
      revokedCapture.restore();
    }
    expect(revokedResolution).toEqual({ kind: 'revoked' });
    const revokedQueries = grantQueries(revokedCapture.queries);
    expect(revokedQueries).toHaveLength(2);
    const liveLookup = revokedQueries.find(query => /revoked_at.*is null/i.test(query.text));
    const existenceLookup = revokedQueries.find(query => query !== liveLookup);
    expect(liveLookup).toBeDefined();
    expect(existenceLookup).toBeDefined();
    if (!liveLookup || !existenceLookup) throw new Error('Missing grant lookups');
    expect(existenceLookup.text).not.toMatch(/revoked_at/i);
    expect(existenceLookup.text).toMatch(/limit/i);

    const liveLookupNodes = collectPlanNodes(await explainWithDisabledSeqScan(liveLookup));
    expect(grantScanRows(liveLookupNodes)).toBeLessThanOrEqual(1);
    const existenceNodes = collectPlanNodes(await explainWithDisabledSeqScan(existenceLookup));
    expect(
      existenceNodes.some(
        node =>
          node['Relation Name'] === 'bitbucket_code_review_grants' &&
          node['Index Name'] === 'IDX_bitbucket_code_review_grants_platform_integration'
      )
    ).toBe(true);
    expect(grantScanRows(existenceNodes)).toBeLessThanOrEqual(1);
  });

  it('refuses an integration that carries a grant row for another workspace', async () => {
    const { manager, organization, workspace } = await setup();
    await db.insert(bitbucket_code_review_grants).values({
      grant_id: crypto.randomUUID(),
      organization_id: organization.id,
      platform_integration_id: workspace.integrationId,
      workspace_uuid: crypto.randomUUID(),
      kilo_user_id: manager.id,
    });

    await expect(
      resolveBitbucketCodeReviewGrant({ organizationId: organization.id, workspace })
    ).resolves.toEqual({ kind: 'revoked' });
  });

  it('admits an unenrolled integration only with the repository selected', async () => {
    const { manager, organization, workspace } = await setup();
    await db
      .update(platform_integrations)
      .set({
        repositories: [
          {
            id: repositoryUuid,
            name: 'widgets',
            full_name: repository.repositoryFullName,
            private: true,
          },
        ],
      })
      .where(eq(platform_integrations.id, workspace.integrationId));
    const input = { organizationId: organization.id, workspace, repository };

    // A repository read needs the enabled reviewer's selection; webhook ensure/delete (no
    // repository) only needs the live integration, so disabling still deletes its webhook.
    await expect(resolveBitbucketCodeReviewGrant(input)).resolves.toEqual({ kind: 'refused' });
    await expect(
      resolveBitbucketCodeReviewGrant({ organizationId: organization.id, workspace })
    ).resolves.toEqual({ kind: 'unenrolled' });

    await db.insert(agent_configs).values({
      owned_by_organization_id: organization.id,
      agent_type: 'code_review',
      platform: 'bitbucket',
      created_by: manager.id,
      is_enabled: true,
      config: { repository_selection_mode: 'selected', selected_repository_ids: [repositoryUuid] },
    });
    await expect(resolveBitbucketCodeReviewGrant(input)).resolves.toEqual({ kind: 'unenrolled' });
  });

  it('refuses an unenrolled read whose repository is not in the integration cache', async () => {
    const { organization, workspace } = await setup();

    await expect(
      resolveBitbucketCodeReviewGrant({
        organizationId: organization.id,
        workspace,
        repository,
      })
    ).resolves.toEqual({ kind: 'refused' });
  });

  it('refuses a soft-deleted organization even when it carries a live grant', async () => {
    const { bot, manager, organization, workspace } = await setup();
    const grantId = crypto.randomUUID();
    await db.insert(bitbucket_code_review_grants).values({
      grant_id: grantId,
      organization_id: organization.id,
      platform_integration_id: workspace.integrationId,
      workspace_uuid: workspace.workspaceUuid,
      kilo_user_id: manager.id,
    });
    const binding = {
      grantId,
      organizationId: organization.id,
      kiloUserId: bot.id,
      integrationId: workspace.integrationId,
      workspaceUuid: workspace.workspaceUuid,
      workspaceSlug: workspace.workspaceSlug,
    };
    await expect(live(binding)).resolves.toBe(true);

    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, organization.id));

    await expect(
      resolveBitbucketCodeReviewGrant({ organizationId: organization.id, workspace })
    ).resolves.toEqual({ kind: 'refused' });
    await expect(live(binding)).resolves.toBe(false);
  });

  it('refuses a soft-deleted organization even when the integration is unenrolled', async () => {
    const { organization, workspace } = await setup();
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, organization.id));

    await expect(
      resolveBitbucketCodeReviewGrant({ organizationId: organization.id, workspace })
    ).resolves.toEqual({ kind: 'refused' });
  });
});
