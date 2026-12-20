import { withTimeout } from '@kilocode/worker-utils';
import { readSandboxV1Allowlist } from '@kilocode/uts-contracts';
import { preflightIsolatedReadOnlyWorkspaceScm } from '../control-plane/sandbox/workspace-scm.js';
import { ScmCapabilityIssueError } from '../scm-broker/failure.js';
import { supportsIsolatedReadOnlyRepository } from '../sandbox-control/cloudflare-containers-provider.js';
import { hashToSandboxId } from '../sandbox-id.js';
import { isolatedReadOnlyRepositorySchema } from '../shared/isolated-repository.js';
import type { Env } from '../types.js';
import { forbidden, invalid, unavailable } from './errors.js';
import type { CreateSandboxInput } from './workspaces.js';
import type { IsolatedRepositoryAuthority } from '../control-plane/sandbox/workspace-spec.js';

export function isolatedRepositoryRequest(
  input: CreateSandboxInput,
  orgId: string | null
): { organizationId: string; repository: string } {
  if (orgId === null) {
    throw forbidden(
      'organization_required',
      'Isolated repository sandboxes require an organization'
    );
  }
  const repository = input.repositories?.[0];
  if (
    input.repositoryPolicy !== 'isolated-read-only' ||
    (input.provider !== undefined && input.provider !== 'kilo-managed') ||
    input.environmentId !== undefined ||
    input.profileId !== undefined ||
    input.repositories?.length !== 1 ||
    repository?.platform !== 'github' ||
    repository.branch === undefined ||
    !isolatedReadOnlyRepositorySchema.safeParse(repository.fullName).success
  ) {
    throw invalid(
      'invalid_repository_policy',
      'Isolated read-only requires one GitHub repository with an explicit branch, kilo-managed compute and no environment or profile'
    );
  }
  return { organizationId: orgId, repository: repository.fullName.toLowerCase() };
}

export async function assertIsolatedRepositoryControls(
  env: Env,
  input: { organizationId: string; userId: string; repository: string },
  pin?: IsolatedRepositoryAuthority,
  sandboxId?: string
): Promise<IsolatedRepositoryAuthority> {
  if (
    env.ENVIRONMENT !== 'development' ||
    !readSandboxV1Allowlist(env.SANDBOX_V1_ENABLED_IDS).ids.has(input.organizationId)
  ) {
    throw forbidden(
      'repository_policy_not_enabled',
      'Isolated repository sandboxes require an explicitly admitted development organization'
    );
  }
  const controlsUnavailable = () =>
    unavailable(
      'repository_policy_unavailable',
      'The required repository and runtime controls are unavailable',
      2
    );
  try {
    const target =
      sandboxId ?? (await hashToSandboxId('sandbox-v1-isolated-repository-preflight', 'ses'));
    if (
      !(await withTimeout(
        supportsIsolatedReadOnlyRepository(env, target),
        4_000,
        'Provider capability check timed out'
      ))
    ) {
      throw controlsUnavailable();
    }
    return await preflightIsolatedReadOnlyWorkspaceScm(env, {
      ...input,
      ...(pin === undefined
        ? {}
        : { expectedIntegrationId: pin.integrationId, repositoryId: pin.repositoryId }),
    });
  } catch (error) {
    if (
      error instanceof ScmCapabilityIssueError &&
      error.kind === 'denied' &&
      !error.ambiguousInstallation
    ) {
      throw forbidden(
        'repository_not_authorized',
        'The organization cannot use read-only access to this repository'
      );
    }
    throw controlsUnavailable();
  }
}
