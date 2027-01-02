import {
  clearBillingContext,
  getBillingContext,
  setBillingContext,
  updateBillingContext,
  usageContextFromBillingContext,
  ContainerUsageAdmissionError,
  isNonRetryableAdmissionError,
  type BillingContext,
  type BillingContextStorage,
  type BillingGenerationCloseCause,
  type BillingHeartbeatController,
  type ClientRecordStartInput,
  type ContainerUsageClient,
  type UsageContext,
} from '@kilocode/container-usage';
import { z } from 'zod';
import { logger } from './logger.js';
import {
  assertSandboxBillingAllocation,
  billingCapacityForSandboxClass,
  parseSandboxBillingInput,
  SANDBOX_USAGE_SKUS,
  usageServiceForSandboxClass,
  billingAdmissionFailureFromError,
  type SandboxBillingAdmissionResult,
  type SandboxBillingInput,
  type SandboxClassName,
} from './container-usage-context.js';

const PENDING_ATTRIBUTION_STORAGE_KEY = 'container-usage:pending-attribution:v1';
const PENDING_STOP_REASON_STORAGE_KEY = 'container-usage:pending-stop-reason:v1';
const START_ACK_GENERATION_STORAGE_KEY = 'container-usage:start-ack-generation:v1';
const ADMISSION_CLAIM_STORAGE_KEY = 'container-usage:admission-claim:v1';
const LAST_START_EPOCH_STORAGE_KEY = 'container-usage:last-start-epoch:v1';
const BILLING_BLOCK_STORAGE_KEY = 'container-usage:budget-block:v1';
const DESTROY_RECOVERY_MARKER_STORAGE_KEY_PREFIX = 'container-usage:destroy-recovery-marker:v1:';
const BILLING_FORCE_STOP_SECONDS = 120;
const BILLING_FORCE_STOP_RETRY_SECONDS = 5;
/**
 * The meter counts an interval toward the container cap for 11 minutes after it
 * was last seen. A stopped container reuses an admission only while its first
 * heartbeat (300 s) and launch budget (300 s) fit inside that window, with a
 * 30-second scheduling reserve; an older one is admitted again.
 */
const ADMISSION_REUSE_MS = 30_000;

export type BillingIdentity = { sandboxClassName: SandboxClassName };

export type BillingStopDetails = {
  code?: 'INSUFFICIENT_CREDITS' | 'BILLING_UNAVAILABLE';
  remainingMicrodollars?: number;
  minimumRequiredMicrodollars?: number;
  /** Retry until the denied allocation is confirmed physically stopped. */
  terminalAdmissionDenial?: true;
  /** The shadow-denied generation this terminal stop belongs to. */
  deniedGeneration?: string;
};

/** Clear the billing generation and terminal-denial state for a shadow-denied container. */
export async function clearTerminalDeniedBillingState(
  storage: BillingContextStorage
): Promise<void> {
  await clearBillingContext(storage);
  await storage.delete(PENDING_ATTRIBUTION_STORAGE_KEY);
  await storage.delete(START_ACK_GENERATION_STORAGE_KEY);
  await storage.delete(ADMISSION_CLAIM_STORAGE_KEY);
  await storage.delete(PENDING_STOP_REASON_STORAGE_KEY);
}

export type ContainerStopParams = {
  reason: 'exit' | 'runtime_signal';
  exitCode?: number;
  stoppedAtMs?: number;
};

const sdkCallbackStateSchema = z.enum([
  'running',
  'healthy',
  'stopping',
  'stopped',
  'stopped_with_code',
]);

type SdkStopFields = {
  sdkCallbackState: z.infer<typeof sdkCallbackStateSchema> | 'unknown' | 'read_error';
  sdkRecordedExitCodeAvailable: boolean;
  sdkRecordedExitCode?: number;
};

/**
 * Result of the pre-create interval open. The caller owns the decision to clear,
 * fail the canonical create, or continue; this method never throws for a meter
 * rejection.
 */
export type OpenIntervalOutcome =
  | { kind: 'acked'; generation: string }
  | { kind: 'definite_rejection'; generation: string; error: unknown }
  | { kind: 'uncertain'; generation: string; error: unknown };

export type MeteredBillingHost = {
  storage: BillingContextStorage;
  usageClient: ContainerUsageClient;
  /** Asks the meter to apply the concurrent-container cap before a container launches. */
  enforceContainerCapacity: boolean;
  schedule: (delaySeconds: number, callback: string, payload?: unknown) => Promise<unknown>;
  deleteSchedules: (callback: string) => void;
  getState: () => Promise<{ status: string; lastChange?: number; exitCode?: number }>;
  isContainerRunning: () => boolean;
  stopContainer: (budget?: BillingStopDetails) => Promise<void>;
  destroyContainer: () => Promise<void>;
  durableObjectId: string;
  waitUntil: (promise: Promise<unknown>) => void;
};

/**
 * Why a billing generation — and therefore a physical container run — began.
 * `container-start` is the SDK dispatching onStart; the other two adopt a container
 * that was already running when attribution or a replacement generation arrived.
 */
type ContainerStartTrigger = 'container-start' | 'attribution-adoption' | 'replacement-generation';

const admissionClaimSchema = z
  .object({ generation: z.string().min(1), claim: z.string().min(1) })
  .strict();

