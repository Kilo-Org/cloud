import { billingFailureFromAdmission } from '../billing-failure.js';
import { ContainerUsageAdmissionError } from '@kilocode/container-usage';
import { CLOUDFLARE_CONTAINERS_DEFAULT_INSTANCE } from '@kilocode/worker-utils/sandbox-allocation';
import { getContainerCapacityFailureReason } from '../container-concurrency.js';
import {
  containersBillingIdentity,
  parseSandboxBillingInput,
  type SandboxBillingAdmissionResult,
} from '../container-usage-context.js';
import type {
  ContainerInstanceSize,
  ContainersObservation,
  SandboxContainers,
} from '../sandbox-containers/SandboxContainers.js';
import {
  decodeCloudflareProviderRef,
  encodeCloudflareProviderRef,
  type CloudflareProviderRef,
} from './provider-ref.js';
import type { OutboundCredentialTarget } from './resolve-outbound-credential.js';
import { CONTROL_WRAPPER_LOG_PATH } from './container-paths.js';
import { readControlWrapperLog } from './control-wrapper-log.js';
import { DEADLINE_MS, leaseAtLeastMs } from './deadlines.js';
import { logControlDiagnostic } from './diagnostics.js';
import type {
  ObserveResult,
  ProviderAdapter,
  ProviderAllocationIntent,
  ProviderCreateIntent,
} from './provider.js';
import { ProviderCreationError, ProviderSnapshotCreationError } from './provider.js';
import { stubRetryForDeadline, withCallScope } from '@kilocode/worker-utils';
import type { Env } from '../types.js';
import { isValidSandboxId } from '../sandbox-id.js';
import { isolatedRepositoryWorkerOrigin } from './egress-policy.js';
import { isolatedReadOnlyRepositorySchema } from '../shared/isolated-repository.js';
import { selectStartup } from './startup-selection.js';
import { loadFreshAllocationRelease } from './downloaded-startup.js';
import { hasAnyCredentialContainment } from './credential-containment.js';
import { supportsIsolatedRepositoryInference } from '../kilo/isolated-repository-gateway.js';
import { readCloudAgentNextSecret } from '../secrets.js';
import { localCredentialIssuer } from '../uts-local-credentials.js';
import { sandboxGrantSelected } from '../uts-sandbox-grant.js';
import { CONTROL_WORKLOAD_LIMIT_MB_ENV } from '../shared/runtime-environment.js';

export async function supportsIsolatedReadOnlyRepository(
  env: Env,
  sandboxId: string
): Promise<boolean> {
  if (
    !isValidSandboxId(sandboxId) ||
    !isolatedRepositoryWorkerOrigin(env.WORKER_URL) ||
    !env.RUNTIME_RELEASE_BUCKET ||
    !env.SESSION_SYNC ||
    typeof env.STS?.mintTokens !== 'function' ||
    localCredentialIssuer(env.RUNTIME_HANDLE_ISSUER) !== 'uts' ||
    !sandboxGrantSelected(env)
  )
    return false;
  try {
    const release = selectStartup(env, 'cloudflare-containers', undefined, 'kilo2');
    const deadlineAt = Date.now() + 3_500;
    const container = env.SANDBOX_CONTAINERS.getByName(sandboxId, {
      retry: stubRetryForDeadline(deadlineAt),
    });
    const [interception, secret, , inferenceReady] = await Promise.all([
      withCallScope({ deadlineAt }, () => container.supportsIsolatedReadOnlyRepository()),
      readCloudAgentNextSecret(env, 'NEXTAUTH_SECRET'),
      loadFreshAllocationRelease(release.descriptor, env.RUNTIME_RELEASE_BUCKET, 'kilo2'),
      supportsIsolatedRepositoryInference(env.ENVIRONMENT),
    ]);
    return interception === true && secret.length > 0 && inferenceReady;
  } catch {
    return false;
  }
}

const LOG_MAX_BYTES = 1024 * 1024;

export class NativeStartupProbeTimeoutError extends Error {
  readonly code = 'native_startup_probe_timeout';

  constructor() {
    super('wrapper exec timed out');
    this.name = 'NativeStartupProbeTimeoutError';
  }
}

function mapObservation(
  observation: ContainersObservation,
  providerRef: string,
  intent: ProviderAllocationIntent | null | undefined
): ObserveResult {
  if (observation.state === 'idle') {
    if (observation.running) return 'unknown';
    return !intent || Date.now() >= intent.createdAt + DEADLINE_MS.createSettle
      ? 'terminal'
      : 'unknown';
  }
  if (observation.state === 'stopping') return 'unknown';
  if (observation.currentAllocationRef !== providerRef) return 'unknown';
  if (!observation.running) return 'unknown';
  return 'active';
}

