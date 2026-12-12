import { inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDrizzleClient, type DrizzleClient } from '@kilocode/db/client';
import {
  cli_sessions_v2,
  cloud_agent_worktrees,
  kilocode_users,
  organization_memberships,
  organizations,
} from '@kilocode/db/schema';
import {
  queryAccessibleCloudAgentSession,
  queryAccessibleCloudAgentSessionWorktree,
  queryAccessibleKiloSession,
  queryAccessibleKiloSessionWithSessionScope,
} from '../../src/cloud-agent-session-access';

const RUN_ID = crypto.randomUUID().replaceAll('-', '');
const USER_ID = `oauth/manifest-access-${RUN_ID}`;
const PERSONAL_SESSION = `ses_${RUN_ID.slice(0, 26)}`;
const ORG_SESSION = `ses_${RUN_ID.slice(0, 12)}${crypto.randomUUID().replaceAll('-', '').slice(0, 14)}`;
const PERSONAL_CLOUD_SESSION = `workspace_${crypto.randomUUID()}` as `workspace_${string}`;
const ORG_CLOUD_SESSION = `workspace_${crypto.randomUUID()}` as `workspace_${string}`;
const PERSONAL_WORKTREE = `worktree_${crypto.randomUUID()}`;
const ORG_WORKTREE = `worktree_${crypto.randomUUID()}`;
const OUTSIDER_SESSION = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
const OUTSIDER_CLOUD_SESSION = `workspace_${crypto.randomUUID()}` as `workspace_${string}`;
const OUTSIDER_WORKTREE = `worktree_${crypto.randomUUID()}`;
const LEGACY_SESSION = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
const LEGACY_CLOUD_SESSION = `workspace_${crypto.randomUUID()}` as `workspace_${string}`;
const LEGACY_WORKTREE = `worktree_${crypto.randomUUID()}`;

let client: DrizzleClient;
let organizationId: string;
let outsiderOrganizationId: string;

function manifestEntry(sessionId: string, cloudAgentSessionId: `workspace_${string}`) {
  return {
    sessionId,
    cloudAgentSessionId,
    createdAt: '2026-01-01T00:00:00.000Z',
  };
}

beforeAll(async () => {
  const connectionString = process.env.POSTGRES_URL;
  if (!connectionString) throw new Error('Set POSTGRES_URL to a local test database');
  if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(connectionString).hostname)) {
    throw new Error('The Cloud Agent session access tests require a local PostgreSQL database');
  }
  client = createDrizzleClient({ connectionString, poolConfig: { max: 1 }, ssl: false });

  await client.db.execute(sql`
    INSERT INTO kilocode_users (
      id, google_user_email, google_user_name, google_user_image_url, stripe_customer_id
    ) VALUES (
      ${USER_ID},
      'manifest-access@example.test',
      'Manifest Access Test',
      'https://example.test/avatar.png',
      'cus_manifest_access'
    )
    ON CONFLICT (id) DO NOTHING
  `);
  const [organization] = await client.db
    .insert(organizations)
    .values({ name: 'Manifest Access Org' })
    .returning({ id: organizations.id });
  if (organization === undefined) throw new Error('Expected an organization row');
  organizationId = organization.id;
  await client.db
    .insert(organization_memberships)
    .values({ organization_id: organizationId, kilo_user_id: USER_ID, role: 'member' });
  const [outsiderOrganization] = await client.db
    .insert(organizations)
    .values({ name: 'Manifest Access Outsider Org' })
    .returning({ id: organizations.id });
  if (outsiderOrganization === undefined) throw new Error('Expected an organization row');
  outsiderOrganizationId = outsiderOrganization.id;
  await client.db.insert(cloud_agent_worktrees).values([
    {
      worktree_id: PERSONAL_WORKTREE,
      kilo_user_id: USER_ID,
      organization_id: null,
      session_manifest: [manifestEntry(PERSONAL_SESSION, PERSONAL_CLOUD_SESSION)],
    },
    {
      worktree_id: ORG_WORKTREE,
      kilo_user_id: USER_ID,
      organization_id: organizationId,
      session_manifest: [manifestEntry(ORG_SESSION, ORG_CLOUD_SESSION)],
    },
    {
      // The user owns the workspace row but is not a live member of its organization.
      worktree_id: OUTSIDER_WORKTREE,
      kilo_user_id: USER_ID,
      organization_id: outsiderOrganizationId,
      session_manifest: [manifestEntry(OUTSIDER_SESSION, OUTSIDER_CLOUD_SESSION)],
    },
    {
      // A workspace chat registered before the manifest existed: its retired row names the
      // worktree and its manifest is empty.
      worktree_id: LEGACY_WORKTREE,
      kilo_user_id: USER_ID,
      organization_id: null,
      session_manifest: [],
    },
  ]);
  await client.db.insert(cli_sessions_v2).values({
    session_id: LEGACY_SESSION,
    kilo_user_id: USER_ID,
    organization_id: null,
    cloud_agent_session_id: LEGACY_CLOUD_SESSION,
    cloud_agent_session_scope_id: LEGACY_CLOUD_SESSION,
    cloud_agent_worktree_id: LEGACY_WORKTREE,
  });
});

