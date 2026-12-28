import { and, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { getWorkerDb, type WorkerDb } from '@kilocode/db/client';
import { cloud_agent_worktrees } from '@kilocode/db/schema';
import { hasOrganizationAccess, normalizeGitUrl } from '@kilocode/worker-utils';
import {
  cloudAgentWorktreeLocationSchema,
  registerCloudAgentWorkspaceSchema,
  type RegisterCloudAgentWorkspaceParams,
  type RegisterCloudAgentWorkspaceRejection,
  type RegisterCloudAgentWorkspaceResult,
} from '@kilocode/session-ingest-contracts';
import type { Env } from '../env';

export const CLOUD_AGENT_WORKSPACE_REGISTRATION_REFUSED =
  'cloud_agent_workspace_registration_refused';

function refuse(code: RegisterCloudAgentWorkspaceRejection): RegisterCloudAgentWorkspaceResult {
  console.warn({ event: CLOUD_AGENT_WORKSPACE_REGISTRATION_REFUSED, reason: code });
  return { status: 'rejected', code };
}

type RegistrationTx = Parameters<Parameters<WorkerDb['transaction']>[0]>[0];

async function isUsableStackParent(
  tx: RegistrationTx,
  input: RegisterCloudAgentWorkspaceParams,
  gitUrl: string | null
): Promise<boolean> {
  const parentWorktreeId = input.parentWorktreeId;
  if (parentWorktreeId === undefined) return true;
  if (parentWorktreeId === input.worktreeId || gitUrl === null) return false;
  const [parent] = await tx
    .select({ gitUrl: cloud_agent_worktrees.git_url })
    .from(cloud_agent_worktrees)
    .where(
      and(
        eq(cloud_agent_worktrees.worktree_id, parentWorktreeId),
        eq(cloud_agent_worktrees.kilo_user_id, input.kiloUserId),
        input.organizationId === undefined
          ? isNull(cloud_agent_worktrees.organization_id)
          : eq(cloud_agent_worktrees.organization_id, input.organizationId),
        isNull(cloud_agent_worktrees.deletion_started_at),
        isNull(cloud_agent_worktrees.deletion_completed_at)
      )
    )
    .limit(1);
  return parent?.gitUrl != null && normalizeGitUrl(parent.gitUrl) === gitUrl;
}

export async function registerCloudAgentWorkspace(
  env: Env,
  params: RegisterCloudAgentWorkspaceParams
): Promise<RegisterCloudAgentWorkspaceResult> {
  const input = registerCloudAgentWorkspaceSchema.parse(params);
  const db = getWorkerDb(env.HYPERDRIVE.connectionString);
  if (
    input.organizationId !== undefined &&
    !(await hasOrganizationAccess(db, {
      kiloUserId: input.kiloUserId,
      organizationId: input.organizationId,
    }))
  ) {
    return refuse('organization_access_denied');
  }

  const location = { sandboxId: input.sandboxId, provider: input.sandboxProvider };
  const gitUrl = input.gitUrl === undefined ? null : normalizeGitUrl(input.gitUrl);
  const gitBranch =
    gitUrl !== null && input.gitBranch !== input.baseBranch ? (input.gitBranch ?? null) : null;
  const organizationId = input.organizationId ?? null;
  const parentWorktreeId = input.parentWorktreeId ?? null;

  return db.transaction(async tx => {
    if (!(await isUsableStackParent(tx, input, gitUrl))) {
      return refuse('workspace_identity_conflict');
    }

    const [inserted] = await tx
      .insert(cloud_agent_worktrees)
      .values({
        worktree_id: input.worktreeId,
        kilo_user_id: input.kiloUserId,
        organization_id: organizationId,
        version: 2,
        runtime_locations: [location],
        name: input.name ?? null,
        git_url: gitUrl,
        git_branch: gitBranch,
        base_branch: input.baseBranch ?? null,
        base_sha: input.baseSha ?? null,
        parent_worktree_id: parentWorktreeId,
      })
      .onConflictDoNothing({ target: cloud_agent_worktrees.worktree_id })
      .returning({ worktreeId: cloud_agent_worktrees.worktree_id });
    if (inserted) return { status: 'ready', created: true };

    const [row] = await tx
      .select()
      .from(cloud_agent_worktrees)
      .where(eq(cloud_agent_worktrees.worktree_id, input.worktreeId))
      .for('update');
    if (
      !row ||
      row.kilo_user_id !== input.kiloUserId ||
      row.organization_id !== organizationId ||
      row.version !== 2
    ) {
      return refuse('workspace_identity_conflict');
    }
    if (row.deletion_started_at !== null) {
      return refuse('workspace_deleting');
    }

    const [initialLocation] = z
      .array(cloudAgentWorktreeLocationSchema)
      .parse(row.runtime_locations);
    // Sync and Restack may change the base fields after registration.
    if (
      initialLocation?.sandboxId !== location.sandboxId ||
      initialLocation.provider !== location.provider ||
      row.git_url !== gitUrl ||
      row.git_branch !== gitBranch ||
      row.parent_worktree_id !== parentWorktreeId
    ) {
      return refuse('workspace_identity_conflict');
    }
    return { status: 'ready', created: false };
  });
}
