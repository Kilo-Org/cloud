import type { BuilderRefusal } from './builder-errors.js';
import type { BuilderPreparation } from './builder-preparation.js';
import type { StartupFailureCode } from '../sandbox-control/startup-failure.js';
import { buildStartupFailureDetail } from './build-startup-failure.js';
import { environmentBuildActorAllowed } from './access.js';
import { buildInputMembers, buildInputRecordOf } from './build-input.js';
import { createBuilderLifecycleState } from './builder-state.js';
import { memberCloneUrl } from '../session/environment-launch.js';
import type {
  EnvironmentBuildInput as ProfileBuildInput,
  EnvironmentReference,
  EnvironmentReferenceRepository,
} from '@kilocode/cloud-agent-profile';
import { normalizeRepoFullName } from '@kilocode/cloud-agent-profile';
import { CLOUDFLARE_CONTAINERS_INSTANCES } from '@kilocode/worker-utils/sandbox-allocation';
import type { SandboxBillingInput } from '../container-usage-context.js';
import type { SandboxId } from '../types.js';
import type { FreshBillingAdmission, LiveBuildAdmission } from '../v1/admission.js';
import type { ProviderBillingAdmission } from '../sandbox-control/provider.js';
import { getContainerCapacityFailureReason } from '../container-concurrency.js';
import { ProviderCreationError } from '../sandbox-control/provider.js';
import { RUNTIME_BASE_ABI } from '../sandbox-control/runtime-release.js';
import { NetworkSecretConfigurationError } from '../network-secrets/errors.js';
import {
  buildNetworkSecretGrants,
  invalidateBuilderNetworkSecretCache,
  readBuildNetworkSecretGrants,
  networkSecretBuildRejection,
} from './network-secrets.js';
import {
  environmentBuildPinGroupSchema,
  type EnvironmentBuildEvents,
  type EnvironmentBuildEventsReply,
  type EnvironmentBuildInput,
  type EnvironmentBuildPinGroup,
  type EnvironmentBuildResult,
} from '../shared/environment-build-protocol.js';
import { CONTROL_PLANE_TIMERS } from '../shared/control-plane-timers.js';
import type {
  EnvironmentBuildCancelResult,
  EnvironmentBuildLogs,
  EnvironmentBuildRequestResult,
  EnvironmentBuildStatus,
  EnvironmentBuildSummary,
} from '../shared/environment-build-status.js';
import type { EnvironmentActorAccess, BuilderGitSource } from './access.js';
import {
  builderInstance,
  builderAllocation,
  BuilderRetryableError,
  type BuilderAllocation,
  type BuilderLifecycleState,
  type BuilderProvider,
} from './builder-provider.js';
import { type BuildTargetResolution, type EnvironmentBuildTarget } from './target.js';
import {
  BUILDER_FIRST_REPORT_MS,
  BUILDER_REPORT_LOSS_MS,
  BUILD_DEADLINE_MS,
  CLEANUP_ATTEMPTS_BEFORE_FAILURE,
  COUNTED_FAILURE_REASONS,
  PREPARING_TICK_MS,
  SNAPSHOT_ELIGIBLE_LIFETIME_MS,
  automaticAdmission,
  cleanupRetryDelay,
  replacementNeeded,
  snapshotEligibility,
  snapshotImageCompatibility,
  type SnapshotCompatibility,
  type PublishedSnapshot,
} from './policy.js';
import { sameEnvironmentScope, type EnvironmentScope } from './reference.js';
import type { BuildAdmission, BuildOutcome, BuildState, BuildTrigger } from './sqlite-schema.js';
import {
  isTerminal,
  parseBuildBillingAdmission,
  parseBuildInput,
  withStage,
  type BuildBillingAdmission,
  type BuildInputRecord,
  type BuildRow,
  type BuildStore,
} from './store.js';

/**
 * The environment build coordinator (plan "Build admission and execution"). One
 * instance per environment, inside its `EnvironmentBuild` Durable Object. It
 * owns admission, deduplication, deadlines, the alarm-driven execution state,
 * publication and cleanup. Every provider call happens outside any storage
 * transaction, and every transition re-checks the state it expects, because
 * RPCs from the builder and the Sandbox DO interleave with alarm work.
 */

export type CoordinatorEnvironment = {
  reference(environmentId: string): Promise<EnvironmentReference | null>;
  /** Whether PostgreSQL still has the row; unlike `reference`, an unpublished draft counts. */
  exists(environmentId: string): Promise<boolean>;
  buildInput(environmentId: string): Promise<ProfileBuildInput | null>;
  actorAccess(
    owner: EnvironmentReference['owner'],
    userId: string
  ): Promise<EnvironmentActorAccess>;
  gitSource(input: {
    reference: EnvironmentScope;
    member: EnvironmentReferenceRepository;
    actorUserId: string;
  }): Promise<BuilderGitSource>;
  /** Resolve the saved environment/repository/context allocation into one pinned target. */
  buildTarget(input: {
    reference: EnvironmentReference;
    repoFullName: string | undefined;
    commands: readonly string[];
    sandboxAllocation: string | null;
    egressMode: ProfileBuildInput['egressMode'];
    cacheConnection?: boolean;
  }): Promise<BuildTargetResolution>;
};

export type CoordinatorDeps = {
  networkSecretExcludedUrls(): readonly string[];
  now(): number;
  uuid(): string;
  store: BuildStore;
  /** Transactional write of several store calls. */
  transaction<T>(write: () => T): T;
  /** Set the DO alarm no later than `at`. */
  armAlarm(at: number): Promise<void>;
  environment: CoordinatorEnvironment;
  provider: BuilderProvider;
  preparation: BuilderPreparation;
  /**
   * Check the live `/v1` entitlement of a `sandbox_v1` build when a session admits it, before it
   * launches and at each lease renewal. Legacy builds are never passed here. `recordedAdmission`
   * is true when the build already has an admitted billing generation and this is a
   * running-builder recheck.
   */
  sandboxV1Admission?(input: {
    owner: EnvironmentReference['owner'];
    actorUserId: string;
    target: EnvironmentBuildTarget;
    recordedAdmission: boolean;
  }): Promise<LiveBuildAdmission>;
  /** The builder's control base URL for `buildId`, or null when the Worker URL is unknown. */
  runnerUrl(environmentId: string, buildId: string): string | null;
  /** The signed runner credential bound to this build and allocation. */
  runnerCredential(claims: {
    environmentId: string;
    buildId: string;
    allocationId: string;
  }): Promise<string>;
  /** True when `credential` is this build and allocation's derived credential. */
  runnerCredentialMatches(
    claims: { environmentId: string; buildId: string; allocationId: string },
    credential: string
  ): Promise<boolean>;
  billingInput(input: {
    owner: EnvironmentReference['owner'];
    actorUserId: string;
    sandboxId: SandboxId;
    buildId: string;
  }): SandboxBillingInput;
  /** The builder container DO name of this environment (`builderSandboxId`). */
  builderSandboxId: SandboxId;
  /** Null when snapshot builds can run for this owner; otherwise why not. */
  unsupportedReason(owner: EnvironmentReference['owner']): string | null;
  log(message: string, fields: Record<string, string | number | boolean | null | undefined>): void;
};

export type RunnerAuth = {
  environmentId: string;
  buildId: string;
  allocationId: string;
  credential: string;
};

export type RunnerRefusal = { refused: 'unauthorized' | 'gone' | 'unavailable' };

export type SnapshotAdmission =
  | { status: 'admitted' | 'active'; buildId: string }
  | {
      status: 'skipped';
      reason:
        | 'environment_deleted'
        | 'revision_superseded'
        | 'build_in_progress'
        | 'cleanup_pending'
        | 'backoff'
        | 'container_limit_reached'
        | 'unsupported'
        | 'network_secret_configuration_invalid'
        | 'unavailable';
      retryAt?: number;
    }
  | { status: 'not_needed' };

export type SnapshotBuildSummary = {
  buildId: string;
  state: BuildState;
  outcome: BuildOutcome | null;
  failureReason: string | null;
};

export type SnapshotResolution = {
  snapshot: {
    snapshotId: string;
    baseImage: string;
    provider: PublishedSnapshot['provider'];
    revision: number;
    capturedAt: number;
    buildId: string;
    stale: 'revision' | 'age' | 'image' | null;
  } | null;
  /** Why no snapshot was selected, when none was. */
  reason:
    | 'eligible'
    | 'missing'
    | 'scope_mismatch'
    | 'incompatible'
    | 'newer_than_session'
    | 'expired'
    | 'deleted'
    | 'unsupported'
    | 'provider_mismatch';
  admission: SnapshotAdmission;
  /** The image a session would start with now, or null when it could not be read. */
  currentBaseImage?: string | null;
  /** The active build, or the most recent terminal one, for a blocked startup. */
  build?: SnapshotBuildSummary | null;
};

const ACTIVE_RUNNER_STATES: readonly BuildState[] = ['preparing'];
const MEMBER_AUTHORIZATION_CONCURRENCY = 8;
const CAPTURE_POLL_MS = 15_000;
const LEASE_RENEW_INTERVAL_MS = 60_000;
/** Retry a `/v1` entitlement lookup that was unavailable; the build deadline bounds the wait. */
const V1_ADMISSION_RETRY_MS = 30_000;
/** A `/v1` build request id resolves to its build for the same window as the idempotency ledger. */
const BUILD_REQUEST_RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * The next wakeup time for an active build, or null when it needs none. Shared
 * with cold-start recovery so a queued build whose alarm was lost is re-armed
 * without replacing an earlier valid alarm for other work.
 */
