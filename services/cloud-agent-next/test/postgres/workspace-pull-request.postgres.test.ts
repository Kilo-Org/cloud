import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDrizzleClient } from '@kilocode/db/client';
import {
  cli_sessions_v2,
  cloud_agent_worktrees,
  github_branch_pull_requests,
  kilocode_users,
  organization_memberships,
  organizations,
} from '@kilocode/db/schema';
import { inArray } from 'drizzle-orm';
import {
  readWorkspacePullRequestSummaries,
  workspacePullRequestKey,
} from '../../src/session/workspace-pull-request.js';

const connectionString = process.env.POSTGRES_URL;
if (!connectionString) throw new Error('Set POSTGRES_URL to the isolated local test database');
const client = createDrizzleClient({ connectionString, ssl: false });

const owner = `oauth/workspace-pr-${randomUUID()}`;
const otherUser = `oauth/workspace-pr-other-${randomUUID()}`;
const gitUrl = `https://github.com/Kilo-Org/workspace-pr-${randomUUID()}`;
const branch = 'feature/shared-pr';
const worktrees = {
  multiSession: `worktree_${randomUUID()}`,
  secondWorkspace: `worktree_${randomUUID()}`,
  unverified: `worktree_${randomUUID()}`,
  nullCacheRow: `worktree_${randomUUID()}`,
  deletionStarted: `worktree_${randomUUID()}`,
  completedDeletion: `worktree_${randomUUID()}`,
  otherOwner: `worktree_${randomUUID()}`,
  mixedTenant: `worktree_${randomUUID()}`,
  branchOpenOutranksVerifiedOpen: `worktree_${randomUUID()}`,
  verifiedOpenOutranksBranchClosed: `worktree_${randomUUID()}`,
  branchClosedOutranksVerifiedClosed: `worktree_${randomUUID()}`,
  verifiedHigherNumberWins: `worktree_${randomUUID()}`,
  branchDraftOutranksClosed: `worktree_${randomUUID()}`,
  branchOpenOutranksClosed: `worktree_${randomUUID()}`,
  verifiedDraftOutranksClosed: `worktree_${randomUUID()}`,
  verifiedOpenOutranksClosed: `worktree_${randomUUID()}`,
  preManifestNullSession: `worktree_${randomUUID()}`,
  removedMember: `worktree_${randomUUID()}`,
  softDeletedOrganization: `worktree_${randomUUID()}`,
};
const organizationA = randomUUID();
const organizationB = randomUUID();
const organizationRemovedMember = randomUUID();
const organizationSoftDeleted = randomUUID();
const personal = (workspaceId: string) =>
  workspacePullRequestKey({ workspaceId, organizationId: null });
const sessionIds: string[] = [];
const headSha = 'a'.repeat(40);

function observations() {
  return {
    version: 1,
    headSha,
    checks: [
      {
        key: 'check:1:test',
        id: '1',
        attempt: 1,
        at: '2026-10-21T12:00:00Z',
        phase: 2,
        failed: false,
        outcome: 'passed',
      },
    ],
    threads: [],
    threadsObserved: true,
    threadsUnknown: false,
    checksTruncated: false,
    threadsTruncated: false,
    checksObserved: true,
    checksComplete: true,
    threadsComplete: true,
    unavailable: [],
  };
}

async function insertSession(values: {
  worktreeId: string;
  userId: string;
  gitBranch?: string;
  prUrl?: string;
  prNumber?: number;
  prLinkVerifiedAt?: string;
  organizationId?: string;
  cloudAgentSessionId?: string | null;
}) {
  const sessionId = `ses_${randomUUID().replace(/-/g, '').slice(0, 26)}`;
  sessionIds.push(sessionId);
  await client.db.insert(cli_sessions_v2).values({
    session_id: sessionId,
    cloud_agent_session_id:
      values.cloudAgentSessionId === undefined
        ? `workspace_${randomUUID()}`
        : values.cloudAgentSessionId,
    kilo_user_id: values.userId,
    organization_id: values.organizationId ?? null,
    cloud_agent_worktree_id: values.worktreeId,
    git_url: gitUrl,
    git_branch: values.gitBranch ?? branch,
    pr_url: values.prUrl ?? null,
    pr_number: values.prNumber ?? null,
    pr_link_verified_at: values.prLinkVerifiedAt ?? null,
  });
}

