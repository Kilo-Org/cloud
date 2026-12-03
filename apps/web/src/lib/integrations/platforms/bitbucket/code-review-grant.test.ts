import { computeDatabaseUrl } from '@kilocode/db';
import { bitbucket_code_review_grants, platform_integrations } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { eq } from 'drizzle-orm';
import {
  isLiveBitbucketCodeReviewGrant,
  type BitbucketCodeReviewGrantBinding,
} from '../../../../../../../services/git-token-service/src/bitbucket-code-review-grant';
import {
  enrollBitbucketCodeReviewGrant,
  liveBitbucketCodeReviewGrant,
  revokeBitbucketCodeReviewGrants,
} from './code-review-grant';

const mockCreateGrant = jest.fn();
jest.mock('../git-forge-grants', () => ({
  createGitForgeGrant: (...args: unknown[]) => mockCreateGrant(...args),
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
  return { manager, other, organization, workspace };
}

function live(binding: BitbucketCodeReviewGrantBinding) {
  return isLiveBitbucketCodeReviewGrant(
    { HYPERDRIVE: { connectionString: computeDatabaseUrl() } },
    binding
  );
}

afterEach(() => jest.clearAllMocks());

it('enrolls the manager from their own browser session, and the receiver admits only that exact binding', async () => {
  const { manager, other, organization, workspace } = await setup();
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
  ).resolves.toEqual({ grantId, kiloUserId: manager.id });

  const binding = {
    grantId,
    organizationId: organization.id,
    kiloUserId: manager.id,
    integrationId: workspace.integrationId,
    workspaceUuid,
  };
  await expect(live(binding)).resolves.toBe(true);
  for (const wrong of [
    { grantId: crypto.randomUUID() },
    { organizationId: crypto.randomUUID() },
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
  const { manager, other, organization, workspace } = await setup();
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
  const binding = (grantId: string, kiloUserId: string) => ({
    grantId,
    organizationId: organization.id,
    kiloUserId,
    integrationId: workspace.integrationId,
    workspaceUuid,
  });

  await enroll(manager.id, false);
  await enroll(other.id, true);
  expect(mockCreateGrant).toHaveBeenCalledTimes(1);
  await expect(live(binding(first, manager.id))).resolves.toBe(true);

  await enroll(other.id, false);
  await expect(live(binding(first, manager.id))).resolves.toBe(false);
  await expect(live(binding(second, other.id))).resolves.toBe(true);

  await revokeBitbucketCodeReviewGrants(organization.id);
  await expect(live(binding(second, other.id))).resolves.toBe(false);
  await expect(
    liveBitbucketCodeReviewGrant({ organizationId: organization.id, workspace })
  ).resolves.toBeNull();
});

it('ends the grant with the integration it was given for', async () => {
  const { manager, organization, workspace } = await setup();
  const grantId = crypto.randomUUID();
  mockCreateGrant.mockResolvedValueOnce({ kind: 'created', grantId });
  await enrollBitbucketCodeReviewGrant({
    headers,
    userId: manager.id,
    organizationId: organization.id,
    workspace,
    keepLive: false,
  });
  await db
    .delete(platform_integrations)
    .where(eq(platform_integrations.id, workspace.integrationId));
  await expect(
    db
      .select()
      .from(bitbucket_code_review_grants)
      .where(eq(bitbucket_code_review_grants.grant_id, grantId))
  ).resolves.toEqual([]);
});