export function nextBuildAlarmAt(build: BuildRow, now: number): number | null {
  switch (build.state) {
    case 'queued':
      return Math.min(now + PREPARING_TICK_MS, build.deadline_at);
    case 'publishing':
      return Math.min(now + PREPARING_TICK_MS, build.deadline_at);
    case 'preparing':
      return Math.min(now + PREPARING_TICK_MS, build.deadline_at);
    case 'capturing':
      return now + CAPTURE_POLL_MS;
    case 'stopping':
      return build.next_cleanup_at ?? now;
    default:
      return null;
  }
}

type V1Check =
  | { kind: 'allowed'; admission?: FreshBillingAdmission; freshAdmission: boolean }
  | { kind: 'denied'; reason: string }
  | { kind: 'unavailable'; reason: string };

type AdmitResult =
  | { kind: 'admitted'; buildId: string }
  | { kind: 'existing'; buildId: string }
  | { kind: 'pruned' }
  | { kind: 'environment_deleted' }
  | { kind: 'conflict'; reason: 'cleanup_pending' | 'build_in_progress'; buildId: string };

export class EnvironmentBuildCoordinator {
  private lastLeaseRenewalAt = 0;

  constructor(
    private readonly environmentId: string,
    private readonly deps: CoordinatorDeps
  ) {}

  // --- admission -------------------------------------------------------------

  async requestBuild(request: {
    owner: EnvironmentReference['owner'];
    expectedRevision: number;
    requestId: string;
    trigger: BuildTrigger;
    actorUserId: string;
    /**
     * The exact target an admission already entitled for this build. A re-resolution that
     * selects another target refuses the build instead of starting one the caller never
     * admitted; the persisted target is then the admitted one.
     */
    expectedTarget?: EnvironmentBuildTarget;
    /** Who admitted this build's compute; a `sandbox_v1` build rechecks it while it runs. */
    admission?: BuildAdmission;
  }): Promise<EnvironmentBuildRequestResult> {
    const { store } = this.deps;
    store.bindEnvironment(this.environmentId);
    store.pruneRequestReceipts(this.deps.now() - BUILD_REQUEST_RECEIPT_TTL_MS);
    if (this.deps.unsupportedReason(request.owner) !== null) {
      return { status: 'rejected', reason: 'unsupported_provider' };
    }
    if (store.environment()?.deletedAt != null) return { status: 'rejected', reason: 'not_found' };
    // A request id resolves to the build it was accepted for, even when it coalesced onto an
    // active build or the first acknowledgement was lost.
    const receipt = store.requestReceipt(request.requestId);
    if (receipt !== null) {
      const existing = store.build(receipt.build_id);
      if (existing === null) return { status: 'rejected', reason: 'not_found' };
      await this.recoverBuildWakeup(existing);
      return { status: 'accepted', buildId: existing.id, created: false };
    }
    const replay = store.buildByRequest(request.requestId);
    if (replay !== null) {
      await this.recoverBuildWakeup(replay);
      return { status: 'accepted', buildId: replay.id, created: false };
    }
    const active = store.activeBuild();
    if (active !== null) {
      await this.recoverBuildWakeup(active);
      if (active.state === 'stopping') {
        return { status: 'conflict', reason: 'cleanup_pending', buildId: active.id };
      }
      if (active.revision === request.expectedRevision) {
        // Remember a coalesced `/v1` request so its own retry after this build ends resolves
        // here. Legacy and automatic requests have no reconciliation window.
        if (request.admission === 'sandbox_v1') {
          store.insertRequestReceipt(request.requestId, active.id, this.deps.now());
        }
        return { status: 'accepted', buildId: active.id, created: false };
      }
      return { status: 'conflict', reason: 'build_in_progress', buildId: active.id };
    }
    const input = await this.deps.environment.buildInput(this.environmentId);
    if (input === null) {
      store.markDeleted(this.deps.now());
      return { status: 'rejected', reason: 'not_found' };
    }
    if (input.reference.configurationRevision !== request.expectedRevision) {
      return { status: 'conflict', reason: 'revision_changed', buildId: null };
    }
    const target = await this.deps.environment.buildTarget({
      reference: input.reference,
      repoFullName: input.repoFullName,
      commands: input.commands,
      sandboxAllocation: input.sandboxAllocation,
      egressMode: input.egressMode,
    });
    if (!target.ok) return { status: 'rejected', reason: 'unsupported_provider' };
    if (
      request.expectedTarget !== undefined &&
      JSON.stringify(target.target) !== JSON.stringify(request.expectedTarget)
    ) {
      return { status: 'rejected', reason: 'unsupported_provider' };
    }
    const networkRejection = networkSecretBuildRejection(input.networkSecrets, target.target);
    if (networkRejection) return { status: 'rejected', reason: networkRejection };
    let admitted: AdmitResult;
    try {
      admitted = await this.admit(
        input,
        target.target,
        request.requestId,
        request.trigger,
        request.actorUserId,
        request.admission
      );
    } catch (error) {
      if (error instanceof NetworkSecretConfigurationError)
        return { status: 'rejected', reason: 'network_secret_configuration_invalid' };
      throw error;
    }
    switch (admitted.kind) {
      case 'admitted':
        return { status: 'accepted', buildId: admitted.buildId, created: true };
      case 'existing':
        return { status: 'accepted', buildId: admitted.buildId, created: false };
      case 'pruned':
      case 'environment_deleted':
        return { status: 'rejected', reason: 'not_found' };
      case 'conflict':
        return { status: 'conflict', reason: admitted.reason, buildId: admitted.buildId };
    }
  }

  /**
   * The build an accepted request id resolved to. `pruned` is distinct from `none`: the request
   * was accepted, but history pruning removed its build, so a retry answers 404 instead of
   * starting a fresh balance and target admission.
   */
  async acceptedBuild(
    requestId: string
  ): Promise<{ kind: 'none' } | { kind: 'accepted'; buildId: string } | { kind: 'pruned' }> {
    const receipt = this.deps.store.requestReceipt(requestId);
    if (receipt === null) return { kind: 'none' };
    // The idempotency window is enforced on lookup too: an idle coordinator never expires
    // receipts, so a very old retry must not resolve one.
    if (receipt.created_at < this.deps.now() - BUILD_REQUEST_RECEIPT_TTL_MS) {
      this.deps.store.pruneRequestReceipts(this.deps.now() - BUILD_REQUEST_RECEIPT_TTL_MS);
      return { kind: 'none' };
    }
    const build = this.deps.store.build(receipt.build_id);
    if (build === null) return { kind: 'pruned' };
    await this.recoverBuildWakeup(build);
    return { kind: 'accepted', buildId: build.id };
  }

  /** Re-arm the next wakeup for an active build when an alarm may have been lost. */
  private async recoverBuildWakeup(build: BuildRow): Promise<void> {
    if (isTerminal(build.state)) return;
    const next = nextBuildAlarmAt(build, this.deps.now());
    if (next !== null) await this.deps.armAlarm(next);
  }

  /**
   * The live `/v1` entitlement of a build that asked for it, rechecked while the build runs.
   * A legacy build carries no admission and is never rechecked here. A running build reuses
   * its recorded admission as long as its admitted billing generation is still current; a
   * fresh launch or an unadmitted/queued build evaluates policy again.
   */
  private async v1Check(build: BuildRow, options?: { fresh?: boolean }): Promise<V1Check> {
    if (build.admission !== 'sandbox_v1' || this.deps.sandboxV1Admission === undefined) {
      return { kind: 'allowed', freshAdmission: false };
    }
    const input = parseBuildInput(build);
    const target = this.targetOf(build, input);
    const recorded = parseBuildBillingAdmission(build.billing_admission);
    let recordedAdmission =
      options?.fresh !== true &&
      recorded !== null &&
      build.allocation_id !== null &&
      target.provider === 'cloudflare-containers';
    if (recordedAdmission && recorded !== null) {
      const current = await this.deps.provider.billingGeneration?.(this.allocationOf(build));
      if (current?.kind === 'unavailable') {
        return { kind: 'unavailable', reason: 'billing_generation_unavailable' };
      }
      if (current?.kind !== 'generation' || current.generation !== recorded.billingGeneration) {
        // A replacement billing generation is a fresh interval and needs fresh admission.
        recordedAdmission = false;
      }
    }
    const result = await this.deps.sandboxV1Admission({
      owner: input.reference.owner,
      actorUserId: build.actor_user_id,
      target,
      recordedAdmission,
    });
    if (result.ok) {
      return {
        kind: 'allowed',
        freshAdmission: !recordedAdmission,
        ...(result.admission ? { admission: result.admission } : {}),
      };
    }
    return result.retryable
      ? { kind: 'unavailable', reason: result.reason }
      : { kind: 'denied', reason: result.reason };
  }

