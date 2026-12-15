import {
  getAwsEc2AllocationInstanceType,
  getSandboxAllocationInstance,
  getSandboxAllocationProvider,
  getSandboxAllocationResources,
  normalizeSandboxAllocation,
  sandboxAllocationSchema,
} from '@kilocode/worker-utils/sandbox-allocation';
import { sameByocSource } from '../../byoc/owner.js';
import type { ByocVercelSource } from '../../byoc/vercel-provider.js';
import {
  buildWorkspaceSandboxBillingInput,
  type SandboxBillingInput,
} from '../../container-usage-context.js';
import type { SessionEnvironmentReference } from '../../environment-build/reference.js';
import { logControlDiagnostic } from '../../sandbox-control/diagnostics.js';
import {
  sameProviderConfiguration,
  sandboxProviderConfigurationSchema,
} from '../../sandbox-control/provider.js';
import type { VercelProviderLocator } from '../../sandbox-control/vercel-provider.js';
import { SandboxProviderBindingSchema } from '../../sandbox-provider-binding.js';
import {
  environmentWorkspaceDirectory,
  ISOLATED_CONTAINER_WORKSPACE_PATH,
} from '../../shared/environment-workspace.js';
import type { AgentSandboxProvider } from '../../types.js';
import { getWorktreeWorkspacePath } from '../../workspace.js';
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
  if (input === root || input === '/workspace' || input === '/') return undefined;
  const relative =
    input.startsWith(`${root}/`) && root !== ''
      ? input.slice(root.length + 1)
      : input.startsWith('/workspace/')
        ? input.slice('/workspace/'.length)
        : input;
  const segments = relative.split('/').filter(Boolean);
  if (
    relative.startsWith('/') ||
    relative.includes('\0') ||
    relative.includes('\\') ||
    relative.length > 1024 ||
    segments.length > 64 ||
    segments.some(segment => segment === '.' || segment === '..')
  )
    throw new Error('The working directory is outside the workspace');
  return segments.length === 0 ? undefined : segments.join('/');
}
/**
 * Checks a caller's ensure input against the workspace placement. The stored
 * record owns every launch decision: a caller field that differs, or that the
 * record does not carry, is refused instead of merged.
 */
export function mergeWorkspaceEnsure(
  workspace: WorkspaceSpecRecord | null,
  sandboxId: string,
  input?: EnsureAllocationInput
): EnsureAllocationInput {
  const base = workspacePlacementInput(workspace, sandboxId);
  if (input === undefined) return base;
  const conflict = (field: string): never => {
    logControlDiagnostic(
      'sandbox_v1_placement_conflict',
      { sandboxId, workspaceId: workspace?.workspaceId, field },
      'warn'
    );
    throw new Error('The sandbox placement conflicts with the workspace record');
  };
  const differs = (left: unknown, right: unknown): boolean =>
    left !== undefined && right !== undefined && JSON.stringify(left) !== JSON.stringify(right);
  if (differs(base.provider, input.provider)) conflict('provider');
  if (differs(base.sandboxKind, input.sandboxKind)) conflict('sandboxKind');
  if (differs(base.allocationName, input.allocationName)) conflict('allocationName');
  if (
    base.configuration &&
    input.configuration &&
    !sameProviderConfiguration(base.configuration, input.configuration)
  )
    conflict('configuration');
  if (base.byoc && input.byoc && !sameByocSource(base.byoc, input.byoc)) conflict('byoc');
  if (differs(base.locator, input.locator)) conflict('locator');
  if (differs(base.egressMode, input.egressMode)) conflict('egressMode');
  if (differs(base.egressAllowlist, input.egressAllowlist)) conflict('egressAllowlist');
  if (differs(base.egressAudit, input.egressAudit)) conflict('egressAudit');
  // The stored placement owns every launch decision. A caller field the
  // record does not carry is still a new decision, so it is refused rather
  // than merged: a chat may attach, not re-place.
  for (const field of [
    'provider',
    'sandboxKind',
    'allocationName',
    'configuration',
    'byoc',
    'locator',
    'egressMode',
    'egressAllowlist',
    'egressAudit',
  ] as const) {
    if (input[field] !== undefined && base[field] === undefined) conflict(field);
  }
  return base;
}
/**
 * The placement the workspace owns. Every launch path (adopt, prepare, wake,
 * status) resolves it from this record, so waking a BYOC workspace cannot
 * replace its stored provider with the default pool.
 */
function workspacePlacementInput(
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
  const requiredProvider = internalWorkspaceProvider(workspace.spec.provider);
  if (bound?.kind === 'cloudflare') throw new Error('The workspace provider binding is retired');
  if (bound?.kind === 'vercel' && bound.source.kind !== 'byoc')
    throw new Error('The workspace provider binding is retired');
  if (bound !== null && bound.kind !== requiredProvider)
    throw new Error('The workspace provider binding conflicts with its provider');
  const placementProvider =
    placement.provider === undefined ? undefined : internalWorkspaceProvider(placement.provider);
  if (placementProvider !== undefined && placementProvider !== requiredProvider)
    throw new Error('The workspace placement conflicts with its provider');
  const provider = requiredProvider;
  const sandboxKind = placement.sandboxKind;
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
      : provider === 'aws-ec2'
        ? { provider, instanceType: getAwsEc2AllocationInstanceType(normalized) }
        : { provider, resources: getSandboxAllocationResources(normalized) }
  );
  if (
    placement.configuration !== undefined &&
    JSON.stringify(sandboxProviderConfigurationSchema.parse(placement.configuration)) !==
      JSON.stringify(derivedConfiguration)
  )
    throw new Error('The workspace placement configuration conflicts with its allocation');
  const byoc = source ?? placement.byoc;
  const locator = placement.locator;
  return {
    provider,
    ...(allocationName === undefined ? {} : { allocationName }),
    ...(sandboxKind === undefined ? {} : { sandboxKind }),
    ...(byoc === undefined ? {} : { byoc: byoc as ByocVercelSource }),
    configuration: derivedConfiguration,
    ...(locator === undefined ? {} : { locator: locator as VercelProviderLocator }),
    ...(placement.egressMode === undefined ? {} : { egressMode: placement.egressMode }),
    ...(placement.egressAllowlist === undefined
      ? {}
      : { egressAllowlist: placement.egressAllowlist }),
    ...(placement.egressAudit === undefined ? {} : { egressAudit: placement.egressAudit }),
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
/** The internal provider a required public provider maps to. */
function internalWorkspaceProvider(
  provider: 'aws-ec2' | 'vercel' | 'kilo-managed'
): AgentSandboxProvider {
  return provider === 'kilo-managed' ? 'cloudflare-containers' : provider;
}
