import { withAwsSetupOwner } from '@kilocode/worker-utils/aws-onboarding';
import {
  getAwsEc2AllocationInstanceType,
  getSandboxAllocationInstance,
  getSandboxAllocationProvider,
  normalizeSandboxAllocation,
  sandboxAllocationSchema,
} from '@kilocode/worker-utils/sandbox-allocation';
import { z } from 'zod';
import {
  buildWorkspaceSandboxBillingInput,
  type SandboxBillingInput,
} from '../../container-usage-context.js';
import type { SessionEnvironmentReference } from '../../environment-build/reference.js';
import { sandboxProviderConfigurationSchema } from '../../sandbox-control/provider.js';
import { SandboxProviderBindingSchema } from '../../sandbox-provider-binding.js';
import {
  SANDBOX_FILE_PATH_MAX_DEPTH,
  WORKSPACE_ROOT_ALIAS,
  parseWorkspacePath,
} from '../../shared/control-plane-protocol.js';
import { isRetiredSandboxProvider } from '../../shared/sandbox-provider.js';
import {
  environmentWorkspaceDirectory,
  ISOLATED_CONTAINER_WORKSPACE_PATH,
} from '../../shared/environment-workspace.js';
import { getWorktreeWorkspacePath } from '../../workspace.js';
import { internalProviderOf } from '../../sandbox-v1-catalog.js';
import type { EnsureAllocationInput } from './provider-pin.js';
import { isSandboxV1Workspace, type WorkspaceSpecRecord } from './workspace-spec.js';

/**
 * Where a Sandbox v1 workspace lives and what it launches on, derived from its stored record. The
 * record owns every placement decision: a caller may attach to a workspace, never re-place it.
 */

/**
 * The directory a workspace owns. A workspace created from an environment uses
 * the layout that environment's build and snapshot use; every other workspace
 * keeps the worktree path derived from its identity.
 */
export function workspaceDirectory(
  workspaceId: string,
  owner: { userId: string; orgId: string | null },
  environment: SessionEnvironmentReference | null
): string {
  if (environment !== null) {
    return environmentWorkspaceDirectory({
      sessionDirectory: ISOLATED_CONTAINER_WORKSPACE_PATH,
      environment,
    });
  }
  return getWorktreeWorkspacePath(
    owner.orgId ?? undefined,
    owner.userId,
    workspaceId as Parameters<typeof getWorktreeWorkspacePath>[2]
  );
}
/**
 * Points a process at the workspace root. The wrapper confines `cwd` to the
 * workspace; the DO rejects an explicit path that leaves it before the frame.
 */
export function workspaceCwd(input: string | undefined, directory: string): string | undefined {
  if (input === undefined) return undefined;
  const root = directory.replace(/\/+$/, '');
  if (input === root || input === WORKSPACE_ROOT_ALIAS || input === '/') return undefined;
  const relative =
    input.startsWith(`${root}/`) && root !== ''
      ? input.slice(root.length + 1)
      : input.startsWith(`${WORKSPACE_ROOT_ALIAS}/`)
        ? input.slice(WORKSPACE_ROOT_ALIAS.length + 1)
        : input;
  if (relative.startsWith('/')) {
    throw new Error('The working directory is outside the workspace');
  }
  const parsed = parseWorkspacePath(relative, SANDBOX_FILE_PATH_MAX_DEPTH);
  if (!parsed.ok) throw new Error('The working directory is outside the workspace');
  return parsed.value.segments.length === 0 ? undefined : parsed.value.relative;
}
const legacyByocSchema = withAwsSetupOwner({ credentialId: z.uuid() });

/**
 * The placement the workspace owns. Every launch path (adopt, prepare, wake,
 * status, chat) resolves it from this record and ignores a caller's selection,
 * so neither a wake nor a chat can move a BYOC workspace to another provider.
 */
