import type { CloudAgentEnvironmentSetupRun } from '@kilocode/db/schema';
import {
  getEnvironment,
  getEnvironmentNames,
  isOpenSetupRunStatus,
  type EnvironmentOwner,
  type EnvironmentResponse,
} from '@kilocode/cloud-agent-profile';
import { db } from '@kilocode/web-shared/lib/drizzle';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { TRPCError } from '@trpc/server';
import {
  toSetupRunListResponse,
  toSetupRunResponse,
  type SetupRunAgentState,
  type SetupRunResponse,
} from './response';
import {
  readEnvironmentSetupUtsSession,
  usesEnvironmentSetupUtsRead,
  userCloudAgentClient,
} from './worker';

async function readEnvironment(
  id: string | null,
  owner: EnvironmentOwner
): Promise<EnvironmentResponse | null> {
  if (!id) return null;
  try {
    return await getEnvironment(db, id, owner);
  } catch (error) {
    if (error instanceof TRPCError && error.code === 'NOT_FOUND') return null;
    throw error;
  }
}

export async function setupRunResponse(
  run: CloudAgentEnvironmentSetupRun,
  owner: EnvironmentOwner,
  ctx?: TRPCContext,
  organizationId?: string
) {
  const [draft, target] = await Promise.all([
    readEnvironment(run.draft_environment_id, owner),
    readEnvironment(run.published_environment_id ?? run.target_environment_id, owner),
  ]);
  let agentState: SetupRunAgentState | null = null;
  if (
    ctx &&
    run.cloud_agent_session_id &&
    isOpenSetupRunStatus(run.status) &&
    !['needs_input', 'publish_conflict'].includes(run.status)
  ) {
    agentState = { kind: 'unknown' };
    try {
      const session = usesEnvironmentSetupUtsRead(ctx, organizationId)
        ? await readEnvironmentSetupUtsSession(ctx, run.cloud_agent_session_id)
        : await (
            await userCloudAgentClient(ctx, organizationId)
          ).getSession(run.cloud_agent_session_id, organizationId);
      if (session.latestPreparation?.status === 'running' && session.execution === null) {
        agentState = { kind: 'working' };
      } else if (session.latestPreparation?.status === 'failed' && session.execution === null) {
        agentState = {
          kind: 'stopped',
          reason: session.latestPreparation.safeError ?? 'Session preparation failed',
        };
      } else if (session.execution === null) {
        if (run.status === 'running' || run.status === 'verifying') agentState = { kind: 'idle' };
      } else {
        switch (session.execution?.status) {
          case 'pending':
          case 'running':
            agentState = { kind: 'working' };
            break;
          case 'failed':
            agentState = { kind: 'stopped', reason: session.execution?.error ?? 'failed' };
            break;
          case 'interrupted':
            agentState = { kind: 'stopped', reason: 'interrupted' };
            break;
          case 'completed':
            if (run.status === 'running' || run.status === 'verifying')
              agentState = { kind: 'idle' };
        }
      }
    } catch {
      agentState = { kind: 'unknown' };
    }
  }
  return toSetupRunResponse(run, draft, target, agentState);
}

export async function setupRunListResponses(
  runs: readonly CloudAgentEnvironmentSetupRun[],
  owner: EnvironmentOwner
): Promise<SetupRunResponse[]> {
  if (runs.length === 0) return [];

  const environmentIds: string[] = [];
  for (const run of runs) {
    if (run.draft_environment_id) environmentIds.push(run.draft_environment_id);
    const targetId = run.published_environment_id ?? run.target_environment_id;
    if (targetId) environmentIds.push(targetId);
  }
  if (environmentIds.length === 0) {
    return runs.map(run => toSetupRunListResponse(run, null));
  }

  const names = await getEnvironmentNames(db, environmentIds, owner);
  return runs.map(run => {
    const draftName = run.draft_environment_id
      ? (names.get(run.draft_environment_id) ?? null)
      : null;
    const targetId = run.published_environment_id ?? run.target_environment_id;
    const targetName = targetId ? (names.get(targetId) ?? null) : null;
    return toSetupRunListResponse(run, draftName ?? targetName ?? null);
  });
}
