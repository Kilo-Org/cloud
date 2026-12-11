import { getWorkerDb } from '@kilocode/db/client';
import type {
  RegisterCloudAgentWorkspaceParams,
  RegisterCloudAgentWorkspaceResult,
} from '@kilocode/session-ingest-contracts';
import { registerCloudAgentWorkspace as registerCloudAgentWorkspaceRow } from '@kilocode/worker-utils/cloud-agent-worktree-db';
import type { Env } from '../env';

export const CLOUD_AGENT_WORKSPACE_REGISTRATION_REFUSED =
  'cloud_agent_workspace_registration_refused';

/** The Session Ingest RPC of the shared workspace registration, kept for its existing callers. */
export async function registerCloudAgentWorkspace(
  env: Env,
  params: RegisterCloudAgentWorkspaceParams
): Promise<RegisterCloudAgentWorkspaceResult> {
  const result = await registerCloudAgentWorkspaceRow(
    getWorkerDb(env.HYPERDRIVE.connectionString),
    params
  );
  if (result.status === 'rejected') {
    console.warn({ event: CLOUD_AGENT_WORKSPACE_REGISTRATION_REFUSED, reason: result.code });
  }
  return result;
}