  /**
   * A confirmed denial stops the build; an unavailable lookup keeps it alive and retries before
   * the deadline. Returns the check so each caller can skip its launch or renewal.
   */
  private async recheckV1(build: BuildRow, options?: { fresh?: boolean }): Promise<V1Check> {
    const check = await this.v1Check(build, options);
    if (check.kind === 'denied') {
      this.beginStopping(build.id, [build.state], 'failed', { reason: check.reason });
      await this.deps.armAlarm(this.deps.now());
    } else if (check.kind === 'unavailable') {
      // A retry is not a silent preparation delay: Axiom records the stable reason.
      this.deps.log('Environment build entitlement check is unavailable; retrying', {
        environmentId: this.environmentId,
        buildId: build.id,
        reason: check.reason,
        retryInMs: V1_ADMISSION_RETRY_MS,
      });
      await this.deps.armAlarm(this.deps.now() + V1_ADMISSION_RETRY_MS);
    } else if (check.freshAdmission && build.launched_at !== null && build.allocation_id !== null) {
      const target = this.targetOf(build, parseBuildInput(build));
      if (target.provider === 'cloudflare-containers') {
        const generation = await this.deps.provider.billingGeneration?.(this.allocationOf(build));
        if (generation?.kind === 'generation') {
          const recorded: BuildBillingAdmission = {
            admitted: true,
            ...(check.admission === undefined ? {} : { policy: check.admission.policy }),
            billingGeneration: generation.generation,
          };
          this.deps.store.update(build.id, {
            billing_admission: JSON.stringify(recorded),
          });
        } else if (generation?.kind === 'unavailable') {
          const reason = 'billing_generation_unavailable';
          this.deps.log('Environment build entitlement check is unavailable; retrying', {
            environmentId: this.environmentId,
            buildId: build.id,
            reason,
            retryInMs: V1_ADMISSION_RETRY_MS,
          });
          await this.deps.armAlarm(this.deps.now() + V1_ADMISSION_RETRY_MS);
          return { kind: 'unavailable', reason };
        }
      }
    }
    return check;
  }

  /**
   * Persist a queued build and its alarm before acknowledging (plan: "The build
   * coordinator commits the queued record and its next alarm before
   * acknowledging the request"). Admission is re-checked inside the transaction
   * after the provider reads, because deletion, duplicate requests, and another
   * admission can interleave while those awaits are pending.
   */
  private async admit(
    input: ProfileBuildInput,
    target: EnvironmentBuildTarget,
    requestId: string,
    trigger: BuildTrigger,
    actorUserId: string,
    admission?: BuildAdmission
  ): Promise<AdmitResult> {
    const now = this.deps.now();
    const buildId = this.deps.uuid();
    const networkSecretGrants = buildNetworkSecretGrants(this.environmentId, input, target, () =>
      this.deps.networkSecretExcludedUrls()
    );
    const record: BuildInputRecord = buildInputRecordOf(input, target);
    const runtimeRelease = await this.deps.provider.runtimeReleaseId();
    type AdmissionDecision =
      | { kind: 'insert' }
      | { kind: 'coalesce'; buildId: string }
      | { kind: 'result'; result: AdmitResult };
    const evaluate = (): AdmissionDecision => {
      if (this.deps.store.environment()?.deletedAt != null) {
        return { kind: 'result', result: { kind: 'environment_deleted' } };
      }
      const receipt = this.deps.store.requestReceipt(requestId);
      if (receipt !== null) {
        const existing = this.deps.store.build(receipt.build_id);
        return {
          kind: 'result',
          result:
            existing === null ? { kind: 'pruned' } : { kind: 'existing', buildId: existing.id },
        };
      }
      const replay = this.deps.store.buildByRequest(requestId);
      if (replay !== null) {
        return { kind: 'result', result: { kind: 'existing', buildId: replay.id } };
      }
      const active = this.deps.store.activeBuild();
      if (active !== null) {
        if (active.state === 'stopping') {
          return {
            kind: 'result',
            result: { kind: 'conflict', reason: 'cleanup_pending', buildId: active.id },
          };
        }
        if (active.revision === input.reference.configurationRevision) {
          return { kind: 'coalesce', buildId: active.id };
        }
        return {
          kind: 'result',
          result: { kind: 'conflict', reason: 'build_in_progress', buildId: active.id },
        };
      }
      return { kind: 'insert' };
    };
    const preview = evaluate();
    // Couple admission and the alarm by arming before the queued row commits. A failed
    // alarm write aborts admission cleanly, and a crash after commit still leaves a
    // wakeup armed. The transaction re-checks state after the alarm await.
    if (preview.kind === 'insert') await this.deps.armAlarm(now);
    const result = this.deps.transaction((): AdmitResult => {
      const decision = evaluate();
      if (decision.kind === 'result') return decision.result;
      if (decision.kind === 'coalesce') {
        if (admission === 'sandbox_v1') {
          this.deps.store.insertRequestReceipt(requestId, decision.buildId, now);
        }
        return { kind: 'existing', buildId: decision.buildId };
      }
      this.deps.store.insertBuild({
        id: buildId,
        request_id: requestId,
        revision: input.reference.configurationRevision,
        trigger,
        actor_user_id: actorUserId,
        input: JSON.stringify(record),
        encrypted_secrets: JSON.stringify(input.encryptedSecrets),
        network_secret_grants: networkSecretGrants,
        instance: target.instance,
        runtime_release: runtimeRelease,
        admission: admission ?? null,
        state: 'queued',
        cleanup_attempts: 0,
        log_seq: 0,
        log_bytes: 0,
        log_truncated: false,
        stage_times: JSON.stringify({ queued: now }),
        created_at: now,
        deadline_at: now + BUILD_DEADLINE_MS,
      });
      if (admission === 'sandbox_v1') {
        this.deps.store.insertRequestReceipt(requestId, buildId, now);
      }
      if (trigger === 'session') {
        this.deps.store.recordAutoAdmitted(input.reference.configurationRevision, now);
      }
      return { kind: 'admitted', buildId };
    });
    if (result.kind !== 'admitted') {
      if (result.kind === 'existing' || result.kind === 'conflict') {
        const existing = this.deps.store.build(result.buildId);
        if (existing !== null) await this.recoverBuildWakeup(existing);
      }
      return result;
    }
    // Verify the wakeup still exists after commit; an alarm consumed concurrently while the
    // pre-commit write was pending must not strand the newly committed queued build.
    const admitted = this.deps.store.build(result.buildId);
    if (admitted !== null) await this.recoverBuildWakeup(admitted);
    this.deps.log('Environment build admitted', {
      environmentId: this.environmentId,
      buildId,
      revision: input.reference.configurationRevision,
      trigger,
    });
    return result;
  }

  /**
   * Session launch lookup (plan "Session launch"). It reads snapshot metadata and
   * may admit one background build; it never waits for build execution.
   * `provider` is the session's pinned provider. Builds always use the
   * environment's saved target, so a session on another provider can never be
   * served by a rebuild and gets `provider_mismatch` instead. `admission` is
   * `sandbox_v1` for a `/v1` workspace, whose build needs a live entitlement.
   */
  async resolveSnapshot(request: {
    reference: EnvironmentScope;
    actorUserId: string;
    provider: PublishedSnapshot['provider'];
    admission?: BuildAdmission;
  }): Promise<SnapshotResolution> {
    if (this.deps.unsupportedReason(request.reference.owner) !== null) {
      return {
        snapshot: null,
        reason: 'unsupported',
        admission: { status: 'skipped', reason: 'unsupported' },
      };
    }
    const { store } = this.deps;
    store.bindEnvironment(this.environmentId);
    const now = this.deps.now();
    if (store.environment()?.deletedAt != null) {
      return {
        snapshot: null,
        reason: 'deleted',
        admission: { status: 'skipped', reason: 'environment_deleted' },
      };
    }
    const input = await this.deps.environment.buildInput(this.environmentId);
    if (input === null) {
      store.markDeleted(now);
      return {
        snapshot: null,
        reason: 'deleted',
        admission: { status: 'skipped', reason: 'environment_deleted' },
      };
    }
    const target = await this.deps.environment.buildTarget({
      reference: input.reference,
      repoFullName: input.repoFullName,
      commands: input.commands,
      sandboxAllocation: input.sandboxAllocation,
      egressMode: input.egressMode,
    });
    if (!target.ok) {
      return {
        snapshot: null,
        reason: 'unsupported',
        admission: { status: 'skipped', reason: 'unsupported' },
      };
    }
    if (target.target.provider !== request.provider) {
      return {
        snapshot: null,
        reason: 'provider_mismatch',
        admission: { status: 'skipped', reason: 'unsupported' },
      };
    }
    const published = store.published();
    const current = await this.compatibility(target);
    const eligibility = snapshotEligibility(published, request.reference, now, current);
    const snapshot =
      eligibility.eligible && published !== null
        ? {
            snapshotId: published.snapshotId,
            baseImage: published.baseImage,
            provider: published.provider,
            revision: published.revision,
            capturedAt: published.capturedAt,
            buildId: published.buildId,
            stale: eligibility.stale ? eligibility.staleReason : null,
          }
        : null;
    const reason = eligibility.eligible ? 'eligible' : eligibility.reason;
    const admission = replacementNeeded(
      published,
      request.reference.configurationRevision,
      now,
      current
    )
      ? await this.admitAutomatic(
          request.reference,
          input,
          target.target,
          request.actorUserId,
          request.admission
        )
      : ({ status: 'not_needed' } as const);
    if (admission.status === 'skipped' && admission.reason === 'environment_deleted') {
      return {
        snapshot: null,
        reason: 'deleted',
        admission,
      };
    }
    const buildRow = store.activeBuild() ?? store.latestTerminal();
    return {
      snapshot,
      reason,
      admission,
      currentBaseImage: current.baseImage,
      build:
        buildRow === null
          ? null
          : {
              buildId: buildRow.id,
              state: buildRow.state,
              outcome: buildRow.outcome ?? null,
              failureReason: buildRow.failure_reason,
            },
    };
  }

