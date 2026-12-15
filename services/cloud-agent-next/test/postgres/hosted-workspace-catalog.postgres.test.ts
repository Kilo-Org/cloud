import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDrizzleClient } from '@kilocode/db/client';
import {
  cloud_agent_worktrees,
  kilocode_users,
  organization_memberships,
  organizations,
} from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import {
  getHostedWorkspace,
  listHostedWorkspaces,
} from '../../src/persistence/hosted-workspace-read.js';

const connectionString = process.env.POSTGRES_URL;
if (
  !connectionString ||
  !['localhost', '127.0.0.1', '[::1]'].includes(new URL(connectionString).hostname)
) {
  throw new Error('Hosted workspace catalog tests require a migrated local test database');
}
const client = createDrizzleClient({ connectionString, ssl: false });
const env = { HYPERDRIVE: { connectionString } } as never;
const ownerA = `oauth/catalog-a-${randomUUID()}`;
const ownerB = `oauth/catalog-b-${randomUUID()}`;
const orgId = randomUUID();
const workspaceA = `worktree_${randomUUID()}`;
const workspaceB = `worktree_${randomUUID()}`;

beforeAll(async () => {
  for (const userId of [ownerA, ownerB]) {
    await client.db.insert(kilocode_users).values({
      id: userId,
      google_user_email: `${randomUUID()}@example.test`,
      google_user_name: 'Catalog fixture',
      google_user_image_url: '',
      stripe_customer_id: '',
    });
    await client.db.insert(organization_memberships).values({
      organization_id: orgId,
      kilo_user_id: userId,
      role: 'member',
    });
  }
  await client.db.insert(organizations).values({ id: orgId, name: 'Catalog tenant' });
  await client.db.insert(cloud_agent_worktrees).values([
    {
      worktree_id: workspaceA,
      kilo_user_id: ownerA,
      organization_id: orgId,
      version: 2,
      session_manifest: [],
    },
    {
      worktree_id: workspaceB,
      kilo_user_id: ownerB,
      organization_id: orgId,
      version: 2,
      session_manifest: [],
    },
  ]);
});

afterAll(async () => {
  await client.db
    .delete(cloud_agent_worktrees)
    .where(eq(cloud_agent_worktrees.organization_id, orgId));
  await client.db
    .delete(organization_memberships)
    .where(eq(organization_memberships.organization_id, orgId));
  await client.db.delete(organizations).where(eq(organizations.id, orgId));
  for (const userId of [ownerA, ownerB]) {
    await client.db.delete(kilocode_users).where(eq(kilocode_users.id, userId));
  }
  await client.pool.end();
});

describe('hosted workspace catalog scoping', () => {
  it('shows an organization member only their own workspaces', async () => {
    const page = await listHostedWorkspaces(env, undefined, { kiloUserId: ownerA }, orgId);
    expect(page.items.map(item => item.workspaceId)).toEqual([workspaceA]);
    expect(
      await getHostedWorkspace(
        env,
        undefined,
        {
          kiloUserId: ownerA,
          workspaceId: workspaceB,
          sessionLimit: 10,
        },
        orgId
      )
    ).toBeNull();
    expect(
      await getHostedWorkspace(
        env,
        undefined,
        {
          kiloUserId: ownerA,
          workspaceId: workspaceA,
          sessionLimit: 10,
        },
        orgId
      )
    ).toMatchObject({ workspaceId: workspaceA, userId: ownerA });
  });

  it('hides the workspace after the organization membership is revoked', async () => {
    await client.db
      .delete(organization_memberships)
      .where(eq(organization_memberships.kilo_user_id, ownerA));
    try {
      expect(await listHostedWorkspaces(env, undefined, { kiloUserId: ownerA }, orgId)).toEqual({
        items: [],
        nextCursor: null,
      });
      expect(
        await getHostedWorkspace(
          env,
          undefined,
          {
            kiloUserId: ownerA,
            workspaceId: workspaceA,
            sessionLimit: 10,
          },
          orgId
        )
      ).toBeNull();
    } finally {
      await client.db.insert(organization_memberships).values({
        organization_id: orgId,
        kilo_user_id: ownerA,
        role: 'member',
      });
    }
  });
});