const pendingStopReasonSchema = z
  .object({
    generation: z.uuid(),
    reason: z.literal('activity_expired'),
  })
  .strict();

const billingBlockSchema = z
  .object({
    code: z.enum(['INSUFFICIENT_CREDITS', 'BILLING_UNAVAILABLE']).optional(),
    generation: z.uuid(),
    startEpochMs: z.number().int().nonnegative(),
    blockedAt: z.number().int().nonnegative(),
    forceStopAt: z.number().int().nonnegative(),
    remainingMicrodollars: z.number().int().optional(),
    minimumRequiredMicrodollars: z.number().int().nonnegative().optional(),
  })
  .strict();

function startInputFromContext(context: BillingContext): ClientRecordStartInput {
  const { service: _service, ...usage } = usageContextFromBillingContext(context);
  return { ...usage, startEpochMs: context.startEpochMs };
}

/**
 * Classify an admission failure from either a fresh `recordStart` or an
 * `ensureStartAcknowledged` retry. A missing SKU or a budget rejection is
 * definite; anything else (a transient meter outage) is uncertain.
 */
function isDefiniteAdmissionRejection(error: unknown): boolean {
  return (
    isNonRetryableAdmissionError(error) ||
    (error instanceof ContainerUsageAdmissionError &&
      (error.code === 'insufficient_credits' || error.code === 'container_limit_reached'))
  );
}

function isTerminalShadowDenial(error: unknown): boolean {
  return error instanceof ContainerUsageAdmissionError && error.code === 'shadow_not_admitted';
}

function stoppedAtFromState(
  state: { status: string; lastChange?: number },
  observedAtMs = Date.now()
): number {
  if (state.status !== 'stopped' && state.status !== 'stopped_with_code') return observedAtMs;
  return Number.isFinite(state.lastChange) &&
    state.lastChange !== undefined &&
    state.lastChange >= 0 &&
    state.lastChange <= observedAtMs
    ? state.lastChange
    : observedAtMs;
}

export class MeteredBillingLifecycle {
  private billingHeartbeat: BillingHeartbeatController | undefined;
  private billingLifecycleTail: Promise<void> = Promise.resolve();
  private activityExpiryRequested = false;

  constructor(private readonly host: MeteredBillingHost) {}

  attachHeartbeat(controller: BillingHeartbeatController): void {
    this.billingHeartbeat = controller;
  }

  private get heartbeat(): BillingHeartbeatController {
    if (!this.billingHeartbeat) {
      throw new Error('Billing heartbeat controller is not attached');
    }
    return this.billingHeartbeat;
  }

  async isBillingBlocked(): Promise<boolean> {
    return (await this.getBillingBlock()) !== undefined;
  }

  /** Read-only status: storage and container state only; this never wakes or admits. */
  async getBillingRuntimeStatus(identity: BillingIdentity): Promise<{
    sandboxClassName: SandboxClassName;
    running: boolean;
    blocked: boolean;
    context?: BillingContext;
    /** The billing generation the meter acknowledged for this interval, when known. */
    admittedGeneration?: string;
  }> {
    const context = await getBillingContext(this.host.storage);
    const acknowledgedGeneration = await this.host.storage.get<string>(
      START_ACK_GENERATION_STORAGE_KEY
    );
    return {
      sandboxClassName: identity.sandboxClassName,
      running: this.host.isContainerRunning(),
      blocked: (await this.getBillingBlock()) !== undefined,
      context,
      ...(context !== undefined && acknowledgedGeneration === context.generation
        ? { admittedGeneration: context.generation }
        : {}),
    };
  }