  private async admitAutomatic(
    reference: EnvironmentScope,
    input: ProfileBuildInput,
    target: EnvironmentBuildTarget,
    actorUserId: string,
    admission: BuildAdmission | undefined
  ): Promise<SnapshotAdmission> {
    const { store } = this.deps;
    if (this.deps.unsupportedReason(reference.owner) !== null) {
      return { status: 'skipped', reason: 'unsupported' };
    }
    const current = await this.currentReference();
    if (current === null) {
      store.markDeleted(this.deps.now());
      return { status: 'skipped', reason: 'environment_deleted' };
    }
    // Only the environment's current revision is ever built.
    if (
      current.configurationRevision !== reference.configurationRevision ||
      !sameEnvironmentScope(current, reference)
    ) {
      return { status: 'skipped', reason: 'revision_superseded' };
    }
    const active = store.activeBuild();
    if (active !== null) {
      await this.recoverBuildWakeup(active);
      if (active.state === 'stopping') return { status: 'skipped', reason: 'cleanup_pending' };
      if (active.revision === reference.configurationRevision) {
        return sameEnvironmentScope(parseBuildInput(active).reference, reference)
          ? { status: 'active', buildId: active.id }
          : { status: 'skipped', reason: 'revision_superseded' };
      }
      return { status: 'skipped', reason: 'build_in_progress' };
    }
    const backoff = automaticAdmission(
      store.autoAttempt(reference.configurationRevision),
      this.deps.now()
    );
    if (!backoff.admit) return { status: 'skipped', reason: 'backoff', retryAt: backoff.retryAt };
    if (input.reference.configurationRevision !== reference.configurationRevision) {
      return { status: 'skipped', reason: 'revision_superseded' };
    }
    if (networkSecretBuildRejection(input.networkSecrets, target))
      return { status: 'skipped', reason: 'unsupported' };
    if (admission === 'sandbox_v1' && this.deps.sandboxV1Admission !== undefined) {
      const entitled = await this.deps.sandboxV1Admission({
        owner: input.reference.owner,
        actorUserId,
        target,
        recordedAdmission: false,
      });
      if (!entitled.ok) {
        this.deps.log('Automatic environment build is not entitled', {
          environmentId: this.environmentId,
          reason: entitled.reason,
          retryable: entitled.retryable,
        });
        return { status: 'skipped', reason: entitled.retryable ? 'unavailable' : 'unsupported' };
      }
    }
    let admitted: AdmitResult;
    try {
      admitted = await this.admit(
        input,
        target,
        `session:${reference.configurationRevision}:${this.deps.uuid()}`,
        'session',
        actorUserId,
        admission
      );
    } catch (error) {
      if (error instanceof NetworkSecretConfigurationError)
        return { status: 'skipped', reason: 'network_secret_configuration_invalid' };
      throw error;
    }
    switch (admitted.kind) {
      case 'admitted':
        return { status: 'admitted', buildId: admitted.buildId };
      case 'existing':
        return { status: 'active', buildId: admitted.buildId };
      case 'pruned':
        return { status: 'skipped', reason: 'unavailable' };
      case 'environment_deleted':
        return { status: 'skipped', reason: 'environment_deleted' };
      case 'conflict':
        return { status: 'skipped', reason: admitted.reason };
    }
  }

  // --- reads -----------------------------------------------------------------

  /** The environment's current scope, the shape the stored build records use. */
  private async currentReference(): Promise<EnvironmentScope | null> {
    return this.deps.environment.reference(this.environmentId);
  }

  /** The provider/base identity and runtime ABI a session would start with now. */
  private async compatibility(
    target: BuildTargetResolution | null
  ): Promise<SnapshotCompatibility> {
    const base = await this.deps.provider.snapshotBase({
      target,
      sandboxId: this.deps.builderSandboxId,
    });
    return { ...base, runtimeAbi: RUNTIME_BASE_ABI };
  }

  /**
   * The current target for a status read, or `unknown` when it could not be
   * resolved now. A transient resolver failure must not fail the read or mark
   * the published snapshot incompatible.
   */
  private async currentTarget(
    cacheConnection = false
  ): Promise<BuildTargetResolution | null | 'unknown'> {
    try {
      const input = await this.deps.environment.buildInput(this.environmentId);
      if (input === null) return null;
      return await this.deps.environment.buildTarget({
        reference: input.reference,
        repoFullName: input.repoFullName,
        commands: input.commands,
        sandboxAllocation: input.sandboxAllocation,
        egressMode: input.egressMode,
        cacheConnection,
      });
    } catch (error) {
      this.deps.log('Environment build target is temporarily unavailable', {
        environmentId: this.environmentId,
        error: error instanceof Error ? error.name : 'unknown',
      });
      return 'unknown';
    }
  }

  async status(
    currentRevision: number,
    owner: EnvironmentReference['owner']
  ): Promise<EnvironmentBuildStatus> {
    const { store } = this.deps;
    const now = this.deps.now();
    const activeBeforeTarget = store.activeBuild();
    const target = await this.currentTarget(activeBeforeTarget !== null);
    const active = store.activeBuild();
    const latest = store.latestTerminal();
    const published = store.published();
    const current: SnapshotCompatibility =
      target === 'unknown'
        ? {
            ...(await this.deps.provider.snapshotBase({ previous: published })),
            runtimeAbi: RUNTIME_BASE_ABI,
          }
        : await this.compatibility(target);
    const attempt = store.autoAttempt(currentRevision);
    const backoff = automaticAdmission(attempt, now);
    const unsupported =
      this.deps.unsupportedReason(owner) ??
      (target !== null && target !== 'unknown' && !target.ok ? target.reason : null);
    return {
      environmentId: this.environmentId,
      supported: unsupported === null,
      unsupportedReason: unsupported,
      configurationRevision: currentRevision,
      activeBuild: active === null ? null : summarize(active),
      latestBuild: latest === null ? null : summarize(latest),
      published:
        published === null ? null : summarizeSnapshot(published, currentRevision, now, current),
      automaticBackoff:
        attempt !== null && attempt.failures > 0 && !backoff.admit
          ? {
              revision: currentRevision,
              failures: attempt.failures,
              nextAttemptAt: backoff.retryAt,
            }
          : null,
      sessionPreparationBudgetMs: CONTROL_PLANE_TIMERS.sandbox.routePreparationMs,
    };
  }

  /** One stored build of this environment, or null for a build this environment never had. */
  build(buildId: string): EnvironmentBuildSummary | null {
    const build = this.deps.store.build(buildId);
    return build === null ? null : summarize(build);
  }

  logs(buildId: string, cursor: number | undefined, limit: number): EnvironmentBuildLogs | null {
    const build = this.deps.store.build(buildId);
    if (build === null) return null;
    const lines =
      cursor === undefined
        ? this.deps.store.readRecentLogs(buildId, limit)
        : this.deps.store.readLogs(buildId, cursor, limit);
    const nextCursor =
      lines.length === 0 ? (cursor ?? 0) : (lines[lines.length - 1]?.seq ?? cursor ?? 0);
    return {
      buildId,
      lines,
      nextCursor,
      truncated: build.log_truncated,
      complete: isTerminal(build.state) && nextCursor >= build.log_seq,
    };
  }

  // --- control ---------------------------------------------------------------

  async cancel(buildId: string): Promise<EnvironmentBuildCancelResult> {
    const now = this.deps.now();
    const queued = this.deps.store.transition(buildId, ['queued'], {
      state: 'canceled',
      outcome: 'canceled',
      encrypted_secrets: null,
      network_secret_grants: null,
      finished_at: now,
    });
    if (queued !== null) return { status: 'canceled' };
    const stopping = this.beginStopping(
      buildId,
      ['preparing', 'capturing', 'publishing'],
      'canceled',
      {
        reason: 'canceled',
      }
    );
    if (stopping === null) return { status: 'not_active' };
    await this.deps.armAlarm(now);
    return { status: 'canceling' };
  }

  /**
   * Environment deletion: stop admission at once and stop an active build. Only
   * PostgreSQL decides that the environment is gone; a notice for an existing
   * environment, a draft included, changes nothing.
   */
  async environmentDeleted(): Promise<void> {
    const { store } = this.deps;
    if (await this.deps.environment.exists(this.environmentId)) return;
    store.bindEnvironment(this.environmentId);
    store.markDeleted(this.deps.now());
    if (store.published()) await this.deps.armAlarm(this.deps.now());
    const active = store.activeBuild();
    if (active === null) return;
    if (active.state === 'queued') {
      store.transition(active.id, ['queued'], {
        state: 'obsolete',
        outcome: 'obsolete',
        failure_reason: 'environment_deleted',
        encrypted_secrets: null,
        network_secret_grants: null,
        finished_at: this.deps.now(),
      });
      return;
    }
    this.beginStopping(active.id, ['preparing', 'capturing', 'publishing'], 'obsolete', {
      reason: 'environment_deleted',
    });
    await this.deps.armAlarm(this.deps.now());
  }

  // --- runner callbacks ------------------------------------------------------

