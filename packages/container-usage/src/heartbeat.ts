import type { Container } from '@cloudflare/containers';
import type {
  nonRetryableAdmissionCodes,
  BudgetVerdict,
  HeartbeatAck,
  RecordAck,
} from './contracts';
import {
  ContainerUsageAdmissionError,
  ContainerUsageContractError,
  isNonRetryableAdmissionError,
  type ContainerUsageClient,
} from './client';
import {
  clearBillingContext,
  getBillingContext,
  isSameBillingGeneration,
  updateBillingContext,
  usageContextFromBillingContext,
  type BillingContext,
  type BillingContextStorage,
} from './context';

export const BILLING_HEARTBEAT_CALLBACK = 'billingHeartbeatTick';
export const DEFAULT_BILLING_HEARTBEAT_SECONDS = 5 * 60;
export const DEFAULT_STOPPED_STATE_GRACE_SECONDS = 15 * 60;
export const DEFAULT_STOPPED_STATE_ABANDON_SECONDS = 60 * 60;

type BillingContainer = Pick<Container, 'deleteSchedules' | 'getState' | 'schedule'>;

export type BillingGenerationCloseCause = {
  nonRetryableSkuAdmissionCode: (typeof nonRetryableAdmissionCodes)[number];
};

export type BillingHeartbeatDependencies = {
  client: ContainerUsageClient;
  storage: BillingContextStorage;
  heartbeatSeconds?: number;
  /** Defer stopped-state closure to the container's authoritative onStop hook. */
  stopOnStoppedState?: boolean;
  /**
   * Let a producer that owns physical shutdown settle from its authoritative
   * onStop hook instead of closing usage at a budget verdict.
   */
  deferBudgetStopFinalSettlement?: boolean;
  stoppedStateGraceSeconds?: number;
  stoppedStateAbandonSeconds?: number;
  beforeHeartbeatDelivery?: (context: BillingContext) => Promise<void>;
  beforeStopDelivery?: (context: BillingContext) => Promise<void>;
  onGenerationClosed?: (
    context: BillingContext,
    cause?: BillingGenerationCloseCause
  ) => void | Promise<void>;
  enforceBudgetStop: (
    budget: BudgetVerdict,
    expected: { generation: string; startEpochMs: number },
    failureCode?: 'BILLING_UNAVAILABLE'
  ) => Promise<void>;
  onBudgetWarning?: (budget: BudgetVerdict) => Promise<void> | void;
};

export type BillingHeartbeatController = {
  scheduleHeartbeat: () => Promise<void>;
  billingHeartbeatTick: (generation?: string) => Promise<void>;
  recordStop: (
    params: {
      reason: 'exit' | 'runtime_signal' | 'activity_expired';
      exitCode?: number;
    },
    usageEndedAtMs?: number
  ) => Promise<RecordAck | undefined>;
  cancelHeartbeat: () => void;
  persistStop: (
    params: {
      reason: 'exit' | 'runtime_signal' | 'activity_expired';
      exitCode?: number;
    },
    usageEndedAtMs?: number
  ) => Promise<BillingContext | undefined>;
};

function contextForHeartbeat(context: BillingContext) {
  const { service: _service, ...usage } = usageContextFromBillingContext(context);
  return usage;
}

