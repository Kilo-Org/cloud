import type { SandboxBillingInput, SandboxClassName } from '../container-usage-context.js';
import type { CustomerBillingFailure } from '@kilocode/session-ingest-contracts';
import type { CloudAgentRunContainer } from '@kilocode/worker-utils/cloud-agent-queue-report';
import type { SessionCredentialGrant } from './session-credentials.js';
import {
  CLOUDFLARE_CONTAINERS_INSTANCES,
  vercelSandboxResourcesSchema,
} from '@kilocode/worker-utils/sandbox-allocation';
import { awsEc2InstanceTypeSchema } from '@kilocode/worker-utils/aws-ec2';
import { CODE_REVIEW_CONTAINERS_INSTANCE } from '../sandbox-containers/instance-size.js';
import { z } from 'zod';
import { AgentSandboxUnavailableError } from '../agent-sandbox/protocol.js';
import type { NativeRuntimeImage } from './startup-selection.js';
import type { CredentialContainmentRequirements } from './credential-containment.js';
import type { BillingContext } from '@kilocode/container-usage';
import type {
  SnapshotCaptureResult,
  SnapshotLaunchDiagnosticContext,
  SnapshotProvider,
  SnapshotRestoreRequest,
  WorkspaceSnapshotCaptureRequest,
  SnapshotStartFailureReason,
} from './snapshots.js';

export type ProviderCreationCause =
  | 'insufficient_credits'
  | 'stopping'
  | 'meter_unavailable'
  | 'invalid_configuration'
  | 'cleanup_required';

export class ProviderCreationError extends AgentSandboxUnavailableError {
  constructor(
    public readonly code: ProviderCreationCause,
    public readonly billingFailure?: CustomerBillingFailure
  ) {
    super(
      code === 'insufficient_credits'
        ? 'Sandbox billing requires additional credits'
        : code === 'invalid_configuration'
          ? 'Sandbox configuration is invalid or unsupported'
          : code === 'cleanup_required'
            ? 'Sandbox launch status requires support repair'
            : code === 'stopping'
              ? 'Sandbox is stopping'
              : 'Sandbox billing admission is temporarily unavailable',
      code === 'insufficient_credits'
        ? 'billing_blocked'
        : code === 'invalid_configuration'
          ? 'provider_not_configured'
          : 'runtime_creation_failed'
    );
    this.name = 'ProviderCreationError';
  }

  get permanentReason():
    | 'billing_blocked'
    | 'invalid_configuration'
    | 'provider_cleanup_required'
    | null {
    return this.code === 'insufficient_credits'
      ? 'billing_blocked'
      : this.code === 'invalid_configuration'
        ? 'invalid_configuration'
        : this.code === 'cleanup_required'
          ? 'provider_cleanup_required'
          : null;
  }
}

/**
 * A sandbox egress allowlist cannot be applied: the provider policy cannot be
 * built from the list, so no sandbox is created and no update is sent.
 */
export class SandboxNetworkPolicyError extends Error {
  readonly reason = 'network_policy_failed';

  constructor() {
    super('The sandbox network allowlist could not be applied');
    this.name = 'SandboxNetworkPolicyError';
  }
}

export const sandboxProviderConfigurationSchema = z.discriminatedUnion('provider', [
  z
    .object({ provider: z.literal('aws-ec2'), instanceType: awsEc2InstanceTypeSchema.optional() })
    .strict(),
  z.object({ provider: z.literal('cloudflare') }).strict(),
  z
    .object({ provider: z.literal('vercel'), resources: vercelSandboxResourcesSchema.optional() })
    .strict(),
  z
    .object({
      provider: z.literal('cloudflare-containers'),
      instance: z
        .enum([...CLOUDFLARE_CONTAINERS_INSTANCES, CODE_REVIEW_CONTAINERS_INSTANCE] as const)
        .optional(),
    })
    .strict(),
]);

export type SandboxProviderConfiguration = z.infer<typeof sandboxProviderConfigurationSchema>;

export type ObserveResult = 'active' | 'terminal' | 'unknown';

export type StopResult = 'terminal' | 'retryable';

/**
 * One retained disk and the allocation that used it. The allocation is part of
 * the identity: a provider can give a retained disk to a newer allocation with
 * the same generation, and a teardown of the old one must not destroy it.
 */
export type RetainedWorkspaceTarget = {
  generation: string;
  allocationId: string;
  /** The allocation that created the generation; AWS keeps it across resumes. */
  createdForAllocation: string;
  /** True only while the provider holds the disk for a resume. */
  retained: boolean;
  /** The provider installation that owns the disk, when the provider pins one. */
  installation?: string;
};