beforeAll(async () => {
  await client.db.insert(kilocode_users).values(
    [owner, otherUser].map(id => ({
      id,
      google_user_email: `${randomUUID()}@example.test`,
      google_user_name: 'Workspace PR fixture',
      google_user_image_url: '',
      stripe_customer_id: '',
    }))
  );
  await client.db.insert(organizations).values([
    { id: organizationA, name: 'Workspace PR fixture A' },
    { id: organizationB, name: 'Workspace PR fixture B' },
    { id: organizationRemovedMember, name: 'Workspace PR fixture removed member' },
    {
      id: organizationSoftDeleted,
      name: 'Workspace PR fixture soft deleted',
      deleted_at: new Date().toISOString(),
    },
  ]);
  await client.db.insert(organization_memberships).values([
    { organization_id: organizationA, kilo_user_id: owner, role: 'owner' },
    { organization_id: organizationSoftDeleted, kilo_user_id: owner, role: 'owner' },
  ]);
  await client.db.insert(cloud_agent_worktrees).values([
    {
      worktree_id: worktrees.mixedTenant,
      kilo_user_id: owner,
      organization_id: organizationA,
      git_url: gitUrl,
      git_branch: 'feature/mixed-tenant',
    },
    {
      worktree_id: worktrees.multiSession,
      kilo_user_id: owner,
      git_url: gitUrl,
      git_branch: branch,
    },
    {
      worktree_id: worktrees.secondWorkspace,
      kilo_user_id: owner,
      git_url: gitUrl,
      git_branch: branch,
    },
    {
      worktree_id: worktrees.unverified,
      kilo_user_id: owner,
      git_url: gitUrl,
      git_branch: `${branch}-unverified`,
    },
    {
      worktree_id: worktrees.nullCacheRow,
      kilo_user_id: owner,
      git_url: gitUrl,
      git_branch: 'feature/null-cache-row',
    },
    {
      worktree_id: worktrees.deletionStarted,
      kilo_user_id: owner,
      git_url: gitUrl,
      git_branch: 'feature/deletion-started',
      deletion_started_at: new Date(Date.now() - 60_000).toISOString(),
    },
    {
      worktree_id: worktrees.completedDeletion,
      kilo_user_id: owner,
      git_url: gitUrl,
      git_branch: branch,
      name: null,
      deletion_manifest: null,
      runtime_locations: [],
      deletion_started_at: new Date(Date.now() - 60_000).toISOString(),
      deletion_completed_at: new Date().toISOString(),
    },
    {
      worktree_id: worktrees.otherOwner,
      kilo_user_id: otherUser,
      git_url: gitUrl,
      git_branch: branch,
    },
    {
      worktree_id: worktrees.branchOpenOutranksVerifiedOpen,
      kilo_user_id: owner,
      git_url: gitUrl,
      git_branch: 'feature/rank-branch-open',
    },
    {
      worktree_id: worktrees.verifiedOpenOutranksBranchClosed,
      kilo_user_id: owner,
      git_url: gitUrl,
      git_branch: 'feature/rank-branch-closed',
    },
    {
      worktree_id: worktrees.branchClosedOutranksVerifiedClosed,
      kilo_user_id: owner,
      git_url: gitUrl,
      git_branch: 'feature/rank-branch-closed-2',
    },
    {
      worktree_id: worktrees.verifiedHigherNumberWins,
      kilo_user_id: owner,
      git_url: gitUrl,
      git_branch: 'feature/rank-no-branch-cache',
    },
    {
      worktree_id: worktrees.branchDraftOutranksClosed,
      kilo_user_id: owner,
      git_url: gitUrl,
      git_branch: 'feature/rank-branch-draft',
    },
    {
      worktree_id: worktrees.branchOpenOutranksClosed,
      kilo_user_id: owner,
      git_url: gitUrl,
      git_branch: 'feature/rank-branch-state',
    },
    {
      worktree_id: worktrees.verifiedDraftOutranksClosed,
      kilo_user_id: owner,
      git_url: gitUrl,
      git_branch: 'feature/rank-verified-draft',
    },
    {
      worktree_id: worktrees.verifiedOpenOutranksClosed,
      kilo_user_id: owner,
      git_url: gitUrl,
      git_branch: 'feature/rank-verified-open-state',
    },
    {
      worktree_id: worktrees.preManifestNullSession,
      kilo_user_id: owner,
      git_url: gitUrl,
      git_branch: 'feature/rank-pre-manifest-null',
    },
    {
      worktree_id: worktrees.removedMember,
      kilo_user_id: owner,
      organization_id: organizationRemovedMember,
      git_url: gitUrl,
      git_branch: 'feature/removed-member',
    },
    {
      worktree_id: worktrees.softDeletedOrganization,
      kilo_user_id: owner,
      organization_id: organizationSoftDeleted,
      git_url: gitUrl,
      git_branch: 'feature/soft-deleted-org',
    },
  ]);

  await client.db.insert(github_branch_pull_requests).values([
    {
      git_url: gitUrl,
      git_branch: 'feature/mixed-tenant',
      owned_by_organization_id: organizationA,
      pr_url: 'https://github.com/Kilo-Org/cloud/pull/321',
      pr_number: 321,
      pr_state: 'open',
      pr_title: 'Organization A PR',
      pr_head_sha: headSha,
      pr_observations: observations(),
      pr_review_decision: 'approved',
      review_decision_pending: false,
      pr_last_synced_at: '2026-10-21T12:00:00Z',
    },
    {
      git_url: gitUrl,
      git_branch: branch,
      owned_by_user_id: owner,
      pr_url: 'https://github.com/Kilo-Org/cloud/pull/142',
      pr_number: 142,
      pr_state: 'open',
      pr_title: 'Shared workspace PR',
      pr_head_sha: headSha,
      pr_observations: observations(),
      pr_review_decision: 'approved',
      review_decision_pending: false,
      pr_last_synced_at: '2026-10-21T12:00:00Z',
    },
    {
      git_url: gitUrl,
      git_branch: 'feature/unverified-link',
      owned_by_user_id: owner,
      pr_url: 'https://github.com/Kilo-Org/cloud/pull/777',
      pr_number: 777,
      pr_state: 'open',
      pr_title: 'Unverified link candidate',
      pr_head_sha: headSha,
      pr_observations: observations(),
      review_decision_pending: false,
      pr_last_synced_at: '2026-10-21T12:00:00Z',
    },
    {
      git_url: gitUrl,
      git_branch: 'feature/null-cache-row',
      owned_by_user_id: owner,
      pr_url: null,
      pr_number: 888,
      pr_state: 'open',
      pr_title: null,
      pr_head_sha: null,
      pr_observations: null,
      review_decision_pending: false,
      pr_last_synced_at: '2026-10-21T12:00:00Z',
    },
    {
      git_url: gitUrl,
      git_branch: 'feature/deletion-started',
      owned_by_user_id: owner,
      pr_url: 'https://github.com/Kilo-Org/cloud/pull/889',
      pr_number: 889,
      pr_state: 'open',
      pr_title: 'Deleting workspace PR',
      pr_head_sha: headSha,
      pr_observations: observations(),
      review_decision_pending: false,
      pr_last_synced_at: '2026-10-21T12:00:00Z',
    },
    {
      git_url: gitUrl,
      git_branch: branch,
      owned_by_user_id: otherUser,
      pr_url: 'https://github.com/Kilo-Org/cloud/pull/999',
      pr_number: 999,
      pr_state: 'open',
      pr_title: 'Other owner PR',
      pr_head_sha: headSha,
      pr_observations: observations(),
      review_decision_pending: false,
      pr_last_synced_at: '2026-10-21T12:00:00Z',
    },
    {
      git_url: gitUrl,
      git_branch: 'feature/rank-branch-open',
      owned_by_user_id: owner,
      pr_url: 'https://github.com/Kilo-Org/cloud/pull/101',
      pr_number: 101,
      pr_state: 'open',
      pr_title: 'Open branch PR',
      pr_head_sha: headSha,
      pr_observations: observations(),
      review_decision_pending: false,
      pr_last_synced_at: '2026-10-21T12:00:00Z',
    },
    {
      git_url: gitUrl,
      git_branch: 'feature/rank-verified-open-under-open',
      owned_by_user_id: owner,
      pr_url: 'https://github.com/Kilo-Org/cloud/pull/102',
      pr_number: 102,
      pr_state: 'open',
      pr_title: 'Verified open PR behind an open branch PR',
      pr_head_sha: headSha,
      pr_observations: observations(),
      review_decision_pending: false,
      pr_last_synced_at: '2026-10-21T12:00:00Z',
    },
    {
      git_url: gitUrl,
      git_branch: 'feature/rank-branch-closed',
      owned_by_user_id: owner,
      pr_url: 'https://github.com/Kilo-Org/cloud/pull/103',
      pr_number: 103,
      pr_state: 'closed',
      pr_title: 'Closed branch PR',
      pr_head_sha: headSha,
      pr_observations: observations(),
      review_decision_pending: false,
      pr_last_synced_at: '2026-10-21T12:00:00Z',
    },
    {
      git_url: gitUrl,
      git_branch: 'feature/rank-verified-open',
      owned_by_user_id: owner,
      pr_url: 'https://github.com/Kilo-Org/cloud/pull/104',
      pr_number: 104,
      pr_state: 'open',
      pr_title: 'Verified open PR over closed branch PR',
      pr_head_sha: headSha,
      pr_observations: observations(),
      review_decision_pending: false,
      pr_last_synced_at: '2026-10-21T12:00:00Z',
    },
    {
      git_url: gitUrl,
      git_branch: 'feature/rank-branch-closed-2',
      owned_by_user_id: owner,
      pr_url: 'https://github.com/Kilo-Org/cloud/pull/105',
      pr_number: 105,
      pr_state: 'closed',
      pr_title: 'Closed branch PR with lower number',
      pr_head_sha: headSha,
      pr_observations: observations(),
      review_decision_pending: false,
      pr_last_synced_at: '2026-10-21T12:00:00Z',
    },
    {
      git_url: gitUrl,
      git_branch: 'feature/rank-verified-closed',
      owned_by_user_id: owner,
      pr_url: 'https://github.com/Kilo-Org/cloud/pull/106',
      pr_number: 106,
      pr_state: 'closed',
      pr_title: 'Verified closed PR with higher number',
      pr_head_sha: headSha,
      pr_observations: observations(),
      review_decision_pending: false,
      pr_last_synced_at: '2026-10-21T12:00:00Z',
    },
    {
      git_url: gitUrl,
      git_branch: 'feature/rank-verified-107',
      owned_by_user_id: owner,
      pr_url: 'https://github.com/Kilo-Org/cloud/pull/107',
      pr_number: 107,
      pr_state: 'open',
      pr_title: 'Lower verified PR number',
      pr_head_sha: headSha,
      pr_observations: observations(),
      review_decision_pending: false,
      pr_last_synced_at: '2026-10-21T12:00:00Z',
    },
    {
      git_url: gitUrl,
      git_branch: 'feature/rank-verified-108',
      owned_by_user_id: owner,
      pr_url: 'https://github.com/Kilo-Org/cloud/pull/108',
      pr_number: 108,
      pr_state: 'open',
      pr_title: 'Higher verified PR number',
      pr_head_sha: headSha,
      pr_observations: observations(),
      review_decision_pending: false,
      pr_last_synced_at: '2026-10-21T12:00:00Z',
    },
    {
      git_url: gitUrl,
      git_branch: 'feature/rank-branch-draft',
      owned_by_user_id: owner,
      pr_url: 'https://github.com/Kilo-Org/cloud/pull/109',
      pr_number: 109,
      pr_state: 'draft',
      pr_title: 'Draft branch PR',
      pr_head_sha: headSha,
      pr_observations: observations(),
      review_decision_pending: false,
      pr_last_synced_at: '2026-10-21T12:00:00Z',
    },
    {
      git_url: gitUrl,
      git_branch: 'feature/rank-branch-draft',
      owned_by_user_id: owner,
      pr_url: 'https://github.com/Kilo-Org/cloud/pull/110',
      pr_number: 110,
      pr_state: 'closed',
      pr_title: 'Higher closed branch PR',
      pr_head_sha: headSha,
      pr_observations: observations(),
      review_decision_pending: false,
      pr_last_synced_at: '2026-10-21T12:00:00Z',
    },
    {
      git_url: gitUrl,
      git_branch: 'feature/rank-branch-state',
      owned_by_user_id: owner,
      pr_url: 'https://github.com/Kilo-Org/cloud/pull/111',
      pr_number: 111,
      pr_state: 'open',
      pr_title: 'Open branch PR over higher closed one',
      pr_head_sha: headSha,
      pr_observations: observations(),
      review_decision_pending: false,
      pr_last_synced_at: '2026-10-21T12:00:00Z',
    },
    {
      git_url: gitUrl,
      git_branch: 'feature/rank-branch-state',
      owned_by_user_id: owner,
      pr_url: 'https://github.com/Kilo-Org/cloud/pull/112',
      pr_number: 112,
      pr_state: 'closed',
      pr_title: 'Higher closed branch PR in mixed state',
      pr_head_sha: headSha,
      pr_observations: observations(),
      review_decision_pending: false,
      pr_last_synced_at: '2026-10-21T12:00:00Z',
    },
    {
      git_url: gitUrl,
      git_branch: 'feature/rank-verified-113',
      owned_by_user_id: owner,
      pr_url: 'https://github.com/Kilo-Org/cloud/pull/113',
      pr_number: 113,
      pr_state: 'draft',
      pr_title: 'Draft verified PR',
      pr_head_sha: headSha,
      pr_observations: observations(),
      review_decision_pending: false,
      pr_last_synced_at: '2026-10-21T12:00:00Z',
    },
    {
      git_url: gitUrl,
      git_branch: 'feature/rank-verified-114',
      owned_by_user_id: owner,
      pr_url: 'https://github.com/Kilo-Org/cloud/pull/114',
      pr_number: 114,
      pr_state: 'closed',
      pr_title: 'Higher closed verified PR',
      pr_head_sha: headSha,
      pr_observations: observations(),
      review_decision_pending: false,
      pr_last_synced_at: '2026-10-21T12:00:00Z',
    },
    {
      git_url: gitUrl,
      git_branch: 'feature/rank-verified-115',
      owned_by_user_id: owner,
      pr_url: 'https://github.com/Kilo-Org/cloud/pull/115',
      pr_number: 115,
      pr_state: 'open',
      pr_title: 'Open verified PR over higher closed one',
      pr_head_sha: headSha,
      pr_observations: observations(),
      review_decision_pending: false,
      pr_last_synced_at: '2026-10-21T12:00:00Z',
    },
    {
      git_url: gitUrl,
      git_branch: 'feature/rank-verified-116',
      owned_by_user_id: owner,
      pr_url: 'https://github.com/Kilo-Org/cloud/pull/116',
      pr_number: 116,
      pr_state: 'closed',
      pr_title: 'Higher closed verified PR in mixed state',
      pr_head_sha: headSha,
      pr_observations: observations(),
      review_decision_pending: false,
      pr_last_synced_at: '2026-10-21T12:00:00Z',
    },
    {
      git_url: gitUrl,
      git_branch: 'feature/rank-verified-117',
      owned_by_user_id: owner,
      pr_url: 'https://github.com/Kilo-Org/cloud/pull/117',
      pr_number: 117,
      pr_state: 'open',
      pr_title: 'Verified PR behind a null cloud agent session id',
      pr_head_sha: headSha,
      pr_observations: observations(),
      review_decision_pending: false,
      pr_last_synced_at: '2026-10-21T12:00:00Z',
    },
    {
      git_url: gitUrl,
      git_branch: 'feature/removed-member',
      owned_by_organization_id: organizationRemovedMember,
      pr_url: 'https://github.com/Kilo-Org/cloud/pull/401',
      pr_number: 401,
      pr_state: 'open',
      pr_title: 'Removed member organization PR',
      pr_head_sha: headSha,
      pr_observations: observations(),
      review_decision_pending: false,
      pr_last_synced_at: '2026-10-21T12:00:00Z',
    },
    {
      git_url: gitUrl,
      git_branch: 'feature/soft-deleted-org',
      owned_by_organization_id: organizationSoftDeleted,
      pr_url: 'https://github.com/Kilo-Org/cloud/pull/402',
      pr_number: 402,
      pr_state: 'open',
      pr_title: 'Soft-deleted organization PR',
      pr_head_sha: headSha,
      pr_observations: observations(),
      review_decision_pending: false,
      pr_last_synced_at: '2026-10-21T12:00:00Z',
    },
  ]);

  await insertSession({
    worktreeId: worktrees.multiSession,
    userId: owner,
    prUrl: 'https://github.com/Kilo-Org/cloud/pull/142',
    prNumber: 142,
    prLinkVerifiedAt: '2026-10-21T12:00:00Z',
  });
  await insertSession({
    worktreeId: worktrees.multiSession,
    userId: owner,
    prUrl: 'https://github.com/Kilo-Org/cloud/pull/142',
    prNumber: 142,
    prLinkVerifiedAt: '2026-10-21T12:00:00Z',
  });
  await insertSession({ worktreeId: worktrees.secondWorkspace, userId: owner });
  // One worktree ID with roots in two organizations; only organization A owns the worktree.
  for (const organizationId of [organizationA, organizationB]) {
    await insertSession({
      worktreeId: worktrees.mixedTenant,
      userId: owner,
      gitBranch: 'feature/mixed-tenant',
      organizationId,
    });
  }
  await insertSession({
    worktreeId: worktrees.unverified,
    userId: owner,
    gitBranch: 'feature/unverified-link',
    prUrl: 'https://github.com/Kilo-Org/cloud/pull/777',
    prNumber: 777,
  });
  await insertSession({
    worktreeId: worktrees.nullCacheRow,
    userId: owner,
    prUrl: 'https://github.com/Kilo-Org/cloud/pull/142',
    prNumber: 142,
    prLinkVerifiedAt: '2026-10-21T12:00:00Z',
  });
  await insertSession({ worktreeId: worktrees.deletionStarted, userId: owner });
  await insertSession({
    worktreeId: worktrees.completedDeletion,
    userId: owner,
    prUrl: 'https://github.com/Kilo-Org/cloud/pull/142',
    prNumber: 142,
    prLinkVerifiedAt: '2026-10-21T12:00:00Z',
  });
  await insertSession({
    worktreeId: worktrees.otherOwner,
    userId: otherUser,
    prUrl: 'https://github.com/Kilo-Org/cloud/pull/999',
    prNumber: 999,
    prLinkVerifiedAt: '2026-10-21T12:00:00Z',
  });
  await insertSession({
    worktreeId: worktrees.branchOpenOutranksVerifiedOpen,
    userId: owner,
    prUrl: 'https://github.com/Kilo-Org/cloud/pull/102',
    prNumber: 102,
    prLinkVerifiedAt: '2026-10-21T12:00:00Z',
  });
  await insertSession({
    worktreeId: worktrees.verifiedOpenOutranksBranchClosed,
    userId: owner,
    prUrl: 'https://github.com/Kilo-Org/cloud/pull/104',
    prNumber: 104,
    prLinkVerifiedAt: '2026-10-21T12:00:00Z',
  });
  await insertSession({
    worktreeId: worktrees.branchClosedOutranksVerifiedClosed,
    userId: owner,
    prUrl: 'https://github.com/Kilo-Org/cloud/pull/106',
    prNumber: 106,
    prLinkVerifiedAt: '2026-10-21T12:00:00Z',
  });
  await insertSession({
    worktreeId: worktrees.verifiedHigherNumberWins,
    userId: owner,
    prUrl: 'https://github.com/Kilo-Org/cloud/pull/107',
    prNumber: 107,
    prLinkVerifiedAt: '2026-10-21T12:00:00Z',
  });
  await insertSession({
    worktreeId: worktrees.verifiedHigherNumberWins,
    userId: owner,
    prUrl: 'https://github.com/Kilo-Org/cloud/pull/108',
    prNumber: 108,
    prLinkVerifiedAt: '2026-10-21T12:00:00Z',
  });
  await insertSession({
    worktreeId: worktrees.branchDraftOutranksClosed,
    userId: owner,
    prUrl: 'https://github.com/Kilo-Org/cloud/pull/102',
    prNumber: 102,
    prLinkVerifiedAt: '2026-10-21T12:00:00Z',
  });
  await insertSession({ worktreeId: worktrees.branchOpenOutranksClosed, userId: owner });
  await insertSession({
    worktreeId: worktrees.verifiedDraftOutranksClosed,
    userId: owner,
    prUrl: 'https://github.com/Kilo-Org/cloud/pull/113',
    prNumber: 113,
    prLinkVerifiedAt: '2026-10-21T12:00:00Z',
  });
  await insertSession({
    worktreeId: worktrees.verifiedDraftOutranksClosed,
    userId: owner,
    prUrl: 'https://github.com/Kilo-Org/cloud/pull/114',
    prNumber: 114,
    prLinkVerifiedAt: '2026-10-21T12:00:00Z',
  });
  await insertSession({
    worktreeId: worktrees.verifiedOpenOutranksClosed,
    userId: owner,
    prUrl: 'https://github.com/Kilo-Org/cloud/pull/115',
    prNumber: 115,
    prLinkVerifiedAt: '2026-10-21T12:00:00Z',
  });
  await insertSession({
    worktreeId: worktrees.verifiedOpenOutranksClosed,
    userId: owner,
    prUrl: 'https://github.com/Kilo-Org/cloud/pull/116',
    prNumber: 116,
    prLinkVerifiedAt: '2026-10-21T12:00:00Z',
  });
  // The first root keeps the pre-manifest workspace eligible; the second carries a null
  // cloud_agent_session_id and must not contribute a verified PR.
  await insertSession({ worktreeId: worktrees.preManifestNullSession, userId: owner });
  await insertSession({
    worktreeId: worktrees.preManifestNullSession,
    userId: owner,
    prUrl: 'https://github.com/Kilo-Org/cloud/pull/117',
    prNumber: 117,
    prLinkVerifiedAt: '2026-10-21T12:00:00Z',
    cloudAgentSessionId: null,
  });
  await insertSession({
    worktreeId: worktrees.removedMember,
    userId: owner,
    gitBranch: 'feature/removed-member',
    organizationId: organizationRemovedMember,
  });
  await insertSession({
    worktreeId: worktrees.softDeletedOrganization,
    userId: owner,
    gitBranch: 'feature/soft-deleted-org',
    organizationId: organizationSoftDeleted,
  });
});