export function installBillingHeartbeat(
  container: BillingContainer,
  dependencies: BillingHeartbeatDependencies
): BillingHeartbeatController {
  const heartbeatSeconds = dependencies.heartbeatSeconds ?? DEFAULT_BILLING_HEARTBEAT_SECONDS;
  const stoppedStateGraceSeconds =
    dependencies.stoppedStateGraceSeconds ?? DEFAULT_STOPPED_STATE_GRACE_SECONDS;
  const stoppedStateAbandonSeconds =
    dependencies.stoppedStateAbandonSeconds ?? DEFAULT_STOPPED_STATE_ABANDON_SECONDS;
  if (heartbeatSeconds <= 0) {
    throw new Error('Billing heartbeat interval must be positive');
  }
  if (stoppedStateGraceSeconds <= 0) {
    throw new Error('Stopped-state grace interval must be positive');
  }
  if (stoppedStateAbandonSeconds < stoppedStateGraceSeconds) {
    throw new Error('Stopped-state abandon interval must not be shorter than its grace interval');
  }

  let lifecycleTail: Promise<void> = Promise.resolve();
  const runLifecycleExclusive = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = lifecycleTail.then(operation, operation);
    lifecycleTail = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  };

  let alarmArmed = false;

  const cancelHeartbeat = () => {
    alarmArmed = false;
    container.deleteSchedules(BILLING_HEARTBEAT_CALLBACK);
  };

  const armHeartbeat = async (generation: string) => {
    await container.schedule(heartbeatSeconds, BILLING_HEARTBEAT_CALLBACK, generation);
    alarmArmed = true;
  };

  const scheduleHeartbeat = async () => {
    const context = await getBillingContext(dependencies.storage);
    if (!context) {
      cancelHeartbeat();
      return;
    }
    const startedContext = context.measurementStarted
      ? context
      : { ...context, measurementStarted: true, usageMeasuredAtMs: Date.now() };
    cancelHeartbeat();
    await armHeartbeat(startedContext.generation);
    if (!context.measurementStarted) {
      const current = await getBillingContext(dependencies.storage);
      if (!current || !isSameBillingGeneration(current, context)) return;
      await updateBillingContext(dependencies.storage, {
        ...current,
        measurementStarted: true,
        usageMeasuredAtMs: startedContext.usageMeasuredAtMs,
      });
    }
  };

  const rescheduleIfCurrent = async (expected: BillingContext): Promise<boolean> => {
    const current = await getBillingContext(dependencies.storage);
    if (!current || !isSameBillingGeneration(current, expected)) return false;
    cancelHeartbeat();
    await armHeartbeat(current.generation);
    return true;
  };

  const contextAfterPendingHeartbeat = (context: BillingContext): BillingContext => {
    if (!context.pendingHeartbeat) return context;
    return {
      ...context,
      nextSeq: context.pendingHeartbeat.seq + 1,
      usageMeasuredAtMs: context.pendingHeartbeat.measuredAtMs,
      pendingHeartbeat: undefined,
    };
  };

  const notifyGenerationClosed = async (
    context: BillingContext,
    cause?: BillingGenerationCloseCause
  ): Promise<void> => {
    try {
      await dependencies.onGenerationClosed?.(context, cause);
    } catch (error) {
      // The generation is already closed. A failing close notification must not
      // recreate the scheduled-callback error or reopen the settled generation.
      console.warn('Billing generation close notification failed', {
        error: error instanceof Error ? error.message : String(error),
        generation: context.generation,
        instanceId: context.instanceId,
        nonRetryableSkuAdmissionCode: cause?.nonRetryableSkuAdmissionCode,
      });
    }
  };

  const abandonIfCurrent = async (
    expected: BillingContext,
    cause?: BillingGenerationCloseCause
  ): Promise<boolean> => {
    const current = await getBillingContext(dependencies.storage);
    if (!current || !isSameBillingGeneration(current, expected)) return false;
    await clearBillingContext(dependencies.storage);
    cancelHeartbeat();
    await notifyGenerationClosed(expected, cause);
    return true;
  };

  const recoverDeliveryFailure = async (
    context: BillingContext,
    error: unknown,
    options: { abandonAfterStoppedTimeout: boolean }
  ): Promise<void> => {
    if (isNonRetryableAdmissionError(error)) {
      if (error.code === 'shadow_not_admitted' || options.abandonAfterStoppedTimeout) {
        const abandoned = await abandonIfCurrent(context, {
          nonRetryableSkuAdmissionCode: error.code,
        });
        if (abandoned) {
          console.warn('Billing generation abandoned after non-retryable SKU admission rejection', {
            code: error.code,
            generation: context.generation,
            instanceId: context.instanceId,
          });
        }
        return;
      }
      const rescheduled = await rescheduleIfCurrent(context);
      if (!rescheduled) return;
      await dependencies.enforceBudgetStop(
        { verdict: 'stop' },
        {
          generation: context.generation,
          startEpochMs: context.startEpochMs,
        },
        'BILLING_UNAVAILABLE'
      );
      if (!dependencies.deferBudgetStopFinalSettlement) {
        const abandoned = await abandonIfCurrent(context, {
          nonRetryableSkuAdmissionCode: error.code,
        });
        if (abandoned) {
          console.warn('Billing generation abandoned after non-retryable SKU admission rejection', {
            code: error.code,
            generation: context.generation,
            instanceId: context.instanceId,
          });
        }
      }
      return;
    }
    if (error instanceof ContainerUsageAdmissionError && error.code === 'insufficient_credits') {
      if (options.abandonAfterStoppedTimeout) {
        await abandonIfCurrent(context);
        return;
      }
      const rescheduled = await rescheduleIfCurrent(context);
      if (!rescheduled) return;
      const budget: BudgetVerdict = {
        verdict: 'stop',
        ...(error.remainingMicrodollars !== undefined
          ? { remainingMicrodollars: error.remainingMicrodollars }
          : {}),
        ...(error.minimumRequiredMicrodollars !== undefined
          ? { minimumRequiredMicrodollars: error.minimumRequiredMicrodollars }
          : {}),
      };
      await dependencies.enforceBudgetStop(budget, {
        generation: context.generation,
        startEpochMs: context.startEpochMs,
      });
      if (!dependencies.deferBudgetStopFinalSettlement) {
        await abandonIfCurrent(context);
      }
      return;
    }
    if (
      options.abandonAfterStoppedTimeout &&
      context.stoppedObservedAtMs !== undefined &&
      Date.now() - context.stoppedObservedAtMs >= stoppedStateAbandonSeconds * 1_000
    ) {
      await abandonIfCurrent(context);
      return;
    }
    const rescheduled = await rescheduleIfCurrent(context);
    if (rescheduled) {
      console.warn('Billing usage delivery deferred after a retryable failure', {
        error: error instanceof Error ? error.message : String(error),
        generation: context.generation,
        instanceId: context.instanceId,
      });
    }
  };

  type StopDeliveryRecovery = (error: unknown) => Promise<void>;

  const deliverForStop = async <Ack>(
    deliver: () => Promise<Ack>,
    onDeliveryFailure?: StopDeliveryRecovery
  ): Promise<Ack | undefined> => {
    try {
      return await deliver();
    } catch (error) {
      if (!onDeliveryFailure) throw error;
      await onDeliveryFailure(error);
      return undefined;
    }
  };

  const computeStopSegment = (context: BillingContext, usageEndedAtMs: number) => {
    const elapsedMs = Math.max(0, usageEndedAtMs - context.usageMeasuredAtMs);
    const usageSinceLast = Math.floor(elapsedMs / 1_000);
    return {
      seq: context.nextSeq,
      usageSinceLast,
      measuredAtMs: context.usageMeasuredAtMs + usageSinceLast * 1_000,
    };
  };

  const contextWithPendingStop = (
    context: BillingContext,
    params: Parameters<BillingHeartbeatController['recordStop']>[0],
    usageEndedAtMs: number
  ): BillingContext => {
    const stopSegment = computeStopSegment(contextAfterPendingHeartbeat(context), usageEndedAtMs);
    return {
      ...context,
      stoppedObservedAtMs: context.stoppedObservedAtMs ?? usageEndedAtMs,
      pendingStop: { ...params, ...stopSegment },
    };
  };

  const acknowledgePendingHeartbeat = async (
    context: BillingContext,
    onDeliveryFailure?: StopDeliveryRecovery
  ): Promise<BillingContext | undefined> => {
    const pendingHeartbeat = context.pendingHeartbeat;
    if (!pendingHeartbeat) return context;
    const ack = await deliverForStop(async () => {
      await dependencies.beforeHeartbeatDelivery?.(context);
      return dependencies.client.recordHeartbeat({
        instanceId: context.instanceId,
        startEpochMs: context.startEpochMs,
        seq: pendingHeartbeat.seq,
        usageSinceLast: pendingHeartbeat.usageSinceLast,
        context: contextForHeartbeat(context),
      });
    }, onDeliveryFailure);
    if (!ack) return undefined;
    const current = await getBillingContext(dependencies.storage);
    if (!current || !isSameBillingGeneration(current, context)) return context;
    if (
      !current.pendingHeartbeat ||
      current.pendingHeartbeat.seq !== pendingHeartbeat.seq ||
      current.pendingHeartbeat.measuredAtMs !== pendingHeartbeat.measuredAtMs ||
      current.pendingHeartbeat.usageSinceLast !== pendingHeartbeat.usageSinceLast
    ) {
      return current;
    }
    const updated = contextAfterPendingHeartbeat(current);
    await updateBillingContext(dependencies.storage, updated);
    return updated;
  };

  const recordStopForGeneration = async (
    params: Parameters<BillingHeartbeatController['recordStop']>[0],
    expectedGeneration?: string,
    usageEndedAtMs = Date.now(),
    onDeliveryFailure?: StopDeliveryRecovery
  ): Promise<RecordAck | undefined> => {
    let context = await getBillingContext(dependencies.storage);
    if (!context) return undefined;
    if (expectedGeneration !== undefined && context.generation !== expectedGeneration) {
      return undefined;
    }
    if (!context.pendingStop) {
      await updateBillingContext(
        dependencies.storage,
        contextWithPendingStop(context, params, usageEndedAtMs)
      );
      const current = await getBillingContext(dependencies.storage);
      if (!current || !isSameBillingGeneration(current, context)) return undefined;
      context = current;
    }
    const acknowledgedContext = await acknowledgePendingHeartbeat(context, onDeliveryFailure);
    if (!acknowledgedContext) return undefined;
    const stopIntent = acknowledgedContext.pendingStop;
    if (!stopIntent) throw new Error('Billing stop intent was not persisted');
    const ack = await deliverForStop(async () => {
      await dependencies.beforeStopDelivery?.(acknowledgedContext);
      return dependencies.client.recordStop({
        instanceId: acknowledgedContext.instanceId,
        startEpochMs: acknowledgedContext.startEpochMs,
        seq: stopIntent.seq,
        usageSinceLast: stopIntent.usageSinceLast,
        reason: stopIntent.reason,
        exitCode: stopIntent.exitCode,
        context: contextForHeartbeat(acknowledgedContext),
      });
    }, onDeliveryFailure);
    if (!ack) return undefined;
    const current = await getBillingContext(dependencies.storage);
    if (!current || !isSameBillingGeneration(current, acknowledgedContext)) return ack;
    await clearBillingContext(dependencies.storage);
    cancelHeartbeat();
    await notifyGenerationClosed(acknowledgedContext);
    return ack;
  };

  const recordStop: BillingHeartbeatController['recordStop'] = (params, usageEndedAtMs) =>
    runLifecycleExclusive(() => recordStopForGeneration(params, undefined, usageEndedAtMs));

  const persistStop: BillingHeartbeatController['persistStop'] = (
    params,
    usageEndedAtMs = Date.now()
  ) =>
    runLifecycleExclusive(async () => {
      const context = await getBillingContext(dependencies.storage);
      if (!context) return undefined;
      if (context.pendingStop) return context;
      const updated = contextWithPendingStop(context, params, usageEndedAtMs);
      await updateBillingContext(dependencies.storage, updated);
      return updated;
    });

  const billingHeartbeatTickForGeneration = async (generation?: string) => {
    // The one-shot alarm has fired; clear its armed state until this tick reschedules.
    alarmArmed = false;
    const storedContext = await getBillingContext(dependencies.storage);
    if (!storedContext) {
      cancelHeartbeat();
      return;
    }
    let context = storedContext;
    if (generation !== undefined && context.generation !== generation) return;
    const recoverStopDelivery = (error: unknown) =>
      recoverDeliveryFailure(context, error, { abandonAfterStoppedTimeout: true });
    if (context.pendingStop) {
      await recordStopForGeneration(
        context.pendingStop,
        context.generation,
        undefined,
        recoverStopDelivery
      );
      return;
    }

    let state;
    try {
      state = await container.getState();
    } catch (error) {
      await rescheduleIfCurrent(context);
      throw error;
    }
    const currentAfterState = await getBillingContext(dependencies.storage);
    if (!currentAfterState || !isSameBillingGeneration(currentAfterState, context)) return;
    context = currentAfterState;
    if (state.status === 'stopped' || state.status === 'stopped_with_code') {
      if (dependencies.stopOnStoppedState === false) {
        const observedAtMs = Date.now();
        const stateLastChange = Number.isFinite(state.lastChange) ? state.lastChange : observedAtMs;
        const stoppedObservedAtMs =
          context.stoppedObservedAtMs ??
          (stateLastChange >= 0 && stateLastChange <= observedAtMs
            ? stateLastChange
            : observedAtMs);
        if (context.stoppedObservedAtMs === undefined) {
          context = { ...context, stoppedObservedAtMs };
          await updateBillingContext(dependencies.storage, context);
        }
        if (Date.now() - stoppedObservedAtMs < stoppedStateGraceSeconds * 1_000) {
          await rescheduleIfCurrent(context);
          return;
        }
      }
      await recordStopForGeneration(
        {
          reason: 'runtime_signal',
          exitCode: state.status === 'stopped_with_code' ? state.exitCode : undefined,
        },
        context.generation,
        context.stoppedObservedAtMs,
        recoverStopDelivery
      );
      return;
    }

    if (state.status === 'stopping') {
      await rescheduleIfCurrent(context);
      return;
    }

    if (context.stoppedObservedAtMs !== undefined) {
      context = { ...context, stoppedObservedAtMs: undefined };
      await updateBillingContext(dependencies.storage, context);
    }

    const pendingHeartbeat =
      context.pendingHeartbeat ??
      (() => {
        const elapsedMs = Math.max(0, Date.now() - context.usageMeasuredAtMs);
        const usageSinceLast = Math.floor(elapsedMs / 1_000);
        return {
          seq: context.nextSeq,
          usageSinceLast,
          // Advance only by billed whole seconds so subsecond remainder carries
          // into the next heartbeat instead of being rounded away.
          measuredAtMs: context.usageMeasuredAtMs + usageSinceLast * 1_000,
        };
      })();
    if (!context.pendingHeartbeat) {
      await updateBillingContext(dependencies.storage, { ...context, pendingHeartbeat });
    }
    let ack: HeartbeatAck | undefined;
    try {
      await dependencies.beforeHeartbeatDelivery?.(context);
      ack = await dependencies.client
        .recordHeartbeat({
          instanceId: context.instanceId,
          startEpochMs: context.startEpochMs,
          seq: pendingHeartbeat.seq,
          usageSinceLast: pendingHeartbeat.usageSinceLast,
          context: contextForHeartbeat(context),
        })
        .catch((error: unknown) => {
          if (!(error instanceof ContainerUsageContractError)) throw error;
          return undefined;
        });
    } catch (error) {
      await recoverDeliveryFailure(context, error, { abandonAfterStoppedTimeout: false });
      return;
    }
    try {
      if (!ack) {
        // The meter durably recorded this segment, so the usage is already
        // settled; only the budget verdict was unreadable. Stopping is the
        // fail-closed reading of an unverifiable verdict.
        const current = await getBillingContext(dependencies.storage);
        if (
          !current ||
          !isSameBillingGeneration(current, context) ||
          current.pendingHeartbeat?.seq !== pendingHeartbeat.seq
        ) {
          await rescheduleIfCurrent(context);
          return;
        }
        await updateBillingContext(dependencies.storage, contextAfterPendingHeartbeat(current));
        await rescheduleIfCurrent(context);
        await dependencies.enforceBudgetStop(
          { verdict: 'stop' },
          {
            generation: context.generation,
            startEpochMs: context.startEpochMs,
          },
          'BILLING_UNAVAILABLE'
        );
        if (!dependencies.deferBudgetStopFinalSettlement) {
          await recordStopForGeneration(
            { reason: 'runtime_signal' },
            context.generation,
            undefined,
            recoverStopDelivery
          );
        }
        return;
      }
      const current = await getBillingContext(dependencies.storage);
      if (!current || !isSameBillingGeneration(current, context)) return;
      if (
        !current.pendingHeartbeat ||
        current.pendingHeartbeat.seq !== pendingHeartbeat.seq ||
        current.pendingHeartbeat.measuredAtMs !== pendingHeartbeat.measuredAtMs ||
        current.pendingHeartbeat.usageSinceLast !== pendingHeartbeat.usageSinceLast
      ) {
        return;
      }
      await updateBillingContext(dependencies.storage, {
        ...current,
        nextSeq: pendingHeartbeat.seq + 1,
        usageMeasuredAtMs: pendingHeartbeat.measuredAtMs,
        pendingHeartbeat: undefined,
      });

      if (ack.budget.verdict === 'stop') {
        await rescheduleIfCurrent(context);
        await dependencies.enforceBudgetStop(ack.budget, {
          generation: context.generation,
          startEpochMs: context.startEpochMs,
        });
        if (!dependencies.deferBudgetStopFinalSettlement) {
          await recordStopForGeneration(
            { reason: 'runtime_signal' },
            context.generation,
            undefined,
            recoverStopDelivery
          );
        }
        return;
      }
      if (ack.budget.verdict === 'warn') {
        await dependencies.onBudgetWarning?.(ack.budget);
      }
      await rescheduleIfCurrent(context);
    } catch (error) {
      if (!alarmArmed) await rescheduleIfCurrent(context);
      throw error;
    }
  };
  const billingHeartbeatTick = (generation?: string) =>
    runLifecycleExclusive(() => billingHeartbeatTickForGeneration(generation));

  Object.defineProperty(container, BILLING_HEARTBEAT_CALLBACK, {
    configurable: true,
    value: billingHeartbeatTick,
  });

  return { scheduleHeartbeat, billingHeartbeatTick, recordStop, persistStop, cancelHeartbeat };
}
