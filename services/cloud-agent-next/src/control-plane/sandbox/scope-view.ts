import type { SessionCredentialGrant } from '../../sandbox-control/session-credentials.js';
import type { ScopeHandleRoute } from './scope-handle-resolution.js';

/**
 * The authorization view the Session DO returns with a resolved adopted handle.
 * `memberRootKiloSessionIds` are the canonical grant's member roots whose route
 * currently exists and has not failed; `expectedOrganizationId` is explicit null
 * for a personal scope. The facade reads it to choose the membership-checked
 * public path or the child v2 path.
 */
export type ScopeGrantView = {
  scopeId: string;
  expectedOrganizationId: string | null;
  memberRootKiloSessionIds: string[];
  /**
   * The active member roots and their own Cloud Agent sessions, so an upload for a sibling
   * chat's kilo session reads that chat's Session Sync lease instead of the handle owner's.
   */
  memberRoots: { kiloSessionId: string; cloudAgentSessionId: string }[];
};

/** A member still backed by a live (non-failed) route at the grant's directory. */
export function isActiveScopeMember(
  member: SessionCredentialGrant['members'][number],
  route: ScopeHandleRoute | undefined,
  grant: SessionCredentialGrant
): boolean {
  return (
    route !== undefined &&
    route.state !== 'failed' &&
    route.spec.kiloSessionId === member.kiloSessionId &&
    route.spec.directory === grant.directory
  );
}

export function buildScopeGrantView(
  grant: SessionCredentialGrant,
  routes: readonly ScopeHandleRoute[]
): ScopeGrantView {
  const memberRootKiloSessionIds: string[] = [];
  const memberRoots: ScopeGrantView['memberRoots'] = [];
  for (const member of grant.members) {
    const route = routes.find(candidate => candidate.sessionId === member.sessionId);
    if (!isActiveScopeMember(member, route, grant)) continue;
    memberRootKiloSessionIds.push(member.kiloSessionId);
    memberRoots.push({
      kiloSessionId: member.kiloSessionId,
      cloudAgentSessionId: member.sessionId,
    });
  }
  return {
    scopeId: grant.scopeId,
    expectedOrganizationId: grant.orgId ?? null,
    memberRootKiloSessionIds,
    memberRoots,
  };
}