export function workspacePlacementInput(
  workspace: WorkspaceSpecRecord | null,
  sandboxId: string
): EnsureAllocationInput {
  if (workspace === null || !isSandboxV1Workspace(workspace)) return {};
  const placement = workspace.spec.placement;
  const payer = workspace.spec.payer;
  const owner = workspace.spec.owner;
  const binding =
    workspace.spec.providerBinding === null
      ? null
      : SandboxProviderBindingSchema.safeParse(workspace.spec.providerBinding);
  if (binding !== null && !binding.success)
    throw new Error('The workspace provider binding is invalid');
  const bound = binding?.success === true ? binding.data : null;
  const requiredProvider = internalProviderOf(workspace.spec.provider);
  if (
    isRetiredSandboxProvider(requiredProvider) ||
    (bound !== null && isRetiredSandboxProvider(bound.kind))
  )
    throw new Error('The workspace provider binding is retired');
  if (bound !== null && bound.kind !== requiredProvider)
    throw new Error('The workspace provider binding conflicts with its provider');
  const placementProvider =
    placement.provider === undefined ? undefined : internalProviderOf(placement.provider);
  if (placementProvider !== undefined && placementProvider !== requiredProvider)
    throw new Error('The workspace placement conflicts with its provider');
  const provider = requiredProvider;
  const allocationName = placement.allocationName;
  const source = bound !== null && 'source' in bound ? bound.source : undefined;
  if (source !== undefined && source.kind !== 'byoc')
    throw new Error('The workspace provider binding is retired');
  const allocation = sandboxAllocationSchema.parse(workspace.spec.allocation);
  const normalized = normalizeSandboxAllocation(allocation);
  if (getSandboxAllocationProvider(normalized) !== provider)
    throw new Error('The workspace allocation conflicts with its provider');
  const derivedConfiguration = sandboxProviderConfigurationSchema.parse(
    provider === 'cloudflare-containers'
      ? { provider, instance: getSandboxAllocationInstance(normalized) }
      : { provider, instanceType: getAwsEc2AllocationInstanceType(normalized) }
  );
  if (
    placement.configuration !== undefined &&
    JSON.stringify(sandboxProviderConfigurationSchema.parse(placement.configuration)) !==
      JSON.stringify(derivedConfiguration)
  )
    throw new Error('The workspace placement configuration conflicts with its allocation');
  const legacyByoc =
    placement.byoc === undefined ? undefined : legacyByocSchema.parse(placement.byoc);
  const byoc = source ?? legacyByoc;
  const isolatedRepository =
    workspace.spec.repositoryPolicy === 'isolated-read-only'
      ? workspace.spec.repositories[0]
      : null;
  if (isolatedRepository === undefined) throw new Error('The isolated repository is missing');
  const sandboxKind = isolatedRepository === null ? placement.sandboxKind : undefined;
  return {
    provider,
    ...(allocationName === undefined ? {} : { allocationName }),
    ...(sandboxKind === undefined ? {} : { sandboxKind }),
    ...(byoc === undefined ? {} : { byoc }),
    configuration: derivedConfiguration,
    ...(placement.egressMode === undefined ? {} : { egressMode: placement.egressMode }),
    ...(placement.egressAllowlist === undefined
      ? {}
      : { egressAllowlist: placement.egressAllowlist }),
    ...(placement.egressAudit === undefined ? {} : { egressAudit: placement.egressAudit }),
    ...(isolatedRepository === null
      ? {}
      : { isolatedReadOnlyRepository: isolatedRepository.fullName }),
    billing: buildWorkspaceSandboxBillingInput({
      sandboxId: sandboxId as SandboxBillingInput['sandboxId'],
      workspaceId: workspace.workspaceId,
      subject: { type: payer.type, id: payer.id },
      actor: { type: 'user', id: owner.userId },
      origin: 'sandbox-v1',
      ...(sandboxKind === undefined ? {} : { sandboxKind }),
    }),
  };
}