  async authorizeRunner(
    auth: RunnerAuth,
    states: readonly BuildState[]
  ): Promise<BuildRow | RunnerRefusal> {
    if (auth.environmentId !== this.environmentId) return { refused: 'unauthorized' };
    // Verify the async credential first, then read the build synchronously so this
    // callback observes logs, sequence counters, cancellations, and terminal states
    // written while the credential check was pending.
    if (!(await this.deps.runnerCredentialMatches(auth, auth.credential))) {
      return { refused: 'unauthorized' };
    }
    const build = this.deps.store.build(auth.buildId);
    if (build === null || build.allocation_id !== auth.allocationId) {
      return { refused: 'unauthorized' };
    }
    if (!states.includes(build.state)) return { refused: 'gone' };
    return build;
  }

  /** The builder's inputs. Secrets are decrypted only into this reply. */
  async runnerInput(auth: RunnerAuth): Promise<EnvironmentBuildInput | RunnerRefusal> {
    const build = await this.authorizeRunner(auth, ACTIVE_RUNNER_STATES);
    if ('refused' in build) return build;
    const prepared = await this.deps.preparation.prepareInput(build);
    if (!('refused' in prepared)) return prepared;
    if (
      prepared.refused === 'repository_unauthorized' ||
      prepared.refused === 'input_unavailable'
    ) {
      await this.failRunning(
        build.id,
        prepared.refused,
        'detail' in prepared ? prepared.detail : undefined
      );
      return { refused: 'gone' };
    }
    return { refused: prepared.refused };
  }

  /** The runner removed repository credentials; no alias of the build resolves again. */
  async runnerRetireScm(auth: RunnerAuth): Promise<'ok' | RunnerRefusal> {
    const build = await this.authorizeRunner(auth, ['preparing']);
    if ('refused' in build) return build;
    return this.deps.preparation.retireScm(build);
  }

  async runnerStartupFailure(
    auth: RunnerAuth,
    code: StartupFailureCode
  ): Promise<'ok' | RunnerRefusal> {
    const build = await this.authorizeRunner(auth, ['preparing']);
    if ('refused' in build) return build;
    await this.failRunning(build.id, 'builder_start_failed', buildStartupFailureDetail(code));
    return 'ok';
  }

  async refuseBuild(buildId: string, reason: BuilderRefusal): Promise<void> {
    const obsolete = reason === 'environment_deleted' || reason === 'configuration_changed';
    const changed = this.beginStopping(buildId, ['preparing'], obsolete ? 'obsolete' : 'failed', {
      reason,
    });
    if (changed) await this.deps.armAlarm(this.deps.now());
  }

  async runnerEvents(
    auth: RunnerAuth,
    events: EnvironmentBuildEvents
  ): Promise<EnvironmentBuildEventsReply | RunnerRefusal> {
    const authorized = await this.authorizeRunner(auth, ['preparing', 'stopping']);
    if ('refused' in authorized) return authorized;
    if (authorized.state === 'stopping') return { action: 'cancel' };
    const now = this.deps.now();
    const outcome = this.deps.transaction((): EnvironmentBuildEventsReply | RunnerRefusal => {
      // Re-read inside the write transaction. Concurrent events can resolve
      // their credential checks together, so the snapshot authorizeRunner
      // returned may predate another callback's log and sequence writes.
      const build = this.deps.store.build(authorized.id);
      if (build === null || build.allocation_id !== auth.allocationId) {
        return { refused: 'unauthorized' };
      }
      if (build.state === 'stopping') return { action: 'cancel' };
      if (build.state !== 'preparing') return { refused: 'gone' };
      const fresh =
        build.last_event_sequence === null || events.sequence > build.last_event_sequence;
      if (fresh && events.logs !== undefined && events.logs.length > 0) {
        this.deps.store.appendLogs(build, events.logs);
      }
      this.deps.store.update(build.id, {
        last_heartbeat_at: now,
        ...(fresh ? { last_event_sequence: events.sequence } : {}),
        ...(fresh && events.step !== undefined ? { runner_step: events.step } : {}),
      });
      return { action: 'continue' };
    });
    if ('refused' in outcome || outcome.action !== 'continue') return outcome;
    const build = this.deps.store.build(authorized.id) ?? authorized;
    if (now - this.lastLeaseRenewalAt >= LEASE_RENEW_INTERVAL_MS) {
      this.lastLeaseRenewalAt = now;
      const reference = await this.currentReference();
      if (reference === null) {
        this.deps.store.markDeleted(now);
        const stopping = this.beginStopping(build.id, [build.state], 'obsolete', {
          reason: 'environment_deleted',
        });
        if (stopping !== null) await this.deps.armAlarm(this.deps.now());
        return { action: 'cancel' };
      }
      if (!(await this.checkActorAccess(build, reference))) return { action: 'cancel' };
      const check = await this.recheckV1(build);
      if (check.kind === 'denied') return { action: 'cancel' };
      if (check.kind === 'allowed') {
        await this.deps.provider
          .bind(this.allocationOf(build))
          .renewLease()
          .catch(error =>
            this.logLeaseRenewalFailure(build, auth.allocationId, 'runner_events', error)
          );
      }
    }
    return { action: 'continue' };
  }

  async runnerResult(
    auth: RunnerAuth,
    result: EnvironmentBuildResult
  ): Promise<'ok' | RunnerRefusal> {
    const build = await this.authorizeRunner(auth, [
      'preparing',
      'capturing',
      'publishing',
      'stopping',
    ]);
    if ('refused' in build) return build;
    // A replayed result after the first was applied is acknowledged once more.
    if (build.state !== 'preparing') return 'ok';
    const now = this.deps.now();
    if (result.outcome === 'ready') {
      if (this.deps.preparation.confirmArtifact(build) === 'cleanup_failed') {
        await this.failRunning(build.id, 'cleanup_failed');
        return { refused: 'gone' };
      }
      const ready =
        result.members !== undefined
          ? {
              source_commit: null,
              source_branch: null,
              pin_group: JSON.stringify(result.members),
            }
          : { source_commit: result.commit, source_branch: result.branch };
      const captured = this.deps.store.transition(build.id, ['preparing'], {
        state: 'capturing',
        ...ready,
        setup_duration_ms: result.setupDurationMs,
        capture_id: this.deps.uuid(),
        last_heartbeat_at: now,
        stage_times: withStage(build, 'capturing', now),
      });
      if (captured !== null) {
        invalidateBuilderNetworkSecretCache(this.deps.store);
        await this.deps.armAlarm(now);
      }
      return 'ok';
    }
    await this.failRunning(build.id, result.reason, result.detail);
    return 'ok';
  }

  // --- execution ---------------------------------------------------------------

  /** One alarm pass: advance the active build, retry due cleanups, prune history. */
  async alarm(): Promise<void> {
    const { store } = this.deps;
    const now = this.deps.now();
    let needsBoundedRetry = false;
    let snapshotCleanupAt: number | null = null;
    let snapshotCleanupFailed = false;
    try {
      const active = store.activeBuild();
      if (active !== null) {
        try {
          await this.advance(active);
        } catch (error) {
          needsBoundedRetry = true;
          this.logAlarmFailure('advance', error, active.id);
        }
      }
      let cleanups: BuildRow[] = [];
      try {
        cleanups = store.dueCleanups(this.deps.now());
      } catch (error) {
        needsBoundedRetry = true;
        this.logAlarmFailure('due_cleanups', error);
      }
      for (const stopping of cleanups) {
        if (stopping.id === active?.id) continue;
        try {
          await this.advanceStopping(stopping);
        } catch (error) {
          needsBoundedRetry = true;
          this.logAlarmFailure('advance_stopping', error, stopping.id);
        }
      }
      try {
        snapshotCleanupAt = await this.reconcileSnapshotCleanup();
      } catch (error) {
        snapshotCleanupFailed = true;
        this.logAlarmFailure('snapshot_cleanup', error);
      }
      try {
        store.prune(now);
      } catch (error) {
        this.logAlarmFailure('prune', error);
      }
    } finally {
      let nextAlarmFailed = false;
      let next: number | null = null;
      try {
        next = this.nextAlarm();
      } catch (error) {
        nextAlarmFailed = true;
        this.logAlarmFailure('next_alarm', error);
      }
      if (nextAlarmFailed) {
        next = this.deps.now() + PREPARING_TICK_MS;
      } else if (needsBoundedRetry && next !== null && next <= this.deps.now()) {
        next = this.deps.now() + PREPARING_TICK_MS;
      }
      if (next !== null) await this.deps.armAlarm(next);
      if (snapshotCleanupFailed && snapshotCleanupAt === null) {
        snapshotCleanupAt = this.deps.now() + PREPARING_TICK_MS;
      }
      if (snapshotCleanupAt !== null) await this.deps.armAlarm(snapshotCleanupAt);
    }
  }

  private logAlarmFailure(step: string, error: unknown, buildId?: string): void {
    this.deps.log('Environment build alarm step failed; retrying', {
      environmentId: this.environmentId,
      ...(buildId === undefined ? {} : { buildId }),
      step,
      error: error instanceof Error ? error.name : 'unknown',
    });
  }