  async ensureBillingAdmission(
    identity: BillingIdentity,
    input: unknown
  ): Promise<SandboxBillingAdmissionResult> {
    const parsed = parseSandboxBillingInput(input);
    assertSandboxBillingAllocation(identity.sandboxClassName, parsed);
    return this.runBillingExclusive(async () => {
      await this.host.storage.put(PENDING_ATTRIBUTION_STORAGE_KEY, parsed);
      const block = await this.getBillingBlock();
      let active = await getBillingContext(this.host.storage);

      // An unmeasured context is admitted only when its start is already acknowledged and it
      // carries no stop waiting for delivery. A pending stop must fall through to the
      // stop-delivery path instead of being skipped.
      if (active && !active.measurementStarted && !block && !active.pendingStop) {
        const acknowledgedGeneration = await this.host.storage.get<string>(
          START_ACK_GENERATION_STORAGE_KEY
        );
        const reusable =
          this.host.isContainerRunning() || Date.now() - active.startEpochMs < ADMISSION_REUSE_MS;
        if (acknowledgedGeneration === active.generation && reusable) {
          return {
            success: true,
            billingGeneration: active.generation,
            billingAdmissionClaim: await this.recordAdmissionClaim(active.generation),
          };
        }
      }

      if (active?.measurementStarted && this.host.isContainerRunning()) {
        if (block) {
          return {
            success: false,
            code: 'stopping',
            message: 'Container is stopping because its billing balance is too low',
            remainingMicrodollars: block.remainingMicrodollars,
          };
        }
        const acknowledgedGeneration = await this.host.storage.get<string>(
          START_ACK_GENERATION_STORAGE_KEY
        );
        return {
          success: true,
          ...(acknowledgedGeneration === active.generation
            ? { billingGeneration: active.generation }
            : {}),
        };
      }

      if (this.host.isContainerRunning()) {
        return {
          success: false,
          code: 'stopping',
          message: 'Container billing admission is waiting for the previous run to stop',
        };
      }

      if (active) {
        try {
          // A persisted stop keeps its observed usage. Without one, an unmeasured generation
          // has no known run, and the SDK state of a container that never started reads as
          // stopped now, so its stop carries no usage.
          await this.heartbeat.recordStop(
            { reason: 'runtime_signal' },
            active.measurementStarted
              ? stoppedAtFromState(await this.host.getState())
              : active.usageMeasuredAtMs
          );
          await this.host.storage.delete(START_ACK_GENERATION_STORAGE_KEY);
          await this.host.storage.delete(ADMISSION_CLAIM_STORAGE_KEY);
        } catch (error) {
          return {
            success: false,
            code: 'meter_unavailable',
            message:
              error instanceof Error ? error.message : 'Final usage settlement is unavailable',
          };
        }
        active = undefined;
      }

      const context = await this.createBillingGeneration(identity, parsed, 'attribution-adoption');
      try {
        await this.host.usageClient.recordStart(this.admissionStartInput(context));
      } catch (error) {
        // Only a definite rejection of this fresh generation means the interval cannot exist.
        // An uncertain error must keep the generation so a later attempt can settle it.
        if (isTerminalShadowDenial(error)) {
          await this.stopTerminalDeniedGeneration(identity, context.generation);
        } else if (isDefiniteAdmissionRejection(error)) {
          await clearBillingContext(this.host.storage);
        }
        return billingAdmissionFailureFromError(error);
      }
      await this.host.storage.put(START_ACK_GENERATION_STORAGE_KEY, context.generation);
      await this.host.storage.delete(BILLING_BLOCK_STORAGE_KEY);
      return {
        success: true,
        billingGeneration: context.generation,
        billingAdmissionClaim: await this.recordAdmissionClaim(context.generation),
      };
    });
  }

  /**
   * Bind a fresh settlement claim to the admitted generation. A later admission
   * that reuses the same generation replaces this claim, so a discarded earlier
   * attempt's settlement cannot clear the interval a newer attempt adopted.
   */
  private async recordAdmissionClaim(generation: string): Promise<string> {
    const claim = crypto.randomUUID();
    await this.host.storage.put(ADMISSION_CLAIM_STORAGE_KEY, { generation, claim });
    return claim;
  }

  private async readAdmissionClaim(): Promise<z.infer<typeof admissionClaimSchema> | undefined> {
    const parsed = admissionClaimSchema.safeParse(
      await this.host.storage.get(ADMISSION_CLAIM_STORAGE_KEY)
    );
    return parsed.success ? parsed.data : undefined;
  }

  /**
   * Settle an admission whose container never started. Refuses when its generation was
   * consumed (measurement started or the container is running), superseded, or its
   * admission claim was replaced by a newer admission, so a discarded attempt cannot
   * clear an interval another allocation is using.
   */
  async settleUnstartedAdmission(
    expectedGeneration: string,
    expectedClaim?: string
  ): Promise<void> {
    return this.runBillingExclusive(async () => {
      if (typeof expectedGeneration !== 'string' || expectedGeneration.length === 0) return;
      const active = await getBillingContext(this.host.storage);
      if (!active) return;
      if (active.generation !== expectedGeneration) return;
      if (expectedClaim !== undefined) {
        const recorded = await this.readAdmissionClaim();
        if (recorded?.generation !== expectedGeneration || recorded.claim !== expectedClaim) return;
      }
      if (active.measurementStarted || active.pendingStop || this.host.isContainerRunning()) return;
      try {
        await this.heartbeat.recordStop({ reason: 'runtime_signal' }, active.usageMeasuredAtMs);
      } catch {
        // Keep the generation so a later admission or recovery can settle it.
        return;
      }
      await this.host.storage.delete(START_ACK_GENERATION_STORAGE_KEY);
      await this.host.storage.delete(ADMISSION_CLAIM_STORAGE_KEY);
      await clearBillingContext(this.host.storage);
      this.billingHeartbeat?.cancelHeartbeat();
    });
  }

  /**
   * Pin the measurement cursor to an already-acknowledged start epoch without
   * taking the billing queue again. The caller must already hold
   * `runBillingExclusive`. Refuses (no write) unless the context matches the
   * generation and no start/stop delivery is in flight.
   */
  private async pinAssumeHeld(generation: string, usageMeasuredAtMs: number): Promise<boolean> {
    const context = await getBillingContext(this.host.storage);
    if (!context) return false;
    if (context.generation !== generation) return false;
    if (context.measurementStarted) return false;
    if (context.pendingHeartbeat) return false;
    if (context.pendingStop) return false;
    await updateBillingContext(this.host.storage, {
      ...context,
      measurementStarted: true,
      usageMeasuredAtMs,
    });
    return true;
  }

  /**
   * Acquire the billing queue, pin the alive cursor, and arm the measurement
   * heartbeat. Keeps an existing cursor once `measurementStarted` is true, so a
   * following `scheduleHeartbeat` does not restamp `Date.now()`.
   */
  async pinMeasurementCursor(generation: string, usageMeasuredAtMs: number): Promise<boolean> {
    return this.runBillingExclusive(async () => {
      const pinned = await this.pinAssumeHeld(generation, usageMeasuredAtMs);
      await this.heartbeat.scheduleHeartbeat();
      return pinned;
    });
  }

