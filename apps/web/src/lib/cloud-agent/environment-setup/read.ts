import type { CloudAgentEnvironmentSetupRun } from '@kilocode/db/schema';
import {
  getEnvironmentNames,
  getEnvironments,
  isOpenSetupRunStatus,
  type EnvironmentOwner,
  type EnvironmentResponse,
} from '@kilocode/cloud-agent-profile';
import { db } from '@kilocode/web-shared/lib/drizzle';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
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

async function readEnvironments(
  ids: Array<string | null>,
  owner: EnvironmentOwner
): Promise<Map<string, EnvironmentResponse>> {
  const environmentIds = ids.filter((id): id is string => id !== null);
  if (environmentIds.length === 0) return new Map();
  return getEnvironments(db, environmentIds, owner);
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

function environmentNameOf(
  run: CloudAgentEnvironmentSetupRun,
  names: ReadonlyMap<string, string>
): string | null {
  const draftId = environmentIdOf(run, 'draft');
  if (draftId) {
    const draftName = names.get(draftId);
    if (draftName !== undefined) return draftName;
  }
  const targetId = environmentIdOf(run, 'target');
  if (targetId) {
    const targetName = names.get(targetId);
    if (targetName !== undefined) return targetName;
  }
  return null;
}

/**
 * List responses only need environment names and never expose diffs or agent
 * state, so they read names without loading variables or computing diffs.
 */
export async function setupRunListResponses(
  runs: CloudAgentEnvironmentSetupRun[],
  owner: EnvironmentOwner
): Promise<SetupRunResponse[]> {
  if (runs.length === 0) return [];

  const environmentIds = new Set<string>();
  for (const run of runs) {
    for (const slot of ['draft', 'target'] as const) {
      const id = environmentIdOf(run, slot);
      if (id) environmentIds.add(id);
    }
  }

  if (environmentIds.size === 0) {
    return runs.map(run => toSetupRunListResponse(run, null));
  }

  const names = await getEnvironmentNames(db, [...environmentIds], owner);
  return runs.map(run => toSetupRunListResponse(run, environmentNameOf(run, names)));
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