afterAll(async () => {
  await client.db
    .delete(cli_sessions_v2)
    .where(inArray(cli_sessions_v2.cloud_agent_worktree_id, Object.values(worktrees)));
  await client.db
    .delete(cloud_agent_worktrees)
    .where(inArray(cloud_agent_worktrees.worktree_id, Object.values(worktrees)));
  await client.db
    .delete(github_branch_pull_requests)
    .where(inArray(github_branch_pull_requests.owned_by_user_id, [owner, otherUser]));
  await client.db
    .delete(github_branch_pull_requests)
    .where(
      inArray(github_branch_pull_requests.owned_by_organization_id, [
        organizationA,
        organizationB,
        organizationRemovedMember,
        organizationSoftDeleted,
      ])
    );
  await client.db
    .delete(organization_memberships)
    .where(
      inArray(organization_memberships.organization_id, [
        organizationA,
        organizationB,
        organizationRemovedMember,
        organizationSoftDeleted,
      ])
    );
  await client.db
    .delete(organizations)
    .where(
      inArray(organizations.id, [
        organizationA,
        organizationB,
        organizationRemovedMember,
        organizationSoftDeleted,
      ])
    );
  await client.db.delete(kilocode_users).where(inArray(kilocode_users.id, [owner, otherUser]));
  await client.pool.end();
});