  /**
   * Open the billing interval before `createSandbox`. On a fresh generation this
   * always attempts `recordStart`; on an existing generation it re-acknowledges
   * instead of opening a second interval. It never clears the context or throws
   * for a meter rejection; the caller decides.
   */
  async openIntervalBeforeCreate(
    identity: BillingIdentity,
    input: unknown
  ): Promise<OpenIntervalOutcome> {
    const parsed = parseSandboxBillingInput(input);
    assertSandboxBillingAllocation(identity.sandboxClassName, parsed);
    return this.runBillingExclusive(async () => {
      await this.host.storage.put(PENDING_ATTRIBUTION_STORAGE_KEY, parsed);
      const existing = await getBillingContext(this.host.storage);
      if (existing) {
        try {
          await this.ensureAdmissionAcknowledged(existing);
          return { kind: 'acked', generation: existing.generation };
        } catch (error) {
          return isDefiniteAdmissionRejection(error)
            ? { kind: 'definite_rejection', generation: existing.generation, error }
            : { kind: 'uncertain', generation: existing.generation, error };
        }
      }
      const context = await this.createBillingGeneration(identity, parsed, 'container-start');
      try {
        await this.ensureAdmissionAcknowledged(context);
      } catch (error) {
        return isDefiniteAdmissionRejection(error)
          ? { kind: 'definite_rejection', generation: context.generation, error }
          : { kind: 'uncertain', generation: context.generation, error };
      }
      await this.host.storage.delete(BILLING_BLOCK_STORAGE_KEY);
      return { kind: 'acked', generation: context.generation };
    });
  }

  async configureBilling(identity: BillingIdentity, input: unknown): Promise<void> {
    const parsed = parseSandboxBillingInput(input);
    assertSandboxBillingAllocation(identity.sandboxClassName, parsed);
    await this.runBillingExclusive(async () => {
      await this.host.storage.put(PENDING_ATTRIBUTION_STORAGE_KEY, parsed);
      let active = await getBillingContext(this.host.storage);
      if (active?.pendingStop) {
        try {
          await this.heartbeat.recordStop(active.pendingStop);
          await this.host.storage.delete(START_ACK_GENERATION_STORAGE_KEY);
          await this.host.storage.delete(ADMISSION_CLAIM_STORAGE_KEY);
        } catch (error) {
          await this.deferBillingDelivery(identity, error, 'pending stop recovery');
          return;
        }
        active = undefined;
      }
      if (active?.measurementStarted) {
        if (this.host.isContainerRunning()) {
          try {
            await this.ensureStartAcknowledged(active);
          } catch (error) {
            await this.deferBillingDelivery(identity, error, 'active start acknowledgement');
          }
          return;
        }
        const state = await this.host.getState();
        const stoppedAtMs = active.stoppedObservedAtMs ?? stoppedAtFromState(state);
        try {
          await this.heartbeat.recordStop(
            {
              reason: 'runtime_signal',
              ...(state.status === 'stopped_with_code' && state.exitCode !== undefined
                ? { exitCode: state.exitCode }
                : {}),
            },
            stoppedAtMs
          );
          await this.host.storage.delete(START_ACK_GENERATION_STORAGE_KEY);
          await this.host.storage.delete(ADMISSION_CLAIM_STORAGE_KEY);
        } catch (error) {
          await this.deferBillingDelivery(identity, error, 'missed stop recovery');
          return;
        }
        active = undefined;
      }

      // A start may have succeeded before the DO was evicted or a prior admission response failed.
      // Retry the same idempotent start before allowing work to use that running generation.
      if (active) {
        const state = await this.host.getState();
        if (state.status !== 'stopped' && state.status !== 'stopped_with_code') {
          await this.admitAndScheduleBestEffort(identity, active);
          return;
        }
        const stoppedAtMs = active.stoppedObservedAtMs ?? stoppedAtFromState(state);
        try {
          await this.heartbeat.recordStop(
            {
              reason: 'runtime_signal',
              ...(state.status === 'stopped_with_code' && state.exitCode !== undefined
                ? { exitCode: state.exitCode }
                : {}),
            },
            stoppedAtMs
          );
          await this.host.storage.delete(START_ACK_GENERATION_STORAGE_KEY);
          await this.host.storage.delete(ADMISSION_CLAIM_STORAGE_KEY);
        } catch (error) {
          await this.deferBillingDelivery(identity, error, 'unmeasured stop recovery');
          return;
        }
      }

      // Adopt containers that were already running when shadow metering rolled out.
      if (this.host.isContainerRunning()) {
        await this.startBillingGeneration(identity, parsed, 'attribution-adoption');
      }
    });
  }