/**
 * A teardown request. A caller that already owns the disk names only its generation.
 * `installation` adds the provider's installation/stack-identity fence for an explicit
 * operator release.
 */
export type RetainedWorkspaceTeardown = {
  generation: string;
  allocationId?: string;
  installation?: string;
};

/** The answer to a read-only installation/stack-identity fence check for one retained disk. */
export type RetainedWorkspaceInstallationCheck = 'verified' | 'mismatch' | 'unavailable';

/**
 * One retained-disk teardown. `refused` means the provider no longer holds the
 * named disk: a newer allocation reserved it, or it is already gone. `accepted`
 * means the provider accepted an asynchronous destructive request, such as an
 * EC2 termination, and the teardown is still pending. A caller that reports a
 * completed release must require `destroyed`.
 */
export type RetainedWorkspaceDestroyResult = 'destroyed' | 'refused' | 'retryable' | 'accepted';

export class ProviderStoppedError extends Error {
  constructor() {
    super('The sandbox provider stopped the allocation');
    this.name = 'ProviderStoppedError';
  }
}

export type WrapperObservationStatus = 'absent' | 'present' | 'inspection-failed';

export function observeFromWrapperObservation(status: WrapperObservationStatus): ObserveResult {
  if (status === 'inspection-failed') return 'unknown';
  if (status === 'absent') return 'terminal';
  return 'active';
}

/** The canonical create intent plus the target identity fields a provider needs. */
export type ProviderAllocationIntent = {
  intentId: string;
  createdAt: number;
  allocationName?: string;
  containment?: CredentialContainmentRequirements;
};

export type ProviderCreateIntent = ProviderAllocationIntent & {
  billing?: SandboxBillingInput;
  snapshot?: SnapshotRestoreRequest;
};

export class ProviderSnapshotCreationError extends Error {
  constructor(readonly reason: SnapshotStartFailureReason) {
    super(`Snapshot creation failed: ${reason}`);
    this.name = 'ProviderSnapshotCreationError';
  }
}

export type ProviderObservation = {
  status: ObserveResult;
  providerRef?: string;
};

/** What a physical start used: the image, or an environment snapshot of it. */
export type ProviderStartSource = 'image' | 'repository';

export type ProviderLaunchOptions = {
  /** Start from this snapshot; a provider without snapshot support ignores it. */
  snapshot?: SnapshotRestoreRequest;
  deadlineAt?: number;
  nativeImage?: NativeRuntimeImage;
  leaseAtLeastMs?: number;
  snapshotDiagnostic?: SnapshotLaunchDiagnosticContext;
};

export type ProviderLaunchResult = {
  startSource: ProviderStartSource;
  /** Compute accepted the request. The authenticated wrapper confirms extraction. */
  awaitingSnapshotConfirmation?: true;
  /** Snapshot admission failed before the provider issued a launch request. */
  snapshotPreflightFailed?: true;
  snapshotFailed?: true;
  /**
   * Why a provider snapshot start failed. The Sandbox DO retries `transient`
   * against the same artifact and fails permanent reasons without an image
   * relaunch.
   */
  snapshotFailureReason?: SnapshotStartFailureReason;
};

/**
 * Read-only billing state of one allocation. It is projected from stored
 * sandbox state; producing or reading it never admits work, starts a container
 * or opens a billing interval.
 */
export type ProviderBillingProjection = {
  sandboxClassName: SandboxClassName;
  blocked: boolean;
  context?: BillingContext;
};

/** The first process that a provider runs in a new or restored sandbox. */
export type ProviderStartupCommand = {
  argv: readonly string[];
  /** The command's runtime bootstrap fails if it has not finished by this time. */
  deadlineAt?: number;
  /** Trusted bootstrap needs to install runtime files outside the workspace. */
  user?: 'root';
  /** Digests of the trusted CLI and control artifacts, in that order. */
  runtimeArtifactHashes?: readonly [string, string];
};

export type ProviderStartup = { command: ProviderStartupCommand; env: Record<string, string> };

export type ProviderDeadline = {
  at: number;
  reason: 'provider_lifetime_exhausted' | 'byoc_aws_proxy_expired' | 'invalid_configuration';
};

