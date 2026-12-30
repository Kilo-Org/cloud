import type { inferRouterOutputs } from '@trpc/server';
import type {
  CloudAgentSessionId,
  FetchedSessionData,
  KiloSessionId,
} from '@kilocode/cloud-agent-sdk';
import type { RootRouter } from '@/routers/root-router';
import { normalizeAlias } from './session-config';

// The fields read here, so the server's unserialized result fits as well.
// Display-only metadata is optional so a lightweight prefetched row fits too.
type RuntimeStateResult = inferRouterOutputs<RootRouter>['cliSessionsV2']['getWithRuntimeState'];
type SessionWithRuntimeState = Pick<
  RuntimeStateResult,
  'cloud_agent_session_id' | 'organization_id' | 'runtimeState'
> & {
  cloud_agent_worktree_id: string | null;
} & Partial<
    Pick<
      RuntimeStateResult,
      'title' | 'git_url' | 'git_branch' | 'associatedPr' | 'total_cost_microdollars'
    >
  >;

/** The SDK's view of `cliSessionsV2.getWithRuntimeState`, for the browser and the server. */
export function toFetchedSessionData(
  kiloSessionId: KiloSessionId,
  session: SessionWithRuntimeState
): FetchedSessionData {
  const rs = session.runtimeState;
  return {
    kiloSessionId,
    cloudAgentSessionId: session.cloud_agent_session_id as CloudAgentSessionId | null,
    title: session.title ?? null,
    organizationId: session.organization_id,
    gitUrl: session.git_url ?? null,
    gitBranch: session.git_branch ?? rs?.branchName ?? null,
    worktreeId: session.cloud_agent_worktree_id ?? null,
    environmentId: rs?.environmentId ?? null,
    mode: normalizeAlias(rs?.mode),
    model: rs?.model ?? null,
    variant: rs?.variant ?? null,
    repository: rs?.githubRepo ?? null,
    isInitiated: Boolean(rs?.initiatedAt),
    isPreparingAsync: Boolean(rs && !rs.preparedAt),
    routeReady: rs?.routeReady,
    prompt: rs?.prompt ?? null,
    initialMessageId: rs?.initialMessageId ?? null,
    runtimeAgents: rs?.runtimeAgents,
    associatedPr: session.associatedPr ?? null,
    totalCostMicrodollars: session.total_cost_microdollars ?? null,
  };
}