  async onContainerStarted(
    identity: BillingIdentity,
    startContainer: () => Promise<void>
  ): Promise<void> {
    await startContainer();
    this.runShadowTask(identity, 'start lifecycle', async () => {
      const block = await this.getBillingBlock();
      if (block) {
        await this.scheduleForceStop(block);
        await this.host.stopContainer(block);
        return;
      }
      const previous = await getBillingContext(this.host.storage);
      if (previous) {
        if (previous.pendingStop) {
          try {
            await this.heartbeat.recordStop(previous.pendingStop);
            await this.host.storage.delete(START_ACK_GENERATION_STORAGE_KEY);
            await this.host.storage.delete(ADMISSION_CLAIM_STORAGE_KEY);
          } catch (error) {
            await this.deferBillingDelivery(identity, error, 'start blocked by pending stop');
            return;
          }
        } else if (!previous.measurementStarted) {
          await this.admitAndScheduleBestEffort(identity, previous);
          return;
        } else {
          // The SDK can dispatch onStart more than once for concurrent callers waiting on one
          // physical start. Existing measured state is therefore already the current generation.
          try {
            await this.ensureStartAcknowledged(previous);
          } catch (error) {
            await this.deferBillingDelivery(identity, error, 'duplicate start acknowledgement');
          }
          return;
        }
      }

      const input = await this.getPendingAttribution();
      if (!input) {
        logger
          .withFields({ sandboxClass: identity.sandboxClassName })
          .warn('Container usage shadow start has no attribution');
        return;
      }

      await this.startBillingGeneration(identity, input, 'container-start');
    });
  }

  async onContainerStopped(
    identity: BillingIdentity,
    params: ContainerStopParams | undefined,
    stopContainer: () => Promise<void>
  ): Promise<void> {
    await stopContainer();
    const { stoppedAtMs: stopBoundaryMs, ...sdkStopFields } =
      params?.stoppedAtMs === undefined
        ? await this.getObservedStopSnapshot()
        : { stoppedAtMs: params.stoppedAtMs };
    const stopObservedAtMs = Date.now();
    const activityExpiryRequested = this.activityExpiryRequested;
    this.activityExpiryRequested = false;
    this.runShadowTask(identity, 'stop lifecycle', async () => {
      const context = await getBillingContext(this.host.storage);
      if (!context) return;
      const stoppedAtMs = Math.min(
        stopObservedAtMs,
        Math.max(context.usageMeasuredAtMs, stopBoundaryMs)
      );
      const requestedReason = activityExpiryRequested
        ? 'activity_expired'
        : await this.getPendingStopReason(context.generation);
      const pending = await this.heartbeat.persistStop(
        {
          reason: requestedReason ?? params?.reason ?? 'runtime_signal',
          exitCode: params?.exitCode,
        },
        stoppedAtMs
      );
      if (!pending?.pendingStop) return;
      logger
        .withTags({ logTag: 'container_stopped', sandboxId: context.instanceId })
        .withFields({
          sandboxClass: identity.sandboxClassName,
          generation: context.generation,
          startEpochMs: context.startEpochMs,
          reason: pending.pendingStop.reason,
          exitCode: pending.pendingStop.exitCode,
          lifetimeMs: pending.pendingStop.measuredAtMs - context.startEpochMs,
          sessionId: context.sessionId,
          ...sdkStopFields,
        })
        .info('Container stopped');
      await this.ensureStartAcknowledged(pending);
      await this.heartbeat.recordStop({
        reason: requestedReason ?? params?.reason ?? 'runtime_signal',
        exitCode: params?.exitCode,
      });
      await this.host.storage.delete(START_ACK_GENERATION_STORAGE_KEY);
      await this.host.storage.delete(ADMISSION_CLAIM_STORAGE_KEY);
      await this.host.storage.delete(PENDING_STOP_REASON_STORAGE_KEY);
    });
  }

  async onActivityExpired(
    identity: BillingIdentity,
    expireActivity: () => Promise<void>
  ): Promise<void> {
    this.activityExpiryRequested = true;
    await expireActivity();
    this.runShadowTask(identity, 'activity expiry', async () => {
      const context = await getBillingContext(this.host.storage);
      if (context) {
        await this.host.storage.put(PENDING_STOP_REASON_STORAGE_KEY, {
          generation: context.generation,
          reason: 'activity_expired',
        });
      }
    });
  }

  onGenerationClosed(
    identity: BillingIdentity,
    context: BillingContext,
    cause?: BillingGenerationCloseCause
  ): void {
    if (cause?.nonRetryableSkuAdmissionCode === 'shadow_not_admitted') {
      // The meter refused this physical run. Release its compute and do not
      // start a replacement generation that the same denial would reject.
      this.runShadowTask(identity, 'terminal shadow admission cleanup', async () => {
        await this.stopTerminalDeniedGeneration(identity, context.generation);
      });
      return;
    }
    if (cause?.nonRetryableSkuAdmissionCode) {
      // The stored attribution cannot start on this SKU. Drop it on the
      // billing queue instead of immediately starting a replacement
      // generation that would fail the same way. Serializing the delete
      // keeps a write ordered before this close from surviving as a new
      // generation.
      this.runShadowTask(identity, 'terminal SKU admission cleanup', async () => {
        await this.host.storage.delete(PENDING_ATTRIBUTION_STORAGE_KEY);
      });
      return;
    }
    this.schedulePendingGenerationIfRunning(identity);
  }

