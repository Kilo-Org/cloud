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
import { withDORetry } from '../utils/do-retry.js';
import {
  decodeCloudflareProviderRef,
  encodeCloudflareProviderRef,
  type CloudflareProviderRef,
} from './provider-ref.js';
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
  githubAuthorization?: 'task';
  getContainer: (logicalSandboxId: string) => DurableObjectStub<SandboxContainers>;
  /**
   * Trusted cold-launch inputs. Absent, and a descriptor absent within it, keep
   * the baked supervisor selection.
   */
}): ProviderAdapter {
  const instance = deps.instance ?? CLOUDFLARE_CONTAINERS_DEFAULT_INSTANCE;
  const encodeIntentProviderRef = (intent: ProviderAllocationIntent): string =>
    encodeCloudflareProviderRef({
      sandboxId: intent.allocationName ?? deps.logicalSandboxId,
      containment: Boolean(intent.containment?.kilocode || intent.containment?.github),
      instanceId: intent.intentId,
    });

  const resolveProviderRef = (
    ref: string | null,
    intent?: ProviderAllocationIntent | null
  ): string | null => ref ?? (intent ? encodeIntentProviderRef(intent) : null);

  const decodeOwnedProviderRef = (ref: string | null): CloudflareProviderRef | null => {
    const decoded = decodeCloudflareProviderRef(ref);
    return decoded !== null && decoded.sandboxId === deps.allocationName ? decoded : null;
  };

  const ensureBillingAdmission: ProviderAdapter['ensureBillingAdmission'] = async (
    ref,
    billing
  ) => {
    if (!billing) throw new ProviderCreationError('invalid_configuration');
    const parsed = decodeOwnedProviderRef(ref);
    if (!parsed) throw new ProviderCreationError('invalid_configuration');
    let input: ReturnType<typeof parseSandboxBillingInput>;
    try {
      input = parseSandboxBillingInput(billing);
    } catch {
      throw new ProviderCreationError('invalid_configuration');
    }
    let admission: SandboxBillingAdmissionResult;
    try {
      admission = await withDORetry(
        () => deps.getContainer(deps.logicalSandboxId),
        async (stub): Promise<SandboxBillingAdmissionResult> =>
          stub.ensureBillingAdmission(input, instance),
        'ensureSandboxContainersBillingAdmission'
      );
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
  };

  return {
    environmentSnapshots: { provider: 'cloudflare-containers', phase: 'launch' },
    workspaceSnapshots: {
      provider: 'cloudflare-containers',
      async compatibleBase(_capturedBase, image) {
        const currentBaseImage = await deps.getContainer(deps.logicalSandboxId).currentImage(image);
        return { currentBaseImage };
      },
      async capture(ref, { captureId }) {
        if (decodeOwnedProviderRef(ref) === null)
          throw new ProviderCreationError('invalid_configuration');
        return deps.getContainer(deps.logicalSandboxId).captureSnapshot(ref, captureId);
      },
    },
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
      if (snapshot !== undefined && snapshot.provider !== 'cloudflare-containers')
        throw new ProviderSnapshotCreationError('provenance');
      const container = deps.getContainer(deps.logicalSandboxId);
      const workloadLimitMb =
        env['CONTROL_WORKLOAD_LIMIT_MB'] ??
        String(containersBillingIdentity(instance).capacity.memoryMiB);
      // One launch selection (amendment "cold session without a snapshot"): a
      // trusted descriptor installs the verified runtime before the supervisor,
      // also on a snapshot start; no descriptor runs the baked supervisor.
      const result = await container.launchWrapper({
        allocationRef: ref,
        command,
        instance,
        containment: owned.containment,
        ...(deps.egressAllowlist === undefined ? {} : { egressAllowlist: deps.egressAllowlist }),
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
        ...(deps.githubAuthorization ? { githubAuthorization: deps.githubAuthorization } : {}),
        ...(options?.deadlineAt === undefined ? {} : { deadlineAt: options.deadlineAt }),
        ...(options?.nativeImage === undefined ? {} : { nativeImage: options.nativeImage }),
        ...(options?.snapshotDiagnostic === undefined
          ? {}
          : { snapshotDiagnostic: options.snapshotDiagnostic }),
        env: {
          ...env,
          CONTROL_WORKLOAD_LIMIT_MB: workloadLimitMb,
          PROVIDER_INSTANCE_ID: ref,
          WRAPPER_LOG_PATH: CONTROL_WRAPPER_LOG_PATH,
        },
      });
      const { startSource, snapshotFailed, snapshotFailureReason, startupFailure } = result;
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
      await container.ensureLeaseAtLeast(ref, leaseAtLeastMs()).catch(() => {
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
        const observation = await withDORetry(
          () => deps.getContainer(deps.logicalSandboxId),
          stub => stub.observe(providerRef),
          'observeSandboxContainers'
        );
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
    async ensureLeaseAtLeast(ref, ms) {
      const decoded = decodeCloudflareProviderRef(ref);
      if (decoded === null) {
        logControlDiagnostic('native_lease', {
          provider: 'cloudflare-containers',
          allocationName: deps.logicalSandboxId,
          requestedLeaseMs: ms,
          action: 'invalid_reference',
        });
        return;
      }
      await withDORetry(
        () => deps.getContainer(deps.logicalSandboxId),
        stub => stub.ensureLeaseAtLeast(ref, ms),
        'ensureSandboxContainersLease'
      );
      logControlDiagnostic('native_lease', {
        provider: 'cloudflare-containers',
        allocationName: deps.logicalSandboxId,
        requestedLeaseMs: ms,
        action: 'activity_timeout_renewal',
      });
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