export type ProviderAdapter = {
  /** Recover an issued launch after coordinator restart. Unlike observe, this may replay provisioning. */
  reconcileLaunch?(ref: string): Promise<ProviderLaunchResult | undefined>;
  /** Read the earliest nonrenewable compute or access deadline from durable allocation state. */
  allocationDeadline?(ref: string): Promise<ProviderDeadline | undefined>;
  /** Authenticated wrapper admission can revoke the one-time launch document. */
  confirmAdmission?(ref: string): Promise<void>;
  /** Validate launch-owned runtime configuration before welcoming the authenticated wrapper. */
  validateWrapperAdmission?(ref: string): Promise<void>;
  describeRuntime?(ref: string): CloudAgentRunContainer | undefined;
  admitStart?(billing?: SandboxBillingInput): Promise<void>;
  ensureBillingAdmission(ref: string, billing?: SandboxBillingInput): Promise<void>;
  /**
   * Read the stored compute-billing block without admitting or waking anything.
   * A provider that keeps the state outside the sandbox omits this; the caller
   * then keeps its own check.
   */
  isBillingBlocked?(ref: string | null): Promise<boolean>;
  /**
   * Read the stored billing projection for one allocation without admitting
   * work or starting a container. A provider without readable billing state
   * omits this; callers then report no rate instead of inventing one.
   */
  getBillingProjection?(): Promise<ProviderBillingProjection | undefined>;
  create(intent: ProviderCreateIntent): Promise<{ providerRef: string } | { unresolved: true }>;
  launch(
    ref: string,
    startup: ProviderStartup,
    options?: ProviderLaunchOptions
  ): Promise<ProviderLaunchResult>;
  observe(
    ref: string | null,
    intent?: ProviderAllocationIntent | null
  ): Promise<ProviderObservation>;
  stop(ref: string | null, intent?: ProviderAllocationIntent | null): Promise<StopResult>;
  ensureLeaseAtLeast(ref: string, ms: number): Promise<void>;
  /**
   * Renew the lease of a connected sandbox on every wrapper heartbeat. A
   * provider whose lease cannot be applied on this instance (a restarted object
   * without its container) reports and continues; the wrapper heartbeat owns
   * liveness. Providers whose renewal is the strict `ensureLeaseAtLeast` omit
   * this, and the caller falls back to it.
   */
  renewConnectedLease?(ref: string, ms: number): Promise<void>;
  logs(ref: string): Promise<string>;
  /** A retained workspace supplies its own disk, so snapshot selection is skipped on a wake. */
  readonly retainedWorkspace?: {
    /** The size of the retained disk, when the provider pins one. Release telemetry only. */
    readonly diskSizeGiB?: number;
    available(verifiedRef?: string): Promise<boolean>;
    /** The retained disk and the allocation that used it, or undefined. */
    target(): Promise<RetainedWorkspaceTarget | undefined>;
    /**
     * Verify the named retained disk's installation and live stack identity under the
     * provider's workspace lock. Read-only.
     */
    verifyInstallation?(
      disk: RetainedWorkspaceTeardown & {
        installation: string;
      }
    ): Promise<RetainedWorkspaceInstallationCheck>;
    /** Verify the current allocation has a recoverable retained disk. */
    verifyCurrentDisk?(ref: string): Promise<boolean>;
    /** Stop only the admitted instance with the verified retained root. */
    stopVerified?(ref: string): Promise<StopResult>;
    /**
     * Destroy the named disk. A named allocation is verified in the same
     * provider lock as the teardown, so another allocation keeps the disk. A
     * named installation also verifies the stored and live stack identity.
     */
    destroy(disk: RetainedWorkspaceTeardown): Promise<RetainedWorkspaceDestroyResult>;
  };
  /**
   * Present on a provider that can start a session from an environment snapshot.
   * `create` fixes the snapshot in the create request, so the lookup runs before
   * create and a failed snapshot start retries creation. `launch` restores the
   * snapshot when the created sandbox launches.
   */
  readonly environmentSnapshots?: {
    provider: SnapshotProvider;
    phase: 'create' | 'launch';
  };
  readonly workspaceSnapshots?: {
    provider: SnapshotProvider;
    phase?: 'create' | 'launch';
    confirmation?: 'hello';
    compatibleBase(
      capturedBase: string,
      image: NativeRuntimeImage
    ): Promise<{ currentBaseImage: string } | { reason: 'image_mismatch' }>;
    capture?(ref: string, request: WorkspaceSnapshotCaptureRequest): Promise<SnapshotCaptureResult>;
  };
  /**
   * Replace the live sandbox's contained-credential network policy with one
   * built from the authoritative grants. Only a provider whose network policy
   * carries contained credentials implements it; a missing hook on a live
   * provider is a failure the caller treats as fail-closed.
   */
  applyContainedCredentials?(ref: string, grants: readonly SessionCredentialGrant[]): Promise<void>;
};

export function snapshotStartsDuringCreate(
  adapter: ProviderAdapter,
  snapshot: SnapshotRestoreRequest
) {
  const capability =
    snapshot.kind === 'workspace' ? adapter.workspaceSnapshots : adapter.environmentSnapshots;
  return capability?.phase === 'create';
}