  private logLeaseRenewalFailure(
    build: BuildRow,
    allocationId: string,
    phase: 'runner_events' | 'preparing' | 'capturing',
    error: unknown
  ): void {
    this.deps.log('Environment build lease renewal failed', {
      environmentId: this.environmentId,
      buildId: build.id,
      allocationId,
      phase,
      error: error instanceof Error ? error.name : 'unknown',
    });
  }

  private async reconcileSnapshotCleanup(): Promise<number | null> {
    const { provider, store } = this.deps;
    const cleanup = provider.snapshotCleanup;
    if (!cleanup) return null;
    const now = this.deps.now();
    const expiry = this.deps.transaction(() => {
      const current = store.published();
      if (!current || !cleanup.manages(current.provider)) return null;
      const expiresAt = current.capturedAt + SNAPSHOT_ELIGIBLE_LIFETIME_MS;
      if (store.environment()?.deletedAt == null && expiresAt > now) return expiresAt;
      store.queueSnapshotCleanup(current, now);
      store.clearPublishedSnapshot();
      return null;
    });
    for (const entry of store
      .snapshotCleanups()
      .filter(entry => entry.nextAt <= now)
      .slice(0, 4)) {
      const { snapshot } = entry;
      const build = store.build(snapshot.buildId);
      let result: 'done' | 'pending' = 'pending';
      if (build) {
        try {
          result = await cleanup.release(
            snapshot,
            this.allocationOf(build),
            this.lifecycleOf(build.id)
          );
        } catch {
          // The retired descriptor and its owning build stay available for another attempt.
        }
      }
      if (result === 'done') store.clearSnapshotCleanup(snapshot.buildId);
      else
        store.queueSnapshotCleanup(
          snapshot,
          now + cleanupRetryDelay(CLEANUP_ATTEMPTS_BEFORE_FAILURE)
        );
    }
    const retryAt = store.snapshotCleanups()[0]?.nextAt;
    return expiry === null ? (retryAt ?? null) : Math.min(expiry, retryAt ?? expiry);
  }

  private nextAlarm(): number | null {
    const active = this.deps.store.activeBuild();
    return active === null ? null : nextBuildAlarmAt(active, this.deps.now());
  }

  private async advance(build: BuildRow): Promise<void> {
    if (build.state !== 'stopping') {
      const reason =
        this.deps.unsupportedReason(parseBuildInput(build).reference.owner) !== null
          ? 'snapshots_disabled'
          : build.runtime_release === null
            ? 'runtime_changed'
            : null;
      if (reason !== null) {
        if (build.state === 'queued') {
          this.terminalWithoutAllocation(build, 'obsolete', reason);
        } else {
          this.beginStopping(build.id, [build.state], 'obsolete', { reason });
        }
        return;
      }
    }
    switch (build.state) {
      case 'queued':
        return this.advanceQueued(build);
      case 'preparing':
        return this.advancePreparing(build);
      case 'capturing':
        return this.advanceCapturing(build);
      case 'publishing':
        return this.advancePublishing(build);
      case 'stopping':
        return this.advanceStopping(build);
      default:
        return;
    }
  }

  private terminalWithoutAllocation(
    build: BuildRow,
    outcome: BuildOutcome,
    reason: string,
    detail?: string
  ): void {
    const now = this.deps.now();
    const done = this.deps.store.transition(build.id, ['queued'], {
      state: outcome,
      outcome,
      failure_reason: reason,
      failure_detail: detail ?? null,
      encrypted_secrets: null,
      network_secret_grants: null,
      finished_at: now,
    });
    if (done !== null) this.recordAutomaticOutcome(done);
    this.deps.log('Environment build ended before allocation', {
      environmentId: this.environmentId,
      buildId: build.id,
      outcome,
      reason,
    });
  }

  /** Authorize every member before any builder work; one failure fails the build. */
  private async authorizeBuildMembers(
    input: BuildInputRecord,
    actorUserId: string
  ): Promise<'ok' | 'unavailable' | 'unauthorized'> {
    const members = buildInputMembers(input);
    if (members.length === 0) return 'unauthorized';
    const lookup = (member: EnvironmentReferenceRepository) => {
      try {
        return this.deps.environment
          .gitSource({ reference: input.reference, member, actorUserId })
          .then(
            git => ({ kind: 'result' as const, git }),
            (error: unknown) => ({ kind: 'threw' as const, error })
          );
      } catch (error) {
        return Promise.resolve({ kind: 'threw' as const, error });
      }
    };
    for (let offset = 0; offset < members.length; offset += MEMBER_AUTHORIZATION_CONCURRENCY) {
      const batch = members.slice(offset, offset + MEMBER_AUTHORIZATION_CONCURRENCY);
      const platformCounts = new Map<
        EnvironmentReferenceRepository['identity']['platform'],
        number
      >();
      for (const member of batch) {
        const platform = member.identity.platform;
        platformCounts.set(platform, (platformCounts.get(platform) ?? 0) + 1);
      }
      const outcomes = batch.map(member => ({ member, pending: lookup(member) }));
      for (const { member, pending } of outcomes) {
        const outcome = await pending;
        if (outcome.kind === 'threw') throw outcome.error;
        let git = outcome.git;
        if (
          !git.ok &&
          git.reason === 'unavailable' &&
          (member.identity.platform === 'gitlab' || member.identity.platform === 'bitbucket') &&
          (platformCounts.get(member.identity.platform) ?? 0) > 1
        ) {
          // Siblings sharing one OAuth integration can pass the refresh precheck
          // together, then lose the exchange-lease race and report unavailable.
          // Wait for the batch to settle so a winning sibling has stored the new
          // credential, then retry once to reuse it instead of deferring the build.
          await Promise.all(outcomes.map(entry => entry.pending));
          const retried = await lookup(member);
          if (retried.kind === 'threw') throw retried.error;
          git = retried.git;
        }
        if (!git.ok) {
          return git.reason === 'unavailable' ? 'unavailable' : 'unauthorized';
        }
      }
    }
    return 'ok';
  }

  /** Execution order steps 1 to 4: recheck, persist the allocation intent, start the builder. */
  private async advanceQueued(build: BuildRow): Promise<void> {
    const now = this.deps.now();
    if (now >= build.deadline_at)
      return this.terminalWithoutAllocation(build, 'failed', 'deadline');
    if (this.deps.store.environment()?.deletedAt != null) {
      return this.terminalWithoutAllocation(build, 'obsolete', 'environment_deleted');
    }
    const input = parseBuildInput(build);
    const reference = await this.currentReference();
    if (reference === null) {
      this.deps.store.markDeleted(now);
      return this.terminalWithoutAllocation(build, 'obsolete', 'environment_deleted');
    }
    if (
      reference.configurationRevision !== build.revision ||
      !sameEnvironmentScope(reference, input.reference)
    ) {
      return this.terminalWithoutAllocation(build, 'obsolete', 'configuration_changed');
    }
    if (!(await this.checkActorAccess(build, reference))) return;
    const authorization = await this.authorizeBuildMembers(input, build.actor_user_id);
    if (authorization !== 'ok') {
      if (authorization === 'unavailable') return; // The next alarm retries within the deadline.
      return this.terminalWithoutAllocation(build, 'failed', 'repository_unauthorized');
    }
    const target = this.targetOf(build, input);
    const allocation = this.allocationFor(build, input, target, this.deps.uuid());
    // Plan step 2: the allocation intent is durable before the provider request.
    const preparing = this.deps.transaction(() => {
      const admitted = this.deps.store.transition(build.id, ['queued'], {
        state: 'preparing',
        allocation_id: allocation.allocationId,
        stage_times: withStage(build, 'preparing', this.deps.now()),
      });
      if (admitted !== null) this.deps.preparation.admit(admitted);
      return admitted;
    });
    if (preparing === null) return;
    await this.launch(preparing);
  }

