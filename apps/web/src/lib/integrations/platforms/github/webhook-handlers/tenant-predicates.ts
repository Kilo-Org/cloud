import { and, eq, isNull } from 'drizzle-orm';
import {
  cli_sessions_v2,
  cloud_agent_worktrees,
  github_branch_pull_requests,
} from '@kilocode/db/schema';

/**
 * Identity of the GitHub installation that delivered a webhook. The cache
 * row is written under this owner so a webhook from one tenant can never
 * populate PR metadata read by another tenant.
 */
export type WebhookInstallationOwner =
  | { kind: 'organization'; organizationId: string }
  | { kind: 'user'; userId: string };

export function tenantSessionPredicate(owner: WebhookInstallationOwner) {
  return owner.kind === 'organization'
    ? eq(cli_sessions_v2.organization_id, owner.organizationId)
    : and(isNull(cli_sessions_v2.organization_id), eq(cli_sessions_v2.kilo_user_id, owner.userId));
}

export function tenantWorktreePredicate(owner: WebhookInstallationOwner) {
  return owner.kind === 'organization'
    ? eq(cloud_agent_worktrees.organization_id, owner.organizationId)
    : and(
        isNull(cloud_agent_worktrees.organization_id),
        eq(cloud_agent_worktrees.kilo_user_id, owner.userId)
      );
}

export function tenantCachePredicate(owner: WebhookInstallationOwner) {
  return owner.kind === 'organization'
    ? and(
        eq(github_branch_pull_requests.owned_by_organization_id, owner.organizationId),
        isNull(github_branch_pull_requests.owned_by_user_id)
      )
    : and(
        isNull(github_branch_pull_requests.owned_by_organization_id),
        eq(github_branch_pull_requests.owned_by_user_id, owner.userId)
      );
}