  /**
   * A terminal admission denial ends this physical run. Stop the running
   * container before clearing the generation so the stop can still find it,
   * then clear pending attribution and replacement state so a later task
   * cannot start a replacement loop.
   */
  private async stopTerminalDeniedGeneration(
    identity: BillingIdentity,
    expectedGeneration: string
  ): Promise<void> {
    const current = await getBillingContext(this.host.storage);
    if (current !== undefined && current.generation !== expectedGeneration) {
      logger
        .withFields({
          sandboxClass: identity.sandboxClassName,
          expectedGeneration,
          currentGeneration: current.generation,
        })
        .info('Skipped terminal shadow admission cleanup for a superseded generation');
      return;
    }
    if (this.host.isContainerRunning()) {
      try {
        await this.host.stopContainer({
          code: 'BILLING_UNAVAILABLE',
          terminalAdmissionDenial: true,
          deniedGeneration: expectedGeneration,
        });
      } catch (error) {
        this.logShadowFailure(identity, error, 'terminal admission stop');
      }
    }
    const remaining = await getBillingContext(this.host.storage);
    if (remaining !== undefined && remaining.generation !== expectedGeneration) return;
    await clearTerminalDeniedBillingState(this.host.storage);
    this.billingHeartbeat?.cancelHeartbeat();
    logger
      .withFields({
        sandboxClass: identity.sandboxClassName,
        durableObjectId: this.host.durableObjectId,
      })
      .warn('Container billing stopped after terminal admission denial');
  }

  async onBudgetWarning(
    identity: BillingIdentity,
    budget: { verdict: string; remainingMicrodollars?: number }
  ): Promise<void> {
    const context = await getBillingContext(this.host.storage);
    logger
      .withTags({ logTag: 'container_billing_warning' })
      .withFields({
        sandboxClass: identity.sandboxClassName,
        billingMode: 'paid',
        verdict: budget.verdict,
        remainingMicrodollars: budget.remainingMicrodollars,
        generation: context?.generation,
        subjectType: context?.subject.type,
        sessionId: context?.sessionId,
      })
      .warn('Container billing balance is approaching the stop threshold');
  }

  async enforceBudgetStop(
    identity: BillingIdentity,
    budget: { verdict: string } & BillingStopDetails,
    expected: { generation: string; startEpochMs: number },
    failureCode?: 'BILLING_UNAVAILABLE'
  ): Promise<void> {
    const active = await getBillingContext(this.host.storage);
    if (
      !active ||
      active.generation !== expected.generation ||
      active.startEpochMs !== expected.startEpochMs
    ) {
      return;
    }
    const existing = await this.getBillingBlock();
    if (existing && existing.generation !== expected.generation) return;
    const block =
      existing ??
      ({
        code: failureCode ?? 'INSUFFICIENT_CREDITS',
        generation: expected.generation,
        startEpochMs: expected.startEpochMs,
        blockedAt: Date.now(),
        forceStopAt: Date.now() + BILLING_FORCE_STOP_SECONDS * 1_000,
        remainingMicrodollars: budget.remainingMicrodollars,
        minimumRequiredMicrodollars: budget.minimumRequiredMicrodollars,
      } satisfies z.infer<typeof billingBlockSchema>);
    if (!existing) await this.host.storage.put(BILLING_BLOCK_STORAGE_KEY, block);
    await this.scheduleForceStop(block);
    logger
      .withTags({ logTag: 'container_billing_stop' })
      .withFields({
        sandboxClass: identity.sandboxClassName,
        generation: expected.generation,
        remainingMicrodollars: budget.remainingMicrodollars,
        forceStopAt: block.forceStopAt,
      })
      .warn('Container billing stop initiated');
    await this.host.stopContainer({ ...budget, code: block.code });
  }

  async billingForceStop(identity: BillingIdentity, generation: string): Promise<void> {
    return this.runBillingExclusive(() => this.forceStopBillingGeneration(identity, generation));
  }

  async ensureStartAcknowledged(context: BillingContext): Promise<void> {
    await this.acknowledgeStart(context, startInputFromContext(context));
  }

  /** The admission of a container that has not launched yet; the meter applies the cap. */
  private async ensureAdmissionAcknowledged(context: BillingContext): Promise<void> {
    await this.acknowledgeStart(context, this.admissionStartInput(context));
  }

  private admissionStartInput(context: BillingContext): ClientRecordStartInput {
    const input = startInputFromContext(context);
    return this.host.enforceContainerCapacity ? { ...input, enforceCapacity: true } : input;
  }

  private async acknowledgeStart(
    context: BillingContext,
    input: ClientRecordStartInput
  ): Promise<void> {
    const acknowledgedGeneration = await this.host.storage.get<string>(
      START_ACK_GENERATION_STORAGE_KEY
    );
    if (acknowledgedGeneration !== context.generation) {
      await this.host.usageClient.recordStart(input);
      await this.host.storage.put(START_ACK_GENERATION_STORAGE_KEY, context.generation);
    }
  }