  private async launch(build: BuildRow): Promise<void> {
    const allocation = this.allocationOf(build);
    const provider = this.deps.provider.bind(allocation);
    const state = this.lifecycleOf(build.id);
    const url = this.deps.runnerUrl(this.environmentId, build.id);
    if (url === null) {
      this.beginStopping(build.id, ['preparing'], 'failed', { reason: 'builder_start_failed' });
      return;
    }
    const input = parseBuildInput(build);
    const target = this.targetOf(build, input);
    // A queued `/v1` build can lose its entitlement (a paid-to-shadow downgrade, a removed
    // BYOC enrollment) after admission; it must not start compute the API would now refuse.
    // An unavailable lookup retries on the alarm instead of starting or stopping.
    const entitlement = await this.recheckV1(build, { fresh: true });
    if (entitlement.kind !== 'allowed') return;
    let billingAdmission: ProviderBillingAdmission | void;
    try {
      billingAdmission = await provider.admitBilling(
        this.deps.billingInput({
          owner: input.reference.owner,
          actorUserId: build.actor_user_id,
          sandboxId: allocation.sandboxId,
          buildId: build.id,
        })
      );
    } catch (error) {
      const reason =
        getContainerCapacityFailureReason(error) ??
        (error instanceof ProviderCreationError && error.code === 'insufficient_credits'
          ? 'billing_blocked'
          : 'billing_unavailable');
      this.beginStopping(build.id, ['preparing'], 'failed', { reason });
      return;
    }
    if (this.deps.store.build(build.id)?.state !== 'preparing') return;
    const credential = await this.deps.runnerCredential({
      environmentId: this.environmentId,
      buildId: build.id,
      allocationId: allocation.allocationId,
    });
    const allowlistPolicy =
      input.egressPolicy?.egressMode === 'allowlist'
        ? {
            egressAllowlist: input.egressPolicy.egressAllowlist ?? [],
            repositoryUrls: buildInputMembers(input).map(memberCloneUrl),
          }
        : undefined;
    try {
      await provider.launch(
        {
          runner: { url, credential },
          networkSecretHosts: readBuildNetworkSecretGrants(build).flatMap(
            secret => secret.allowedHosts
          ),
          ...(allowlistPolicy ?? {}),
          deadlineAt: build.deadline_at,
        },
        state
      );
    } catch (error) {
      if (error instanceof BuilderRetryableError) {
        // The provider request may still land; keep preparing and inspect again.
        this.deps.log('Environment builder start is uncertain; retrying', {
          environmentId: this.environmentId,
          buildId: build.id,
        });
        return;
      }
      const reason = 'builder_start_failed' as const;
      this.deps.log('Environment builder start failed', {
        environmentId: this.environmentId,
        buildId: build.id,
        reason,
      });
      this.beginStopping(build.id, ['preparing'], 'failed', { reason });
      return;
    }
    const now = this.deps.now();
    this.lastLeaseRenewalAt = now;
    const recordedAdmission: BuildBillingAdmission | null =
      target.provider === 'cloudflare-containers' &&
      billingAdmission?.billingGeneration !== undefined
        ? {
            admitted: true,
            ...(entitlement.admission === undefined
              ? {}
              : { policy: entitlement.admission.policy }),
            billingGeneration: billingAdmission.billingGeneration,
          }
        : null;
    this.deps.store.transition(build.id, ['preparing'], {
      launched_at: now,
      billing_admission: recordedAdmission === null ? null : JSON.stringify(recordedAdmission),
      stage_times: withStage(build, 'launched', now),
    });
  }

  private async advancePreparing(build: BuildRow): Promise<void> {
    const now = this.deps.now();
    if (now >= build.deadline_at) {
      this.beginStopping(build.id, ['preparing'], 'failed', { reason: 'deadline' });
      return;
    }
    if (this.deps.store.environment()?.deletedAt != null) {
      this.beginStopping(build.id, ['preparing'], 'obsolete', { reason: 'environment_deleted' });
      return;
    }
    const reference = await this.currentReference();
    if (reference === null) {
      this.deps.store.markDeleted(now);
      this.beginStopping(build.id, ['preparing'], 'obsolete', { reason: 'environment_deleted' });
      return;
    }
    if (reference.configurationRevision !== build.revision) {
      this.beginStopping(build.id, ['preparing'], 'obsolete', { reason: 'configuration_changed' });
      return;
    }
    if (!(await this.checkActorAccess(build, reference))) return;
    if (build.launched_at === null) {
      // A restart interrupted the start; the builder launch is idempotent per allocation.
      await this.launch(build);
      return;
    }
    const lastReport = build.last_heartbeat_at;
    if (
      (lastReport === null && now - build.launched_at >= BUILDER_FIRST_REPORT_MS) ||
      (lastReport !== null && now - lastReport >= BUILDER_REPORT_LOSS_MS)
    ) {
      this.beginStopping(build.id, ['preparing'], 'failed', { reason: 'builder_lost' });
      return;
    }
    if (now - this.lastLeaseRenewalAt >= LEASE_RENEW_INTERVAL_MS) {
      this.lastLeaseRenewalAt = now;
      const check = await this.recheckV1(build);
      if (check.kind !== 'allowed') return;
      const allocation = this.allocationOf(build);
      await this.deps.provider
        .bind(allocation)
        .renewLease()
        .catch(error =>
          this.logLeaseRenewalFailure(build, allocation.allocationId, 'preparing', error)
        );
    }
  }

  /** Plan step 8: capture under the persisted id; a lost reply is read back, never retaken. */
  private async advanceCapturing(build: BuildRow): Promise<void> {
    if (this.deps.now() >= build.deadline_at) {
      this.beginStopping(build.id, ['capturing'], 'failed', { reason: 'deadline' });
      return;
    }
    if (build.capture_id === null) {
      this.beginStopping(build.id, ['capturing'], 'failed', { reason: 'capture_failed' });
      return;
    }
    const reference = await this.currentReference();
    if (reference === null) {
      this.deps.store.markDeleted(this.deps.now());
      this.beginStopping(build.id, ['capturing'], 'obsolete', { reason: 'environment_deleted' });
      return;
    }
    if (!(await this.checkActorAccess(build, reference))) return;
    const allocation = this.allocationOf(build);
    const provider = this.deps.provider.bind(allocation);
    const check = await this.recheckV1(build);
    if (check.kind === 'denied') return;
    if (check.kind === 'allowed')
      await provider
        .renewLease()
        .catch(error =>
          this.logLeaseRenewalFailure(build, allocation.allocationId, 'capturing', error)
        );
    let result;
    try {
      result = await provider.capture(build.capture_id, this.lifecycleOf(build.id));
    } catch {
      // The reply was lost; the next pass reads the stored result by capture id.
      return;
    }
    if (result.status === 'in_progress') return;
    if (result.status === 'failed') {
      this.beginStopping(build.id, ['capturing'], 'failed', {
        reason: result.reason === 'uncertain' ? 'capture_uncertain' : 'capture_failed',
      });
      return;
    }
    const now = this.deps.now();
    const publishing = this.deps.store.transition(build.id, ['capturing'], {
      state: 'publishing',
      capture_result: JSON.stringify(result),
      stage_times: withStage(build, 'publishing', now),
    });
    if (publishing !== null) await this.advancePublishing(publishing);
  }

  /** Settle known account admission errors so they cannot strand an active build. */
  private async checkActorAccess(
    build: BuildRow,
    reference: EnvironmentReference
  ): Promise<boolean> {
    let reason: string;
    try {
      const access = await this.deps.environment.actorAccess(reference.owner, build.actor_user_id);
      if (environmentBuildActorAllowed(access, build.trigger)) return true;
      reason = 'actor_unauthorized';
    } catch (error) {
      const failure = getContainerCapacityFailureReason(error);
      if (failure === undefined) throw error;
      reason = failure;
    }
    if (build.state === 'queued') {
      this.terminalWithoutAllocation(build, 'failed', reason);
    } else {
      const stopping = this.beginStopping(build.id, [build.state], 'failed', { reason });
      if (stopping !== null) await this.deps.armAlarm(this.deps.now());
    }
    return false;
  }

  /** Plan steps 9 and 10: recheck everything, then replace the descriptor atomically. */
  private async advancePublishing(build: BuildRow): Promise<void> {
    const now = this.deps.now();
    if (now >= build.deadline_at) {
      this.beginStopping(build.id, ['publishing'], 'failed', { reason: 'deadline' });
      return;
    }
    if (this.deps.store.environment()?.deletedAt != null) {
      this.beginStopping(build.id, ['publishing'], 'obsolete', { reason: 'environment_deleted' });
      return;
    }
    const input = parseBuildInput(build);
    const reference = await this.currentReference();
    if (reference === null) {
      this.deps.store.markDeleted(now);
      this.beginStopping(build.id, ['publishing'], 'obsolete', { reason: 'environment_deleted' });
      return;
    }
    if (
      reference.configurationRevision !== build.revision ||
      !sameEnvironmentScope(reference, input.reference)
    ) {
      this.beginStopping(build.id, ['publishing'], 'obsolete', { reason: 'configuration_changed' });
      return;
    }
    if (!(await this.checkActorAccess(build, reference))) return;
    const authorization = await this.authorizeBuildMembers(input, build.actor_user_id);
    if (authorization !== 'ok') {
      if (authorization === 'unavailable' && now < build.deadline_at) return;
      this.beginStopping(build.id, ['publishing'], 'failed', { reason: 'repository_unauthorized' });
      return;
    }
    const capture = parseCaptureResult(build.capture_result);
    if (capture === null) {
      this.beginStopping(build.id, ['publishing'], 'failed', { reason: 'capture_failed' });
      return;
    }
    const target = this.targetOf(build, input);
    const descriptor = buildPublishedDescriptor({
      build,
      environmentId: this.environmentId,
      reference: input.reference,
      capture,
      target,
      now,
    });
    if (descriptor === null) {
      this.beginStopping(build.id, ['publishing'], 'failed', { reason: 'capture_failed' });
      return;
    }
    const published = this.deps.transaction(() => {
      const stopping = this.beginStopping(build.id, ['publishing'], 'succeeded', {});
      if (stopping === null) return false;
      const previous = this.deps.store.published();
      if (previous && this.deps.provider.snapshotCleanup?.manages(previous.provider))
        this.deps.store.queueSnapshotCleanup(previous, now);
      this.deps.store.publish(descriptor);
      return true;
    });
    if (published) {
      this.deps.log('Environment snapshot published', {
        environmentId: this.environmentId,
        buildId: build.id,
        revision: build.revision,
        setupDurationMs: build.setup_duration_ms ?? 0,
      });
    }
  }

