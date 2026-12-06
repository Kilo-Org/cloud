import { MOBILE_SCOPES } from './uts-config';
import { MOBILE_UTS_PROCEDURE_SCOPES } from './uts-procedure-scopes';

/** The mobile link's opted-in procedures, grouped by the scope its grant holds. */
export function mobileUtsProcedureScopes(): ReadonlyMap<string, ReadonlySet<string>> {
  const grantScopes = new Set<string>(MOBILE_SCOPES);
  const groups = new Map<string, Set<string>>();
  for (const [path, scope] of Object.entries(MOBILE_UTS_PROCEDURE_SCOPES)) {
    if (grantScopes.has(scope)) {
      const paths = groups.get(scope) ?? new Set<string>();
      paths.add(path);
      groups.set(scope, paths);
    }
  }
  return groups;
}

/** Every procedure path the mobile UTS link routes, in any scope. */
export function mobileUtsRoutedProcedures(): ReadonlySet<string> {
  const paths = new Set<string>();
  for (const scoped of mobileUtsProcedureScopes().values()) {
    for (const path of scoped) {
      paths.add(path);
    }
  }
  return paths;
}

/**
 * The procedures the receiver admits only for the organization their token is bound to
 * (`utsOrganizationBound` on the Web procedure): the organization Cloud Agent session surface.
 * A personal token is refused there, so the link mints an organization-bound token when every call
 * in a batch is one of these and an organization is selected. The hosted repository picker stays
 * account-only: it authorizes the organization from its own input, so a personal token suffices.
 * Kept in step with those procedures' `meta` in the Web routers.
 */
const ORGANIZATION_BOUND_PROCEDURE_PATHS = {
  'organizations.cloudAgentNext.answerPermission': true,
  'organizations.cloudAgentNext.answerQuestion': true,
  'organizations.cloudAgentNext.cancelQueuedMessage': true,
  'organizations.cloudAgentNext.createPreview': true,
  'organizations.cloudAgentNext.getAttachmentUploadUrl': true,
  'organizations.cloudAgentNext.getPendingInteractions': true,
  'organizations.cloudAgentNext.getSession': true,
  'organizations.cloudAgentNext.getWorkspaceSnapshotRecovery': true,
  'organizations.cloudAgentNext.getWorktreeChanges': true,
  'organizations.cloudAgentNext.getWorktreeFile': true,
  'organizations.cloudAgentNext.initiateFromPreparedSession': true,
  'organizations.cloudAgentNext.interruptSession': true,
  'organizations.cloudAgentNext.listPreviewServices': true,
  'organizations.cloudAgentNext.prepareSession': true,
  'organizations.cloudAgentNext.refreshWorktreeChanges': true,
  'organizations.cloudAgentNext.rejectQuestion': true,
  'organizations.cloudAgentNext.releasePendingUploads': true,
  'organizations.cloudAgentNext.removeWorkspaceSnapshot': true,
  'organizations.cloudAgentNext.sendMessage': true,
};

/** The same set as a lookup, for the link's per-request token decision. */
export const MOBILE_UTS_ORGANIZATION_BOUND_PROCEDURES: ReadonlySet<string> = new Set(
  Object.keys(ORGANIZATION_BOUND_PROCEDURE_PATHS)
);

export { MOBILE_UTS_PROCEDURE_SCOPES };