  async destroyWithBillingRecovery(performDestroy: () => Promise<void>): Promise<void> {
    const context = await getBillingContext(this.host.storage);
    const block = await this.getBillingBlock();
    const startAcknowledgement = await this.host.storage.get<string>(
      START_ACK_GENERATION_STORAGE_KEY
    );
    const admissionClaim = await this.readAdmissionClaim();
    const pendingStopReason = context
      ? await this.getPendingStopReason(context.generation)
      : undefined;
    const recoveryMarkerKey = `${DESTROY_RECOVERY_MARKER_STORAGE_KEY_PREFIX}${crypto.randomUUID()}`;
    await this.host.storage.put(recoveryMarkerKey, true);
    await performDestroy();
    const currentRecoveryMarker = await this.host.storage.get<boolean>(recoveryMarkerKey);
    if (currentRecoveryMarker !== undefined) {
      await this.host.storage.delete(recoveryMarkerKey);
      return;
    }
    let currentContext = await getBillingContext(this.host.storage);
    if (!currentContext && context) {
      await updateBillingContext(this.host.storage, context);
      currentContext = context;
    }
    const currentBlock = await this.getBillingBlock();
    if (
      !currentBlock &&
      block &&
      currentContext?.generation === block.generation &&
      currentContext.startEpochMs === block.startEpochMs
    ) {
      await this.host.storage.put(BILLING_BLOCK_STORAGE_KEY, block);
    }
    const currentStartAcknowledgement = await this.host.storage.get<string>(
      START_ACK_GENERATION_STORAGE_KEY
    );
    if (
      currentStartAcknowledgement === undefined &&
      startAcknowledgement === currentContext?.generation
    ) {
      await this.host.storage.put(START_ACK_GENERATION_STORAGE_KEY, startAcknowledgement);
      if (admissionClaim?.generation === startAcknowledgement) {
        await this.host.storage.put(ADMISSION_CLAIM_STORAGE_KEY, admissionClaim);
      }
    }
    const currentPendingStopReason = await this.host.storage.get(PENDING_STOP_REASON_STORAGE_KEY);
    if (
      pendingStopReason &&
      context &&
      currentPendingStopReason === undefined &&
      context.generation === currentContext?.generation
    ) {
      await this.host.storage.put(PENDING_STOP_REASON_STORAGE_KEY, {
        generation: context.generation,
        reason: pendingStopReason,
      });
    }
  }

  private runBillingExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.billingLifecycleTail.then(operation, operation);
    this.billingLifecycleTail = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  private runShadowTask(
    identity: BillingIdentity,
    operation: string,
    task: () => Promise<void>
  ): void {
    const promise = this.runBillingExclusive(task).catch(error => {
      this.logShadowFailure(identity, error, operation);
    });
    this.host.waitUntil(promise);
  }

  private schedulePendingGenerationIfRunning(identity: BillingIdentity): void {
    this.runShadowTask(identity, 'replacement generation', async () => {
      if (await this.getBillingBlock()) return;
      if (!this.host.isContainerRunning()) return;
      if (await getBillingContext(this.host.storage)) return;
      const input = await this.getPendingAttribution();
      if (input) await this.startBillingGeneration(identity, input, 'replacement-generation');
    });
  }

  /**
   * Admits a start that did not come through `ensureBillingAdmission`, such as
   * an SDK request that wakes a stopped container. A start that is already
   * admitted returns without a meter call.
   */
  async admitBeforeStart(identity: BillingIdentity): Promise<SandboxBillingAdmissionResult> {
    const input = await this.getPendingAttribution();
    return input ? this.ensureBillingAdmission(identity, input) : { success: true };
  }

  private async getPendingAttribution(): Promise<SandboxBillingInput | undefined> {
    const stored = await this.host.storage.get(PENDING_ATTRIBUTION_STORAGE_KEY);
    return stored === undefined ? undefined : parseSandboxBillingInput(stored);
  }

  private async getPendingStopReason(generation: string): Promise<'activity_expired' | undefined> {
    const stored = await this.host.storage.get(PENDING_STOP_REASON_STORAGE_KEY);
    if (stored === undefined) return undefined;
    const parsed = pendingStopReasonSchema.parse(stored);
    return parsed.generation === generation ? parsed.reason : undefined;
  }

  private async admitAndScheduleBestEffort(
    identity: BillingIdentity,
    context: BillingContext
  ): Promise<void> {
    try {
      await this.ensureStartAcknowledged(context);
    } catch (error) {
      if (isTerminalShadowDenial(error)) {
        await this.stopTerminalDeniedGeneration(identity, context.generation);
        return;
      }
      await this.deferBillingDelivery(identity, error, 'start acknowledgement');
      return;
    }
    try {
      await this.heartbeat.scheduleHeartbeat();
    } catch (error) {
      await this.deferBillingDelivery(identity, error, 'heartbeat scheduling', false);
    }
  }

  private async deferBillingDelivery(
    identity: BillingIdentity,
    error: unknown,
    operation: string,
    scheduleRetry = true
  ): Promise<void> {
    if (scheduleRetry) {
      try {
        await this.heartbeat.scheduleHeartbeat();
      } catch {
        // A later sandbox acquisition retries persisted shadow state.
      }
    }
    this.logShadowFailure(identity, error, operation);
  }

  private logShadowFailure(identity: BillingIdentity, error: unknown, operation: string): void {
    logger
      .withFields({
        error: error instanceof Error ? error.message : String(error),
        operation,
        sandboxClass: identity.sandboxClassName,
      })
      .warn('Container usage shadow delivery deferred');
  }

  private async getBillingBlock() {
    const stored = await this.host.storage.get(BILLING_BLOCK_STORAGE_KEY);
    return stored === undefined ? undefined : billingBlockSchema.parse(stored);
  }