  /** Plan step 11: stop the exact builder allocation; retain evidence until confirmed. */
  private async advanceStopping(build: BuildRow): Promise<void> {
    const now = this.deps.now();
    if (build.next_cleanup_at !== null && build.next_cleanup_at > now) return;
    if (build.allocation_id === null) {
      this.finalize(build);
      return;
    }
    let result: 'terminal' | 'retryable';
    try {
      result = await this.deps.provider
        .bind(this.allocationOf(build))
        .stop(this.lifecycleOf(build.id));
    } catch {
      result = 'retryable';
    }
    if (result === 'terminal') {
      this.finalize(build);
      return;
    }
    const attempts = build.cleanup_attempts + 1;
    this.deps.store.transition(build.id, ['stopping'], {
      cleanup_attempts: attempts,
      next_cleanup_at: now + cleanupRetryDelay(attempts),
      cleanup_error: attempts >= CLEANUP_ATTEMPTS_BEFORE_FAILURE ? 'stop_unconfirmed' : null,
    });
  }

  private finalize(build: BuildRow): void {
    const outcome = build.outcome ?? 'failed';
    const done = this.deps.store.transition(build.id, ['stopping'], {
      state: outcome,
      encrypted_secrets: null,
      network_secret_grants: null,
      cleanup_error: null,
      next_cleanup_at: null,
      finished_at: this.deps.now(),
      stage_times: withStage(build, 'finished', this.deps.now()),
    });
    if (done === null) return;
    this.recordAutomaticOutcome(done);
    this.deps.log('Environment build finished', {
      environmentId: this.environmentId,
      buildId: build.id,
      outcome,
      reason: build.failure_reason,
    });
  }

  private recordAutomaticOutcome(build: BuildRow): void {
    if (build.state === 'succeeded') {
      this.deps.store.recordAutoSuccess(build.revision);
      return;
    }
    if (
      build.trigger === 'session' &&
      build.state === 'failed' &&
      build.failure_reason !== null &&
      COUNTED_FAILURE_REASONS.has(build.failure_reason)
    ) {
      this.deps.store.recordAutoFailure(build.revision, this.deps.now());
    }
  }

  /**
   * Persist cleanup intent with the intended outcome (plan: "Persist cleanup
   * intent before stopping"). A failure reason is written only with a failed
   * or obsolete outcome.
   */
  private beginStopping(
    buildId: string,
    from: readonly BuildState[],
    outcome: BuildOutcome,
    failure: { reason?: string; detail?: string }
  ): BuildRow | null {
    const now = this.deps.now();
    const current = this.deps.store.build(buildId);
    if (current === null) return null;
    const stopping = this.deps.store.transition(buildId, from, {
      state: 'stopping',
      outcome,
      ...(failure.reason === undefined ? {} : { failure_reason: failure.reason }),
      ...(failure.detail === undefined ? {} : { failure_detail: failure.detail }),
      next_cleanup_at: null,
      stage_times: withStage(current, 'stopping', now),
    });
    if (stopping !== null) invalidateBuilderNetworkSecretCache(this.deps.store);
    return stopping;
  }

  /** Non-secret provider reconciliation state, kept in the build row. */
  private lifecycleOf(buildId: string): BuilderLifecycleState {
    const { store } = this.deps;
    return createBuilderLifecycleState({
      read: () => store.providerState(buildId),
      write: value => store.setProviderState(buildId, value),
      transaction: write => this.deps.transaction(write),
    });
  }

  private targetOf(build: BuildRow, input: BuildInputRecord): EnvironmentBuildTarget {
    if (input.target !== undefined) return input.target;
    const instance =
      CLOUDFLARE_CONTAINERS_INSTANCES.find(size => size === build.instance) ??
      builderInstance(input.commands);
    return { provider: 'cloudflare-containers', instance };
  }

  private allocationFor(
    build: BuildRow,
    input: BuildInputRecord,
    target: EnvironmentBuildTarget,
    allocationId: string
  ): BuilderAllocation {
    return builderAllocation({
      target,
      environmentId: this.environmentId,
      buildId: build.id,
      allocationId,
      owner: input.reference.owner,
      actorUserId: build.actor_user_id,
      nativeSandboxId: this.deps.builderSandboxId,
    });
  }

  private allocationOf(build: BuildRow): BuilderAllocation {
    if (build.allocation_id === null) throw new Error('Build has no allocation');
    const input = parseBuildInput(build);
    return this.allocationFor(build, input, this.targetOf(build, input), build.allocation_id);
  }

  private async failRunning(buildId: string, reason: string, detail?: string): Promise<void> {
    const stopping = this.beginStopping(buildId, ['preparing'], 'failed', {
      reason,
      ...(detail === undefined ? {} : { detail }),
    });
    if (stopping !== null) await this.deps.armAlarm(this.deps.now());
  }
}

type StoredCapture = {
  snapshotId: string;
  size?: number;
  capturedAt: number;
  baseImage: string;
};

function parsePinGroup(value: string | null): EnvironmentBuildPinGroup | null {
  if (value === null) return null;
  try {
    const parsed = environmentBuildPinGroupSchema.safeParse(JSON.parse(value) as unknown);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * The published descriptor for one finished build. A V2 build stores one commit
 * for each repository, only for display, and leaves `sourceCommit` and
 * `sourceBranch` null. Null refuses publication.
 */
function buildPublishedDescriptor(args: {
  build: BuildRow;
  environmentId: string;
  reference: EnvironmentScope;
  capture: StoredCapture;
  target: EnvironmentBuildTarget;
  now: number;
}): PublishedSnapshot | null {
  const { build, environmentId, reference, capture, target, now } = args;
  const common = {
    buildId: build.id,
    environmentId,
    owner: reference.owner,
    revision: build.revision,
    provider: target.provider,
    baseImage: capture.baseImage,
    runtimeAbi: RUNTIME_BASE_ABI,
    runtimeRelease: build.runtime_release,
    builderInstance: target.instance,
    snapshotId: capture.snapshotId,
    ...(capture.size === undefined ? {} : { size: capture.size }),
    capturedAt: capture.capturedAt,
    publishedAt: now,
    setupDurationMs: build.setup_duration_ms ?? 0,
  };
  if (reference.repositories !== undefined) {
    const pins = parsePinGroup(build.pin_group);
    if (pins === null || pins.members.length !== reference.repositories.length) return null;
    const byPath = new Map(pins.members.map(pin => [normalizeRepoFullName(pin.repoFullName), pin]));
    if (byPath.size !== reference.repositories.length) return null;
    const repositories: NonNullable<PublishedSnapshot['repositories']> = [];
    for (const repository of reference.repositories) {
      const pin = byPath.get(normalizeRepoFullName(repository.repoFullName));
      if (pin === undefined) return null;
      repositories.push({ ...pin, identity: repository.identity });
    }
    return { ...common, repositories };
  }
  if (reference.repository === undefined) return null;
  if (build.source_commit === null || build.source_branch === null) return null;
  return {
    ...common,
    repository: reference.repository,
    sourceCommit: build.source_commit,
    sourceBranch: build.source_branch,
  };
}

function parseCaptureResult(value: string | null): StoredCapture | null {
  if (value === null) return null;
  try {
    const parsed = JSON.parse(value) as Partial<StoredCapture> & { status?: string };
    if (
      parsed.status !== 'stored' ||
      typeof parsed.snapshotId !== 'string' ||
      typeof parsed.capturedAt !== 'number' ||
      typeof parsed.baseImage !== 'string'
    ) {
      return null;
    }
    return {
      snapshotId: parsed.snapshotId,
      capturedAt: parsed.capturedAt,
      baseImage: parsed.baseImage,
      ...(typeof parsed.size === 'number' ? { size: parsed.size } : {}),
    };
  } catch {
    return null;
  }
}

function summarize(build: BuildRow): EnvironmentBuildSummary {
  const cleanup =
    build.allocation_id === null
      ? 'not_started'
      : build.state === 'stopping'
        ? build.cleanup_error === null
          ? 'pending'
          : 'failing'
        : isTerminal(build.state)
          ? 'confirmed'
          : 'not_started';
  const step = build.runner_step;
  return {
    buildId: build.id,
    revision: build.revision,
    trigger: build.trigger,
    state: build.state,
    outcome: build.outcome ?? null,
    step:
      step === 'clone' || step === 'setup' || step === 'cleanup' || step === 'archive'
        ? step
        : null,
    failureReason: build.failure_reason,
    failureDetail: build.failure_detail,
    sourceCommit: build.source_commit,
    sourceBranch: build.source_branch,
    setupDurationMs: build.setup_duration_ms,
    createdAt: build.created_at,
    finishedAt: build.finished_at,
    cleanup,
    logTruncated: build.log_truncated,
  };
}

function summarizeSnapshot(
  published: PublishedSnapshot,
  currentRevision: number,
  now: number,
  current: SnapshotCompatibility
) {
  const stale =
    snapshotImageCompatibility(published, current) !== 'current'
      ? ('image' as const)
      : published.revision < currentRevision
        ? ('revision' as const)
        : replacementNeeded(published, published.revision, now, current)
          ? ('age' as const)
          : null;
  return {
    buildId: published.buildId,
    revision: published.revision,
    sourceCommit: published.sourceCommit ?? null,
    sourceBranch: published.sourceBranch ?? null,
    ...(published.repositories === undefined
      ? {}
      : {
          repositories: published.repositories.map(({ repoFullName, commit }) => ({
            repoFullName,
            commit,
          })),
        }),
    capturedAt: published.capturedAt,
    size: published.size ?? null,
    setupDurationMs: published.setupDurationMs,
    stale,
    expiresAt: published.capturedAt + SNAPSHOT_ELIGIBLE_LIFETIME_MS,
  };
}