export function createCloudflareContainersProviderAdapter(deps: {
  logicalSandboxId: string;
  allocationName: string;
  instance?: ContainerInstanceSize;
  egressAllowlist?: string[];
  egressAudit?: boolean;
  isolatedReadOnlyRepository?: string;
  /** Role recorded on legacy launch records when this adapter renews their lease. */
  credentialTarget?: OutboundCredentialTarget;
  getContainer: (logicalSandboxId: string) => DurableObjectStub<SandboxContainers>;
  /**
   * Trusted cold-launch inputs. Absent, and a descriptor absent within it, keep
   * the baked supervisor selection.
   */
}): ProviderAdapter {
  const isolatedRepository = isolatedReadOnlyRepositorySchema
    .optional()
    .safeParse(deps.isolatedReadOnlyRepository);
  if (
    !isolatedRepository.success ||
    (isolatedRepository.data !== undefined &&
      (deps.allocationName !== deps.logicalSandboxId ||
        deps.credentialTarget !== 'sandbox' ||
        deps.egressAllowlist !== undefined ||
        deps.egressAudit === true))
  )
    throw new ProviderCreationError('invalid_configuration');
  const isolatedReadOnlyRepository = isolatedRepository.data;
  const instance = deps.instance ?? CLOUDFLARE_CONTAINERS_DEFAULT_INSTANCE;
  const encodeIntentProviderRef = (intent: ProviderAllocationIntent): string =>
    encodeCloudflareProviderRef({
      sandboxId: intent.allocationName ?? deps.logicalSandboxId,
      containment: hasAnyCredentialContainment(intent.containment),
      instanceId: intent.intentId,
    });

  const resolveProviderRef = (
    ref: string | null,
    intent?: ProviderAllocationIntent | null
  ): string | null => ref ?? (intent ? encodeIntentProviderRef(intent) : null);

  // One line per lease-unavailable episode, keyed by the allocation that could
  // not be renewed: the adapter can outlive an allocation, and the renewal runs
  // every 5 seconds while a wrapper heartbeat is active.
  let lastLeaseUnavailableRef: string | null = null;

  const logLease = (
    action: string,
    fields: { requestedLeaseMs: number; level?: 'info' | 'warn'; allocationId?: string }
  ): void =>
    logControlDiagnostic(
      'native_lease',
      {
        provider: 'cloudflare-containers',
        allocationName: deps.logicalSandboxId,
        ...(fields.allocationId === undefined ? {} : { allocationId: fields.allocationId }),
        requestedLeaseMs: fields.requestedLeaseMs,
        action,
      },
      fields.level ?? 'info'
    );

  const decodeOwnedProviderRef = (ref: string | null): CloudflareProviderRef | null => {
    const decoded = decodeCloudflareProviderRef(ref);
    return decoded !== null && decoded.sandboxId === deps.allocationName ? decoded : null;
  };

  const admitStart: NonNullable<ProviderAdapter['admitStart']> = async billing => {
    if (!billing) throw new ProviderCreationError('invalid_configuration');
    let input: ReturnType<typeof parseSandboxBillingInput>;
    try {
      input = parseSandboxBillingInput(billing);
    } catch {
      throw new ProviderCreationError('invalid_configuration');
    }
    let admission: SandboxBillingAdmissionResult;
    try {
      admission = await deps
        .getContainer(deps.logicalSandboxId)
        .ensureBillingAdmission(input, instance);
    } catch (error) {
      if (getContainerCapacityFailureReason(error)) throw error;
      admission = {
        success: false,
        code: 'meter_unavailable',
        message: 'Container billing admission is unavailable',
      };
    }
    if (!admission.success) {
      if (admission.code === 'container_limit_reached') {
        throw new ContainerUsageAdmissionError(admission.code, admission.message);
      }
      throw new ProviderCreationError(
        admission.code,
        admission.code === 'invalid_configuration'
          ? undefined
          : billingFailureFromAdmission(input.subject, { ...admission, code: admission.code })
      );
    }
    return {
      ...(admission.billingGeneration === undefined
        ? {}
        : { billingGeneration: admission.billingGeneration }),
      ...(admission.billingAdmissionClaim === undefined
        ? {}
        : { billingAdmissionClaim: admission.billingAdmissionClaim }),
    };
  };

  const ensureBillingAdmission: ProviderAdapter['ensureBillingAdmission'] = (ref, billing) => {
    if (decodeOwnedProviderRef(ref) === null) {
      throw new ProviderCreationError('invalid_configuration');
    }
    return admitStart(billing);
  };

  const settleAdmission: NonNullable<ProviderAdapter['settleAdmission']> = async (
    billingGeneration,
    admissionClaim
  ) =>
    deps
      .getContainer(deps.logicalSandboxId)
      .settleUnstartedAdmission(billingGeneration, admissionClaim);

  return {
    admitStart,
    settleAdmission,
    ...(isolatedReadOnlyRepository !== undefined
      ? {}
      : ({
          environmentSnapshots: { provider: 'cloudflare-containers', phase: 'launch' },
          workspaceSnapshots: {
            provider: 'cloudflare-containers',
            async compatibleBase(_capturedBase, image) {
              const currentBaseImage = await deps
                .getContainer(deps.logicalSandboxId)
                .currentImage(image);
              return { currentBaseImage };
            },
            async capture(ref, { captureId }) {
              if (decodeOwnedProviderRef(ref) === null)
                throw new ProviderCreationError('invalid_configuration');
              return deps.getContainer(deps.logicalSandboxId).captureSnapshot(ref, captureId);
            },
          },
        } satisfies Pick<ProviderAdapter, 'environmentSnapshots' | 'workspaceSnapshots'>)),
    ensureBillingAdmission,
    async isBillingBlocked(ref) {
      if (ref === null || decodeOwnedProviderRef(ref) === null) return false;
      return deps.getContainer(deps.logicalSandboxId).isBillingBlocked();
    },
    async getBillingProjection() {
      return deps.getContainer(deps.logicalSandboxId).getBillingRuntimeStatus();
    },
    describeRuntime(ref) {
      const parsed = decodeOwnedProviderRef(ref);
      if (parsed === null) return undefined;
      return {
        provider: 'cloudflare-containers',
        sandboxId: deps.logicalSandboxId,
        instanceId: parsed.instanceId,
        instanceType: instance,
      };
    },
    async create(intent: ProviderCreateIntent) {
      if (isolatedReadOnlyRepository !== undefined && intent.snapshot !== undefined) {
        throw new ProviderSnapshotCreationError('unsupported');
      }
      const providerRef = encodeIntentProviderRef(intent);
      await ensureBillingAdmission(providerRef, intent.billing);
      return { providerRef };
    },
    async launch(ref, { command, env }, options) {
      const owned = decodeOwnedProviderRef(ref);
      if (owned === null) {
        throw new ProviderCreationError('invalid_configuration');
      }
      const snapshot = options?.snapshot;
      if (isolatedReadOnlyRepository !== undefined && snapshot !== undefined) {
        throw new ProviderSnapshotCreationError('unsupported');
      }
      if (snapshot !== undefined && snapshot.provider !== 'cloudflare-containers')
        throw new ProviderSnapshotCreationError('provenance');
      const container = deps.getContainer(deps.logicalSandboxId);
      const workloadLimitMb =
        env[CONTROL_WORKLOAD_LIMIT_MB_ENV] ??
        String(containersBillingIdentity(instance).capacity.memoryMiB);
      // One launch selection (amendment "cold session without a snapshot"): a
      // trusted descriptor installs the verified runtime before the supervisor,
      // also on a snapshot start; no descriptor runs the baked supervisor.
      const result = await container.launchWrapper({
        allocationRef: ref,
        command,
        instance,
        containment: owned.containment,
        ...(isolatedReadOnlyRepository !== undefined
          ? { isolatedReadOnlyRepository, egressAllowlist: [] }
          : deps.egressAllowlist === undefined
            ? {}
            : { egressAllowlist: deps.egressAllowlist }),
        // A native snapshot supplies its own base layers. The container launch
        // guard compares the target image with the expected image for this request.
        ...(snapshot === undefined
          ? {}
          : {
              snapshot: {
                snapshotId: snapshot.snapshotId,
                baseImage: snapshot.currentBaseImage ?? snapshot.baseImage,
              },
            }),
        ...(deps.egressAudit === true ? { egressAudit: true } : {}),
        ...(options?.deadlineAt === undefined ? {} : { deadlineAt: options.deadlineAt }),
        ...(options?.nativeImage === undefined ? {} : { nativeImage: options.nativeImage }),
        ...(options?.snapshotDiagnostic === undefined
          ? {}
          : { snapshotDiagnostic: options.snapshotDiagnostic }),
        env: {
          ...env,
          [CONTROL_WORKLOAD_LIMIT_MB_ENV]: workloadLimitMb,
          PROVIDER_INSTANCE_ID: ref,
          WRAPPER_LOG_PATH: CONTROL_WRAPPER_LOG_PATH,
        },
      });
      const { startSource, snapshotFailed, snapshotFailureReason, startupFailure } = result;
      if (startupFailure === 'cleanup_required') throw new ProviderCreationError(startupFailure);
      if (startupFailure === 'native_startup_probe_timeout')
        throw new NativeStartupProbeTimeoutError();
      if (snapshotFailed)
        return {
          startSource,
          snapshotFailed,
          ...(snapshotFailureReason === undefined ? {} : { snapshotFailureReason }),
        };
      // Lease renewal only starts once the wrapper reports ready, which the
      // recovery admission gate can delay. Establish the initial lease here so
      // the container is not reaped by its inactivity timeout before then.
      await container
        .ensureLeaseAtLeast(ref, options?.leaseAtLeastMs ?? leaseAtLeastMs())
        .catch(() => {
          logControlDiagnostic(
            'lease_renewal_failed',
            {
              allocationName: deps.allocationName,
              provider: 'cloudflare-containers',
              stage: 'launch',
            },
            'warn'
          );
        });
      return { startSource };
    },
    async observe(ref, intent) {
      const providerRef = resolveProviderRef(ref, intent);
      if (providerRef === null) return { status: 'unknown' };
      try {
        const observation = await deps.getContainer(deps.logicalSandboxId).observe(providerRef);
        return { status: mapObservation(observation, providerRef, intent), providerRef };
      } catch {
        return { status: 'unknown', providerRef };
      }
    },
    async stop(ref, intent) {
      const resolved = resolveProviderRef(ref, intent);
      const diagnostic = {
        provider: 'cloudflare-containers',
        allocationName: deps.logicalSandboxId,
        intentId: intent?.intentId,
      };
      if (resolved === null || decodeOwnedProviderRef(resolved) === null) {
        logControlDiagnostic('native_stop', { ...diagnostic, result: 'invalid_reference' });
        return 'retryable';
      }
      const startedAt = Date.now();
      logControlDiagnostic('native_stop', { ...diagnostic, result: 'started' });
      try {
        const result = await deps.getContainer(deps.logicalSandboxId).stop(resolved);
        logControlDiagnostic('native_stop', {
          ...diagnostic,
          result,
          durationMs: Date.now() - startedAt,
        });
        return result;
      } catch {
        logControlDiagnostic(
          'native_stop',
          {
            ...diagnostic,
            result: 'retryable',
            durationMs: Date.now() - startedAt,
          },
          'warn'
        );
        return 'retryable';
      }
    },
    async fenceAndStop(ref, intent) {
      const resolved = encodeIntentProviderRef(intent);
      if ((ref !== null && ref !== resolved) || decodeOwnedProviderRef(resolved) === null) {
        return 'retryable';
      }
      return deps.getContainer(deps.logicalSandboxId).stop(resolved, true);
    },
    async ensureLeaseAtLeast(ref, ms) {
      const decoded = decodeCloudflareProviderRef(ref);
      if (decoded === null) {
        logLease('invalid_reference', { requestedLeaseMs: ms });
        return;
      }
      await deps
        .getContainer(deps.logicalSandboxId)
        .ensureLeaseAtLeast(ref, ms, deps.credentialTarget);
      logLease('activity_timeout_renewal', { requestedLeaseMs: ms });
    },
    async renewConnectedLease(ref, ms) {
      const decoded = decodeCloudflareProviderRef(ref);
      if (decoded === null) {
        logLease('invalid_reference', { requestedLeaseMs: ms });
        return;
      }
      const result = await deps.getContainer(deps.logicalSandboxId).renewConnectedLease(ref, ms);
      // A superseded ref is fenced by the DO itself; it is not this allocation's
      // lease and needs no line.
      if (result === 'not_owner') return;
      if (result === 'not_running') {
        if (lastLeaseUnavailableRef === ref) return;
        lastLeaseUnavailableRef = ref;
        logLease('container_not_running', {
          requestedLeaseMs: ms,
          level: 'warn',
          allocationId: decoded.instanceId,
        });
        return;
      }
      lastLeaseUnavailableRef = null;
      logLease('activity_timeout_renewal', { requestedLeaseMs: ms });
    },
    async logs(ref) {
      const decoded = decodeCloudflareProviderRef(ref);
      if (decoded === null) return `cloudflare-containers ${ref}`;
      try {
        return await readControlWrapperLog(path =>
          deps.getContainer(deps.logicalSandboxId).readLog(ref, path, LOG_MAX_BYTES)
        );
      } catch {
        return `cloudflare-containers ${ref} logs unavailable`;
      }
    },
  };
}