  private async getObservedStopSnapshot(): Promise<{ stoppedAtMs: number } & SdkStopFields> {
    let stoppedAtMs: number | undefined;
    let sdkStopFields: SdkStopFields = {
      sdkCallbackState: 'read_error',
      sdkRecordedExitCodeAvailable: false,
    };
    try {
      const state = await this.host.getState();
      sdkStopFields.sdkCallbackState = 'unknown';
      stoppedAtMs = stoppedAtFromState(state);
      const parsedState = sdkCallbackStateSchema.safeParse(state?.status);
      if (parsedState.success) sdkStopFields.sdkCallbackState = parsedState.data;
      const code =
        sdkStopFields.sdkCallbackState === 'stopped_with_code' ? state.exitCode : undefined;
      // Retained SDK evidence is restricted to signed 32-bit integers, including zero.
      if (
        typeof code === 'number' &&
        Number.isInteger(code) &&
        code >= -2147483648 &&
        code <= 2147483647
      ) {
        sdkStopFields = {
          ...sdkStopFields,
          sdkRecordedExitCodeAvailable: true,
          sdkRecordedExitCode: code,
        };
      }
      return { stoppedAtMs, ...sdkStopFields };
    } catch {
      // The lifecycle callback itself is still authoritative when the control
      // plane cannot provide a state transition timestamp.
      return { stoppedAtMs: stoppedAtMs ?? Date.now(), ...sdkStopFields };
    }
  }

  private async scheduleForceStop(block: z.infer<typeof billingBlockSchema>): Promise<void> {
    const delaySeconds = Math.max(0, Math.ceil((block.forceStopAt - Date.now()) / 1_000));
    this.host.deleteSchedules('billingForceStop');
    await this.host.schedule(delaySeconds, 'billingForceStop', block.generation);
  }

  private async forceStopBillingGeneration(
    identity: BillingIdentity,
    generation: string
  ): Promise<void> {
    const block = await this.getBillingBlock();
    if (!block || block.generation !== generation) return;
    const active = await getBillingContext(this.host.storage);
    if (
      !active ||
      active.generation !== block.generation ||
      active.startEpochMs !== block.startEpochMs
    )
      return;
    logger
      .withTags({ logTag: 'container_billing_force_stop' })
      .withFields({
        sandboxClass: identity.sandboxClassName,
        generation,
        stopLatencyMs: Date.now() - block.blockedAt,
      })
      .error('Force-destroying container after billing stop deadline');
    try {
      // The control plane may fail after the deadline. Keep the durable block and
      // reissue destroy until the physical stop hook settles the generation.
      await this.host.destroyContainer();
    } catch (error) {
      logger
        .withFields({
          error: error instanceof Error ? error.message : String(error),
          sandboxClass: identity.sandboxClassName,
          generation,
        })
        .warn('Billing force-destroy issuance failed; retrying');
      await this.host.schedule(BILLING_FORCE_STOP_RETRY_SECONDS, 'billingForceStop', generation);
      throw error;
    }
  }

  private async createBillingGeneration(
    identity: BillingIdentity,
    input: SandboxBillingInput,
    trigger: ContainerStartTrigger
  ): Promise<BillingContext> {
    const capacity = billingCapacityForSandboxClass(identity.sandboxClassName);
    const previousStartEpochMs =
      (await this.host.storage.get<number>(LAST_START_EPOCH_STORAGE_KEY)) ?? -1;
    const startEpochMs = Math.max(Date.now(), previousStartEpochMs + 1);
    await this.host.storage.put(LAST_START_EPOCH_STORAGE_KEY, startEpochMs);
    const context = await setBillingContext(this.host.storage, {
      subject: input.subject,
      actor: input.actor,
      ...(input.onBehalfOf ? { onBehalfOf: input.onBehalfOf } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
      service: usageServiceForSandboxClass(identity.sandboxClassName),
      instanceId: input.sandboxId,
      sku: SANDBOX_USAGE_SKUS[identity.sandboxClassName],
      metadata: {
        container_class: identity.sandboxClassName,
        durable_object_id: this.host.durableObjectId,
        vcpu: String(capacity.vcpu),
        memory_mib: String(capacity.memoryMiB),
        ...('diskMB' in capacity ? { disk_mb: String(capacity.diskMB) } : {}),
        ...(input.metadata?.origin ? { origin: input.metadata.origin } : {}),
        ...(input.metadata?.billingUserId ? { billingUserId: input.metadata.billingUserId } : {}),
      },
      startEpochMs,
    } satisfies UsageContext & { startEpochMs: number });
    await this.host.storage.delete(PENDING_STOP_REASON_STORAGE_KEY);
    logger
      .withTags({ logTag: 'container_started', sandboxId: input.sandboxId })
      .withFields({
        sandboxClass: identity.sandboxClassName,
        generation: context.generation,
        startEpochMs,
        trigger,
        sessionId: input.sessionId,
        workspaceId: input.workspaceId,
        durableObjectId: this.host.durableObjectId,
      })
      .info('Container billing generation created');
    return context;
  }

  private async startBillingGeneration(
    identity: BillingIdentity,
    input: SandboxBillingInput,
    trigger: ContainerStartTrigger
  ): Promise<void> {
    const context = await this.createBillingGeneration(identity, input, trigger);
    await this.admitAndScheduleBestEffort(identity, context);
  }
}
