import type { CloudAgentEnvironmentSetupRun } from '@kilocode/db/schema';
import type {
  EnvironmentSetupNetworkRequest,
  EnvironmentSetupPendingVerification,
  EnvironmentSetupPreviousConfiguration,
  EnvironmentSetupRunStatus,
  EnvironmentSetupSecretRequest,
  EnvironmentSetupVerification,
  EnvironmentResponse,
} from '@kilocode/cloud-agent-profile';
import { environmentRepositoriesSchema } from '@kilocode/cloud-agent-profile';
import { buildSetupRunDiff, type SetupRunConfigView, type SetupRunDiff } from './diff';

export type SetupRunAgentState =
  | { kind: 'working' }
  | { kind: 'stopped'; reason: string }
  | { kind: 'idle' }
  | { kind: 'unknown' };

export type SetupRunResponse = {
  id: string;
  status: EnvironmentSetupRunStatus;
  statusReason: string | null;
  statusDetail: string | null;
  summary: string | null;
  requirements: string;
  model: string;
  variant: string | null;
  cloudAgentSessionId: string | null;
  kiloSessionId: string | null;
  draftEnvironmentId: string | null;
  targetEnvironmentId: string | null;
  publishedEnvironmentId: string | null;
  environmentName: string | null;
  publishedRevision: number | null;
  secretRequests: EnvironmentSetupSecretRequest[];
  networkRequests: EnvironmentSetupNetworkRequest[];
  generatedSecretKeys: string[];
  pendingVerification: EnvironmentSetupPendingVerification | null;
  lastVerification: EnvironmentSetupVerification | null;
  verificationCount: number;
  verificationLimit: number;
  canRevert: boolean;
  diff: SetupRunDiff | null;
  agentState: SetupRunAgentState | null;
  compactToken?: string;
  createdAt: string;
  updatedAt: string;
};

function repositoriesOf(environment: EnvironmentResponse): string[] {
  if (environment.repositories) {
    return environment.repositories.map(repository => repository.repoFullName);
  }
  return environment.repoFullName ? [environment.repoFullName] : [];
}

function configViewOfEnvironment(environment: EnvironmentResponse): SetupRunConfigView {
  return {
    script: environment.commands[0] ?? '',
    plainVars: Object.fromEntries(
      environment.plainVars.map(variable => [variable.key, variable.value] as const)
    ),
    secretKeys: environment.secretKeys,
    sandboxAllocation: environment.sandboxAllocation,
    egressMode: environment.egressMode,
    egressAllowlist: environment.egressAllowlist ?? [],
    requiredHosts: environment.egressRequiredHosts,
    repositories: repositoriesOf(environment),
  };
}

function configViewOfPreviousConfiguration(
  previous: EnvironmentSetupPreviousConfiguration | null
): SetupRunConfigView | null {
  if (previous === null) {
    return null;
  }

  const plainVars: Record<string, string> = {};
  const secretKeys: string[] = [];
  for (const variable of previous.vars) {
    if (variable.isSecret) {
      secretKeys.push(variable.key);
    } else {
      plainVars[variable.key] = variable.value;
    }
  }

  const repositories = environmentRepositoriesSchema.safeParse(previous.repositories);

  return {
    script: previous.commands[0] ?? '',
    plainVars,
    secretKeys,
    sandboxAllocation: previous.sandboxAllocation,
    egressMode: previous.egressMode,
    egressAllowlist: previous.egressAllowlist ?? [],
    requiredHosts: previous.egressRequiredHosts ?? [],
    repositories: repositories.success
      ? repositories.data.map(repository => repository.repoFullName)
      : [],
  };
}

function buildDiff(
  run: CloudAgentEnvironmentSetupRun,
  draft: EnvironmentResponse | null,
  target: EnvironmentResponse | null
): SetupRunDiff | null {
  if (run.status === 'published') {
    const published = draft ?? target;
    if (published === null) {
      return null;
    }
    const before =
      run.target_environment_id === null
        ? null
        : configViewOfPreviousConfiguration(run.data.previous_configuration);
    return buildSetupRunDiff(before, configViewOfEnvironment(published));
  }

  if (draft === null) {
    return null;
  }
  return buildSetupRunDiff(
    target === null ? null : configViewOfEnvironment(target),
    configViewOfEnvironment(draft)
  );
}

function canRevert(run: CloudAgentEnvironmentSetupRun): boolean {
  return (
    run.status === 'published' &&
    run.published_environment_id !== null &&
    (run.data.previous_configuration !== null || run.target_environment_id === null)
  );
}

function buildSetupRunResponse(
  run: CloudAgentEnvironmentSetupRun,
  environmentName: string | null,
  diff: SetupRunDiff | null,
  agentState: SetupRunAgentState | null,
  compactToken?: string
): SetupRunResponse {
  return {
    id: run.id,
    status: run.status,
    statusReason: run.data.status_reason,
    statusDetail: run.data.status_detail,
    summary: run.data.summary,
    requirements: run.data.requirements,
    model: run.data.model,
    variant: run.data.variant,
    cloudAgentSessionId: run.cloud_agent_session_id,
    kiloSessionId: run.data.kilo_session_id,
    draftEnvironmentId: run.draft_environment_id,
    targetEnvironmentId: run.target_environment_id,
    publishedEnvironmentId: run.published_environment_id,
    environmentName,
    publishedRevision: run.data.published_revision,
    secretRequests: run.data.secret_requests,
    networkRequests: run.data.network_requests,
    generatedSecretKeys: run.data.generated_secret_keys,
    pendingVerification: run.data.pending_verification,
    lastVerification: run.data.last_verification,
    verificationCount: run.verification_count,
    verificationLimit: run.verification_limit,
    canRevert: canRevert(run),
    diff,
    agentState,
    ...(compactToken !== undefined ? { compactToken } : {}),
    createdAt: new Date(run.created_at).toISOString(),
    updatedAt: new Date(run.updated_at).toISOString(),
  };
}

export function toSetupRunResponse(
  run: CloudAgentEnvironmentSetupRun,
  draft: EnvironmentResponse | null,
  target: EnvironmentResponse | null,
  agentState: SetupRunAgentState | null,
  compactToken?: string
): SetupRunResponse {
  return buildSetupRunResponse(
    run,
    (draft ?? target)?.name ?? null,
    buildDiff(run, draft, target),
    agentState,
    compactToken
  );
}

export function toSetupRunListResponse(
  run: CloudAgentEnvironmentSetupRun,
  environmentName: string | null,
  compactToken?: string
): SetupRunResponse {
  return buildSetupRunResponse(run, environmentName, null, null, compactToken);
}
