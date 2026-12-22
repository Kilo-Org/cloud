import type { CloudAgentEnvironmentSetupRun } from '@kilocode/db/schema';
import {
  getEnvironments,
  isOpenSetupRunStatus,
  type EnvironmentOwner,
  type EnvironmentResponse,
} from '@kilocode/cloud-agent-profile';
import { db } from '@kilocode/web-shared/lib/drizzle';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { TRPCError } from '@trpc/server';
import { toSetupRunResponse, type SetupRunAgentState } from './response';
import {
  readEnvironmentSetupUtsSession,
  usesEnvironmentSetupUtsRead,
  userCloudAgentClient,
} from './worker';

async function readEnvironments(
  ids: Array<string | null>,
  owner: EnvironmentOwner
): Promise<Map<string, EnvironmentResponse>> {
  const environmentIds = ids.filter((id): id is string => id !== null);
  if (environmentIds.length === 0) return new Map();
  try {
    return await getEnvironments(db, environmentIds, owner);
  } catch (error) {
    if (error instanceof TRPCError && error.code === 'NOT_FOUND') return new Map();
    throw error;
  }
}

function environmentIdOf(
  run: CloudAgentEnvironmentSetupRun,
  slot: 'draft' | 'target'
): string | null {
  return slot === 'draft'
    ? run.draft_environment_id
    : (run.published_environment_id ?? run.target_environment_id);
}

export async function setupRunResponses(
  runs: CloudAgentEnvironmentSetupRun[],
  owner: EnvironmentOwner,
  ctx?: TRPCContext,
  organizationId?: string
) {
  const environmentIds = new Set<string>();
  for (const run of runs) {
    for (const slot of ['draft', 'target'] as const) {
      const id = environmentIdOf(run, slot);
      if (id) environmentIds.add(id);
    }
  }
  const environments = await readEnvironments([...environmentIds], owner);
  return Promise.all(
    runs.map(async run => {
      const draftId = environmentIdOf(run, 'draft');
      const targetId = environmentIdOf(run, 'target');
      const draft = draftId ? (environments.get(draftId) ?? null) : null;
      const target = targetId ? (environments.get(targetId) ?? null) : null;
      return setupRunResponseWithEnvironments(run, draft, target, ctx, organizationId);
    })
  );
}

export async function setupRunResponse(
  run: CloudAgentEnvironmentSetupRun,
  owner: EnvironmentOwner,
  ctx?: TRPCContext,
  organizationId?: string
) {
  const [response] = await setupRunResponses([run], owner, ctx, organizationId);
  return response;
}

async function setupRunResponseWithEnvironments(
  run: CloudAgentEnvironmentSetupRun,
  draft: EnvironmentResponse | null,
  target: EnvironmentResponse | null,
  ctx?: TRPCContext,
  organizationId?: string
) {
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
