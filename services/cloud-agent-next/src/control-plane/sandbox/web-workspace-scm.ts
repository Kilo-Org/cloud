import type { SessionCredentialGrant } from '../../sandbox-control/session-credentials.js';
import type { ControlPlaneCredentialSource } from '../../shared/control-plane-protocol.js';
import {
  readWorkspaceScmGrant,
  writeWorkspaceScmGrant,
  workspaceScmGrantSchema,
  WorkspaceScmUnavailableError,
  type WorkspaceScmGrant,
  type WorkspaceScmDatabase,
} from './workspace-scm-grant.js';

export function withoutRepositories(grant: SessionCredentialGrant): SessionCredentialGrant {
  const {
    repository: _repository,
    scm: _scm,
    additionalRepositories: _additional,
    ...rest
  } = grant;
  return rest;
}

export function matchesWebWorkspace(workspace: WorkspaceScmGrant, grant: SessionCredentialGrant) {
  return (
    workspace.webDirectory === grant.directory &&
    workspace.workspaceId === grant.scopeId &&
    workspace.sandboxId === grant.sandboxId &&
    workspace.userId === grant.userId &&
    workspace.orgId === grant.orgId &&
    workspace.provider === grant.provider &&
    workspace.outboundContainerId === grant.outboundContainerId
  );
}

/** A transient view for validation, signing and wrapper frames. Admission reads the two owners separately. */
export function webRouteGrant(db: WorkspaceScmDatabase, grant: SessionCredentialGrant | null) {
  if (!grant || grant.repository) return grant;
  const workspace = readWorkspaceScmGrant(db);
  if (!workspace || !matchesWebWorkspace(workspace, grant)) return grant;
  const { repository, scm, additionalRepositories } = workspace;
  return {
    ...grant,
    repository,
    scm,
    ...(additionalRepositories ? { additionalRepositories } : {}),
  };
}

/** Check the web binding before issuance. Never infer workspace membership from a session id. */
export function webGrantForIssue(
  db: WorkspaceScmDatabase,
  source: ControlPlaneCredentialSource,
  stored: SessionCredentialGrant | undefined,
  allocationId: string | null
) {
  const workspace = readWorkspaceScmGrant(db);
  if (workspace?.webDirectory === undefined) return stored;
  if (
    !stored ||
    allocationId !== workspace.allocationId ||
    source.workspaceId !== workspace.workspaceId ||
    !matchesWebWorkspace(workspace, stored)
  )
    throw new WorkspaceScmUnavailableError();
  return webRouteGrant(db, stored) ?? undefined;
}

/** Publish only after all route checks pass. Older scopes keep their credentials until retirement. */
export function publishWebWorkspace(
  db: Pick<WorkspaceScmDatabase, 'insert'>,
  source: ControlPlaneCredentialSource | null,
  grant: SessionCredentialGrant,
  allocationId: string | null,
  previous: SessionCredentialGrant | null
) {
  if (!source?.workspaceId || !grant.scm || previous?.scm) return;
  if (!allocationId || source.workspaceId !== grant.scopeId)
    throw new WorkspaceScmUnavailableError();
  const {
    sandboxId,
    userId,
    orgId,
    provider,
    outboundContainerId,
    preparedAt,
    expiresAt,
    repository,
    scm,
    additionalRepositories,
  } = grant;
  writeWorkspaceScmGrant(
    db,
    workspaceScmGrantSchema.parse({
      workspaceId: source.workspaceId,
      webDirectory: grant.directory,
      allocationId,
      sandboxId,
      userId,
      orgId,
      provider,
      outboundContainerId,
      containmentEnabled: true,
      preparedAt,
      expiresAt,
      repository,
      scm,
      additionalRepositories,
    })
  );
}