describe('workspace PR projection against PostgreSQL', () => {
  it('returns one stable summary per workspace across multiple root sessions', async () => {
    const summaries = await readWorkspacePullRequestSummaries(
      { HYPERDRIVE: { connectionString } as Hyperdrive },
      {
        userId: owner,
        workspaces: [{ workspaceId: worktrees.multiSession, organizationId: null }],
      }
    );

    const summary = summaries.get(personal(worktrees.multiSession));
    expect(summary).toMatchObject({
      number: 142,
      title: 'Shared workspace PR',
      review: { decision: 'approved' },
      checks: { passed: 1, failed: 0, complete: true, available: true },
    });
  });

  it('keeps two workspaces distinct when they share one PR', async () => {
    const summaries = await readWorkspacePullRequestSummaries(
      { HYPERDRIVE: { connectionString } as Hyperdrive },
      {
        userId: owner,
        workspaces: [
          { workspaceId: worktrees.multiSession, organizationId: null },
          { workspaceId: worktrees.secondWorkspace, organizationId: null },
        ],
      }
    );

    expect(summaries.get(personal(worktrees.multiSession))?.number).toBe(142);
    expect(summaries.get(personal(worktrees.secondWorkspace))?.number).toBe(142);
  });

  it('never projects an unverified link', async () => {
    const summaries = await readWorkspacePullRequestSummaries(
      { HYPERDRIVE: { connectionString } as Hyperdrive },
      {
        userId: owner,
        workspaces: [{ workspaceId: worktrees.unverified, organizationId: null }],
      }
    );

    expect(summaries.has(personal(worktrees.unverified))).toBe(false);
  });

  it('skips a branch cache row that cannot produce a summary', async () => {
    const summaries = await readWorkspacePullRequestSummaries(
      { HYPERDRIVE: { connectionString } as Hyperdrive },
      {
        userId: owner,
        workspaces: [{ workspaceId: worktrees.nullCacheRow, organizationId: null }],
      }
    );

    expect(summaries.get(personal(worktrees.nullCacheRow))?.number).toBe(142);
  });

  it('keeps the branch PR while deletion has started but not completed', async () => {
    const summaries = await readWorkspacePullRequestSummaries(
      { HYPERDRIVE: { connectionString } as Hyperdrive },
      {
        userId: owner,
        workspaces: [{ workspaceId: worktrees.deletionStarted, organizationId: null }],
      }
    );

    expect(summaries.get(personal(worktrees.deletionStarted))?.number).toBe(889);
  });

  it('does not project a completed-deletion workspace', async () => {
    const summaries = await readWorkspacePullRequestSummaries(
      { HYPERDRIVE: { connectionString } as Hyperdrive },
      {
        userId: owner,
        workspaces: [{ workspaceId: worktrees.completedDeletion, organizationId: null }],
      }
    );

    expect(summaries.has(personal(worktrees.completedDeletion))).toBe(false);
  });

  it("does not read another owner's workspace", async () => {
    const summaries = await readWorkspacePullRequestSummaries(
      { HYPERDRIVE: { connectionString } as Hyperdrive },
      {
        userId: owner,
        workspaces: [{ workspaceId: worktrees.otherOwner, organizationId: null }],
      }
    );

    expect(summaries.size).toBe(0);
  });

  it("never gives one tenant's workspace another tenant's PR", async () => {
    const read = (organizationId: string) =>
      readWorkspacePullRequestSummaries(
        { HYPERDRIVE: { connectionString } as Hyperdrive },
        { userId: owner, workspaces: [{ workspaceId: worktrees.mixedTenant, organizationId }] }
      );

    expect((await read(organizationB)).size).toBe(0);
    const summaries = await read(organizationA);
    expect(
      summaries.get(
        workspacePullRequestKey({
          workspaceId: worktrees.mixedTenant,
          organizationId: organizationA,
        })
      )
    ).toMatchObject({ number: 321, title: 'Organization A PR' });
  });

  it('does not return organization PR metadata without active organization access', async () => {
    const read = (workspaceId: string, organizationId: string) =>
      readWorkspacePullRequestSummaries(
        { HYPERDRIVE: { connectionString } as Hyperdrive },
        { userId: owner, workspaces: [{ workspaceId, organizationId }] }
      );

    expect((await read(worktrees.removedMember, organizationRemovedMember)).size).toBe(0);
    expect((await read(worktrees.softDeletedOrganization, organizationSoftDeleted)).size).toBe(0);
  });

  it('ranks open and draft PRs over closed ones and branch PRs over verified links', async () => {
    const read = (workspaceId: string) =>
      readWorkspacePullRequestSummaries(
        { HYPERDRIVE: { connectionString } as Hyperdrive },
        { userId: owner, workspaces: [{ workspaceId, organizationId: null }] }
      );

    // An open branch PR beats a verified open PR.
    expect(
      (await read(worktrees.branchOpenOutranksVerifiedOpen)).get(
        personal(worktrees.branchOpenOutranksVerifiedOpen)
      )?.number
    ).toBe(101);
    // An open verified PR beats a closed branch PR.
    expect(
      (await read(worktrees.verifiedOpenOutranksBranchClosed)).get(
        personal(worktrees.verifiedOpenOutranksBranchClosed)
      )?.number
    ).toBe(104);
    // Equal status keeps the branch PR even when the verified PR has a higher number.
    expect(
      (await read(worktrees.branchClosedOutranksVerifiedClosed)).get(
        personal(worktrees.branchClosedOutranksVerifiedClosed)
      )?.number
    ).toBe(105);
    // Remaining verified-link ties pick the higher PR number.
    expect(
      (await read(worktrees.verifiedHigherNumberWins)).get(
        personal(worktrees.verifiedHigherNumberWins)
      )?.number
    ).toBe(108);
    // A draft branch PR outranks a higher closed branch PR and a verified open PR.
    expect(
      (await read(worktrees.branchDraftOutranksClosed)).get(
        personal(worktrees.branchDraftOutranksClosed)
      )?.number
    ).toBe(109);
    // An open branch PR outranks a higher closed branch PR from the same source.
    expect(
      (await read(worktrees.branchOpenOutranksClosed)).get(
        personal(worktrees.branchOpenOutranksClosed)
      )?.number
    ).toBe(111);
    // A draft verified PR outranks a higher closed verified PR.
    expect(
      (await read(worktrees.verifiedDraftOutranksClosed)).get(
        personal(worktrees.verifiedDraftOutranksClosed)
      )?.number
    ).toBe(113);
    // An open verified PR outranks a higher closed verified PR.
    expect(
      (await read(worktrees.verifiedOpenOutranksClosed)).get(
        personal(worktrees.verifiedOpenOutranksClosed)
      )?.number
    ).toBe(115);
  });

  it('excludes a verified link from a null cloud agent session on a pre-manifest workspace', async () => {
    const summaries = await readWorkspacePullRequestSummaries(
      { HYPERDRIVE: { connectionString } as Hyperdrive },
      {
        userId: owner,
        workspaces: [{ workspaceId: worktrees.preManifestNullSession, organizationId: null }],
      }
    );

    expect(summaries.has(personal(worktrees.preManifestNullSession))).toBe(false);
  });

  it('deduplicates repeated workspace targets', async () => {
    const summaries = await readWorkspacePullRequestSummaries(
      { HYPERDRIVE: { connectionString } as Hyperdrive },
      {
        userId: owner,
        workspaces: [
          { workspaceId: worktrees.multiSession, organizationId: null },
          { workspaceId: worktrees.multiSession, organizationId: null },
        ],
      }
    );

    expect([...summaries.keys()]).toEqual([personal(worktrees.multiSession)]);
    expect(summaries.get(personal(worktrees.multiSession))?.number).toBe(142);
  });
});