afterAll(async () => {
  if (!client) return;
  await client.db
    .delete(cli_sessions_v2)
    .where(inArray(cli_sessions_v2.session_id, [LEGACY_SESSION]));
  await client.db
    .delete(cloud_agent_worktrees)
    .where(
      inArray(cloud_agent_worktrees.worktree_id, [
        PERSONAL_WORKTREE,
        ORG_WORKTREE,
        OUTSIDER_WORKTREE,
        LEGACY_WORKTREE,
      ])
    );
  await client.db
    .delete(organization_memberships)
    .where(inArray(organization_memberships.organization_id, [organizationId]));
  await client.db
    .delete(organizations)
    .where(inArray(organizations.id, [organizationId, outsiderOrganizationId]));
  await client.db.delete(kilocode_users).where(inArray(kilocode_users.id, [USER_ID]));
  await client.pool.end();
});

describe('manifest-first Cloud Agent session access', () => {
  it('resolves an organization workspace by its Cloud Agent runtime id', async () => {
    await expect(
      queryAccessibleCloudAgentSession(client.db, {
        kiloUserId: USER_ID,
        cloudAgentSessionId: ORG_CLOUD_SESSION,
        expectedOrganizationId: organizationId,
      })
    ).resolves.toEqual({ kiloSessionId: ORG_SESSION, organizationId });
  });

  it('names the exact workspace that carries a manifest chat', async () => {
    await expect(
      queryAccessibleCloudAgentSessionWorktree(client.db, {
        kiloUserId: USER_ID,
        cloudAgentSessionId: ORG_CLOUD_SESSION,
        expectedOrganizationId: organizationId,
      })
    ).resolves.toEqual({
      kiloSessionId: ORG_SESSION,
      organizationId,
      worktreeId: ORG_WORKTREE,
    });
  });

  it('names the worktree of a chat that only its retired row records', async () => {
    await expect(
      queryAccessibleCloudAgentSessionWorktree(client.db, {
        kiloUserId: USER_ID,
        cloudAgentSessionId: LEGACY_CLOUD_SESSION,
        expectedOrganizationId: null,
      })
    ).resolves.toEqual({
      kiloSessionId: LEGACY_SESSION,
      organizationId: null,
      worktreeId: LEGACY_WORKTREE,
    });
  });

  it('resolves a personal workspace by its Kilo session id', async () => {
    await expect(
      queryAccessibleKiloSessionWithSessionScope(client.db, {
        kiloUserId: USER_ID,
        kiloSessionId: PERSONAL_SESSION,
        expectedOrganizationId: null,
      })
    ).resolves.toEqual({
      kiloSessionId: PERSONAL_SESSION,
      organizationId: null,
      cloudAgentSessionScopeId: PERSONAL_CLOUD_SESSION,
    });
  });

  it('refuses a clone source whose live organization access is gone', async () => {
    await expect(
      queryAccessibleKiloSession(client.db, {
        kiloUserId: USER_ID,
        kiloSessionId: OUTSIDER_SESSION,
        expectedOrganizationId: outsiderOrganizationId,
      })
    ).resolves.toBeNull();
    await expect(
      queryAccessibleKiloSession(client.db, {
        kiloUserId: USER_ID,
        kiloSessionId: OUTSIDER_SESSION,
      })
    ).resolves.toBeNull();
  });

  it('refuses another tenant than the workspace belongs to', async () => {
    await expect(
      queryAccessibleCloudAgentSession(client.db, {
        kiloUserId: USER_ID,
        cloudAgentSessionId: ORG_CLOUD_SESSION,
        expectedOrganizationId: null,
      })
    ).resolves.toBeNull();
  });
});
